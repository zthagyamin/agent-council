import { useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import type { SidebarExecutionRole } from "./sidebarExecutionRoles";

export function SidebarExecutionGuides({ nested }: { nested: boolean }) {
  return (
    <>
      <span
        aria-hidden
        className={cn(
          "pointer-events-none absolute inset-y-0 start-[1.375rem] w-px pointer-coarse:start-[2.125rem]",
          nested ? "bg-sidebar-border/55" : "bg-sidebar-border/85",
        )}
      />
      {nested && (
        <span
          aria-hidden
          className="pointer-events-none absolute inset-y-0 start-[2.125rem] w-px pointer-coarse:start-[2.875rem] bg-sidebar-border/90"
        />
      )}
    </>
  );
}

export function SidebarExecutionRoleHeader({
  role,
  history,
  nested = false,
}: {
  role: SidebarExecutionRole | undefined;
  nested?: boolean;
  history?: {
    rowId: string;
    parentRow: string;
    count: number;
    expanded: boolean;
    onToggle: () => void;
  };
}) {
  const gt = useGT();
  const labels = useExecutionRoleLabels();
  const label = role ? labels[role] : undefined;
  const rails = <SidebarExecutionGuides nested={nested} />;
  const indent = nested ? "ps-10 pointer-coarse:ps-13" : "ps-7 pointer-coarse:ps-10";
  return history ? (
    <li className={cn("relative list-none", indent)}>
      {rails}
      <button
        type="button"
        data-sidebar-row={history.rowId}
        data-sidebar-parent={history.parentRow}
        aria-label={
          label
            ? gt("{role} history ({count})", { role: label, count: history.count })
            : gt("Execution history ({count})", { count: history.count })
        }
        aria-expanded={history.expanded}
        onClick={history.onToggle}
        className="flex min-h-6 w-full cursor-pointer items-center gap-1 rounded-(--control-radius) px-2 py-0.5 text-start text-2xs text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <ChevronRightIcon
          aria-hidden
          className={cn("size-3 shrink-0", history.expanded ? "rotate-90" : "rtl:rotate-180")}
        />
        <span className="min-w-0 truncate">{gt("History")}</span>
        <span className="ms-auto shrink-0 tabular-nums">{history.count}</span>
      </button>
    </li>
  ) : (
    <li data-execution-role={role} className={cn("relative list-none", indent)}>
      {rails}
      <div className="break-words px-2 py-0.5 text-2xs font-medium text-sidebar-muted-foreground">
        {label}
      </div>
    </li>
  );
}
export function useExecutionRoleLabels(): Record<SidebarExecutionRole, string> {
  const gt = useGT();
  return {
    experiment: gt("Experiment owner"),
    methods: gt("Methods researcher"),
    analysis: gt("Analysis & recompute"),
    statistics: gt("Statistical auditor"),
    paper: gt("Paper reviewer"),
    engineering: gt("Engineering executor"),
    planning: gt("Planner"),
    backend: gt("Backend engineer"),
    product: gt("Product lead"),
    implementation: gt("Implementer"),
    research: gt("Researcher"),
    architecture: gt("Architect"),
    reviewer: gt("Reviewer"),
    review: gt("Review"),
    test: gt("Tester"),
    design: gt("Designer"),
  };
}
