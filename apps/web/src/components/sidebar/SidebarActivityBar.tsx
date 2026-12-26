import { useGT } from "gt-react";
import { CornerLeftUpIcon, PinIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { SidebarActivityFilter } from "../Sidebar.logic";

export function SidebarActivityBar({
  active,
  attention,
  running,
  onChange,
  controller,
  onReturn,
}: {
  active: SidebarActivityFilter;
  attention: number;
  running: number;
  onChange: (filter: SidebarActivityFilter) => void;
  controller: string | undefined;
  onReturn: () => void;
}) {
  const gt = useGT();
  const pinnedLabel = gt("Pinned", { $context: "thread activity filter" });
  const options = [
    { id: "all", label: gt("All", { $context: "thread activity filter" }), count: null },
    {
      id: "attention",
      label: gt("Needs you", { $context: "thread activity filter" }),
      count: attention,
    },
    { id: "running", label: gt("Running", { $context: "thread activity filter" }), count: running },
  ] as const;
  return (
    <div className="mt-1.5 min-w-0">
      <div
        role="group"
        aria-label={gt("Filter threads by activity")}
        className="flex items-stretch gap-0.5 border-b border-sidebar-border/70"
      >
        {options.map(({ id, label, count }) => (
          <button
            type="button"
            key={id}
            data-sidebar-activity={id}
            aria-pressed={id === active}
            aria-label={count === null ? label : `${label} ${count}`}
            onClick={() => onChange(id === active ? "all" : id)}
            className={cn(
              "relative flex min-h-8 min-w-0 cursor-pointer items-center justify-center gap-1.5 rounded-t-md px-1 text-xs font-medium text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring pointer-coarse:min-h-10",
              id === "all" ? "flex-[0.5]" : "flex-1",
              id === active &&
                "text-sidebar-foreground after:absolute after:inset-x-1.5 after:-bottom-px after:h-0.5 after:rounded-full after:bg-sidebar-foreground",
              id === active && id === "running" && "after:bg-info",
              id === active && id === "attention" && "after:bg-warning",
            )}
          >
            <span className="truncate">{label}</span>
            {count !== null && (
              <span
                className={cn(
                  "shrink-0 text-xs font-semibold tabular-nums",
                  count === 0
                    ? "text-sidebar-muted-foreground/65"
                    : id === "attention"
                      ? "text-warning-foreground"
                      : "text-info-foreground",
                )}
              >
                {count}
              </span>
            )}
          </button>
        ))}
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                data-sidebar-activity="pinned"
                aria-label={pinnedLabel}
                aria-pressed={active === "pinned"}
                onClick={() => onChange(active === "pinned" ? "all" : "pinned")}
                className={cn(
                  "relative flex w-7 shrink-0 cursor-pointer items-center justify-center rounded-t-md text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                  active === "pinned" &&
                    "text-sidebar-foreground after:absolute after:inset-x-1.5 after:-bottom-px after:h-0.5 after:rounded-full after:bg-sidebar-foreground",
                )}
              >
                <PinIcon aria-hidden className="size-3" />
              </button>
            }
          />
          <TooltipPopup side="bottom">{pinnedLabel}</TooltipPopup>
        </Tooltip>
      </div>
      {controller !== undefined && (
        <div className="mt-1 flex min-w-0">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  size="sm"
                  variant="ghost-muted"
                  className="min-w-0 max-w-full justify-start"
                  aria-label={gt("Back to controller: {title}", { title: controller })}
                  onClick={onReturn}
                />
              }
            >
              <CornerLeftUpIcon aria-hidden className="rtl:-scale-x-100" />
              <span className="shrink-0 text-xs">
                {gt("Controller", { $context: "thread coordinating other agents" })}
              </span>
              <span className="truncate text-xs text-sidebar-foreground">{controller}</span>
            </TooltipTrigger>
            <TooltipPopup side="bottom">
              {gt("Back to controller: {title}", { title: controller })}
            </TooltipPopup>
          </Tooltip>
        </div>
      )}
    </div>
  );
}
