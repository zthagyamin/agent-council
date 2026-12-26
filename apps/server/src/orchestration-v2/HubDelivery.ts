import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import { reportKey, reportedKeys } from "./hub.ts";

// This matches the V4 branch key. It must not change when the order becomes historical.
export const completionKey = (messageId: string, runId: string) =>
  reportKey(`${reportKey(messageId)}:done:${runId}`);

export interface DeliveryTarget {
  readonly owner: string;
  readonly thread: string;
  readonly run: string;
  readonly revision: string;
  readonly completedAt: string;
}

interface ReadProof {
  readonly thread: string;
  readonly run: string;
  readonly revision?: string | undefined;
  readonly message: string;
  readonly item?: string | undefined;
  readonly text: string;
  readonly offset?: number;
  readonly more?: boolean;
  readonly at: string;
}

function obj(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

// Providers persist either the structured response, a JSON string, or MCP text blocks.
// A clipped or malformed body is not a receipt. Never search for id substrings in user text.
function unwrap(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (depth > 5) return;
  if (typeof value === "string") {
    try {
      return unwrap(JSON.parse(value), depth + 1);
    } catch {
      return;
    }
  }
  if (Array.isArray(value)) {
    for (const block of value) {
      const v = unwrap(obj(block)?.text, depth + 1);
      if (v) return v;
    }
    return;
  }
  const record = obj(value);
  if (!record || record.isError === true) return;
  if (record.threadId !== undefined || record.items !== undefined) return record;
  return unwrap(record.structuredContent ?? record.content, depth + 1);
}

const locations = new WeakMap<
  SqlClient.SqlClient,
  Map<string, { row: number; at: string; bytes: number; runs: readonly string[] }>
>();

interface RawTool {
  readonly tool: string;
  readonly args: string | null;
  readonly body: string | null;
  readonly at: string;
}

function proofs(row: RawTool, includeWait: boolean): ReadProof[] {
  const args = unwrapArgs(row.args);
  const proxy = row.tool === "call_mcp_tool";
  const name = proxy ? args?.ToolName : row.tool;
  const input = proxy ? unwrapArgs(args?.Arguments) : args;
  if (typeof name !== "string" || !input || typeof input.threadId !== "string" || !row.body)
    return [];
  const wait = /(?:^|[_.])t3_thread_wait$/.test(name);
  if (wait ? !includeWait : !/(?:^|[_.])t3_thread_read$/.test(name)) return [];
  const page = unwrap(row.body);
  if (!page || page.undelivered || page.pendingApproval || page.timedOut) return [];
  if (wait) {
    const reply = obj(page.peerReply);
    if (
      page.status !== "completed" ||
      page.timedOut !== false ||
      !reply ||
      typeof page.threadId !== "string" ||
      typeof page.runId !== "string" ||
      typeof reply.revision !== "string" ||
      !reply.revision ||
      typeof reply.messageId !== "string" ||
      typeof reply.text !== "string" ||
      !reply.text.trim()
    )
      return [];
    const targets = [
      input,
      ...(Array.isArray(input.alsoWaitFor) ? input.alsoWaitFor.map(obj) : []),
    ];
    if (!targets.some((t) => t && t.threadId === page.threadId && t.runId === page.runId))
      return [];
    return [
      {
        thread: page.threadId,
        run: page.runId,
        message: reply.messageId,
        revision: reply.revision,
        text: reply.text,
        at: row.at,
      },
    ];
  }
  const thread = obj(page.thread);
  if (
    thread?.threadId !== input.threadId ||
    !Array.isArray(page.items) ||
    typeof (input.textOffset ?? 0) !== "number"
  )
    return [];
  const offset = typeof input.textOffset === "number" ? input.textOffset : 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || (offset > 0 && !input.itemId)) return [];
  const results: ReadProof[] = [];
  for (const raw of page.items) {
    const item = obj(raw);
    if (
      !item ||
      item.type !== "assistant_message" ||
      item.visibility !== "local" ||
      item.sourceThreadId !== input.threadId ||
      item.status !== "completed" ||
      item.createdBy !== "agent" ||
      item.intermediate ||
      typeof item.textTruncated !== "boolean" ||
      (input.itemId !== undefined && item.itemId !== input.itemId) ||
      typeof item.runId !== "string" ||
      typeof item.itemId !== "string" ||
      typeof item.messageId !== "string" ||
      typeof item.text !== "string" ||
      !item.text.length ||
      (item.textTruncated
        ? item.nextTextOffset !== offset + item.text.length
        : item.nextTextOffset != null)
    )
      continue;
    const run = Array.isArray(page.recentRuns)
      ? obj(page.recentRuns.find((r) => obj(r)?.runId === item.runId))
      : undefined;
    if (run && run.status !== "completed") continue;
    const revision =
      obj(run?.delivery)?.revision ??
      (thread.latestRunId === item.runId ? obj(thread.delivery)?.revision : undefined);
    if (input.expectedRevision != null && revision != null && input.expectedRevision !== revision)
      continue;
    const requested = input.expectedRevision ?? revision;
    if (requested != null && typeof requested !== "string") continue;
    results.push({
      thread: input.threadId,
      run: item.runId,
      message: item.messageId,
      item: item.itemId,
      revision: typeof requested === "string" ? requested : undefined,
      text: item.text,
      offset,
      more: item.textTruncated,
      at: row.at,
    });
  }
  return results;
}

function unwrapArgs(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "string") return obj(value);
  try {
    return obj(JSON.parse(value));
  } catch {
    return;
  }
}

interface Answer {
  readonly run: string;
  readonly thread: string;
  readonly ended: string;
  readonly revision: string | null;
  readonly item: string;
  readonly message: string | null;
  readonly text: string | null;
}

// Only the last substantive item of a completed run can prove delivery. Do not read
// large tool logs; look up the final item through the per-run ordinal index.
const finalAnswers = Effect.fn("delivery.finalAnswers")(function* (
  sql: SqlClient.SqlClient,
  runs: readonly string[],
  withText: boolean,
) {
  const answers = new Map<string, Answer>();
  for (let page = 0; page < runs.length; page += 200) {
    const rows = yield* sql<Answer>`SELECT r.run_id run,r.thread_id thread,r.completed_at ended,
    coalesce(json_extract(r.payload_json,'$.deliverySnapshot.revision'),json_extract(r.payload_json,'$.userMessageId')) revision,
    a.turn_item_id item,json_extract(a.payload_json,'$.messageId') message,
    ${withText ? sql`json_extract(a.payload_json,'$.text')` : sql`NULL`} text
    FROM orchestration_v2_projection_runs r JOIN orchestration_v2_projection_turn_items a ON a.rowid=(
      SELECT i.rowid FROM orchestration_v2_projection_turn_items i
      WHERE i.run_id=r.run_id AND i.thread_id=r.thread_id AND i.type IN
      ('assistant_message','user_message','dynamic_tool','command_execution','web_search','file_search','file_change','subagent')
      ORDER BY i.ordinal DESC LIMIT 1)
    WHERE ${sql.in("r.run_id", runs.slice(page, page + 200))} AND r.status='completed' AND r.completed_at IS NOT NULL
      AND a.type='assistant_message' AND a.status='completed' AND json_valid(a.payload_json)
      AND coalesce(json_extract(a.payload_json,'$.phase'),'') IN ('','final_answer')
      AND coalesce(json_extract(a.payload_json,'$.streaming'),0)=0
      AND length(trim(json_extract(a.payload_json,'$.text'),char(9,10,13,32)))>0`;
    for (const a of rows) answers.set(a.run, a);
  }
  return answers;
});

export interface ReadOptions {
  readonly targetIds?: readonly string[] | undefined;
  readonly runIds?: readonly string[] | undefined;
  readonly since?: string | undefined;
  readonly includeWait?: boolean | undefined;
  readonly completedOwnerOnly?: boolean | undefined;
}

/** Keys are run ids, never thread ids. A successful status probe does not read an answer. */
export const readManualDeliveries = Effect.fn("delivery.readManualDeliveries")(function* (
  sql: SqlClient.SqlClient,
  owner: string,
  options: ReadOptions = {},
) {
  const confirmed = new Map<string, string>();
  if (!owner || options.targetIds?.length === 0 || options.runIds?.length === 0) return confirmed;
  const targets = options.targetIds ? new Set(options.targetIds) : undefined;
  const runs = options.runIds ? new Set(options.runIds) : undefined;
  // Index only potential result ids, never answers or trust decisions. Re-read the
  // actual tool and final answer every time a positive candidate would be used.
  let index = locations.get(sql);
  if (!index) {
    index = new Map();
    locations.set(sql, index);
  }
  const meta = yield* sql<{ id: string; row: number; at: string; bytes: number }>`
 SELECT t.turn_item_id id,t.rowid row,t.updated_at at,octet_length(t.payload_json) bytes
 FROM orchestration_v2_projection_turn_items t
 WHERE t.thread_id=${owner} AND t.type='dynamic_tool' AND t.status='completed'
  ${options.since ? sql`AND t.updated_at>=${options.since}` : sql``}
  AND octet_length(t.payload_json)<=1048576`;
  const ids: number[] = [];
  for (const row of meta) {
    const last = index.get(row.id);
    if (
      last &&
      last.at === row.at &&
      last.bytes === row.bytes &&
      last.row === row.row &&
      !last.runs.some((r) => !runs || runs.has(r))
    )
      continue;
    ids.push(row.row);
  }
  const found: ReadProof[] = [];
  for (let page = 0; page < ids.length; page += 200) {
    const rows = yield* sql<
      RawTool & { id: string; row: number; bytes: number; receiving: number }
    >`
 SELECT t.turn_item_id id,t.rowid row,t.updated_at at,octet_length(t.payload_json) bytes,
        json_extract(t.payload_json,'$.toolName') tool,json_extract(t.payload_json,'$.input') args,
        CASE WHEN json_extract(t.payload_json,'$.toolName') GLOB '*t3_thread_read'
           OR json_extract(t.payload_json,'$.toolName') GLOB '*t3_thread_wait'
           OR json_extract(t.payload_json,'$.toolName')='call_mcp_tool'
           THEN json_extract(t.payload_json,'$.output') END body,
        ${options.completedOwnerOnly ? sql`EXISTS(SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.run_id=t.run_id AND r.thread_id=t.thread_id AND r.status='completed')` : sql`1`} receiving
 FROM orchestration_v2_projection_turn_items t
 WHERE ${sql.in("t.rowid", ids.slice(page, page + 200))} AND t.thread_id=${owner}
 AND t.type='dynamic_tool' AND t.status='completed' AND octet_length(t.payload_json)<=1048576 AND json_valid(t.payload_json)`;
    for (const row of rows) {
      const candidates = proofs(row, true);
      if (index.size >= 20000) index.clear();
      index.set(row.id, {
        row: row.row,
        at: row.at,
        bytes: row.bytes,
        runs: candidates.map((x) => x.run),
      });
      if (!row.receiving) continue;
      for (const candidate of candidates) {
        if (
          (options.includeWait || candidate.item) &&
          (!targets || targets.has(candidate.thread)) &&
          (!runs || runs.has(candidate.run))
        )
          found.push(candidate);
      }
    }
    yield* Effect.yieldNow;
  }
  const final = yield* finalAnswers(sql, [...new Set(found.map((p) => p.run))], true);
  // Each range is compared with the canonical UTF-16 slice. Out-of-order
  // pages and overlaps are fine, gaps and proofs from another revision are not.
  const covered = new Map<string, number>();
  for (const p of found.sort((a, b) => (a.offset ?? 0) - (b.offset ?? 0))) {
    const a = final.get(p.run);
    const start = p.offset ?? 0,
      end = start + p.text.length;
    if (
      !a ||
      a.thread !== p.thread ||
      !a.message ||
      a.message !== p.message ||
      (p.item && p.item !== a.item) ||
      (p.revision && p.revision !== a.revision) ||
      !a.text ||
      start > (covered.get(p.run) ?? 0) ||
      p.text !== a.text.slice(start, end) ||
      (p.more ?? false) !== end < a.text.length ||
      !(Date.parse(p.at) >= Date.parse(a.ended))
    )
      continue;
    covered.set(p.run, Math.max(end, covered.get(p.run) ?? 0));
    if (end === a.text.length && (confirmed.get(p.run) ?? "") < p.at) confirmed.set(p.run, p.at);
  }
  return confirmed;
});

/** Lifecycle requires a successful receiving run as well as an actual final result. */
export const readDeliveredRuns = Effect.fn("delivery.readDeliveredRuns")(function* (
  sql: SqlClient.SqlClient,
  pairs: ReadonlyArray<DeliveryTarget>,
) {
  const delivered = new Set<string>();
  if (!pairs.length) return delivered;
  const reports = yield* sql<{ owner: string; receipt: string; at: string }>`
 SELECT m.thread_id owner,m.message_id receipt,m.created_at at
 FROM orchestration_v2_projection_messages m JOIN orchestration_v2_projection_runs r
 ON r.thread_id=m.thread_id AND r.run_id=m.run_id
 WHERE m.message_id GLOB 'message:hub-report:*' AND m.role='user'
 AND json_extract(m.payload_json,'$.creationSource')='server'
 AND json_extract(m.payload_json,'$.createdBy')='agent'
 AND r.status='completed'`;
  const indexed = new Map<string, number>();
  for (const m of reports)
    for (const k of reportedKeys([m.receipt])) indexed.set(m.owner + ":" + k, Date.parse(m.at));
  const final = yield* finalAnswers(sql, [...new Set(pairs.map((p) => p.run))], false);
  const byOwner = new Map<string, DeliveryTarget[]>();
  for (const p of pairs) {
    const a = final.get(p.run);
    if (
      !a ||
      !p.revision ||
      a.thread !== p.thread ||
      a.revision !== p.revision ||
      Date.parse(a.ended) !== Date.parse(p.completedAt)
    )
      continue;
    if (
      [completionKey(p.revision, p.run), reportKey(p.revision)].some(
        (k) => (indexed.get(p.owner + ":" + k) ?? 0) >= Date.parse(a.ended),
      )
    ) {
      delivered.add(p.run);
      continue;
    }
    const group = byOwner.get(p.owner) ?? [];
    group.push(p);
    byOwner.set(p.owner, group);
  }
  for (const [owner, group] of byOwner) {
    const reads = yield* readManualDeliveries(sql, owner, {
      includeWait: true,
      completedOwnerOnly: true,
      since: group.reduce((t, p) => (p.completedAt < t ? p.completedAt : t), group[0]!.completedAt),
      targetIds: group.map((p) => p.thread),
      runIds: group.map((p) => p.run),
    });
    for (const id of reads.keys()) delivered.add(id);
  }
  return delivered as ReadonlySet<string>;
});
