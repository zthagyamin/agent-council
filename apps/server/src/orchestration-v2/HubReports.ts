import {
  CommandId,
  MessageId,
  type CollaborationHub,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  ThreadId,
  type RunId,
} from "@t3tools/contracts";
import { formatThreadLink } from "@t3tools/shared/threadLinks";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { checkDispatchBudget } from "../mcp/dispatchQuota.ts";
import { PEER_UNDELIVERED } from "../mcp/peerWaitReply.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as DueHint from "../scheduling/DueHint.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  hubAdoptedLines,
  hubBranches,
  hubBranchSince,
  hubParentOf,
  reportedKeys,
  reportKey,
  reportMessageId,
} from "./hub.ts";
import { completionKey } from "./HubDelivery.ts";
import type { HubAssignment } from "./HubExecutors.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** Lets results that arrive together share one wake. */
const SETTLE_MS = 10_000;
/** A restart cancels a run and starts its continuation; a stop for good looks the same at first. */
const STOPPED_SETTLE_MS = 2 * 60_000;
/** A turn that ended on a long job is news once, before the job is done. */
const BACKGROUND_NOTE_MS = 2 * 60 * 60_000;
/** Executors lead with a ~1,500-char standalone summary; full tables stay on demand via t3_thread_read. */
const ANSWER_MAX_CHARS = 1_800;
const MAX_PER_REPORT = 6;
const RETRY_MS = 60_000;

type Outcome = "done" | "failed" | "stopped" | "held" | "question" | "background";
export type ExecutorState =
  | { readonly ready: false; readonly dueAtMs: number; readonly settling?: true }
  | {
      readonly ready: true;
      readonly outcome: Outcome;
      readonly key: string;
      readonly runId: RunId | null;
      readonly dueAtMs: number;
    };

const later = (dueAtMs = Infinity, settling = false): ExecutorState => ({
  ready: false,
  dueAtMs,
  ...(settling ? { settling: true as const } : {}),
});

// A completed result keeps one identity through changes of slot, delivery and branch ownership.
function alreadyReported(
  told: ReadonlySet<string>,
  assignment: HubAssignment,
  runId: RunId,
  isBranch: boolean,
) {
  return (
    told.has(completionKey(assignment.messageId, runId)) ||
    ((!assignment.newest || !isBranch || runId === assignment.run?.id) &&
      told.has(reportKey(assignment.messageId)))
  );
}

function pendingOrder(a: HubAssignment, told: ReadonlySet<string>, branch: boolean): boolean {
  const result = a.result === undefined ? a.run : a.result;
  // Superseded terminal failures remain in history but never block work above them.
  // Active and queued predecessors are still real work.
  if (!a.newest && (!result || ["cancelled", "interrupted", "failed"].includes(result.status)))
    return false;
  if (a.newest && a.held) return true;
  if (result?.status === "completed" && alreadyReported(told, a, result.id, branch)) {
    // Legacy/in-memory stores may not supply an attributed result; a new stage can still arrive.
    return a.newest && a.result === undefined;
  }
  return true;
}

export function executorState(
  shell: OrchestrationV2ThreadShell,
  assignment: HubAssignment,
  nowMs: number,
  startedAtMs = 0,
  _isBranch = false,
): ExecutorState {
  const key = reportKey(assignment.messageId);
  const explicit = assignment.result;
  const userSpoke =
    shell.latestUserAuthoredMessageAt != null &&
    DateTime.toEpochMillis(shell.latestUserAuthoredMessageAt) > Date.parse(assignment.sentAt);
  const source =
    explicit !== undefined
      ? explicit
      : !assignment.newest || (userSpoke && assignment.run?.status === "completed")
        ? assignment.run
        : undefined;
  const runId = source === undefined ? shell.latestRunId : (source?.id ?? null);
  const same = runId === shell.latestRunId;
  const status = same ? shell.status : source?.status;
  const endedMs = source?.completedAt
    ? Date.parse(source.completedAt)
    : same && shell.latestRunCompletedAt != null
      ? DateTime.toEpochMillis(shell.latestRunCompletedAt)
      : undefined;
  const after = (
    delay: number,
    outcome: Outcome,
    receipt: string,
    from = endedMs,
  ): ExecutorState => {
    if (from === undefined || !Number.isFinite(from)) return later();
    const dueAtMs = from + delay;
    return dueAtMs > nowMs
      ? later(dueAtMs, outcome === "done")
      : { ready: true, outcome, key: receipt, runId, dueAtMs };
  };
  if (assignment.newest && assignment.held)
    return after(
      STOPPED_SETTLE_MS,
      "held",
      reportKey(`${key}:held`),
      Math.max(Date.parse(assignment.sentAt), startedAtMs),
    );
  if (assignment.run?.status === "queued" || !runId) return later();
  if (!assignment.newest) {
    return status === "completed"
      ? after(0, "done", completionKey(assignment.messageId, runId), endedMs ?? 0)
      : later();
  }
  const request = same ? shell.pendingRuntimeRequest : null;
  if (request)
    return {
      ready: true,
      outcome: "question",
      key: reportKey(`${key}:${request.id}`),
      runId,
      dueAtMs: nowMs,
    };
  const brokenOff = reportKey(`${key}:${runId}`);
  const settledMs = endedMs === undefined ? undefined : Math.max(endedMs, startedAtMs);
  switch (status) {
    case "completed":
      return after(
        SETTLE_MS,
        "done",
        completionKey(assignment.messageId, runId),
        endedMs ?? (explicit === undefined ? 0 : undefined),
      );
    case "failed": {
      const recovery = shell.limitRecovery;
      return same &&
        shell.lastErrorClass === "usage_limit" &&
        recovery?.autoResume === true &&
        recovery.runId === runId
        ? later()
        : after(STOPPED_SETTLE_MS, "failed", brokenOff, settledMs);
    }
    case "cancelled":
    case "interrupted":
      return after(STOPPED_SETTLE_MS, "stopped", brokenOff, settledMs);
    case "waiting":
      return same && shell.activeRunId === null && (shell.pendingBackgroundTasks?.length ?? 0) > 0
        ? after(BACKGROUND_NOTE_MS, "background", reportKey(`${key}:background`))
        : later();
    default:
      return later();
  }
}

/** A hub in the middle of a turn, held by a question or out of quota keeps its results for later. */
export const hubCanWake = (shell: OrchestrationV2ThreadShell, isStrictHub = true): boolean =>
  shell.archivedAt === null &&
  shell.deletedAt === null &&
  shell.pendingRuntimeRequest === null &&
  !["queued", "preparing", "starting", "running"].includes(shell.status) &&
  !(shell.status === "failed" && shell.lastErrorClass === "usage_limit") &&
  (isStrictHub || shell.status !== "interrupted");

const HEADINGS: Record<Outcome, string> = {
  done: "finished",
  failed: "failed",
  stopped: "was stopped",
  held: "holds back its queued messages",
  question: "needs an answer",
  background: "ended its turn, but a background job it started is still running",
};

interface ReportEntry {
  readonly link: string;
  readonly threadId: ThreadId;
  readonly outcome: Outcome;
  readonly body: string;
}

interface InFlightEntry {
  readonly link: string;
  readonly threadId: ThreadId;
  readonly status: string;
}

export const reportText = (
  hub: CollaborationHub | undefined,
  entries: ReadonlyArray<ReportEntry>,
  inFlight: ReadonlyArray<InFlightEntry> = [],
): string =>
  [
    hub !== undefined
      ? `[T3 Code] News from ${entries.length === 1 ? "an executor chat" : `${entries.length} executor chats`}. These are the executors' claims: judge them before you pass them on, open the evidence a decision rests on, and send weak work back to the same chat. Then update the ledger (${hub.ledger}) and tell the user in plain words what changed, what was checked and what was not.${inFlight.length > 0 ? " Other executor chats are still running: if nothing needs the user's decision yet, dispatch any next step and keep your reply to the user within 3 lines." : " If nothing more can be done without the user, end your turn."}`
      : `[T3 Code] News from ${entries.length === 1 ? "a collaboration chat" : `${entries.length} collaboration chats`} you launched. Review the claims against raw files before passing conclusions on.${inFlight.length > 0 ? " Other collaboration chats are still running." : ""}`,
    ...entries.map(
      (entry) =>
        `## ${entry.link} ${HEADINGS[entry.outcome]}\nthreadId: ${entry.threadId}\n\n${entry.body}`,
    ),
    inFlight.length > 0
      ? `Still running (${inFlight.length}):\n${inFlight.map((item) => `- ${item.link} (${item.status})`).join("\n")}`
      : "No other executor chats are running.",
  ].join("\n\n");

const affectsReports = (event: OrchestrationV2DomainEvent) =>
  event.type.startsWith("thread.") ||
  event.type === "run.created" ||
  event.type === "run.updated" ||
  event.type === "runtime-request.updated" ||
  event.type.startsWith("provider-thread.") ||
  // These cards wait for the user without a runtime request.
  (event.type === "turn-item.updated" &&
    (event.payload.type === "secret_request" || event.payload.type === "link_request"));

const makeSweep = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const startedAtMs = DateTime.toEpochMillis(yield* DateTime.now);
  const due = DueHint.make();
  yield* forkParked(
    Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
      affectsReports(event) ? due.invalidate : Effect.void,
    ),
  );
  yield* forkParked(Stream.runForEach(settings.streamChanges, () => due.invalidate));

  const describe = Effect.fn("HubReports.describe")(function* (
    shell: OrchestrationV2ThreadShell,
    assignment: HubAssignment,
    state: Extract<ExecutorState, { ready: true }>,
  ) {
    const { outcome, runId } = state;
    const link = formatThreadLink(
      { environmentId: yield* environment.getEnvironmentId, threadId: shell.id },
      shell.title,
    );
    const entry = (body: string): ReportEntry => ({ link, threadId: shell.id, outcome, body });
    const request = shell.pendingRuntimeRequest;
    if (outcome === "question" && request !== null)
      return entry(
        request.userOnly === true || request.kind !== "user_input"
          ? "It asks for an approval or a value that only the user can give. Tell the user and name the chat."
          : `Read the question with t3_pending_request action read and requestId ${request.id}. Answer it with action respond only when the task or the user's words settle it; otherwise ask the user.`,
      );
    if (assignment.blind)
      return entry("A blind review. Read it with t3_thread_read when you compare the opinions.");
    if (outcome === "held")
      return entry(
        "A stop or a failure left its queued messages on hold, so it has not started on your last one. Only the user can release them in that chat. Tell the user.",
      );
    const userSpoke =
      shell.latestUserAuthoredMessageAt != null &&
      DateTime.toEpochMillis(shell.latestUserAuthoredMessageAt) > Date.parse(assignment.sentAt);
    // Use precisely the run encoded in the receipt. Never look up the latest chat again.
    if (runId === null) return entry("No answer.");
    const [answer, answerState] = yield* Effect.all([
      projections.getRunAnswerExcerpt({ threadId: shell.id, runId, maxChars: ANSWER_MAX_CHARS }),
      projections.getRunAnswerState(shell.id, runId),
    ]);
    const lines = [
      `Tool calls in this turn: ${answerState.toolCalls}.`,
      ...(outcome === "done" && (answerState.unanswered || answer === null)
        ? [PEER_UNDELIVERED]
        : []),
      ...(outcome === "stopped" ? ["Do not start it again unless the user wants that."] : []),
      ...(outcome === "failed"
        ? ["Find the cause before you send the work again, and tell the user if it fails twice."]
        : []),
      ...(assignment.newest ? [] : ["This answers an earlier order of yours to that chat."]),
      ...(userSpoke
        ? [
            "The user has written in that chat since your order. Read it if that may change the result.",
          ]
        : []),
      ...(runId === shell.latestRunId && shell.lastError != null && outcome === "failed"
        ? [`Error: ${shell.lastError.slice(0, 300)}`]
        : []),
    ];
    return entry(
      [
        lines.join(" "),
        ...(answer === null ? [] : [answer.text]),
        ...(answer?.cut === true
          ? [
              `(Showing first ${ANSWER_MAX_CHARS} of ${answer.totalChars} chars. If the summary above is not enough to judge, read the rest with t3_thread_read.)`,
            ]
          : []),
      ].join("\n\n"),
    );
  });

  return Effect.fn("HubReports.sweep")(function* () {
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    if (yield* due.isIdle(nowMs)) return;
    const readVersion = yield* due.version;
    const current = yield* settings.getSettings;
    const open = new Map<
      ThreadId,
      {
        readonly hub: CollaborationHub | undefined;
        readonly branchIds: ReadonlySet<string>;
        readonly waiting: ReadonlyArray<HubAssignment>;
        readonly told: ReadonlySet<string>;
        readonly lastReadAt: ReadonlyMap<string, string>;
      }
    >();
    const alreadyReadDone = (
      reads: ReadonlyMap<string, string>,
      state: Extract<ExecutorState, { ready: true }>,
    ) => state.outcome === "done" && state.runId !== null && reads.has(state.runId);
    const startedAtIso = DateTime.formatIso(DateTime.makeUnsafe(startedAtMs));
    const configuredHubIds = Object.keys(current.collaboration.hubs);
    const autoCoordinatorIds = yield* Effect.suspend(() =>
      projections.getAutoCoordinatorIds({
        since: startedAtIso,
        excludeHubIds: configuredHubIds,
      }),
    ).pipe(Effect.catchCause(() => Effect.succeed([] as ReadonlyArray<ThreadId>)));
    const candidateMap = new Map<
      ThreadId,
      {
        readonly hub: CollaborationHub | undefined;
        readonly defaultSince: string | undefined;
        readonly resumeCurrent?: true;
      }
    >();
    for (const [id, hub] of Object.entries(current.collaboration.hubs)) {
      candidateMap.set(ThreadId.make(id), { hub, defaultSince: hub.since });
    }
    // Include adopted lines not registered as strict hubs so `hasOpenWork` tracks their in-flight L2s too.
    for (const hub of Object.values(current.collaboration.hubs)) {
      for (const [lineId, line] of Object.entries(hub.lines ?? {})) {
        const tid = ThreadId.make(lineId);
        if (!candidateMap.has(tid)) {
          candidateMap.set(tid, { hub: undefined, defaultSince: line.since });
        }
      }
    }
    for (const hubId of autoCoordinatorIds) {
      if (!candidateMap.has(hubId)) {
        candidateMap.set(hubId, {
          hub: undefined,
          defaultSince: startedAtIso,
          resumeCurrent: true,
        });
      }
    }
    for (const [hubId, { hub, defaultSince, resumeCurrent }] of candidateMap) {
      const branches = hub === undefined ? [] : hubBranches(current, hubId);
      const branchIds = new Set(branches);
      const adoptedMap = hub === undefined ? {} : hubAdoptedLines(current, hubId);
      const adoptedLines = Object.keys(adoptedMap);
      const branchSince: Record<string, string> = {};
      for (const branchId of branches) {
        const floor = hubBranchSince(current, hubId, branchId);
        if (floor !== undefined) branchSince[branchId] = floor;
      }
      const [reportIds, assignments] = yield* Effect.all([
        projections.getHubReportMessageIds(hubId),
        projections.getHubAssignments({
          hubId,
          branches,
          branchSince,
          adoptedLines,
          since: defaultSince,
          ...(resumeCurrent ? { resumeCurrent } : {}),
        }),
      ]);
      const told = reportedKeys(reportIds);
      const waiting = assignments.filter((a) => pendingOrder(a, told, branchIds.has(a.threadId)));
      const runIds = waiting.flatMap((a) =>
        a.result?.status === "completed" ? [a.result.id] : [],
      );
      const targetIds = [...new Set(waiting.map((item) => item.threadId))];
      const minSentAt = waiting.reduce<string | undefined>(
        (earliest, item) =>
          earliest === undefined || item.sentAt < earliest ? item.sentAt : earliest,
        undefined,
      );
      const lastReadAt =
        targetIds.length === 0
          ? (new Map<string, string>() as ReadonlyMap<string, string>)
          : yield* Effect.suspend(() =>
              projections.getHubLastReadAt(hubId, {
                targetIds,
                ...(waiting.every((a) => a.result !== undefined) ? { runIds } : {}),
                ...(minSentAt === undefined ? {} : { since: minSentAt }),
                includeWait: true,
              }),
            ).pipe(Effect.catchCause(() => Effect.succeed(new Map<string, string>())));
      open.set(hubId, {
        hub,
        branchIds,
        told,
        lastReadAt,
        waiting,
      });
    }
    // A branch that ended its turn to wait for its own executors is not done.
    const hasOpenWork = Effect.fn("HubReports.hasOpenWork")(function* (
      branchId: ThreadId,
      branchShell: OrchestrationV2ThreadShell,
      parentOrder: HubAssignment,
    ) {
      const branch = open.get(branchId);
      // A branch occupied by a direct chat will take its children's results later.
      // Only a durable stop can prevent that. Never promote its initial progress note.
      if (
        branchShell.archivedAt !== null ||
        branchShell.deletedAt !== null ||
        (branchShell.status === "failed" && branchShell.lastErrorClass === "usage_limit") ||
        (yield* projections.hasHeldQueue(branchId))
      )
        return false;
      for (const assignment of branch?.waiting ?? []) {
        if (
          assignment.senderRunId !== undefined &&
          (assignment.senderRunId === null ||
            (assignment.senderRunId !== parentOrder.run?.id &&
              assignment.senderRunId !== parentOrder.result?.id &&
              !parentOrder.relatedRunIds?.includes(assignment.senderRunId)))
        )
          continue;
        const shell = yield* projections.getThreadShell(assignment.threadId);
        if (shell === null) continue;
        const childIsBranch = branch?.branchIds.has(assignment.threadId) ?? false;
        const state = executorState(shell, assignment, nowMs, startedAtMs, childIsBranch);
        if (state.ready && alreadyReadDone(branch!.lastReadAt, state)) continue;
        // An unresolved approval/question below a branch still keeps the branch open (fixes R2).
        if (
          !state.ready ||
          state.outcome === "background" ||
          state.outcome === "question" ||
          !branch!.told.has(state.key)
        )
          return true;
      }
      return false;
    });
    let nextMs = Infinity;
    let acted = false;
    for (const [hubId, { hub, branchIds, told, lastReadAt, waiting }] of open) {
      if (waiting.length === 0) continue;
      const hubShell = yield* projections.getThreadShell(hubId);
      if (hubShell === null || !hubCanWake(hubShell, hub !== undefined)) continue;
      if (yield* projections.hasHeldQueue(hubId)) continue;
      const isLine = hubParentOf(current, hubId) !== undefined;
      let origin: RunId | null | undefined;
      const keys: Array<string> = [];
      let firstDue = Infinity;
      let settling = Infinity;
      const entries: Array<ReportEntry> = [];
      const inFlight: Array<InFlightEntry & { origin?: RunId | null | undefined }> = [];
      const reportedThreadIds = new Set<string>();
      for (const assignment of waiting) {
        const shell = yield* projections.getThreadShell(assignment.threadId);
        if (shell === null) continue;
        const isBranch = branchIds.has(assignment.threadId);
        const state = executorState(shell, assignment, nowMs, startedAtMs, isBranch);
        if (!state.ready) {
          nextMs = Math.min(nextMs, state.dueAtMs);
          if (state.settling) settling = Math.min(settling, state.dueAtMs);
          if (
            assignment.newest &&
            !reportedThreadIds.has(shell.id) &&
            !inFlight.some((item) => item.threadId === shell.id)
          ) {
            inFlight.push({
              link: formatThreadLink(
                { environmentId: yield* environment.getEnvironmentId, threadId: shell.id },
                shell.title,
              ),
              threadId: shell.id,
              origin: assignment.senderRunId,
              status: shell.status,
            });
          }
          continue;
        }
        if (told.has(state.key) || alreadyReadDone(lastReadAt, state)) continue;
        // Only normal completions/background wait for sub-executors; failures, stops, held queues and questions escalate immediately (fixes R3).
        const blocksOnChildren = state.outcome === "done" || state.outcome === "background";
        if (blocksOnChildren && (yield* hasOpenWork(shell.id, shell, assignment))) {
          if (
            assignment.newest &&
            !reportedThreadIds.has(shell.id) &&
            !inFlight.some((item) => item.threadId === shell.id)
          ) {
            inFlight.push({
              link: formatThreadLink(
                { environmentId: yield* environment.getEnvironmentId, threadId: shell.id },
                shell.title,
              ),
              threadId: shell.id,
              origin: assignment.senderRunId,
              status: "branch running",
            });
          }
          continue;
        }
        // A branch may be doing independent work for the user. One wake can only
        // answer one sending turn. Prefer a question or error over settled completions.
        if (isLine && entries.length && assignment.senderRunId !== origin) {
          if (
            blocksOnChildren ||
            entries.some((e) => e.outcome !== "done" && e.outcome !== "background")
          )
            continue;
          entries.length = keys.length = 0;
          reportedThreadIds.clear();
          firstDue = Infinity;
        }
        if (entries.length >= MAX_PER_REPORT) continue;
        origin = assignment.senderRunId;
        keys.push(state.key);
        reportedThreadIds.add(shell.id);
        firstDue = Math.min(firstDue, state.dueAtMs);
        entries.push(yield* describe(shell, assignment, state));
      }
      if (entries.length === 0) continue;
      // Wait only for already-finished siblings in the settle window. Bound the extra
      // delay by one window from the first ready result. Questions and failures go now.
      if (
        entries.length < MAX_PER_REPORT &&
        entries.every((e) => e.outcome === "done") &&
        settling > nowMs &&
        settling <= firstDue + SETTLE_MS
      )
        continue;
      const stillRunning = inFlight.filter(
        (item) => !reportedThreadIds.has(item.threadId) && (!isLine || item.origin === origin),
      );
      // A server-initiated wake starts a new turn. Keep the receipt pending while
      // the subscription is unavailable or the server owner has not allowed credits.
      const selection = hubShell.modelSelection;
      const providers = yield* registry.getProviders;
      const target = providers.find((row) => row.instanceId === selection.instanceId);
      if (
        !target ||
        (target.driver === "codex" &&
          !(yield* Effect.isSuccess(checkDispatchBudget(providers, selection, registry))))
      ) {
        nextMs = Math.min(nextMs, nowMs + RETRY_MS);
        continue;
      }
      // A quota refresh may have yielded control to a user changing the model or stopping the chat.
      const latest = yield* projections.getThreadShell(hubId);
      if (
        !latest ||
        latest.modelSelection.instanceId !== selection.instanceId ||
        latest.modelSelection.model !== selection.model ||
        !hubCanWake(latest, hub !== undefined) ||
        (yield* projections.hasHeldQueue(hubId))
      ) {
        nextMs = Math.min(nextMs, nowMs + RETRY_MS);
        continue;
      }
      const messageId = reportMessageId(keys);
      const sentIt = yield* orchestrator
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`server:${messageId}`),
          threadId: hubId,
          messageId: MessageId.make(messageId),
          text: reportText(hub, entries, stillRunning),
          notification: {
            ...(isLine && origin !== undefined ? { hubSourceRunId: origin } : {}),
            source: { kind: "system" },
            outcome: entries.every(({ outcome }) => outcome === "done") ? "completed" : "updated",
            summary:
              entries.length === 1
                ? "An executor chat reported"
                : `${entries.length} executor chats reported`,
          },
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "agent",
          creationSource: "server",
        })
        .pipe(
          Effect.as(true),
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.hub-report.dispatch-failed", { hubId, cause }).pipe(
              Effect.as(false),
            ),
          ),
        );
      if (sentIt) acted = true;
      else nextMs = Math.min(nextMs, nowMs + RETRY_MS);
    }
    // A sweep that acted looks again on the next tick, for what did not fit.
    if (!acted) yield* due.record(readVersion, nextMs, nowMs);
  });
});

/** Wakes a hub once with every result its executors have, also after a restart or an archive. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const sweep = yield* makeSweep;
    const scheduler = yield* Scheduler.Scheduler;
    yield* scheduler.register("hub-reports", sweep());
  }),
);
