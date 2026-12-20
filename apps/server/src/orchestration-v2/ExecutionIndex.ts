import { ThreadId, type ExecutionIndexEntry } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const executionLaunchOwner = (sql: SqlClient.SqlClient) => sql`
      CASE WHEN t.thread_id GLOB 'mcp:*' AND json_valid(t.payload_json) THEN
        CASE WHEN json_extract(t.payload_json, '$.createdBy') = 'agent'
          AND json_extract(t.payload_json, '$.creationSource') = 'mcp'
          AND json_extract(t.payload_json, '$.lineage.parentThreadId') IS NULL THEN (
            SELECT json_extract(launch.payload_json, '$.senderThreadId')
            FROM orchestration_v2_projection_messages launch
            WHERE launch.message_id = t.thread_id
              AND launch.thread_id = t.thread_id
              AND launch.role = 'user'
              AND CASE WHEN json_valid(launch.payload_json) THEN
                json_extract(launch.payload_json, '$.createdBy') = 'agent'
                AND json_extract(launch.payload_json, '$.creationSource') = 'mcp'
              ELSE 0 END
          ) END
      END
    `;

/** Compact local ownership, including archived or unloaded workers. Never read titles or prompts. */
export const readExecutionIndex = Effect.fn("readExecutionIndex")(function* (
  sql: SqlClient.SqlClient,
) {
  const rows = yield* sql<{
    readonly id: string;
    readonly owner: string | null;
    readonly archived: number;
    readonly busy: number;
  }>`
    SELECT t.thread_id AS id,t.archived_at IS NOT NULL AS archived,
      CASE WHEN t.archived_at IS NOT NULL AND json_extract(t.payload_json,'$.executionArchive.controller')<>t.thread_id
        THEN json_extract(t.payload_json,'$.executionArchive.controller')
        WHEN json_extract(t.payload_json,'$.lineage.relationshipToParent')='subagent'
        THEN json_extract(t.payload_json,'$.lineage.parentThreadId')
        ELSE ${executionLaunchOwner(sql)} END AS owner,
      (t.thread_id IN (SELECT thread_id FROM orchestration_v2_projection_runs
          WHERE status IN ('queued','preparing','starting','running','waiting'))
        OR t.thread_id IN (SELECT thread_id FROM orchestration_v2_projection_runtime_requests WHERE status='pending')
        OR t.thread_id IN (SELECT thread_id FROM orchestration_v2_projection_provider_threads
          WHERE CASE WHEN json_valid(payload_json) THEN json_array_length(payload_json,'$.pendingBackgroundTasks')>0 ELSE 0 END)
      ) AS busy
    FROM orchestration_v2_projection_threads t
    WHERE t.deleted_at IS NULL
      AND coalesce(json_extract(t.payload_json,'$.lineage.sideChat'),0)=0
      AND json_extract(t.payload_json,'$.linkOrigin') IS NULL
      AND json_extract(t.payload_json,'$.delegatedFrom') IS NULL
      AND json_extract(t.payload_json,'$.workflowRun') IS NULL
    ORDER BY t.thread_id
  `;
  return rows.map((row): ExecutionIndexEntry => ({
    id: ThreadId.make(row.id),
    owner: row.owner && row.owner !== row.id ? ThreadId.make(row.owner) : null,
    archived: !!row.archived,
    busy: !!row.busy,
  }));
});
