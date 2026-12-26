import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { ChevronRightIcon, PlayIcon, TriangleAlertIcon } from "lucide-react";
import { useEffect, useId } from "react";

import { cn } from "~/lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { threadFamilies } from "../../state/threads";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SidebarExecutionGuides } from "./SidebarExecutionRoleHeader";
import { SidebarFolderDropTarget } from "./SidebarFolderDropTarget";

const readFamilyKeys = (keys: string) =>
  keys.split("\n").flatMap((key) => {
    const ref = parseScopedThreadKey(key);
    return ref ? [ref] : [];
  });

const executionFamilyReads = Atom.family((keys: string) =>
  Atom.make((get) =>
    readFamilyKeys(keys).map(({ environmentId, threadId }) =>
      threadFamilyRead(get(threadFamilies.familyAtom(environmentId, threadId))),
    ),
  ),
);

function ExecutionFamilyStatus({
  keys,
  complete,
  nested = false,
}: {
  keys: string;
  complete: boolean;
  nested?: boolean;
}) {
  const gt = useGT();
  const reads = useAtomValue(executionFamilyReads(keys));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keep this controller's idle children available while the folder is open
  useEffect(() => {
    const releases = readFamilyKeys(keys).map(({ environmentId, threadId }) =>
      threadFamilies.mount(appAtomRegistry, environmentId, threadId),
    );
    return () => releases.forEach((release) => release());
  }, [keys]);
  const pending = reads.includes("pending");
  if (complete || (!pending && !reads.includes("failed"))) return null;
  return (
    <li
      className={cn(
        "relative list-none py-1 text-xs text-sidebar-muted-foreground",
        nested ? "ps-15" : "ps-11",
      )}
      role="status"
    >
      <SidebarExecutionGuides nested={nested} />
      {pending ? gt("Loading…") : gt("Could not load child threads.")}
    </li>
  );
}

export function SidebarExecutionToggle({
  rowId,
  parentThreadKey,
  dropId,
  expanded,
  count,
  loaded,
  historyCount,
  running,
  attention,
  onToggle,
}: {
  rowId: string;
  parentThreadKey: string;
  dropId: string;
  expanded: boolean;
  count: number;
  loaded: number;
  historyCount: number;
  running: number;
  attention: number;
  onToggle: () => void;
}) {
  const gt = useGT();
  const descriptionId = useId();
  const activityLabel = gt(
    "Loaded threads: {loaded}. Need attention: {attention}. Running: {running}.",
    { loaded, attention, running },
  );
  const label = gt("Execution threads");
  const loadedLabel =
    count > loaded
      ? gt("{loaded} of {count} loaded", { loaded, count })
      : gt("{count} loaded", { count: loaded });
  const split = gt("Current: {current}. In history: {history}.", {
    current: Math.max(0, loaded - historyCount),
    history: historyCount,
  });
  return (
    <SidebarFolderDropTarget id={dropId}>
      {({ ref, isOver }) => (
        <span ref={ref} className="inline-flex size-5" data-testid="sidebar-execution-folder">
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={count > 0 ? `${label} ${count}` : label}
                  aria-describedby={descriptionId}
                  data-sidebar-row={rowId}
                  data-sidebar-action-for={parentThreadKey}
                  data-sidebar-toggle-for={parentThreadKey}
                  data-sidebar-parent={parentThreadKey}
                  aria-expanded={expanded}
                  onClick={onToggle}
                  className={cn(
                    "inline-flex size-5 cursor-pointer items-center justify-center rounded-sm text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring outline-none pointer-coarse:before:absolute pointer-coarse:before:-inset-y-1.5 pointer-coarse:before:inset-x-0",
                    isOver && "bg-sidebar-row-hover ring-1 ring-primary",
                  )}
                />
              }
            >
              <ChevronRightIcon
                aria-hidden
                className={cn("size-3.5", expanded ? "rotate-90" : "rtl:rotate-180")}
              />
            </TooltipTrigger>
            <TooltipPopup side="right">
              <div>{label}</div>
              <div>{split}</div>
              <div>{loadedLabel}</div>
              {(attention > 0 || running > 0) && <div>{activityLabel}</div>}
            </TooltipPopup>
          </Tooltip>
          <span className="sr-only" id={descriptionId}>
            {split} {loadedLabel} {activityLabel}
          </span>
        </span>
      )}
    </SidebarFolderDropTarget>
  );
}

export function SidebarExecutionSummary({
  running,
  attention,
  next,
  onAttention,
  partial,
}: {
  running: number;
  attention: number;
  next: EnvironmentThreadShell | undefined;
  onAttention: (thread: EnvironmentThreadShell) => void;
  partial: boolean;
}) {
  const gt = useGT();
  const runningLabel = gt("{count} running", { count: running });
  const attentionLabel = gt("Need attention: {count}", { count: attention });
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-xs tabular-nums">
      {next && (
        <button
          data-tree-attention=""
          type="button"
          aria-label={attentionLabel + " · " + (next.source.delivery?.label ?? next.title)}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onAttention(next);
          }}
          className="inline-flex min-h-6 cursor-pointer items-center gap-0.5 rounded-sm px-0.5 font-medium text-warning-foreground hover:bg-warning/10 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring outline-none"
        >
          <TriangleAlertIcon aria-hidden className="size-3" />
          {attention}
        </button>
      )}
      {running > 0 && (
        <span
          data-tree-running=""
          role="img"
          aria-label={runningLabel}
          className="inline-flex items-center gap-0.5 font-medium text-info-foreground"
        >
          <PlayIcon aria-hidden className="size-3" />
          {running}
        </span>
      )}
      {partial && (
        <span aria-hidden className="text-sidebar-muted-foreground">
          +
        </span>
      )}
    </span>
  );
}

export function SidebarDirectTasks({
  id,
  parent,
  expanded,
  running,
  attention,
  onToggle,
  onAttention,
}: {
  id: string;
  parent: string;
  expanded: boolean;
  running: number;
  attention: readonly EnvironmentThreadShell[];
  onToggle: () => void;
  onAttention: (thread: EnvironmentThreadShell) => void;
}) {
  const gt = useGT();
  return (
    <li className="relative flex min-h-8 items-center gap-1 ps-6 pe-2 pointer-coarse:ps-9">
      <SidebarExecutionGuides nested={false} />
      <button
        type="button"
        data-sidebar-row={id}
        data-sidebar-parent={parent}
        aria-expanded={expanded}
        onClick={onToggle}
        className="flex min-h-8 flex-1 cursor-pointer items-center gap-1 rounded-sm ps-1 text-xs font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-foreground focus-visible:ring-inset focus-visible:ring-2 focus-visible:ring-ring outline-none"
      >
        <ChevronRightIcon
          aria-hidden
          className={cn("size-3", expanded ? "rotate-90" : "rtl:rotate-180")}
        />
        {gt("Direct tasks")}
      </button>
      {(running > 0 || attention.length > 0) && (
        <SidebarExecutionSummary
          running={running}
          attention={attention.length}
          next={attention[0]}
          onAttention={onAttention}
          partial={false}
        />
      )}
    </li>
  );
}

export function SidebarExecutionFolderHeader({
  count,
  loaded,
  loadThreadKeys,
  roleView,
  teamCount,
  onViewChange,
  nested = false,
}: {
  count: number;
  loaded: number;
  loadThreadKeys: string;
  roleView: boolean | undefined;
  teamCount?: number | undefined;
  onViewChange: (roles: boolean) => void;
  nested?: boolean;
}) {
  const gt = useGT();
  return (
    <>
      {roleView !== undefined && (
        <li
          className={cn(
            "flex flex-wrap min-w-0 items-center gap-1 py-0.5 pe-1",
            nested ? "ps-8" : "ps-5",
          )}
        >
          <div
            role="group"
            aria-label={gt("Execution threads")}
            className="ms-auto flex min-w-0 max-w-full gap-1"
          >
            {[gt("Tasks"), teamCount === undefined ? gt("Roles") : gt("Team")].map((caption, i) => (
              <button
                key={caption}
                aria-label={caption}
                aria-description={
                  i === 1 && teamCount !== undefined
                    ? gt("Team members: {count}", { count: teamCount })
                    : undefined
                }
                type="button"
                aria-pressed={roleView === (i === 1)}
                onClick={() => onViewChange(i === 1)}
                className={cn(
                  "cursor-pointer min-h-6 min-w-0 truncate rounded-md px-2 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-9",
                  roleView === (i === 1)
                    ? "bg-sidebar-row-hover text-foreground font-medium"
                    : "text-sidebar-muted-foreground hover:text-foreground",
                )}
              >
                {caption}
                {i === 1 && teamCount !== undefined && (
                  <span data-testid="execution-team-count" className="ms-1 tabular-nums">
                    {teamCount}
                  </span>
                )}
              </button>
            ))}
          </div>
        </li>
      )}
      {loadThreadKeys && (
        <ExecutionFamilyStatus keys={loadThreadKeys} complete={loaded >= count} nested={nested} />
      )}
    </>
  );
}
