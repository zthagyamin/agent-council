import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";

import * as ServerSettings from "../serverSettings.ts";
import {
  MAX_MEDIA_RECOVERY_CHAIN,
  MEDIA_BUDGET_RECOVERY_MESSAGE_PREFIX,
  MEDIA_BUDGET_RECOVERY_PROMPT,
  MEDIA_RECOVERY_WINDOW_MS,
  evaluateMediaBudgetRecovery,
  make,
  type MediaBudgetRecoveryRecords,
} from "./MediaBudgetRecoveryService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

const NOW_MS = Date.parse("2026-12-20T04:00:00.000Z");
const at = (offsetMs = 0) => DateTime.makeUnsafe(NOW_MS + offsetMs);
const threadId = ThreadId.make("media-thread");
const projectId = ProjectId.make("project-media");
const instanceId = ProviderInstanceId.make("antigravity");
const providerThreadId = ProviderThreadId.make("pt-media");
const modelSelection = { instanceId, model: "gemini-pro-orchestrator-neon" };

function makeRun(overrides: Partial<OrchestrationV2Run> = {}): OrchestrationV2Run {
  const id = overrides.id ?? RunId.make("run-1");
  return {
    id,
    threadId,
    ordinal: 1,
    providerInstanceId: instanceId,
    modelSelection,
    userMessageId: MessageId.make(`user-${id}`),
    rootNodeId: NodeId.make(`node-${id}`),
    providerThreadId,
    activeAttemptId: RunAttemptId.make(`attempt-${id}`),
    status: "failed",
    requestedAt: at(-60_000),
    startedAt: at(-55_000),
    completedAt: at(-1_000),
    checkpointId: null,
    contextHandoffId: null,
    ...overrides,
  };
}

function makeErrorItem(
  run: OrchestrationV2Run,
  code = "INLINE_MEDIA_BUDGET_EXCEEDED",
): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(`error-${run.id}`),
    threadId,
    runId: run.id,
    nodeId: run.rootNodeId,
    providerThreadId: run.providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: run.ordinal * 100 + 1,
    status: "completed",
    title: "Provider error",
    startedAt: at(-1_000),
    completedAt: at(-1_000),
    updatedAt: at(-1_000),
    type: "error",
    failure: {
      class: "provider_error",
      code,
      message: "Antigravity's saved conversation exceeded the 24 MiB inline media limit.",
      retryable: true,
    },
  };
}

function makeProviderThread(
  overrides: Partial<OrchestrationV2ProviderThread> = {},
): OrchestrationV2ProviderThread {
  return {
    id: providerThreadId,
    driver: ProviderDriverKind.make("antigravity"),
    providerInstanceId: instanceId,
    providerSessionId: ProviderSessionId.make("ps-media"),
    appThreadId: threadId,
    ownerNodeId: null,
    firstRunOrdinal: 1,
    lastRunOrdinal: 1,
    handoffIds: [],
    forkedFrom: null,
    nativeConversationHeadRef: null,
    nativeThreadRef: {
      driver: ProviderDriverKind.make("antigravity"),
      nativeId: "d56d6a07-7aa8-4075-81d8-966004393d02",
      strength: "strong",
    },
    status: "error",
    createdAt: at(-60_000),
    updatedAt: at(-1_000),
    ...overrides,
  };
}

function makeRecords(overrides: Partial<MediaBudgetRecoveryRecords> = {}): MediaBudgetRecoveryRecords {
  const run = makeRun();
  return {
    thread: {
      id: threadId,
      projectId,
      title: "Media thread",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: at(-120_000),
      updatedAt: at(-1_000),
      archivedAt: null,
      deletedAt: null,
      settledOverride: null,
      settledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      lastVisitedAt: at(-1_000),
      titleRegeneration: null,
      titleRenamed: false,
      pullRequests: [],
    },
    runs: [run],
    messages: [],
    providerThreads: [makeProviderThread()],
    runtimeRequests: [],
    turnItems: [makeErrorItem(run)],
    ...overrides,
  };
}

function makeOpenSubagent(
  run: OrchestrationV2Run,
  overrides: Partial<Extract<OrchestrationV2TurnItem, { type: "subagent" }>> = {},
): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(`sub-${run.id}`),
    threadId,
    runId: run.id,
    nodeId: run.rootNodeId,
    providerThreadId: run.providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: run.ordinal * 100 + 2,
    status: "running",
    title: "Background subagent",
    startedAt: at(-10_000),
    completedAt: null,
    updatedAt: at(-1_000),
    type: "subagent",
    subagentId: NodeId.make(`subagent-${run.id}`),
    origin: "provider_native",
    driver: ProviderDriverKind.make("antigravity"),
    providerInstanceId: instanceId,
    childThreadId: null,
    prompt: "Inspect shot",
    result: null,
    ...overrides,
  };
}

describe("evaluateMediaBudgetRecovery", () => {
  it("recovers an overflowed Antigravity run with a deterministic message and media guidance", () => {
    const records = makeRecords();
    const decision = evaluateMediaBudgetRecovery(records, RunId.make("run-1"), NOW_MS);
    expect(decision.action).toBe("recover");
    if (decision.action !== "recover") return;
    expect(decision.messageId).toBe(MessageId.make(`${MEDIA_BUDGET_RECOVERY_MESSAGE_PREFIX}run-1`));
    expect(decision.commandId).toBe("command:media-budget-recovery:run-1");
    expect(decision.text).toBe(MEDIA_BUDGET_RECOVERY_PROMPT);
    expect(decision.text).toContain("MP3");
  });

  it("skips unrelated failures, stopped runs, pending requests, secrets, delegated, and closed threads", () => {
    const run = makeRun();
    expect(
      evaluateMediaBudgetRecovery(
        makeRecords({ turnItems: [makeErrorItem(run, "QUOTA_EXHAUSTED")] }),
        run.id,
        NOW_MS,
      ).action,
    ).toBe("skip");

    expect(
      evaluateMediaBudgetRecovery(
        makeRecords({
          turnItems: [
            makeErrorItem(run),
            {
              id: TurnItemId.make("stop-1"),
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 103,
              status: "completed",
              title: "Stop",
              startedAt: at(-500),
              completedAt: at(-500),
              updatedAt: at(-500),
              type: "run_interrupt_request",
              message: "Stop",
            } satisfies Extract<OrchestrationV2TurnItem, { type: "run_interrupt_request" }>,
          ],
        }),
        run.id,
        NOW_MS,
      ).action,
    ).toBe("skip");

    expect(
      evaluateMediaBudgetRecovery(
        makeRecords({
          runtimeRequests: [
            {
              id: RuntimeRequestId.make("req-1"),
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId,
              providerTurnId: null,
              nativeRequestRef: null,
              kind: "permission",
              status: "pending",
              responseCapability: { type: "rpc" },
              createdAt: at(-1_000),
              resolvedAt: null,
              updatedAt: at(-1_000),
            } as unknown as OrchestrationV2RuntimeRequest,
          ],
        }),
        run.id,
        NOW_MS,
      ).action,
    ).toBe("skip");

    expect(
      evaluateMediaBudgetRecovery(
        makeRecords({
          turnItems: [
            makeErrorItem(run),
            {
              id: TurnItemId.make("secret-1"),
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 104,
              status: "waiting",
              title: "Secret",
              startedAt: at(-500),
              completedAt: null,
              updatedAt: at(-500),
              type: "secret_request",
              secretStatus: "pending",
            } as unknown as OrchestrationV2TurnItem,
          ],
        }),
        run.id,
        NOW_MS,
      ).action,
    ).toBe("skip");

    const base = makeRecords();
    expect(
      evaluateMediaBudgetRecovery(
        makeRecords({ thread: { ...base.thread, archivedAt: at(-100) } }),
        run.id,
        NOW_MS,
      ).action,
    ).toBe("skip");
    expect(
      evaluateMediaBudgetRecovery(
        makeRecords({ thread: { ...base.thread, settledOverride: "settled" } }),
        run.id,
        NOW_MS,
      ).action,
    ).toBe("skip");
    expect(
      evaluateMediaBudgetRecovery(
        makeRecords({ thread: { ...base.thread, snoozedUntil: at(60_000) } }),
        run.id,
        NOW_MS,
      ).action,
    ).toBe("skip");

    const delegated = makeRun({ delegatedTaskId: NodeId.make("delegated-task") });
    expect(
      evaluateMediaBudgetRecovery(
        makeRecords({ runs: [delegated], turnItems: [makeErrorItem(delegated)] }),
        delegated.id,
        NOW_MS,
      ).action,
    ).toBe("skip");

    const newer = makeRun({ id: RunId.make("run-2"), ordinal: 2, status: "running" });
    expect(
      evaluateMediaBudgetRecovery(
        makeRecords({ runs: [run, newer], turnItems: [makeErrorItem(run)] }),
        run.id,
        NOW_MS,
      ).action,
    ).toBe("skip");

    expect(
      evaluateMediaBudgetRecovery(
        makeRecords({
          messages: [
            {
              id: MessageId.make(`${MEDIA_BUDGET_RECOVERY_MESSAGE_PREFIX}${run.id}`),
              threadId,
              runId: null,
              nodeId: null,
              role: "user",
              text: MEDIA_BUDGET_RECOVERY_PROMPT,
              attachments: [],
              streaming: false,
              createdAt: at(-100),
              updatedAt: at(-100),
              createdBy: "agent",
              creationSource: "server",
            } satisfies OrchestrationV2ConversationMessage,
          ],
        }),
        run.id,
        NOW_MS,
      ).action,
    ).toBe("skip");
  });

  it("caps consecutive recoveries at MAX_MEDIA_RECOVERY_CHAIN and resets on user input", () => {
    const r1 = makeRun({
      id: RunId.make("run-1"),
      ordinal: 1,
      requestedAt: at(-10_000),
      completedAt: at(-9_000),
      userMessageId: MessageId.make("user-1"),
    });
    const r2 = makeRun({
      id: RunId.make("run-2"),
      ordinal: 2,
      requestedAt: at(-8_000),
      completedAt: at(-7_000),
      userMessageId: MessageId.make(`${MEDIA_BUDGET_RECOVERY_MESSAGE_PREFIX}run-1`),
    });
    const r3 = makeRun({
      id: RunId.make("run-3"),
      ordinal: 3,
      requestedAt: at(-6_000),
      completedAt: at(-5_000),
      userMessageId: MessageId.make(`${MEDIA_BUDGET_RECOVERY_MESSAGE_PREFIX}run-2`),
    });
    expect(MAX_MEDIA_RECOVERY_CHAIN).toBe(2);
    expect(
      evaluateMediaBudgetRecovery(
        makeRecords({ runs: [r1, r2], turnItems: [makeErrorItem(r2)] }),
        r2.id,
        NOW_MS,
      ).action,
    ).toBe("recover");
    expect(
      evaluateMediaBudgetRecovery(
        makeRecords({ runs: [r1, r2, r3], turnItems: [makeErrorItem(r3)] }),
        r3.id,
        NOW_MS,
      ),
    ).toEqual({ action: "skip", reason: "loop_limit" });

    // Intervening user turn resets the consecutive recovery chain.
    const r4 = makeRun({
      id: RunId.make("run-4"),
      ordinal: 4,
      requestedAt: at(-4_000),
      completedAt: at(-3_000),
      userMessageId: MessageId.make("user-4"),
    });
    expect(
      evaluateMediaBudgetRecovery(
        makeRecords({ runs: [r1, r2, r3, r4], turnItems: [makeErrorItem(r4)] }),
        r4.id,
        NOW_MS,
      ).action,
    ).toBe("recover");

    // Recoveries older than the window do not trip the cap.
    const stale2 = makeRun({
      ...r2,
      requestedAt: at(-MEDIA_RECOVERY_WINDOW_MS - 60_000),
    });
    expect(
      evaluateMediaBudgetRecovery(
        makeRecords({ runs: [r1, stale2, r3], turnItems: [makeErrorItem(r3)] }),
        r3.id,
        NOW_MS,
      ).action,
    ).toBe("recover");
  });

  it("waits for surviving native background work before rotating", () => {
    const run = makeRun();
    expect(
      evaluateMediaBudgetRecovery(
        makeRecords({ turnItems: [makeErrorItem(run), makeOpenSubagent(run)] }),
        run.id,
        NOW_MS,
      ).action,
    ).toBe("wait_for_drain");

    expect(
      evaluateMediaBudgetRecovery(
        makeRecords({
          turnItems: [
            makeErrorItem(run),
            makeOpenSubagent(run, {
              origin: "app_owned",
              childThreadId: ThreadId.make("child-thread"),
            }),
          ],
        }),
        run.id,
        NOW_MS,
      ).action,
    ).toBe("recover");

    expect(
      evaluateMediaBudgetRecovery(
        makeRecords({
          providerThreads: [
            makeProviderThread({
              pendingBackgroundTasks: [
                {
                  taskId: "task-1",
                  kind: "command",
                  description: "ffmpeg encode",
                },
              ],
            }),
          ],
        }),
        run.id,
        NOW_MS,
      ).action,
    ).toBe("wait_for_drain");
  });
});

describe("MediaBudgetRecoveryService", () => {
  it.effect("waits for open background items to finish, then dispatches recovery", () =>
    Effect.gen(function* () {
      const run = makeRun();
      const errorItem = makeErrorItem(run);
      const openSubagent = makeOpenSubagent(run);
      const completedSubagent = { ...openSubagent, status: "completed" as const, completedAt: at() };
      let subagentSettled = false;
      const dispatched: Array<string> = [];
      let spansDone = 0;
      const firstDone = yield* Deferred.make<void>();
      const secondDone = yield* Deferred.make<void>();
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (...args) => {
            end(...args);
            if (span.name === "MediaBudgetRecoveryService.recoverIfNeeded") {
              spansDone += 1;
              if (spansDone === 1) Deferred.doneUnsafe(firstDone, Effect.void);
              if (spansDone === 2) Deferred.doneUnsafe(secondDone, Effect.void);
            }
          };
          return span;
        },
      });
      const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
        {
          id: EventId.make("evt-failed"),
          type: "run.updated",
          threadId,
          runId: run.id,
          providerInstanceId: instanceId,
          occurredAt: at(),
          payload: run,
        },
        {
          id: EventId.make("evt-subagent-done"),
          type: "turn-item.updated",
          threadId,
          runId: run.id,
          providerInstanceId: instanceId,
          occurredAt: at(10),
          payload: completedSubagent,
        },
      ];
      const base = makeRecords();
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.fromIterable(events).pipe(
            Stream.tap((event) =>
              event.id === EventId.make("evt-subagent-done")
                ? Deferred.await(firstDone).pipe(
                    Effect.andThen(
                      Effect.sync(() => {
                        subagentSettled = true;
                      }),
                    ),
                  )
                : Effect.void,
            ),
          ),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch: (command) =>
            Effect.sync(() => {
              if (command.type === "message.dispatch") dispatched.push(command.messageId);
              return { sequence: 1, storedEvents: [] };
            }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThread: () => Effect.succeed(base.thread),
          getThreadRecords: ((_tid, _keys, filter) =>
            Effect.succeed({
              ...base,
              runs: [run],
              messages: [],
              providerThreads: base.providerThreads,
              runtimeRequests: [],
              turnItems:
                filter?.turnItemStatuses !== undefined
                  ? subagentSettled
                    ? []
                    : [openSubagent]
                  : [errorItem],
            })) as ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"],
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            providerInstances: {
              [instanceId]: {
                driver: ProviderDriverKind.make("antigravity"),
                enabled: true,
                config: {},
              },
            },
          }),
        }),
      );
      yield* Effect.gen(function* () {
        const service = yield* make;
        yield* service.start();
        yield* Deferred.await(secondDone);
      }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));
      expect(dispatched).toEqual([`${MEDIA_BUDGET_RECOVERY_MESSAGE_PREFIX}run-1`]);
    }),
  );

  it.effect("ignores non-antigravity and disabled project instances without reading history", () =>
    Effect.gen(function* () {
      const run = makeRun({
        providerInstanceId: ProviderInstanceId.make("codex"),
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6" },
      });
      const base = makeRecords({
        runs: [run],
        turnItems: [makeErrorItem(run)],
      });
      let historyReads = 0;
      let spansDone = 0;
      const done = yield* Deferred.make<void>();
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (...args) => {
            end(...args);
            if (span.name === "MediaBudgetRecoveryService.recoverIfNeeded") {
              spansDone += 1;
              if (spansDone === 2) Deferred.doneUnsafe(done, Effect.void);
            }
          };
          return span;
        },
      });
      let mode: "codex" | "disabled" = "codex";
      const dependencies = Layer.mergeAll(
        Layer.mock(Orchestrator.OrchestratorV2)({
          streamDomainEvents: Stream.fromIterable([
            {
              id: EventId.make("evt-codex"),
              type: "run.updated" as const,
              threadId,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: at(),
              payload: run,
            },
            {
              id: EventId.make("evt-disabled"),
              type: "run.updated" as const,
              threadId,
              runId: run.id,
              providerInstanceId: instanceId,
              occurredAt: at(10),
              payload: { ...run, providerInstanceId: instanceId },
            },
          ]).pipe(
            Stream.tap((event) =>
              Effect.sync(() => {
                mode = event.id === EventId.make("evt-disabled") ? "disabled" : "codex";
              }),
            ),
          ),
        }),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
        }),
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThread: () =>
            Effect.succeed({
              ...base.thread,
              providerInstanceId:
                mode === "codex" ? ProviderInstanceId.make("codex") : instanceId,
            }),
          getThreadRecords: (() =>
            Effect.sync(() => {
              historyReads += 1;
              return base;
            })) as ProjectionStore.ProjectionStoreV2["Service"]["getThreadRecords"],
        }),
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: { [instanceId]: { enabled: false } },
              },
            },
          }),
        }),
      );
      yield* Effect.gen(function* () {
        const service = yield* make;
        yield* service.start();
        yield* Deferred.await(done);
      }).pipe(Effect.provide(dependencies), Effect.withTracer(tracer));
      expect(historyReads).toBe(0);
    }),
  );
});
