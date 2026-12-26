import { act, render, type Screen } from "../../../test/render";
import { RegistryProvider } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  type CollaborationHealthSignal,
  type ThreadLifecycleReport,
  type ThreadLifecycleRow,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import * as Cause from "effect/Cause";
import { GTProvider } from "gt-react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

const state = vi.hoisted(() => ({
  locale: "en",
  selected: ["env-a"] as string[],
  offline: [] as string[],
  allowed: true,
  scopes: [] as string[],
  run: vi.fn(),
  toast: vi.fn(),
  copy: vi.fn(),
}));

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const allowed = Atom.make(() => state.allowed);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      threadLifecycle: { permissionAtom: () => allowed } as never,
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.run) as never,
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: (_environmentId, scope) => state.scopes.includes(scope),
}));
vi.mock(import("./SettingsScopeContext"), async (original) => ({
  ...(await original()),
  useOptionalSettingsScope: () => null,
  useSettingsScope: (() => {
    const environments = state.selected.map((environmentId) => ({
      environmentId,
      label: environmentId,
      serverConfig: { environment: { capabilities: { threadLifecycle: true } } },
    }));
    return {
      environments,
      connectedEnvironments: environments.filter(
        ({ environmentId }) => !state.offline.includes(environmentId),
      ),
    };
  }) as never,
}));
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: state.toast } };
});

import { ThreadLifecyclePanel } from "./ThreadLifecyclePanel";

const row = (threadId: string, patch: Partial<ThreadLifecycleRow> = {}): ThreadLifecycleRow => ({
  threadId,
  projectId: "p1",
  project: "Alpha",
  title: `Title ${threadId}`,
  updatedAt: "2026-12-01T00:00:00.000Z",
  bytes: 1024,
  state: "active",
  reason: "personal",
  eligible: false,
  reusable: false,
  ...patch,
});
const report = (
  rows: ReadonlyArray<ThreadLifecycleRow>,
  patch: Partial<ThreadLifecycleReport> = {},
): ThreadLifecycleReport => ({ enabled: false, intervalHours: 24, rows, ...patch });
const ok = (value: ThreadLifecycleReport) => AsyncResult.success(value);
const panel = () => (
  <RegistryProvider key={String(state.allowed)}>
    <GTProvider locale={state.locale} translations={{ [state.locale]: {} }}>
      <ThreadLifecyclePanel />
    </GTProvider>
  </RegistryProvider>
);
const button = (screen: Screen, name: string | RegExp) => screen.getByRole("button", { name });
const inputs = () => state.run.mock.calls.map(([call]) => call);

function setup() {
  state.locale = "en";
  state.selected = ["env-a"];
  state.offline = [];
  state.allowed = true;
  state.scopes = [AuthOrchestrationOperateScope, AuthSettingsWriteScope];
  state.run.mockReset();
  state.toast.mockReset();
  state.copy.mockReset().mockResolvedValue(undefined);
  vi.spyOn(navigator.clipboard, "writeText").mockImplementation(state.copy);
}

it("loads only on request and refreshes only on request", async () => {
  setup();
  state.run.mockResolvedValue(ok(report([])));
  await using screen = await render(panel());
  await expect.element(button(screen, "Load")).toBeEnabled();
  expect(state.run).not.toHaveBeenCalled();

  await userEvent.click(button(screen, "Load"));
  await userEvent.click(button(screen, "Refresh"));
  await userEvent.click(button(screen, "Measure sizes"));
  expect(inputs()).toEqual([
    { environmentId: "env-a", input: { action: "preview" } },
    { environmentId: "env-a", input: { action: "preview" } },
    { environmentId: "env-a", input: { action: "preview", measure: true } },
  ]);
});

it.each([
  ["several machines", ["env-a", "env-b"], []],
  ["one online machine among several", ["env-a", "env-b"], ["env-b"]],
  ["an offline machine", ["env-a"], ["env-a"]],
])("offers nothing to run for %s", async (_name, selected, offline) => {
  setup();
  state.selected = selected;
  state.offline = offline;
  await using screen = await render(panel());
  await expect.element(screen.getByText(/Choose one connected machine/)).toBeVisible();
  expect(screen.container.querySelector("button")).toBeNull();
});

it("does not load without permission", async () => {
  setup();
  state.allowed = false;
  await using screen = await render(panel());
  await expect.element(button(screen, "Load")).toBeDisabled();
});

it.each([
  ["reads only", [], false, false],
  ["cannot change settings", [AuthOrchestrationOperateScope], false, true],
])("limits a connection that %s", async (_name, scopes, configures, restores) => {
  setup();
  state.scopes = scopes;
  state.run.mockResolvedValue(ok(report([row("a", { state: "archived", reason: "automatic" })])));
  await using screen = await render(panel());
  await userEvent.click(button(screen, "Load"));
  await userEvent.click(button(screen, /^Alpha/));
  await expect.element(button(screen, "Create handoff for Title a")).toBeEnabled();
  const enabled = (locator: ReturnType<typeof button>) =>
    !locator.element().matches(":disabled, [data-disabled], [aria-disabled=true]");
  expect(enabled(screen.getByRole("switch"))).toBe(configures);
  expect(enabled(screen.getByRole("combobox", { name: "Check interval" }))).toBe(configures);
  expect(enabled(button(screen, "Restore Title a"))).toBe(restores);
});

it("drops a late answer from the machine that was selected before", async () => {
  setup();
  let answer!: (value: unknown) => void;
  state.run.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
  await using screen = await render(panel());
  await userEvent.click(button(screen, "Load"));

  state.selected = ["env-b"];
  await screen.rerender(panel());
  await act(async () => answer(ok(report([row("secret", { eligible: true })]))));
  await expect.element(button(screen, "Load")).toBeEnabled();
  expect(screen.container.textContent).not.toContain("Title secret");
});

it("filters protected older agent threads without scheduling any archiving", async () => {
  setup();
  state.run.mockResolvedValue(
    ok(
      report([
        row("older", { reason: "protected", legacyReview: true }),
        row("pending", { reason: "busy" }),
      ]),
    ),
  );
  await using screen = await render(panel());
  await userEvent.click(button(screen, "Load"));
  await userEvent.click(button(screen, /^Review older executions/));
  await userEvent.click(button(screen, /^Alpha/));
  await expect.element(screen.getByText("Title older")).toBeVisible();
  await expect.element(screen.getByText("Title pending")).not.toBeInTheDocument();
  expect(inputs()).toEqual([{ environmentId: "env-a", input: { action: "preview" } }]);
  expect(screen.container.textContent).toContain("Nothing qualifies");
});
it("groups by project id and filters by state, reuse and reason", async () => {
  setup();
  state.run.mockResolvedValue(
    ok(
      report([
        row("a", { bytes: 1024 }),
        row("b", { bytes: 2048, state: "sleeping", reason: "protected" }),
        row("c", { projectId: "p2", bytes: 512, reason: "replaced", reusable: true }),
      ]),
    ),
  );
  await using screen = await render(panel());
  await userEvent.click(button(screen, "Load"));
  // Two projects share a name; they stay two groups, largest first.
  await expect.element(button(screen, /^Alpha/).first()).toBeVisible();
  const groups = button(screen, /^Alpha/).elements();
  expect(groups.map((group) => group.textContent)).toEqual([
    "AlphaThreads: 2 · 3.00 KB",
    "AlphaThreads: 1 · 512 B",
  ]);
  await userEvent.click(button(screen, /^Alpha/).nth(0));
  await expect.element(screen.getByText("Title b")).toBeVisible();
  expect(screen.container.textContent).toContain("Protected");

  await userEvent.click(screen.getByRole("combobox", { name: "State" }));
  await userEvent.click(page.getByRole("option", { name: /^Sleeping/ }));
  await expect.element(screen.getByText("Title a")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Title b")).toBeVisible();

  await userEvent.click(screen.getByRole("combobox", { name: "State" }));
  await userEvent.click(page.getByRole("option", { name: /^All states/ }));
  await userEvent.click(screen.getByRole("combobox", { name: "Reason" }));
  await userEvent.click(page.getByRole("option", { name: /^Reusable/ }));
  await expect.element(screen.getByText("Title b")).not.toBeInTheDocument();
  await userEvent.click(button(screen, /^Alpha/));
  await expect.element(screen.getByText("Title c")).toBeVisible();
});

it("previews candidates, reminds about ordinary threads, and saves both settings together", async () => {
  setup();
  const rows = [
    row("old", { reason: "temporary", eligible: true }),
    row("chat", { reason: "suggestion" }),
  ];
  state.run
    .mockResolvedValueOnce(ok(report(rows)))
    .mockResolvedValueOnce(ok(report(rows, { enabled: true })))
    .mockResolvedValueOnce(ok(report(rows, { enabled: true, intervalHours: 48 })));
  await using screen = await render(panel());
  expect(screen.container.querySelector("[role=switch]")).toBeNull();
  await userEvent.click(button(screen, "Load"));

  const candidates = screen.getByRole("list", { name: "Automatic archive candidates" });
  await expect.element(candidates.getByText("Title old")).toBeVisible();
  await expect.element(candidates.getByText("Title chat")).not.toBeInTheDocument();
  await expect.element(screen.getByText(/Reminder only/)).toBeVisible();

  const toggle = screen.getByRole("switch", { name: "Automatic archiving" });
  await expect.element(toggle).not.toBeChecked();
  await userEvent.click(toggle);
  await expect.element(toggle).toBeChecked();
  await userEvent.click(screen.getByRole("combobox", { name: "Check interval" }));
  await userEvent.click(page.getByRole("option", { name: "48 hours" }));
  expect(inputs().slice(1)).toEqual([
    { environmentId: "env-a", input: { action: "configure", enabled: true, intervalHours: 24 } },
    { environmentId: "env-a", input: { action: "configure", enabled: true, intervalHours: 48 } },
  ]);
});

it("restores only automatically archived threads, with the version that was shown", async () => {
  setup();
  const auto = row("auto", { state: "archived", reason: "automatic" });
  const manual = row("manual", { state: "archived", reason: "manual" });
  state.run
    .mockResolvedValueOnce(ok(report([auto, manual])))
    .mockResolvedValueOnce(
      ok(report([{ ...auto, state: "sleeping", reason: "temporary" }, manual])),
    );
  await using screen = await render(panel());
  await userEvent.click(button(screen, "Load"));
  await userEvent.click(button(screen, /^Alpha/));
  await expect.element(button(screen, "Restore Title manual")).not.toBeInTheDocument();
  await userEvent.click(button(screen, "Restore Title auto"));
  expect(inputs()[1]).toEqual({
    environmentId: "env-a",
    input: { action: "restore", threadId: "auto", updatedAt: auto.updatedAt },
  });
  await expect.element(button(screen, "Restore Title auto")).not.toBeInTheDocument();
});

it("shows a handoff brief, copies it, and keeps the list", async () => {
  setup();
  state.run
    .mockResolvedValueOnce(ok(report([row("a")])))
    .mockResolvedValueOnce(ok(report([], { handoff: "Goal: finish it" })));
  await using screen = await render(panel());
  await userEvent.click(button(screen, "Load"));
  await userEvent.click(button(screen, /^Alpha/));
  await userEvent.click(button(screen, "Create handoff for Title a"));
  await expect
    .element(screen.getByRole("textbox", { name: "Handoff brief" }))
    .toHaveValue("Goal: finish it");
  await userEvent.click(button(screen, "Copy"));
  expect(state.copy).toHaveBeenCalledWith("Goal: finish it");
  await expect.element(button(screen, "Copied")).toBeVisible();
  await expect.element(screen.getByText("Title a")).toBeVisible();
  expect(inputs()[1].input).toEqual({
    action: "handoff",
    threadId: "a",
    updatedAt: "2026-12-01T00:00:00.000Z",
  });
});

const signal = (
  kind: CollaborationHealthSignal["kind"],
  patch: Partial<CollaborationHealthSignal> = {},
): CollaborationHealthSignal => ({
  kind,
  level: "ok",
  windowHours: 24,
  threshold: 2,
  count: 0,
  seats: [],
  ...patch,
});
const affected = (
  threadId: string,
  patch: Partial<CollaborationHealthSignal["seats"][number]> = {},
): CollaborationHealthSignal["seats"][number] => ({
  threadId,
  title: `Seat ${threadId}`,
  project: "Alpha",
  level: "risk",
  detail: "owner_idle",
  count: 1,
  since: "2026-12-01T00:00:00.000Z",
  ...patch,
});

it("keeps proven faults, risks and unreadable checks apart, and checks again on request", async () => {
  setup();
  // Checking only reads, so a connection without other permissions can ask for it.
  state.scopes = [];
  const health = {
    checkedAt: "2026-12-01T00:00:00.000Z",
    signals: [
      signal("duplicate_reports", {
        level: "confirmed",
        count: 1,
        seats: [affected("twice", { level: "confirmed", detail: "same_receipt", count: 3 })],
      }),
      signal("undelivered", {
        level: "risk",
        windowHours: 72,
        threshold: 30,
        factor: 4,
        count: 25,
        seats: [affected("lost")],
      }),
      signal("long_running", { windowHours: 0, threshold: 360 }),
      signal("failure_unreported", { level: "unknown", windowHours: 168, threshold: 30 }),
    ],
  };
  state.run.mockResolvedValue(ok(report([], { health })));
  await using screen = await render(panel());
  await userEvent.click(button(screen, "Load"));

  await expect.element(button(screen, /^Repeated reports Confirmed · 1/)).toBeVisible();
  await expect.element(button(screen, /^Missing delivery receipts At risk · 25/)).toBeVisible();
  await expect.element(screen.getByText("Runs open for long")).toBeVisible();
  await expect.element(screen.getByText("Cannot tell")).toBeVisible();
  expect(button(screen, /^(Runs open|Failures)/).elements()).toHaveLength(0);
  await expect
    .element(screen.getByText(/finished in the last 72 hours.* 30 minutes/))
    .toBeVisible();

  await userEvent.click(button(screen, /^Missing delivery receipts/));
  await expect.element(screen.getByText("Seat lost")).toBeVisible();
  await expect.element(screen.getByText("24 more are not listed.")).toBeVisible();
  await userEvent.click(button(screen, /^Repeated reports/));
  await expect.element(screen.getByText(/the same receipt arrived 3 times/)).toBeVisible();

  await userEvent.click(button(screen, "Check again"));
  expect(inputs()).toEqual([
    { environmentId: "env-a", input: { action: "preview" } },
    { environmentId: "env-a", input: { action: "preview", health: true } },
  ]);
});

it("shows no health check for a server without one", async () => {
  setup();
  state.run.mockResolvedValue(ok(report([row("a")])));
  await using screen = await render(panel());
  await userEvent.click(button(screen, "Load"));
  await expect.element(button(screen, "Refresh")).toBeVisible();
  await expect.element(button(screen, "Check again")).not.toBeInTheDocument();
});

it("reports a failure, keeps what was shown, and stays silent when interrupted", async () => {
  setup();
  state.run
    .mockResolvedValueOnce(ok(report([row("a", { state: "archived", reason: "automatic" })])))
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Thread changed"))))
    .mockResolvedValueOnce(AsyncResult.failure(Cause.interrupt()));
  await using screen = await render(panel());
  await userEvent.click(button(screen, "Load"));
  await userEvent.click(button(screen, /^Alpha/));
  await userEvent.click(button(screen, "Restore Title a"));
  await vi.waitFor(() => expect(state.toast).toHaveBeenCalledTimes(1));
  expect(state.toast.mock.calls[0]![0]).toMatchObject({
    type: "error",
    description: "Thread changed",
  });
  await userEvent.click(button(screen, "Restore Title a"));
  await expect.element(button(screen, "Restore Title a")).toBeEnabled();
  expect(state.toast).toHaveBeenCalledTimes(1);
});

it("runs one action at a time", async () => {
  setup();
  state.run
    .mockResolvedValueOnce(ok(report([row("a")])))
    .mockReturnValueOnce(new Promise(() => {}));
  await using screen = await render(panel());
  await userEvent.click(button(screen, "Load"));
  await userEvent.click(button(screen, /^Alpha/));
  await userEvent.click(button(screen, "Create handoff for Title a"));
  await expect.element(button(screen, "Refresh")).toBeDisabled();
  await expect.element(screen.getByRole("switch")).toBeDisabled();
});

it("mounts long projects in steps", async () => {
  setup();
  state.run.mockResolvedValue(
    ok(report(Array.from({ length: 120 }, (_, index) => row(`n${index}`)))),
  );
  await using screen = await render(panel());
  await userEvent.click(button(screen, "Load"));
  await userEvent.click(button(screen, /^Alpha/));
  await expect.element(button(screen, /^Create handoff/).first()).toBeVisible();
  expect(button(screen, /^Create handoff/).elements()).toHaveLength(50);
  await userEvent.click(button(screen, "Show more (70)"));
  expect(button(screen, /^Create handoff/).elements()).toHaveLength(100);
});

it("reads in Chinese and fits a phone", async () => {
  setup();
  state.locale = "zh";
  state.run.mockResolvedValue(
    ok(
      report(
        [
          row("a", {
            title: "很长的会话标题".repeat(20),
            project: "unbroken-project-name-".repeat(8),
            state: "archived",
            reason: "automatic",
          }),
          row("b", { reason: "temporary", eligible: true, title: "x".repeat(200) }),
        ],
        {
          health: {
            checkedAt: "2026-12-01T00:00:00.000Z",
            signals: [
              signal("seat_growth", {
                level: "risk",
                threshold: 12,
                factor: 3,
                count: 1,
                seats: [affected("y".repeat(120), { detail: "new_seats", count: 30 })],
              }),
            ],
          },
        },
      ),
    ),
  );
  const container = document.createElement("div");
  container.style.width = "328px";
  document.body.append(container);
  await using screen = await render(panel(), { container });
  await userEvent.click(button(screen, "加载"));
  await userEvent.click(button(screen, /^unbroken/));
  await expect.element(button(screen, /^恢复/)).toBeVisible();
  await userEvent.click(button(screen, /^新建席位激增 有风险/));
  await expect.element(screen.getByText(/新建了 30 个席位/)).toBeVisible();
  await expect.element(screen.getByText("自动归档", { exact: true })).toBeVisible();
  const right = container.getBoundingClientRect().right;
  for (const element of container.querySelectorAll("button, li, p, h2, h3"))
    expect(element.getBoundingClientRect().right).toBeLessThanOrEqual(right + 0.5);
});
