import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { makeThreadFixture } from "../../test-fixtures";
import { SortableThreadRow } from "./SidebarThreadRow";

import "~/index.css";

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
  useEnvironmentScopeDenied: () => false,
  readEnvironmentScope: () => true,
}));

type Props = ComponentProps<typeof SortableThreadRow>;
const LONG = "Compare the exported measurements with the published reference table";

const threadOf = (title: string, patch: Partial<Props["thread"]> = {}) =>
  makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make("row"),
    projectId: ProjectId.make("project"),
    title,
    ...patch,
  });
const row = (patch: Partial<Props> = {}) => (
  <ul className="w-[225px]">
    <SortableThreadRow
      sortableId="row"
      sortableDisabled={false}
      contextDrag={false}
      thread={threadOf("Short title")}
      variant="folder"
      variantAction="settle"
      settlementSupported
      snoozeSupported
      pinningSupported
      isPinned={false}
      folderReorder={{ onMove: () => {} }}
      dropVerb={null}
      dragOverPinned={false}
      sweepAction={null}
      snoozeWakeLabelText={null}
      wokeAt={null}
      isActive={false}
      isRouteThread={false}
      readOpensPullRequestsInRightPanel={() => false}
      jumpLabel={null}
      environmentLabel={null}
      environmentMachine="server"
      project={null}
      projectDisplayName={null}
      providerEntryByInstanceId={new Map()}
      timestampFormat="locale"
      onThreadClick={() => {}}
      onThreadActivate={() => {}}
      onStartRename={() => {}}
      onRenameTitleChange={() => {}}
      onCommitRename={() => {}}
      onCancelRename={() => {}}
      isRenaming={false}
      renamingTitle=""
      onContextMenu={() => {}}
      onSettle={() => {}}
      onActionSweepStart={() => {}}
      onUnsettle={() => {}}
      onSnooze={() => {}}
      onUnsnooze={() => {}}
      onUnpin={() => {}}
      onAcknowledgeWoke={() => {}}
      {...patch}
    />
  </ul>
);
const toggle = (onClick = () => {}) => (
  <button type="button" aria-label="Toggle" className="size-5" onClick={onClick} />
);
const working = {
  runtime: {
    status: "running" as const,
    activeRunId: null,
    providerInstanceId: null as never,
    providerName: "Codex",
    lastError: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
};

it.each([
  [0, "root-hub", 32],
  [1, "branch", 44],
  [2, undefined, 54],
] as const)(
  "keeps the toggle, the drag handle and the title apart at depth %i",
  async (executionDepth, treeRole, titleStart) => {
    const [onToggle, onThreadClick, onThreadActivate] = [vi.fn(), vi.fn(), vi.fn()];
    await using screen = await render(
      row({
        executionDepth,
        treeRole,
        treeControl: toggle(onToggle),
        onThreadClick,
        onThreadActivate,
      }),
    );
    const control = screen.getByRole("button", { name: "Toggle" });
    const handle = screen.getByTestId("sidebar-folder-thread-reorder");
    const thread = screen.getByTestId("sidebar-row-folder");
    await userEvent.hover(thread);
    await expect.element(handle).toHaveStyle({ opacity: "1" });

    const left = screen.container.querySelector("li")!.getBoundingClientRect().left;
    const box = (element: Element) => element.getBoundingClientRect();
    const title = box(screen.getByText("Short title").element());
    expect(title.left - left).toBeLessThanOrEqual(titleStart);
    expect(box(control.element()).right).toBeLessThanOrEqual(title.left);
    expect(box(handle.element()).right).toBeLessThanOrEqual(box(control.element()).left);
    // Each is what a pointer hits at its own middle.
    for (const target of [control.element(), handle.element()]) {
      const { left, top, width, height } = box(target);
      const hit = document.elementFromPoint(left + width / 2, top + height / 2);
      expect(target.contains(hit)).toBe(true);
    }

    await userEvent.click(control);
    expect(onToggle).toHaveBeenCalledOnce();
    expect(onThreadClick).not.toHaveBeenCalled();
    await userEvent.keyboard("{Enter}");
    expect(onToggle).toHaveBeenCalledTimes(2);
    expect(onThreadActivate).not.toHaveBeenCalled();
    await userEvent.tab();
    await expect.element(thread).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(onThreadActivate).toHaveBeenCalledOnce();
    await userEvent.click(thread, { modifiers: ["Shift"] });
    expect(onThreadClick.mock.calls[0]![0].shiftKey).toBe(true);
  },
);

it.each([0, 1, 2] as const)(
  "widens the drag handle on touch screens at depth %i",
  async (depth) => {
    await using screen = await render(
      // What a coarse pointer sets on the item.
      <div className="[--tree-shift:0.75rem]">
        {row({ executionDepth: depth, treeControl: toggle() })}
      </div>,
    );
    const handle = screen.getByTestId("sidebar-folder-thread-reorder").element();
    const { width, right } = handle.getBoundingClientRect();
    const control = screen.getByRole("button", { name: "Toggle" }).element();
    expect(width).toBeGreaterThanOrEqual(24);
    expect(right).toBeLessThanOrEqual(control.getBoundingClientRect().left);
  },
);

it("lets the row take a press beside the toggle, and keeps presses on it from dragging", async () => {
  const [onThreadClick, onListPointerDown] = [vi.fn(), vi.fn()];
  await using screen = await render(
    <div onPointerDown={onListPointerDown}>
      {row({ treeControl: toggle(), folderReorder: undefined, onThreadClick })}
    </div>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Toggle" }));
  expect(onListPointerDown).not.toHaveBeenCalled();
  expect(onThreadClick).not.toHaveBeenCalled();
  await userEvent.click(screen.getByTestId("sidebar-row-folder"), { position: { x: 22, y: 3 } });
  expect(onListPointerDown).toHaveBeenCalledOnce();
  expect(onThreadClick).toHaveBeenCalledOnce();
});

it("shows the summary in place of the time, and beside the row's own status", async () => {
  const treeSummary = <span>2 active</span>;
  await using screen = await render(row());
  const slot = () => screen.getByTestId("sidebar-row-folder").element().textContent;
  const withTime = slot();
  await screen.rerender(row({ treeSummary }));
  expect(withTime).not.toBe("Short title");
  expect(slot()).toBe("Short title2 active");

  await screen.rerender(row({ treeSummary, thread: threadOf("Short title", working) }));
  await expect.element(screen.getByText("2 active")).toBeVisible();
  expect(slot()).toContain("Working");
  // Hover still offers the row's action.
  await userEvent.hover(screen.getByTestId("sidebar-row-folder"));
  await expect.element(screen.getByRole("button", { name: "Settle thread" })).toHaveStyle({
    opacity: "1",
  });
});

const lines = (element: Element) => {
  const range = document.createRange();
  range.selectNodeContents(element);
  return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
};
it.each([
  ["a coordinator", { treeRole: "root-hub" }],
  ["a branch", { treeRole: "branch", executionDepth: 1 }],
  ["the open thread", { isActive: true, executionDepth: 2 }],
  ["a running thread", { thread: threadOf(LONG, working), executionDepth: 2 }],
  ["a thread to approve", { thread: threadOf(LONG, { hasPendingApprovals: true }) }],
  ["a task row", { treeRole: "branch", executionDepth: 1, taskRole: "Research" }],
  ["a row with a second line", { treeRole: "branch", variant: "folder-multiline" }],
] as ReadonlyArray<readonly [string, Partial<Props>]>)(
  "wraps a long title to two unclipped lines for %s, and grows no short one",
  async (_name, patch) => {
    await using screen = await render(row({ thread: threadOf(LONG), ...patch }));
    const element = () => screen.getByTestId("sidebar-row-folder").element();
    const title = screen.getByText(LONG).element();
    const height = element().getBoundingClientRect().height;
    expect(lines(title)).toBeGreaterThanOrEqual(2);
    expect(title.getBoundingClientRect().height).toBeLessThan(45);
    expect(element().scrollHeight).toBeLessThanOrEqual(element().clientHeight);

    const short = patch.thread
      ? { ...patch, thread: { ...patch.thread, title: "Short title" } }
      : { ...patch, thread: threadOf("Short title") };
    await screen.rerender(row(short));
    const shortHeight = element().getBoundingClientRect().height;
    expect(shortHeight).toBeLessThan(height);
    await screen.rerender(row({ ...short, treeControl: toggle(), treeSummary: <span>2</span> }));
    expect(element().getBoundingClientRect().height).toBe(shortHeight);
  },
);

it("keeps an ordinary quiet thread on one line", async () => {
  await using screen = await render(row({ thread: threadOf(LONG) }));
  expect(lines(screen.getByText(LONG).element())).toBe(1);
  await expect.element(screen.getByTestId("sidebar-row-folder")).toHaveStyle({ height: "36px" });
});

it("renames in a row with a toggle", async () => {
  const onCommitRename = vi.fn();
  await using screen = await render(
    row({ treeControl: toggle(), isRenaming: true, renamingTitle: "New name", onCommitRename }),
  );
  await expect.element(screen.getByRole("textbox", { name: "Thread title" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  expect(onCommitRename).toHaveBeenCalledOnce();
});

it.each(["card", "slim"] as const)("ignores both slots in a %s row", async (variant) => {
  await using screen = await render(
    row({ variant, treeControl: toggle(), treeSummary: <span>2 active</span> }),
  );
  await expect.element(screen.getByText("Short title")).toBeVisible();
  expect(screen.getByRole("button", { name: "Toggle" }).elements()).toHaveLength(0);
  expect(screen.getByText("2 active").elements()).toHaveLength(0);
});
