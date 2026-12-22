import {
  DeliveryKey,
  MessageId,
  PeerReviewKind,
  ProviderInstanceId,
  ReviewAuthorFamily,
  RunId,
  TrimmedNonEmptyString,
  type ModelSelection,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const ReviewVerdict = Schema.Literals(["confirmed", "false_positive", "missed_issue"]);
export const ReviewObservation = Schema.Struct({
  instanceId: ProviderInstanceId,
  model: TrimmedNonEmptyString,
  workstream: DeliveryKey,
  deliverable: DeliveryKey,
  reviewOf: ReviewAuthorFamily,
  reviewKind: Schema.optionalKey(PeerReviewKind),
  revision: MessageId,
  runId: RunId,
  outcome: ReviewVerdict,
  at: Schema.Finite,
  assignedOnly: Schema.optionalKey(Schema.Literal(true)),
});
export type Observation = typeof ReviewObservation.Type;

export const RoutingExplanation = Schema.Struct({
  reason: Schema.Literals([
    "specialty",
    "default",
    "verified",
    "rework",
    "same_delivery",
    "quota",
    "unavailable",
  ]),
  samples: Schema.Number,
  confirmed: Schema.Number,
});
export type RoutingExplanation = typeof RoutingExplanation.Type;
interface Topic {
  readonly reviewOf?: Observation["reviewOf"] | undefined;
  readonly reviewKind?: Observation["reviewKind"] | undefined;
  readonly workstream?: string | undefined;
  readonly deliverable?: string | undefined;
}
const sameTopic = (a: Topic, b: Topic) =>
  a.reviewOf === b.reviewOf && a.reviewKind === b.reviewKind && a.workstream === b.workstream;
export const sameReview = (a: Topic, b: Topic) =>
  sameTopic(a, b) && a.deliverable === b.deliverable;
export const recentObservation = (row: Observation, now: number) =>
  row.at <= now && now - row.at < 30 * 86_400_000;
const sameRoute = (a: Observation, b: ModelSelection) =>
  a.model === b.model && a.instanceId === b.instanceId;

export function chooseReview<T extends { selection: ModelSelection; quota: string }>(input: {
  readonly topic: Topic;
  readonly choices: readonly T[];
  readonly primary: T;
  readonly observations: readonly Observation[];
  readonly now: number;
  readonly specialty?: string | undefined;
}) {
  const { topic, primary, choices, observations, now } = input;
  const distinct = new Map<string, Observation>();
  for (const row of observations) {
    if (recentObservation(row, now) && sameTopic(row, topic) && !distinct.has(row.deliverable))
      distinct.set(row.deliverable, row);
  }
  const prior = topic.deliverable && distinct.get(topic.deliverable);
  const stats = (choice: T) => {
    const rows = [...distinct.values()]
      .filter((row) => !row.assignedOnly && sameRoute(row, choice.selection))
      .slice(-12);
    const confirmed = rows.filter((row) => row.outcome === "confirmed").length;
    const samples = rows.length;
    return { choice, samples, confirmed, rate: confirmed / Math.max(1, samples) };
  };
  const result = (row: ReturnType<typeof stats>, reason: RoutingExplanation["reason"]) => ({
    ...row.choice,
    routing: { reason, samples: row.samples, confirmed: row.confirmed },
  });
  if (prior) {
    const original = choices.find(
      (c) => sameRoute(prior, c.selection) && (c.quota === "available" || c.quota === "low"),
    );
    return original ? result(stats(original), "same_delivery") : undefined;
  }
  const first = stats(primary);
  if (primary.quota !== "available") return result(first, "quota");
  const specialist = primary.selection.model === input.specialty;
  if (first.samples >= 4) {
    const peers = choices.filter((c) => c !== primary && c.quota === "available").map(stats);
    // Only compare already eligible routes on independent, verified deliveries.
    const better = peers
      .filter(
        (r) => r.samples >= 4 && r.rate >= 0.75 && r.rate - first.rate >= 0.2 - Number.EPSILON,
      )
      .sort((a, b) => b.rate - a.rate || b.samples - a.samples)[0];
    if (better) return result(better, "verified");
    if (specialist && first.rate <= 0.5) {
      const fallback = peers.find((r) => r.samples < 4 || r.rate > first.rate);
      if (fallback) return result(fallback, "rework");
    }
  }
  return result(first, specialist ? "specialty" : "default");
}
