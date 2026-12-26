import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { DEFAULT_CLIENT_SETTINGS, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { commands, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { __setClientSettingsForTests, getClientSettings } from "../../hooks/useSettings";
import { useThreadRouteTarget } from "../../hooks/useThreadRouteTarget";
import appCss from "../../index.css?inline";
import { useProjects, useQuietThreadShells } from "../../state/entities";
import { useEnvironmentScope } from "../../state/session";
import { makeThreadFixture } from "../../test-fixtures";
import type { Project } from "../../types";
import Sidebar from "../Sidebar";
import { SidebarProvider } from "../ui/sidebar";
import { SIDEBAR_EXECUTION_FOLDERS_KEY } from "./sidebarExecutionFolders";
import { SIDEBAR_FOLDER_THREAD_ORDER_KEY } from "./sidebarFolderOrder";

vi.mock("../../state/entities", { spy: true });
vi.mock("../../hooks/useThreadRouteTarget", { spy: true });
vi.mock("../../state/session", { spy: true });
vi.mock("./SidebarChrome", () => ({
  SidebarChromeHeader: () => null,
  SidebarChromeFooter: () => null,
}));

const environmentId = EnvironmentId.make("local");
const group: Project = {
  id: ProjectId.make("archive"),
  environmentId,
  title: "Archive",
  workspaceRoot: "/projects/archive",
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  scripts: [],
};
const threadShell = (projectId: ProjectId, index: number) =>
  makeThreadFixture({
    environmentId,
    id: ThreadId.make("thread-" + index),
    projectId,
    title: "Thread " + index,
  });

it.each(["launched", "hand-filed", "roles"] as const)(
  "keeps current and waiting work in reach above 100 finished %s sessions",
  async (kind) => {
    using stack = new DisposableStack();
    const style = document.createElement("style");
    style.textContent = appCss;
    document.head.append(style);
    stack.defer(() => style.remove());
    const previous = getClientSettings();
    stack.defer(() => __setClientSettingsForTests(previous));
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
    vi.stubEnv("VITE_T3_SIDEBAR_AUTOMATIC_EXECUTION_SINCE", "2026-01-02T00:00:00Z");
    stack.defer(() => vi.unstubAllEnvs());
    for (const key of [SIDEBAR_EXECUTION_FOLDERS_KEY, "t3code:sidebar:role-views:v1"]) {
      const initial = localStorage.getItem(key);
      localStorage.removeItem(key);
      stack.defer(() =>
        initial === null ? localStorage.removeItem(key) : localStorage.setItem(key, initial),
      );
    }
    const owner = { ...threadShell(group.id, 1000), title: "Old controller" };
    const keyOf = (thread: EnvironmentThreadShell) =>
      scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    const children = Array.from({ length: 102 }, (_, i) => {
      const shell = threadShell(group.id, 1001 + i);
      const stamp = new Date(Date.parse("2026-01-03T00:00:00Z") + i * 60_000).toISOString();
      return {
        ...shell,
        title: i === 0 ? "Waiting work" : i === 1 ? "Open work" : "Finished " + i,
        createdAt: stamp,
        updatedAt: stamp,
        latestUserMessageAt: stamp,
        latestRun: null,
        hasPendingApprovals: i === 0,
        source: {
          ...shell.source,
          ...(kind === "hand-filed" ? {} : { launchedByThreadId: owner.id }),
          ...(kind === "roles" ? { executionRole: "methods" } : {}),
        },
      };
    });
    if (kind === "hand-filed")
      localStorage.setItem(
        SIDEBAR_EXECUTION_FOLDERS_KEY,
        JSON.stringify({ [keyOf(owner)]: children.map(keyOf) }),
      );
    if (kind === "roles")
      localStorage.setItem(
        "t3code:sidebar:role-views:v1",
        JSON.stringify({ [keyOf(owner)]: true }),
      );
    vi.mocked(useProjects).mockReturnValue([group]);
    vi.mocked(useQuietThreadShells).mockReturnValue([owner, ...children]);
    vi.mocked(useThreadRouteTarget).mockReturnValue({
      kind: "server",
      threadRef: scopeThreadRef(group.environmentId, children[1]!.id),
    });
    await using screen = await render(
      <SidebarProvider>
        <div className="flex h-96 w-56 flex-col">
          <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
        </div>
      </SidebarProvider>,
    );
    const finished = () =>
      screen.container.querySelectorAll(
        '[data-sidebar-parent^="execution-folder:"][data-sidebar-row*="thread-"]:not([data-sidebar-row^="execution-folder:"])',
      ).length;
    const current = kind === "roles" ? 3 : 7;
    const folded = 102 - current;
    const header = screen.getByRole("button", { name: "Execution threads 102" });
    await expect.element(header).toHaveAttribute("aria-expanded", "true");
    expect(finished()).toBe(current);
    await expect
      .element(header)
      .toHaveAccessibleDescription(
        new RegExp(`Current: ${current}. In history: ${folded}. .*Need attention: 1`),
      );
    // Direct and historical totals belong in the disclosure details, activity is actionable.
    await expect
      .element(screen.getByRole("button", { name: /Need attention: 1.*Waiting work/ }))
      .toBeVisible();
    await expect.element(screen.getByText("Waiting work").first()).toBeInTheDocument();
    await expect.element(screen.getByText("Open work").first()).toBeInTheDocument();

    const history = screen.getByRole("button", {
      name: `${kind === "roles" ? "Methods researcher" : "Execution"} history (${folded})`,
    });
    await userEvent.click(history);
    await vi.waitFor(() => expect(finished()).toBe(current + 8));
    await userEvent.click(
      screen.getByRole("button", { name: `Show all ${folded} previous sessions` }),
    );
    await vi.waitFor(() => expect(finished()).toBe(102));
    await userEvent.click(screen.getByRole("button", { name: "Show less history" }));
    await vi.waitFor(() => expect(finished()).toBe(current + 8));
    await expect.element(history).toHaveFocus();
    await expect.element(history).toBeInViewport();

    await userEvent.click(
      screen.getByRole("button", { name: `Show all ${folded} previous sessions` }),
    );
    await userEvent.click(history);
    await vi.waitFor(() => expect(finished()).toBe(current));
    await userEvent.click(history);
    await vi.waitFor(() => expect(finished()).toBe(current + 8));

    await userEvent.click(screen.getByRole("button", { name: /Need attention: 1.*Waiting work/ }));
    await vi.waitFor(() => expect(screen.router!.state.location.pathname).toContain("thread-1001"));
  },
);

it("keeps an old session visible after it is dropped on a folder that folds its history", async () => {
  using stack = new DisposableStack();
  const previous = getClientSettings();
  stack.defer(() => __setClientSettingsForTests(previous));
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, boringSidebarEnabled: true });
  const owner = threadShell(group.id, 2000);
  const outsider = { ...threadShell(group.id, 2001), latestUserMessageAt: "2025-01-01T00:00:00Z" };
  const filed = Array.from({ length: 10 }, (_, i) => threadShell(group.id, 2002 + i));
  const keyOf = (thread: EnvironmentThreadShell) =>
    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
  for (const [key, value] of [
    [SIDEBAR_EXECUTION_FOLDERS_KEY, JSON.stringify({ [keyOf(owner)]: filed.map(keyOf) })],
    [SIDEBAR_FOLDER_THREAD_ORDER_KEY, "{}"],
  ] as const) {
    const initial = localStorage.getItem(key);
    localStorage.setItem(key, value);
    stack.defer(() =>
      initial === null ? localStorage.removeItem(key) : localStorage.setItem(key, initial),
    );
  }
  vi.mocked(useProjects).mockReturnValue([group]);
  vi.mocked(useEnvironmentScope).mockReturnValue(true);
  vi.mocked(useQuietThreadShells).mockReturnValue([owner, outsider, ...filed]);
  vi.mocked(useThreadRouteTarget).mockReturnValue({
    kind: "server",
    threadRef: scopeThreadRef(environmentId, owner.id),
  });
  await using screen = await render(
    <SidebarProvider>
      <Sidebar routeReveal={{ observedKey: null, pendingKey: null }} />
    </SidebarProvider>,
  );
  const row = () =>
    screen.container.querySelector<HTMLElement>('[data-sidebar-row$="thread-2001"]');
  await userEvent.hover(screen.getByRole("button", { name: "Reorder Thread 2001" }));
  await commands.pointerDown();
  try {
    await userEvent.hover(screen.getByRole("button", { name: /^Execution threads/ }));
  } finally {
    await commands.pointerUp();
  }
  await vi.waitFor(() => expect(row()?.dataset.sidebarParent).toMatch(/^execution-folder:/));
  await expect
    .element(screen.getByRole("button", { name: "Execution history (5)" }))
    .toHaveAttribute("aria-expanded", "false");
});
