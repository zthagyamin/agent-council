import { afterEach, assert, describe, it, vi } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  MessageId,
  type OrchestrationV2Command,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as ServerSettings from "../serverSettings.ts";
import { reportKey, reportMessageId } from "./hub.ts";
import type { HubAssignment } from "./HubExecutors.ts";
import * as HubReports from "./HubReports.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const instanceId = ProviderInstanceId.make("test-subscription");
afterEach(() => vi.unstubAllEnvs());
const START_MS = Date.parse("2026-12-24T12:00:00.000Z");
const HUB = ThreadId.make("mcp:launch:hub");
const BRANCH = ThreadId.make("mcp:launch:branch");
const at = (ms: number) => DateTime.makeUnsafe(START_MS + ms);

const shell = (id: ThreadId, change: object = {}) =>
  ({
    id,
    modelSelection: { instanceId, model: "gpt-6.3-astra" },
    title: `Chat ${id.slice("mcp:launch:".length)}`,
    status: "completed",
    latestRunId: RunId.make(`run:${id}`),
    latestRunCompletedAt: at(-60 * 60_000),
    activeRunId: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    archivedAt: null,
    deletedAt: null,
    ...change,
  }) as unknown as OrchestrationV2ThreadShell;

const worker = (name: string) => ThreadId.make(`mcp:launch:${name}`);
const sent = (threadId: ThreadId, change: Partial<HubAssignment> = {}): HubAssignment => ({
  threadId,
  messageId: MessageId.make(`message:to:${threadId}`),
  sentAt: DateTime.formatIso(at(-2 * 60 * 60_000)),
  run: { id: RunId.make(`run:${threadId}`), status: "completed" },
  newest: true,
  held: false,
  blind: false,
  ...change,
});

/** A store the test edits between ticks. Dispatched reports become messages of the hub, as in T3. */
const makeWorld = (hubsOverride?: Record<string, object>) => {
  const shells = new Map<ThreadId, OrchestrationV2ThreadShell>([
    [HUB, shell(HUB)],
    [BRANCH, shell(BRANCH)],
  ]);
  const assignments = new Map<ThreadId, ReadonlyArray<HubAssignment>>();
  const hubMessages = new Map<ThreadId, Array<string>>();
  const reports: Array<Extract<OrchestrationV2Command, { type: "message.dispatch" }>> = [];
  const answers = new Map<ThreadId, { text: string; cut: boolean; totalChars: number } | null>();
  const lastReadAt = new Map<ThreadId, Map<string, string>>();
  const autoCoordinators: Array<ThreadId> = [];
  let announce = (_event: object = { type: "run.updated" }) => {};
  const heldQueues = new Set<ThreadId>();
  const failing = { dispatch: false };
  const allowance = { usedPercent: 20, present: true };
  const layer = HubReports.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Scheduler.layer,
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.gen(function* () {
            if (!allowance.present) return [];
            const stamp = DateTime.formatIso(yield* DateTime.now);
            const provider: ServerProvider = {
              instanceId,
              driver: ProviderDriverKind.make("codex"),
              enabled: true,
              installed: true,
              status: "ready",
              auth: { status: "authenticated", type: "chatgpt" },
              version: null,
              checkedAt: stamp,
              models: [],
              slashCommands: [],
              skills: [],
              usageLimits: {
                checkedAt: stamp,
                creditsAvailable: true,
                windows: [
                  {
                    kind: "weekly",
                    id: "secondary",
                    label: "Weekly",
                    usedPercent: allowance.usedPercent,
                  },
                ],
              },
            };
            return [provider];
          }),
        }),

        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (id) => Effect.succeed(shells.get(id) ?? null),
          getHubAssignments: ({ hubId }) => Effect.succeed(assignments.get(hubId) ?? []),
          hasHeldQueue: (id) => Effect.succeed(heldQueues.has(id)),
          getHubReportMessageIds: (id) => Effect.succeed(hubMessages.get(id) ?? []),
          getHubLastReadAt: (id) => Effect.succeed(lastReadAt.get(id) ?? new Map()),
          getAutoCoordinatorIds: () => Effect.succeed([...autoCoordinators]),
          getHubBranchDeltas: () => Effect.succeed([]),
          getRunAnswerExcerpt: ({ threadId, runId }) =>
            Effect.succeed(
              answers.has(threadId)
                ? answers.get(threadId)!
                : { text: `Result 42 of ${runId}`, cut: false, totalChars: 20 },
            ),
          getRunAnswerState: (threadId) =>
            Effect.succeed({ toolCalls: 7, unanswered: answers.get(threadId) === null }),
        }),
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.callback<OrchestrationV2DomainEvent>((events) =>
            Effect.sync(() => {
              announce = (event = { type: "run.updated" }) =>
                Queue.offerUnsafe(events, event as never);
            }),
          ),
          dispatch: (command) =>
            Effect.sync(() => {
              if (command.type !== "message.dispatch" || failing.dispatch)
                throw new Error(command.type);
              reports.push(command);
              hubMessages.set(command.threadId, [
                ...(hubMessages.get(command.threadId) ?? []),
                command.messageId,
              ]);
              return {} as never;
            }),
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            collaboration: {
              hubs: hubsOverride ?? {
                [HUB]: { ledger: "C:\\hub\\ledger.md" },
                [BRANCH]: { ledger: "C:\\branch\\ledger.md", parent: HUB },
              },
            },
          } as never),
          streamChanges: Stream.never,
        }),
        Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("env")),
        }),
      ),
    ),
  );
  const run = <A, E>(test: Effect.Effect<A, E>) =>
    TestClock.setTime(START_MS).pipe(
      Effect.andThen(
        TestClock.adjust("1 millis").pipe(Effect.andThen(test), Effect.provide(layer)),
      ),
    );
  /** A change T3 announces. Anything that comes due without one, the worker must notice itself. */
  const set = (id: ThreadId, change: object = {}, event?: object) =>
    Effect.sync(() => {
      shells.set(id, shell(id, change));
      announce(event);
    });
  return {
    shells,
    assignments,
    reports,
    hubMessages,
    answers,
    lastReadAt,
    autoCoordinators,
    allowance,
    run,
    set,
    heldQueues,
    failing,
  };
};

describe("hub reports", () => {
  it.effect("keeps a direct branch task and the parent order out of each other's wake-ups", () => {
    const world = makeWorld();
    const a = worker("official"),
      b = worker("private");
    const parent = RunId.make("run:" + BRANCH),
      direct = RunId.make("private");
    world.assignments.set(BRANCH, [
      sent(a, { senderRunId: parent }),
      sent(b, { senderRunId: direct }),
    ]);
    world.shells.set(a, shell(a)).set(b, shell(b));
    return world.run(
      Effect.gen(function* () {
        yield* TestClock.adjust("60 seconds");
        assert.equal(world.reports.length, 2);
        assert.deepEqual(
          world.reports.map((r) => r.notification?.hubSourceRunId),
          [parent, direct],
        );
        assert.notInclude(world.reports[0]!.text, "private");
        assert.notInclude(world.reports[1]!.text, "official");
      }),
    );
  });
  it.effect("a private executor does not block an earlier unrelated parent order", () => {
    const world = makeWorld();
    const b = worker("private");
    world.assignments
      .set(HUB, [sent(BRANCH)])
      .set(BRANCH, [sent(b, { senderRunId: RunId.make("private") })]);
    world.shells.set(b, shell(b, { status: "running" }));
    return world.run(
      Effect.gen(function* () {
        yield* TestClock.adjust("30 seconds");
        assert.deepEqual(
          world.reports.map((r) => r.threadId),
          [HUB],
        );
      }),
    );
  });
  it.effect(
    "does not publish the initial progress message while a direct chat occupies a branch with children",
    () => {
      const world = makeWorld(),
        a = worker("child");
      const order = sent(BRANCH);
      const anchor = { ...order.run!, completedAt: DateTime.formatIso(at(-120000)) };
      world.assignments
        .set(HUB, [{ ...order, result: anchor }])
        .set(BRANCH, [sent(a, { senderRunId: anchor.id })]);
      world.shells.set(a, shell(a, { status: "running" })).set(
        BRANCH,
        shell(BRANCH, {
          status: "running",
          latestRunId: RunId.make("direct"),
          latestUserAuthoredMessageAt: at(-30000),
        }),
      );
      return world.run(
        Effect.gen(function* () {
          yield* TestClock.adjust("2 minutes");
          assert.equal(world.reports.length, 0);
          yield* world.set(a, { status: "completed" });
          yield* TestClock.adjust("30 seconds");
          assert.equal(world.reports.length, 0);
          yield* world.set(BRANCH, { status: "completed", latestRunId: RunId.make("direct") });
          yield* TestClock.adjust("5 seconds");
          assert.deepEqual(
            world.reports.map((r) => r.threadId),
            [BRANCH],
          );
          // A real dispatch commits the new branch run before the next sweep.
          world.assignments.set(HUB, [
            { ...order, result: { id: RunId.make("official-summary"), status: "queued" } },
          ]);
          yield* world.set(BRANCH, {
            status: "queued",
            latestRunId: RunId.make("official-summary"),
          });
          yield* TestClock.adjust("20 seconds");
          assert.equal(world.reports.length, 1);
          world.assignments.set(HUB, [
            { ...order, result: { ...anchor, id: RunId.make("official-summary") } },
          ]);
          yield* world.set(BRANCH, {
            status: "completed",
            latestRunId: RunId.make("official-summary"),
          });
          yield* TestClock.adjust("20 seconds");
          assert.deepEqual(
            world.reports.map((r) => r.threadId),
            [BRANCH, HUB],
          );
          assert.include(world.reports[1]!.text, "official-summary");
        }),
      );
    },
  );
  it.effect("legacy order receipts cover superseded branch milestones after upgrade", () => {
    const world = makeWorld();
    const old = sent(BRANCH, {
      newest: false,
      result: {
        id: RunId.make("wake"),
        status: "completed",
        completedAt: DateTime.formatIso(at(-60_000)),
      },
    });
    const next = sent(BRANCH, {
      messageId: MessageId.make("new"),
      run: { id: RunId.make("current"), status: "running" },
    });
    world.hubMessages.set(HUB, [reportMessageId([reportKey(old.messageId)])]);
    world.assignments.set(HUB, [old, next]);
    world.shells.set(BRANCH, shell(BRANCH, { status: "running", latestRunId: next.run!.id }));
    return world.run(
      Effect.gen(function* () {
        yield* TestClock.adjust("30 seconds");
        assert.equal(world.reports.length, 0);
      }),
    );
  });

  it.effect("does not repeat a branch answer after a new assignment replaces its slot", () => {
    const world = makeWorld();
    const a = sent(BRANCH);
    world.assignments.set(HUB, [a]);
    return world.run(
      Effect.gen(function* () {
        yield* TestClock.adjust("15 seconds");
        assert.equal(world.reports.length, 1);
        const next = sent(BRANCH, {
          messageId: MessageId.make("next"),
          run: { id: RunId.make("next-run"), status: "running" },
        });
        world.assignments.set(HUB, [{ ...a, newest: false }, next]);
        yield* world.set(BRANCH, { status: "running", latestRunId: next.run!.id });
        yield* TestClock.adjust("30 seconds");
        assert.equal(world.reports.length, 1);
        yield* world.set(BRANCH, { status: "completed", latestRunId: next.run!.id });
        yield* TestClock.adjust("20 seconds");
        assert.equal(world.reports.length, 2);
        assert.include(world.reports[1]!.text, "Result 42 of next-run");
        assert.notInclude(world.reports[1]!.text, "an earlier order");
      }),
    );
  });

  it.effect.each(["failed", "cancelled", "interrupted"] as const)(
    "a superseded %s child no longer holds back the branch",
    (status) => {
      const world = makeWorld();
      const child = worker("rerun");
      world.shells.set(child, shell(child));
      world.assignments.set(HUB, [sent(BRANCH)]).set(BRANCH, [
        sent(child, {
          messageId: MessageId.make("old"),
          newest: false,
          run: { id: RunId.make("failed-old"), status },
        }),
        sent(child),
      ]);
      return world.run(
        Effect.gen(function* () {
          // Registration runs a sweep at startup, before the first five-second tick.
          assert.equal(world.reports.length, 1);
          assert.equal(world.reports[0]?.threadId, BRANCH);
          // Receiving this message starts the branch summarization before the next tick.
          yield* world.set(BRANCH, { status: "running", latestRunId: RunId.make("summary") });
          yield* TestClock.adjust("30 seconds");
          assert.equal(world.reports.length, 1);
          yield* world.set(BRANCH, { status: "completed", latestRunId: RunId.make("summary") });
          yield* TestClock.adjust("25 seconds");
          assert.equal(world.reports.length, 2);
          assert.equal(world.reports[1]?.threadId, HUB);
          assert.include(world.reports[1]!.text, "Result 42 of summary");
          assert.notInclude(world.reports[1]!.text, "branch running");
        }),
      );
    },
  );

  it.effect.each([8, 35])(
    "binds the actual server wake result even %i seconds after a direct chat",
    (delta) => {
      const world = makeWorld();
      const order = sent(BRANCH);
      const result = {
        id: RunId.make("summary"),
        status: "completed" as const,
        completedAt: DateTime.formatIso(at(-20000)),
      };
      world.assignments.set(HUB, [{ ...order, result }]);
      world.shells.set(
        BRANCH,
        shell(BRANCH, {
          latestRunId: result.id,
          latestUserAuthoredMessageAt: at(-30_000 - 1000 * delta),
          latestRunRequestedAt: at(-30_000),
          latestRunCompletedAt: at(-20_000),
        }),
      );
      return world.run(
        Effect.gen(function* () {
          yield* TestClock.adjust("20 seconds");
          assert.equal(world.reports.length, 1);
          assert.include(world.reports[0]!.text, "Result 42 of summary");
          assert.equal(
            world.reports[0]!.messageId,
            reportMessageId([reportKey(reportKey(order.messageId) + ":done:" + result.id)]),
          );
        }),
      );
    },
  );

  it.effect("merges close completions without delaying a question", () => {
    const world = makeWorld();
    const a = worker("a"),
      b = worker("b");
    world.assignments.set(HUB, [sent(a), sent(b)]);
    world.shells
      .set(a, shell(a, { latestRunCompletedAt: at(0) }))
      .set(b, shell(b, { latestRunCompletedAt: at(4500) }));
    return world.run(
      Effect.gen(function* () {
        yield* TestClock.adjust("25 seconds");
        assert.equal(world.reports.length, 1);
        assert.include(world.reports[0]!.text, "Chat a");
        assert.include(world.reports[0]!.text, "Chat b");
      }),
    );
  });

  it.effect("brings results that are ready together in one message, once", () => {
    const world = makeWorld();
    const [a, b] = [worker("a"), worker("b")];
    world.shells.set(a, shell(a)).set(b, shell(b));
    world.assignments.set(HUB, [sent(a), sent(b)]);
    return world.run(
      Effect.gen(function* () {
        yield* TestClock.adjust("30 seconds");
        assert.equal(world.reports.length, 1);
        const [report] = world.reports;
        assert.equal(report!.threadId, HUB);
        assert.include(report!.text, "t3-thread://v2/env/mcp:launch:a");
        assert.include(report!.text, "Chat b");
        assert.include(report!.text, "Result 42");
        assert.equal(report!.creationSource, "server");
        yield* TestClock.adjust("10 minutes");
        assert.equal(world.reports.length, 1);
        // The next assignment to the same chat is news again.
        world.assignments.set(HUB, [sent(a, { messageId: MessageId.make("message:second") })]);
        yield* world.set(a);
        yield* TestClock.adjust("10 seconds");
        assert.equal(world.reports.length, 2);
      }),
    );
  });

  it.effect("keeps results while the hub works, asks, is archived or is out of quota", () => {
    const world = makeWorld();
    const a = worker("a");
    world.shells.set(a, shell(a)).set(HUB, shell(HUB, { status: "running" }));
    world.assignments.set(HUB, [sent(a)]);
    return world.run(
      Effect.gen(function* () {
        for (const busy of [
          { status: "running" },
          { status: "waiting", pendingRuntimeRequest: { id: "q", kind: "user_input" } },
          { archivedAt: at(0) },
          { status: "failed", lastErrorClass: "usage_limit" },
        ]) {
          yield* world.set(HUB, busy);
          yield* TestClock.adjust("1 minute");
          assert.equal(world.reports.length, 0);
        }
        yield* world.set(HUB);
        yield* TestClock.adjust("10 seconds");
        assert.equal(world.reports.length, 1);
      }),
    );
  });

  it.effect("reports the continuation, not the run a restart cancelled", () => {
    const world = makeWorld();
    const a = worker("a");
    world.shells.set(a, shell(a, { status: "cancelled" }));
    world.assignments.set(HUB, [sent(a)]);
    return world.run(
      Effect.gen(function* () {
        // Cancelled an hour before T3 came back: its continuation still has two minutes to start.
        yield* TestClock.adjust("1 minute");
        assert.equal(world.reports.length, 0);
        yield* world.set(a, { status: "running", activeRunId: RunId.make("run:2") });
        yield* TestClock.adjust("20 minutes");
        assert.equal(world.reports.length, 0);
        yield* world.set(a, { latestRunId: RunId.make("run:2") });
        yield* TestClock.adjust("20 seconds");
        assert.equal(world.reports.length, 1);
        assert.include(world.reports[0]!.text, " finished");
      }),
    );
  });

  it.effect("tells of a stop, and still of the result if the user carries the chat on", () => {
    const world = makeWorld();
    const a = worker("a");
    world.shells.set(a, shell(a, { status: "interrupted" }));
    world.assignments.set(HUB, [sent(a)]);
    return world.run(
      Effect.gen(function* () {
        yield* TestClock.adjust("3 minutes");
        assert.include(world.reports[0]!.text, "was stopped");
        yield* TestClock.adjust("30 minutes");
        assert.equal(world.reports.length, 1);
        yield* world.set(a, { latestRunId: RunId.make("run:2") });
        yield* TestClock.adjust("20 seconds");
        assert.equal(world.reports.length, 2);
      }),
    );
  });

  it.effect("waits for a limit that resumes by itself", () => {
    const world = makeWorld();
    const a = worker("a");
    const limited = { status: "failed", lastErrorClass: "usage_limit" };
    world.shells.set(
      a,
      shell(a, {
        ...limited,
        limitRecovery: { runId: `run:${a}`, resetAt: "2026-12-24T17:00:00Z", autoResume: true },
      }),
    );
    world.assignments.set(HUB, [sent(a)]);
    return world.run(
      Effect.gen(function* () {
        yield* TestClock.adjust("30 minutes");
        assert.equal(world.reports.length, 0);
        yield* world.set(a, { ...limited, lastError: "Weekly limit" });
        yield* TestClock.adjust("20 seconds");
        assert.include(world.reports[0]!.text, "Weekly limit");
      }),
    );
  });

  it.effect("passes on each question separately and then the result", () => {
    const world = makeWorld();
    const a = worker("a");
    const asking = (id: string, kind = "user_input") => ({
      status: "waiting",
      pendingRuntimeRequest: { id, kind },
    });
    world.shells.set(a, shell(a, asking("q1")));
    world.assignments.set(HUB, [sent(a)]);
    return world.run(
      Effect.gen(function* () {
        yield* TestClock.adjust("10 seconds");
        assert.include(world.reports[0]!.text, "requestId q1");
        yield* world.set(a, asking("q2", "command_approval"));
        yield* TestClock.adjust("10 seconds");
        assert.include(world.reports[1]!.text, "only the user can give");
        yield* world.set(a);
        yield* TestClock.adjust("20 seconds");
        assert.include(world.reports[2]!.text, "Result 42");
        assert.equal(world.reports.length, 3);
      }),
    );
  });

  it.effect("says so when a turn delivered nothing, and keeps a blind review closed", () => {
    const world = makeWorld();
    const [a, b] = [worker("a"), worker("b")];
    world.shells.set(a, shell(a)).set(b, shell(b));
    world.answers.set(a, null);
    world.assignments.set(HUB, [sent(a), sent(b, { blind: true })]);
    return world.run(
      Effect.gen(function* () {
        yield* TestClock.adjust("10 seconds");
        assert.include(world.reports[0]!.text, "nothing was delivered");
        assert.include(world.reports[0]!.text, "A blind review");
        assert.notInclude(world.reports[0]!.text, "Result 42");
      }),
    );
  });

  it.effect("notes a long background job after two hours and reports its result later", () => {
    const world = makeWorld();
    const a = worker("a");
    const training = { status: "waiting", pendingBackgroundTasks: [{ taskId: "t" }] };
    world.shells.set(a, shell(a, { ...training, latestRunCompletedAt: at(0) }));
    world.assignments.set(HUB, [sent(a)]);
    return world.run(
      Effect.gen(function* () {
        yield* TestClock.adjust("110 minutes");
        assert.equal(world.reports.length, 0);
        yield* TestClock.adjust("15 minutes");
        assert.include(world.reports[0]!.text, "still running");
        yield* TestClock.adjust("5 hours");
        assert.equal(world.reports.length, 1);
        yield* world.set(a, { latestRunCompletedAt: at(7.2 * 60 * 60_000) });
        yield* TestClock.adjust("1 hour");
        assert.include(world.reports[1]!.text, " finished");
      }),
    );
  });

  it.effect("does not take the answer before a held order for the order's own", () => {
    const world = makeWorld();
    const a = worker("a");
    // The shell hides the held run and still shows the one before it as completed.
    world.shells.set(a, shell(a));
    const queued = { run: { id: RunId.make("run:2"), status: "queued" as const } };
    world.assignments.set(HUB, [sent(a, { ...queued, held: true })]);
    return world.run(
      Effect.gen(function* () {
        yield* TestClock.adjust("3 minutes");
        assert.equal(world.reports.length, 1);
        assert.include(world.reports[0]!.text, "Only the user can release them");
        assert.notInclude(world.reports[0]!.text, "Result 42");
        world.assignments.set(HUB, [sent(a, queued)]);
        yield* world.set(a);
        yield* TestClock.adjust("10 minutes");
        assert.equal(world.reports.length, 1);
        world.assignments.set(HUB, [sent(a)]);
        yield* world.set(a, { latestRunId: RunId.make("run:2") });
        yield* TestClock.adjust("20 seconds");
        assert.include(world.reports[1]!.text, "Result 42 of run:2");
      }),
    );
  });

  it.effect(
    "skips completed results the hub already read with t3_thread_read and lists still-running chats",
    () => {
      const world = makeWorld();
      const [a, b, c] = [worker("a"), worker("b"), worker("c")];
      world.shells
        .set(a, shell(a, { latestRunCompletedAt: at(-30_000) }))
        .set(b, shell(b, { latestRunCompletedAt: at(-20_000) }))
        .set(
          c,
          shell(c, {
            status: "running",
            activeRunId: RunId.make("run:c"),
            latestRunCompletedAt: null,
          }),
        );
      world.answers.set(b, { text: "Concise summary", cut: true, totalChars: 9500 });
      world.lastReadAt.set(HUB, new Map([[`run:${a}`, DateTime.formatIso(at(-10_000))]]));
      world.assignments.set(HUB, [sent(a), sent(b), sent(c)]);
      return world.run(
        Effect.gen(function* () {
          yield* TestClock.adjust("15 seconds");
          assert.equal(world.reports.length, 1);
          const text = world.reports[0]!.text;
          assert.notInclude(text, "Chat a");
          assert.include(text, "Chat b");
          assert.include(text, "Showing first 1800 of 9500 chars");
          assert.include(text, "Still running (1):");
          assert.include(text, "Chat c");
          assert.include(text, "within 3 lines");
        }),
      );
    },
  );

  it.effect("still brings the answer to an order that a newer one followed", () => {
    const world = makeWorld();
    const a = worker("a");
    world.shells.set(a, shell(a, { status: "running", latestRunId: RunId.make("run:2") }));
    const older = (status: "completed" | "cancelled") =>
      sent(a, {
        messageId: MessageId.make(`message:${status}`),
        run: { id: RunId.make(`run:${status}`), status },
        newest: false,
      });
    world.assignments.set(HUB, [older("cancelled"), older("completed"), sent(a)]);
    return world.run(
      Effect.gen(function* () {
        yield* TestClock.adjust("10 minutes");
        assert.equal(world.reports.length, 1);
        assert.include(world.reports[0]!.text, "Result 42 of run:completed");
        assert.include(world.reports[0]!.text, "an earlier order");
      }),
    );
  });

  it.effect("gives the hub's answer when the user went on in the chat", () => {
    const world = makeWorld();
    const a = worker("a");
    world.shells.set(
      a,
      shell(a, { latestRunId: RunId.make("run:user"), latestUserAuthoredMessageAt: at(-60_000) }),
    );
    world.assignments.set(HUB, [sent(a)]);
    return world.run(
      Effect.gen(function* () {
        yield* TestClock.adjust("10 seconds");
        assert.include(world.reports[0]!.text, `Result 42 of run:${a}`);
        assert.include(world.reports[0]!.text, "The user has written in that chat");
      }),
    );
  });

  it.effect("tells the hub above when a branch can no longer take results", () =>
    Effect.gen(function* () {
      for (const [stuck, heading] of [
        [{ archivedAt: at(-60 * 60_000) }, "finished"],
        [{ status: "failed", lastErrorClass: "usage_limit" }, "failed"],
      ] as const) {
        const world = makeWorld();
        const a = worker("a");
        world.assignments.set(HUB, [sent(BRANCH)]).set(BRANCH, [sent(a)]);
        world.shells.set(a, shell(a)).set(BRANCH, shell(BRANCH, stuck));
        yield* world.run(
          Effect.gen(function* () {
            yield* TestClock.adjust("3 minutes");
            assert.deepEqual(
              world.reports.map(({ threadId }) => threadId),
              [HUB],
            );
            assert.include(world.reports[0]!.text, heading);
          }),
        );
      }
    }),
  );

  it.effect("notices a card for the user at once", () => {
    const world = makeWorld();
    const a = worker("a");
    world.shells.set(a, shell(a, { status: "running" }));
    world.assignments.set(HUB, [sent(a)]);
    return world.run(
      Effect.gen(function* () {
        yield* TestClock.adjust("1 minute");
        const card = { id: "card", kind: "user_input", userOnly: true };
        yield* world.set(
          a,
          { status: "running", pendingRuntimeRequest: card },
          { type: "turn-item.updated", payload: { type: "secret_request" } },
        );
        yield* TestClock.adjust("10 seconds");
        assert.include(world.reports[0]!.text, "only the user can give");
      }),
    );
  });

  it.effect("sends nothing into a held queue, and tries a failed report again", () => {
    const world = makeWorld();
    const a = worker("a");
    world.shells.set(a, shell(a));
    world.assignments.set(HUB, [sent(a)]);
    world.heldQueues.add(HUB);
    return world.run(
      Effect.gen(function* () {
        yield* TestClock.adjust("5 minutes");
        assert.equal(world.reports.length, 0);
        world.heldQueues.clear();
        world.failing.dispatch = true;
        yield* world.set(HUB);
        yield* TestClock.adjust("10 seconds");
        world.failing.dispatch = false;
        yield* TestClock.adjust("30 seconds");
        assert.equal(world.reports.length, 0);
        yield* TestClock.adjust("40 seconds");
        assert.equal(world.reports.length, 1);
      }),
    );
  });

  it.effect("reports a branch only when nothing below it is open", () => {
    const world = makeWorld();
    const a = worker("a");
    world.assignments.set(HUB, [sent(BRANCH)]).set(BRANCH, [sent(a)]);
    world.shells.set(a, shell(a, { status: "running" }));
    return world.run(
      Effect.gen(function* () {
        yield* TestClock.adjust("5 minutes");
        assert.equal(world.reports.length, 0);
        yield* world.set(a);
        yield* TestClock.adjust("5 seconds");
        assert.deepEqual(
          world.reports.map(({ threadId }) => threadId),
          [BRANCH],
        );
        yield* world.set(BRANCH, { status: "running" });
        yield* TestClock.adjust("1 minute");
        assert.equal(world.reports.length, 1);
        yield* world.set(BRANCH);
        yield* TestClock.adjust("20 seconds");
        assert.equal(world.reports[1]!.threadId, HUB);
      }),
    );
  });

  it.effect(
    "R1: reports branch multi-stage completions, questions and failures on the same order",
    () => {
      const world = makeWorld();
      world.assignments.set(HUB, [sent(BRANCH)]);
      world.shells.set(BRANCH, shell(BRANCH, { latestRunId: RunId.make("run:b1") }));
      return world.run(
        Effect.gen(function* () {
          // Stage 1 completes -> wakes HUB.
          yield* TestClock.adjust("15 seconds");
          assert.equal(world.reports.length, 1);
          assert.include(world.reports[0]!.text, "Result 42 of run:b1");
          // Branch asks a question -> wakes HUB.
          yield* world.set(BRANCH, {
            status: "waiting",
            pendingRuntimeRequest: { id: "q-stage2", kind: "user_input" },
          });
          yield* TestClock.adjust("10 seconds");
          assert.equal(world.reports.length, 2);
          assert.include(world.reports[1]!.text, "q-stage2");
          // Stage 2 completes on a new run under the same order -> wakes HUB again!
          yield* world.set(BRANCH, {
            status: "completed",
            latestRunId: RunId.make("run:b2"),
            latestRunCompletedAt: at(25_000),
          });
          yield* TestClock.adjust("20 seconds");
          assert.equal(world.reports.length, 3);
          assert.include(world.reports[2]!.text, "Result 42 of run:b2");
          // Later run crashes -> wakes HUB with failure!
          yield* world.set(BRANCH, {
            status: "failed",
            latestRunId: RunId.make("run:b3"),
            latestRunCompletedAt: at(45_000),
            lastError: "Context limit",
          });
          yield* TestClock.adjust("3 minutes");
          assert.equal(world.reports.length, 4);
          assert.include(world.reports[3]!.text, "Context limit");
        }),
      );
    },
  );

  it.effect("R2: keeps branch open while an L2 executor has an unresolved question", () => {
    const world = makeWorld();
    const a = worker("a");
    world.assignments.set(HUB, [sent(BRANCH)]).set(BRANCH, [sent(a)]);
    world.shells
      .set(BRANCH, shell(BRANCH, { latestRunId: RunId.make("run:b1") }))
      .set(
        a,
        shell(a, { status: "waiting", pendingRuntimeRequest: { id: "q-l2", kind: "user_input" } }),
      );
    return world.run(
      Effect.gen(function* () {
        // L2 question wakes BRANCH, but MUST NOT mark BRANCH done for HUB even after BRANCH was told!
        yield* TestClock.adjust("20 seconds");
        assert.deepEqual(
          world.reports.map(({ threadId }) => threadId),
          [BRANCH],
        );
        yield* TestClock.adjust("5 minutes");
        assert.equal(world.reports.length, 1);
        // Once L2 finishes, BRANCH wakes first; while BRANCH processes the result, HUB still waits.
        yield* world.set(a, { status: "completed", latestRunCompletedAt: at(320_000) });
        yield* TestClock.adjust("10 seconds");
        assert.deepEqual(
          world.reports.map(({ threadId }) => threadId),
          [BRANCH, BRANCH],
        );
        yield* world.set(BRANCH, { status: "running" });
        yield* TestClock.adjust("1 minute");
        assert.equal(world.reports.length, 2);
        yield* world.set(BRANCH, {
          status: "completed",
          latestRunId: RunId.make("run:b2"),
          latestRunCompletedAt: at(390_000),
        });
        yield* TestClock.adjust("20 seconds");
        assert.equal(world.reports.length, 3);
        assert.equal(world.reports[2]!.threadId, HUB);
      }),
    );
  });

  it.effect(
    "R3: escalates a branch failure to L0 immediately even while its L2 is still running",
    () => {
      const world = makeWorld();
      const a = worker("a");
      world.assignments.set(HUB, [sent(BRANCH)]).set(BRANCH, [sent(a)]);
      world.shells.set(a, shell(a, { status: "running", activeRunId: RunId.make("run:a") })).set(
        BRANCH,
        shell(BRANCH, {
          status: "failed",
          latestRunId: RunId.make("run:b-crash"),
          lastError: "Unexpected provider crash",
        }),
      );
      return world.run(
        Effect.gen(function* () {
          yield* TestClock.adjust("3 minutes");
          assert.equal(world.reports.length, 1);
          assert.equal(world.reports[0]!.threadId, HUB);
          assert.include(world.reports[0]!.text, "Unexpected provider crash");
        }),
      );
    },
  );

  it.effect(
    "does not wake L0 on a user direct chat alone, yet still delivers a prior completed order if L0 was busy",
    () => {
      const world = makeWorld();
      const orderRunId = RunId.make("run:order1");
      world.assignments.set(HUB, [
        sent(BRANCH, {
          run: {
            id: orderRunId,
            status: "completed",
            completedAt: DateTime.formatIso(at(-30_000)),
          },
        }),
      ]);
      // L0 is busy while branch completes the order AND user chats directly in the branch.
      world.shells.set(HUB, shell(HUB, { status: "running" })).set(
        BRANCH,
        shell(BRANCH, {
          status: "completed",
          latestRunId: RunId.make("run:user-direct"),
          latestUserAuthoredMessageAt: at(-10_000),
          latestRunRequestedAt: at(-9_000),
          latestRunCompletedAt: at(-5_000),
        }),
      );
      return world.run(
        Effect.gen(function* () {
          yield* TestClock.adjust("1 minute");
          assert.equal(world.reports.length, 0);
          // L0 becomes idle -> MUST still receive the completed order result (not dropped!).
          yield* world.set(HUB, { status: "completed" });
          yield* TestClock.adjust("20 seconds");
          assert.equal(world.reports.length, 1);
          assert.include(world.reports[0]!.text, "Result 42 of run:order1");
          // Another user direct chat later MUST NOT wake L0 again.
          yield* world.set(BRANCH, {
            status: "completed",
            latestRunId: RunId.make("run:user-direct-2"),
            latestUserAuthoredMessageAt: at(90_000),
            latestRunRequestedAt: at(91_000),
            latestRunCompletedAt: at(95_000),
          });
          yield* TestClock.adjust("2 minutes");
          assert.equal(world.reports.length, 1);
        }),
      );
    },
  );

  it.effect(
    "holds an automatic Codex wake until the subscription recovers, then delivers once",
    () => {
      vi.stubEnv("AGENT_COUNCIL_ALLOW_CODEX_CREDITS", undefined);
      const auto = ThreadId.make("auto-parent");
      const child = worker("ready");
      const world = makeWorld({});
      world.autoCoordinators.push(auto);
      world.shells
        .set(auto, shell(auto))
        .set(child, shell(child, { latestRunCompletedAt: at(-20_000) }));
      world.assignments.set(auto, [sent(child)]);
      world.allowance.usedPercent = 100;
      return world.run(
        Effect.gen(function* () {
          yield* TestClock.adjust("20 seconds");
          assert.equal(world.reports.length, 0, "A server wake must not use credits by default");
          world.allowance.present = false;
          yield* TestClock.adjust("80 seconds");
          assert.equal(world.reports.length, 0, "A missing subscription is not permission to wake");
          world.allowance.present = true;
          world.allowance.usedPercent = 5;
          yield* TestClock.adjust("3 minutes");
          assert.equal(world.reports.length, 1);
          assert.equal(world.reports[0]!.threadId, auto);
          assert.include(world.reports[0]!.text, "Chat ready");
        }),
      );
    },
  );

  it.effect("honors the server owner's explicit Codex credit opt-in for a registered hub", () => {
    vi.stubEnv("AGENT_COUNCIL_ALLOW_CODEX_CREDITS", "1");
    const world = makeWorld();
    const child = worker("opt-in");
    world.allowance.usedPercent = 100;
    world.shells.set(child, shell(child));
    world.assignments.set(HUB, [sent(child)]);
    return world.run(
      Effect.gen(function* () {
        yield* TestClock.adjust("2 minutes");
        assert.equal(world.reports.length, 1);
        assert.equal(world.reports[0]!.threadId, HUB);
      }),
    );
  });

  it.effect(
    "auto-coordinating mode wakes a non-hub thread once, skips read/waited results and respects Stop",
    () => {
      const auto = ThreadId.make("plain-chat");
      const stopped = ThreadId.make("stopped-chat");
      const [w1, w2, w3] = [worker("auto1"), worker("auto2"), worker("auto3")];
      const world = makeWorld({});
      world.autoCoordinators.push(auto, stopped);
      world.shells
        .set(auto, shell(auto))
        .set(stopped, shell(stopped, { status: "interrupted" }))
        .set(w1, shell(w1, { latestRunCompletedAt: at(-20_000) }))
        .set(w2, shell(w2, { latestRunCompletedAt: at(-20_000) }))
        .set(w3, shell(w3, { latestRunCompletedAt: at(-20_000) }));
      world.assignments.set(auto, [sent(w1), sent(w2)]).set(stopped, [sent(w3)]);
      world.lastReadAt.set(auto, new Map([[`run:${w2}`, DateTime.formatIso(at(-5_000))]]));
      return world.run(
        Effect.gen(function* () {
          yield* TestClock.adjust("20 seconds");
          assert.equal(world.reports.length, 1);
          assert.equal(world.reports[0]!.threadId, auto);
          assert.include(world.reports[0]!.text, "Chat auto1");
          assert.notInclude(world.reports[0]!.text, "Chat auto2");
          assert.include(world.reports[0]!.text, "collaboration chat");
        }),
      );
    },
  );
});

const layerStore = ProjectionStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

it.effect(
  "recovers a current ordinary assignment finished after restart without reviving old work",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient,
        store = yield* ProjectionStore.ProjectionStoreV2;
      const owner = ThreadId.make("ordinary"),
        since = DateTime.formatIso(at(0)),
        before = DateTime.formatIso(at(-100000)),
        after = DateTime.formatIso(at(3000));
      const active = worker("restarting");
      const owners = store.getAutoCoordinatorIds({ since, excludeHubIds: [] });
      for (const [thread, ended] of [
        [worker("old"), before],
        [active, after],
      ] as const) {
        yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
      VALUES(${thread},'p','t','codex','full-access','default',${before},${ended},${JSON.stringify({ deliveryClaim: { owner, revision: thread }, createdBy: "agent", creationSource: "mcp" })})`;
        yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
      VALUES(${thread},${thread},${thread},'user',0,${before},${before},${JSON.stringify({ senderThreadId: owner, creationSource: "mcp", createdBy: "agent" })})`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
      VALUES(${thread},${thread},1,'codex','completed',${before},${ended},${JSON.stringify({ userMessageId: thread, completedAt: ended })})`;
        if (ended === before) assert.deepEqual(yield* owners, []);
      }
      assert.deepEqual(yield* owners, [owner]);
      const input = { hubId: owner, branches: [], since };
      assert.deepEqual(yield* store.getHubAssignments(input), []);
      const activeOrders = store.getHubAssignments({ ...input, resumeCurrent: true });
      assert.deepEqual(
        (yield* activeOrders).map((a) => a.threadId),
        [active],
      );
      yield* sql`UPDATE orchestration_v2_projection_threads SET archived_at=${after} WHERE thread_id=${active}`;
      assert.deepEqual(yield* owners, []);
      assert.deepEqual(yield* activeOrders, []);
    }).pipe(Effect.provide(layerStore)),
);

it.effect("finds a hub's chats by launch, seat or branch, and their newest order", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const store = yield* ProjectionStore.ProjectionStoreV2;
    const thread = (id: string, payload: object = {}, deleted: string | null = null) => sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, deleted_at, payload_json)
      VALUES (${id}, 'p', ${id}, 'claudeAgent', 'full-access', 'default', '2026', '2026', ${deleted},
        ${JSON.stringify({ createdBy: "agent", creationSource: "mcp", lineage: { parentThreadId: null }, ...payload })})`;
    const message = (id: string, threadId: string, day: string, sender?: string) => sql`
      INSERT INTO orchestration_v2_projection_messages
        (message_id, thread_id, role, streaming, created_at, updated_at, payload_json)
      VALUES (${id}, ${threadId}, 'user', 0, ${day}, ${day},
        ${JSON.stringify({ createdBy: "agent", creationSource: "mcp", text: "x", ...(sender ? { senderThreadId: sender } : {}) })})`;
    yield* thread(HUB);
    // Launched by the hub, then resumed by T3 after a restart: the newest order is the hub's.
    yield* thread("mcp:launch:own");
    yield* message("mcp:launch:own", "mcp:launch:own", "2026-12-01", HUB);
    yield* message("follow-up", "mcp:launch:own", "2026-12-03", HUB);
    yield* message("restart", "mcp:launch:own", "2026-12-04");
    // A seat another chat launched and the hub took over.
    yield* thread("mcp:launch:seat", { deliveryClaim: { owner: HUB, blind: true } });
    yield* message("mcp:launch:seat", "mcp:launch:seat", "2026-12-01", "someone");
    yield* message("claimed", "mcp:launch:seat", "2026-12-05", HUB);
    // A branch listed in the settings.
    yield* thread(BRANCH);
    yield* message(BRANCH, BRANCH, "2026-12-01", "someone");
    yield* message("to-branch", BRANCH, "2026-12-06", HUB);
    // A chat the hub only wrote to, one of someone else, and a deleted one.
    yield* thread("mcp:launch:foreign");
    yield* message("mcp:launch:foreign", "mcp:launch:foreign", "2026-12-01", "someone");
    yield* message("note", "mcp:launch:foreign", "2026-12-07", HUB);
    // A branch need not have been started by an agent.
    yield* thread("plain-branch", { createdBy: "user", creationSource: "web" });
    yield* message("to-plain", "plain-branch", "2026-12-08", HUB);
    const run = (id: string, threadId: string, ordinal: number, status: string, payload: object) =>
      sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES (${id}, ${threadId}, ${ordinal}, 'claudeAgent', ${status}, '2026', ${JSON.stringify(payload)})`;
    yield* run("first", "mcp:launch:own", 1, "completed", { userMessageId: "mcp:launch:own" });
    yield* run("second", "mcp:launch:own", 2, "queued", {
      userMessageId: "follow-up",
      queueHeld: true,
    });
    yield* thread("mcp:launch:gone", {}, "2026-12-08");
    yield* message("mcp:launch:gone", "mcp:launch:gone", "2026-12-01", HUB);

    const read = (since?: string) =>
      store
        .getHubAssignments({ hubId: HUB, branches: [BRANCH, "plain-branch"], since })
        .pipe(
          Effect.map((rows) =>
            rows.map((row) =>
              [
                row.messageId,
                row.run?.status ?? "-",
                ...(row.newest ? ["newest"] : []),
                ...(row.held ? ["held"] : []),
                ...(row.blind ? ["blind"] : []),
              ].join(" "),
            ),
          ),
        );
    assert.deepEqual(yield* read(), [
      "mcp:launch:own completed held",
      "follow-up queued newest held",
      "claimed - newest blind",
      "to-branch - newest",
      "to-plain - newest",
    ]);
    assert.deepEqual(yield* read("2026-12-05T12"), ["to-branch - newest", "to-plain - newest"]);
    assert.isTrue(yield* store.hasHeldQueue(ThreadId.make("mcp:launch:own")));
    assert.isFalse(yield* store.hasHeldQueue(HUB));

    const id = reportMessageId([reportKey("a"), reportKey("b")]);
    yield* message(reportMessageId([reportKey("not-a-report")]), HUB, "2026-12-09");
    yield* message(id, HUB, "2026-12-09");
    yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json='{"createdBy":"agent","creationSource":"server"}' WHERE message_id=${id}`;
    assert.deepEqual(yield* store.getHubReportMessageIds(HUB), [id]);

    // R4: per-line branchSince filters adopted lines independently, and adopted lines ignore historical blind claims.
    yield* thread("adopted-blind", { deliveryClaim: { owner: "old-owner", blind: true } });
    yield* message("old-to-adopted", "adopted-blind", "2026-12-02", HUB);
    yield* message("new-to-adopted", "adopted-blind", "2026-12-08", HUB);
    const adoptedRows = yield* store.getHubAssignments({
      hubId: HUB,
      branches: ["adopted-blind"],
      branchSince: { "adopted-blind": "2026-12-05T00:00:00.000Z" },
      adoptedLines: ["adopted-blind"],
      since: "2026-12-01T00:00:00.000Z",
    });
    const adoptedOnly = adoptedRows.filter((row) => row.threadId === "adopted-blind");
    assert.deepEqual(
      adoptedOnly.map((row) => ({ id: row.messageId, blind: row.blind })),
      [{ id: "new-to-adopted", blind: false }],
    );

    // A status-only wait and an activity read with no answer must not consume a result.
    // Full responses and alsoWaitFor targets are tested in HubDelivery.test.ts.
    const toolItem = (id: string, ordinal: number, updatedAt: string, payload: object) => sql`
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json)
      VALUES (${id}, ${HUB}, 'run:h1', ${ordinal}, 'dynamic_tool', 'completed', ${updatedAt},
        ${JSON.stringify({ completedAt: updatedAt, ...payload })})`;
    yield* toolItem("ti-claude-read", 1, "2026-12-25T01:00:00.000Z", {
      toolName: "mcp__t3-code__t3_thread_read",
      input: { threadId: "t-claude-read" },
    });
    yield* toolItem("ti-gemini-read", 2, "2026-12-25T01:01:00.000Z", {
      toolName: "t3-code.t3_thread_read",
      input: { threadId: "t-gemini-read" },
    });
    yield* toolItem("ti-gemini-wait", 3, "2026-12-25T01:02:00.000Z", {
      toolName: "t3-code.t3_thread_wait",
      input: { threadId: "t-gemini-wait" },
      output: JSON.stringify({ threadId: "t-gemini-wait", status: "completed", timedOut: false }),
    });
    yield* toolItem("ti-codex-wait", 4, "2026-12-25T01:03:00.000Z", {
      toolName: "t3-code-direct.t3_thread_wait",
      input: { threadId: "t-codex-wait" },
      output: { threadId: "t-codex-wait", status: "completed", timedOut: false },
    });
    // alsoWaitFor: waited on t-primary + t-sibling, t-sibling returned -> only t-sibling is read!
    yield* toolItem("ti-claude-alsowait", 5, "2026-12-25T01:04:00.000Z", {
      toolName: "mcp__t3-code__t3_thread_wait",
      input: { threadId: "t-primary", alsoWaitFor: [{ threadId: "t-sibling" }] },
      output: {
        content: JSON.stringify({ threadId: "t-sibling", status: "completed", timedOut: false }),
      },
    });
    // Timed-out Claude wait (escaped JSON inside output.content) MUST NOT count as read!
    yield* toolItem("ti-claude-timeout", 6, "2026-12-25T01:05:00.000Z", {
      toolName: "mcp__t3-code__t3_thread_wait",
      input: { threadId: "t-timed-out" },
      output: {
        content: JSON.stringify({ threadId: "t-timed-out", status: "running", timedOut: true }),
      },
    });
    const readsWithWait = yield* store.getHubLastReadAt(HUB, {
      since: "2026-12-25T00:00:00.000Z",
      includeWait: true,
    });
    assert.equal(readsWithWait.size, 0);
    assert.isUndefined(readsWithWait.get("t-primary"));
    assert.isUndefined(readsWithWait.get("t-timed-out"));
  }).pipe(Effect.provide(layerStore)),
);
it.effect(
  "binds the result to an order, its server wake and explicit continuations, never a later direct chat",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const hub = ThreadId.make("hub");
      const line = ThreadId.make("line");
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json)
 VALUES(${line},'p','Branch','codex','full-access','default','2026','2026','{}')`;
      const read = store.getHubAssignments({ hubId: hub, branches: [line] });
      const turn = (index: number, msg: string, data: object, extra: object = {}) =>
        Effect.gen(function* () {
          const dt = DateTime.formatIso(at(index * 1000));
          const id = "r" + index;
          yield* sql`INSERT INTO orchestration_v2_projection_messages (message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
 VALUES (${msg},${line},${id},'user',0,${dt},${dt},${JSON.stringify(data)})`;
          yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
 VALUES(${id},${line},${index},'codex','completed',${dt},${dt},${JSON.stringify({ userMessageId: msg, completedAt: dt, ...extra })})`;
        });
      const user = { createdBy: "user", creationSource: "web" };
      const server = { createdBy: "agent", creationSource: "server" };
      const controller = { createdBy: "agent", creationSource: "mcp", senderThreadId: hub };
      yield* turn(1, "order", controller);
      yield* turn(2, "direct", user);
      assert.equal((yield* read)[0]?.result?.id, "r1");
      yield* turn(3, reportMessageId([reportKey("news")]), {
        ...server,
        notification: { hubSourceRunId: "r1" },
      });
      assert.equal((yield* read)[0]?.result?.id, "r3");
      yield* turn(4, "direct-again", user);
      yield* turn(5, "message:restart-continuation:r4", server, {
        restartContinuationOfRunId: "r4",
      });
      assert.equal((yield* read)[0]?.result?.id, "r3");
      yield* turn(6, "schedule", server);
      yield* turn(7, "unrelated", { ...controller, senderThreadId: "other" });
      assert.equal((yield* read)[0]?.result?.id, "r3");
      // A child launched during a separate direct conversation has no link to the older order.
      yield* turn(8, "second", controller);
      yield* turn(9, "message:restart-continuation:r8", server, {
        restartContinuationOfRunId: "r8",
      });
      yield* turn(10, "limit-resume:test", server, { usageLimitContinuationOfRunId: "r9" });
      yield* turn(11, "private-task", user);
      yield* turn(12, reportMessageId([reportKey("private")]), {
        ...server,
        notification: { hubSourceRunId: "r11" },
      });
      assert.equal((yield* read)[1]?.result?.id, "r10");
      yield* turn(13, reportMessageId([reportKey("not-provable")]), server);
      assert.equal((yield* read)[1]?.result?.id, "r10");
      yield* turn(14, reportMessageId([reportKey("delayed")]), {
        ...server,
        notification: { hubSourceRunId: "r3" },
      });
      assert.equal((yield* read)[0]?.result?.id, "r14");
      yield* turn(15, reportMessageId([reportKey("unknown")]), {
        ...server,
        notification: { hubSourceRunId: null },
      });
      assert.deepEqual(
        (yield* read).map((x) => [x.run?.id, x.result?.id, x.newest]),
        [
          [RunId.make("r1"), RunId.make("r14"), false],
          [RunId.make("r8"), RunId.make("r10"), true],
        ],
      );
    }).pipe(Effect.provide(layerStore)),
);
