import type { OrchestrationV2ThreadProjection, OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { readAudioCleanup, type AudioCleanupTracker } from "./CodexAudioCleanup.ts";

type Records = Pick<
  OrchestrationV2ThreadProjection,
  "providerThreads" | "providerTurns" | "turnItems"
>;

// Skip slow compactions to bound I/O. Duration never identifies a cleanup.
export const needsAudioCheck = (item: OrchestrationV2TurnItem) =>
  item.type === "compaction" &&
  item.driver === "codex" &&
  item.status === "completed" &&
  !item.audioRemovedCount &&
  item.summary === undefined &&
  item.beforeTokenCount === undefined &&
  item.afterTokenCount === undefined &&
  item.completedAt &&
  item.startedAt &&
  DateTime.toEpochMillis(item.completedAt) - DateTime.toEpochMillis(item.startedAt) <= 2000;

// Enrich older events on read only. Do not rewrite the event store or depend
// on the rollout having flushed when the live notification arrived.
export const audioHistory = Effect.fn("codex.audioHistory")(function* (records: Records) {
  const updates = new Map<string, OrchestrationV2TurnItem>();
  const candidates = records.turnItems.filter(needsAudioCheck);
  if (!candidates.length) return updates;
  const home = (yield* HostProcess.HomeDirectory) + "/.codex";
  const trackers = new Map<string, AudioCleanupTracker | undefined>();
  for (const item of candidates) {
    if (item.type !== "compaction" || !item.startedAt || !item.completedAt) continue;
    const nativeId = records.providerThreads.find((t) => t.id === item.providerThreadId)
      ?.nativeThreadRef?.nativeId;
    const turn = records.providerTurns?.find(
      (t) => t.id === item.providerTurnId && t.providerThreadId === item.providerThreadId,
    )?.nativeTurnRef?.nativeId;
    if (!nativeId || !turn) continue;
    if (!trackers.has(nativeId))
      trackers.set(nativeId, yield* Effect.promise(() => readAudioCleanup(home, nativeId)));
    const count = trackers
      .get(nativeId)
      ?.match(
        turn,
        DateTime.toEpochMillis(item.startedAt),
        DateTime.toEpochMillis(item.completedAt),
      );
    if (count)
      updates.set(item.id, {
        ...item,
        title: "Earlier audio clips released",
        audioRemovedCount: count,
      });
  }
  return updates;
});

export const withAudioHistory = <
  T extends { readonly projection: OrchestrationV2ThreadProjection },
>(
  snapshot: T,
) =>
  audioHistory(snapshot.projection).pipe(
    Effect.map((updates) => {
      if (!updates.size) return snapshot;
      const p = snapshot.projection;
      return {
        ...snapshot,
        projection: {
          ...p,
          turnItems: p.turnItems.map((item) => updates.get(item.id) ?? item),
          visibleTurnItems: p.visibleTurnItems.map((row) => {
            const item = updates.get(row.item.id);
            return item ? { ...row, item } : row;
          }),
        },
      };
    }),
  );
