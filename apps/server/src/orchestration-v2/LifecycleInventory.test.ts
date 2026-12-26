import { it, expect } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  type OrchestrationV2ThreadShell,
  ThreadId,
} from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { layerMemory } from "../persistence/Sqlite.ts";
import { reportKey, reportMessageId } from "./hub.ts";
import { makeLifecycle } from "./ThreadLifecycle.ts";
import { LifecycleGuard } from "./LifecycleGuard.ts";

it.effect(
  "previews without writing, refuses stale or undelivered tasks and honors a concurrent change",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const id = "mcp:launch:example";
      const old = "2026-01-01T00:00:00.000Z";
      yield* TestClock.setTime(Date.parse("2026-02-01T00:00:00Z"));
      yield* sql`INSERT INTO projection_projects (project_id,title,workspace_root,scripts_json,created_at,updated_at) VALUES ('p','Example','/p','[]',${old},${old})`;
      for (const threadId of ["root", id]) {
        const data = {
          id: threadId,
          projectId: "p",
          title: "Example",
          providerInstanceId: "codex",
          modelSelection: { instanceId: "codex", model: "gpt-5" },
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          activeProviderThreadId: "provider-fixture",
          lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
          forkedFrom: null,
          createdBy: "agent",
          creationSource: "mcp",
          createdAt: old,
          updatedAt: old,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          deletedAt: null,
          lastVisitedAt: null,
          ...(threadId === id
            ? {
                executionRole: "research",
                deliveryClaim: {
                  role: "research",
                  owner: "root",
                  revision: id,
                  label: "Example",
                  deliverable: "sample",
                  isolated: true,
                  advisory: true,
                  resources: [],
                  writePaths: [],
                },
              }
            : {}),
        };
        yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json,provider_instance_id) VALUES(${threadId},'p','Example','codex','full-access','default',${old},${old},${JSON.stringify(data)},'codex')`;
        yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json,provider_instance_id) VALUES(${threadId},${threadId},1,'codex','completed',${old},${old},${JSON.stringify({ userMessageId: threadId })},'codex')`;
      }
      yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json) VALUES (${id},${id},${id},'user',0,${old},${old},'{"senderThreadId":"root","createdBy":"agent","creationSource":"mcp"}')`;
      let config: ServerSettings = DEFAULT_SERVER_SETTINGS,
        viewing = false,
        startViewing = false,
        archived = 0,
        terminal = false;
      const service = makeLifecycle(
        sql,
        {
          getSettings: Effect.sync(() => config),
          updateSettings: (patch) =>
            Effect.sync(() => (config = applyServerSettingsPatch(config, patch))),
        },
        {
          getThreadShell: () =>
            Effect.succeed({
              status: "completed",
              latestRunId: id,
            } as unknown as OrchestrationV2ThreadShell),
          getRunAnswerState: () => Effect.succeed({ unanswered: false, toolCalls: 2 }),
          dispatch: () =>
            Effect.gen(function* () {
              const g = yield* LifecycleGuard;
              if (!g) return yield* Effect.die("missing guard");
              if (startViewing) viewing = true;
              if (yield* g.check) archived++;
              return {} as never;
            }),
        },
        { withPeerLaunchLock: (_id: ThreadId, work) => work },
        { isViewed: () => viewing },
        { hasActiveSubprocess: () => Effect.succeed(terminal) },
        SecureRandom.make((size) => new Uint8Array(size).fill(1)),
      );
      const preview = service.request({ action: "preview" });
      const row = Effect.map(preview, (x) => x.rows.find((r) => r.threadId === id)!);
      expect((yield* row).eligible).toBe(false);
      // A legacy launch can be listed for manual inspection, never auto-archived.
      const [before] = yield* sql<{
        payload: string;
      }>`SELECT payload_json payload FROM orchestration_v2_projection_threads WHERE thread_id=${id}`;
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=json_remove(payload_json,'$.deliveryClaim') WHERE thread_id=${id}`;
      expect(yield* row).toMatchObject({
        legacyReview: true,
        eligible: false,
        reusable: false,
        reason: "protected",
      });
      viewing = true;
      expect((yield* row).legacyReview).toBeUndefined();
      viewing = false;
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=${before!.payload} WHERE thread_id=${id}`;
      expect((yield* row).legacyReview).toBeUndefined();
      // The ordinary wait path never inserts a hub report when an answer was already returned.
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
      VALUES ('agent-final',${id},${id},1,'assistant_message','completed',${old},'{"phase":"final_answer","text":"Complete","messageId":"m1"}')`;
      const wait = {
        toolName: "t3-code-direct.t3_thread_wait",
        input: { threadId: id, runId: id },
        output: {
          threadId: id,
          runId: id,
          timedOut: false,
          status: "completed",
          peerReply: { messageId: "m1", revision: id, text: "Complete" },
        },
      };
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
      VALUES ('seen','root','root',1,'dynamic_tool','completed',${old},${JSON.stringify(wait)})`;
      expect(yield* row).toMatchObject({ eligible: true, reason: "temporary" });
      yield* sql`UPDATE orchestration_v2_projection_turn_items SET status='failed' WHERE turn_item_id='seen'`;
      expect((yield* row).eligible).toBe(false);
      yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE turn_item_id IN ('agent-final','seen')`;
      const receipt = reportMessageId([reportKey(id)]);
      yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json) VALUES (${receipt},'root','root','user',0,${old},${old},'{"creationSource":"server"}')`;
      // A completion notification with only commentary is not evidence of a final answer.
      expect((yield* row).eligible).toBe(false);
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
      VALUES ('answer',${id},${id},1,'assistant_message','completed',${old},'{"phase":"final_answer","text":"Complete"}')`;
      // Server-shaped ids and a partial marker alone are insufficient.
      expect((yield* row).eligible).toBe(false);
      yield* sql`UPDATE orchestration_v2_projection_messages SET payload_json=json_set(payload_json,'$.createdBy','agent') WHERE message_id=${receipt}`;
      expect(yield* row).toMatchObject({
        eligible: true,
        reason: "temporary",
        state: "sleeping",
        project: "Example",
      });
      expect((yield* row).bytes).toBe(-1);
      expect((yield* service.request({ action: "preview", measure: true })).rows[0]?.bytes).toBe(0);
      yield* service.sweep;
      expect(archived).toBe(0);
      expect(
        yield* Effect.isFailure(
          service.request({ action: "configure", enabled: true, intervalHours: 1 }),
        ),
      ).toBe(true);
      expect(
        (yield* service.request({ action: "configure", enabled: true, intervalHours: 6 })).enabled,
      ).toBe(true);
      expect(archived).toBe(0);
      terminal = true;
      expect((yield* row).eligible).toBe(false);
      terminal = false;
      startViewing = true;
      yield* service.sweep;
      expect(archived).toBe(0);
      startViewing = false;
      viewing = false;
      yield* service.sweep;
      expect(archived).toBe(1);
      expect(
        yield* Effect.isFailure(
          service.request({ action: "restore", threadId: id, updatedAt: old }),
        ),
      ).toBe(true);
      expect(
        yield* Effect.isFailure(
          service.request({ action: "handoff", threadId: id, updatedAt: "stale" }),
        ),
      ).toBe(true);
      expect(
        (yield* service.request({ action: "handoff", threadId: id, updatedAt: old })).handoff,
      ).toContain(id);
      // A single provider instance can serve two reviewer families.
      const newer = "mcp:launch:review2";
      const later = "2026-01-02T00:00:00.000Z";
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=json_set(json_remove(payload_json,'$.deliveryClaim.isolated'),'$.deliveryClaim.role','reviewer','$.executionRole','reviewer','$.modelSelection.model','claude-opus') WHERE thread_id=${id}`;
      yield* sql`INSERT INTO orchestration_v2_projection_threads(thread_id,project_id,title,default_provider,runtime_mode,interaction_mode,created_at,updated_at,payload_json,provider_instance_id) SELECT ${newer},project_id,title,default_provider,runtime_mode,interaction_mode,${later},${later},json_set(payload_json,'$.id',${newer},'$.createdAt',${later},'$.updatedAt',${later},'$.deliveryClaim.revision',${newer},'$.modelSelection.model','gemini-carbon'),provider_instance_id FROM orchestration_v2_projection_threads WHERE thread_id=${id}`;
      yield* sql`INSERT INTO orchestration_v2_projection_runs(run_id,thread_id,ordinal,provider,status,requested_at,completed_at,payload_json,provider_instance_id) VALUES(${newer},${newer},1,'codex','completed',${later},${later},${JSON.stringify({ userMessageId: newer })},'codex')`;
      yield* sql`INSERT INTO orchestration_v2_projection_messages(message_id,thread_id,run_id,role,streaming,created_at,updated_at,payload_json) VALUES (${newer},${newer},${newer},'user',0,${later},${later},'{"senderThreadId":"root","createdBy":"agent","creationSource":"mcp"}'),(${reportMessageId([reportKey(newer)])},'root','root','user',0,${later},${later},'{"creationSource":"server","createdBy":"agent"}')`;
      yield* sql`INSERT INTO orchestration_v2_projection_turn_items(turn_item_id,thread_id,run_id,ordinal,type,status,updated_at,payload_json)
      VALUES ('answer2',${newer},${newer},1,'assistant_message','completed',${later},'{"text":"Complete"}')`;
      expect((yield* row).eligible).toBe(false);
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.modelSelection.model','claude-sonnet') WHERE thread_id=${newer}`;
      expect((yield* row).eligible).toBe(true);
      yield* sql`UPDATE orchestration_v2_projection_threads SET payload_json=json_set(payload_json,'$.deliveryClaim.workstream','new-topic') WHERE thread_id=${newer}`;
      // Ordinary controllers reuse the role across topics, registered hubs keep a separate seat.
      expect((yield* row).eligible).toBe(true);
      config = {
        ...config,
        collaboration: { ...config.collaboration, hubs: { root: { ledger: "/ledger" } } },
      };
      expect((yield* row).eligible).toBe(false);
      config = {
        ...config,
        collaboration: {
          ...config.collaboration,
          hubs: { root: { ledger: "/ledger", lines: { [ThreadId.make(id)]: { since: old } } } },
        },
      };
      expect((yield* row).reason).toBe("hub");
    }).pipe(Effect.provide(layerMemory)),
);
