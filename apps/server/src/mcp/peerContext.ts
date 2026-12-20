import type { OrchestrationV2ThreadShell, RunId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";
import { unavailable } from "./threadAccess.ts";
import { audioHistory, needsAudioCheck } from "../provider/CodexAudioHistory.ts";
const CHECK_AFTER = 5;
const ROTATE_AFTER = 8;
const ROTATE_IN_ONE_RUN = 3;
export const checkNote =
  "\n\nVerify the current scope, key decisions and completed work against the brief and artifacts before proceeding. If essential context is missing, stop and report the gap to the coordinator.";

export const contextRisk = Effect.fn("mcp.peerContextRisk")(function* (
  threads: Pick<ThreadManagementServiceShape, "getThreadRecords">,
  thread: OrchestrationV2ThreadShell,
) {
  const active = thread.activeProviderThreadId;
  if (!active) return;
  const records = yield* threads
    .getThreadRecords(thread.id, ["providerThreads", "turnItems"], {
      providerThreadIds: [active],
      turnItemTypes: ["compaction"],
    })
    .pipe(Effect.mapError(unavailable));
  const compactions = records.turnItems.filter(
    (item) =>
      item.type === "compaction" &&
      (item.providerThreadId === active ||
        (item.providerThreadId === null && item.nodeId === null)),
  );
  if (compactions.some((item) => item.status === "failed"))
    return { reason: "compaction_failed" as const };
  const providerTurnIds = compactions.flatMap((item) =>
    needsAudioCheck(item) && item.providerTurnId ? [item.providerTurnId] : [],
  );
  const audio = providerTurnIds.length
    ? yield* threads
        .getThreadRecords(thread.id, ["providerTurns"], {
          providerTurnIds,
          providerTurnThreadIds: [active],
        })
        .pipe(
          Effect.flatMap(({ providerTurns }) => audioHistory({ ...records, providerTurns })),
          Effect.orElseSucceed(() => undefined),
        )
    : undefined;
  const byRun = new Map<RunId, number>();
  let completed = 0;
  for (const item of compactions) {
    if (item.status !== "completed") continue;
    if (
      item.type === "compaction" &&
      item.driver === "codex" &&
      (item.audioRemovedCount || audio?.has(item.id))
    )
      continue;
    completed++;
    // Unattributed events count toward the total but cannot establish a burst.
    if (!item.runId) continue;
    const count = (byRun.get(item.runId) ?? 0) + 1;
    if (count >= ROTATE_IN_ONE_RUN) return { reason: "compaction_burst" as const };
    byRun.set(item.runId, count);
  }
  if (completed >= ROTATE_AFTER) return { reason: "repeated_compaction" as const };
  if (completed < CHECK_AFTER) return;
  const usage = records.providerThreads.find((row) => row.id === active)?.contextUsage;
  const limit = usage?.autoCompactThreshold ?? usage?.maxTokens;
  const usagePercent = usage && limit ? Math.round((100 * usage.usedTokens) / limit) : null;
  return { contextCheck: { completed, usagePercent } };
});
