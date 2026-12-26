import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  CommandId,
  ThreadId,
  RunId,
  ThreadLifecycleError,
  type ThreadLifecycleInput,
  type ThreadLifecycleReport,
  type ThreadLifecycleRow,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as DateTime from "effect/DateTime";
import * as Schedule from "effect/Schedule";
import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { TerminalManager } from "../terminal/Manager.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";
import { ThreadManagementService } from "./ThreadManagementService.ts";
import { ThreadViewers } from "./ThreadViewers.ts";
import {
  collaborationHealth,
  HEALTH_PAGE_AGE_MS,
  HEALTH_REFRESH_AGE_MS,
  lastHealth,
  makeHealthTick,
} from "./CollaborationHealth.ts";
import { readDeliveredRuns } from "./HubDelivery.ts";
import { LifecycleGuard } from "./LifecycleGuard.ts";
import { inventory, itemSizes } from "./LifecycleInventory.ts";
import { stageNote } from "./LifecyclePolicy.ts";

const unavailable = () =>
  new ThreadLifecycleError({ message: "会话状态已改变或无法读取，请刷新预览后重试。" });
const hours = (n?: number) =>
  n === 6 || n === 12 || n === 24 || n === 48 || n === 168 ? n : undefined;
const empty = { enabled: false, intervalHours: 24 };
const now = DateTime.now.pipe(Effect.map(DateTime.toEpochMillis));
const sizeCache = new WeakMap<SqlClient.SqlClient, { until: number; sizes: Map<string, number> }>();

export function makeLifecycle(
  sql: SqlClient.SqlClient,
  settings: Pick<ServerSettingsService["Service"], "getSettings" | "updateSettings">,
  engine: Pick<OrchestratorV2["Service"], "dispatch" | "getThreadShell" | "getRunAnswerState">,
  threads: Pick<ThreadManagementService["Service"], "withPeerLaunchLock">,
  viewers: Pick<ThreadViewers["Service"], "isViewed">,
  terminals: Pick<TerminalManager["Service"], "hasActiveSubprocess">,
  random: SecureRandom.SecureRandom["Service"],
  delivered = readDeliveredRuns,
) {
  const snapshot = Effect.gen(function* () {
    const config = yield* settings.getSettings;
    const entries = yield* inventory(sql, config, yield* now, viewers.isViewed);
    return { entries, prefs: config.threadLifecycle ?? empty };
  });
  type Entry = Effect.Success<typeof snapshot>["entries"][number];
  const safe = Effect.fn("lifecycle.preflight")(function* (e: Entry) {
    if (!e.row.eligible || !e.owner || !e.run) return false;
    const shell = yield* engine.getThreadShell(e.id);
    if (
      !shell ||
      shell.status !== "completed" ||
      shell.latestRunId !== e.run ||
      shell.goal ||
      shell.activeRunId ||
      shell.pendingRuntimeRequest ||
      shell.pendingBackgroundTasks?.length ||
      shell.hasActionableProposedPlan ||
      shell.pendingGuestMessageCount ||
      shell.activityRunStatus ||
      shell.latestRunStopRequested ||
      shell.latestUserAuthoredMessageAt ||
      shell.pinnedAt ||
      shell.snoozedUntil ||
      shell.archivedAt ||
      shell.deletedAt ||
      shell.worktreePath
    )
      return false;
    if (yield* terminals.hasActiveSubprocess({ threadId: e.id })) return false;
    const answer = yield* engine.getRunAnswerState(e.id, RunId.make(e.run));
    return !answer.unanswered && !viewers.isViewed(e.id);
  });
  const change = Effect.fn("lifecycle.change")(function* (e: Entry, restore: boolean) {
    const commandId = CommandId.make("lifecycle:" + (yield* random.uuidV4()));
    const check = Effect.gen(function* () {
      const { entries, prefs } = yield* snapshot;
      const fresh = entries.find((x) => x.id === e.id);
      if (
        !fresh ||
        fresh.row.updatedAt !== e.row.updatedAt ||
        fresh.owner !== e.owner ||
        fresh.run !== e.run
      )
        return false;
      if (restore) return fresh.row.reason === "automatic";
      return prefs.enabled && (yield* safe(fresh));
    });
    const type = restore ? "thread.unarchive" : "thread.archive";
    const dispatch = engine.dispatch({ type, threadId: e.id, commandId }).pipe(
      Effect.provideService(LifecycleGuard, {
        commandId,
        check: check.pipe(Effect.orElseSucceed(() => false)),
      }),
    );
    return yield* e.owner ? threads.withPeerLaunchLock(ThreadId.make(e.owner), dispatch) : dispatch;
  });
  const sweep = Effect.gen(function* () {
    if (!(yield* settings.getSettings).threadLifecycle?.enabled) return;
    const { entries } = yield* snapshot;
    let count = 0;
    for (const e of entries) {
      if (!e.row.eligible || !(yield* safe(e))) continue;
      yield* change(e, false).pipe(
        Effect.catch(() => Effect.logWarning("Thread maintenance skipped a changed execution.")),
      );
      if (++count >= 12) break;
    }
  });
  const handoff = Effect.fn("lifecycle.handoff")(function* (row: ThreadLifecycleRow) {
    const id = row.threadId;
    const requests = yield* sql<{
      text: string;
    }>`SELECT substr(json_extract(payload_json,'$.text'),1,1100) text FROM orchestration_v2_projection_messages WHERE thread_id=${id} AND role='user' AND streaming=0 AND json_extract(payload_json,'$.createdBy')='user' ORDER BY created_at DESC LIMIT 2`;
    const answers = yield* sql<{
      text: string;
    }>`SELECT substr(json_extract(payload_json,'$.text'),1,2300) text FROM orchestration_v2_projection_turn_items WHERE thread_id=${id} AND type='assistant_message' AND status='completed' AND coalesce(json_extract(payload_json,'$.phase'),'') <> 'commentary' ORDER BY updated_at DESC,ordinal DESC LIMIT 2`;
    const work = yield* sql<{
      status: string;
    }>`SELECT status FROM orchestration_v2_projection_runs WHERE thread_id=${id} ORDER BY ordinal DESC LIMIT 1`;
    const open: string[] = [];
    if (work[0] && work[0].status !== "completed")
      open.push("最近运行状态 " + work[0].status + "，检查尚未完成的任务。");
    if (row.reason === "busy") open.push("当前会话正在处理工作或被查看，请核对最新进度。");
    const pending = yield* sql<{
      kind: string;
    }>`SELECT kind FROM orchestration_v2_projection_runtime_requests WHERE thread_id=${id} AND status='pending' LIMIT 5`;
    for (const p of pending) open.push("待处理 " + p.kind);
    const cfg = yield* settings.getSettings;
    const lines = Object.entries(cfg.collaboration.hubs).flatMap(([key, hub]) =>
      key === id ? Object.keys(hub.lines ?? {}) : hub.parent === id ? [key] : [],
    );
    const children = yield* sql<{
      title: string;
    }>`SELECT title FROM orchestration_v2_projection_threads t WHERE deleted_at IS NULL AND archived_at IS NULL AND (json_extract(payload_json,'$.deliveryClaim.owner')=${id} ${lines.length ? sql`OR ${sql.in("t.thread_id", lines)}` : sql``}) AND EXISTS(SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id=t.thread_id AND status IN ('preparing','starting','queued','running','waiting')) LIMIT 6`;
    for (const c of children) open.push("执行中 " + c.title);
    return stageNote(
      row,
      requests.map((r) => r.text ?? "").reverse(),
      answers.map((r) => r.text ?? "").reverse(),
      open,
    );
  });
  const request = Effect.fn("lifecycle.request")(function* (input: ThreadLifecycleInput) {
    let note: string | undefined;
    if (input.action === "configure") {
      const intervalHours = hours(input.intervalHours);
      if (!intervalHours || input.enabled === undefined) return yield* unavailable();
      yield* settings.updateSettings({
        threadLifecycle: { enabled: input.enabled, intervalHours },
      });
    } else if (input.action !== "preview") {
      const entry = (yield* snapshot).entries.find((e) => e.id === input.threadId);
      if (!entry || entry.row.updatedAt !== input.updatedAt) return yield* unavailable();
      if (input.action === "restore") {
        if (entry.row.reason !== "automatic") return yield* unavailable();
        yield* change(entry, true);
      } else note = yield* handoff(entry.row);
    }
    const at = yield* now;
    let cache = sizeCache.get(sql);
    if (cache && cache.until <= at) cache = undefined;
    if (input.action === "preview" && input.measure && !cache) {
      cache = { until: at + 300_000, sizes: yield* itemSizes(sql) };
      sizeCache.set(sql, cache);
    }
    const { entries, prefs } = yield* snapshot;
    const rows: ThreadLifecycleRow[] = [];
    for (const entry of entries) {
      const row = entry.row;
      const eligible = row.eligible && (yield* safe(entry));
      rows.push({
        ...row,
        ...(row.eligible && !eligible
          ? { reason: "protected" as const, state: "active" as const }
          : {}),
        eligible,
        bytes: cache ? (cache.sizes.get(entry.id) ?? 0) : -1,
      });
    }
    const health =
      input.action === "preview"
        ? yield* collaborationHealth(
            sql,
            (yield* settings.getSettings).collaboration.hubs,
            input.health ? HEALTH_REFRESH_AGE_MS : HEALTH_PAGE_AGE_MS,
            delivered,
          )
        : lastHealth(sql);
    return {
      ...prefs,
      rows,
      ...(note ? { handoff: note } : {}),
      ...(health ? { health } : {}),
    } satisfies ThreadLifecycleReport;
  }, Effect.mapError(unavailable));
  return { request, sweep };
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const settings = yield* ServerSettingsService;
    const sql = yield* SqlClient.SqlClient;
    const { sweep } = makeLifecycle(
      sql,
      settings,
      yield* OrchestratorV2,
      yield* ThreadManagementService,
      yield* ThreadViewers,
      yield* TerminalManager,
      yield* SecureRandom.SecureRandom,
    );
    let last = 0;
    const tick = Effect.gen(function* () {
      const cfg = (yield* settings.getSettings).threadLifecycle;
      if (!cfg?.enabled) {
        last = 0;
        return;
      }
      const at = yield* now;
      if (last && at - last < cfg.intervalHours * 3600000) return;
      yield* sweep;
      last = at;
    });
    const checkHealth = yield* makeHealthTick(
      sql,
      settings.getSettings.pipe(Effect.map((config) => config.collaboration.hubs)),
      readDeliveredRuns,
    );
    yield* forkParked(
      tick.pipe(
        Effect.catchCause((cause) => Effect.logWarning("Thread maintenance skipped", cause)),
        Effect.andThen(checkHealth),
        Effect.repeat(Schedule.spaced("5 minutes")),
      ),
    );
  }),
);
