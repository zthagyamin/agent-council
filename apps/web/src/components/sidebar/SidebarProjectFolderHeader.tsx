import { useDroppable } from "@dnd-kit/core";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ContextMenuSource } from "@t3tools/contracts";
import { ChevronDownIcon, PlayIcon, SquarePenIcon, TriangleAlertIcon } from "lucide-react";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { memo } from "react";

import { cn } from "~/lib/utils";
import { contextMenuSourceOf } from "../../contextMenuSource";
import type { SidebarProjectSnapshot } from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import {
  groupSidebarActivity,
  resolveSidebarFolderDot,
  resolveThreadLastVisitedAt,
} from "../Sidebar.logic";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

const FOLDER_DOT_CLASS_NAME = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
} as const;

const FOLDER_DOT_LABEL = {
  attention: msg(", needs you", { $context: "project folder status, read after its name" }),
  failed: msg(", failed", { $context: "project folder status, read after its name" }),
  unread: msg(", done", { $context: "project folder status, read after its name" }),
  working: msg(", working", { $context: "project folder status, read after its name" }),
} as const;

/** The folder's sidebar tree row; its thread rows name it as their parent. */
export function sidebarFolderRowId(projectKey: string) {
  return `folder:${projectKey}`;
}

/** Collapsible project row with quick access to hidden work. */
export const SidebarProjectFolderHeader = memo(function SidebarProjectFolderHeader(props: {
  group: SidebarProjectSnapshot;
  collapsed: boolean;
  hiddenThreads: readonly EnvironmentThreadShell[];
  onAttention?: ((thread: EnvironmentThreadShell) => void) | undefined;
  dropId?: string | undefined;
  onToggle: () => void;
  onNewThread?: (group: SidebarProjectSnapshot) => void;
  onContextMenu?: (
    group: SidebarProjectSnapshot,
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { group, collapsed, hiddenThreads, onAttention } = props;
  const rowId = sidebarFolderRowId(group.projectKey);
  const { isOver, setNodeRef } = useDroppable({
    id: props.dropId ?? rowId,
    disabled: props.dropId === undefined,
  });
  const localLastVisitedAtById = useUiStateStore((state) => state.threadLastVisitedAtById);
  const activity = collapsed ? groupSidebarActivity(hiddenThreads, localLastVisitedAtById) : null;
  const running = activity?.running.length ?? 0;
  const attention = activity?.attention.length ?? 0;
  const firstAttention = activity?.attention[0];
  const attentionLabel = gt("Needs you: {count}", { count: attention });
  const dot = collapsed
    ? resolveSidebarFolderDot(
        hiddenThreads.map((thread) => ({
          ...thread,
          lastVisitedAt: resolveThreadLastVisitedAt(
            thread.lastVisitedAt,
            localLastVisitedAtById[
              scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))
            ],
          ),
        })),
      )
    : null;
  const showDot =
    dot && (dot === "unread" || (dot === "working" ? running === 0 : attention === 0));
  return (
    <li
      ref={props.dropId === undefined ? undefined : setNodeRef}
      data-testid="sidebar-project-folder"
      className="group/project-folder relative mt-2.5 flex items-center list-none first:mt-0"
    >
      <button
        type="button"
        data-sidebar-row={rowId}
        aria-expanded={!collapsed}
        onClick={props.onToggle}
        onContextMenu={(event) => {
          if (!props.onContextMenu) return;
          event.preventDefault();
          props.onContextMenu(
            group,
            { x: event.clientX, y: event.clientY },
            contextMenuSourceOf(event),
          );
        }}
        className={cn(
          "flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          isOver && "bg-sidebar-row-hover ring-1 ring-inset ring-primary/70",
        )}
      >
        <ProjectFavicon project={group} className="size-4 shrink-0" />
        <span className="min-w-0 flex-1 truncate text-sm font-semibold text-sidebar-foreground">
          {group.displayName}
        </span>
        {showDot && dot ? (
          <span className={cn("size-1.5 shrink-0 rounded-full", FOLDER_DOT_CLASS_NAME[dot])}>
            <span className="sr-only">{m(FOLDER_DOT_LABEL[dot])}</span>
          </span>
        ) : null}
        {running > 0 && (
          <span className="flex shrink-0 items-center gap-0.5 text-xs tabular-nums text-info-foreground">
            <PlayIcon aria-hidden className="size-3" />
            <span className="sr-only">
              {gt("Running", { $context: "thread activity filter" })}{" "}
            </span>
            {running}
          </span>
        )}
        {attention > 0 && !onAttention && (
          <span className="flex shrink-0 items-center gap-0.5 text-xs tabular-nums text-warning-foreground">
            <TriangleAlertIcon aria-hidden className="size-3" />
            <span aria-hidden>{attention}</span>
            <span className="sr-only">{attentionLabel}</span>
          </span>
        )}
        <ChevronDownIcon
          aria-hidden
          className={cn(
            "size-3 shrink-0 text-sidebar-muted-foreground transition-transform",
            collapsed && "-rotate-90",
          )}
        />
      </button>
      {firstAttention && onAttention && (
        <button
          type="button"
          data-sidebar-action-for={rowId}
          aria-label={attentionLabel}
          onClick={() => onAttention(firstAttention)}
          className="flex h-8 shrink-0 items-center gap-0.5 rounded-(--control-radius) px-1 text-xs tabular-nums text-warning-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <TriangleAlertIcon aria-hidden className="size-3" />
          {attention}
        </button>
      )}
      {props.onNewThread ? (
        <span className="flex shrink-0 items-center opacity-0 focus-within:opacity-100 group-hover/project-folder:opacity-100 pointer-coarse:opacity-100">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  data-sidebar-action-for={rowId}
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt("New thread in {project}", { project: group.displayName })}
                  onClick={() => props.onNewThread?.(group)}
                />
              }
            >
              <SquarePenIcon aria-hidden />
            </TooltipTrigger>
            <TooltipPopup>
              <T>
                New thread in <Var>{group.displayName}</Var>
              </T>
            </TooltipPopup>
          </Tooltip>
        </span>
      ) : null}
    </li>
  );
});
