import {
  deliveryWorkstream,
  latestProviderTurnForAttempt,
  OrchestratorMcpFailure,
  type ProjectId,
  type MessageId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../../../config.ts";
import {
  assertLiveCaller,
  assertTargetWithinLimits,
  readCaller,
  unavailable,
} from "../../threadAccess.ts";
import { localPeer, ownerMatches } from "./peerSessions.ts";
import {
  effortOf,
  ReviewObservation,
  type Observation,
  recentObservation,
  sameReview,
} from "./reviewRouting.ts";

import { executionWorkload } from "./modelPolicy.ts";
import { QualityObservation, sameWork, type WorkVerdict } from "./qualityFeedback.ts";
const MAX_OBSERVATIONS = 192;
const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

type LocalCaller = Effect.Success<ReturnType<typeof readFinishedDelivery>>["context"];

interface Scored {
  readonly runId: RunId;
  readonly revision: MessageId;
  readonly outcome: string;
  readonly at: number;
}

/**
 * One small file per project and controller, holding one verdict per delivery. Writers must run
 * under the controller's `serializePeerLaunch` lock.
 */
function outcomeLedger<Row extends Scored, Encoded>(
  folder: string,
  row: Schema.Codec<Row, Encoded>,
  sameDelivery: (a: Row, b: Row) => boolean,
) {
  const history = Schema.fromJsonString(
    Schema.Array(row).check(Schema.isMaxLength(MAX_OBSERVATIONS)),
  );
  const decode = Schema.decodeUnknownEffect(history);
  const encode = Schema.encodeEffect(history);
  const open = Effect.fn("mcp.outcomeLedger")(function* (project: ProjectId, owner: ThreadId) {
    const config = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const fs = yield* FileSystem.FileSystem;
    const crypto = yield* Digest.Digest;
    const bytes = new TextEncoder().encode(project.length + "-" + project + owner);
    const digest = yield* crypto.digest(Digest.sha256, bytes);
    const filePath = path.join(config.stateDir, folder, Hex.encode(digest) + ".json");
    const raw = yield* fs.readFileString(filePath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed("[]"),
      ),
    );
    const rows = yield* decode(raw);
    return { filePath, rows };
  });
  /** `null` when the file cannot be read. */
  const read = (project: ProjectId, owner: ThreadId) =>
    open(project, owner).pipe(
      Effect.map((x) => x.rows),
      Effect.orElseSucceed(() => null),
    );
  const record = Effect.fn("mcp.recordOutcome")(function* (
    context: LocalCaller,
    observation: Row,
    replaces: Row["outcome"] | undefined,
  ) {
    const { caller } = context;
    const { filePath, rows } = yield* open(caller.projectId, caller.id).pipe(
      Effect.mapError(unavailable),
    );
    const retained = rows.filter((entry) => recentObservation(entry, observation.at));
    const index = retained.findIndex((entry) => sameDelivery(entry, observation));
    const prior = retained[index];
    if (prior) {
      if (prior.runId !== observation.runId || prior.revision !== observation.revision)
        return { status: "already_scored" as const };
      if (prior.outcome === observation.outcome) return { status: "duplicate" as const };
      if (replaces !== prior.outcome)
        return yield* invalid("A correction must identify the previous verdict.");
      retained[index] = { ...prior, outcome: observation.outcome };
    } else {
      if (replaces) return yield* invalid("No matching verdict to correct.");
      retained.push(observation);
    }
    const contents = yield* encode(retained.slice(-MAX_OBSERVATIONS)).pipe(
      Effect.mapError(unavailable),
    );
    yield* assertLiveCaller(context);
    yield* writeFileStringAtomically({ filePath, contents }).pipe(Effect.mapError(unavailable));
    return { status: prior ? ("corrected" as const) : ("recorded" as const) };
  });
  return { read, record };
}

interface OutcomeTarget {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly revision: MessageId;
}

/** The caller's own seat with the finished run of its current, non-blind delivery. */
const readFinishedDelivery = Effect.fn("mcp.readFinishedDelivery")(function* (
  input: OutcomeTarget,
  kind: "review" | "work",
) {
  const context = yield* readCaller();
  if (
    !localPeer(context) ||
    context.scope.thread?.assignedPeer ||
    context.caller.executionRole ||
    context.caller.delegatedFrom ||
    context.caller.delivery?.blind
  )
    return yield* invalid(`Only the original local controller can verify this ${kind}.`);
  const { caller, threads } = context;
  const thread = yield* threads.getThreadShell(input.threadId).pipe(Effect.mapError(unavailable));
  if (
    !thread ||
    !input.threadId.startsWith("mcp:launch:") ||
    !ownerMatches(thread, caller.id, caller.projectId) ||
    !thread.executionRole ||
    (thread.executionRole === "reviewer") !== (kind === "review") ||
    (kind === "review" && !thread.advisory) ||
    thread.delivery?.blind ||
    thread.delivery?.revision !== input.revision ||
    thread.latestRunId !== input.runId
  )
    return yield* invalid(
      `Expected the current revision of your own non-blind ${kind} in this project.`,
    );
  yield* assertTargetWithinLimits(context.limits, thread);
  const { runs } = yield* threads
    .getThreadRecords(thread.id, ["runs"], { runIds: [input.runId] })
    .pipe(Effect.mapError(unavailable));
  const run = runs.find((r) => r.id === input.runId);
  const delivery = run?.deliverySnapshot;
  if (
    !run ||
    !run.activeAttemptId ||
    run.status !== "completed" ||
    !delivery ||
    delivery.role !== thread.executionRole ||
    delivery.blind ||
    delivery.revision !== input.revision
  )
    return yield* invalid(
      `Only completed ${kind === "review" ? "reviews" : "work"} matching the exact assignment can be assessed.`,
    );
  const { providerTurns } = yield* threads
    .getThreadRecords(thread.id, ["providerTurns"], {
      providerTurnAttemptIds: [run.activeAttemptId],
    })
    .pipe(Effect.mapError(unavailable));
  const turn = latestProviderTurnForAttempt(providerTurns, run.activeAttemptId);
  if (
    !turn ||
    turn.status !== "completed" ||
    (turn.model && turn.model !== run.modelSelection.model)
  )
    return yield* invalid(
      `${kind === "review" ? "Review" : "Work"} execution is missing or used a different model.`,
    );
  return {
    context,
    run,
    delivery,
    attribution: turn.model ? ("reported" as const) : ("assigned" as const),
    /** What every verdict keeps about the run. */
    evidence: {
      instanceId: run.modelSelection.instanceId,
      model: run.modelSelection.model,
      effort: effortOf(run.modelSelection),
      deliverable: delivery.deliverable,
      revision: delivery.revision,
      runId: run.id,
      at: yield* Clock.currentTimeMillis,
      ...(turn.model ? {} : { assignedOnly: true as const }),
    },
  };
});

const reviews = outcomeLedger("peer-reviews", ReviewObservation, sameReview);
export const reviewHistory = reviews.read;

export const recordReview = Effect.fn("mcp.recordReview")(function* (
  input: OutcomeTarget & {
    readonly outcome: Observation["outcome"];
    readonly replaces?: Observation["outcome"] | undefined;
  },
) {
  const { context, delivery, evidence, attribution } = yield* readFinishedDelivery(input, "review");
  if (!delivery.reviewOf || !delivery.workstream)
    return yield* invalid("Only completed reviews matching the exact assignment can be assessed.");
  const result = yield* reviews.record(
    context,
    {
      ...evidence,
      workstream: delivery.workstream,
      reviewOf: delivery.reviewOf,
      ...(delivery.reviewKind ? { reviewKind: delivery.reviewKind } : {}),
      outcome: input.outcome,
    },
    input.replaces,
  );
  return result.status === "recorded" || result.status === "corrected"
    ? { ...result, attribution }
    : result;
});

const work = outcomeLedger("peer-quality", QualityObservation, sameWork);

/** This controller's verdicts in this project; `null` when they cannot be read. */
export const qualityHistory = work.read;

/** Run under the controller's `serializePeerLaunch` lock, as `recordReview` is. */
export const recordWorkOutcome = Effect.fn("mcp.recordWorkOutcome")(function* (
  input: OutcomeTarget & {
    readonly outcome: WorkVerdict;
    readonly replaces?: WorkVerdict | undefined;
  },
) {
  const { context, run, delivery, evidence, attribution } = yield* readFinishedDelivery(
    input,
    "work",
  );
  const workstream = deliveryWorkstream(delivery) ?? delivery.deliverable;
  const { runs, thread } = yield* context.threads
    .getThreadRecords(input.threadId, ["runs"])
    .pipe(Effect.mapError(unavailable));
  const claim = thread?.deliveryClaim;
  const workload = claim?.revision === delivery.revision ? executionWorkload(claim) : undefined;
  const laterRound = runs.some(
    ({ ordinal, status, deliverySnapshot: earlier }) =>
      ordinal < run.ordinal &&
      status === "completed" &&
      earlier !== undefined &&
      earlier.revision !== delivery.revision &&
      earlier.role === delivery.role &&
      earlier.deliverable === delivery.deliverable &&
      (deliveryWorkstream(earlier) ?? earlier.deliverable) === workstream,
  );
  const result = yield* work.record(
    context,
    {
      ...evidence,
      role: delivery.role,
      ...(workload ? { workload } : {}),
      ...(delivery.experimentLane ? { experimentLane: delivery.experimentLane } : {}),
      workstream,
      outcome: input.outcome,
      ...(laterRound ? { laterRound: true as const } : {}),
    },
    input.replaces,
  );
  return result.status === "recorded" || result.status === "corrected"
    ? { ...result, attribution }
    : result;
});
