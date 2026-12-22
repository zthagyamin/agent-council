import {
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
  ReviewObservation,
  type Observation,
  recentObservation,
  sameReview,
} from "./reviewRouting.ts";

const MAX_OBSERVATIONS = 192;
const history = Schema.fromJsonString(
  Schema.Array(ReviewObservation).check(Schema.isMaxLength(MAX_OBSERVATIONS)),
);
const decode = Schema.decodeUnknownEffect(history);
const encode = Schema.encodeEffect(history);
const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const ledger = Effect.fn("mcp.reviewLedger")(function* (project: ProjectId, owner: ThreadId) {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const crypto = yield* Digest.Digest;
  const bytes = new TextEncoder().encode(project.length + "-" + project + owner);
  const digest = yield* crypto.digest(Digest.sha256, bytes);
  const filePath = path.join(config.stateDir, "peer-reviews", Hex.encode(digest) + ".json");
  const raw = yield* fs.readFileString(filePath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed("[]"),
    ),
  );
  const rows = yield* decode(raw);
  return { filePath, rows };
});

export const reviewHistory = Effect.fn("mcp.reviewHistory")(function* (
  project: ProjectId,
  owner: ThreadId,
) {
  return yield* ledger(project, owner).pipe(
    Effect.map((x) => x.rows),
    Effect.orElseSucceed(() => null),
  );
});

export const recordReview = Effect.fn("mcp.recordReview")(function* (input: {
  readonly threadId: ThreadId;
  readonly runId: RunId;
  readonly revision: MessageId;
  readonly outcome: Observation["outcome"];
  readonly replaces?: Observation["outcome"] | undefined;
}) {
  const context = yield* readCaller();
  if (
    !localPeer(context) ||
    context.scope.thread?.assignedPeer ||
    context.caller.executionRole ||
    context.caller.delegatedFrom ||
    context.caller.delivery?.blind
  )
    return yield* invalid("Only the original local controller can verify this review.");
  const { caller, threads } = context;
  const thread = yield* threads.getThreadShell(input.threadId).pipe(Effect.mapError(unavailable));
  if (
    !thread ||
    !input.threadId.startsWith("mcp:launch:") ||
    !ownerMatches(thread, caller.id, caller.projectId) ||
    thread.executionRole !== "reviewer" ||
    !thread.advisory ||
    thread.delivery?.blind ||
    thread.delivery?.revision !== input.revision ||
    thread.latestRunId !== input.runId
  )
    return yield* invalid(
      "Expected the current revision of your own non-blind review in this project.",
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
    !delivery?.reviewOf ||
    !delivery.workstream ||
    delivery.role !== "reviewer" ||
    delivery.blind ||
    delivery.revision !== input.revision
  )
    return yield* invalid("Only completed reviews matching the exact assignment can be assessed.");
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
    return yield* invalid("Review execution is missing or used a different model.");
  const now = yield* Clock.currentTimeMillis;
  const observation: Observation = {
    instanceId: run.modelSelection.instanceId,
    model: run.modelSelection.model,
    revision: delivery.revision,
    runId: run.id,
    workstream: delivery.workstream,
    deliverable: delivery.deliverable,
    reviewOf: delivery.reviewOf,
    ...(delivery.reviewKind ? { reviewKind: delivery.reviewKind } : {}),
    outcome: input.outcome,
    at: now,
    ...(!turn.model ? { assignedOnly: true as const } : {}),
  };
  const { filePath, rows } = yield* ledger(caller.projectId, caller.id).pipe(
    Effect.mapError(unavailable),
  );
  const retained = rows.filter((row) => recentObservation(row, now));
  const index = retained.findIndex((row) => sameReview(row, observation));
  const prior = retained[index];
  if (prior) {
    if (prior.runId !== run.id || prior.revision !== input.revision)
      return { status: "already_scored" as const };
    if (prior.outcome === input.outcome) return { status: "duplicate" as const };
    if (input.replaces !== prior.outcome)
      return yield* invalid("A correction must identify the previous verdict.");
    retained[index] = { ...prior, outcome: input.outcome };
  } else {
    if (input.replaces) return yield* invalid("No matching verdict to correct.");
    retained.push(observation);
  }
  const contents = yield* encode(retained.slice(-MAX_OBSERVATIONS)).pipe(
    Effect.mapError(unavailable),
  );
  yield* assertLiveCaller(context);
  yield* writeFileStringAtomically({ filePath, contents }).pipe(Effect.mapError(unavailable));
  return {
    status: prior ? ("corrected" as const) : ("recorded" as const),
    attribution: turn.model ? ("reported" as const) : ("assigned" as const),
  };
});
