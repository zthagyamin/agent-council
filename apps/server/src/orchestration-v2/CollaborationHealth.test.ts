import { describe, expect, it } from "@effect/vitest";
import {
  type CollaborationHealthReport,
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { layerMemory } from "../persistence/Sqlite.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { TerminalManager } from "../terminal/Manager.ts";
import {
  checkCollaboration,
  collaborationHealth,
  HEALTH_PAGE_AGE_MS,
  HEALTH_REFRESH_AGE_MS,
  lastHealth,
} from "./CollaborationHealth.ts";
import { reportKey, reportMessageId } from "./hub.ts";
import { completionKey, readDeliveredRuns } from "./HubDelivery.ts";
import { OrchestratorV2 } from "./Orchestrator.ts";
import * as ThreadLifecycle from "./ThreadLifecycle.ts";
import { ThreadManagementService } from "./ThreadManagementService.ts";
import { ThreadViewers } from "./ThreadViewers.ts";

const NOW = Date.parse("2026-03-10T12:00:00.000Z");
const ago = (minutes: number) => DateTime.formatIso(DateTime.makeUnsafe(NOW - minutes * 60_000));
const HOUR = 60;
const DAY = 24 * HOUR;
type Hubs = ServerSettings["collaboration"]["hubs"];
const nothingRead = () => Effect.succeed(new Set<string>());

const setup = Effect.gen(function* () {
  yield* TestClock.setTime(NOW);
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO projection_projects (project_id,title,workspace_root,scripts_json,created_at,updated_at) VALUES ('p','Example','/p','[]',${ago(0)},${ago(0)})`;
  const thread = (id: string, created: number, payload: object = {}, archived = false) =>
    sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,archived_at,payload_json) VALUES(${id},'p',${`Title ${id}`},'codex','full-access','default',${ago(created)},${ago(created)},${archived ? ago(created) : null},${JSON.stringify(payload)})`;
  const order = (id: string, seat: string, at: number, sender: string, run: string | null = null) =>
    sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json) VALUES (${id},${seat},${run},'user',0,${ago(at)},${ago(at)},${JSON.stringify(sender === "user" ? { createdBy: "user" } : { createdBy: "agent", creationSource: "mcp", senderThreadId: sender })})`;
  const run = (
    id: string,
    seat: string,
    ordinal: number,
    status: string,
    requested: number,
    completed: number | null,
    ask = seat,
  ) =>
    sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json) VALUES(${id},${seat},${ordinal},'codex',${status},${ago(requested)},${completed === null ? null : ago(completed)},${JSON.stringify({ userMessageId: ask })})`;
  /** A chat `owner` launched, with one run that ended `ended` minutes ago. */
  const seat = Effect.fnUntraced(function* (
    name: string,
    owner: string,
    status: string,
    ended: number | null,
    payload: object = {},
    archived = false,
  ) {
    const id = `mcp:launch:${name}`;
    const start = (ended ?? 0) + 10;
    yield* thread(id, start, { deliveryClaim: { owner }, ...payload }, archived);
    yield* order(id, id, start, owner);
    yield* run(`run:${name}`, id, 1, status, start, ended);
    return id;
  });
  const report = (owner: string, at: number, ...keys: string[]) =>
    sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json) VALUES (${reportMessageId(keys)},${owner},null,'user',0,${ago(at)},${ago(at)},'{"creationSource":"server","createdBy":"agent"}')`;
  const check = (
    hubs: Hubs = {},
    delivered: Parameters<typeof checkCollaboration>[3] = nothingRead,
  ) => checkCollaboration(sql, hubs, NOW, delivered);
  yield* thread("root", 30 * DAY);
  return { sql, thread, order, run, seat, report, check };
});
const pick = (
  report: CollaborationHealthReport,
  kind: CollaborationHealthReport["signals"][number]["kind"],
) => {
  const found = report.signals.find((signal) => signal.kind === kind)!;
  return {
    level: found.level,
    seats: found.seats.map((seat) => [seat.threadId, seat.detail, seat.count, seat.level]),
  };
};
const ok = { level: "ok", seats: [] };

describe("collaboration health", () => {
  it.effect("does not attach private or scheduled work on a line to an earlier order", () =>
    Effect.gen(function* () {
      const { sql, seat, order, run, report, check } = yield* setup;
      const line = yield* seat("line", "root", "completed", 160);
      yield* report("root", 155, completionKey(line, "run:line"));
      yield* order("direct", line, 145, "user", "run:private");
      yield* run("run:private", line, 2, "completed", 145, 135, "direct");
      const wake = reportMessageId([reportKey("leaf")]);
      yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json) VALUES (${wake},${line},'run:wake','user',0,${ago(120)},${ago(120)},'{"createdBy":"agent","creationSource":"server","notification":{"hubSourceRunId":"run:private"}}')`;
      yield* run("run:wake", line, 3, "completed", 120, 100, wake);
      const config = {
        root: { ledger: "/l" },
        [line]: { ledger: "/branch", parent: ThreadId.make("root") },
      };
      expect(pick(yield* check(config), "undelivered")).toEqual(ok);
      yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.notification.hubSourceRunId','run:line') WHERE message_id=${wake}`;
      expect(pick(yield* check(config), "undelivered").level).toBe("risk");
      yield* run("run:scheduled", line, 4, "failed", 85, 70, "schedule");
      expect(pick(yield* check(config), "failure_unreported")).toEqual(ok);
    }).pipe(Effect.provide(layerMemory)),
  );
  it.effect("is quiet when nothing is wrong", () =>
    Effect.gen(function* () {
      const { seat, report, check } = yield* setup;
      const id = yield* seat("a", "root", "completed", HOUR);
      yield* report("root", 59, completionKey(id, "run:a"));
      const result = yield* check();
      expect(result.checkedAt).toBe(ago(0));
      expect(result.signals.map(({ level, count }) => [level, count])).toEqual(
        Array.from({ length: 5 }, () => ["ok", 0]),
      );
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("confirms a run reported twice and only suspects one it has to infer", () =>
    Effect.gen(function* () {
      const { seat, run, report, check } = yield* setup;
      const twice = yield* seat("twice", "root", "completed", HOUR);
      yield* report("root", 59, reportKey(twice));
      yield* report("root", 50, completionKey(twice, "run:twice"));

      const same = yield* seat("same", "root", "completed", HOUR);
      yield* report("root", 58, completionKey(same, "run:same"));
      yield* report("root", 57, completionKey(same, "run:same"), reportKey("other"));

      // One order, two rounds, each reported once under its own form of key.
      const rounds = yield* seat("rounds", "root", "completed", 3 * HOUR);
      yield* run("run:rounds2", rounds, 2, "completed", 2 * HOUR, HOUR);
      yield* report("root", 170, reportKey(rounds));
      yield* report("root", 56, completionKey(rounds, "run:rounds2"));

      // The order's key came after the second round, which was then reported again.
      const inferred = yield* seat("inferred", "root", "completed", 3 * HOUR);
      yield* run("run:inferred2", inferred, 2, "completed", 2 * HOUR, HOUR);
      yield* report("root", 55, reportKey(inferred));
      yield* report("root", 54, completionKey(inferred, "run:inferred2"));

      // Older than the window.
      const old = yield* seat("old", "root", "completed", 2 * DAY);
      yield* report("root", 47 * HOUR, reportKey(old));
      yield* report("root", 46 * HOUR, completionKey(old, "run:old"));

      const result = pick(yield* check(), "duplicate_reports");
      expect(result.level).toBe("confirmed");
      expect(result.seats).toHaveLength(3);
      expect(result.seats).toEqual(
        expect.arrayContaining([
          [twice, "second_receipt", 2, "confirmed"],
          [same, "same_receipt", 2, "confirmed"],
          [inferred, "second_receipt", 2, "risk"],
        ]),
      );
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("flags finished work without a receipt, and waits longer for a busy coordinator", () =>
    Effect.gen(function* () {
      const { sql, thread, order, run, seat, report, check } = yield* setup;
      const lost = yield* seat("lost", "root", "completed", 31);
      yield* seat("fresh", "root", "completed", 29);
      yield* seat("read", "root", "completed", 40);
      yield* seat("ancient", "root", "completed", 73 * HOUR);
      yield* seat("archived", "root", "completed", HOUR, {}, true);
      const told = yield* seat("told", "root", "completed", 45);
      yield* report("root", 44, reportKey(told));
      // The user spoke last in this chat, so its answer is not owed to the coordinator.
      const direct = yield* seat("direct", "root", "completed", 90);
      yield* order("typed", direct, 80, "user");
      yield* run("run:direct2", direct, 2, "completed", 80, 70, "typed");
      yield* thread("gone", 30 * DAY, {}, true);
      yield* seat("orphan", "gone", "completed", HOUR);
      yield* thread("busy", 30 * DAY);
      yield* run("run:busy", "busy", 1, "running", 5, null, "x");
      yield* seat("queued", "busy", "completed", HOUR);
      const late = yield* seat("late", "busy", "completed", 121);

      const asked: string[] = [];
      const result = yield* check({}, (_sql, pairs) => {
        asked.push(...pairs.map((pair) => pair.run));
        expect(pairs.find((pair) => pair.run === "run:lost")).toEqual({
          owner: "root",
          thread: lost,
          run: "run:lost",
          revision: lost,
          completedAt: ago(31),
        });
        return Effect.succeed(new Set(["run:read"]));
      });
      expect(asked.toSorted()).toEqual(["run:late", "run:lost", "run:read"]);
      expect(pick(result, "undelivered")).toEqual({
        level: "risk",
        seats: [
          [late, "owner_busy", 1, "risk"],
          [lost, "owner_idle", 1, "risk"],
        ],
      });

      // Unreadable receipts are no evidence of a missing one.
      const blind = yield* check({}, () => sql`SELECT * FROM missing_table` as never);
      expect(pick(blind, "undelivered")).toEqual({ level: "unknown", seats: [] });
      expect(pick(blind, "duplicate_reports")).toEqual(ok);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect(
    "accepts the receipts the server records, also after words added to a running turn",
    () =>
      Effect.gen(function* () {
        const { sql, order, seat, report, check } = yield* setup;
        const item = (
          id: string,
          thread: string,
          run: string,
          type: string,
          at: number,
          data: object,
        ) =>
          sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json) VALUES (${id},${thread},${run},1,${type},'completed',${ago(at)},${JSON.stringify(data)})`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json) VALUES('run:root','root',1,'codex','completed',${ago(50)},${ago(35)},'{}')`;
        const read = yield* seat("read", "root", "completed", 40);
        yield* order("added", read, 45, "root", "run:read");
        yield* item("answer", read, "run:read", "assistant_message", 40, {
          messageId: "answer-message",
          text: "Done",
        });
        yield* item("tool", "root", "run:root", "dynamic_tool", 36, {
          toolName: "mcp__t3-code__t3_thread_read",
          input: { threadId: read },
          output: {
            thread: { threadId: read },
            items: [
              {
                type: "assistant_message",
                visibility: "local",
                sourceThreadId: read,
                status: "completed",
                createdBy: "agent",
                textTruncated: false,
                runId: "run:read",
                itemId: "answer",
                messageId: "answer-message",
                text: "Done",
              },
            ],
          },
        });
        expect(pick(yield* check({}, readDeliveredRuns), "undelivered")).toEqual(ok);

        // The first words and the added ones name the same run, so two receipts are a repeat.
        yield* report("root", 39, completionKey(read, "run:read"));
        expect(pick(yield* check(), "undelivered")).toEqual(ok);
        expect(pick(yield* check(), "duplicate_reports")).toEqual(ok);
        yield* report("root", 38, completionKey("added", "run:read"));
        expect(pick(yield* check(), "duplicate_reports")).toEqual({
          level: "confirmed",
          seats: [[read, "second_receipt", 2, "confirmed"]],
        });
      }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("flags runs that stay open for hours", () =>
    Effect.gen(function* () {
      const { sql, seat, check } = yield* setup;
      const id = yield* seat("slow", "root", "running", null);
      expect(pick(yield* check(), "long_running")).toEqual(ok);
      yield* sql`UPDATE orchestration_v2_projection_runs SET requested_at=${ago(6 * HOUR)}`;
      expect(pick(yield* check(), "long_running")).toEqual({
        level: "risk",
        seats: [[id, "still_open", 1, "risk"]],
      });
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("tells a failure nobody heard of from one that may hold its coordinator back", () =>
    Effect.gen(function* () {
      const { thread, order, run, seat, report, check } = yield* setup;
      yield* thread("branch", 30 * DAY);
      yield* order("stage", "branch", 5 * HOUR, "root");
      yield* run("run:branch", "branch", 1, "completed", 5 * HOUR, 2 * HOUR, "stage");
      const holding = yield* seat("holding", "branch", "failed", 4 * HOUR);
      const alone = yield* seat("alone", "root", "cancelled", 5 * HOUR);
      const told = yield* seat("told", "root", "failed", HOUR);
      yield* report("root", 59, reportKey(`${reportKey(told)}:run:told`));
      yield* seat("limit", "root", "failed", HOUR, {
        deliveryClaim: { owner: "root" },
        limitRecovery: { autoResume: true, runId: "run:limit" },
      });
      const again = yield* seat("again", "root", "failed", HOUR);
      yield* run("run:again2", again, 2, "completed", 50, 40);
      yield* report("root", 39, completionKey(again, "run:again2"));

      const hubs: Hubs = {
        root: { ledger: "/l" },
        branch: { ledger: "/b", parent: ThreadId.make("root") },
      };
      expect(pick(yield* check(hubs), "failure_unreported")).toEqual({
        level: "risk",
        seats: [
          [alone, "not_reported", 1, "risk"],
          [holding, "holds_owner", 1, "risk"],
        ],
      });
      // A failed run has no answer to receive, so it is never looked up among the answers.
      yield* check(hubs, (_sql, pairs) => {
        expect(pairs.map((pair) => pair.run)).toEqual(["run:branch"]);
        return nothingRead();
      });
      // Work from before the branch was adopted was followed without reports.
      const later: Hubs = {
        root: { ledger: "/l" },
        branch: { ledger: "/b", parent: ThreadId.make("root"), since: ago(HOUR) },
      };
      expect(pick(yield* check(later), "undelivered")).toEqual(ok);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("compares new seats with the coordinator's own week", () =>
    Effect.gen(function* () {
      const { thread, check } = yield* setup;
      yield* Effect.forEach(["steady", "burst", "new", "newer"], (id) => thread(id, 30 * DAY));
      const launch = (owner: string, count: number, at: number) =>
        Effect.forEach(Array.from({ length: count }), (_, index) =>
          thread(`mcp:launch:${owner}:${at}:${index}`, at, { deliveryClaim: { owner } }, true),
        );
      yield* launch("steady", 35, 3 * DAY);
      yield* launch("steady", 14, HOUR);
      yield* launch("burst", 28, 3 * DAY);
      yield* launch("burst", 12, HOUR);
      yield* launch("new", 23, HOUR);
      yield* launch("newer", 24, HOUR);
      expect(pick(yield* check(), "seat_growth")).toEqual({
        level: "risk",
        seats: [
          ["burst", "new_seats", 12, "risk"],
          ["newer", "new_seats", 24, "risk"],
        ],
      });
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("never opens turn items, survives damaged rows and lists a bounded number", () =>
    Effect.gen(function* () {
      const { sql, seat, check } = yield* setup;
      yield* Effect.forEach(Array.from({ length: 450 }), (_, index) =>
        seat(`n${index}`, "root", "completed", 40),
      );
      yield* sql`UPDATE orchestration_v2_projection_runs SET payload_json='{' WHERE run_id='run:n1'`;
      yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json='{}' WHERE message_id='mcp:launch:n2'`;
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json='{}' WHERE thread_id='mcp:launch:n3'`;
      yield* sql`DROP TABLE orchestration_v2_projection_turn_items`;
      const found = (yield* check()).signals.find(({ kind }) => kind === "undelivered")!;
      // All three lack reliable linkage. Do not infer an order from timestamps alone.
      expect(found.count).toBe(447);
      expect(found.seats.some((s) => s.threadId === "mcp:launch:n1")).toBe(false);
      expect(found.seats).toHaveLength(20);
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("shares one result until it is old and says when a check failed", () =>
    Effect.gen(function* () {
      const { sql, seat } = yield* setup;
      yield* seat("a", "root", "completed", 40);
      let reads = 0;
      const read = (maxAge: number) =>
        collaborationHealth(sql, {}, maxAge, () => {
          reads++;
          return nothingRead();
        });
      yield* Effect.all([read(HEALTH_PAGE_AGE_MS), read(HEALTH_PAGE_AGE_MS)], {
        concurrency: "unbounded",
      });
      yield* read(HEALTH_REFRESH_AGE_MS);
      expect(reads).toBe(1);
      yield* TestClock.adjust("16 seconds");
      yield* read(HEALTH_PAGE_AGE_MS);
      expect(reads).toBe(1);
      yield* read(HEALTH_REFRESH_AGE_MS);
      expect(reads).toBe(2);
      yield* sql`DROP TABLE orchestration_v2_projection_runs`;
      yield* TestClock.adjust("11 minutes");
      expect((yield* read(HEALTH_PAGE_AGE_MS)).signals.map(({ level }) => level)).toEqual(
        Array.from({ length: 5 }, () => "unknown"),
      );
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("runs on the maintenance tick after a delay with archiving off, and never acts", () =>
    Effect.gen(function* () {
      const { sql, seat } = yield* setup;
      yield* seat("a", "root", "completed", 40);
      const acted = () => Effect.die("the check must not act");
      yield* Layer.build(ThreadLifecycle.layer).pipe(
        Effect.provideService(ServerSettingsService, {
          getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
          updateSettings: acted,
        } as never),
        Effect.provideService(OrchestratorV2, { dispatch: acted } as never),
        Effect.provideService(ThreadManagementService, { withPeerLaunchLock: acted } as never),
        Effect.provideService(ThreadViewers, { isViewed: () => false } as never),
        Effect.provideService(TerminalManager, { hasActiveSubprocess: acted } as never),
        Effect.provideService(
          SecureRandom.SecureRandom,
          SecureRandom.make((size) => new Uint8Array(size)),
        ),
      );
      yield* TestClock.adjust("1 minute");
      expect(lastHealth(sql)).toBeUndefined();
      yield* TestClock.adjust("4 minutes");
      const first = lastHealth(sql);
      expect(first?.signals.find(({ kind }) => kind === "undelivered")?.level).toBe("risk");
      yield* TestClock.adjust("25 minutes");
      expect(lastHealth(sql)).toBe(first);
      yield* TestClock.adjust("10 minutes");
      expect(lastHealth(sql)?.checkedAt).not.toBe(first?.checkedAt);
    }).pipe(Effect.scoped, Effect.provide(layerMemory)),
  );
});
