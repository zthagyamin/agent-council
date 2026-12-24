import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  CodexSettings,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as CodexClient from "effect-codex-app-server/client";
import * as CodexError from "effect-codex-app-server/errors";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as ProviderReplayHarness from "../testkit/ProviderReplayHarness.ts";
import * as CodexAdapterV2 from "./CodexAdapterV2.ts";

const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});
const MODEL_SELECTION: ModelSelection = {
  instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
  model: "gpt-5.4",
};
const RUNTIME_POLICY = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});
const isProviderAdapterEventStreamError = Schema.is(
  ProviderAdapter.ProviderAdapterEventStreamError,
);

function makeThreadResult(nativeThreadId: string) {
  return {
    thread: {
      id: nativeThreadId,
      sessionId: nativeThreadId,
      projectId: null,
      forkedFromId: null,
      preview: "",
      ephemeral: false,
      modelProvider: "openai",
      createdAt: 1782622440,
      updatedAt: 1782622440,
      status: { type: "idle" },
      path: `/tmp/${nativeThreadId}.jsonl`,
      cwd: "/workspace",
      cliVersion: "0.144.0",
      source: "vscode",
      threadSource: null,
      agentNickname: null,
      agentRole: null,
      gitInfo: null,
      name: null,
      turns: [],
    },
    model: "gpt-5.4",
    modelProvider: "openai",
    serviceTier: null,
    cwd: "/workspace",
    instructionSources: [],
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
    sandbox: { type: "workspaceWrite", writableRoots: [], networkAccess: false },
    reasoningEffort: "medium",
  };
}

function makeTurn(id: string, status: "inProgress" | "completed") {
  return {
    id,
    items: [],
    itemsView: "notLoaded",
    status,
    error: null,
    startedAt: 1782622440,
    completedAt: status === "completed" ? 1782622450 : null,
    durationMs: null,
  };
}

function makeTurnInput(input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly now: DateTime.Utc;
  readonly attemptId: RunAttemptId;
}): ProviderAdapter.ProviderAdapterV2TurnInput {
  const appThread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: ProjectId.make(`project-${input.threadId}`),
    title: "Memory ceiling drain test",
    providerInstanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
    modelSelection: MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: input.providerThread.id,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: input.threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  return {
    appThread,
    threadId: input.threadId,
    runId: RunId.make(`run-${input.attemptId}`),
    runOrdinal: 1,
    providerTurnOrdinal: 1,
    attemptId: input.attemptId,
    rootNodeId: NodeId.make(`node-${input.attemptId}`),
    providerThread: input.providerThread,
    message: {
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make(`message-${input.attemptId}`),
      text: "check memory drain",
      attachments: [],
    },
    modelSelection: MODEL_SELECTION,
    runtimePolicy: RUNTIME_POLICY,
  };
}

describe("CodexAdapterV2 shared server memory-ceiling draining", () => {
  it.effect(
    "does not retire mid-startTurn or while a sibling RPC is in flight, then retires cleanly once idle",
    () =>
      Effect.gen(function* () {
        const testScope = yield* Scope.Scope;
        const inbound = yield* Queue.unbounded<Uint8Array, Cause.Done>();
        const emit = (frame: unknown) =>
          Queue.offer(inbound, new TextEncoder().encode(JSON.stringify(frame) + "\n"));
        const turnStarted = yield* Deferred.make<void>();
        const turnCompleted = yield* Deferred.make<void>();
        const secondThreadRequested = yield* Deferred.make<void>();
        const releaseSecondThread = yield* Deferred.make<void>();
        let threadStartCount = 0;

        const client = yield* CodexClient.make(
          Stdio.make({
            args: Effect.succeed([]),
            stdin: Stream.fromQueue(inbound),
            stdout: () =>
              Sink.forEach((chunk: string | Uint8Array) =>
                Effect.gen(function* () {
                  const frame = JSON.parse(
                    typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk),
                  ) as { readonly id?: number; readonly method?: string };
                  if (frame.id === undefined || frame.method === undefined) return;
                  if (frame.method === "initialize") {
                    yield* emit({
                      id: frame.id,
                      result: {
                        userAgent: "T3 Code/0.156.1",
                        codexHome: "/tmp/codex-home",
                        platformFamily: "unix",
                        platformOs: "macos",
                      },
                    });
                    return;
                  }
                  if (frame.method === "config/read") {
                    yield* emit({ id: frame.id, result: { config: {}, origins: {} } });
                    return;
                  }
                  if (frame.method === "thread/name/set") {
                    yield* emit({ id: frame.id, result: {} });
                    return;
                  }
                  if (frame.method === "thread/start") {
                    threadStartCount += 1;
                    const nativeThreadId = `native-thread-${threadStartCount}`;
                    if (threadStartCount === 2) {
                      yield* Deferred.succeed(secondThreadRequested, undefined);
                      // Hold thread 2's thread/start RPC open on its own fiber so stdout stays live.
                      yield* Deferred.await(releaseSecondThread).pipe(
                        Effect.andThen(
                          emit({ id: frame.id, result: makeThreadResult(nativeThreadId) }),
                        ),
                        Effect.forkIn(testScope),
                      );
                      return;
                    }
                    yield* emit({ id: frame.id, result: makeThreadResult(nativeThreadId) });
                    return;
                  }
                  if (frame.method === "turn/start") {
                    yield* emit({
                      id: frame.id,
                      result: { turn: makeTurn("native-turn-1", "inProgress") },
                    });
                    return;
                  }
                }),
              ),
            stderr: () => Sink.drain,
          }),
          {},
          Effect.succeed(new CodexError.CodexAppServerProcessExitedError({ code: 0, pid: 101 })),
        );

        const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
          instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
          settings: DEFAULT_CODEX_SETTINGS,
          environment: {},
          clientFactory: { open: () => Effect.succeed(client) },
          // Immediate sample > ceiling during startTurn to verify in-flight guard prevents mid-turn retirement.
          readOwnMemoryBytes: Effect.succeed(2 * 1024 * 1024 * 1024),
          memoryCeilingBytes: 1024 * 1024 * 1024,
          memorySampleMinAgeMs: 0,
          digest: yield* Digest.Digest,
          fileSystem: yield* FileSystem.FileSystem,
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          serverConfig: yield* ProviderReplayHarness.makeReplayServerConfig("memory-drain").pipe(
            Effect.orDie,
          ),
        });

        const thread1Id = ThreadId.make("thread-mem-1");
        const thread2Id = ThreadId.make("thread-mem-2");
        const runtime = yield* adapter.openSession({
          threadId: thread1Id,
          providerSessionId: ProviderSessionId.make("session-mem-drain"),
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
        });

        const events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        const eventReader = yield* runtime.events.pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              events.push(event);
            }).pipe(
              Effect.andThen(
                event.type === "provider_turn.updated" && event.providerTurn.status === "running"
                  ? Deferred.succeed(turnStarted, undefined)
                  : event.type === "turn.terminal"
                    ? Deferred.succeed(turnCompleted, undefined)
                    : Effect.void,
              ),
            ),
          ),
          Effect.forkScoped,
        );

        const providerThread1 = yield* runtime.ensureThread({
          threadId: thread1Id,
          modelSelection: MODEL_SELECTION,
          runtimePolicy: RUNTIME_POLICY,
        });

        // Triggers memory sampling (> 1 GiB ceiling) while turn/start is in flight; must NOT abort startTurn.
        yield* runtime.startTurn(
          makeTurnInput({
            threadId: thread1Id,
            providerThread: providerThread1,
            now: yield* DateTime.now,
            attemptId: RunAttemptId.make("attempt-mem-1"),
          }),
        );

        yield* emit({
          method: "turn/started",
          params: {
            threadId: "native-thread-1",
            turn: makeTurn("native-turn-1", "inProgress"),
          },
        });
        yield* Deferred.await(turnStarted);

        // Start a sibling ensureThread whose RPC remains in flight when turn 1 completes.
        const siblingEnsure = yield* runtime
          .ensureThread({
            threadId: thread2Id,
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(secondThreadRequested);

        // Complete turn 1: shared server must stay alive while siblingEnsure is still in flight.
        yield* emit({
          method: "turn/completed",
          params: {
            threadId: "native-thread-1",
            turn: makeTurn("native-turn-1", "completed"),
          },
        });
        yield* Deferred.await(turnCompleted);
        yield* Effect.yieldNow;
        assert.isUndefined(
          eventReader.pollUnsafe(),
          "shared server must not retire while sibling ensureThread RPC is in flight",
        );

        // Once the sibling RPC finishes, activeTurns === 0 and inFlightOperations === 0 -> retire cleanly.
        yield* Deferred.succeed(releaseSecondThread, undefined);
        const providerThread2 = yield* Fiber.join(siblingEnsure);
        assert.equal(providerThread2.nativeThreadRef?.nativeId, "native-thread-2");

        const readerExit = yield* Fiber.await(eventReader);
        if (!Exit.isFailure(readerExit)) {
          assert.fail("expected shared server event stream to terminate after memory drain");
        }
        const streamErr = Cause.squash(readerExit.cause);
        if (!isProviderAdapterEventStreamError(streamErr)) {
          assert.fail(`expected ProviderAdapterEventStreamError, got ${String(streamErr)}`);
        }
        assert.include(String(streamErr.cause), "exceeded memory ceiling");

        // Subsequent RPCs on the retired shared server are rejected so the manager opens a fresh process.
        const afterRetire = yield* runtime
          .ensureThread({
            threadId: ThreadId.make("thread-mem-3"),
            modelSelection: MODEL_SELECTION,
            runtimePolicy: RUNTIME_POLICY,
          })
          .pipe(Effect.flip);
        assert.include(String(afterRetire.cause), "retired");
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            McpProviderSessions.layer,
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      ),
  );
});
