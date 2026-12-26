import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import { layerMemory } from "../persistence/Sqlite.ts";
import { reportKey, reportMessageId } from "./hub.ts";
import { readDeliveredRuns, completionKey, readManualDeliveries } from "./HubDelivery.ts";

const pair = {
  owner: "hub",
  thread: "leaf",
  run: "run-1",
  revision: "order-1",
  completedAt: "2026-12-24T06:00:00.000Z",
};
const at = "2026-12-24T06:00:02.000Z";
const finalItem = {
  visibility: "local",
  type: "assistant_message",
  status: "completed",
  sourceThreadId: pair.thread,
  runId: pair.run,
  itemId: "final",
  messageId: "msg",
  text: "final answer",
  textTruncated: false,
  createdBy: "agent",
};
const reply = {
  threadId: pair.thread,
  runId: pair.run,
  status: "completed",
  timedOut: false,
  peerReply: { revision: pair.revision, text: "final answer", messageId: "msg" },
};
const read = {
  thread: { threadId: pair.thread, delivery: { revision: pair.revision } },
  items: [finalItem],
};
const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  for (const [id, thread] of [
    ["reader", "hub"],
    ["run-1", "leaf"],
  ] as const) {
    yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json)
  VALUES (${id},${thread},1,'codex','completed',${pair.completedAt},${pair.completedAt},${JSON.stringify({ userMessageId: pair.revision, deliverySnapshot: { revision: pair.revision } })})`;
  }
  yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json) VALUES('final','leaf','run-1',1,'assistant_message','completed',${pair.completedAt},'{"text":"final answer","messageId":"msg"}')`;
  let ord = 1;
  const add = (toolName: string, input: unknown, output: unknown, when = at) =>
    sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json) VALUES(${"read-" + ord},'hub','reader',${ord++},'dynamic_tool','completed',${when},${JSON.stringify({ toolName, input, output })})`;
  const report = (
    key: string,
  ) => sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json)
 VALUES(${reportMessageId([key])},'hub','reader','user',0,${at},${at},'{"creationSource":"server","createdBy":"agent"}')`;
  return {
    sql,
    add,
    report,
    check: Effect.map(readDeliveredRuns(sql, [pair]), (s) => s.has(pair.run)),
  };
});

it.effect(
  "only acknowledges complete matching reads, not progress, stale text or a different thread",
  () =>
    Effect.gen(function* () {
      const { add, check, sql } = yield* setup;
      const input = { threadId: "leaf" };
      for (const patch of [
        { runId: "wrong" },
        { sourceThreadId: "foreign" },
        { textTruncated: true },
        { intermediate: true },
        { visibility: "inherited" },
        { type: "command_execution" },
        { text: "" },
        { text: "first half" },
        { messageId: "earlier" },
        { status: "running" },
      ]) {
        yield* add("mcp__t3-code__t3_thread_read", input, {
          ...read,
          items: [{ ...finalItem, ...patch }],
        });
      }
      yield* add("t3-code.t3_thread_peek", input, read);
      yield* add("t3-code.t3_thread_read", { ...input, textOffset: 3 }, read);
      yield* add("t3-code.t3_thread_read", { ...input, expectedRevision: "old" }, read);
      yield* add("t3-code.t3_thread_read", input, read, "2026-12-24T05:59:00.000Z");
      yield* add("t3-code.t3_thread_read", { threadId: "other" }, read);
      yield* add("t3-code.t3_thread_read", input, { items: [] });
      assert.isFalse(yield* check);
      yield* add("mcp__t3-code__t3_thread_read", input, { content: JSON.stringify(read) });
      assert.isTrue(yield* check);
      assert.isFalse((yield* readDeliveredRuns(sql, [{ ...pair, revision: "old" }])).has(pair.run));
      yield* sql`UPDATE orchestration_v2_projection_runs SET status='failed' WHERE run_id='reader'`;
      assert.isFalse(yield* check);
    }).pipe(Effect.provide(layerMemory)),
);

it.effect("a wait needs the actual answer and the returned target, even with alsoWaitFor", () =>
  Effect.gen(function* () {
    const { add, check, sql } = yield* setup;
    const input = {
      threadId: "other",
      runId: "other-run",
      alsoWaitFor: [{ threadId: "leaf", runId: pair.run }],
    };
    for (const patch of [
      { timedOut: true },
      { status: "failed" },
      { runId: "wrong" },
      { threadId: "other" },
      { undelivered: "empty" },
      { peerReply: undefined },
      { peerReply: { ...reply.peerReply, revision: "old" } },
      { peerReply: { ...reply.peerReply, messageId: "wrong" } },
    ]) {
      yield* add("t3-code-direct.t3_thread_wait", input, { ...reply, ...patch });
    }
    assert.isFalse(yield* check);
    yield* add("t3-code-direct.t3_thread_wait", input, reply);
    assert.isTrue(yield* check);
    assert.equal(
      (yield* readManualDeliveries(sql, "hub", { includeWait: true })).get(pair.run),
      at,
    );
    assert.equal((yield* readManualDeliveries(sql, "hub", { includeWait: false })).size, 0);
    // Warm the index. Its metadata must never substitute for the still-current evidence.
    yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json=replace(payload_json,'final answer','stale answer') WHERE thread_id='hub'`;
    assert.isFalse(yield* check);
    yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json=replace(payload_json,'stale answer','final answer') WHERE thread_id='hub'`;
    assert.isTrue(yield* check);
    yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE thread_id='hub'`;
    assert.isFalse(yield* check);
  }).pipe(Effect.provide(layerMemory)),
);

it.effect(
  "combines only complete, matching ranges of the final answer, never a gap or a partial read",
  () =>
    Effect.gen(function* () {
      const { add, check, sql } = yield* setup;
      const full = "长".repeat(23000) + "🌲the end";
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json=json_set(payload_json,'$.text',${full}) WHERE turn_item_id='final'`;
      const page = (offset: number, end: number, extra: object = {}) =>
        add(
          "t3_thread_read",
          { threadId: "leaf", itemId: "final", textOffset: offset, expectedRevision: "order-1" },
          {
            ...read,
            items: [
              {
                ...finalItem,
                text: full.slice(offset, end),
                textTruncated: end < full.length,
                nextTextOffset: end < full.length ? end : null,
                ...extra,
              },
            ],
          },
        );
      yield* page(0, 10000);
      yield* page(20000, full.length);
      yield* page(10000, 20000, { text: "a".repeat(10000) });
      yield* page(10000, 20000, { nextTextOffset: 19000 });
      yield* page(10000, 20000, { itemId: "other" });
      assert.isFalse(yield* check);
      yield* page(10000, 20000);
      assert.isTrue(yield* check);
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json=json_set(payload_json,'$.text',${full + "x"}) WHERE turn_item_id='final'`;
      assert.isFalse(yield* check);
    }).pipe(Effect.provide(layerMemory)),
);

it.effect.each(["legacy", "current"])(
  "accepts %s reports only for the corresponding final run",
  (kind) =>
    Effect.gen(function* () {
      const { check, report, sql } = yield* setup;
      yield* report(completionKey("order-1", "run-2"));
      assert.isFalse(yield* check);
      yield* report(
        kind === "legacy" ? reportKey(pair.revision) : completionKey(pair.revision, pair.run),
      );
      assert.isTrue(yield* check);
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET payload_json='{"phase":"commentary","text":"intermediate"}' WHERE turn_item_id='final'`;
      assert.isFalse(yield* check);
    }).pipe(Effect.provide(layerMemory)),
);
