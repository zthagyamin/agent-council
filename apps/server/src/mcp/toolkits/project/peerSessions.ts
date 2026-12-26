import {
  CommandId,
  deliveryWorkstream,
  peerModelFamily,
  type MessageId,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  OrchestratorMcpFailure,
  type ProjectId,
  type ProviderInteractionMode,
  type RuntimeMode,
  type ThreadId,
} from "@t3tools/contracts";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { continuationPlan } from "../../../orchestration-v2/DelegationSession.ts";
import { DeliveryIntent } from "../../../orchestration-v2/Delivery.ts";
import { DispatchModeLimit } from "../../../orchestration-v2/DispatchModeLimit.ts";
import { peerSeatKey } from "../../../orchestration-v2/PeerSeatIdentity.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import { contextRisk, checkNote } from "../../peerContext.ts";
import { assertSameLink } from "../../linkOrigin.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { threadManagementFailure } from "../../OrchestratorMcpService.ts";
import {
  assertLiveCaller,
  assertTargetWithinLimits,
  type Caller,
  unavailable,
} from "../../threadAccess.ts";
import { type PeerAssignment, type PeerDecision } from "./peerCollaboration.ts";

type Assignment = typeof PeerAssignment.Type;
type LocalCaller = Caller & { readonly caller: OrchestrationV2ThreadShell };

export function localPeer(context: Caller): context is LocalCaller {
  return (
    !!context.caller &&
    !context.caller.linkOrigin &&
    !context.scope.client &&
    !context.scope.thread?.subagent
  );
}

// Serialize only selection and submission, never the actual work. Different controllers are independent.
export const serializePeerLaunch =
  (enabled: boolean) =>
  <A, E, R>(work: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      if (!enabled) return yield* work;
      const scope = yield* McpInvocationContext.McpInvocationContext;
      if (!scope.thread) return yield* work;
      const threads = yield* ThreadManagement.ThreadManagementService;
      return yield* threads.withPeerLaunchLock(scope.thread.threadId, work);
    });

interface Request {
  readonly context: LocalCaller;
  readonly commandId: CommandId;
  readonly messageId: MessageId;
  readonly projectId: ProjectId;
  readonly assignment: Assignment;
  readonly title?: string | undefined;
  readonly text: string;
  readonly attachments?: ThreadManagement.ThreadManagementSendInput["attachments"];
}

function invalid(message: string) {
  return new OrchestratorMcpFailure({ code: "invalid_request", message });
}

export function ownerMatches(
  thread: OrchestrationV2ThreadShell,
  parent: ThreadId,
  project: ProjectId,
) {
  return (
    thread.launchedByThreadId === parent &&
    thread.projectId === project &&
    thread.id !== parent &&
    thread.createdBy === "agent" &&
    thread.creationSource === "mcp" &&
    !thread.linkOrigin &&
    !thread.delegatedFrom &&
    !thread.workflowRun &&
    !thread.lineage.parentThreadId &&
    !thread.lineage.sideChat &&
    !thread.lineage.workflowStep &&
    !thread.forkedFrom &&
    thread.deletedAt === null
  );
}

// A reused peer's id is not the new request id. Resolve its receipt before considering current quota or a different peer.
export const replayPeerSend = Effect.fn("mcp.replayPeerSend")(function* (
  request: Request,
  selection: ModelSelection | undefined,
) {
  const { context, projectId, commandId, messageId, assignment, text } = request;
  const { threads, caller } = context;
  const id = yield* threads.receiptThreadId(commandId).pipe(Effect.mapError(unavailable));
  if (!id) return;
  const thread = yield* threads.getThreadShell(id).pipe(Effect.mapError(unavailable));
  if (!thread || !ownerMatches(thread, caller.id, projectId))
    return yield* invalid("Peer receipt belongs to a different or unavailable thread.");
  yield* assertTargetWithinLimits(context.limits, thread);
  yield* assertSameLink(context, thread);
  const message = (yield* threads
    .getMessagesById(id, [messageId])
    .pipe(Effect.mapError(unavailable))).get(messageId);
  if (
    !message?.runId ||
    message.senderThreadId !== caller.id ||
    (message.text !== text && message.text !== text + checkNote)
  )
    return yield* invalid(
      "Retry a peer assignment with the original request. Use a new id for a new task.",
    );
  const records = yield* threads
    .getThreadRecords(id, ["runs"], { runIds: [message.runId] })
    .pipe(Effect.mapError(unavailable));
  const run = records.runs.find((row) => row.id === message.runId);
  if (!run) return yield* invalid("The accepted peer run is no longer available.");
  // The launch path may still need to finish workspace preparation on a retry.
  if (String(id) === String(commandId) && thread.latestRunId === run.id) return;
  const modelSelection = run.modelSelection;
  if (
    selection &&
    !modelSelectionsEqual(
      selection.options === undefined
        ? { ...selection, ...(modelSelection.options ? { options: modelSelection.options } : {}) }
        : selection,
      modelSelection,
    )
  )
    return yield* invalid("A retry must keep the original peer model.");
  return {
    threadId: id,
    projectId,
    link: McpInvocationContext.threadLinkFor(context.scope, id, thread.title),
    modelSelection,
    runId: run.id,
    status: run.status,
    collaboration: {
      role: assignment.role,
      quota: "replay" as const,
      session: "replay" as const,
      ...(assignment.deliverable
        ? {
            deliverable: assignment.deliverable,
            workstream: deliveryWorkstream(assignment),
            revision: messageId,
          }
        : {}),
    },
  };
});

export type PeerSeat = {
  readonly thread: OrchestrationV2ThreadShell;
  readonly retired: boolean;
  readonly mayBeLive: boolean;
};

// The same ordered snapshot drives continuity and dispatch. The dispatch transaction
// still checks the chosen seat, so a concurrent change cannot silently redirect work.
export const readPeerSeats = Effect.fn("mcp.readPeerSeats")(function* (request: Request) {
  const {
    projectId,
    context: { caller, threads },
  } = request;
  const seats: PeerSeat[] = [];
  if (request.assignment.blind) return seats;
  const entries = yield* threads.listActiveShellIndex({
    projectId,
    owner: caller.id,
    prefix: "Assigned peer: ",
  });
  const candidates = entries
    .filter(
      (row) =>
        row.projectId === projectId &&
        row.launchedByThreadId === caller.id &&
        !row.isDelegatedTask &&
        row.id.startsWith("mcp:launch:"),
    )
    .reverse()
    .sort(
      (a, b) =>
        (b.createdAt ? DateTime.toEpochMillis(b.createdAt) : 0) -
        (a.createdAt ? DateTime.toEpochMillis(a.createdAt) : 0),
    );
  for (const candidate of candidates) {
    const thread = yield* threads.getThreadShell(candidate.id);
    if (
      !thread ||
      !ownerMatches(thread, caller.id, projectId) ||
      (thread.delivery?.isolated && !thread.delivery.parallelSeat) ||
      thread.delivery?.blind ||
      !thread.executionRole
    )
      continue;
    const retired = !!(
      thread.archivedAt ||
      thread.settledOverride === "settled" ||
      thread.snoozedUntil ||
      thread.latestUserAuthoredMessageAt ||
      thread.goal
    );
    seats.push({ thread, retired, mayBeLive: !!candidate.mayBeLive });
  }
  return seats;
}, Effect.mapError(unavailable));

export function priorDeliveryModel(
  seats: readonly PeerSeat[],
  assignment: Assignment,
  worktreePath: string | null,
  chatPerTopic: boolean,
): ModelSelection | undefined {
  if (
    assignment.fresh ||
    assignment.blind ||
    assignment.context === "reset" ||
    !assignment.deliverable
  )
    return;
  const topic = deliveryWorkstream(assignment);
  const current = seats.find(
    ({ thread }) =>
      thread.executionRole === assignment.role &&
      !thread.delivery?.parallelSeat &&
      !thread.delivery?.blind &&
      !thread.delivery?.isolated &&
      thread.worktreePath === worktreePath &&
      thread.delivery?.experimentLane === assignment.experimentLane &&
      (!chatPerTopic || (thread.delivery && deliveryWorkstream(thread.delivery) === topic)) &&
      (assignment.role !== "reviewer" ||
        (thread.delivery?.reviewOf === assignment.reviewOf &&
          thread.delivery?.reviewKind === assignment.reviewKind)),
  );
  if (!current || current.retired) return;
  const { thread } = current;
  if (
    !thread.delivery ||
    (thread.delivery.deliverable !== assignment.deliverable && assignment.context !== "continue") ||
    deliveryWorkstream(thread.delivery) !== topic ||
    thread.delivery.role !== assignment.role ||
    thread.providerInstanceId !== thread.modelSelection.instanceId
  )
    return;
  return thread.modelSelection;
}

export const continuePeer = Effect.fn("mcp.continuePeer")(function* (
  request: Request,
  input: {
    readonly modelSelection: ModelSelection;
    readonly runtimeMode: RuntimeMode;
    readonly interactionMode: ProviderInteractionMode;
    readonly worktreePath: string | null;
    /** A coordinator keeps a chat per workstream, where others keep one per role. */
    readonly chatPerTopic?: boolean;
    readonly candidates?: readonly PeerSeat[] | undefined;
    readonly basis?: typeof PeerDecision.Type.basis;
    readonly quota: typeof PeerDecision.Type.quota;
    readonly routing?: typeof PeerDecision.Type.routing;
    readonly budgetFallback?: "gemini";
    readonly outputSchema?: ThreadManagement.ThreadManagementSendInput["outputSchema"];
  },
) {
  const { context, assignment, text, projectId, commandId, messageId } = request;
  if (assignment.blind) return { teamSeats: [] };
  const { caller, threads } = context;
  const candidates = input.candidates ?? (yield* readPeerSeats(request));
  const teamSeatMap = new Map<string, NonNullable<typeof PeerDecision.Type.teamSeats>[number]>();
  const targetFamily = peerModelFamily(input.modelSelection.instanceId, input.modelSelection.model);
  type Seat = { readonly thread: OrchestrationV2ThreadShell; readonly busy: boolean };
  let targetSeat: Seat | undefined;
  let spare: Seat | undefined;
  const occupied: ThreadId[] = [];
  const compatible = (thread: OrchestrationV2ThreadShell) =>
    thread.runtimeMode === input.runtimeMode &&
    thread.interactionMode === input.interactionMode &&
    !(
      caller.projectId === projectId &&
      caller.worktreePath === thread.worktreePath &&
      caller.branch !== thread.branch
    );
  const topicOf = (thread: OrchestrationV2ThreadShell) =>
    thread.delivery ? deliveryWorkstream(thread.delivery) : undefined;
  const topic = deliveryWorkstream(assignment);
  const targetKey = peerSeatKey({
    role: assignment.role,
    family: targetFamily,
    worktreePath: input.worktreePath,
    lane: assignment.experimentLane,
    workstream: topic,
    chatPerTopic: !!input.chatPerTopic,
  });
  let targetRetired = false;
  for (const candidate of candidates) {
    const thread = candidate.thread;
    if (!thread.executionRole) continue;
    const family = peerModelFamily(thread.providerInstanceId, thread.modelSelection.model);
    const lane = thread.delivery?.experimentLane;
    const seatKey = peerSeatKey({
      role: thread.executionRole,
      family,
      worktreePath: thread.worktreePath,
      lane,
      workstream: topicOf(thread),
      chatPerTopic: !!input.chatPerTopic,
    });
    const retired = candidate.retired;
    const busy = !!(
      candidate.mayBeLive ||
      thread.activeRunId ||
      thread.pendingRuntimeRequest ||
      thread.pendingBackgroundTasks?.length ||
      thread.pendingGuestMessageCount ||
      thread.activityRunStatus ||
      thread.status === "queued" ||
      thread.latestRunStopRequested
    );
    const sameRole =
      thread.executionRole === assignment.role &&
      (assignment.role !== "reviewer" || family === targetFamily) &&
      thread.worktreePath === input.worktreePath;
    if (sameRole && busy) occupied.push(thread.id);
    const matches = seatKey === targetKey && (!input.chatPerTopic || topic !== undefined);
    if (thread.delivery?.parallelSeat) {
      // The chat container may be reused, but never the isolated provider session.
      if (
        !spare &&
        matches &&
        assignment.fresh &&
        assignment.deliverable &&
        !retired &&
        !busy &&
        compatible(thread) &&
        thread.providerInstanceId === input.modelSelection.instanceId &&
        thread.delivery.isolated &&
        thread.status === "completed" &&
        thread.latestRunId &&
        thread.activeProviderThreadId
      ) {
        spare = { thread, busy };
      }
      continue;
    }
    if (!teamSeatMap.has(seatKey) && !retired && teamSeatMap.size < 24) {
      teamSeatMap.set(seatKey, {
        role: thread.executionRole,
        ...(lane ? { experimentLane: lane } : {}),
        state: busy ? "busy" : "idle",
        threadId: thread.id,
        workstream: topicOf(thread) ?? null,
        family,
      });
    }
    if (targetSeat === undefined && !targetRetired && matches) {
      // Do not resurrect an older generation when the latest owner was retired or used by a person.
      if (retired) {
        targetRetired = true;
      } else {
        targetSeat = { thread, busy };
      }
    }
  }
  const teamSeats = [...teamSeatMap.values()];
  if (assignment.role === "experiment" && occupied.length >= 5)
    return yield* invalid(
      "Five experiment seats are active. Use t3_thread_wait for " +
        occupied[0] +
        " and retry when a seat is free. No work was started.",
    );
  if (targetSeat?.busy && spare && compatible(targetSeat.thread)) targetSeat = spare;
  if (targetSeat !== undefined) {
    const { thread, busy } = targetSeat;
    const id = thread.id;
    if (!compatible(thread)) return { teamSeats };
    if (busy) {
      if (assignment.fresh) return { parallel: true, teamSeats };
      return yield* invalid(
        input.chatPerTopic
          ? `The ${topic} chat (${id}) is busy. After its result arrives, retry this assignment on the same workstream. No work was started.`
          : "The " +
              assignment.role +
              " peer is busy. Use t3_thread_wait for " +
              id +
              " or queue with t3_thread_send.",
      );
    }
    const recovering = thread.status === "failed" || thread.status === "interrupted";
    if (
      !recovering &&
      (thread.status !== "completed" || !thread.activeProviderThreadId || !thread.latestRunId)
    )
      return { teamSeats };
    const parallel = thread.delivery?.parallelSeat;
    const claim = yield* DeliveryIntent;
    if (parallel && (!claim || !assignment.fresh || claim.blind))
      return yield* invalid("A parallel seat needs a new, independent assignment.");
    const health = parallel ? undefined : yield* contextRisk(threads, thread);
    const { resetReason, modelSelection } = continuationPlan(
      thread,
      assignment,
      input.modelSelection,
      health?.reason ??
        (assignment.role === "reviewer" &&
        (thread.delivery?.reviewKind !== assignment.reviewKind ||
          thread.delivery?.reviewOf !== assignment.reviewOf)
          ? "review_changed"
          : undefined),
    );
    yield* assertLiveCaller(context);
    yield* assertTargetWithinLimits(context.limits, thread);
    yield* assertSameLink(context, thread);
    const result = yield* threads
      .sendToThread({
        projectId,
        threadId: id,
        commandId,
        messageId,
        senderThreadId: caller.id,
        text: !resetReason && health?.contextCheck ? text + checkNote : text,
        attachments: request.attachments ?? [],
        freshContext: !!parallel || !!resetReason,
        modelSelection,
        mode: "queue",
        createdBy: "agent",
        creationSource: "mcp",
        ...(input.outputSchema ? { outputSchema: input.outputSchema } : {}),
      })
      .pipe(
        Effect.provideService(
          DeliveryIntent,
          parallel && claim ? { ...claim, parallelSeat: true, isolated: true } : claim,
        ),
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: input.runtimeMode,
          interactionMode: input.interactionMode,
          expectedPeer: thread,
        }),
        Effect.mapError(threadManagementFailure),
      );
    const requestedTitle = request.title?.trim();
    const updatedTitle =
      requestedTitle && requestedTitle !== thread.title
        ? yield* Effect.suspend(() =>
            threads.dispatch({
              type: "thread.metadata.update",
              commandId: CommandId.make(`${commandId}:title`),
              threadId: id,
              title: requestedTitle,
            }),
          ).pipe(
            Effect.as(requestedTitle),
            Effect.catchCause(() => Effect.succeed(thread.title)),
          )
        : thread.title;
    const otherSeats = teamSeats.filter((seat) => seat.threadId !== id);
    return {
      result: {
        threadId: id,
        projectId,
        link: McpInvocationContext.threadLinkFor(context.scope, id, updatedTitle),
        modelSelection,
        runId: result.run.id,
        status: result.run.status,
        collaboration: {
          role: assignment.role,
          ...(assignment.deliverable
            ? {
                deliverable: assignment.deliverable,
                workstream: deliveryWorkstream(assignment),
                revision: messageId,
              }
            : {}),
          quota: input.quota,
          ...(input.basis ? { basis: input.basis } : {}),
          ...(input.routing ? { routing: input.routing } : {}),
          ...(input.budgetFallback ? { budgetFallback: input.budgetFallback } : {}),
          ...(otherSeats.length ? { teamSeats: otherSeats } : {}),
          session: resetReason ? ("reset" as const) : ("reused" as const),
          ...(resetReason ? { resetReason } : {}),
          ...(health?.reason ? { reason: health.reason } : {}),
          ...(!resetReason && health?.contextCheck ? { contextCheck: health.contextCheck } : {}),
        },
      },
    };
  }
  return { teamSeats };
});
