import {
  CommandId,
  MessageId,
  resolveProjectProviderInstanceEnabled,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { runRanAfter } from "@t3tools/shared/orchestrationV2ThreadError";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { cancelledBeforeStart } from "./RestartBackgroundNote.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

export const MEDIA_BUDGET_RECOVERY_MESSAGE_PREFIX = "message:media-budget-recovery:";
export const MAX_MEDIA_RECOVERY_CHAIN = 2;
export const MEDIA_RECOVERY_WINDOW_MS = 30 * 60 * 1_000;
export const MEDIA_BUDGET_RECOVERY_SUMMARY =
  "Rotated Antigravity session after 24 MiB inline media limit and resumed this turn";
export const MEDIA_BUDGET_RECOVERY_PROMPT =
  "Your previous Antigravity session exceeded the 24 MiB inline media request limit, so T3 Code rotated to a fresh session with this thread's text context. Continue where you left off: before repeating any state-changing command, confirm it did not already finish and is not still running. To avoid hitting the 24 MiB limit again, do not re-read large raw .wav/.flac/.png/.mp4 files in this main session; transcode audio to mono 16 kHz / 32 kbps MP3 before listening, use compressed JPEG contact sheets (<= 1280px wide) for multi-shot visuals, or delegate heavy media inspection to a disposable subagent that returns text only.";

export interface MediaBudgetRecoveryRecords {
  readonly thread: OrchestrationV2AppThread;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}

export type MediaBudgetRecoveryDecision =
  | { readonly action: "skip"; readonly reason?: "loop_limit" }
  | { readonly action: "wait_for_drain" }
  | {
      readonly action: "recover";
      readonly sourceRun: OrchestrationV2Run;
      readonly commandId: CommandId;
      readonly messageId: MessageId;
      readonly text: string;
      readonly summary: string;
    };

function isTerminalItemStatus(status: OrchestrationV2TurnItem["status"]): boolean {
  return status !== "pending" && status !== "running" && status !== "waiting";
}

function isOpenBackgroundItem(
  item: OrchestrationV2TurnItem,
  sourceRun: OrchestrationV2Run,
  rolledBackRunIds: ReadonlySet<RunId>,
): boolean {
  if (isTerminalItemStatus(item.status)) return false;
  if (item.runId !== null && rolledBackRunIds.has(item.runId)) return false;
  if (
    item.runId !== sourceRun.id &&
    (sourceRun.providerThreadId === null || item.providerThreadId !== sourceRun.providerThreadId)
  ) {
    return false;
  }
  if (
    item.type === "subagent" &&
    item.origin === "app_owned" &&
    (item.childThreadId !== null || item.remoteChild !== undefined)
  ) {
    return false;
  }
  return true;
}

export function evaluateMediaBudgetRecovery(
  records: MediaBudgetRecoveryRecords,
  failedRunId: RunId,
  nowMs: number,
): MediaBudgetRecoveryDecision {
  const { thread } = records;
  if (
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.settledOverride === "settled" ||
    (thread.snoozedUntil != null && DateTime.toEpochMillis(thread.snoozedUntil) > nowMs)
  ) {
    return { action: "skip" };
  }
  const sourceRun = records.runs.find((run) => run.id === failedRunId);
  if (
    sourceRun === undefined ||
    sourceRun.status !== "failed" ||
    sourceRun.providerInstanceId !== thread.providerInstanceId ||
    sourceRun.delegatedTaskId !== undefined
  ) {
    return { action: "skip" };
  }
  const executedRuns = records.runs.filter(
    (run) => run.status !== "queued" && !cancelledBeforeStart(run),
  );
  if (executedRuns.some((run) => run.id !== sourceRun.id && runRanAfter(run, sourceRun))) {
    return { action: "skip" };
  }
  const hasOverflowError = records.turnItems.some(
    (item) =>
      item.type === "error" &&
      item.runId === sourceRun.id &&
      item.nodeId === sourceRun.rootNodeId &&
      item.failure.code === "INLINE_MEDIA_BUDGET_EXCEEDED",
  );
  if (!hasOverflowError) return { action: "skip" };
  if (
    records.turnItems.some(
      (item) => item.runId === sourceRun.id && item.type === "run_interrupt_request",
    )
  ) {
    return { action: "skip" };
  }
  const hasPendingRuntimeRequest = records.runtimeRequests.some(
    (request) =>
      request.kind !== "dynamic_tool_call" &&
      request.kind !== "auth_refresh" &&
      request.status === "pending",
  );
  if (hasPendingRuntimeRequest) return { action: "skip" };
  if (
    records.turnItems.some(
      (item) => item.type === "secret_request" && item.secretStatus === "pending",
    )
  ) {
    return { action: "skip" };
  }
  const messageId = MessageId.make(`${MEDIA_BUDGET_RECOVERY_MESSAGE_PREFIX}${sourceRun.id}`);
  if (records.messages.some((message) => message.id === messageId)) {
    return { action: "skip" };
  }

  const loopWindowStart =
    DateTime.toEpochMillis(sourceRun.completedAt ?? sourceRun.requestedAt) - MEDIA_RECOVERY_WINDOW_MS;
  const descending = executedRuns
    .filter((run) => run.ordinal <= sourceRun.ordinal)
    .toSorted((a, b) => b.ordinal - a.ordinal);
  let chainLength = 0;
  for (const run of descending) {
    if (!run.userMessageId.startsWith(MEDIA_BUDGET_RECOVERY_MESSAGE_PREFIX)) break;
    if (DateTime.toEpochMillis(run.requestedAt) < loopWindowStart) break;
    chainLength += 1;
  }
  if (chainLength >= MAX_MEDIA_RECOVERY_CHAIN) {
    return { action: "skip", reason: "loop_limit" };
  }

  const rolledBackRunIds = new Set(
    records.runs.filter((run) => run.status === "rolled_back").map((run) => run.id),
  );
  const hasOpenItem = records.turnItems.some((item) =>
    isOpenBackgroundItem(item, sourceRun, rolledBackRunIds),
  );
  const activeProviderThread =
    sourceRun.providerThreadId === null
      ? undefined
      : records.providerThreads.find((candidate) => candidate.id === sourceRun.providerThreadId);
  const hasPendingTasks =
    activeProviderThread !== undefined &&
    activeProviderThread.ownerNodeId === null &&
    (activeProviderThread.pendingBackgroundTasks ?? []).length > 0;
  if (hasOpenItem || hasPendingTasks) {
    return { action: "wait_for_drain" };
  }

  return {
    action: "recover",
    sourceRun,
    commandId: CommandId.make(`command:media-budget-recovery:${sourceRun.id}`),
    messageId,
    text: MEDIA_BUDGET_RECOVERY_PROMPT,
    summary: MEDIA_BUDGET_RECOVERY_SUMMARY,
  };
}

/**
 * Watches failed Antigravity runs and automatically rotates into a fresh native
 * session once any surviving background work drains, when a single turn hit the
 * 24 MiB inline media limit. Strictly bounded per thread to prevent retry loops.
 */
export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const waitingForDrain = new Map<ThreadId, RunId>();

  const recoverIfNeeded = Effect.fn("MediaBudgetRecoveryService.recoverIfNeeded")(
    function* (threadId: ThreadId, failedRunId: RunId) {
      const current = yield* settings.getSettings;
      const thread = yield* projections.getThread(threadId);
      const isAntigravity = Object.hasOwn(current.providerInstances, thread.providerInstanceId)
        ? current.providerInstances[thread.providerInstanceId]?.driver === "antigravity"
        : thread.providerInstanceId === "antigravity";
      if (
        !isAntigravity ||
        !resolveProjectProviderInstanceEnabled(
          current,
          thread.projectId,
          thread.providerInstanceId,
        )
      ) {
        waitingForDrain.delete(threadId);
        return;
      }
      const messageId = MessageId.make(`${MEDIA_BUDGET_RECOVERY_MESSAGE_PREFIX}${failedRunId}`);
      const activeProviderThreadIds =
        thread.activeProviderThreadId === null ? [] : [thread.activeProviderThreadId];
      const [runRecords, openItemRecords] = yield* Effect.all([
        projections.getThreadRecords(
          threadId,
          ["runs", "messages", "providerThreads", "runtimeRequests", "turnItems"],
          {
            latestRunLimit: 10,
            runStatuses: ["preparing", "starting", "running", "rolled_back"],
            messageIds: [messageId],
            providerThreadIds: activeProviderThreadIds,
            runtimeRequestStatuses: ["pending"],
            turnItemRunIds: [failedRunId],
          },
        ),
        projections.getThreadRecords(threadId, ["turnItems"], {
          turnItemStatuses: ["pending", "running", "waiting"],
        }),
      ]);
      if (
        !resolveProjectProviderInstanceEnabled(
          current,
          runRecords.thread.projectId,
          runRecords.thread.providerInstanceId,
        )
      ) {
        waitingForDrain.delete(threadId);
        return;
      }
      const mergedItems = new Map(runRecords.turnItems.map((item) => [item.id, item]));
      for (const item of openItemRecords.turnItems) mergedItems.set(item.id, item);
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const decision = evaluateMediaBudgetRecovery(
        {
          thread: runRecords.thread,
          runs: runRecords.runs,
          messages: runRecords.messages,
          providerThreads: runRecords.providerThreads,
          runtimeRequests: runRecords.runtimeRequests,
          turnItems: [...mergedItems.values()],
        },
        failedRunId,
        nowMs,
      );
      if (decision.action === "wait_for_drain") {
        waitingForDrain.set(threadId, failedRunId);
        return;
      }
      waitingForDrain.delete(threadId);
      if (decision.action === "skip") {
        if (decision.reason === "loop_limit") {
          yield* Effect.logWarning(
            "Skipping automatic Antigravity media-budget recovery after consecutive limit hits",
            { threadId, failedRunId, maxChain: MAX_MEDIA_RECOVERY_CHAIN },
          );
        }
        return;
      }
      yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId: decision.commandId,
          threadId,
          messageId: decision.messageId,
          text: decision.text,
          notification: {
            source: { kind: "system" },
            outcome: "updated",
            summary: decision.summary,
            detail: decision.text,
          },
          attachments: [],
          modelSelection: decision.sourceRun.modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.catchTags({
            ThreadManagementProviderInstanceDisabledError: (error) =>
              Effect.logInfo("orchestration-v2.media-budget-recovery.instance-disabled", {
                threadId,
                failedRunId,
                projectId: error.projectId,
                instanceId: error.instanceId,
              }),
            OrchestratorRuntimeModeAboveCeilingError: () =>
              Effect.logInfo("orchestration-v2.media-budget-recovery.above-ceiling", {
                threadId,
                failedRunId,
              }),
          }),
        );
    },
    (effect, threadId, failedRunId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("orchestration-v2.media-budget-recovery.failed", {
            threadId,
            failedRunId,
            cause,
          }),
        ),
      ),
  );

  const start = Effect.fn("MediaBudgetRecoveryService.start")(function* () {
    const workers = yield* FiberMap.make<ThreadId>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) => {
        if (event.type === "run.updated" && event.payload.status === "failed") {
          return FiberMap.run(workers, event.threadId, recoverIfNeeded(event.threadId, event.payload.id));
        }
        if (
          event.type === "run.created" ||
          event.type === "thread.deleted" ||
          event.type === "thread.archived"
        ) {
          waitingForDrain.delete(event.threadId);
          return Effect.void;
        }
        if (
          ((event.type === "turn-item.updated" && isTerminalItemStatus(event.payload.status)) ||
            event.type === "provider-thread.updated") &&
          waitingForDrain.has(event.threadId)
        ) {
          const runId = waitingForDrain.get(event.threadId)!;
          return FiberMap.run(workers, event.threadId, recoverIfNeeded(event.threadId, runId));
        }
        return Effect.void;
      }),
    );
  });

  return { start };
});
