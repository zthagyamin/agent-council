import {
  ThreadId,
  type ServerSettings,
  type ThreadLifecycleRow,
  OrchestrationV2AppThreadJson,
  deliveryWorkstream,
  peerModelFamily,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Schema from "effect/Schema";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";
import { readDeliveredRuns } from "./HubDelivery.ts";
import { peerSeatKey } from "./PeerSeatIdentity.ts";
import { classify, type Seat } from "./LifecyclePolicy.ts";
import { executionLaunchOwner } from "./ExecutionIndex.ts";

const decode = Schema.decodeUnknownOption(Schema.fromJsonString(OrchestrationV2AppThreadJson));
export const inventory = Effect.fn("lifecycle.inventory")(function* (
  sql: SqlClient.SqlClient,
  settings: ServerSettings,
  now: number,
  viewing: (id: string) => boolean,
) {
  const hubs = new Set(Object.keys(settings.collaboration.hubs));
  for (const hub of Object.values(settings.collaboration.hubs)) {
    if (hub.parent) hubs.add(hub.parent);
    for (const id of Object.keys(hub.lines ?? {})) hubs.add(id);
  }
  // The latest run and the latest delivery must agree. Do not infer ownership from a title.
  const rows = yield* sql<{
    id: string;
    projectId: string;
    project: string;
    title: string;
    data: string;
    updated: string;
    owner: string | null;
    archived: string | null;
    status: string | null;
    finished: string | null;
    run: string | null;
    ask: string | null;
    busy: number;
    unsafe: number;
    human: number;
    goal: number;
  }>`
 SELECT t.thread_id id,t.project_id projectId,coalesce(p.title,t.project_id) project,t.title,t.payload_json data,
 t.updated_at updated,t.archived_at archived,${executionLaunchOwner(sql)} owner,
 r.status,r.completed_at finished,r.run_id run,coalesce(json_extract(r.payload_json,'$.deliverySnapshot.revision'),json_extract(r.payload_json,'$.userMessageId')) ask,
 EXISTS(SELECT 1 FROM orchestration_v2_projection_provider_threads provider WHERE provider.provider_thread_id=t.active_provider_thread_id AND json_extract(provider.payload_json,'$.goal') IS NOT NULL) goal,
 (t.thread_id IN (SELECT thread_id FROM orchestration_v2_projection_runs WHERE status IN ('queued','preparing','starting','running','waiting'))
 OR t.thread_id IN (SELECT thread_id FROM orchestration_v2_projection_runtime_requests WHERE status='pending')
 OR t.thread_id IN (SELECT thread_id FROM orchestration_v2_projection_provider_threads WHERE json_array_length(payload_json,'$.pendingBackgroundTasks')>0)
 OR t.thread_id IN (SELECT thread_id FROM orchestration_v2_projection_subagents WHERE status NOT IN ('completed','failed','cancelled','interrupted') OR completion_delivery_state='pending')
 ) busy,
 (p.project_id IS NULL OR p.deleted_at IS NOT NULL OR p.archived_at IS NOT NULL
 OR t.thread_id IN (SELECT thread_id FROM scheduled_tasks WHERE thread_id IS NOT NULL)
 OR t.thread_id IN (SELECT thread_id FROM orchestration_v2_projection_plans WHERE status='active')
 OR t.thread_id IN (SELECT child_thread_id FROM orchestration_v2_projection_subagents WHERE child_thread_id IS NOT NULL)
 OR EXISTS(SELECT 1 FROM orchestration_v2_projection_messages draft WHERE draft.run_id=r.run_id AND draft.streaming=1)
 ) unsafe,
 EXISTS(SELECT 1 FROM orchestration_v2_projection_messages m WHERE m.thread_id=t.thread_id AND m.role='user' AND json_extract(m.payload_json,'$.createdBy')='user') human
 FROM orchestration_v2_projection_threads t
 LEFT JOIN projection_projects p ON p.project_id=t.project_id
 LEFT JOIN orchestration_v2_projection_runs r ON r.run_id=(SELECT latest.run_id FROM orchestration_v2_projection_runs latest WHERE latest.thread_id=t.thread_id ORDER BY ordinal DESC LIMIT 1)
 WHERE t.deleted_at IS NULL ORDER BY t.updated_at DESC,t.thread_id`;
  const parsed = rows.map((r) => Option.getOrUndefined(decode(r.data)));
  const owners = new Set<string>();
  for (const [i, r] of rows.entries()) {
    const t = parsed[i];
    for (const id of [r.owner, t?.deliveryClaim?.owner, t?.lineage.parentThreadId])
      if (id) owners.add(id);
  }
  const active = new Set(rows.filter((r) => !r.archived).map((r) => r.id));
  const deliveredRuns = yield* readDeliveredRuns(
    sql,
    rows.flatMap((r, i) => {
      const c = parsed[i]?.deliveryClaim;
      return r.run &&
        r.status === "completed" &&
        r.finished &&
        r.ask &&
        r.owner &&
        c &&
        r.owner === c.owner &&
        r.ask === c.revision &&
        !r.archived &&
        !r.busy &&
        !r.unsafe &&
        !r.human &&
        !r.goal &&
        !c.blind &&
        active.has(c.owner)
        ? [{ thread: r.id, owner: r.owner, run: r.run, revision: r.ask, completedAt: r.finished }]
        : [];
    }),
  );
  const seats = rows.map((r, i): Seat => {
    const t = parsed[i],
      c = t?.deliveryClaim;
    const owner =
      c && c.owner === r.owner && active.has(c.owner) && r.id.startsWith("mcp:launch:")
        ? c.owner
        : null;
    const done = r.finished ? Date.parse(r.finished) : 0;
    const delivered = !!r.run && deliveredRuns.has(r.run);
    const unsafe =
      !t ||
      t.id !== r.id ||
      t.projectId !== r.projectId ||
      !!r.unsafe ||
      !!r.goal ||
      !!t.lineage.sideChat ||
      !!t.lineage.workflowStep ||
      !!t.forkedFrom ||
      !!t.pinnedAt ||
      !!t.snoozedUntil ||
      !!t.guestShare ||
      !!t.worktreePath ||
      !!t.linkOrigin ||
      !!t.workflowRun ||
      !!t.delegatedFrom ||
      !!t.lineage.parentThreadId ||
      !!t.limitRecovery ||
      !!t.pullRequests?.length ||
      !!t.linkedPullRequest ||
      t.settledOverride === "active" ||
      !!t.autoSettleDisabledAt ||
      !!t.titleRegeneration ||
      !!t.rollbackRequestId ||
      !!c?.blind ||
      !!(c && (r.human || !owner || !t.executionRole || t.executionRole !== c.role));
    return {
      id: r.id,
      project: r.projectId,
      owner,
      key:
        c && t
          ? peerSeatKey({
              role: c.role,
              family: peerModelFamily(t.providerInstanceId, t.modelSelection.model),
              lane: c.experimentLane,
              worktreePath: t.worktreePath,
              workstream: deliveryWorkstream(c),
              chatPerTopic: settings.collaboration.hubs[c.owner] !== undefined,
            })
          : "",
      retired: t?.settledOverride === "settled",
      resumable: !!t?.activeProviderThreadId && !!r.run,
      created: t ? DateTime.toEpochMillis(t.createdAt) : NaN,
      changed: Math.max(
        Date.parse(r.updated),
        done,
        t?.lastVisitedAt ? DateTime.toEpochMillis(t.lastVisitedAt) : 0,
      ),
      completed: r.status === "completed" && !!done,
      delivered,
      temporary: !!c?.isolated,
      parallel: !!c?.parallelSeat,
      blocked: unsafe,
      hub: hubs.has(r.id) || owners.has(r.id),
      busy: !!r.busy || viewing(r.id),
      personal: t?.createdBy === "user" && !r.owner && !c,
      archived: !!r.archived,
      automatic:
        t?.executionArchive?.automatic === true &&
        t.executionArchive.controller === r.id &&
        !t.executionArchive.members?.length,
      restored: t?.lifecycleRestored === true,
    };
  });
  const verdicts = classify(seats, now);
  return rows.map((r, i) => {
    const verdict = verdicts.get(r.id)!;
    // Missing modern ownership is a reason to offer manual review only.
    const s = seats[i]!;
    const legacyReview =
      verdict.reason === "protected" &&
      !s.busy &&
      !s.hub &&
      !s.archived &&
      !s.restored &&
      !r.human &&
      !parsed[i]?.deliveryClaim &&
      parsed[i]?.createdBy === "agent" &&
      parsed[i]?.creationSource === "mcp" &&
      r.id.startsWith("mcp:launch:") &&
      now - s.changed >= 7 * 86400000;
    const row: ThreadLifecycleRow = {
      ...(legacyReview ? { legacyReview: true as const } : {}),
      threadId: r.id,
      projectId: r.projectId,
      project: r.project,
      title: r.title,
      updatedAt: r.updated,
      bytes: 0,
      ...verdict,
      reusable: verdict.reusable,
    };
    return { row, owner: seats[i]?.owner, run: r.run, id: ThreadId.make(r.id) };
  });
}, NodeSqliteClient.readOnly);

// Compute byte lengths before aggregation. SQLite GROUP BY can copy entire command
// bodies into a temporary B-tree. Yield between pages on the shared database.
export const itemSizes = Effect.fn("lifecycle.itemSizes")(function* (sql: SqlClient.SqlClient) {
  const sizes = new Map<string, number>();
  const [bounds] = yield* sql<{
    lo: number | null;
    hi: number | null;
  }>`SELECT (SELECT min(rowid) FROM orchestration_v2_projection_turn_items) lo,(SELECT max(rowid) FROM orchestration_v2_projection_turn_items) hi`;
  if (bounds?.lo != null && bounds.hi != null) {
    for (let start = bounds.lo; start <= bounds.hi; start += 3000) {
      const rows = yield* sql<{
        id: string;
        n: number;
      }>`SELECT thread_id id,octet_length(payload_json) n FROM orchestration_v2_projection_turn_items WHERE rowid BETWEEN ${start} AND ${start + 2999} AND type IN ('command_execution','dynamic_tool','file_search','web_search','file_change')`;
      for (const r of rows) sizes.set(r.id, (sizes.get(r.id) ?? 0) + r.n);
      yield* Effect.yieldNow;
    }
  }
  return sizes;
});
