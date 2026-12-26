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
  /** `effortOf` the run. Rows from before it was kept say nothing about a route's quality. */
  effort: Schema.optionalKey(TrimmedNonEmptyString),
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
export const recentObservation = (row: { readonly at: number }, now: number) =>
  row.at <= now && now - row.at < 30 * 86_400_000;
/** The options a route runs with, such as its reasoning effort; "default" without any. */
export const effortOf = (selection: ModelSelection) =>
  selection.options
    ?.map(({ id, value }) => `${id}=${value}`)
    .toSorted()
    .join(";") || "default";
type Routed = Pick<Observation, "model" | "instanceId" | "effort">;
export const sameRoute = (a: Routed, b: ModelSelection) =>
  a.model === b.model && a.instanceId === b.instanceId;
/** Quality is only comparable at the same effort. */
export const sameSetup = (a: Routed, b: ModelSelection) =>
  sameRoute(a, b) && a.effort === effortOf(b);

interface Score {
  readonly good: number;
  readonly samples: number;
}
export const MIN_SAMPLES = 4;
export const MAX_SAMPLES = 12;
const SIGNIFICANCE = 0.05;
const chooseCount = (n: number, k: number) => {
  let result = 1;
  for (let i = 1; i <= k; i++) result = (result * (n - k + i)) / i;
  return result;
};
/**
 * Whether `a` beats `b` beyond chance (one-sided Fisher exact test). `comparisons` is how many
 * routes had the chance to look better.
 */
export function provenBetter(a: Score, b: Score, comparisons = 1) {
  if (a.samples < MIN_SAMPLES || b.samples < MIN_SAMPLES) return false;
  const good = a.good + b.good;
  let chance = 0;
  for (let k = a.good; k <= Math.min(a.samples, good); k++)
    if (good - k <= b.samples)
      chance += chooseCount(a.samples, k) * chooseCount(b.samples, good - k);
  return chance / chooseCount(a.samples + b.samples, good) <= SIGNIFICANCE / comparisons;
}
/** The best sound route that is proven better than `first`. */
export function provenBest<T extends Score>(first: Score, peers: readonly T[]): T | undefined {
  const compared = peers.filter((peer) => peer.samples >= MIN_SAMPLES);
  return compared
    .filter(
      (peer) =>
        peer.good / peer.samples >= SOUND_RATE && provenBetter(peer, first, compared.length),
    )
    .toSorted((a, b) => b.good / b.samples - a.good / a.samples || b.samples - a.samples)[0];
}
const SOUND_RATE = 0.75;
/** So few good results that a sound route would hardly ever produce them. */
function failing({ good, samples }: Score) {
  let chance = 0;
  for (let k = 0; k <= good; k++)
    chance += chooseCount(samples, k) * SOUND_RATE ** k * (1 - SOUND_RATE) ** (samples - k);
  return samples >= MIN_SAMPLES && chance <= SIGNIFICANCE;
}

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
      .filter((row) => !row.assignedOnly && sameSetup(row, choice.selection))
      .slice(-MAX_SAMPLES);
    const good = rows.filter((row) => row.outcome === "confirmed").length;
    return { choice, samples: rows.length, good };
  };
  const result = (row: ReturnType<typeof stats>, reason: RoutingExplanation["reason"]) => ({
    ...row.choice,
    routing: { reason, samples: row.samples, confirmed: row.good },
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
  // Only compare already eligible routes on independent, verified deliveries.
  const peers = choices.filter((c) => c !== primary && c.quota === "available").map(stats);
  const better = provenBest(first, peers);
  if (better) return result(better, "verified");
  if (specialist && failing(first)) {
    const fallback = peers.find((peer) => !failing(peer));
    if (fallback) return result(fallback, "rework");
  }
  return result(first, specialist ? "specialty" : "default");
}
