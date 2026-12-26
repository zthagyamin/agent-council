import { MessageId, type OrchestrationV2RunStatus, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

import { executionLaunchOwner } from "./ExecutionIndex.ts";

export interface HubRun {
  readonly id: RunId;
  readonly status: OrchestrationV2RunStatus;
  readonly completedAt?: string | null | undefined;
}

/** One order a hub gave a chat it runs. Later words into the same run belong to that order. */
export interface HubAssignment {
  readonly threadId: ThreadId;
  readonly messageId: MessageId;
  readonly sentAt: string;
  /** Missing on legacy messages. Null denotes an explicitly unowned dispatch. */
  readonly senderRunId?: RunId | null | undefined;
  /** Branch turns belonging to the order, including wakes and restart continuations. */
  readonly relatedRunIds?: readonly RunId[] | undefined;
  /** The run that took the order, when it is known. */
  readonly run: HubRun | null;
  /** A child report or a recovery turn may supersede the order's original answer. */
  readonly result?: HubRun | null | undefined;
  /** The chat's newest order. An older one can still have an answer the hub never got. */
  readonly newest: boolean;
  /** The chat holds back queued messages until the user releases them. */
  readonly held: boolean;
  /** The reviewer must not see the coordinator's side, so its text is not copied either. */
  readonly blind: boolean;
}

/** Live routing and diagnostics follow the same chain. Only unmarked legacy
 * reports can follow the preceding run. Explicit null belongs to no order. */
export function followHubRun<T>(
  byRun: ReadonlyMap<string, T>,
  previous: T | undefined,
  recovery: string | null,
  wake: boolean,
  source: string | null | undefined,
): T | undefined {
  if (recovery !== null) return byRun.get(recovery);
  if (!wake) return;
  return source === undefined ? previous : source === null ? undefined : byRun.get(source);
}

/**
 * Choose the result by the run's actual opening message or explicit recovery link.
 * A direct user message, scheduled task, or message from another sender is not a result.
 * Keep the last attributable result even when a new order has arrived in the meantime.
 */
const resolveOrderRuns = Effect.fn("hub.resolveOrderRuns")(function* (
  sql: SqlClient.SqlClient,
  assignments: readonly HubAssignment[],
  branches: readonly string[],
) {
  const branchIds = new Set(branches);
  const byRun = new Map<string, HubAssignment>();
  const result = new Map<MessageId, HubRun>();
  const related = new Map<MessageId, RunId[]>();
  const threads = new Set<string>();
  for (const assignment of assignments) {
    const run = assignment.run;
    if (!run) continue;
    byRun.set(run.id, assignment);
    result.set(assignment.messageId, run);
    if (branchIds.has(assignment.threadId)) related.set(assignment.messageId, [run.id]);
    if (
      branchIds.has(assignment.threadId) ||
      ["failed", "interrupted", "cancelled"].includes(run.status)
    )
      threads.add(assignment.threadId);
  }
  const ids = [...threads];
  for (let i = 0; i < ids.length; i += 200) {
    const rows = yield* sql<{
      thread_id: string;
      run_id: string;
      status: OrchestrationV2RunStatus;
      completed_at: string | null;
      source: string | null;
      wake: number;
      attributed: string | null;
      origin: string | null;
    }>`
      SELECT r.thread_id, r.run_id, r.status, r.completed_at,
        json_type(m.payload_json,'$.notification.hubSourceRunId') attributed,
        json_extract(m.payload_json,'$.notification.hubSourceRunId') origin,
        coalesce(json_extract(r.payload_json,'$.restartContinuationOfRunId'),
                 json_extract(r.payload_json,'$.usageLimitContinuationOfRunId'),
                 json_extract(r.payload_json,'$.manualContinuationOfRunId')) source,
        (m.message_id GLOB 'message:hub-report:*' AND m.role='user'
          AND json_extract(m.payload_json,'$.creationSource')='server'
          AND json_extract(m.payload_json,'$.createdBy')='agent') wake
      FROM orchestration_v2_projection_runs r
      LEFT JOIN orchestration_v2_projection_messages m ON m.thread_id=r.thread_id
        AND m.message_id=json_extract(r.payload_json,'$.userMessageId')
        AND m.message_id GLOB 'message:hub-report:*'
      WHERE ${sql.in("r.thread_id", ids.slice(i, i + 200))}
      ORDER BY r.thread_id,r.ordinal`;
    let current: HubAssignment | undefined;
    for (const r of rows) {
      const anchor = byRun.get(r.run_id);
      if (anchor) {
        current = anchor;
        continue;
      }
      const origin = followHubRun(
        byRun,
        current,
        r.source,
        !!r.wake && branchIds.has(r.thread_id),
        r.attributed === null ? undefined : r.origin,
      );
      // Only uninterrupted chains may use the legacy unmarked-wake fallback.
      current = origin?.threadId === r.thread_id ? origin : undefined;
      if (!origin || origin.threadId !== r.thread_id) continue;
      related.get(origin.messageId)?.push(RunId.make(r.run_id));
      byRun.set(r.run_id, origin);
      result.set(origin.messageId, {
        id: RunId.make(r.run_id),
        status: r.status,
        completedAt: r.completed_at,
      });
    }
  }
  return assignments.map((a) => ({
    ...a,
    result: result.get(a.messageId) ?? null,
    ...(related.has(a.messageId) ? { relatedRunIds: related.get(a.messageId) } : {}),
  }));
});

// Ordinary chats opt into wake-ups when they dispatch. After a restart recover
// only the current claimed revision, never all historical orders in the seat.
const spanningRevision = (sql: SqlClient.SqlClient, since: string) => sql`
  CASE WHEN t.archived_at IS NULL AND EXISTS (
    SELECT 1 FROM orchestration_v2_projection_runs live
    WHERE live.run_id=(SELECT last.run_id FROM orchestration_v2_projection_runs last
        WHERE last.thread_id=t.thread_id ORDER BY last.ordinal DESC LIMIT 1)
      AND (live.completed_at>=${since} OR live.status IN ('queued','starting','preparing','running','waiting'))
      AND coalesce(json_extract(live.payload_json,'$.deliverySnapshot.revision'),json_extract(live.payload_json,'$.userMessageId'))
        =json_extract(t.payload_json,'$.deliveryClaim.revision')
  ) THEN json_extract(t.payload_json,'$.deliveryClaim.revision') END`;

/**
 * Ownership is the seat's claim or its first launch, never the run's opening message: a run that
 * resumes after a restart or a usage limit starts from a message T3 wrote.
 */
export const readHubAssignments = Effect.fn("readHubAssignments")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly hubId: ThreadId;
    readonly branches: ReadonlyArray<string>;
    readonly branchSince?: Readonly<Record<string, string>> | undefined;
    readonly adoptedLines?: ReadonlyArray<string> | undefined;
    readonly since?: string | undefined;
    readonly resumeCurrent?: boolean;
  },
) {
  const sinceValues = [
    ...(input.since ? [input.since] : []),
    ...Object.values(input.branchSince ?? {}),
  ];
  const minSince =
    input.since === undefined &&
    input.branches.some((branchId) => input.branchSince?.[branchId] === undefined)
      ? ""
      : sinceValues.length === 0
        ? ""
        : sinceValues.reduce((earliest, candidate) =>
            candidate < earliest ? candidate : earliest,
          );
  const adoptedSet = new Set(input.adoptedLines ?? []);
  const rows = yield* sql<{
    readonly thread_id: string;
    readonly message_id: string;
    readonly has_origin: string | null;
    readonly sender_run_id: string | null;
    readonly created_at: string;
    readonly run_id: string | null;
    readonly status: string | null;
    readonly completed_at: string | null;
    readonly held: number;
    readonly blind: number | null;
  }>`
    WITH chats AS (
      SELECT t.thread_id, json_extract(t.payload_json, '$.deliveryClaim.blind') AS blind,
        ${input.resumeCurrent && input.since ? spanningRevision(sql, input.since) : sql`NULL`} AS resumed
      FROM orchestration_v2_projection_threads t
      WHERE t.deleted_at IS NULL AND t.thread_id <> ${input.hubId} AND json_valid(t.payload_json)
        AND (
          (t.thread_id GLOB 'mcp:*' AND (
            json_extract(t.payload_json, '$.deliveryClaim.owner') = ${input.hubId}
            OR ${executionLaunchOwner(sql)} = ${input.hubId}
          ))
          ${input.branches.length === 0 ? sql`` : sql`OR ${sql.in("t.thread_id", input.branches)}`}
        )
    )
    SELECT chats.thread_id, chats.blind, sent.message_id, sent.created_at, run.run_id, run.status,
      json_type(sent.payload_json, '$.senderRunId') has_origin,
      json_extract(sent.payload_json, '$.senderRunId') sender_run_id,
      CASE WHEN json_valid(run.payload_json) THEN json_extract(run.payload_json, '$.completedAt') END AS completed_at,
      EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs waiting
        WHERE waiting.thread_id = chats.thread_id AND waiting.status = 'queued'
          AND json_extract(waiting.payload_json, '$.queueHeld') = 1
      ) AS held
    FROM chats
    INNER JOIN orchestration_v2_projection_messages sent ON sent.thread_id = chats.thread_id
      AND sent.role = 'user' AND (sent.created_at >= ${minSince} OR sent.message_id=chats.resumed)
      AND CASE WHEN json_valid(sent.payload_json)
        THEN json_extract(sent.payload_json, '$.senderThreadId') END = ${input.hubId}
    LEFT JOIN orchestration_v2_projection_runs run ON run.run_id = coalesce(sent.run_id, (
      SELECT opened.run_id FROM orchestration_v2_projection_runs opened
      WHERE opened.thread_id = chats.thread_id
        AND json_extract(opened.payload_json, '$.userMessageId') = sent.message_id LIMIT 1
    ))
    ORDER BY sent.created_at, sent.message_id
  `;
  const filtered = rows.filter((row) => {
    const floor = input.branchSince?.[row.thread_id] ?? input.since ?? "";
    return row.created_at >= floor || (!!input.resumeCurrent && row.created_at < minSince);
  });
  const newest = new Map(filtered.map((row) => [row.thread_id, row.message_id]));
  const lastInRun = new Map(filtered.map((row) => [row.run_id ?? row.message_id, row.message_id]));
  const assignments = filtered
    .filter((row) => lastInRun.get(row.run_id ?? row.message_id) === row.message_id)
    .map((row): HubAssignment => ({
      threadId: ThreadId.make(row.thread_id),
      messageId: MessageId.make(row.message_id),
      sentAt: row.created_at,
      ...(row.has_origin === null
        ? {}
        : {
            senderRunId: row.sender_run_id === null ? null : RunId.make(row.sender_run_id),
          }),
      run:
        row.run_id === null || row.status === null
          ? null
          : {
              id: RunId.make(row.run_id),
              status: row.status as OrchestrationV2RunStatus,
              completedAt: row.completed_at,
            },
      newest: newest.get(row.thread_id) === row.message_id,
      held: row.held === 1,
      blind: adoptedSet.has(row.thread_id) ? false : !!row.blind,
    }));
  return yield* resolveOrderRuns(sql, assignments, input.branches);
});

/** Whether a message T3 sends this chat would only join messages it holds back. */
export const readHasHeldQueue = Effect.fn("readHasHeldQueue")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const rows = yield* sql`
    SELECT 1 FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId} AND status = 'queued'
      AND json_extract(payload_json, '$.queueHeld') = 1 LIMIT 1
  `;
  return rows.length > 0;
});

export const readHubReportMessageIds = Effect.fn("readHubReportMessageIds")(function* (
  sql: SqlClient.SqlClient,
  hubId: ThreadId,
) {
  const rows = yield* sql<{ readonly message_id: string }>`
    SELECT message_id FROM orchestration_v2_projection_messages
    WHERE thread_id = ${hubId} AND message_id GLOB 'message:hub-report:*'
      AND role='user' AND json_valid(payload_json)
      AND json_extract(payload_json,'$.createdBy')='agent'
      AND json_extract(payload_json,'$.creationSource')='server'
  `;
  return rows.map((row) => row.message_id);
});

export { readManualDeliveries as readHubLastReadAt } from "./HubDelivery.ts";

/**
 * Non-hub threads that dispatched at least one `collaboration` peer after `since` (auto-coordinating
 * mode: receive async wakeups without switching tools, system prompt, or breaking prompt cache).
 */
export const readAutoCoordinatorIds = Effect.fn("readAutoCoordinatorIds")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly since: string;
    readonly excludeHubIds: ReadonlyArray<string>;
  },
) {
  const rows = yield* sql<{ readonly owner_id: string }>`
    SELECT DISTINCT json_extract(t.payload_json, '$.deliveryClaim.owner') AS owner_id
    FROM orchestration_v2_projection_threads t
    INNER JOIN orchestration_v2_projection_messages sent
      ON sent.thread_id = t.thread_id AND sent.role = 'user'
      AND (sent.created_at >= ${input.since} OR (sent.message_id=json_extract(t.payload_json,'$.deliveryClaim.revision') AND sent.message_id=${spanningRevision(sql, input.since)}))
      AND json_valid(sent.payload_json)
      AND json_extract(sent.payload_json, '$.senderThreadId') = json_extract(t.payload_json, '$.deliveryClaim.owner')
    WHERE t.deleted_at IS NULL
      AND t.archived_at IS NULL
      AND t.thread_id GLOB 'mcp:*'
      AND json_valid(t.payload_json)
      AND json_extract(t.payload_json, '$.deliveryClaim.owner') IS NOT NULL
      ${
        input.excludeHubIds.length === 0
          ? sql``
          : sql`AND json_extract(t.payload_json, '$.deliveryClaim.owner') NOT IN ${sql.in(input.excludeHubIds)}`
      }
  `;
  return rows
    .map((row) => row.owner_id)
    .filter((id): id is string => typeof id === "string" && id.length > 0)
    .map((id) => ThreadId.make(id));
});

export interface HubBranchDelta {
  readonly threadId: ThreadId;
  readonly title: string;
  readonly status: string;
  readonly userChattedAt: string;
}

/** Branches/lines where the user spoke directly after the root hub's last completed run. */
export const readHubBranchDeltas = Effect.fn("readHubBranchDeltas")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly hubId: ThreadId;
    readonly branchIds: ReadonlyArray<string>;
    readonly since: string;
  },
) {
  if (input.branchIds.length === 0) return [] as ReadonlyArray<HubBranchDelta>;
  const rows = yield* sql<{
    readonly thread_id: string;
    readonly title: string;
    readonly status: string;
    readonly user_at: string;
  }>`
    SELECT
      t.thread_id,
      t.title,
      coalesce((
        SELECT r.status FROM orchestration_v2_projection_runs r
        WHERE r.thread_id = t.thread_id ORDER BY r.ordinal DESC LIMIT 1
      ), 'idle') AS status,
      max(m.created_at) AS user_at
    FROM orchestration_v2_projection_threads t
    INNER JOIN orchestration_v2_projection_messages m
      ON m.thread_id = t.thread_id
      AND m.role = 'user'
      AND m.created_at > ${input.since}
      AND json_valid(m.payload_json)
      AND json_extract(m.payload_json, '$.createdBy') = 'user'
      AND coalesce(json_extract(m.payload_json, '$.creationSource'), '') IN ('web', 'desktop', 'mobile')
    WHERE t.deleted_at IS NULL
      AND t.thread_id IN ${sql.in(input.branchIds)}
    GROUP BY t.thread_id, t.title
    ORDER BY user_at DESC
  `;
  return rows.map((row) => ({
    threadId: ThreadId.make(row.thread_id),
    title: row.title,
    status: row.status,
    userChattedAt: row.user_at,
  }));
});

/** The run's last words, cut in SQLite so a long report never reaches memory. */
export const readRunAnswerExcerpt = Effect.fn("readRunAnswerExcerpt")(function* (
  sql: SqlClient.SqlClient,
  input: { readonly threadId: ThreadId; readonly runId: RunId; readonly maxChars: number },
) {
  const text = sql`trim(json_extract(payload_json, '$.text'), char(9, 10, 13, 32))`;
  const [row] = yield* sql<{ readonly text: string; readonly chars: number }>`
    SELECT substr(${text}, 1, ${input.maxChars}) AS text, length(${text}) AS chars
    FROM orchestration_v2_projection_turn_items
    WHERE rowid = (
      SELECT rowid FROM orchestration_v2_projection_turn_items
      WHERE thread_id=${input.threadId} AND run_id=${input.runId}
        AND type IN ('assistant_message','user_message','dynamic_tool','command_execution','web_search','file_search','file_change','subagent')
      ORDER BY ordinal DESC LIMIT 1
    ) AND type='assistant_message' AND status='completed'
      AND coalesce(json_extract(payload_json,'$.phase'),'') IN ('','final_answer')
      AND coalesce(json_extract(payload_json,'$.streaming'),0)=0 AND ${text} <> ''
  `;
  return row === undefined
    ? null
    : { text: row.text, cut: row.chars > input.maxChars, totalChars: row.chars };
});
