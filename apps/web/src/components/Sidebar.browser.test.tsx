import appCss from "../index.css?inline";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import * as shelfHooks from "../state/olderSettledShelf";
import { createWorkspaceFocusController, workspaceAreaProps } from "../lib/workspaceFocus";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  type LocalApi,
  MessageId,
  ProjectId,
  ThreadId,
  type ScopedThreadRef,
  RunId,
} from "@t3tools/contracts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";
import { commands, userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../test/render";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { makeThreadFixture } from "../test-fixtures";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { useNowMinute } from "../hooks/useNowMinute";
import { __setClientSettingsForTests, getClientSettings } from "../hooks/useSettings";
import { useThreadRouteTarget } from "../hooks/useThreadRouteTarget";
import { useProjects, useServerConfigs, useQuietThreadShells } from "../state/entities";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../state/environments";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import { readLocalApi } from "../localApi";
import type { Project } from "../types";
import Sidebar from "./Sidebar";
import { THREAD_JUMP_HINT_SHOW_DELAY_MS } from "./Sidebar.logic";
import { SortableThreadRow } from "./sidebar/SidebarThreadRow";
import { SIDEBAR_EXECUTION_FOLDERS_KEY } from "./sidebar/sidebarExecutionFolders";
import {
  SIDEBAR_FOLDER_THREAD_ORDER_KEY,
  SIDEBAR_FOLDER_THREAD_PLACEMENT_KEY,
} from "./sidebar/sidebarFolderOrder";
import { SidebarProvider } from "./ui/sidebar";

vi.mock(import("../state/olderSettledShelf"), async (original) => {
  const actual = await original();
  return { ...actual, useOlderSettledShelf: vi.fn(actual.useOlderSettledShelf) };
});
vi.mock("../state/entities", { spy: true });
vi.mock("../state/environments", { spy: true });
vi.mock("../hooks/useHandleNewThread", { spy: true });
vi.mock("../hooks/useNowMinute", { spy: true });
vi.mock("../hooks/useThreadRouteTarget", { spy: true });
vi.mock("./sidebar/SidebarThreadRow", { spy: true });
vi.mock("../state/session", { spy: true });
vi.mock("../state/use-orchestration-command", { spy: true });
vi.mock("../localApi", { spy: true });
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  // The desktop defaults: holding Mod alone already matches a thread jump.
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+1", command: "thread.jump.1" },
    { key: "mod+2", command: "thread.jump.2" },
    { key: "mod+shift+[", command: "thread.previous" },
  ]);
  return { ...(await original()), primaryServerKeybindingsAtom: Atom.make(keybindings) };
});
vi.mock("../commandPaletteBus", () => ({
  openCommandPalette: vi.fn(),
  isCommandPaletteOpen: () => false,
}));
vi.mock("./sidebar/SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

function project(id: string): Project {
  return {
    id: ProjectId.make(id),
    environmentId: EnvironmentId.make("local"),
    title: id,
    workspaceRoot: `/projects/${id}`,
    repositoryIdentity: null,
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
  };
}

describe("sidebar header new thread", () => {
  it.each([
    { mode: "normal", count: 2, shift: false, picker: true },
    { mode: "boring", count: 2, shift: false, picker: true },
    { mode: "boring", count: 2, shift: true, picker: false },
    { mode: "boring", count: 1, shift: false, picker: false },
  ] as const)("$mode sidebar, $count projects, shift=$shift: picker=$picker", async (scenario) => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      boringSidebarEnabled: scenario.mode === "boring",
    });
    const projects = [project("active"), project("idle")].slice(0, scenario.count);
    const currentProjectRef = {
      environmentId: projects[0]!.environmentId,
      projectId: projects[0]!.id,
    };
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useProjects).mockReturnValue(projects);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: currentProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: null,
    });
    vi.mocked(openCommandPalette).mockClear();
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "New thread", exact: true }), {
      modifiers: scenario.shift ? ["Shift"] : [],
    });

    if (scenario.picker) {
      expect(openCommandPalette).toHaveBeenCalledExactlyOnceWith({ open: "new-thread-in" });
      expect(startThread).not.toHaveBeenCalled();
    } else {
      expect(openCommandPalette).not.toHaveBeenCalled();
      expect(startThread).toHaveBeenCalledExactlyOnceWith(currentProjectRef);
    }
  });
});

// regression: #41549 a grouped project's folder New thread went to the primary copy
describe("sidebar project folder new thread", () => {
  it("starts in the copy of the viewed thread, as the new-thread shortcut does", async () => {
    using stack = new DisposableStack();
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    const primary = EnvironmentId.make("local");
    const dev1 = EnvironmentId.make("dev1");
    const repositoryIdentity = {
      canonicalKey: "github.com/acme/demo-repo",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/demo-repo.git",
      },
      displayName: "acme/demo-repo",
    };
    const primaryCopy = { ...project("demo-primary"), repositoryIdentity };
    const dev1Copy = {
      ...project("demo-dev1"),
      environmentId: dev1,
      repositoryIdentity,
    };
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(primary);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([primary, dev1]);
    vi.mocked(useProjects).mockReturnValue([primaryCopy, dev1Copy]);
    const dev1Thread = makeThreadFixture({
      environmentId: dev1,
      id: ThreadId.make("dev1-thread"),
      projectId: dev1Copy.id,
      title: "dev1 work",
    });
    vi.mocked(useQuietThreadShells).mockReturnValue([dev1Thread]);
    const threadRef = scopeThreadRef(dev1, dev1Thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    const dev1ProjectRef = scopeProjectRef(dev1, dev1Copy.id);
    const startThread = vi.fn().mockResolvedValue(null);
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: dev1Thread,
      defaultProjectRef: dev1ProjectRef,
      defaultProjectFallbackReady: true,
      handleNewThread: startThread,
      routeDraftId: null,
      routeThreadRef: threadRef,
    });

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "New thread in acme/demo-repo" }));

    expect(startThread).toHaveBeenCalledExactlyOnceWith(dev1ProjectRef);
  });
});

// regression: #38623 unsent drafts are listed above threads but mod+1..9 skipped them
describe("sidebar numbered jumps", () => {
  it("numbers the unsent draft at the top before the threads below it", async () => {
    const initial = useComposerDraftStore.getState();
    using stack = new DisposableStack();
    stack.defer(() => useComposerDraftStore.setState(initial, true));
    const previousSettings = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previousSettings));
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const web = project("web");
    vi.mocked(useProjects).mockReturnValue([web]);
    const thread = threadShell(web.id, 0);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    const threadRef = scopeThreadRef(thread.environmentId, thread.id);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: null,
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn(),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    const draftId = DraftId.make("unsent-draft");
    initial.setProjectDraftThreadId(scopeProjectRef(web.environmentId, web.id), draftId, {
      threadId: ThreadId.make("unsent-draft-thread"),
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    initial.setPrompt(draftId, "Unsent prompt");

    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const draftRow = screen.getByTestId("sidebar-draft-row");
    await expect.element(draftRow).toBeInTheDocument();
    await expect.element(screen.getByText("Thread 0").first()).toBeInTheDocument();
    await userEvent.keyboard("{Control>}");
    await expect.element(screen.getByText("Ctrl+1")).toBeVisible();
    await expect.element(draftRow.getByText("Ctrl+1")).toBeVisible();
    await expect.element(screen.getByText("Ctrl+2")).toBeVisible();
    await userEvent.keyboard("{/Control}");

    // Previous thread from the open thread steps up to the draft above it.
    await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}2{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).not.toBe(`/draft/${draftId}`),
    );
    await userEvent.keyboard("{Control>}1{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toBe(`/draft/${draftId}`),
    );
  });
});

function threadShell(projectId: ProjectId, index: number): EnvironmentThreadShell {
  return makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make(`thread-${index}`),
    projectId,
    title: `Thread ${index}`,
  });
}

describe("project folder activity order", () => {
  it("traverses every visible level and summarizes hidden grandchildren exactly once", async () => {
    using stack = new DisposableStack();
    const previous = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previous));
    vi.stubEnv("VITE_T3_SIDEBAR_AUTOMATIC_EXECUTION_SINCE", "2026-01-02T00:00:00Z");
    stack.defer(() => vi.unstubAllEnvs());
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    const group = project("Lab");
    const root = {
      ...threadShell(group.id, 370),
      title: "Paper desk",
      pinnedAt: "2026-01-03T00:00:00Z",
    };
    const assigned = (index: number, title: string, owner: EnvironmentThreadShell) => {
      const row = threadShell(group.id, index);
      return {
        ...row,
        title,
        createdAt: "2026-01-03T00:00:00Z",
        source: { ...row.source, launchedByThreadId: owner.id },
      };
    };
    const branch = assigned(371, "Trial group", root);
    const runtime = {
      status: "running" as const,
      activeRunId: null,
      providerInstanceId: root.providerInstanceId,
      providerName: "Codex",
      lastError: null,
      updatedAt: root.updatedAt,
    };
    const job = { ...assigned(372, "Run ablation", branch), runtime };
    const verify = { ...assigned(373, "Check split", branch), hasPendingUserInput: true };
    const direct = { ...assigned(374, "Recompute", root), runtime, blockedOnThreadWait: true };
    vi.mocked(useProjects).mockReturnValue([group]);
    vi.mocked(useQuietThreadShells).mockReturnValue([job, verify, branch, direct, root]);
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    const route = (x: EnvironmentThreadShell) =>
      vi
        .mocked(useThreadRouteTarget)
        .mockReturnValue({ kind: "server", threadRef: scopeThreadRef(x.environmentId, x.id) });
    route(job);
    const tree = () => (
      <SidebarProvider>
        <div className="flex h-[650px] w-[225px] flex-col">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>
    );
    await using screen = await render(tree());
    const rows = () =>
      Array.from(
        screen.container.querySelectorAll<HTMLElement>(
          '[data-thread-item]:not([inert]) [data-testid="sidebar-row-folder"]',
        ),
      );
    await vi.waitFor(() => expect(rows()).toHaveLength(5));
    const grandchildren = rows().filter(
      (row) => row.closest("[data-execution-depth]")?.getAttribute("data-execution-depth") === "2",
    );
    expect(grandchildren).toHaveLength(2);
    const [before, last] = grandchildren as [HTMLElement, HTMLElement];
    const list = [root, branch, job, verify, direct];
    const rowThread = (target: HTMLElement) =>
      list.find((x) => target.dataset.sidebarRow?.endsWith(x.id))!;
    route(rowThread(last));
    await screen.rerender(tree());
    await vi.waitFor(() => expect(rows()).toHaveLength(5));
    await userEvent.keyboard("{Control>}{Shift>}{BracketLeft}{/Shift}{/Control}");
    await vi.waitFor(() =>
      expect(screen.router!.state.location.pathname).toContain(rowThread(before).id),
    );
    const rootItem = () =>
      screen.container.querySelector<HTMLElement>('[data-thread-item$="thread-370"]')!;
    const toggle = () =>
      rootItem().querySelector<HTMLButtonElement>("[data-testid=sidebar-execution-folder] button")!;
    expect(toggle()).not.toBeNull();
    await act(() => toggle().click());
    await vi.waitFor(() => expect(rows()).toHaveLength(1));
    expect(rootItem().querySelector("[data-tree-running]")?.textContent).toBe("2");
    expect(rootItem().querySelector("[data-tree-attention]")?.textContent).toBe("1");
    const head = screen.getByRole("button", { name: /^Lab/ });
    await userEvent.click(head);
    await vi.waitFor(() => expect(rows()).toHaveLength(0));
    await userEvent.click(screen.getByRole("button", { name: "Running 2" }));
    await vi.waitFor(() =>
      expect(screen.container.querySelectorAll("[role=option]")).toHaveLength(2),
    );
    const paths = () =>
      Array.from(screen.container.querySelectorAll("[data-result-path]"), (el) => el.textContent);
    expect(
      paths().some((path) => path?.includes("Paper desk") && path.includes("Trial group")),
    ).toBe(true);
    await userEvent.click(screen.getByRole("option", { name: /Run ablation/ }));
    await expect
      .element(screen.getByRole("button", { name: "Running 2" }))
      .toHaveAttribute("aria-pressed", "true");
    await userEvent.click(screen.getByRole("button", { name: "All", exact: true }));
    await vi.waitFor(() => expect(rows()).toHaveLength(0));
    await userEvent.click(head);
    await vi.waitFor(() => expect(rows()).toHaveLength(1));
    await act(() => toggle().click());
    await vi.waitFor(() => expect(rows()).toHaveLength(5));
  });

  it("separates adopted branches from direct work and reveals nested attention through a closed project", async () => {
    using stack = new DisposableStack();
    const previous = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previous));
    vi.stubEnv("VITE_T3_SIDEBAR_AUTOMATIC_EXECUTION_SINCE", "2026-01-02T00:00:00Z");
    stack.defer(() => vi.unstubAllEnvs());
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    const group = project("科研");
    const owner = {
      ...threadShell(group.id, 490),
      title: "论文研究总控",
      pinnedAt: "2026-02-01T00:00:00Z",
    };
    const runtime = {
      status: "running" as const,
      activeRunId: null,
      providerInstanceId: owner.providerInstanceId,
      providerName: "Codex",
      lastError: null,
      updatedAt: owner.updatedAt,
    };
    const branch = { ...threadShell(group.id, 491), title: "实验对照与结果验证", runtime };
    const since = "2026-01-03T00:00:00Z";
    const row = (id: number, title: string, lead: EnvironmentThreadShell) => {
      const t = threadShell(group.id, id);
      return {
        ...t,
        title,
        createdAt: since,
        source: { ...t.source, launchedByThreadId: lead.id, executionRole: "experiment" },
      };
    };
    const direct = { ...row(492, "复算评价指标", owner), runtime };
    const working = { ...row(493, "对比不同测试顺序下的新类识别结果", branch), runtime };
    const pending = { ...row(494, "确认实验分组与样本边界", branch), hasPendingUserInput: true };
    vi.mocked(useProjects).mockReturnValue([group]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(group.environmentId, owner.id),
    });
    const cfg = vi.mocked(useServerConfigs).getMockImplementation()!;
    stack.defer(() => vi.mocked(useServerConfigs).mockImplementation(cfg));
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          group.environmentId,
          {
            settings: {
              collaboration: { hubs: { [owner.id]: { lines: { [branch.id]: { since } } } } },
            },
            environment: { capabilities: {} },
            shellThreadFamilies: false,
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    vi.mocked(useQuietThreadShells).mockReturnValue([pending, working, branch, direct, owner]);
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    await using screen = await render(
      <SidebarProvider>
        <div className="flex h-[650px] w-[225px] flex-col" data-test-viewport="">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );
    const item = (i: number) =>
      screen.container.querySelector<HTMLElement>(
        '[data-thread-item$="thread-' + i + '"]:not([inert])',
      );
    const toggle = (i: number) =>
      item(i)!.querySelector<HTMLButtonElement>("[data-testid=sidebar-execution-folder] button")!;
    await vi.waitFor(() =>
      expect(item(490)?.querySelector("[data-tree-running]")?.textContent).toBe("3"),
    );
    await userEvent.click(toggle(490));
    await vi.waitFor(() => expect(item(491)).not.toBeNull());
    expect(item(491)?.querySelector("[data-tree-running]")?.textContent).toBe("2");
    expect(item(492)).toBeNull();
    const directButton = screen.getByRole("button", { name: "Direct tasks" });
    await userEvent.click(directButton);
    await vi.waitFor(() => expect(item(492)).not.toBeNull());
    await userEvent.click(directButton);
    await vi.waitFor(() => expect(item(492)).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: /^科研/ }));
    await vi.waitFor(() => expect(item(490)).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "Needs you: 1" }));
    await vi.waitFor(() => expect(screen.router!.state.location.pathname).toContain("thread-494"));
    await vi.waitFor(() => expect(item(494)).not.toBeNull());
    expect(item(492)).toBeNull();
    expect(item(493)?.querySelector("[data-sidebar-row]")?.getAttribute("aria-label")).toContain(
      working.title,
    );
  });

  it("locates the routed child of a settled controller inside project history", async () => {
    using stack = new DisposableStack();
    const previous = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previous));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    vi.stubEnv("VITE_T3_SIDEBAR_AUTOMATIC_EXECUTION_SINCE", "2026-01-02T00:00:00Z");
    stack.defer(() => vi.unstubAllEnvs());
    const group = project("Archive test");
    const owner = {
      ...threadShell(group.id, 581),
      title: "Older controller",
      settledOverride: "settled" as const,
      settledAt: "2026-01-04T00:00:00Z",
      createdAt: "2026-01-03T00:00:00Z",
      latestUserMessageAt: "2026-01-03T00:00:00Z",
    };
    const leaf = threadShell(group.id, 582);
    const child = {
      ...leaf,
      title: "Older child",
      createdAt: "2026-01-04T00:00:00Z",
      source: { ...leaf.source, launchedByThreadId: owner.id },
    };
    const recent = [583, 584, 585].map((i) => ({
      ...threadShell(group.id, i),
      createdAt: "2026-01-07T00:00:00Z",
      latestUserMessageAt: "2026-01-07T00:00:00Z",
    }));
    vi.mocked(useProjects).mockReturnValue([group]);
    vi.mocked(useQuietThreadShells).mockReturnValue([...recent, owner, child]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(group.environmentId, child.id),
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const items = () => screen.container.querySelectorAll("[data-thread-item]:not([inert])");
    await vi.waitFor(() => expect(items()).toHaveLength(5));
    await userEvent.click(screen.getByTestId("project-more-threads"));
    await vi.waitFor(() => expect(items()).toHaveLength(3));
    await userEvent.click(screen.getByRole("button", { name: "Locate current thread" }));
    await vi.waitFor(() => expect(items()).toHaveLength(5));
    await vi.waitFor(() =>
      expect(document.activeElement?.getAttribute("data-sidebar-row")).toMatch(/thread-582$/),
    );
  });
  it("filters pins without leaking folded sessions or resetting on navigation", async () => {
    using stack = new DisposableStack();
    const previous = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previous));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    const group = project("Pinned space");
    const pinned = { ...threadShell(group.id, 380), pinnedAt: "2026-02-01T00:00:00Z" };
    vi.mocked(useProjects).mockReturnValue([group]);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useQuietThreadShells).mockReturnValue([pinned, threadShell(group.id, 381)]);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const pins = () =>
      screen.container.querySelector<HTMLButtonElement>('[data-sidebar-activity="pinned"]')!;
    expect(pins()).not.toBeNull();
    await act(() => pins().click());
    await userEvent.click(screen.getByRole("option", { name: /Thread 380/ }));
    expect(pins().getAttribute("aria-pressed")).toBe("true");
    expect(screen.container.querySelectorAll("[role=option]")).toHaveLength(1);
    await act(() => pins().click());
    await expect
      .element(screen.getByRole("button", { name: /^Pinned space/ }))
      .toHaveAttribute("aria-expanded", "false");
    expect(screen.container.querySelectorAll("[data-thread-item]")).toHaveLength(0);
  });

  it("restores the project list scroll position after checking an empty queue", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const previous = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previous));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    const group = project("Long list");
    const entries = Array.from({ length: 35 }, (_, i) => ({
      ...threadShell(group.id, 300 + i),
      pinnedAt: "2026-12-01T12:00:00Z",
    }));
    vi.mocked(useProjects).mockReturnValue([group]);
    vi.mocked(useQuietThreadShells).mockReturnValue(entries);
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    await using screen = await render(
      <SidebarProvider>
        <div className="flex h-96 w-72 flex-col">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );
    const viewport = screen.container.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    )!;
    await userEvent.click(screen.getByRole("button", { name: /^Long list/ }));
    viewport.scrollTop = 340;
    const top = viewport.scrollTop;
    expect(top).toBeGreaterThan(0);
    await userEvent.click(screen.getByRole("button", { name: "Needs you 0" }));
    await expect.element(screen.getByText("No threads need your attention")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "All", exact: true }));
    await vi.waitFor(() => expect(viewport.scrollTop).toBe(top));
  });

  it("finds waiting executions in closed folders, narrows search and returns to their controller", async () => {
    using stack = new DisposableStack();
    const previous = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previous));
    vi.stubEnv("VITE_T3_SIDEBAR_AUTOMATIC_EXECUTION_SINCE", "2026-01-02T00:00:00Z");
    stack.defer(() => vi.unstubAllEnvs());
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    const group = project("Workspace");
    const owner = { ...threadShell(group.id, 200), title: "Main controller" };
    const worker = threadShell(group.id, 201);
    const child = {
      ...worker,
      title: "Verify exports",
      createdAt: "2026-01-03T00:00:00Z",
      hasPendingApprovals: true,
      source: { ...worker.source, launchedByThreadId: owner.id },
    };
    const working = {
      ...threadShell(group.id, 202),
      title: "Compile exports",
      runtime: {
        status: "running" as const,
        activeRunId: null,
        providerInstanceId: owner.providerInstanceId,
        providerName: "Codex",
        lastError: null,
        updatedAt: owner.updatedAt,
      },
    };
    const ask = {
      ...threadShell(group.id, 203),
      title: "Choose deployment",
      hasPendingUserInput: true,
    };
    vi.mocked(useProjects).mockReturnValue([group]);
    vi.mocked(useQuietThreadShells).mockReturnValue([owner, child, working, ask]);
    const route = (target: EnvironmentThreadShell) =>
      vi.mocked(useThreadRouteTarget).mockReturnValue({
        kind: "server",
        threadRef: scopeThreadRef(target.environmentId, target.id),
      });
    route(owner);
    const tree = () => (
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    );
    await using screen = await render(tree());
    await expect
      .element(screen.getByRole("button", { name: "Execution threads 1" }))
      .toHaveAttribute("aria-expanded", "false");
    await userEvent.click(screen.getByRole("button", { name: "Needs you 2" }));
    const input = screen.getByRole("combobox", { name: "Search threads" });
    const results = () => screen.container.querySelectorAll('[role="option"]');
    await vi.waitFor(() => expect(results()).toHaveLength(2));
    expect(screen.container.querySelector('[role="listbox"]')?.textContent).toContain("Approval");
    expect(screen.container.querySelector('[role="listbox"]')?.textContent).toContain("Input");
    await userEvent.fill(input, "controller");
    await vi.waitFor(() => expect(results()).toHaveLength(1));
    expect(results()[0]?.textContent).toContain("Verify exports");
    await userEvent.fill(input, "exports");
    await vi.waitFor(() => expect(results()).toHaveLength(1));
    expect(results()[0]?.textContent).toContain("Verify exports");
    await userEvent.click(screen.getByRole("button", { name: "Running 1" }));
    await vi.waitFor(() => expect(results()[0]?.textContent).toContain("Compile exports"));
    await userEvent.fill(input, "Workspace gpt");
    await vi.waitFor(() => expect(results()[0]?.textContent).toContain("Compile exports"));
    await userEvent.click(input);
    await userEvent.keyboard("{Escape}");
    await expect.element(input).toHaveValue("");
    await userEvent.keyboard("{Escape}");
    await expect
      .element(screen.getByRole("button", { name: "Execution threads 1" }))
      .toHaveAttribute("aria-expanded", "false");
    await userEvent.click(screen.getByRole("button", { name: "Needs you 2" }));
    await userEvent.click(screen.getByRole("option", { name: /Verify exports/ }));
    await vi.waitFor(() => expect(screen.router!.state.location.pathname).toContain("thread-201"));
    route(child);
    await screen.rerender(tree());
    await expect
      .element(screen.getByRole("button", { name: "Needs you 2" }))
      .toHaveAttribute("aria-pressed", "true");
    await userEvent.click(screen.getByRole("button", { name: "All", exact: true }));
    await userEvent.click(screen.getByRole("button", { name: "Execution threads 1" }));
    await expect
      .element(screen.getByRole("button", { name: "Execution threads 1" }))
      .toHaveAttribute("aria-expanded", "false");
    await userEvent.click(screen.getByRole("button", { name: "Locate current thread" }));
    await vi.waitFor(() =>
      expect(document.activeElement?.getAttribute("data-sidebar-row")).toMatch(/thread-201$/),
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Back to controller: Main controller" }),
    );
    await vi.waitFor(() => expect(screen.router!.state.location.pathname).toContain("thread-200"));
  });

  it("shows recurring owners once, with phase history ordered by real activity after a shared timestamp update", async () => {
    using stack = new DisposableStack();
    const previous = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previous));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    vi.stubEnv("VITE_T3_SIDEBAR_AUTOMATIC_EXECUTION_SINCE", "2026-01-02T00:00:00Z");
    stack.defer(() => vi.unstubAllEnvs());
    const projectRow = project("Reports");
    const root = threadShell(projectRow.id, 810);
    const baseMs = Date.parse("2026-03-10T12:00:00Z");
    vi.setSystemTime(baseMs);
    stack.defer(() => vi.useRealTimers());
    const sharedUpdatedAt = new Date(baseMs - 60_000).toISOString();
    const children = [26, 27, 28, 29, 30].map((phase, i) => {
      const orig = threadShell(projectRow.id, 811 + i);
      const stamp = new Date(baseMs - (30 - phase + 1) * 3_600_000).toISOString();
      return {
        ...orig,
        title: "Phase " + phase,
        createdAt: stamp,
        updatedAt: sharedUpdatedAt,
        latestUserMessageAt: stamp,
        latestRun: null,
        latestUserAuthoredMessageAt: null,
        source: {
          ...orig.source,
          status: "completed" as const,
          launchedByThreadId: root.id,
          executionRole: "experiment",
          delivery: {
            role: "experiment",
            deliverable: "study-w" + phase + "-predictions",
            label: "Stage " + phase,
            revision: MessageId.make("r" + phase),
          },
        },
      };
    });
    vi.mocked(useProjects).mockReturnValue([projectRow]);
    vi.mocked(useQuietThreadShells).mockReturnValue([root, ...children]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(root.environmentId, root.id),
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Execution threads 5" }));
    const team = screen.getByRole("button", { name: "Team", exact: true });
    await expect.element(team).toHaveAttribute("aria-pressed", "true");
    await expect.element(screen.getByText("Stage 30")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Stage 29");
    const history = screen.getByRole("button", { name: "Execution history (4)" });
    await userEvent.click(history);
    await expect.element(screen.getByText("Stage 29")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Tasks", exact: true }));
    await expect
      .element(screen.getByRole("button", { name: "Execution history (2)" }))
      .toHaveAttribute("aria-expanded", "false");
    await vi.waitFor(() => {
      const names = Array.from(screen.container.querySelectorAll("[data-thread-item]"))
        .map((t) => t.textContent?.match(/Stage \d+/)?.[0])
        .filter(Boolean);
      expect(names).toEqual(["Stage 30", "Stage 29", "Stage 28"]);
    });
  });

  it("folds completed native subagents into history while keeping role seats and running subagents visible", async () => {
    using stack = new DisposableStack();
    const previous = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previous));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    vi.stubEnv("VITE_T3_SIDEBAR_AUTOMATIC_EXECUTION_SINCE", "2026-01-02T00:00:00Z");
    stack.defer(() => vi.unstubAllEnvs());
    const projectRow = project("Media");
    const root = { ...threadShell(projectRow.id, 910), title: "Content controller" };
    const baseMs = Date.parse("2026-03-10T12:00:00Z");
    vi.setSystemTime(baseMs);
    stack.defer(() => vi.useRealTimers());
    const makePeer = (index: number, role: "backend" | "reviewer" | "paper", title: string) => {
      const orig = threadShell(projectRow.id, 911 + index);
      const stamp = new Date(baseMs - (index + 1) * 60_000).toISOString();
      return {
        ...orig,
        title,
        createdAt: stamp,
        updatedAt: stamp,
        latestUserMessageAt: stamp,
        latestRun: null,
        latestUserAuthoredMessageAt: null,
        source: {
          ...orig.source,
          status: "completed" as const,
          launchedByThreadId: root.id,
          executionRole: role,
          ...(role === "backend"
            ? {
                delivery: {
                  role,
                  deliverable: `${role}-main`,
                  label: title,
                  revision: MessageId.make(`rev-${role}`),
                },
              }
            : { advisory: true as const }),
        },
      };
    };
    const peers = [
      makePeer(0, "backend", "Backend seat"),
      makePeer(1, "reviewer", "Reviewer seat"),
      makePeer(2, "paper", "Paper seat"),
    ];
    const subagents = Array.from({ length: 12 }, (_, index) => {
      const orig = threadShell(projectRow.id, 920 + index);
      const stamp = new Date(baseMs - (index + 10) * 60_000).toISOString();
      const running = index < 2;
      return {
        ...orig,
        title: running ? `Running Artist ${index + 1}` : `Done Artist ${index - 1}`,
        createdAt: stamp,
        updatedAt: stamp,
        latestUserMessageAt: stamp,
        latestRun: null,
        latestUserAuthoredMessageAt: null,
        lineage: {
          parentThreadId: root.id,
          relationshipToParent: "subagent" as const,
          rootThreadId: root.id,
        },
        ...(running
          ? {
              runtime: {
                status: "running" as const,
                activeRunId: null,
                providerInstanceId: root.providerInstanceId,
                providerName: "Antigravity",
                lastError: null,
                updatedAt: stamp,
              },
            }
          : {}),
        source: {
          ...orig.source,
          creationSource: "provider" as const,
          status: running ? ("running" as const) : ("completed" as const),
        },
      };
    });
    vi.mocked(useProjects).mockReturnValue([projectRow]);
    vi.mocked(useQuietThreadShells).mockReturnValue([root, ...peers, ...subagents]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(root.environmentId, root.id),
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Execution threads 15" }));
    await expect
      .element(screen.getByRole("button", { name: "Team", exact: true }))
      .toHaveAttribute("aria-pressed", "true");
    await expect.element(screen.getByText("Backend seat")).toBeVisible();
    await expect.element(screen.getByText("Reviewer seat")).toBeVisible();
    await expect.element(screen.getByText("Paper seat")).toBeVisible();
    await expect.element(screen.getByText("Running Artist 1")).toBeVisible();
    await expect.element(screen.getByText("Running Artist 2")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Done Artist 1");

    const history = screen.getByRole("button", { name: "Execution history (10)" });
    await expect.element(history).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(history);
    await expect.element(screen.getByText("Done Artist 1")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Done Artist 10");
    await expect
      .element(screen.getByRole("button", { name: "Show all 10 previous sessions" }))
      .toBeVisible();
    await userEvent.click(history);
    await expect.element(history).toHaveAttribute("aria-expanded", "false");

    await userEvent.click(screen.getByRole("button", { name: "Tasks", exact: true }));
    await expect
      .element(screen.getByRole("button", { name: "Execution history (10)" }))
      .toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByText("Backend seat")).toBeVisible();
    await expect.element(screen.getByText("Running Artist 1")).toBeVisible();
    await vi.waitFor(() => {
      const names = Array.from(screen.container.querySelectorAll("[data-thread-item]")).map(
        (node) => node.textContent ?? "",
      );
      expect(names.some((text) => text.includes("Done Artist 1"))).toBe(false);
    });
    await vi.waitFor(() => expect(screen.container.textContent).not.toContain("Done Artist 1"));
  });

  it("keeps outstanding work visible and finds folded role history from search", async () => {
    using stack = new DisposableStack();
    vi.setSystemTime(Date.parse("2026-03-10T12:00:00Z"));
    stack.defer(() => vi.useRealTimers());
    const previous = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previous));
    vi.stubEnv("VITE_T3_SIDEBAR_AUTOMATIC_EXECUTION_SINCE", "2026-01-02T00:00:00Z");
    stack.defer(() => vi.unstubAllEnvs());
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    const group = project("Research");
    const owner = threadShell(group.id, 650);
    const workers = ["Early check", "Pending issue", "Latest check"].map((title, i) => {
      const shell = threadShell(group.id, 651 + i);
      return {
        ...shell,
        title,
        createdAt: "2026-01-0" + (3 + i) + "T00:00:00Z",
        hasPendingApprovals: i === 1,
        source: { ...shell.source, launchedByThreadId: owner.id, executionRole: "methods" },
      };
    });
    vi.mocked(useProjects).mockReturnValue([group]);
    vi.mocked(useQuietThreadShells).mockReturnValue([owner, ...workers]);
    const route = (target: EnvironmentThreadShell) =>
      vi.mocked(useThreadRouteTarget).mockReturnValue({
        kind: "server",
        threadRef: scopeThreadRef(target.environmentId, target.id),
      });
    route(owner);
    const tree = () => (
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    );
    await using screen = await render(tree());
    const groupButton = screen.getByRole("button", { name: "Execution threads 3" });
    await expect.element(groupButton).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(groupButton);
    await expect.element(groupButton).toHaveAttribute("aria-expanded", "true");
    const tasks = screen.getByRole("button", { name: "Tasks", exact: true });
    const roles = screen.getByRole("button", { name: "Roles", exact: true });
    await expect.element(tasks).toHaveAttribute("aria-pressed", "true");
    const allHistory = screen.getByRole("button", { name: "Execution history (1)" });
    await expect.element(allHistory).toHaveAttribute("aria-expanded", "false");
    expect(screen.container.textContent).not.toContain("Early check");
    await userEvent.click(allHistory);
    await expect.element(screen.getByText("Early check")).toBeVisible();
    await userEvent.click(roles);
    await expect.element(roles).toHaveAttribute("aria-pressed", "true");
    expect(JSON.parse(localStorage.getItem("t3code:sidebar:role-views:v1") ?? "{}")).toHaveProperty(
      scopedThreadKey(scopeThreadRef(owner.environmentId, owner.id)),
      true,
    );
    const history = screen.getByRole("button", { name: "Methods researcher history (1)" });
    await expect.element(history).toHaveAttribute("aria-expanded", "false");
    await expect.element(screen.getByText("Pending issue")).toBeVisible();
    await expect.element(screen.getByText("Latest check")).toBeVisible();
    await vi.waitFor(() => expect(screen.container.textContent).not.toContain("Early check"));
    await userEvent.click(history);
    await expect.element(screen.getByText("Early check")).toBeVisible();
    await userEvent.click(history);
    const input = screen.getByRole("combobox", { name: "Search threads" });
    await userEvent.fill(input, "Early check");
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[role="option"]')?.textContent).toContain(
        "Early check",
      ),
    );
    await userEvent.fill(input, "");
    route(workers[0]!);
    await screen.rerender(tree());
    await expect.element(screen.getByText("Early check")).toBeVisible();
    await userEvent.click(groupButton);
    await expect.element(groupButton).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(screen.getByRole("button", { name: "Locate current thread" }));
    await expect.element(screen.getByText("Early check")).toBeVisible();
    const experiment = threadShell(group.id, 660);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      owner,
      ...workers,
      {
        ...experiment,
        title: "First protocol",
        createdAt: "2026-01-07T00:00:00Z",
        // A current team member must be inside the 72-hour idle window on any test date.
        latestUserMessageAt: "2026-03-10T11:00:00Z",
        source: {
          ...experiment.source,
          status: "completed" as const,
          launchedByThreadId: owner.id,
          executionRole: "experiment",
          delivery: {
            role: "experiment",
            deliverable: "scorer",
            revision: MessageId.make("new-score"),
            label: "Check score drift",
          },
        },
      },
    ]);
    await screen.rerender(tree());
    await expect.element(screen.getByText("Experiment owner")).toBeVisible();
    await expect.element(screen.getByText("Check score drift")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: /Check score drift.*First protocol/ }))
      .toBeVisible();
    await userEvent.click(tasks);
    await expect.element(screen.getByText("Check score drift")).toBeVisible();
    await expect.element(screen.getByText("Experiment owner")).toBeVisible();
    await expect.element(screen.getByText("Early check")).toBeVisible();
    await userEvent.fill(input, "scorer");
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[role="option"]')?.textContent).toContain(
        "Check score drift",
      ),
    );
    await userEvent.fill(input, "Experiment owner");
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[role="option"]')?.textContent).toContain(
        "First protocol",
      ),
    );
    await userEvent.fill(input, "");
    await userEvent.click(screen.getByRole("button", { name: "Execution threads 4" }));
    await userEvent.click(screen.getByRole("button", { name: /Need attention: 1.*Pending issue/ }));
    await vi.waitFor(() => expect(screen.router!.state.location.pathname).toContain("thread-652"));
    await expect
      .element(screen.getByRole("button", { name: "Execution threads 4" }))
      .toHaveAttribute("aria-expanded", "true");
  });

  it("automatically shows new confirmed launches and subagents under their controller", async () => {
    using stack = new DisposableStack();
    const previous = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previous));
    vi.stubEnv("VITE_T3_SIDEBAR_AUTOMATIC_EXECUTION_SINCE", "2026-01-02T00:00:00Z");
    stack.defer(() => vi.unstubAllEnvs());
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    const projectA = project("auto-controller");
    const projectB = project("auto-execution-worktree");
    const owner = { ...threadShell(projectA.id, 90), title: "Automatic controller" };
    const launchFixture = threadShell(projectB.id, 91);
    const launch = {
      ...launchFixture,
      title: "Confirmed new launch",
      createdAt: "2026-01-03T00:00:00Z",
      source: { ...launchFixture.source, launchedByThreadId: owner.id },
    };
    const old = {
      ...launch,
      id: ThreadId.make("thread-92"),
      title: "Older launch",
      createdAt: "2026-01-01T00:00:00Z",
    };
    const child = {
      ...makeThreadFixture({
        id: ThreadId.make("thread-93"),
        projectId: projectA.id,
        environmentId: projectA.environmentId,
        title: "Confirmed new subagent",
        lineage: {
          parentThreadId: owner.id,
          relationshipToParent: "subagent",
          rootThreadId: owner.id,
        },
      }),
      createdAt: "2026-01-03T01:00:00Z",
    };
    const unrelated = threadShell(projectB.id, 94);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(owner.environmentId, owner.id),
    });
    vi.mocked(useProjects).mockReturnValue([projectA, projectB]);
    vi.mocked(useQuietThreadShells).mockReturnValue([owner, launch, old, child, unrelated]);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const execution = screen.getByRole("button", { name: "Execution threads 2" });
    await expect.element(execution).toBeVisible();
    await userEvent.click(execution);
    const rowParent = (id: number) =>
      screen.container.querySelector<HTMLElement>(`[data-sidebar-row$="thread-${id}"]`)?.dataset
        .sidebarParent;
    await vi.waitFor(() => {
      expect(rowParent(91)).toMatch(/^execution-folder:/);
    });
    expect(rowParent(93)).toBeUndefined();
    const history = screen.getByRole("button", { name: "Execution history (1)" });
    await expect.element(history).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(history);
    await expect.element(history).toHaveAttribute("aria-expanded", "true");
    await vi.waitFor(() => {
      expect(rowParent(93)).toBe(`${rowParent(91)}:tasks`);
    });
    expect(rowParent(92)).toBeUndefined();
    expect(rowParent(94)).toBeUndefined();
  });

  it("shows a confirmed native execution only under its controller", async () => {
    using stack = new DisposableStack();
    const previous = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previous));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    const previousFolders = localStorage.getItem(SIDEBAR_EXECUTION_FOLDERS_KEY);
    stack.defer(() =>
      previousFolders === null
        ? localStorage.removeItem(SIDEBAR_EXECUTION_FOLDERS_KEY)
        : localStorage.setItem(SIDEBAR_EXECUTION_FOLDERS_KEY, previousFolders),
    );
    const workspace = project("native-owner-project");
    const owner = { ...threadShell(workspace.id, 80), title: "Owner" };
    const nativeChild = makeThreadFixture({
      environmentId: workspace.environmentId,
      projectId: workspace.id,
      id: ThreadId.make("thread-81"),
      title: "Confirmed native execution",
      lineage: {
        rootThreadId: owner.id,
        parentThreadId: owner.id,
        relationshipToParent: "subagent",
      },
      runtime: {
        status: "completed",
        activeRunId: null,
        providerInstanceId: owner.providerInstanceId,
        providerName: "Codex",
        lastError: null,
        updatedAt: owner.updatedAt,
      },
    });
    const keyOf = (thread: EnvironmentThreadShell) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    localStorage.setItem(
      SIDEBAR_EXECUTION_FOLDERS_KEY,
      JSON.stringify({ [keyOf(owner)]: [keyOf(nativeChild)] }),
    );
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(owner.environmentId, owner.id),
    });
    vi.mocked(useProjects).mockReturnValue([workspace]);
    vi.mocked(useQuietThreadShells).mockReturnValue([owner, nativeChild]);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const row = () =>
      screen.container.querySelector<HTMLElement>('[data-sidebar-row$="thread-81"]');
    const header = screen.getByRole("button", { name: "Execution threads 1" });
    await expect.element(header).toBeVisible();
    expect(row()).toBeNull();
    await userEvent.click(header);
    await vi.waitFor(() => expect(row()?.dataset.sidebarParent).toMatch(/^execution-folder:/));
    expect(screen.container.querySelector('[data-testid="project-completed-children"]')).toBeNull();
  });

  it("nests execution under its controller and allows dragging it out and back in", async () => {
    using stack = new DisposableStack();
    const previous = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previous));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    for (const key of [
      SIDEBAR_EXECUTION_FOLDERS_KEY,
      SIDEBAR_FOLDER_THREAD_ORDER_KEY,
      SIDEBAR_FOLDER_THREAD_PLACEMENT_KEY,
    ]) {
      const initial = localStorage.getItem(key);
      localStorage.removeItem(key);
      stack.defer(() =>
        initial === null ? localStorage.removeItem(key) : localStorage.setItem(key, initial),
      );
    }
    const projectA = project("controller-project");
    const projectB = project("execution-worktree");
    const controller = threadShell(projectA.id, 70);
    const worker = threadShell(projectB.id, 71);
    const controllerRef = scopeThreadRef(projectA.environmentId, controller.id);
    const controllerKey = scopedThreadKey(controllerRef);
    const workerKey = scopedThreadKey(scopeThreadRef(projectB.environmentId, worker.id));
    localStorage.setItem(
      SIDEBAR_EXECUTION_FOLDERS_KEY,
      JSON.stringify({ [controllerKey]: [workerKey] }),
    );
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: controllerRef });
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    vi.mocked(useProjects).mockReturnValue([projectA, projectB]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      controller,
      worker,
      threadShell(projectB.id, 72),
    ]);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const workerRow = () =>
      screen.container.querySelector<HTMLElement>('[data-sidebar-row$="thread-71"]');
    const header = () =>
      screen.container.querySelector<HTMLButtonElement>(
        '[data-testid="sidebar-execution-folder"] button',
      );
    await vi.waitFor(() => expect(header()?.dataset.sidebarParent).toBe(controllerKey));
    expect(workerRow()).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /^Execution threads/ }));
    await vi.waitFor(() =>
      expect(workerRow()?.dataset.sidebarParent).toBe(header()?.dataset.sidebarRow),
    );
    const dragWorker = async (to: RegExp) => {
      await userEvent.hover(screen.getByRole("button", { name: "Reorder Thread 71" }));
      await commands.pointerDown();
      try {
        await userEvent.hover(screen.getByRole("button", { name: to }));
      } finally {
        await commands.pointerUp();
      }
    };
    await dragWorker(/^execution-worktree/);
    await vi.waitFor(() =>
      expect(workerRow()?.dataset.sidebarParent).toMatch(/execution-worktree$/),
    );
    expect(JSON.parse(localStorage.getItem(SIDEBAR_EXECUTION_FOLDERS_KEY)!)[controllerKey]).toEqual(
      [],
    );
    await dragWorker(/^Execution threads/);
    await vi.waitFor(() =>
      expect(workerRow()?.dataset.sidebarParent).toBe(header()?.dataset.sidebarRow),
    );
    expect(JSON.parse(localStorage.getItem(SIDEBAR_EXECUTION_FOLDERS_KEY)!)[controllerKey]).toEqual(
      [workerKey],
    );
  });

  it("moves a thread to project history and another project, and remembers the move", async () => {
    using stack = new DisposableStack();
    const previous = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previous));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    for (const key of [SIDEBAR_FOLDER_THREAD_ORDER_KEY, SIDEBAR_FOLDER_THREAD_PLACEMENT_KEY]) {
      const initial = localStorage.getItem(key);
      localStorage.removeItem(key);
      stack.defer(() =>
        initial === null ? localStorage.removeItem(key) : localStorage.setItem(key, initial),
      );
    }
    const source = project("drag-source");
    const destination = project("drag-destination");
    const target = {
      ...threadShell(source.id, 41),
      latestUserMessageAt: "2026-12-01T00:00:00.000Z",
    };
    const current = threadShell(source.id, 40);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(source.environmentId, current.id),
    });
    vi.mocked(useEnvironmentScope).mockReturnValue(true);
    vi.mocked(useProjects).mockReturnValue([source, destination]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      current,
      target,
      threadShell(source.id, 42),
      threadShell(source.id, 43),
      threadShell(source.id, 44),
      threadShell(destination.id, 45),
    ]);
    const view = () => (
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    );
    await using screen = await render(view());
    const thread = () =>
      screen.container.querySelector<HTMLElement>('[data-sidebar-row$="thread-41"]');
    const dragTo = async (targetName: RegExp) => {
      await userEvent.hover(screen.getByRole("button", { name: "Reorder Thread 41" }));
      await commands.pointerDown();
      try {
        await userEvent.hover(screen.getByRole("button", { name: targetName }));
      } finally {
        await commands.pointerUp();
      }
    };
    await vi.waitFor(() => expect(thread()?.dataset.sidebarParent).toContain("drag-source"));
    const beforeCurrent = () => {
      const currentRow = screen.container.querySelector('[data-sidebar-row$="thread-40"]')!;
      return !!(thread()!.compareDocumentPosition(currentRow) & Node.DOCUMENT_POSITION_FOLLOWING);
    };
    const originalOrder = beforeCurrent();
    await dragTo(/^Thread 40/);
    await vi.waitFor(() => expect(beforeCurrent()).toBe(!originalOrder));

    await dragTo(/^More threads/);
    await vi.waitFor(() => expect(thread()?.dataset.sidebarParent).toMatch(/drag-source:history$/));
    await dragTo(/^drag-destination/);
    await vi.waitFor(() => expect(thread()?.dataset.sidebarParent).toMatch(/drag-destination$/));
    const persisted = JSON.parse(localStorage.getItem(SIDEBAR_FOLDER_THREAD_PLACEMENT_KEY) ?? "{}");
    expect(Object.values(persisted)).toEqual([
      { projectKey: expect.stringMatching(/drag-destination$/), section: "preview" },
    ]);
    await using reopened = await render(view());
    await userEvent.click(reopened.getByRole("button", { name: /^drag-destination/ }));
    await vi.waitFor(() => {
      const row = reopened.container.querySelector<HTMLElement>('[data-sidebar-row$="thread-41"]');
      expect(row?.dataset.sidebarParent).toMatch(/drag-destination$/);
    });
  });

  it("keeps the current project's essentials visible and folds its remaining threads", async () => {
    using stack = new DisposableStack();
    const previous = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previous));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    const current = project("compact-current");
    const other = project("compact-other");
    const threads = Array.from({ length: 7 }, (_, i) => ({
      ...threadShell(current.id, i),
      createdAt: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00Z`,
      latestUserMessageAt: `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00Z`,
    }));
    threads[1] = { ...threads[1]!, pinnedAt: "2026-02-01T00:00:00Z" };
    vi.mocked(useProjects).mockReturnValue([current, other]);
    vi.mocked(useQuietThreadShells).mockReturnValue([...threads, threadShell(other.id, 30)]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(current.environmentId, threads[0]!.id),
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const more = () =>
      screen.container.querySelector<HTMLButtonElement>('[data-testid="project-more-threads"]');
    await vi.waitFor(() => expect(more()).not.toBeNull());
    const content = () => screen.container.textContent ?? "";
    expect(content()).toContain("Thread 0");
    expect(content()).toContain("Thread 1");
    expect(content()).toContain("Thread 6");
    expect(content()).not.toContain("Thread 2");
    expect(content()).not.toContain("Thread 30");
    await act(() => more()!.click());
    await vi.waitFor(() => expect(content()).toContain("Thread 2"));
    expect(content()).not.toContain("Thread 30");
  });

  it("shows completed child threads only in their own project's disclosure", async () => {
    using stack = new DisposableStack();
    const previous = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previous));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    const first = project("child-threads-first");
    const second = project("child-threads-second");
    const firstParent = threadShell(first.id, 20);
    const secondParent = threadShell(second.id, 21);
    const child = (
      parent: EnvironmentThreadShell,
      index: number,
      status: "completed" | "running",
    ) =>
      makeThreadFixture({
        environmentId: parent.environmentId,
        id: ThreadId.make(`thread-${index}`),
        projectId: parent.projectId,
        title: `Child ${index}`,
        lineage: {
          rootThreadId: parent.id,
          parentThreadId: parent.id,
          relationshipToParent: "subagent",
        },
        runtime: {
          status,
          activeRunId: null,
          providerInstanceId: parent.providerInstanceId,
          providerName: "Codex",
          lastError: null,
          updatedAt: parent.createdAt,
        },
      });
    const finished = child(firstParent, 22, "completed");
    const running = child(firstParent, 23, "running");
    const siblingProject = child(secondParent, 24, "completed");
    const consultationTitle = "You are being consulted by another local AI agent.";
    const stamped = "2026-01-02T00:00:00.000Z";
    const imported = makeThreadFixture({
      ...threadShell(first.id, 25),
      title: consultationTitle,
      settledOverride: "settled",
      settledAt: stamped,
    });
    const legacyConsultation = {
      ...imported,
      source: {
        ...imported.source,
        historyOrigin: "v1_import" as const,
        creationSource: "server" as const,
        createdBy: "system" as const,
      },
    };
    const ordinaryThread = {
      ...threadShell(first.id, 26),
      title: consultationTitle,
    };
    vi.mocked(useProjects).mockReturnValue([first, second]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      firstParent,
      secondParent,
      finished,
      running,
      siblingProject,
      legacyConsultation,
      ordinaryThread,
    ]);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const disclosure = () =>
      screen.container.querySelector<HTMLDetailsElement>(
        '[data-testid="project-completed-children"]:has(summary)',
      );
    const consultations = () =>
      (screen.container.textContent ?? "").split(consultationTitle).length - 1;
    await userEvent.click(screen.getByRole("button", { name: /^child-threads-first/ }));
    await vi.waitFor(() => expect(disclosure()).not.toBeNull());
    expect(disclosure()!.open).toBe(false);
    expect(screen.container.textContent).not.toContain("Child 22");
    expect(consultations()).toBe(1);
    const firstDetails = [
      ...screen.container.querySelectorAll<HTMLDetailsElement>(
        '[data-testid="project-completed-children"]',
      ),
    ].find((details) => details.dataset.projectKey?.includes(first.id))!;
    await act(() => firstDetails.querySelector("summary")!.click());
    await vi.waitFor(() => expect(firstDetails.textContent).toContain("Child 22"));
    expect(firstDetails.textContent).not.toContain("Child 23");
    expect(firstDetails.textContent).not.toContain("Child 24");
    expect(firstDetails.textContent).toContain(consultationTitle);
    expect(consultations()).toBe(2);
    expect(screen.container.textContent).toContain("Thread 20");
    await act(() => firstDetails.querySelector("summary")!.click());
    await vi.waitFor(() => expect(firstDetails.textContent).not.toContain("Child 22"));
    expect(consultations()).toBe(1);
  });

  it("keeps pinned, snoozed and settled rows only in their project folders", async () => {
    using stack = new DisposableStack();
    const previous = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previous));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    const group = project("folder-history");
    const other = project("folder-pinned");
    const stamp = "2026-01-01T00:00:00.000Z";
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(useProjects).mockReturnValue([group, other]);
    const previousConfigs = vi.mocked(useServerConfigs).getMockImplementation()!;
    stack.defer(() => vi.mocked(useServerConfigs).mockImplementation(previousConfigs));
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [group.environmentId, { environment: { capabilities: {} } } as EnvironmentServerConfig],
      ]),
    );
    vi.mocked(useQuietThreadShells).mockReturnValue([
      { ...threadShell(group.id, 0), settledOverride: "settled", settledAt: stamp },
      { ...threadShell(other.id, 1), pinnedAt: stamp },
      { ...threadShell(group.id, 2), snoozedAt: stamp, snoozedUntil: "2099-01-01T00:00:00Z" },
      { ...threadShell(group.id, 3), archivedAt: stamp },
    ]);
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const parentOf = (title: string) =>
      [...screen.container.querySelectorAll("[data-thread-item]")]
        .filter((row) => row.textContent?.includes(title))
        .map((row) =>
          row.querySelector("[data-sidebar-parent]")?.getAttribute("data-sidebar-parent"),
        );
    expect(parentOf("Thread 1")).toEqual([]);
    await userEvent.click(screen.getByRole("button", { name: /^folder-pinned/ }));
    await userEvent.click(screen.getByRole("button", { name: /^folder-history/ }));
    await vi.waitFor(() =>
      expect(parentOf("Thread 0")).toEqual([expect.stringMatching(/^folder:/)]),
    );
    expect(parentOf("Thread 2")).toEqual(parentOf("Thread 0"));
    expect(parentOf("Thread 1")).toEqual([expect.stringMatching(/^folder:/)]);
    expect(parentOf("Thread 1")).not.toEqual(parentOf("Thread 0"));
    expect(parentOf("Thread 3")).toEqual([]);
    const folder = screen.container.querySelector<HTMLButtonElement>(
      `[data-sidebar-row="${parentOf("Thread 0")[0]}"]`,
    )!;
    await act(() => folder.click());
    await vi.waitFor(() => expect(parentOf("Thread 2")).toEqual([]));
    expect(parentOf("Thread 1")).toHaveLength(1);
    await act(() => folder.click());
    await vi.waitFor(() => expect(parentOf("Thread 2")).toHaveLength(1));
  });

  it("keeps pinned rows on top, then live and unread ones, and shows only the open coordinator's executions", async () => {
    using stack = new DisposableStack();
    const previous = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previous));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    vi.stubEnv("VITE_T3_SIDEBAR_AUTOMATIC_EXECUTION_SINCE", "2026-01-02T00:00:00Z");
    stack.defer(() => vi.unstubAllEnvs());
    const group = project("order");
    const at = (hour: number) => `2026-03-10T${String(hour).padStart(2, "0")}:00:00Z`;
    const row = (index: number, title: string, hour: number) => ({
      ...threadShell(group.id, 500 + index),
      title,
      createdAt: at(hour),
    });
    const runtime = {
      status: "running" as const,
      activeRunId: null,
      providerInstanceId: threadShell(group.id, 0).providerInstanceId,
      providerName: "Codex",
      lastError: null,
      updatedAt: at(1),
    };
    const run = {
      runId: RunId.make("run"),
      status: "completed" as const,
      requestedAt: at(1),
      startedAt: at(1),
      completedAt: at(8),
      assistantMessageId: null,
    };
    const pinned = { ...row(0, "Pinned idle", 1), pinnedAt: at(1), pinOrderKey: "a" };
    const pinnedBusy = {
      ...row(1, "Pinned busy", 9),
      pinnedAt: at(1),
      pinOrderKey: "b",
      runtime,
    };
    const waiting = { ...row(2, "Waiting on peers", 3), runtime, blockedOnThreadWait: true };
    const unread = { ...row(3, "Unread result", 2), latestRun: run, lastVisitedAt: at(7) };
    const idle = [4, 5, 6, 7].map((i) => row(i, `Idle ${i}`, 10 + i));
    const worker = row(8, "Peer result", 4);
    const peer = {
      ...worker,
      latestRun: run,
      lastVisitedAt: at(7),
      source: { ...worker.source, launchedByThreadId: pinned.id },
    };
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(group.environmentId);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([group.environmentId]);
    vi.mocked(useProjects).mockReturnValue([group]);
    vi.mocked(useQuietThreadShells).mockReturnValue([
      ...idle,
      unread,
      waiting,
      pinnedBusy,
      pinned,
      peer,
    ]);
    const tree = () => (
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    );
    await using screen = await render(tree());
    const names = /Pinned idle|Pinned busy|Waiting on peers|Unread result|Idle \d|Peer result/;
    const titles = () =>
      [...screen.container.querySelectorAll("[data-thread-item]:not([inert])")].map(
        (item) => item.textContent?.match(names)?.[0],
      );
    const alwaysShown = ["Pinned idle", "Pinned busy", "Waiting on peers", "Unread result"];
    await vi.waitFor(() => expect(titles()).toEqual([]));
    const header = screen.getByRole("button", { name: /^order/ });
    expect(header.element().textContent).toContain("Running 2");
    expect(header.element().textContent).toContain("done");
    await userEvent.click(header);
    await vi.waitFor(() =>
      expect(titles()).toEqual([...alwaysShown, "Idle 7", "Idle 6", "Idle 5"]),
    );
    await expect
      .element(screen.getByRole("button", { name: "Execution threads 1" }))
      .toHaveAttribute("aria-expanded", "false");
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(pinned.environmentId, pinned.id),
    });
    await screen.rerender(tree());
    await expect
      .element(screen.getByRole("button", { name: "Execution threads 1" }))
      .toHaveAttribute("aria-expanded", "false");
  });

  it("moves an older working row above an idle row until the work finishes", async () => {
    using stack = new DisposableStack();
    const previous = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previous));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    const group = project("activity");
    const newer = { ...threadShell(group.id, 0), createdAt: "2026-11-29T00:00:00Z" };
    const older = { ...threadShell(group.id, 1), createdAt: "2026-01-01T00:00:00Z" };
    vi.mocked(useThreadRouteTarget).mockReturnValue(null);
    const runtime = {
      status: "running" as const,
      activeRunId: null,
      providerInstanceId: older.providerInstanceId,
      providerName: "Codex",
      lastError: null,
      updatedAt: newer.createdAt,
    };
    vi.mocked(usePrimaryEnvironmentId).mockReturnValue(group.environmentId);
    vi.mocked(useConnectedEnvironmentIds).mockReturnValue([group.environmentId]);
    vi.mocked(useProjects).mockReturnValue([group]);
    vi.mocked(useQuietThreadShells).mockReturnValue([newer, { ...older, runtime }]);
    const tree = () => (
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>
    );
    await using screen = await render(tree());
    await userEvent.click(screen.getByRole("button", { name: /^activity/ }));
    const titles = () =>
      [...screen.container.querySelectorAll("[data-thread-item]")].map(
        (row) => row.textContent?.match(/Thread [01]/)?.[0],
      );
    await vi.waitFor(() => expect(titles()).toEqual(["Thread 1", "Thread 0"]));
    vi.mocked(useQuietThreadShells).mockReturnValue([newer, older]);
    await screen.rerender(tree());
    await vi.waitFor(() => expect(titles()).toEqual(["Thread 0", "Thread 1"]));
  });
});

describe("sidebar render isolation", () => {
  // regression: #33100 Cmd+J re-rendered every sidebar row, which took hundreds of ms with many threads
  it("does not re-render thread rows when a quick Mod shortcut opens and focuses the terminal", async () => {
    using stack = new DisposableStack();
    const activeProject = project("active");
    const threads = Array.from({ length: 5 }, (_, index) => threadShell(activeProject.id, index));
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    threads.unshift(threadShell(activeProject.id, 100));
    // A real wall-clock minute tick mid-test re-renders every row and reads as a leak.
    vi.mocked(useNowMinute).mockReturnValue("2026-01-01T00:00");
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    const terminal = document.createElement("div");
    terminal.dataset.terminalOwner = "drawer";
    const terminalInput = document.createElement("textarea");
    terminal.append(terminalInput);
    document.body.append(terminal);
    stack.defer(() => terminal.remove());
    stack.defer(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, false));
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    await expect.element(screen.getByText("Thread 4").first()).toBeInTheDocument();
    const rowRenders = () => vi.mocked(SortableThreadRow).mock.calls.length;

    using _timers = fakeTimers();
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const beforeShortcut = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => useTerminalUiStateStore.getState().setTerminalOpen(routeThreadRef, true));
    await act(() => terminalInput.focus());
    await userEvent.keyboard(`{/${modifier}}`);
    await act(() => terminalInput.blur());
    expect(
      rowRenders() - beforeShortcut,
      "thread rows re-rendered while opening the terminal with a quick Mod shortcut",
    ).toBe(0);

    const jumpLabelsSince = (start: number) =>
      vi
        .mocked(SortableThreadRow)
        .mock.calls.slice(start)
        .map(([props]) => props.jumpLabel)
        .filter((label) => label !== null);
    const beforeHold = rowRenders();
    await userEvent.keyboard(`{${modifier}>}`);
    await act(() => vi.advanceTimersByTime(THREAD_JUMP_HINT_SHOW_DELAY_MS));
    expect(jumpLabelsSince(beforeHold), "holding Mod showed no jump hints").toHaveLength(2);
    const beforeRelease = rowRenders();
    await userEvent.keyboard(`{/${modifier}}`);
    expect(rowRenders()).toBeGreaterThan(beforeRelease);
    expect(jumpLabelsSince(beforeRelease)).toEqual([]);
  });
});

describe("sidebar thread rename", () => {
  // regression: #35151 an untouched rename wrote back the title it opened with over a newer one
  it.each(["{Enter}", "{Tab}"])(
    "ending an untouched rename with %s keeps a title that arrived while it was open",
    async (finish) => {
      const activeProject = project("active");
      const routeThreadRef: ScopedThreadRef = {
        environmentId: activeProject.environmentId,
        threadId: ThreadId.make("thread-0"),
      };
      const shellTitled = (title: string) => ({ ...threadShell(activeProject.id, 0), title });
      const updateMetadata = vi.fn().mockResolvedValue({ _tag: "Success" });
      vi.mocked(useOrchestrationCommand).mockReturnValue(updateMetadata);
      vi.mocked(readEnvironmentScope).mockReturnValue(true);
      vi.mocked(useEnvironmentScope).mockReturnValue(true);
      vi.mocked(useProjects).mockReturnValue([activeProject]);
      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Fix the login redirect")]);
      vi.mocked(useThreadRouteTarget).mockReturnValue({
        kind: "server",
        threadRef: routeThreadRef,
      });
      vi.mocked(useHandleNewThread).mockReturnValue({
        activeDraftThread: null,
        activeThread: null,
        defaultProjectRef: {
          environmentId: activeProject.environmentId,
          projectId: activeProject.id,
        },
        defaultProjectFallbackReady: true,
        handleNewThread: vi.fn().mockResolvedValue(null),
        routeDraftId: null,
        routeThreadRef,
      });
      const tree = () => (
        <SidebarProvider>
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </SidebarProvider>
      );
      await using screen = await render(tree());
      await userEvent.dblClick(screen.getByText("Fix the login redirect").first());
      const input = screen.getByRole("textbox", { name: "Thread title" });
      await expect.element(input).toHaveValue("Fix the login redirect");

      vi.mocked(useQuietThreadShells).mockReturnValue([shellTitled("Generated title")]);
      await screen.rerender(tree());
      await userEvent.keyboard(finish);

      await expect.element(input).not.toBeInTheDocument();
      expect(updateMetadata).not.toHaveBeenCalled();
    },
  );
});

describe("sidebar thread click", () => {
  // regression: #40715 macOS counts quick clicks on different rows, so the next row got detail 2 and was ignored
  it("opens another thread when the click arrives with a double-click count", async () => {
    const activeProject = project("active");
    const threads = [threadShell(activeProject.id, 0), threadShell(activeProject.id, 1)];
    const routeThreadRef: ScopedThreadRef = {
      environmentId: activeProject.environmentId,
      threadId: threads[0]!.id,
    };
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef: routeThreadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
      { router: "/local/thread-0" },
    );
    const navigate = vi.spyOn(screen.router!, "navigate").mockResolvedValue(undefined);

    const openRow = screen.getByText("Thread 0").first().element();
    await act(() => {
      openRow.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }),
      );
    });
    expect(navigate).not.toHaveBeenCalled();

    const row = screen.getByText("Thread 1").first().element();
    await act(() => {
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 2 }));
    });

    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ params: expect.objectContaining({ threadId: "thread-1" }) }),
    );
  });
});

describe("sidebar thread menu", () => {
  it("tells the menu whether the keyboard opened it", async () => {
    const activeProject = project("active");
    const thread = threadShell(activeProject.id, 0);
    const threadRef = { environmentId: activeProject.environmentId, threadId: thread.id };
    const show = vi.fn().mockResolvedValue(null);
    vi.mocked(readLocalApi).mockReturnValue({ contextMenu: { show } } as unknown as LocalApi);
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue([thread]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({ kind: "server", threadRef });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: threadRef,
    });
    await using screen = await render(
      <SidebarProvider>
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const row = screen.getByText("Thread 0").first();
    await expect.element(row).toBeInTheDocument();
    row.element().closest<HTMLElement>("[data-sidebar-row]")!.focus();
    await userEvent.keyboard("{Shift>}{F10}{/Shift}");
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(1));
    expect(show.mock.lastCall?.[2]).toBe("keyboard");
    await userEvent.click(row, { button: "right" });
    await vi.waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    expect(show.mock.lastCall?.[2]).toBe("mouse");
  });
});

describe("sidebar settled pagination", () => {
  it("keeps the viewport in place when showing more settled threads", async () => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const focusController = createWorkspaceFocusController(document);
    stack.defer(() => focusController.dispose());
    let loading = false;
    const originalShelf = vi.mocked(shelfHooks.useOlderSettledShelf).getMockImplementation()!;
    using _shelf = vi.spyOn(shelfHooks, "useOlderSettledShelf").mockImplementation((input) => ({
      ...originalShelf(input),
      loading,
      retry: () => {
        loading = true;
      },
    }));
    const activeProject = project("active");
    const threads = Array.from({ length: 70 }, (_, index) =>
      makeThreadFixture({
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
        id: ThreadId.make(`settled-${index}`),
        title: `Settled thread ${index}`,
        settledOverride: "settled",
        settledAt: "2026-01-01T00:00:00.000Z",
      }),
    );
    threads.unshift(threadShell(activeProject.id, 100));
    vi.mocked(useProjects).mockReturnValue([activeProject]);
    vi.mocked(useQuietThreadShells).mockReturnValue(threads);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useHandleNewThread).mockReturnValue({
      activeDraftThread: null,
      activeThread: null,
      defaultProjectRef: {
        environmentId: activeProject.environmentId,
        projectId: activeProject.id,
      },
      defaultProjectFallbackReady: true,
      handleNewThread: vi.fn().mockResolvedValue(null),
      routeDraftId: null,
      routeThreadRef: { environmentId: activeProject.environmentId, threadId: threads[0]!.id },
    });
    vi.mocked(useServerConfigs).mockReturnValue(
      new Map([
        [
          activeProject.environmentId,
          {
            scratchWorkspaceRoot: null,
            shellThreadFamilies: false,
          } as unknown as EnvironmentServerConfig,
        ],
      ]),
    );
    await using screen = await render(
      <SidebarProvider
        {...workspaceAreaProps("sidebar", 0, "Threads")}
        style={{ height: 400, minHeight: 400 }}
      >
        <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
      </SidebarProvider>,
    );
    const shelf = screen.container.querySelector<HTMLElement>(
      '[data-sidebar-row="shelf:settled"]',
    )!;
    if (shelf.getAttribute("aria-expanded") === "false") await act(() => shelf.click());
    const more = screen.getByRole("button", { name: "Show 25 more", exact: true });
    await expect.element(more).toBeInTheDocument();
    const moreButton = more.element() as HTMLButtonElement;
    const viewport = moreButton.closest<HTMLElement>('[data-slot="scroll-area-viewport"]')!;
    viewport.style.height = "300px";
    viewport.style.maxHeight = "300px";
    moreButton.scrollIntoView({ block: "nearest" });
    const before = viewport.scrollTop;
    expect(before).toBeGreaterThan(0);
    moreButton.focus({ preventScroll: true });
    await act(() => moreButton.click());
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Loading", exact: true }))
      .toHaveFocus();
    expect(viewport.scrollTop).toBe(before);
    const loadedRows = screen.container.querySelectorAll("[data-thread-item]").length;
    await act(() => moreButton.click());
    expect(screen.container.querySelectorAll("[data-thread-item]")).toHaveLength(loadedRows);
  });
});
