import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  MessageId,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../../../config.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { chooseByQuality, type QualityObservation } from "./qualityFeedback.ts";
import {
  recordWorkOutcome,
  qualityHistory,
  recordReview,
  reviewHistory,
} from "./reviewOutcomes.ts";

const now = Date.parse("2026-12-26T00:00:00Z");
const project = ProjectId.make("project");
const owner = ThreadId.make("control");
const seatId = ThreadId.make("mcp:launch:work");
const instanceId = ProviderInstanceId.make("codex");
const model = "gpt-6.3-astra";
const revision = MessageId.make("mcp:launch:work");
const runId = RunId.make("run:1");

/** A coordinator with one finished implementation seat, on real files. */
const setup = () => {
  const delivery = {
    revision,
    role: "backend",
    workstream: "api",
    deliverable: "endpoint",
    label: "Endpoint",
  };
  const shell = {
    projectId: project,
    providerInstanceId: instanceId,
    runtimeMode: "full-access",
    interactionMode: "default",
    archivedAt: null,
    deletedAt: null,
    branch: null,
    worktreePath: null,
  };
  const state = {
    caller: { ...shell, id: owner, activeRunId: RunId.make("active") } as Record<string, unknown>,
    seat: {
      ...shell,
      id: seatId,
      executionRole: "backend",
      delivery,
      launchedByThreadId: owner,
      activeRunId: null,
      latestRunId: runId,
      createdBy: "agent",
      creationSource: "mcp",
      lineage: { parentThreadId: null, rootThreadId: seatId, relationshipToParent: null },
      status: "completed",
    } as Record<string, unknown>,
    runs: [
      {
        id: runId,
        ordinal: 1,
        status: "completed",
        activeAttemptId: "attempt" as string | null,
        modelSelection: { instanceId, model } as ModelSelection,
        deliverySnapshot: delivery as Record<string, unknown>,
      },
    ],
    turns: [
      {
        runAttemptId: "attempt",
        ordinal: 1,
        status: "completed",
        model: model as string | undefined,
      },
    ],
    assignedPeer: false,
  };
  const layer = Layer.mergeAll(
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (id) =>
        Effect.sync(
          () =>
            (id === owner
              ? state.caller
              : id === seatId
                ? state.seat
                : null) as unknown as OrchestrationV2ThreadShell | null,
        ),
      getThreadRecords: ((_id: ThreadId, _fields: unknown, filter?: { runIds?: RunId[] }) =>
        Effect.sync(() => ({
          thread: { deliveryClaim: { ...delivery, writePaths: ["db/migrations/019.sql"] } },
          runs: state.runs.filter((run) => !filter?.runIds || filter.runIds.includes(run.id)),
          providerTurns: state.turns,
        }))) as unknown as ThreadManagement.ThreadManagementService["Service"]["getThreadRecords"],
    }),
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-quality-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
    NodeServices.layer,
    NodeCrypto.layer,
  );
  const asCaller = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.suspend(() =>
      effect.pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          capabilities: new Set(["orchestration"]),
          thread: {
            threadId: state.caller.id,
            providerInstanceId: instanceId,
            ...(state.assignedPeer ? { assignedPeer: true } : {}),
          },
        } as never),
      ),
    );
  const assess = (
    outcome: "accepted" | "rework" | "defect",
    extra: Partial<Parameters<typeof recordWorkOutcome>[0]> = {},
  ) => asCaller(recordWorkOutcome({ threadId: seatId, runId, revision, outcome, ...extra }));
  /** The coordinator sends the same seat on, and it finishes again. */
  const nextRound = (deliverable = "endpoint") => {
    const next = {
      ...state.runs[0]!,
      id: RunId.make("run:2"),
      ordinal: 2,
      deliverySnapshot: { ...delivery, deliverable, revision: MessageId.make("order:2") },
    };
    state.runs.push(next);
    state.seat = { ...state.seat, latestRunId: next.id, delivery: next.deliverySnapshot };
    return { runId: next.id, revision: MessageId.make("order:2") };
  };
  return { state, delivery, layer, asCaller, assess, nextRound };
};
type Setup = ReturnType<typeof setup>;

describe("work outcomes", () => {
  it.effect("records an accepted delivery once and corrects it only by name", () => {
    const { assess, layer } = setup();
    return Effect.gen(function* () {
      yield* TestClock.setTime(now);
      expect(yield* qualityHistory(project, owner)).toEqual([]);
      expect(yield* assess("accepted")).toEqual({ status: "recorded", attribution: "reported" });
      expect(yield* assess("accepted")).toEqual({ status: "duplicate" });
      expect(yield* Effect.flip(assess("defect"))).toMatchObject({ code: "invalid_request" });
      expect(yield* assess("defect", { replaces: "accepted" })).toMatchObject({
        status: "corrected",
      });
      expect(yield* qualityHistory(project, owner)).toEqual([
        {
          instanceId,
          model,
          effort: "default",
          workload: "migration",
          role: "backend",
          workstream: "api",
          deliverable: "endpoint",
          revision,
          runId,
          outcome: "defect",
          at: now,
        },
      ]);
      // Another coordinator and another project see nothing of it, nor do reviews.
      expect(yield* qualityHistory(project, ThreadId.make("other"))).toEqual([]);
      expect(yield* qualityHistory(ProjectId.make("other"), owner)).toEqual([]);
      expect(yield* reviewHistory(project, owner)).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  const refused: ReadonlyArray<readonly [string, (setup: Setup) => void]> = [
    ["another coordinator's seat", ({ state }) => (state.seat.launchedByThreadId = "foreign")],
    ["a seat of another project", ({ state }) => (state.seat.projectId = "foreign")],
    ["a call from an assigned peer", ({ state }) => (state.assignedPeer = true)],
    ["a call from a seat with a role", ({ state }) => (state.caller.executionRole = "backend")],
    ["a verdict after newer work began", ({ state }) => (state.seat.latestRunId = "run:9")],
    [
      "an older version of the delivery",
      ({ state, delivery }) => (state.seat.delivery = { ...delivery, revision: "order:9" }),
    ],
    [
      "a run that was given another order",
      ({ state, delivery }) =>
        (state.runs[0]!.deliverySnapshot = { ...delivery, revision: "order:9" }),
    ],
    [
      "a run under another role",
      ({ state, delivery }) => (state.runs[0]!.deliverySnapshot = { ...delivery, role: "product" }),
    ],
    [
      "a blind delivery",
      ({ state, delivery }) => (state.seat.delivery = { ...delivery, blind: true }),
    ],
    ["a review", ({ state }) => (state.seat.executionRole = "reviewer")],
    ["a run still going", ({ state }) => (state.runs[0]!.status = "running")],
    ["a failed run", ({ state }) => (state.runs[0]!.status = "failed")],
    ["a run that never executed", ({ state }) => (state.runs[0]!.activeAttemptId = null)],
    ["a run without a provider turn", ({ state }) => (state.turns = [])],
    ["an interrupted turn", ({ state }) => (state.turns[0]!.status = "interrupted")],
    ["another model than assigned", ({ state }) => (state.turns[0]!.model = "gpt-6.2-sol")],
  ];
  it.effect.each(refused)("refuses %s", ([, change]) => {
    const harness = setup();
    change(harness);
    return Effect.gen(function* () {
      yield* TestClock.setTime(now);
      expect(yield* Effect.flip(harness.assess("accepted"))).toMatchObject({
        code: "invalid_request",
      });
      expect(yield* qualityHistory(project, owner)).toEqual([]);
    }).pipe(Effect.provide(harness.layer));
  });

  it.effect("refuses a coordinator whose own run is over", () => {
    const { state, assess, layer } = setup();
    state.caller.activeRunId = null;
    return Effect.gen(function* () {
      expect(yield* Effect.flip(assess("accepted"))).toMatchObject({ code: "parent_not_active" });
      expect(yield* qualityHistory(project, owner)).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("never lets a later round of the same delivery improve the score", () => {
    const { assess, nextRound, layer } = setup();
    return Effect.gen(function* () {
      yield* TestClock.setTime(now);
      yield* assess("rework");
      const second = nextRound();
      expect(yield* assess("accepted", second)).toEqual({ status: "already_scored" });
      expect(yield* assess("accepted", { ...second, replaces: "rework" })).toEqual({
        status: "already_scored",
      });
      expect((yield* qualityHistory(project, owner))?.map((row) => row.outcome)).toEqual([
        "rework",
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("marks a delivery first scored on a later round, but not a new delivery", () => {
    const again = setup();
    const fresh = setup();
    return Effect.gen(function* () {
      yield* TestClock.setTime(now);
      yield* again.assess("accepted", again.nextRound()).pipe(
        Effect.andThen(qualityHistory(project, owner)),
        Effect.provide(again.layer),
        Effect.map((rows) => expect(rows).toMatchObject([{ laterRound: true }])),
      );
      yield* fresh.assess("accepted", fresh.nextRound("other")).pipe(
        Effect.andThen(qualityHistory(project, owner)),
        Effect.provide(fresh.layer),
        Effect.map((rows) => expect(rows?.[0]).not.toHaveProperty("laterRound")),
      );
    });
  });

  it.effect("notes when only the assignment names the model", () => {
    const { state, assess, layer } = setup();
    state.turns[0]!.model = undefined;
    state.runs[0]!.modelSelection = {
      instanceId,
      model,
      options: [{ id: "reasoningEffort", value: "high" }],
    };
    return Effect.gen(function* () {
      expect(yield* assess("accepted")).toEqual({ status: "recorded", attribution: "assigned" });
      expect(yield* qualityHistory(project, owner)).toMatchObject([
        { assignedOnly: true, effort: "reasoningEffort=high" },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps a bounded file, and neither reads nor replaces a damaged one", () => {
    const { assess, layer } = setup();
    return Effect.gen(function* () {
      yield* TestClock.setTime(now);
      yield* assess("accepted");
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const folder = path.join((yield* ServerConfig.ServerConfig).stateDir, "peer-quality");
      const [name] = yield* fs.readDirectory(folder);
      const file = path.join(folder, name!);
      const [first] = (yield* qualityHistory(project, owner))!;
      const full = Array.from({ length: 192 }, (_, index) => ({
        ...first!,
        deliverable: `d-${index}`,
        at: now - 1000 + index,
      }));
      yield* fs.writeFileString(file, JSON.stringify(full));
      expect(yield* assess("accepted")).toMatchObject({ status: "recorded" });
      const rows = (yield* qualityHistory(project, owner))!;
      expect(rows).toHaveLength(192);
      expect([rows[0]!.deliverable, rows.at(-1)!.deliverable]).toEqual(["d-1", "endpoint"]);

      yield* fs.writeFileString(file, "[{");
      expect(yield* qualityHistory(project, owner)).toBeNull();
      expect(yield* Effect.isFailure(assess("accepted"))).toBe(true);
      expect(yield* fs.readFileString(file)).toBe("[{");
    }).pipe(Effect.provide(layer));
  });
});

const route = (name: string, quota = "available") => ({
  quota,
  selection: { instanceId: ProviderInstanceId.make(name), model: name } as ModelSelection,
});
const rows = (
  name: string,
  accepted: number,
  samples: number,
  patch: Partial<QualityObservation> = {},
): QualityObservation[] =>
  Array.from({ length: samples }, (_, index) => ({
    instanceId: ProviderInstanceId.make(name),
    model: name,
    effort: "default",
    role: "backend",
    workstream: "api",
    deliverable: `${name}-${index}`,
    revision: MessageId.make(`${name}-${index}`),
    runId: RunId.make(`${name}-${index}`),
    outcome: index < accepted ? "accepted" : index % 2 ? "rework" : "defect",
    at: now - index,
    ...patch,
  }));
const pick = (
  observations: readonly QualityObservation[] | null,
  choices = [route("a"), route("b")],
  topic: Parameters<typeof chooseByQuality>[0]["topic"] = { role: "backend" },
) => chooseByQuality({ topic, choices, primary: choices[0]!, observations, now });

describe("quality comparison", () => {
  it("moves only on clear evidence from the same role", () => {
    const clear = [...rows("a", 0, 4), ...rows("b", 4, 4)];
    expect(pick(clear)).toMatchObject({
      selection: { model: "b" },
      routing: { reason: "verified", samples: 4, confirmed: 4 },
    });
    for (const weak of [
      null,
      [],
      rows("b", 12, 12),
      [...rows("a", 2, 4), ...rows("b", 3, 4)],
      [...rows("a", 9, 12), ...rows("b", 4, 4)],
      ...[
        { role: "product" },
        { workload: "migration" as const },
        { effort: "effort=high" },
        { assignedOnly: true as const },
        { laterRound: true as const },
        { experimentLane: "scoring" as const },
        { at: now - 31 * 86_400_000 },
        { at: now + 1 },
        // One delivery scored many times is one sample.
        { deliverable: "same" },
      ].map((patch) => [...rows("a", 0, 4), ...rows("b", 4, 4, patch)]),
    ])
      expect(pick(weak)).toMatchObject({
        selection: { model: "a" },
        routing: { reason: "default" },
      });
  });

  it("never promotes an alternative with a confirmed serious defect", () => {
    const performance = [...rows("a", 0, 12), ...rows("b", 11, 12)];
    expect(pick(performance).selection.model).toBe("b");
    expect(
      pick([
        ...rows("a", 0, 12),
        ...rows("b", 11, 12).map((x) =>
          x.outcome === "accepted" ? x : { ...x, outcome: "defect" as const },
        ),
      ]).selection.model,
    ).toBe("a");
  });

  it("counts a later round against a route, never for it", () => {
    const later = { laterRound: true as const };
    expect(pick([...rows("a", 0, 4, later), ...rows("b", 4, 4)])?.selection.model).toBe("b");
  });

  it("stays with the primary when a quota or a delivery already decides", () => {
    const clear = [...rows("a", 0, 4), ...rows("b", 4, 4)];
    for (const quota of ["low", "unknown", "credits"])
      expect(pick(clear, [route("a"), route("b", quota)])?.selection.model).toBe("a");
    expect(pick(clear, [route("a", "low"), route("b")])).toMatchObject({
      selection: { model: "a" },
      routing: { reason: "quota" },
    });
    expect(
      pick(clear, undefined, { role: "backend", workstream: "api", deliverable: "a-0" }),
    ).toMatchObject({ selection: { model: "a" }, routing: { reason: "same_delivery" } });
  });
});

describe("review outcomes", () => {
  it.effect("records the effort and still reads rows from before it", () => {
    const { state, delivery, asCaller, layer } = setup();
    const review = { ...delivery, role: "reviewer", reviewOf: "claude" };
    state.seat = { ...state.seat, executionRole: "reviewer", advisory: true, delivery: review };
    state.runs[0]!.deliverySnapshot = review;
    const input = { threadId: seatId, runId, revision, outcome: "confirmed" as const };
    return Effect.gen(function* () {
      yield* TestClock.setTime(now);
      expect(yield* asCaller(recordReview(input))).toMatchObject({ status: "recorded" });
      expect(yield* reviewHistory(project, owner)).toMatchObject([{ effort: "default" }]);
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const folder = path.join((yield* ServerConfig.ServerConfig).stateDir, "peer-reviews");
      const file = path.join(folder, (yield* fs.readDirectory(folder))[0]!);
      yield* fs.writeFileString(
        file,
        (yield* fs.readFileString(file)).replace('"effort":"default",', ""),
      );
      expect((yield* reviewHistory(project, owner))?.[0]).not.toHaveProperty("effort");
      expect(yield* asCaller(recordReview(input))).toEqual({ status: "duplicate" });
      // A review seat takes no work verdict.
      expect(
        yield* Effect.flip(asCaller(recordWorkOutcome({ ...input, outcome: "accepted" }))),
      ).toMatchObject({ code: "invalid_request" });
    }).pipe(Effect.provide(layer));
  });
});
