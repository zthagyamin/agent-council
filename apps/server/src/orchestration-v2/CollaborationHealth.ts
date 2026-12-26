import type {
  CollaborationHealthReport,
  CollaborationHealthSignal,
  ServerSettings,
  ServerSettingsError,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { executionLaunchOwner } from "./ExecutionIndex.ts";
import { reportKey } from "./hub.ts";
import { followHubRun } from "./HubExecutors.ts";
import { completionKey, type readDeliveredRuns } from "./HubDelivery.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const CHUNK = 200;
const MAX_SEATS = 20;

const RULES = {
  duplicate_reports: { windowHours: 24, threshold: 2 },
  // A busy coordinator takes its results after its turn, so it gets `factor` times as long.
  undelivered: { windowHours: 72, threshold: 30, factor: 4 },
  long_running: { windowHours: 0, threshold: 360 },
  failure_unreported: { windowHours: 168, threshold: 30 },
  // Against the daily average of the week before. A coordinator without one needs twice as many.
  seat_growth: { windowHours: 24, threshold: 12, factor: 3 },
} as const;
type Kind = CollaborationHealthSignal["kind"];
type AffectedSeat = CollaborationHealthSignal["seats"][number];
const KINDS = Object.keys(RULES) as Kind[];
const BASELINE_DAYS = 7;
const ACTIVE = ["queued", "preparing", "starting", "running", "waiting"];

const signal = (
  kind: Kind,
  seats: ReadonlyArray<AffectedSeat> | null,
): CollaborationHealthSignal => ({
  kind,
  ...RULES[kind],
  level:
    seats === null
      ? "unknown"
      : seats.some((seat) => seat.level === "confirmed")
        ? "confirmed"
        : seats.length > 0
          ? "risk"
          : "ok",
  count: seats?.length ?? 0,
  seats: (seats ?? [])
    .toSorted(
      (a, b) =>
        Number(b.level === "confirmed") - Number(a.level === "confirmed") ||
        a.since.localeCompare(b.since),
    )
    .slice(0, MAX_SEATS),
});

const groupBy = <Row>(rows: ReadonlyArray<Row>, key: (row: Row) => string) => {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const group = groups.get(key(row));
    if (group) group.push(row);
    else groups.set(key(row), [row]);
  }
  return groups;
};

/**
 * Looks for the ways collaboration goes wrong in run, receipt and ownership rows. It reads no
 * answers, prompts or tool output, and only `delivered` may look at the coordinators' read calls.
 */
export const checkCollaboration = Effect.fn("collaborationHealth.check")(function* (
  sql: SqlClient.SqlClient,
  hubs: ServerSettings["collaboration"]["hubs"],
  nowMs: number,
  delivered: typeof readDeliveredRuns,
) {
  const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
  const since = iso(nowMs - (BASELINE_DAYS + 1) * DAY);
  /** Chats that report to a coordinator by its settings instead of a launch. */
  const lines = new Map<string, { owner: string; since: string }>();
  for (const [id, hub] of Object.entries(hubs)) {
    if (hub.parent) lines.set(id, { owner: hub.parent, since: hub.since ?? "" });
    for (const [line, adopted] of Object.entries(hub.lines ?? {}))
      lines.set(line, { owner: id, since: adopted.since ?? "" });
  }
  const chunked = Effect.fnUntraced(function* <Row, E, R>(
    ids: ReadonlyArray<string>,
    read: (chunk: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<Row>, E, R>,
  ) {
    const rows: Row[] = [];
    for (let start = 0; start < ids.length; start += CHUNK) {
      for (const row of yield* read(ids.slice(start, start + CHUNK))) rows.push(row);
      yield* Effect.yieldNow;
    }
    return rows;
  });

  const seats = (yield* sql<{
    readonly id: string;
    readonly title: string;
    readonly project: string;
    readonly created: string;
    readonly closed: number;
    readonly owner: string | null;
    readonly recovering: string | null;
  }>`
    SELECT t.thread_id id, t.title, coalesce(p.title, t.project_id) project, t.created_at created,
      (t.archived_at IS NOT NULL OR t.deleted_at IS NOT NULL) closed,
      coalesce(CASE WHEN json_valid(t.payload_json)
        THEN json_extract(t.payload_json, '$.deliveryClaim.owner') END,
        ${executionLaunchOwner(sql)}) owner,
      CASE WHEN json_valid(t.payload_json)
          AND json_extract(t.payload_json, '$.limitRecovery.autoResume') = 1
        THEN json_extract(t.payload_json, '$.limitRecovery.runId') END recovering
    FROM orchestration_v2_projection_threads t
    LEFT JOIN projection_projects p ON p.project_id = t.project_id
    WHERE (t.thread_id GLOB 'mcp:launch:*'
        ${lines.size === 0 ? sql`` : sql`OR ${sql.in("t.thread_id", [...lines.keys()])}`})
      AND (t.created_at >= ${since} OR EXISTS (
        SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id = t.thread_id
          AND (r.completed_at >= ${since} OR ${sql.in("r.status", ACTIVE)})))
  `).flatMap((row) => {
    const line = lines.get(row.id);
    const owner = line?.owner ?? row.owner;
    return owner === null || owner === row.id
      ? []
      : [{ ...row, owner, line: line !== undefined, floor: line?.since ?? "" }];
  });
  type Seat = (typeof seats)[number];
  const seatIds = seats.map((seat) => seat.id);

  const runs = yield* chunked(
    seatIds,
    (ids) => sql<{
      readonly id: string;
      readonly thread: string;
      readonly status: string;
      readonly requested: string;
      readonly completed: string | null;
      readonly ask: string | null;
      readonly recovery: string | null;
      readonly revision: string | null;
    }>`
      SELECT r.run_id id, r.thread_id thread, r.status, r.requested_at requested,
        r.completed_at completed,
        CASE WHEN json_valid(r.payload_json) THEN coalesce(json_extract(r.payload_json,'$.restartContinuationOfRunId'),
          json_extract(r.payload_json,'$.usageLimitContinuationOfRunId'),
          json_extract(r.payload_json,'$.manualContinuationOfRunId')) END recovery,
        CASE WHEN json_valid(r.payload_json)
          THEN json_extract(r.payload_json, '$.userMessageId') END ask,
        CASE WHEN json_valid(r.payload_json)
          THEN json_extract(r.payload_json, '$.deliverySnapshot.revision') END revision
      FROM orchestration_v2_projection_runs r
      WHERE ${sql.in("r.thread_id", ids)} AND (r.completed_at IS NULL OR r.completed_at >= ${since})
      ORDER BY r.thread_id, r.ordinal
    `,
  );
  // Who sent each message, never what it says.
  const messages = yield* chunked(
    seatIds,
    (ids) => sql<{
      readonly id: string;
      readonly thread: string;
      readonly run: string | null;
      readonly at: string;
      readonly sender: string | null;
      readonly wake: number | null;
      readonly attributed: string | null;
      readonly origin: string | null;
    }>`
      SELECT m.message_id id, m.thread_id thread, m.run_id run, m.created_at at,
        CASE WHEN json_valid(m.payload_json) THEN
           (m.message_id GLOB 'message:hub-report:*'
          AND json_extract(m.payload_json,'$.creationSource')='server' AND json_extract(m.payload_json,'$.createdBy')='agent') END wake,
        CASE WHEN json_valid(m.payload_json) THEN json_type(m.payload_json,'$.notification.hubSourceRunId') END attributed,
        CASE WHEN json_valid(m.payload_json) THEN json_extract(m.payload_json,'$.notification.hubSourceRunId') END origin,
        CASE WHEN json_valid(m.payload_json) THEN
          coalesce(json_extract(m.payload_json, '$.senderThreadId'),
            CASE WHEN json_extract(m.payload_json, '$.createdBy') = 'user' THEN 'user' END) END sender
      FROM orchestration_v2_projection_messages m
      WHERE ${sql.in("m.thread_id", ids)} AND m.role = 'user'
      ORDER BY m.created_at, m.message_id
    `,
  );
  const owners = new Map(
    (yield* chunked(
      [...new Set(seats.map((seat) => seat.owner))],
      (ids) => sql<{
        readonly id: string;
        readonly title: string;
        readonly project: string;
        readonly closed: number;
        readonly busy: number;
      }>`
        SELECT t.thread_id id, t.title, coalesce(p.title, t.project_id) project,
          (t.archived_at IS NOT NULL OR t.deleted_at IS NOT NULL) closed,
          (EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r
              WHERE r.thread_id = t.thread_id AND ${sql.in("r.status", ACTIVE)})
            OR EXISTS (SELECT 1 FROM orchestration_v2_projection_runtime_requests q
              WHERE q.thread_id = t.thread_id AND q.status = 'pending')) busy
        FROM orchestration_v2_projection_threads t
        LEFT JOIN projection_projects p ON p.project_id = t.project_id
        WHERE ${sql.in("t.thread_id", ids)}
      `,
    )).map((row) => [row.id, row]),
  );
  const receipts = yield* sql<{
    readonly id: string;
    readonly owner: string;
    readonly at: string;
  }>`
    SELECT m.message_id id, m.thread_id owner, m.created_at at
    FROM orchestration_v2_projection_messages m
    WHERE m.message_id GLOB 'message:hub-report:*' AND m.role = 'user' AND m.created_at >= ${since}
      AND CASE WHEN json_valid(m.payload_json)
        THEN json_extract(m.payload_json, '$.creationSource') = 'server' AND json_extract(m.payload_json,'$.createdBy')='agent' ELSE 0 END
    ORDER BY m.created_at, m.message_id
  `;
  type Receipt = (typeof receipts)[number];
  const told = new Map<string, Receipt[]>();
  for (const receipt of receipts)
    for (const key of new Set(receipt.id.slice("message:hub-report:".length).split("."))) {
      const slot = `${receipt.owner}\n${key}`;
      const group = told.get(slot);
      if (group) group.push(receipt);
      else told.set(slot, [receipt]);
    }
  const receiptsOf = (owner: string, key: string) => told.get(`${owner}\n${key}`) ?? [];

  const runsOf = groupBy(runs, (run) => run.thread);
  const messagesOf = groupBy(messages, (message) => message.thread);
  type Run = (typeof runs)[number];
  const ms = (at: string | null) => (at === null ? NaN : Date.parse(at));
  const within = (at: string | null, hours: number) =>
    ms(at) <= nowMs && ms(at) >= nowMs - hours * HOUR;
  const affected = (
    seat: { readonly id: string; readonly title: string; readonly project: string },
    detail: AffectedSeat["detail"],
    at: string,
    count = 1,
    level: AffectedSeat["level"] = "risk",
  ): AffectedSeat => ({
    threadId: seat.id,
    title: seat.title,
    project: seat.project,
    level,
    detail,
    count,
    since: at,
  });

  const duplicates: AffectedSeat[] = [];
  const longRunning: AffectedSeat[] = [];
  const unread: Array<{ seat: Seat; run: Run; revision: string; completed: string }> = [];
  const failed: typeof unread = [];
  const seen = new Set<string>();
  for (const seat of seats) {
    const own = runsOf.get(seat.id) ?? [];
    const sent = messagesOf.get(seat.id) ?? [];
    const opening = new Map(sent.map((m) => [m.id, m]));
    const anchor = new Map<string, string>();
    for (const m of sent) {
      if (m.sender !== seat.owner || m.at < seat.floor) continue;
      anchor.set(m.id, m.id);
      if (m.run) anchor.set(m.run, m.id);
    }
    const byRun = new Map<string, string>();
    let previous: string | undefined;
    // Words added to a running turn give it a second order, and either can name its report.
    const orders = new Map(
      own.map((run) => {
        const m = run.ask ? opening.get(run.ask) : undefined;
        const order: string | undefined =
          anchor.get(run.id) ??
          (run.ask ? anchor.get(run.ask) : undefined) ??
          followHubRun(
            byRun,
            previous,
            run.recovery,
            !!m?.wake && seat.line,
            m?.attributed == null ? undefined : m.origin,
          );
        previous = order;
        if (order !== undefined) byRun.set(run.id, order);
        return [
          run.id,
          order === undefined ? [] : [...new Set([run.revision ?? run.ask ?? order, order])],
        ];
      }),
    );
    const done = own.filter((run) => run.status === "completed" && run.completed !== null);

    // The same key twice, or one run under both the order's key and its own.
    let worst: AffectedSeat | undefined;
    for (const run of done) {
      const all = new Map<string, Receipt>();
      let certain = true;
      let sameKey = false;
      for (const order of orders.get(run.id) ?? []) {
        const siblings = done.filter((other) => orders.get(other.id)?.includes(order));
        const base = receiptsOf(seat.owner, reportKey(order)).filter(
          (receipt) =>
            siblings.findLast((other) => ms(other.completed) <= ms(receipt.at))?.id === run.id,
        );
        const exact = receiptsOf(seat.owner, completionKey(order, run.id));
        seen.add(`${seat.owner}\n${reportKey(order)}`);
        seen.add(`${seat.owner}\n${completionKey(order, run.id)}`);
        for (const receipt of [...base, ...exact]) all.set(receipt.id, receipt);
        // The order's own key does not name the run, so among several runs it is inferred.
        if (base.length > 0 && siblings.length > 1) certain = false;
        if (base.length > 1 || exact.length > 1) sameKey = true;
      }
      const last = [...all.values()].toSorted((a, b) => a.at.localeCompare(b.at)).at(-1);
      if (all.size < 2 || !last || !within(last.at, RULES.duplicate_reports.windowHours)) continue;
      if (!worst || all.size > worst.count)
        worst = affected(
          seat,
          sameKey ? "same_receipt" : "second_receipt",
          last.at,
          all.size,
          sameKey || certain ? "confirmed" : "risk",
        );
    }
    if (worst) duplicates.push(worst);

    const latest = own.at(-1);
    const owner = owners.get(seat.owner);
    if (seat.closed || !latest || !owner || owner.closed) continue;
    if (ACTIVE.includes(latest.status)) {
      if (nowMs - ms(latest.requested) >= RULES.long_running.threshold * MINUTE)
        longRunning.push(affected(seat, "still_open", latest.requested));
      continue;
    }
    const named = orders.get(latest.id) ?? [];
    if (named[0] === undefined || latest.completed === null) continue;
    const entry = { seat, run: latest, revision: named[0], completed: latest.completed };
    const waited = (nowMs - ms(latest.completed)) / MINUTE;
    if (latest.status === "completed") {
      const rule = RULES.undelivered;
      const known = named.some(
        (order) =>
          receiptsOf(seat.owner, completionKey(order, latest.id)).length > 0 ||
          receiptsOf(seat.owner, reportKey(order)).some(
            (receipt) => ms(receipt.at) >= ms(latest.completed),
          ),
      );
      if (
        !known &&
        waited >= rule.threshold * (owner.busy ? rule.factor : 1) &&
        within(latest.completed, rule.windowHours)
      )
        unread.push(entry);
    } else if (["failed", "cancelled", "interrupted"].includes(latest.status)) {
      const rule = RULES.failure_unreported;
      if (
        seat.recovering !== latest.id &&
        waited >= rule.threshold &&
        within(latest.completed, rule.windowHours) &&
        !(messagesOf.get(seat.id) ?? []).some(
          (message) =>
            receiptsOf(seat.owner, reportKey(`${reportKey(message.id)}:${latest.id}`)).length > 0,
        )
      )
        failed.push(entry);
    }
  }
  // Keys of older or removed work still show a repeat, on the coordinator's own row.
  const repeats = groupBy(
    [...told].filter(
      ([slot, group]) =>
        !seen.has(slot) &&
        new Set(group.map((receipt) => receipt.id)).size > 1 &&
        within(group.at(-1)!.at, RULES.duplicate_reports.windowHours),
    ),
    ([slot]) => slot.slice(0, slot.indexOf("\n")),
  );
  for (const [id, groups] of repeats) {
    const owner = owners.get(id);
    if (owner)
      duplicates.push(
        affected(
          owner,
          "same_receipt",
          groups.at(-1)![1].at(-1)!.at,
          Math.max(...groups.map(([, group]) => group.length)),
          "confirmed",
        ),
      );
  }

  // Missing receipts prove nothing when the receipts themselves cannot be read.
  const read =
    unread.length === 0
      ? new Set<string>()
      : yield* delivered(
          sql,
          unread.map(({ seat, run, revision, completed }) => ({
            owner: seat.owner,
            thread: seat.id,
            run: run.id,
            revision,
            completedAt: completed,
          })),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Collaboration receipts were unreadable", cause).pipe(
              Effect.as(null),
            ),
          ),
        );
  const undelivered =
    read &&
    unread
      .filter(({ run }) => !read.has(run.id))
      .map(({ seat, completed }) =>
        affected(seat, owners.get(seat.owner)?.busy ? "owner_busy" : "owner_idle", completed),
      );
  const stuck = new Set(undelivered?.map((seat) => seat.threadId));
  const failures = failed.map(({ seat, completed }) =>
    // A coordinator that finished but was not heard may be held back by this very failure.
    affected(seat, stuck.has(seat.owner) ? "holds_owner" : "not_reported", completed),
  );

  const growth: AffectedSeat[] = [];
  const launched = seats.filter((seat) => !seat.line && seat.created >= since);
  for (const [id, group] of groupBy(launched, (seat) => seat.owner)) {
    const rule = RULES.seat_growth;
    const recent = group.filter((seat) => within(seat.created, rule.windowHours));
    const before = group.filter((seat) => ms(seat.created) < nowMs - rule.windowHours * HOUR);
    const limit =
      before.length === 0
        ? rule.threshold * 2
        : Math.max(rule.threshold, (before.length / BASELINE_DAYS) * rule.factor);
    const owner = owners.get(id);
    if (owner && recent.length >= limit)
      growth.push(
        affected(
          owner,
          "new_seats",
          recent.reduce((first, seat) => (seat.created < first ? seat.created : first), iso(nowMs)),
          recent.length,
        ),
      );
  }

  return {
    checkedAt: iso(nowMs),
    signals: [
      signal("duplicate_reports", duplicates),
      signal("undelivered", undelivered),
      signal("long_running", longRunning),
      signal("failure_unreported", failures),
      signal("seat_growth", growth),
    ],
  } satisfies CollaborationHealthReport;
});

/** How long an opened page may show the last result. */
export const HEALTH_PAGE_AGE_MS = 10 * MINUTE;
/** Clicks closer together than this share one check. */
export const HEALTH_REFRESH_AGE_MS = 15_000;
const BACKGROUND_AGE_MS = 30 * MINUTE;
const STARTUP_DELAY_MS = 4 * MINUTE;

interface Cached {
  readonly lock: Semaphore.Semaphore;
  at: number;
  report: CollaborationHealthReport | undefined;
}
// One result per database, shared by every connection and the background check.
const cache = new WeakMap<SqlClient.SqlClient, Cached>();

export const lastHealth = (sql: SqlClient.SqlClient) => cache.get(sql)?.report;

/** The last result, or a new one when it is older than `maxAgeMs`. A failed check says so. */
export const collaborationHealth = Effect.fn("collaborationHealth.read")(function* (
  sql: SqlClient.SqlClient,
  hubs: ServerSettings["collaboration"]["hubs"],
  maxAgeMs: number,
  delivered: typeof readDeliveredRuns,
) {
  let entry = cache.get(sql);
  if (!entry) {
    entry = { lock: Semaphore.makeUnsafe(1), at: 0, report: undefined };
    cache.set(sql, entry);
  }
  const current = entry;
  return yield* current.lock.withPermits(1)(
    Effect.gen(function* () {
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      if (current.report && nowMs - current.at < maxAgeMs) return current.report;
      const report = yield* checkCollaboration(sql, hubs, nowMs, delivered).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Collaboration check failed", cause).pipe(
            Effect.as({
              checkedAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
              signals: KINDS.map((kind) => signal(kind, null)),
            } satisfies CollaborationHealthReport),
          ),
        ),
      );
      const summary = (value: CollaborationHealthReport | undefined) =>
        (value?.signals ?? [])
          .filter(({ level }) => level === "risk" || level === "confirmed")
          .map(({ kind, level, count }) => `${kind}=${level}:${count}`)
          .join(" ");
      const found = summary(report);
      if (found !== "" && found !== summary(current.report))
        yield* Effect.logWarning(`Collaboration check: ${found}`);
      current.at = nowMs;
      current.report = report;
      return report;
    }),
  );
});

/** Runs on the maintenance tick, whether or not automatic archiving is on. */
export const makeHealthTick = Effect.fn("collaborationHealth.makeTick")(function* (
  sql: SqlClient.SqlClient,
  hubs: Effect.Effect<ServerSettings["collaboration"]["hubs"], ServerSettingsError>,
  delivered: typeof readDeliveredRuns,
) {
  const startedMs = DateTime.toEpochMillis(yield* DateTime.now);
  return Effect.gen(function* () {
    if (DateTime.toEpochMillis(yield* DateTime.now) - startedMs < STARTUP_DELAY_MS) return;
    yield* collaborationHealth(sql, yield* hubs, BACKGROUND_AGE_MS, delivered);
  }).pipe(Effect.catchCause((cause) => Effect.logWarning("Collaboration check skipped", cause)));
});
