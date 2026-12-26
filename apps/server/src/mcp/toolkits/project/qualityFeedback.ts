import {
  DeliveryKey,
  ExperimentLane,
  MessageId,
  type ModelSelection,
  ProviderInstanceId,
  RunId,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import type { Workload } from "./modelPolicy.ts";
import {
  MAX_SAMPLES,
  provenBest,
  recentObservation,
  type RoutingExplanation,
  sameRoute,
  sameSetup,
} from "./reviewRouting.ts";

/** A coordinator's verdict on work it has checked. A finished run alone is no verdict. */
export const WorkVerdict = Schema.Literals(["accepted", "rework", "defect"]);
export type WorkVerdict = typeof WorkVerdict.Type;

export const QualityObservation = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  effort: TrimmedNonEmptyString,
  role: TrimmedNonEmptyString,
  workload: Schema.optionalKey(Schema.Literals(["focused", "migration", "multi_module"])),
  experimentLane: Schema.optionalKey(ExperimentLane),
  workstream: DeliveryKey,
  deliverable: DeliveryKey,
  revision: MessageId,
  runId: RunId,
  outcome: WorkVerdict,
  at: Schema.Finite,
  /** The provider never named the model that ran. */
  assignedOnly: Schema.optionalKey(Schema.Literal(true)),
  /** An earlier round of this delivery had already finished, so accepting it proves no first pass. */
  laterRound: Schema.optionalKey(Schema.Literal(true)),
});
export type QualityObservation = typeof QualityObservation.Type;

interface Topic {
  readonly role: string;
  readonly workload?: Workload | undefined;
  readonly experimentLane?: QualityObservation["experimentLane"] | undefined;
}
const sameKind = (a: Topic, b: Topic) => a.role === b.role && a.experimentLane === b.experimentLane;
export const sameWork = (a: QualityObservation, b: QualityObservation) =>
  sameKind(a, b) && a.workstream === b.workstream && a.deliverable === b.deliverable;

/**
 * Picks among routes the caller already found eligible for one role; it starts nothing. Anything
 * short of proof keeps `primary`. Leave it out for a pinned model or a blind task.
 */
export function chooseByQuality<
  T extends { readonly selection: ModelSelection; readonly quota: string },
>(input: {
  readonly topic: Topic & {
    readonly workstream?: string | undefined;
    readonly deliverable?: string | undefined;
  };
  readonly choices: readonly T[];
  readonly primary: T;
  readonly observations: readonly QualityObservation[] | null;
  readonly now: number;
}): T & { readonly routing: RoutingExplanation } {
  const { topic, choices, primary, now } = input;
  const distinct = new Map<string, QualityObservation>();
  for (const row of input.observations ?? []) {
    const key = JSON.stringify([row.workstream, row.deliverable]);
    if (
      recentObservation(row, now) &&
      sameKind(row, topic) &&
      row.workload === topic.workload &&
      (topic.workstream === undefined || row.workstream === topic.workstream) &&
      !distinct.has(key)
    )
      distinct.set(key, row);
  }
  const stats = (choice: T) => {
    const rows = [...distinct.values()]
      .filter(
        (row) =>
          !row.assignedOnly &&
          !(row.laterRound && row.outcome === "accepted") &&
          sameSetup(row, choice.selection),
      )
      .slice(-MAX_SAMPLES);
    const good = rows.filter((row) => row.outcome === "accepted").length;
    return { choice, samples: rows.length, good, defect: rows.some((r) => r.outcome === "defect") };
  };
  const result = (row: ReturnType<typeof stats>, reason: RoutingExplanation["reason"]) => ({
    ...row.choice,
    routing: { reason, samples: row.samples, confirmed: row.good },
  });
  const first = stats(primary);
  const available = choices.filter((choice) => choice.quota === "available");
  const prior =
    topic.workstream !== undefined &&
    topic.deliverable !== undefined &&
    distinct.get(JSON.stringify([topic.workstream, topic.deliverable]));
  if (prior) {
    const original = available.find((choice) => sameRoute(prior, choice.selection));
    return original ? result(stats(original), "same_delivery") : result(first, "default");
  }
  if (primary.quota !== "available") return result(first, "quota");
  const better = provenBest(
    first,
    available
      .filter((choice) => choice !== primary)
      .map(stats)
      .filter((row) => !row.defect),
  );
  return better ? result(better, "verified") : result(first, "default");
}
