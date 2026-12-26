import { assert, it } from "@effect/vitest";
import {
  EventId,
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

const layerStore = ProjectionStore.layer.pipe(Layer.provide(SqlitePersistence.layerMemory));
const threadId = ThreadId.make("mcp:launch:peer");
const instanceId = ProviderInstanceId.make("antigravity");

type Step =
  | { readonly ask: string }
  | { readonly say: string; readonly phase?: "commentary" | "final_answer" }
  | { readonly think: string }
  | { readonly tool: "command_execution" | "dynamic_tool"; readonly failed?: true };

const storeSteps = Effect.fn(function* (runId: RunId, steps: ReadonlyArray<Step>) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const ordinal = (yield* store.getRunCount(threadId)) + 1;
  yield* store.apply({
    id: EventId.make(`event:${runId}`),
    type: "run.updated",
    threadId,
    runId,
    occurredAt: now,
    payload: {
      id: runId,
      threadId,
      ordinal,
      providerInstanceId: instanceId,
      modelSelection: { instanceId, model: "test" },
      providerThreadId: null,
      userMessageId: MessageId.make(`message:${runId}`),
      rootNodeId: null,
      activeAttemptId: null,
      status: "completed",
      requestedAt: now,
      startedAt: now,
      completedAt: now,
      checkpointId: null,
      contextHandoffId: null,
    },
  });
  for (const [index, step] of steps.entries()) {
    const base = {
      id: TurnItemId.make(`item:${runId}:${index}`),
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: yield* store.getNextTurnItemOrdinal(threadId),
      status: "tool" in step && step.failed ? ("failed" as const) : ("completed" as const),
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    };
    const messageId = MessageId.make(`message:${runId}:${index}`);
    const payload: OrchestrationV2TurnItem =
      "ask" in step
        ? {
            ...base,
            type: "user_message",
            createdBy: "agent",
            creationSource: "mcp",
            messageId,
            inputIntent: "turn_start",
            text: step.ask,
            attachments: [],
          }
        : "say" in step
          ? {
              ...base,
              type: "assistant_message",
              messageId,
              text: step.say,
              streaming: false,
              ...(step.phase ? { phase: step.phase } : {}),
            }
          : "think" in step
            ? { ...base, type: "reasoning", text: step.think, streaming: false }
            : step.tool === "command_execution"
              ? { ...base, type: "command_execution", input: "python -c 1" }
              : { ...base, type: "dynamic_tool", toolName: "Read", input: {} };
    yield* store.apply({
      id: EventId.make(`event:${base.id}`),
      type: "turn-item.updated",
      threadId,
      runId,
      occurredAt: now,
      payload,
    });
  }
  return yield* store.getRunAnswerState(threadId, runId);
});

const ask = { ask: "Review the plan" };
const read = { tool: "dynamic_tool" } as const;
const refused = { tool: "command_execution", failed: true } as const;

it.effect.each([
  { name: "answers from the brief", steps: [ask, { say: "Fine" }], toolCalls: 0 },
  { name: "answers after its reads", steps: [ask, read, read, { say: "Fine" }], toolCalls: 2 },
  { name: "answers after a refusal", steps: [ask, refused, { say: "Fine" }], toolCalls: 1 },
  // `/compact` and a wake without a message ask for no answer.
  { name: "compacts", steps: [{ ask: " /compact" }], toolCalls: 0 },
  { name: "wakes without a message", steps: [], toolCalls: 0 },
] satisfies ReadonlyArray<{ name: string; steps: ReadonlyArray<Step>; toolCalls: number }>)(
  "does not call a run unanswered when it $name",
  ({ name, steps, toolCalls }) =>
    Effect.gen(function* () {
      assert.deepEqual(yield* storeSteps(RunId.make(`run:${name}`), steps), {
        toolCalls,
        unanswered: false,
      });
    }).pipe(Effect.provide(layerStore)),
);

it.effect.each([
  { name: "says nothing", steps: [ask], toolCalls: 0 },
  {
    name: "only posts a progress update",
    steps: [ask, read, { say: "Starting", phase: "commentary" }],
    toolCalls: 1,
  },
  {
    name: "is steered after an answer",
    steps: [ask, { say: "Done", phase: "final_answer" }, { ask: "Please recheck" }],
    toolCalls: 0,
  },
  { name: "only thinks", steps: [ask, read, { think: "Now compute" }, refused], toolCalls: 2 },
  { name: "sends blank text", steps: [ask, refused, { say: " \r\n\t" }], toolCalls: 1 },
  // A first word with a second slash is a path, not a command.
  {
    name: "says nothing about a file",
    steps: [{ ask: "/data/scores.csv check the totals" }, refused],
    toolCalls: 1,
  },
  {
    name: "stops on a tool call after a progress note",
    steps: [ask, read, { say: "Loading the files…" }, refused],
    toolCalls: 2,
  },
] satisfies ReadonlyArray<{ name: string; steps: ReadonlyArray<Step>; toolCalls: number }>)(
  "calls a run unanswered when it $name",
  ({ name, steps, toolCalls }) =>
    Effect.gen(function* () {
      // An answer in another run of the thread does not count for this one.
      yield* storeSteps(RunId.make("run:earlier"), [ask, { say: "Earlier answer" }]);
      assert.deepEqual(yield* storeSteps(RunId.make(`run:${name}`), steps), {
        toolCalls,
        unanswered: true,
      });
      yield* storeSteps(RunId.make("run:later"), [ask, { say: "Later answer" }]);
      const store = yield* ProjectionStore.ProjectionStoreV2;
      assert.isNull(
        yield* store.getRunAnswerExcerpt({
          threadId,
          runId: RunId.make(`run:${name}`),
          maxChars: 500,
        }),
      );
      assert.isTrue(
        (yield* store.getRunAnswerState(threadId, RunId.make(`run:${name}`))).unanswered,
      );
    }).pipe(Effect.provide(layerStore)),
);
