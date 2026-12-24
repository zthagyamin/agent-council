import { useAtomValue } from "@effect/atom-react";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { ChevronRightIcon, PlayIcon, TriangleAlertIcon, UsersRoundIcon } from "lucide-react";
import { useEffect, useId } from "react";

import { cn } from "~/lib/utils";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { threadFamilies } from "../../state/threads";
import { useUiStateStore } from "../../uiStateStore";
import { groupSidebarActivity } from "../Sidebar.logic";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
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

function ExecutionFamilyStatus({ keys, complete }: { keys: string; complete: boolean }) {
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
    <li className="ms-12 list-none py-1 text-xs text-sidebar-muted-foreground" role="status">
      {pending ? gt("Loading…") : gt("Could not load child threads.")}
    </li>
  );
}

export function SidebarExecutionFolderHeader({
  rowId,
  parentThreadKey,
  dropId,
  expanded,
  count,
  threads,
  historyCount,
  loadThreadKeys,
  onToggle,
  roleView,
  teamCount,
  onViewChange,
  currentThreadKey,
  onAttention,
}: {
  rowId: string;
  parentThreadKey: string;
  dropId: string;
  expanded: boolean;
  count: number;
  threads: readonly EnvironmentThreadShell[];
  historyCount: number;
  loadThreadKeys: string;
  onToggle: () => void;
  roleView: boolean | undefined;
  teamCount?: number | undefined;
  onViewChange: (showRoles: boolean) => void;
  currentThreadKey: string | null;
  onAttention: (thread: EnvironmentThreadShell) => void;
}) {
  const gt = useGT();
  const descriptionId = useId();
  const label = gt("Execution threads");
  const localVisits = useUiStateStore((state) => state.threadLastVisitedAtById);
  const activity = groupSidebarActivity(threads, localVisits);
  const attention = activity.attention.length;
  const at = activity.attention.findIndex(
    (row) => scopedThreadKey(scopeThreadRef(row.environmentId, row.id)) === currentThreadKey,
  );
  const next = activity.attention[at + 1] ?? activity.attention[0];
  const running = activity.running.length;
  const attentionLabel = gt("Need attention: {count}", { count: attention });
  const runningLabel = gt("{count} running", { count: running });
  const current = threads.length - historyCount;
  const splitLabel = gt("Current: {current}. In history: {history}.", {
    current,
    history: historyCount,
  });
  const loadedLabel =
    count > threads.length
      ? gt("{loaded} of {count} loaded", { loaded: threads.length, count })
      : gt("{count} loaded", { count: threads.length });
  const members =
    teamCount === undefined ? undefined : gt("Team members: {count}", { count: teamCount });
  const showViews = expanded && roleView !== undefined;
  return (
    <>
      <SidebarFolderDropTarget id={dropId}>
        {({ ref, isOver }) => (
          <li
            ref={ref}
            data-testid="sidebar-execution-folder"
            className="ms-[1.45rem] flex min-w-0 list-none flex-wrap items-center gap-x-1 border-s border-sidebar-border/75"
          >
            <Tooltip>
              <TooltipTrigger
                render={
                  <button
                    type="button"
                    data-sidebar-row={rowId}
                    data-sidebar-parent={parentThreadKey}
                    aria-label={count > 0 ? `${label} ${count}` : label}
                    aria-describedby={descriptionId}
                    aria-expanded={expanded}
                    onClick={onToggle}
                    className={cn(
                      "flex min-h-7 min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-(--control-radius) px-1.5 py-1 text-start text-xs text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                      showViews && "min-w-fit gap-0.5 px-0.5",
                      isOver && "bg-sidebar-row-hover ring-1 ring-inset ring-primary/70",
                    )}
                  />
                }
              >
                <ChevronRightIcon
                  aria-hidden
                  className={cn("size-3 shrink-0", expanded ? "rotate-90" : "rtl:rotate-180")}
                />
                <span className={showViews ? "sr-only" : "min-w-0 truncate"}>{label}</span>
                <span
                  aria-hidden
                  className={cn(
                    "flex shrink-0 items-center gap-1.5 tabular-nums",
                    !showViews && "ms-auto",
                  )}
                >
                  <span
                    className={cn(
                      "inline-flex items-center gap-0.5",
                      running > 0 ? "text-info-foreground" : "hidden",
                    )}
                  >
                    <PlayIcon className="size-3" />
                    {running}
                  </span>
                  {!expanded ? (
                    // One number while closed; the tooltip breaks it down.
                    count > 0 && <span data-testid="execution-total-count">{count}</span>
                  ) : teamCount !== undefined ? (
                    <span
                      data-testid="execution-team-count"
                      className="inline-flex items-center gap-1 text-sidebar-foreground"
                    >
                      <UsersRoundIcon className="size-3.5" />
                      {teamCount}
                    </span>
                  ) : (
                    <span
                      data-testid="execution-current-count"
                      className="border-s border-sidebar-border ps-1"
                    >
                      {current}
                      {count > threads.length ? "+" : null}
                    </span>
                  )}
                </span>
              </TooltipTrigger>
              <TooltipPopup side="right">
                <div className="flex flex-col gap-1">
                  {members && <span>{members}</span>}
                  <span>{splitLabel}</span>
                  <span>{loadedLabel}</span>
                  <span>{attentionLabel}</span>
                  <span>{runningLabel}</span>
                </div>
              </TooltipPopup>
            </Tooltip>
            {next && (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <button
                      type="button"
                      aria-label={
                        attentionLabel + " · " + (next.source.delivery?.label ?? next.title)
                      }
                      onClick={() => onAttention(next)}
                      className="inline-flex min-h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md bg-warning/10 px-1 text-xs font-medium text-warning-foreground tabular-nums outline-none hover:bg-warning/20 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-9"
                    />
                  }
                >
                  <TriangleAlertIcon aria-hidden className="size-3" />
                  {attention}
                </TooltipTrigger>
                <TooltipPopup side="right">
                  {attentionLabel} · {next.source.delivery?.label ?? next.title}
                </TooltipPopup>
              </Tooltip>
            )}
            {showViews && (
              <div
                role="group"
                aria-label={label}
                className="me-1 my-1 flex min-w-0 max-w-[52%] shrink-0 ms-auto gap-0.5 rounded-md bg-sidebar-row-hover p-0.5"
              >
                {[gt("Tasks"), teamCount === undefined ? gt("Roles") : gt("Team")].map(
                  (caption, index) => {
                    const selected = roleView === (index === 1);
                    return (
                      <button
                        key={caption}
                        type="button"
                        aria-pressed={selected}
                        onClick={() => onViewChange(index === 1)}
                        className={cn(
                          "min-h-6 min-w-0 cursor-pointer truncate rounded-sm px-1.5 text-xs font-medium outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-9",
                          selected
                            ? "bg-sidebar text-sidebar-foreground shadow-xs ring-1 ring-inset ring-sidebar-border"
                            : "text-sidebar-muted-foreground hover:text-sidebar-foreground",
                        )}
                      >
                        {caption}
                      </button>
                    );
                  },
                )}
              </div>
            )}
            <span id={descriptionId} className="sr-only">
              {members} {splitLabel}{" "}
              {gt("Loaded threads: {loaded}. Need attention: {attention}. Running: {running}.", {
                loaded: threads.length,
                attention,
                running,
              })}
            </span>
          </li>
        )}
      </SidebarFolderDropTarget>
      {expanded && loadThreadKeys ? (
        <ExecutionFamilyStatus keys={loadThreadKeys} complete={threads.length >= count} />
      ) : null}
    </>
  );
}
