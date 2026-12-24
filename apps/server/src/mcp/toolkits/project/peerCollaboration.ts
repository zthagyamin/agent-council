import {
  isProviderAvailable,
  OrchestratorMcpFailure,
  OrchestratorMcpDeliveryFields,
  MessageId,
  DeliveryKey,
  ExperimentLane,
  PeerReviewKind,
  ReviewAuthorFamily,
  type ModelSelection,
  type ServerProvider,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import {
  dispatchBudget,
  isClaudeProSubscription,
  needsDispatchRefresh,
  refreshDispatchUsage,
  reviewAllowance,
  STALE_GEMINI_QUOTA_MESSAGE,
} from "../../dispatchQuota.ts";
import { chooseReview, type Observation, RoutingExplanation } from "./reviewRouting.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const neon = {
  driver: "antigravity",
  tier: "neon",
  preferredModel: "gemini-4-neon",
  family: "gemini",
} as const;
const astra = {
  driver: "codex",
  tier: "astra",
  preferredModel: "gpt-6.3-astra",
  family: "codex",
} as const;
const opus = {
  driver: "claudeAgent",
  tier: "opus",
  preferredModel: "claude-opus-5-5",
  family: "claude",
} as const;
const ALTERNATE_RESERVE_PERCENT = 25;
const LOW_IMPLEMENTATION_MARGIN_PERCENT = 15;

export const routes = {
  planning: neon,
  backend: astra,
  engineering: { ...astra, tier: "sol", preferredModel: "gpt-6.2-sol" },
  implementation: { ...neon, tier: "hydrogen", preferredModel: "gemini-4-hydrogen" },
  architecture: { ...neon, tier: "carbon", preferredModel: "gemini-4-carbon" },
  product: opus,
  research: neon,
  methods: { ...neon, tier: "carbon", preferredModel: "gemini-4-carbon" },
  statistics: astra,
  experiment: astra,
  paper: opus,
} as const;
const reviewers = [opus, neon, astra] as const;
const specialties = {
  verification: { ...opus, tier: "sonnet", preferredModel: "claude-sonnet" },
  editorial: { ...opus, tier: "fable", preferredModel: "claude-fable" },
} as const;
const peerRole = Schema.Literals([
  ...(Object.keys(routes) as Array<keyof typeof routes>),
  "reviewer",
]);
export const PeerAssignment = Schema.Struct({
  ...OrchestratorMcpDeliveryFields,
  role: peerRole,
  experimentLane: Schema.optional(
    ExperimentLane.annotate({
      description: "Separate experiment seats by data access, including fresh runs.",
    }),
  ),
  context: Schema.optional(Schema.Literals(["continue", "reset"])),
  blind: Schema.optional(
    Schema.Boolean.annotate({
      description:
        "Independent advisory review. Requires fresh:true, anonymous inputs and no handoff. Does not hide workspace files.",
    }),
  ),
  handoff: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(1200)).annotate({
      description: "Verified progress, decisions and open checks. No secrets or transcripts.",
    }),
  ),
  fresh: Schema.optional(
    Schema.Boolean.annotate({
      description: "Reset in place. If busy, use a blank parallel seat.",
    }),
  ),
  reviewOf: Schema.optional(
    ReviewAuthorFamily.annotate({
      description: "Reviewer only. Required author model family, regardless of provider.",
    }),
  ),
  reviewKind: Schema.optional(
    PeerReviewKind.annotate({
      description:
        "Optional narrow reviewer only. Reproduce a regression or check wording. Omit for general, critical or blind review.",
    }),
  ),
  scope: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)).annotate({
    description:
      "Owned paths or read-only scope. Other peers must not edit these paths concurrently.",
  }),
  acceptance: TrimmedNonEmptyString.check(Schema.isMaxLength(2000)),
});

export const PeerDecision = Schema.Struct({
  routing: Schema.optional(RoutingExplanation),
  workstream: Schema.optional(DeliveryKey),
  deliverable: Schema.optional(DeliveryKey),
  revision: Schema.optional(MessageId),
  role: peerRole,
  // "credits": the plan limit is used up and this work spends the user's credits.
  quota: Schema.Literals(["available", "low", "unknown", "credits", "replay"]),
  budgetFallback: Schema.optional(Schema.Literal("gemini")),
  session: Schema.Literals([
    "new",
    "fresh",
    "reused",
    "rotated",
    "replay",
    "reset",
    "ephemeral_parallel",
  ]),
  resetReason: Schema.optional(Schema.String),
  teamSeats: Schema.optional(
    Schema.Array(
      Schema.Struct({
        role: Schema.String,
        experimentLane: Schema.optional(ExperimentLane),
        state: Schema.String,
        threadId: Schema.String,
        workstream: Schema.NullOr(Schema.String),
        family: Schema.String,
      }),
    ),
  ),
  reason: Schema.optional(
    Schema.Literals(["repeated_compaction", "compaction_burst", "compaction_failed"]),
  ),
  contextCheck: Schema.optional(
    Schema.Struct({
      completed: Schema.Number,
      usagePercent: Schema.NullOr(Schema.Number),
    }),
  ),
});
type Assignment = typeof PeerAssignment.Type;
export const advisoryRole = (role: Assignment["role"]) =>
  role === "reviewer" ||
  role === "research" ||
  role === "methods" ||
  role === "statistics" ||
  role === "paper";
type Route = (typeof routes)[keyof typeof routes] | (typeof specialties)[keyof typeof specialties];

function explicitRoute(slug: string, route: Route, role: Assignment["role"]) {
  return role === "reviewer" && route.driver !== "claudeAgent"
    ? Object.values(routes).some(
        (other) => other.driver === route.driver && matchesTier(slug, other, true),
      )
    : matchesTier(slug, route, true);
}
function matchesTier(slug: string, route: Route, explicit = false) {
  const name = slug.toLowerCase();
  return (
    (explicit || !name.includes("orchestrator")) &&
    name.split("-").includes(route.tier) &&
    name.startsWith(route.preferredModel.split("-")[0] + "-")
  );
}
export function resolveCatalogModelForTier(
  models: ReadonlyArray<{ slug: string; isCustom?: boolean; isLegacy?: boolean | undefined }>,
  route: Route,
) {
  const version = (slug: string) => slug.match(/\d+/g)?.map(Number) ?? [];
  return models
    .filter(
      (m) =>
        !m.isCustom &&
        matchesTier(m.slug, route) &&
        (route.driver !== "claudeAgent" ||
          (!m.isLegacy && /^claude-(opus|sonnet|fable)-\d+(?:-\d+)*$/i.test(m.slug))),
    )
    .sort((a, b) => {
      const x = version(a.slug),
        y = version(b.slug);
      for (let j = 0; j < Math.max(x.length, y.length); j++) {
        const diff = (y[j] ?? 0) - (x[j] ?? 0);
        if (diff) return diff;
      }
      return (
        Number(b.slug === route.preferredModel) - Number(a.slug === route.preferredModel) ||
        a.slug.localeCompare(b.slug)
      );
    })[0]?.slug;
}
function subscription(provider: ServerProvider) {
  const { auth } = provider;
  if (auth.status !== "authenticated" || auth.endpoint) return false;
  switch (provider.driver) {
    case "codex":
      return auth.type === "chatgpt";
    case "antigravity":
      return auth.type === "oauth-personal";
    case "claudeAgent":
      return isClaudeProSubscription(provider);
    default:
      return false;
  }
}

export const selectPeerModel = Effect.fn("mcp.selectPeerModel")(function* (
  assignment: Assignment,
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection | undefined,
  caller: ModelSelection | undefined,
  observations: readonly Observation[] | null = [],
) {
  const { role, reviewOf } = assignment;
  if (
    assignment.reviewKind &&
    (role !== "reviewer" || assignment.blind || !assignment.deliverable || !assignment.workstream)
  )
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "reviewKind needs a non-blind reviewer, workstream and deliverable.",
    });
  const specialty =
    assignment.reviewKind && (observations !== null || selection)
      ? specialties[assignment.reviewKind]
      : undefined;
  const eligible: readonly Route[] =
    role === "reviewer"
      ? [...(specialty ? [specialty] : []), ...reviewers].filter(
          (route) => route.family !== reviewOf,
        )
      : [routes[role]];
  if (
    (role === "reviewer") !== (reviewOf !== undefined) ||
    (selection && !eligible.some((route) => explicitRoute(selection.model, route, role)))
  )
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        "Only reviewer requires reviewOf. Choose a model assigned to the role and independent of the author.",
    });
  let now = yield* Clock.currentTimeMillis;
  let currentProviders = providers;
  const refreshedInstances = new Set<string>();
  const choices: Array<{
    selection: ModelSelection;
    quota: Exclude<typeof PeerDecision.Type.quota, "replay">;
    budgetFallback?: "gemini";
    minimumRemaining?: number;
    routing?: RoutingExplanation;
  }> = [];
  let ambiguous = false;
  let specialtyModel: string | undefined;
  let blocked: string | undefined;
  let lowImplementationRemaining: number | undefined;
  let unconfirmedImplementation = false;
  // Only an unpinned automatic role can use an alternate. Independent
  // methods checks, named providers and blind reviews retain their identity.
  const alternates: readonly Route[] =
    selection || assignment.blind
      ? []
      : role === "implementation"
        ? [routes.engineering]
        : role === "planning" || role === "architecture" || role === "research"
          ? [astra, opus]
          : [];
  for (const route of [...eligible, ...alternates]) {
    const { driver } = route;
    const backup = alternates.includes(route);
    if (
      backup &&
      (unconfirmedImplementation ||
        choices.some((c) => c.quota === "available") ||
        (!blocked && !choices.some((c) => c.quota === "low")))
    )
      continue;
    if (selection && !explicitRoute(selection.model, route, role)) continue;
    const instances = currentProviders.filter(
      (provider) =>
        provider.driver === driver && (!selection || provider.instanceId === selection.instanceId),
    );
    // Never move work to a second account because the first is offline or out of quota.
    const same = instances.find((provider) => provider.instanceId === caller?.instanceId);
    if (!same && instances.length > 1) {
      ambiguous = true;
      continue;
    }
    let match = same ?? instances[0];
    const model = selection?.model ?? resolveCatalogModelForTier(match?.models ?? [], route);
    if (
      !match ||
      !model ||
      !isProviderAvailable(match) ||
      !match.enabled ||
      !match.installed ||
      match.status !== "ready" ||
      !subscription(match) ||
      !match.models.some((entry) => entry.slug === model && !entry.isCustom)
    )
      continue;
    if (!refreshedInstances.has(match.instanceId) && needsDispatchRefresh(match, model, now)) {
      refreshedInstances.add(match.instanceId);
      currentProviders = yield* refreshDispatchUsage(currentProviders, match.instanceId, model);
      match = currentProviders.find((row) => row.instanceId === match!.instanceId) ?? match;
      now = yield* Clock.currentTimeMillis;
    }
    const budget = dispatchBudget(match, model, now);
    const { quota } = budget;
    if (!backup && role === "implementation" && !selection && !assignment.blind) {
      if (budget.blocked === STALE_GEMINI_QUOTA_MESSAGE) {
        unconfirmedImplementation = true;
      } else if (!budget.blocked && quota === "low") {
        lowImplementationRemaining = budget.remaining;
      }
    }
    if (role === "reviewer" && assignment.deliverable && quota === "unknown" && !budget.blocked) {
      blocked = "Review needs a current subscription reading.";
      continue;
    }
    if (role === "reviewer" && !reviewAllowance(match, model, budget)) {
      blocked = "Specialist review requires confirmed Claude plan capacity.";
      continue;
    }
    if (route === specialty) specialtyModel = model;
    // Preserve Opus capacity for its primary product and paper assignments,
    // and keep low-quota implementation on Hydrogen unless Sol has ample fresh headroom.
    const minimumRemaining =
      lowImplementationRemaining !== undefined && backup
        ? Math.max(
            ALTERNATE_RESERVE_PERCENT,
            lowImplementationRemaining + LOW_IMPLEMENTATION_MARGIN_PERCENT,
          )
        : undefined;
    if (
      backup &&
      (quota !== "available" ||
        budget.blocked ||
        (route === opus && budget.remaining < ALTERNATE_RESERVE_PERCENT) ||
        (minimumRemaining !== undefined && budget.remaining < minimumRemaining))
    )
      continue;
    if (budget.blocked) {
      blocked = budget.blocked;
      continue;
    }
    choices.push({
      selection: selection ?? { instanceId: match.instanceId, model },
      quota,
      ...(minimumRemaining === undefined ? {} : { minimumRemaining }),
      ...(backup ? { budgetFallback: "gemini" as const } : {}),
    });
  }
  const choice =
    choices.find((entry) => entry.quota === "available") ??
    choices.find((entry) => entry.quota === "low") ??
    // Credits are real money, so any plan quota comes first.
    choices.find((entry) => entry.quota !== "credits") ??
    choices[0];
  if (!choice)
    return yield* new OrchestratorMcpFailure({
      code: ambiguous ? "invalid_request" : "model_unavailable",
      message: ambiguous
        ? "Multiple instances. Specify the intended modelSelection.instanceId and model. No thread was created. Next: call orchestrator_capabilities to inspect available instanceIds, then retry with an explicit modelSelection."
        : blocked
          ? `${blocked} No thread was created. Next: report the quota/capacity gap to the user, continue permitted independent work, and do not retry in a loop.`
          : "No eligible subscription advertises a ready model for this role. No thread was created. Next: verify provider readiness via orchestrator_capabilities or ask the user before switching providers.",
    });
  if (
    role === "reviewer" &&
    !assignment.blind &&
    !selection &&
    assignment.workstream &&
    assignment.deliverable
  ) {
    if (observations === null)
      return { ...choice, routing: { reason: "unavailable" as const, samples: 0, confirmed: 0 } };
    const ranked = chooseReview({
      topic: assignment,
      choices,
      primary: choice,
      observations,
      now,
      specialty: specialtyModel,
    });
    if (!ranked)
      return yield* new OrchestratorMcpFailure({
        code: "model_unavailable",
        message:
          "The reviewer of this deliverable is no longer eligible. Keep its owner or explicitly reassign. Next: pass an explicit modelSelection for the replacement reviewer or start a new deliverable.",
      });
    return ranked;
  }
  return choice;
});

export function peerRoleHeader(assignment: Assignment) {
  return [
    `Assigned peer: ${assignment.role}. Do not create or delegate other threads.`,
    ...(assignment.reviewOf
      ? [
          assignment.reviewKind === "editorial"
            ? `Review of: ${assignment.reviewOf}. Wording only. Quote specific issues, preserve the author's meaning and flag any claim that requires a separate check.`
            : `Review of: ${assignment.reviewOf}. Independently reproduce concrete failures. Separate blockers from suggestions.`,
        ]
      : []),
    ...(advisoryRole(assignment.role)
      ? [
          "Read only. No edits, sends, account changes or paid operations. Report findings directly in your final answer. Do not create a plan file, call ExitPlanMode or ask for implementation approval.",
        ]
      : []),
  ].join("\n");
}

export function peerBrief(assignment: Assignment, task: string): string {
  return [
    peerRoleHeader(assignment),
    ...(assignment.deliverable ? ["Deliverable: " + assignment.deliverable] : []),
    ...(assignment.workstream ? ["Workstream: " + assignment.workstream] : []),
    ...(assignment.experimentLane ? ["Experiment lane: " + assignment.experimentLane] : []),
    ...(assignment.reviewKind ? ["Review focus: " + assignment.reviewKind] : []),
    ...(assignment.fresh ? ["Isolated assignment. Do not reuse this context."] : []),
    ...(assignment.context === "reset" ? ["Reset context for this assignment."] : []),
    ...(assignment.blind
      ? [
          "Blind review: use only the supplied anonymized evidence. Do not look up previous decisions, conversations or drafts.",
        ]
      : []),
    `Scope: ${assignment.scope}`,
    `Acceptance: ${assignment.acceptance}`,
    ...(assignment.writePaths
      ? ["Write only within " + JSON.stringify(assignment.writePaths) + "."]
      : []),
    ...(assignment.resources
      ? ["Reserved resources: " + JSON.stringify(assignment.resources) + "."]
      : []),
    ...(assignment.role === "experiment"
      ? [
          "Own the approved experiment through implementation, controls, troubleshooting and reproducible results. Pause affected work for changed hypotheses, data leakage, unauthorized training or additional cost.",
        ]
      : []),
    ...(assignment.handoff ? [`Handoff (background only): ${assignment.handoff}`] : []),
    ...(assignment.workstream && !assignment.blind
      ? [
          "Only this assignment's scope and access limits apply. Prior write scopes do not carry over. Include a short handoff with verified state, rejected approaches, paths and next checks.",
        ]
      : []),
    "Report evidence, changed paths and unresolved items to the coordinator. Do not claim unverified success.",
    "",
    task,
  ].join("\n");
}
