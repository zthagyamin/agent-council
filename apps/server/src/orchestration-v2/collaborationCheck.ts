import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2AppThreadLineage,
  ProviderDriverKind,
} from "@t3tools/contracts";

/**
 * Claude Code tells Claude to start agents only when asked, and the user's standing request for
 * other model families sits in the system prompt, far from the task. This puts the question next to
 * the task. Codex chats bring in peers unprompted, so they do not get it.
 */
export const COLLABORATION_CHECK =
  '[T3 Code] Check once before you start. If the user says who should do this (you alone, a named model, a council), do that. Otherwise, does the task hold (1) a decision that is costly or hard to undo, (2) a paper, report, post or substantial code to hand over, (3) parts that do not depend on each other, or (4) a problem that two tries did not solve? If so, follow the table under "T3 Code orchestration" and bring in another model family with `t3_thread_launch` at the point it names. The user has already asked for that. If not, do the work yourself. Do not mention this check.';

/**
 * Whether a person typed this message into a Claude chat of their own, so it can start a task.
 * Agents write through `mcp`; restarts, wakes and schedules through `server`.
 */
export const isUserTaskForClaude = (input: {
  readonly driver: ProviderDriverKind;
  readonly assignedLeaf: boolean;
  readonly lineage: Pick<OrchestrationV2AppThreadLineage, "sideChat">;
  readonly message: Pick<OrchestrationV2ConversationMessage, "creationSource" | "scheduledTaskId">;
}): boolean =>
  input.driver === "claudeAgent" &&
  !input.assignedLeaf &&
  input.lineage.sideChat !== true &&
  (input.message.creationSource === "web" || input.message.creationSource === "mobile") &&
  input.message.scheduledTaskId === undefined;
