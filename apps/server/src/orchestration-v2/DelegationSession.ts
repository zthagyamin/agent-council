import { deliveryWorkstream } from "@t3tools/contracts";
import type {
  OrchestrationV2ThreadShell,
  OrchestrationV2AppThread,
  ModelSelection,
  RuntimeMode,
  ProviderInteractionMode,
} from "@t3tools/contracts";
import * as Context from "effect/Context";

// Internal selection only. A caller cannot nominate an arbitrary existing thread.
export const DelegationSession = Context.Reference<
  | {
      readonly role: string;
      readonly freshContext?: boolean;
      readonly expected?: OrchestrationV2ThreadShell;
    }
  | undefined
>("t3/orchestration-v2/DelegationSession", { defaultValue: () => undefined });

// Selection follows the seat. Only an unchanged model may inherit its tuning.
export function continuationPlan(
  seat: Pick<
    OrchestrationV2ThreadShell,
    "providerInstanceId" | "modelSelection" | "delivery" | "status"
  >,
  request: {
    readonly fresh?: boolean | undefined;
    readonly context?: "continue" | "reset" | undefined;
    readonly workstream?: string | undefined;
    readonly deliverable?: string | undefined;
  },
  selection: ModelSelection,
  risk?: string,
  explicitOptions = selection.options !== undefined,
) {
  const changed =
    seat.providerInstanceId !== selection.instanceId ||
    seat.modelSelection.model !== selection.model;
  const prior = seat.delivery ? deliveryWorkstream(seat.delivery) : undefined;
  const resetReason =
    risk ??
    (seat.status === "failed" || seat.status === "interrupted"
      ? "recovery"
      : changed
        ? "model_changed"
        : request.context === "reset" || request.fresh
          ? "requested"
          : prior !== deliveryWorkstream(request)
            ? "workstream_changed"
            : undefined);
  return {
    resetReason,
    modelSelection: !changed && !explicitOptions ? seat.modelSelection : selection,
  };
}
export function matchesDelegation(
  child: OrchestrationV2ThreadShell,
  parent: OrchestrationV2AppThread,
  role: string,
  target: {
    readonly modelSelection: ModelSelection;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
  },
) {
  return (
    !parent.linkOrigin &&
    !parent.delegatedFrom &&
    !parent.lineage.parentThreadId &&
    child.id !== parent.id &&
    child.id.startsWith("thread:delegated-task:") &&
    child.createdBy === "agent" &&
    child.creationSource === "mcp" &&
    child.lineage.parentThreadId === parent.id &&
    child.lineage.relationshipToParent === "subagent" &&
    child.forkedFrom?.type === "node" &&
    !child.linkOrigin &&
    !child.delegatedFrom &&
    child.executionRole === role &&
    child.projectId === parent.projectId &&
    child.branch === parent.branch &&
    child.worktreePath === parent.worktreePath &&
    child.runtimeMode === target.runtimeMode &&
    child.interactionMode === target.interactionMode &&
    !child.delivery?.isolated
  );
}

export function idleDelegation(child: OrchestrationV2ThreadShell) {
  return (
    ((child.status === "completed" && !!child.activeProviderThreadId) ||
      child.status === "failed" ||
      child.status === "interrupted") &&
    !!child.latestRunId &&
    !child.latestRunStopRequested &&
    !child.archivedAt &&
    !child.deletedAt &&
    !child.activeRunId &&
    !child.activityRunStatus &&
    !child.pendingRuntimeRequest &&
    !child.pendingBackgroundTasks?.length &&
    !child.pendingGuestMessageCount &&
    !child.latestUserAuthoredMessageAt &&
    !child.goal &&
    !child.snoozedUntil &&
    child.settledOverride !== "settled"
  );
}
