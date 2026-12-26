import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import { CodexProviderCapabilitiesV2 } from "../../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import {
  DeliveryIntent,
  PeerExecutionIntent,
  DELIVERY_CONFLICT,
} from "../../../orchestration-v2/Delivery.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as CommandReceiptStore from "../../../orchestration-v2/CommandReceiptStore.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { DelegationSession } from "../../../orchestration-v2/DelegationSession.ts";
import { turnItemsSinceContextBoundary } from "../../../orchestration-v2/contextBoundary.ts";
import { peerBrief } from "./peerCollaboration.ts";
import { deliveryRequest } from "../../deliveryRequest.ts";
import { continuePeer, replayPeerSend } from "./peerSessions.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-6.3-astra" };
const modes = { runtimeMode: "approval-required", interactionMode: "default" } as const;
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No live provider in this test"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const db = SqlitePersistence.layerMemory;
const runtime = ProviderReplayHarness.layerWithRegistry(
  { name: "peer-reuse" },
  ProviderAdapterRegistry.layerFromAdapters([adapter]),
  { databaseLayer: db, runEffectWorker: false },
);
const layer = ThreadManagement.layer.pipe(
  Layer.provideMerge(runtime),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(db))),
);

it.effect(
  "keeps review evidence with its run and resets the same seat when the focus changes",
  () =>
    Effect.gen(function* () {
      const orch = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const parent = ThreadId.make("controller"),
        id = ThreadId.make("mcp:launch:check");
      const projectId = ProjectId.make("review-test");
      const role = "reviewer" as const;
      const first = {
        workstream: "demo",
        deliverable: "check",
        role,
        reviewOf: "claude" as const,
        reviewKind: "verification" as const,
        scope: "test",
        acceptance: "reproduce",
      };
      for (const threadId of [parent, id]) {
        const actor =
          threadId === parent
            ? { createdBy: "user" as const, creationSource: "web" as const }
            : { createdBy: "agent" as const, creationSource: "mcp" as const };
        const commandId = CommandId.make(threadId);
        const delivery =
          threadId === parent
            ? undefined
            : yield* deliveryRequest(first, parent, commandId, "check", true);
        yield* orch.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-" + threadId),
          threadId,
          projectId,
          title: "Review",
          modelSelection,
          ...modes,
          branch: null,
          worktreePath: null,
          ...actor,
        });
        yield* orch
          .dispatch({
            type: "message.dispatch",
            commandId,
            threadId,
            messageId: MessageId.make(threadId),
            ...(threadId === id ? { senderThreadId: parent } : {}),
            text: peerBrief(first, "test"),
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            ...actor,
          })
          .pipe(
            Effect.provideService(DeliveryIntent, delivery),
            Effect.provideService(
              PeerExecutionIntent,
              threadId === id ? { role, owner: parent, commandId, advisory: true } : undefined,
            ),
          );
      }
      const run = (yield* orch.getThreadRecords(id, ["runs"])).runs[0]!;
      const at = yield* DateTime.now;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          {
            type: "run.updated",
            threadId: id,
            id: EventId.make("done-review"),
            occurredAt: at,
            payload: { ...run, completedAt: at, status: "completed", activeAttemptId: null },
          },
        ],
      });
      const caller = yield* threads.getThreadShell(parent);
      assert.ok(caller);
      const assignment = { ...first, deliverable: "copy", reviewKind: "editorial" as const };
      const commandId = CommandId.make("mcp:launch:copy");
      const scope = {
        issuedAt: 0,
        requestNamespace: "owner",
        environmentId: EnvironmentId.make("environment"),
        capabilities: new Set(["orchestration" as const]),
        thread: { threadId: parent, providerInstanceId: instanceId, providerSessionId: "s" },
        client: undefined,
      };
      const delivery = yield* deliveryRequest(assignment, parent, commandId, "copy", true);
      const hired = yield* continuePeer(
        {
          context: { caller, threads, limits: modes, scope },
          projectId,
          assignment,
          commandId,
          messageId: MessageId.make(commandId),
          text: peerBrief(assignment, "test"),
        },
        {
          modelSelection,
          ...modes,
          worktreePath: null,
          quota: "available",
          routing: { reason: "verified", samples: 5, confirmed: 5 },
        },
      ).pipe(
        Effect.provideService(DeliveryIntent, delivery),
        Effect.provideService(PeerExecutionIntent, {
          role,
          owner: parent,
          commandId,
          advisory: true,
        }),
      );
      assert.equal(hired.result?.threadId, id);
      assert.equal(hired.result?.collaboration.resetReason, "review_changed");
      assert.equal(hired.result?.collaboration.routing?.samples, 5);
      const after = yield* orch.getThreadRecords(id, ["runs"]);
      assert.equal(after.runs[0]?.deliverySnapshot?.reviewKind, "verification");
      assert.equal(after.runs[1]?.deliverySnapshot?.reviewKind, "editorial");
      assert.equal(after.runs[1]?.deliverySnapshot?.reviewOf, "claude");
      assert.equal(after.runs[1]?.freshContext, true);
      assert.equal(after.thread.deliveryClaim?.revision, MessageId.make(commandId));
    }).pipe(Effect.provide(layer)),
);

it.effect("reuses only resettable overflow in the same experiment lane and caps live work", () =>
  Effect.gen(function* () {
    const orch = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const sink = yield* EventSink.EventSinkV2;
    const parent = ThreadId.make("pool-parent");
    const projectId = ProjectId.make("pool-project");
    const makeSeat = Effect.fn(function* (
      name: string,
      lane: "prediction" | "scoring",
      parallel: boolean,
      idle: boolean,
      legacy = false,
    ) {
      const id = name === "parent" ? parent : ThreadId.make("mcp:launch:" + name);
      const actor =
        id === parent
          ? { createdBy: "user" as const, creationSource: "web" as const }
          : { createdBy: "agent" as const, creationSource: "mcp" as const };
      yield* orch.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-" + name),
        threadId: id,
        projectId,
        title: name,
        modelSelection,
        ...modes,
        branch: null,
        worktreePath: null,
        ...actor,
      });
      yield* orch
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(id),
          threadId: id,
          messageId: MessageId.make(id),
          ...(id === parent ? {} : { senderThreadId: parent }),
          text: "Assigned peer: experiment\n" + name,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          ...actor,
        })
        .pipe(
          Effect.provideService(
            DeliveryIntent,
            id === parent
              ? undefined
              : {
                  commandId: CommandId.make(id),
                  owner: parent,
                  role: "experiment",
                  experimentLane: lane,
                  label: name,
                  workstream: "study",
                  deliverable: name,
                  resources: [],
                  writePaths: [name],
                  advisory: false,
                  ...(parallel
                    ? {
                        isolated: true as const,
                        ...(legacy ? {} : { parallelSeat: true as const }),
                      }
                    : {}),
                },
          ),
        );
      if (idle) {
        const run = (yield* orch.getThreadRecords(id, ["runs"])).runs[0]!;
        const at = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              type: "run.updated",
              id: EventId.make("done-" + name),
              threadId: id,
              occurredAt: at,
              payload: { ...run, completedAt: at, status: "completed", activeAttemptId: null },
            },
          ],
        });
      }
      return id;
    });
    yield* makeSeat("parent", "scoring", false, false);
    const main = yield* makeSeat("main", "scoring", false, false);
    const standby = yield* makeSeat("spare", "scoring", true, true);
    yield* makeSeat("prediction", "prediction", false, true);
    yield* makeSeat("legacy", "scoring", true, true, true);
    const caller = yield* threads.getThreadShell(parent);
    assert.ok(caller);
    const launch = (key: string, fresh = true) => {
      const assignment = {
        role: "experiment" as const,
        workstream: "study",
        deliverable: key,
        experimentLane: "scoring" as const,
        writePaths: [key],
        scope: "score",
        acceptance: "verify",
        fresh,
      };
      const commandId = CommandId.make("mcp:launch:" + key);
      const request = {
        context: {
          caller,
          threads,
          limits: modes,
          scope: {
            issuedAt: 0,
            requestNamespace: "owner",
            environmentId: EnvironmentId.make("environment"),
            capabilities: new Set(["orchestration" as const]),
            thread: { threadId: parent, providerInstanceId: instanceId, providerSessionId: "s" },
            client: undefined,
          },
        },
        projectId,
        assignment,
        commandId,
        messageId: MessageId.make(commandId),
        text: peerBrief(assignment, "check"),
      };
      return continuePeer(request, {
        modelSelection,
        ...modes,
        worktreePath: null,
        quota: "available",
      }).pipe(
        Effect.provideService(DeliveryIntent, {
          commandId,
          owner: parent,
          ...assignment,
          label: key,
          resources: [],
          advisory: false,
        }),
      );
    };
    assert.include(String(yield* Effect.flip(launch("continue", false))), String(main));
    const hired = yield* launch("new-score");
    assert.equal(hired.result?.threadId, standby);
    assert.equal(hired.result?.collaboration.session, "reset");
    const after = yield* orch.getThreadRecords(standby, ["runs"]);
    assert.equal(after.runs.length, 2);
    assert.equal(after.runs[1]?.freshContext, true);
    assert.equal(after.runs[1]?.deliverySnapshot?.experimentLane, "scoring");
    assert.equal(after.thread.deliveryClaim?.parallelSeat, true);
    assert.equal(after.thread.deliveryClaim?.isolated, true);
    assert.deepEqual(after.thread.deliveryClaim?.writePaths, ["new-score"]);
    assert.isTrue((yield* launch("another")).parallel);
    for (const k of ["extra1", "extra2", "extra3"]) yield* makeSeat(k, "scoring", true, false);
    assert.include(String(yield* Effect.flip(launch("too-many"))), "t3_thread_wait");
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "handles 71 execution sessions and a nested worker without reviving independently archived work",
  () =>
    Effect.gen(function* () {
      const orch = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const root = ThreadId.make("bulk-parent");
      const projectId = ProjectId.make("project:large");
      const members = Array.from({ length: 72 }, (_, i) => ThreadId.make("mcp:launch:large-" + i));
      yield* orch.dispatch({
        type: "thread.create",
        createdBy: "user",
        creationSource: "web",
        threadId: root,
        commandId: CommandId.make("root"),
        title: "Owner",
        projectId,
        modelSelection,
        ...modes,
        branch: null,
        worktreePath: null,
      });
      for (const [i, id] of members.entries()) {
        yield* orch.dispatch({
          type: "thread.create",
          createdBy: "agent",
          creationSource: "mcp",
          threadId: id,
          commandId: CommandId.make(id),
          title: "Worker",
          projectId,
          modelSelection,
          ...modes,
          branch: null,
          worktreePath: null,
          initialMessage: {
            messageId: MessageId.make(id),
            senderThreadId: i === 71 ? members[1]! : root,
            text: "check",
            attachments: [],
          },
        });
        const run = (yield* orch.getThreadRecords(id, ["runs"])).runs[0]!;
        const now = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              type: "run.updated",
              id: EventId.make("end:" + id),
              threadId: id,
              occurredAt: now,
              payload: { ...run, status: "completed", completedAt: now, activeAttemptId: null },
            },
          ],
        });
      }
      const executionScope = { members, excluded: [], manual: [] };
      const archive = yield* orch.dispatch({
        type: "thread.archive",
        threadId: root,
        commandId: CommandId.make("group-a"),
        executionScope,
      });
      assert.equal(
        archive.storedEvents.filter((row) => row.event.type === "thread.archived").length,
        73,
      );
      const independent = members[0]!;
      yield* orch.dispatch({
        type: "thread.unarchive",
        threadId: independent,
        commandId: CommandId.make("manual-restore"),
      });
      yield* orch.dispatch({
        type: "thread.archive",
        threadId: independent,
        commandId: CommandId.make("manual-archive"),
      });
      const undo = yield* orch.dispatch({
        type: "thread.unarchive",
        threadId: root,
        commandId: CommandId.make("undo-all"),
      });
      assert.equal(
        undo.storedEvents.filter((row) => row.event.type === "thread.unarchived").length,
        72,
      );
      assert.isNotNull((yield* orch.getThreadShell(independent))?.archivedAt);
      const gone = yield* orch.dispatch({
        type: "thread.delete",
        threadId: root,
        commandId: CommandId.make("delete-all"),
        executionScope,
      });
      assert.equal(
        gone.storedEvents.filter((row) => row.event.type === "thread.deleted").length,
        73,
      );
    }).pipe(Effect.provide(layer)),
);

it.effect("archives, restores and deletes only the confirmed execution group atomically", () =>
  Effect.gen(function* () {
    const orch = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const projectId = ProjectId.make("project:cascade");
    const root = ThreadId.make("control"),
      manual = ThreadId.make("manual"),
      unrelated = ThreadId.make("unrelated");
    const child = ThreadId.make("mcp:launch:one"),
      previous = ThreadId.make("mcp:launch:prev"),
      detached = ThreadId.make("mcp:launch:removed");
    const create = (id: ThreadId, owner?: ThreadId) =>
      orch.dispatch({
        type: "thread.create",
        threadId: id,
        commandId: CommandId.make("create:" + id),
        title: "Same title",
        projectId,
        modelSelection,
        ...modes,
        branch: null,
        worktreePath: null,
        ...(owner
          ? {
              createdBy: "agent" as const,
              creationSource: "mcp" as const,
              initialMessage: {
                messageId: MessageId.make(id),
                senderThreadId: owner,
                text: "check",
                attachments: [],
              },
            }
          : { createdBy: "user" as const, creationSource: "web" as const }),
      });
    const finish = Effect.fnUntraced(function* (id: ThreadId) {
      const run = (yield* orch.getThreadRecords(id, ["runs"])).runs[0]!;
      const at = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            type: "run.updated",
            id: EventId.make("done:" + id),
            threadId: id,
            occurredAt: at,
            payload: { ...run, status: "completed", completedAt: at, activeAttemptId: null },
          },
        ],
      });
    });
    for (const id of [root, manual, unrelated]) yield* create(id);
    for (const id of [previous, detached, child]) yield* create(id, root);
    yield* finish(previous);
    yield* finish(detached);
    yield* orch.dispatch({
      type: "thread.archive",
      threadId: previous,
      commandId: CommandId.make("old"),
    });
    const scope = { members: [child, manual], manual: [manual], excluded: [detached] };
    const archive = (key: string) =>
      orch.dispatch({
        type: "thread.archive",
        threadId: root,
        commandId: CommandId.make(key),
        executionScope: scope,
      });
    assert.include(String(yield* Effect.flip(archive("busy"))), "is active");
    assert.isNull((yield* orch.getThreadProjection(root)).thread.archivedAt);
    yield* finish(child);
    yield* archive("go");
    yield* archive("go");
    for (const id of [root, child, manual])
      assert.isNotNull((yield* orch.getThreadProjection(id)).thread.archivedAt);
    yield* orch.dispatch({
      type: "thread.unarchive",
      threadId: root,
      commandId: CommandId.make("undo"),
    });
    for (const id of [root, child, manual, unrelated, detached])
      assert.isNull((yield* orch.getThreadProjection(id)).thread.archivedAt);
    assert.isNotNull((yield* orch.getThreadProjection(previous)).thread.archivedAt);
    const bad = yield* orch
      .dispatch({
        type: "thread.delete",
        threadId: root,
        commandId: CommandId.make("stale"),
        executionScope: { ...scope, members: [manual] },
      })
      .pipe(Effect.result);
    assert.equal(bad._tag, "Failure");
    for (const id of [root, child, manual])
      assert.isNull((yield* orch.getThreadProjection(id)).thread.deletedAt);
    yield* archive("again");
    yield* orch.dispatch({
      type: "thread.delete",
      threadId: root,
      commandId: CommandId.make("remove"),
      executionScope: { ...scope, members: [child, manual, previous] },
    });
    for (const id of [root, child, manual, previous])
      assert.isNotNull((yield* orch.getThreadProjection(id)).thread.deletedAt);
    for (const id of [unrelated, detached])
      assert.isNull((yield* orch.getThreadProjection(id)).thread.deletedAt);
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "serializes overlapping deliveries at commit, releases finished work and preserves a rejected receipt",
  () =>
    Effect.gen(function* () {
      const orch = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const projectId = ProjectId.make("project:claims");
      const owner = ThreadId.make("controller");
      const start = (
        name: string,
        deliverable: string,
        path: string,
        resource?: string,
        worktreePath: string | null = null,
      ) => {
        const commandId = CommandId.make("mcp:launch:" + name);
        return orch
          .dispatch({
            type: "thread.create",
            threadId: ThreadId.make(commandId),
            commandId,
            projectId,
            title: name,
            modelSelection,
            ...modes,
            branch: null,
            worktreePath,
            createdBy: "agent",
            creationSource: "mcp",
            initialMessage: {
              messageId: MessageId.make(commandId),
              senderThreadId: owner,
              text: peerBrief(
                { role: "engineering", deliverable, scope: path, acceptance: "tests" },
                "work",
              ),
              attachments: [],
            },
          })
          .pipe(
            Effect.provideService(DeliveryIntent, {
              commandId,
              owner,
              deliverable,
              role: "engineering",
              label: name,
              advisory: false,
              writePaths: [path],
              resources: resource ? [resource] : [],
            }),
          );
      };
      yield* orch.dispatch({
        type: "thread.create",
        threadId: owner,
        commandId: CommandId.make("create-owner"),
        projectId,
        title: "Main",
        modelSelection,
        ...modes,
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      yield* start("worker", "feature", "src/Cart", "scores");
      const peer = ThreadId.make("mcp:launch:worker");
      const shell = yield* orch.getThreadShell(peer);
      assert.equal(shell?.delivery?.deliverable, "feature");
      assert.equal(shell?.delivery?.revision, "mcp:launch:worker");
      assert.equal(shell?.launchedByThreadId, owner);
      const refused = yield* Effect.flip(start("other", "other", "src/cart/index.ts"));
      assert.include(String(refused), DELIVERY_CONFLICT);
      assert.isNull(yield* orch.getThreadShell(ThreadId.make("mcp:launch:other")));
      assert.include(
        String(yield* Effect.flip(start("same", "feature", "docs"))),
        DELIVERY_CONFLICT,
      );
      assert.include(
        String(yield* Effect.flip(start("shared", "diff", "src/Cart", "scores", "/other"))),
        DELIVERY_CONFLICT,
      );
      yield* start("sibling", "sibling", "src/cartoon");
      yield* start("separate", "separate", "src/Cart", undefined, "/other");
      const run = (yield* orch.getThreadRecords(peer, ["runs"])).runs[0]!;
      const at = yield* DateTime.now;
      yield* sink.write({
        events: [
          {
            type: "run.updated",
            id: EventId.make("done:worker"),
            threadId: peer,
            occurredAt: at,
            payload: { ...run, status: "completed", completedAt: at, activeAttemptId: null },
          },
        ],
      });
      assert.include(
        String(yield* Effect.flip(start("other", "other", "src/cart/index.ts"))),
        DELIVERY_CONFLICT,
      );
      yield* start("after", "other", "src/cart/index.ts", "scores");
      const pair = yield* Effect.forEach(
        ["left", "right"],
        (n) => start(n, n, "docs").pipe(Effect.result),
        { concurrency: "unbounded" },
      );
      assert.equal(pair.filter((o) => o._tag === "Success").length, 1);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "keeps one prediction owner for five stages and distinct run receipts after changing the output",
  () =>
    Effect.gen(function* () {
      const orch = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const sink = yield* EventSink.EventSinkV2;
      const parent = ThreadId.make("controller:study"),
        projectId = ProjectId.make("project:study");
      const peer = ThreadId.make("mcp:launch:study-26");
      yield* orch.dispatch({
        type: "thread.create",
        threadId: parent,
        commandId: CommandId.make("study-root"),
        createdBy: "user",
        creationSource: "web",
        title: "Research",
        projectId,
        modelSelection,
        ...modes,
        branch: null,
        worktreePath: null,
      });
      yield* orch.dispatch({
        type: "message.dispatch",
        threadId: parent,
        commandId: CommandId.make("study-start"),
        createdBy: "user",
        creationSource: "web",
        messageId: MessageId.make("study-start"),
        text: "Check predictions",
        modelSelection,
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const caller = yield* threads.getThreadShell(parent);
      assert.ok(caller);
      const context = {
        caller,
        threads,
        limits: modes,
        scope: {
          issuedAt: 0,
          requestNamespace: "study",
          environmentId: EnvironmentId.make("env"),
          capabilities: new Set(["orchestration" as const]),
          thread: { threadId: parent, providerInstanceId: instanceId, providerSessionId: "s" },
          client: undefined,
        },
      };
      const outputs = [
        "series-w01-frozen",
        "series-w02-controls",
        "series-w03-calibration",
        "series-w04-observable",
        "series-w05-rollout",
      ];
      const settings = {
        modelSelection,
        ...modes,
        worktreePath: null,
        quota: "available" as const,
      };
      for (const [offset, deliverable] of outputs.entries()) {
        const n = 26 + offset;
        const commandId = CommandId.make("mcp:launch:study-" + n),
          messageId = MessageId.make(commandId);
        const assignment = {
          role: "experiment" as const,
          deliverable,
          ...(n >= 29 ? { workstream: "series" } : {}),
          scope: "CPU only",
          acceptance: "reproduce",
          writePaths: ["runs/" + n],
        };
        const text =
          n === 26 ? "SECRET_CANARY_26" : peerBrief(assignment, "Only unlabelled prediction.");
        const intent = yield* deliveryRequest(assignment, parent, commandId, "Stage " + n, false);
        if (!offset) {
          yield* orch
            .dispatch({
              type: "thread.create",
              threadId: peer,
              commandId,
              createdBy: "agent",
              creationSource: "mcp",
              title: "Stage 26",
              projectId,
              modelSelection,
              ...modes,
              branch: null,
              worktreePath: null,
              initialMessage: { messageId, senderThreadId: parent, text, attachments: [] },
            })
            .pipe(Effect.provideService(DeliveryIntent, intent));
        } else {
          const request = {
            context,
            assignment,
            title: "Stage " + n,
            projectId,
            text,
            commandId,
            messageId,
          };
          const resumed = yield* continuePeer(request, settings).pipe(
            Effect.provideService(DeliveryIntent, intent),
          );
          assert.equal(resumed?.result?.threadId, peer);
          assert.equal(resumed?.result?.collaboration.workstream, "series");
          assert.equal(resumed?.result?.collaboration.session, "reused");
          assert.include(resumed?.result?.link ?? "", "Stage " + n);
          assert.equal(
            (yield* replayPeerSend(request, modelSelection))?.runId,
            resumed?.result?.runId,
          );
        }
        const snapshot = yield* orch.getThreadRecords(peer, ["runs"]);
        assert.deepEqual(snapshot.thread.deliveryClaim?.writePaths, ["runs/" + n]);
        const run = snapshot.runs.at(-1)!;
        const at = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              type: "run.updated",
              id: EventId.make("done:" + n),
              threadId: peer,
              occurredAt: at,
              payload: { ...run, status: "completed", activeAttemptId: null, completedAt: at },
            },
          ],
        });
      }
      const stored = yield* orch.getThreadRecords(peer, ["runs", "providerThreads"]);
      assert.equal(stored.providerThreads.length, 1);
      assert.deepEqual(
        stored.runs.map((run) => run.deliverySnapshot?.deliverable),
        outputs,
      );
      assert.equal(new Set(stored.runs.map((run) => run.deliverySnapshot?.revision)).size, 5);
      assert.equal(new Set(stored.runs.map((run) => run.id)).size, 5);
      assert.equal(stored.thread.deliveryClaim?.label, "Stage 30");
      assert.equal(stored.thread.title, "Stage 30");
      const assignment = {
        role: "experiment" as const,
        deliverable: "score",
        workstream: "scoring",
        scope: "score",
        acceptance: "report",
        writePaths: ["scoring"],
      };
      const commandId = CommandId.make("mcp:launch:scoring");
      const result = yield* continuePeer(
        {
          context,
          projectId,
          assignment,
          title: "Scoring",
          commandId,
          messageId: MessageId.make(commandId),
          text: "score only",
        },
        settings,
      ).pipe(
        Effect.provideService(
          DeliveryIntent,
          yield* deliveryRequest(assignment, parent, commandId, "Scoring", false),
        ),
      );
      assert.equal(result?.result?.threadId, peer);
      assert.equal(result?.result?.collaboration.resetReason, "workstream_changed");
      assert.include(result?.result?.link ?? "", "Scoring");
      const after = yield* orch.getThreadRecords(peer, [
        "runs",
        "providerThreads",
        "contextTransfers",
        "messages",
        "turnItems",
      ]);
      assert.equal(after.thread.deliveryClaim?.workstream, "scoring");
      const originalReceipt = yield* replayPeerSend(
        {
          context,
          projectId,
          assignment: {
            role: "experiment",
            scope: "CPU only",
            acceptance: "reproduce",
            deliverable: outputs[0]!,
            writePaths: ["runs/26"],
          },
          commandId: CommandId.make(peer),
          messageId: MessageId.make(peer),
          text: "SECRET_CANARY_26",
        },
        modelSelection,
      );
      assert.equal(originalReceipt?.runId, stored.runs[0]?.id);
      assert.equal(after.runs.at(-1)?.freshContext, true);
      assert.notEqual(after.thread.activeProviderThreadId, stored.thread.activeProviderThreadId);
      assert.include(JSON.stringify(after.turnItems), "SECRET_CANARY_26");
      const visible = turnItemsSinceContextBoundary(after);
      assert.include(JSON.stringify(visible.turnItems), "score only");
      assert.notInclude(
        JSON.stringify([
          visible.turnItems,
          after.contextTransfers,
          after.messages.filter((m) => m.runId === after.runs.at(-1)?.id),
        ]),
        "SECRET_CANARY_26",
      );
      const advisory = ThreadId.make("mcp:launch:advisor"),
        key = CommandId.make(advisory);
      yield* orch
        .dispatch({
          type: "thread.create",
          threadId: advisory,
          commandId: key,
          createdBy: "agent",
          creationSource: "mcp",
          title: "Review",
          projectId,
          modelSelection,
          ...modes,
          interactionMode: "plan",
          branch: null,
          worktreePath: null,
          initialMessage: {
            messageId: MessageId.make(key),
            senderThreadId: parent,
            text: "No role prefix",
            attachments: [],
          },
        })
        .pipe(
          Effect.provideService(PeerExecutionIntent, {
            commandId: key,
            owner: parent,
            role: "statistics",
            advisory: true,
          }),
        );
      const advisor = yield* orch.getThreadShell(advisory);
      assert.equal(advisor?.executionRole, "statistics");
      assert.equal(advisor?.advisory, true);
      assert.isUndefined(advisor?.delivery);
    }).pipe(Effect.provide(layer)),
);

it.effect("resets a delegated seat in place and keeps distinct child receipts", () =>
  Effect.gen(function* () {
    const orch = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    const parent = ThreadId.make("delegate-controller");
    yield* orch.dispatch({
      type: "thread.create",
      threadId: parent,
      commandId: CommandId.make("root"),
      createdBy: "user",
      creationSource: "web",
      title: "Parent",
      projectId: ProjectId.make("test"),
      modelSelection,
      ...modes,
      branch: null,
      worktreePath: null,
      initialMessage: { messageId: MessageId.make("start"), text: "Start", attachments: [] },
    });
    const run = (yield* orch.getThreadRecords(parent, ["runs"])).runs[0]!;
    const command = {
      type: "delegated_task.request",
      commandId: CommandId.make("delegate1"),
      parentThreadId: parent,
      parentRunId: run.id,
      parentNodeId: run.rootNodeId!,
      createdBy: "agent",
      creationSource: "mcp",
      modelSelection,
      ...modes,
      task: "old evidence",
      completionWake: "always",
    } as const;
    const first = yield* orch
      .dispatch(command)
      .pipe(Effect.provideService(DelegationSession, { role: "test" }));
    const child = first.storedEvents.find((s) => s.event.type === "thread.created")!.event.threadId;
    const original = (yield* orch.getThreadRecords(child, ["runs"])).runs[0]!;
    const at = yield* DateTime.now;
    yield* sink.write({
      events: [
        {
          type: "run.updated",
          id: EventId.make("child-end"),
          threadId: child,
          occurredAt: at,
          payload: { ...original, status: "completed", activeAttemptId: null, completedAt: at },
        },
      ],
    });
    const expected = yield* orch.getThreadShell(child);
    assert.ok(expected);
    const next = yield* orch
      .dispatch({
        ...command,
        commandId: CommandId.make("delegate2"),
        task: "new evidence",
        modelSelection: { ...modelSelection, model: "gpt-6.4-astra" },
      })
      .pipe(
        Effect.provideService(DelegationSession, { role: "test", expected, freshContext: true }),
      );
    assert.isFalse(next.storedEvents.some((s) => s.event.type === "thread.created"));
    const { runs } = yield* orch.getThreadRecords(child, ["runs"]);
    assert.lengthOf(runs, 2);
    assert.equal(runs[1]?.freshContext, true);
    assert.equal(runs[1]?.modelSelection.model, "gpt-6.4-astra");
    assert.notEqual(runs[0]?.delegatedTaskId, runs[1]?.delegatedTaskId);
  }).pipe(Effect.provide(layer)),
);
it.effect.each([
  { mode: "legacy", previous: undefined, next: undefined, workstream: undefined },
  { mode: "by deliverable", previous: "grid", next: "grid", workstream: undefined },
  {
    mode: "by stable owner across different outputs",
    previous: "parser",
    next: "validation",
    workstream: "exports",
  },
  {
    mode: "by existing stage family",
    previous: "series-w01-frozen",
    next: "series-w02-controls",
    workstream: undefined,
  },
  {
    mode: "on adoption of a legacy stage family",
    previous: "series-w05-rollout",
    next: "next-predictions",
    workstream: "series",
  },
])(
  "reuses one stored execution with a new run and replays its durable receipt $mode",
  ({ previous, next: nextKey, workstream }) =>
    Effect.gen(function* () {
      const orch = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const sink = yield* EventSink.EventSinkV2;
      const parent = ThreadId.make("parent");
      const projectId = ProjectId.make("project:peers");
      const peer = ThreadId.make("mcp:launch:peer");
      const assignment = {
        role: "backend",
        scope: "src",
        acceptance: "tests pass",
        ...(nextKey ? { deliverable: nextKey, writePaths: ["src/next"] } : {}),
        ...(workstream ? { workstream } : {}),
      } as const;
      const intent = (
        commandId: CommandId,
        label: string,
        deliverable: string,
        stream?: string,
      ) => ({
        commandId,
        label,
        deliverable,
        ...(stream ? { workstream: stream } : {}),
        role: "backend",
        writePaths: [label === "initial" ? "src/grid" : "src/next"],
        resources: [],
        owner: parent,
        advisory: false,
      });
      const priorStream = previous === "parser" ? workstream : undefined;
      const firstBrief = {
        role: "backend",
        scope: "src/grid",
        acceptance: "initial tests",
        ...(previous ? { deliverable: previous, writePaths: ["src/grid"] } : {}),
        ...(priorStream ? { workstream: priorStream } : {}),
      } as const;
      const isolated = ThreadId.make("mcp:launch:blind");
      for (const id of [parent, peer, isolated]) {
        const actor =
          id === parent
            ? ({ createdBy: "user", creationSource: "web" } as const)
            : ({ createdBy: "agent", creationSource: "mcp" } as const);
        yield* orch.dispatch({
          type: "thread.create",
          commandId: CommandId.make("create-" + id),
          threadId: id,
          projectId,
          title: "fixture",
          modelSelection,
          ...modes,
          branch: null,
          worktreePath: null,
          ...actor,
        });
        yield* orch
          .dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(id),
            threadId: id,
            messageId: MessageId.make(id),
            ...(id !== parent ? { senderThreadId: parent } : {}),
            text: peerBrief({ ...firstBrief, fresh: id === isolated }, "first"),
            attachments: [],
            dispatchMode: { type: "start_immediately" },
            ...actor,
          })
          .pipe(
            Effect.provideService(
              DeliveryIntent,
              id === isolated
                ? {
                    ...intent(CommandId.make(id), "blind", "blind"),
                    blind: true as const,
                    advisory: true,
                    writePaths: [],
                    isolated: true as const,
                  }
                : previous && id === peer
                  ? intent(CommandId.make(id), "initial", previous, priorStream)
                  : undefined,
            ),
          );
      }
      assert.equal((yield* orch.getThreadShell(isolated))?.delivery?.blind, true);
      assert.equal((yield* orch.getThreadShell(isolated))?.executionRole, "backend");
      const at = yield* DateTime.now;
      const original = yield* orch.getThreadRecords(peer, ["runs", "providerThreads"]);
      const first = original.runs[0]!;
      yield* sink.write({
        events: [
          {
            type: "run.updated",
            id: EventId.make("complete:first"),
            threadId: peer,
            occurredAt: at,
            payload: { ...first, status: "completed", completedAt: at, activeAttemptId: null },
          },
        ],
      });
      const caller = yield* threads.getThreadShell(parent);
      assert.ok(caller);
      const request = {
        context: {
          caller,
          threads,
          limits: modes,
          scope: {
            issuedAt: 0,
            requestNamespace: "owner",
            environmentId: EnvironmentId.make("environment"),
            capabilities: new Set(["orchestration" as const]),
            thread: { threadId: parent, providerInstanceId: instanceId, providerSessionId: "s" },
            client: undefined,
          },
        },
        projectId,
        assignment,
        text: peerBrief(assignment, "second"),
        commandId: CommandId.make("mcp:launch:other"),
        messageId: MessageId.make("mcp:launch:other"),
      };
      // Cross-workstream reset is exercised after the hot continuation.
      const result = yield* continuePeer(request, {
        modelSelection,
        ...modes,
        worktreePath: null,
        quota: "available",
      }).pipe(
        Effect.provideService(
          DeliveryIntent,
          nextKey ? intent(request.commandId, "adjust grid", nextKey, workstream) : undefined,
        ),
      );
      if (nextKey) {
        const current = yield* orch.getThreadShell(peer);
        assert.equal(current?.delivery?.deliverable, nextKey);
        assert.equal(current?.delivery?.revision, request.messageId);
        assert.equal(current?.delivery?.label, "adjust grid");
        assert.equal(result?.result?.collaboration.revision, request.messageId);
      }
      assert.equal(result?.result?.threadId, peer);
      assert.notEqual(result?.result?.runId, first.id);
      const replay = yield* replayPeerSend(request, undefined);
      assert.equal(replay?.runId, result?.result?.runId);
      const stored = yield* orch.getThreadRecords(peer, ["runs", "messages"]);
      assert.equal(stored.runs.length, 2);
      if (previous !== nextKey) {
        assert.deepEqual(
          stored.runs.map((run) => run.deliverySnapshot?.deliverable),
          [previous, nextKey],
        );
        assert.deepEqual(stored.thread.deliveryClaim?.writePaths, ["src/next"]);
      }
      assert.equal(stored.thread.activeProviderThreadId, original.thread.activeProviderThreadId);
      assert.equal(stored.messages.filter((m) => m.senderThreadId === parent).length, 2);
      const second = stored.runs.find((run) => run.id === replay?.runId)!;
      const providerThreadId = stored.thread.activeProviderThreadId;
      assert.ok(providerThreadId);
      yield* sink.write({
        events: [
          {
            type: "run.updated",
            id: EventId.make("complete:second"),
            threadId: peer,
            occurredAt: at,
            payload: { ...second, status: "completed", completedAt: at, activeAttemptId: null },
          },
          ...[1, 2, 3].map((n) => ({
            type: "turn-item.updated" as const,
            id: EventId.make("compaction:" + n),
            threadId: peer,
            occurredAt: at,
            payload: {
              type: "compaction" as const,
              id: TurnItemId.make("compact:" + n),
              threadId: peer,
              runId: second.id,
              providerThreadId,
              providerTurnId: null,
              parentItemId: null,
              nativeItemRef: null,
              nodeId: null,
              ordinal: 10 + n,
              status: "completed" as const,
              title: null,
              startedAt: at,
              completedAt: at,
              updatedAt: at,
              driver: adapter.driver,
            },
          })),
        ],
      });
      const next = yield* continuePeer(
        { ...request, commandId: CommandId.make("third"), messageId: MessageId.make("third") },
        { modelSelection, ...modes, worktreePath: null, quota: "available" },
      );
      assert.equal(next?.result?.collaboration.resetReason, "compaction_burst");
      assert.equal((yield* orch.getThreadRecords(peer, ["runs"])).runs.length, 3);
    }).pipe(Effect.provide(layer)),
);

it.effect("keeps a coordinator's chats apart by workstream, where others share one per role", () =>
  Effect.gen(function* () {
    const orch = yield* Orchestrator.OrchestratorV2;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const sink = yield* EventSink.EventSinkV2;
    const parent = ThreadId.make("hub-parent");
    const projectId = ProjectId.make("hub-project");
    const role = "engineering" as const;
    const claim = (name: string, workstream: string) => ({
      commandId: CommandId.make("mcp:launch:" + name),
      owner: parent,
      role,
      label: name,
      workstream,
      deliverable: name,
      resources: [],
      writePaths: [name],
      advisory: false,
    });
    const start = Effect.fn(function* (name: string, workstream: string | null, idle: boolean) {
      const id = workstream === null ? parent : ThreadId.make("mcp:launch:" + name);
      const actor =
        id === parent
          ? { createdBy: "user" as const, creationSource: "web" as const }
          : { createdBy: "agent" as const, creationSource: "mcp" as const };
      yield* orch
        .dispatch({
          type: "thread.create",
          commandId: CommandId.make(id),
          threadId: id,
          projectId,
          title: name,
          modelSelection,
          ...modes,
          branch: null,
          worktreePath: null,
          initialMessage: {
            messageId: MessageId.make(id),
            ...(id === parent ? {} : { senderThreadId: parent }),
            text: "Assigned peer: engineering\n" + name,
            attachments: [],
          },
          ...actor,
        })
        .pipe(
          Effect.provideService(
            DeliveryIntent,
            workstream === null ? undefined : claim(name, workstream),
          ),
        );
      if (idle) {
        const run = (yield* orch.getThreadRecords(id, ["runs"])).runs[0]!;
        const at = yield* DateTime.now;
        yield* sink.write({
          events: [
            {
              type: "run.updated",
              id: EventId.make("done-" + name),
              threadId: id,
              occurredAt: at,
              payload: { ...run, completedAt: at, status: "completed", activeAttemptId: null },
            },
          ],
        });
      }
      return id;
    });
    yield* start("parent", null, false);
    const data = yield* start("data-1", "data", true);
    const figures = yield* start("figures-1", "figures", false);
    const caller = yield* threads.getThreadShell(parent);
    assert.ok(caller);
    const launch = Effect.fn(function* (
      name: string,
      workstream: string | undefined,
      chatPerTopic: boolean,
    ) {
      const { commandId, label: _, owner: __, ...work } = claim(name, workstream ?? "data");
      const assignment = { ...work, workstream, scope: "work", acceptance: "verify" };
      const delivery = yield* deliveryRequest(assignment, parent, commandId, name, false);
      return yield* continuePeer(
        {
          context: {
            caller,
            threads,
            limits: modes,
            scope: {
              issuedAt: 0,
              requestNamespace: "owner",
              environmentId: EnvironmentId.make("environment"),
              capabilities: new Set(["orchestration" as const]),
              thread: { threadId: parent, providerInstanceId: instanceId, providerSessionId: "s" },
              client: undefined,
            },
          },
          projectId,
          assignment,
          commandId,
          messageId: MessageId.make(commandId),
          text: peerBrief(assignment, "work"),
        },
        { modelSelection, ...modes, worktreePath: null, quota: "available", chatPerTopic },
      ).pipe(Effect.provideService(DeliveryIntent, delivery));
    });
    assert.include(String(yield* Effect.flip(launch("paper-0", "paper", false))), figures);
    const fresh = yield* launch("paper-1", "paper", true);
    assert.isUndefined(fresh.result);
    assert.isUndefined(fresh.parallel);
    assert.sameMembers(
      fresh.teamSeats.map(({ workstream }) => workstream),
      ["data", "figures"],
    );
    assert.include(String(yield* Effect.flip(launch("figures-2", "figures", true))), figures);
    const separate = yield* launch("data-phase-2-export", "data-phase-2-export", true);
    assert.isUndefined(separate.result);
    const again = yield* launch("data-phase-2-export", undefined, true);
    assert.equal(again.result?.threadId, data);
    assert.equal(again.result?.collaboration.session, "reused");
    assert.deepEqual(
      again.result?.collaboration.teamSeats?.map((seat) => seat.threadId),
      [figures],
    );
  }).pipe(Effect.provide(layer)),
);
