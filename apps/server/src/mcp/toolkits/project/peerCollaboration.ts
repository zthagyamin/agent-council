import {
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
  readyPeerSubscription,
  needsDispatchRefresh,
  refreshDispatchUsage,
  reviewAllowance,
  STALE_GEMINI_QUOTA_MESSAGE,
} from "../../dispatchQuota.ts";
import { chooseReview, type Observation, RoutingExplanation } from "./reviewRouting.ts";
import { chooseByQuality, type QualityObservation } from "./qualityFeedback.ts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  routes,
  reviewers,
  specialties,
  executors,
  explicitRoute,
  catalogForTier,
  isProvisional,
  resolveCatalogModelForTier,
  executionWorkload,
  executorOptions,
  astra,
  opus,
  type Route,
} from "./modelPolicy.ts";
export { routes, resolveCatalogModelForTier } from "./modelPolicy.ts";
const ALTERNATE_RESERVE_PERCENT = 25;
const LOW_IMPLEMENTATION_MARGIN_PERCENT = 15;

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
  basis: Schema.optional(
    Schema.Literals([
      "focused",
      "migration",
      "multi_module",
      "legacy",
      "continuation",
      "requested",
      "quota",
      "role",
      "evidence",
    ]),
  ),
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
/** Avoid even a local feedback read unless the catalog contains competing models. */
export function hasWorkAlternatives(
  role: Assignment["role"],
  providers: readonly ServerProvider[],
) {
  if (role === "reviewer") return false;
  const tiers = role === "implementation" ? executors : [routes[role]];
  return providers.some(
    (provider) =>
      provider.driver === tiers[0]!.driver &&
      tiers.flatMap((tier) => catalogForTier(provider.models, tier)).length > 1,
  );
}

export const selectPeerModel = Effect.fn("mcp.selectPeerModel")(function* (
  assignment: Assignment,
  providers: ReadonlyArray<ServerProvider>,
  pinned: ModelSelection | undefined,
  caller: ModelSelection | undefined,
  observations: readonly Observation[] | null = [],
  policy: {
    readonly previous?: ModelSelection | undefined;
    readonly quality?: readonly QualityObservation[] | null | undefined;
  } = {},
) {
  const { role, reviewOf } = assignment;
  const held =
    !pinned &&
    !assignment.blind &&
    !assignment.fresh &&
    assignment.context !== "reset" &&
    assignment.deliverable
      ? policy.previous
      : undefined;
  const selection = pinned ?? held;
  const heldBackup =
    held && role === "implementation" && explicitRoute(held.model, routes.engineering, role)
      ? routes.engineering
      : held && (role === "research" || role === "planning" || role === "architecture")
        ? [astra, opus].find((r) => explicitRoute(held.model, r, role))
        : undefined;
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
  const eligible: readonly Route[] = heldBackup
    ? [heldBackup]
    : role === "reviewer"
      ? [...(specialty ? [specialty] : []), ...reviewers].filter(
          (route) => route.family !== reviewOf,
        )
      : role === "implementation"
        ? executors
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
  let provisionalOnly = false;
  const workload = executionWorkload(assignment);
  const complex =
    role === "implementation" && !selection && !assignment.blind && workload !== "focused";
  const critical =
    complex || !["implementation", "engineering", "research", "planning"].includes(role);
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
    const backup = !!heldBackup || alternates.includes(route);
    if (
      !heldBackup &&
      backup &&
      (unconfirmedImplementation ||
        (!complex && choices.some((c) => c.quota === "available")) ||
        (!blocked &&
          !(complex && (choices.length || provisionalOnly)) &&
          !choices.some((c) => c.quota === "low")))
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
    const automaticExecutor = role === "implementation" && !selection && !backup;
    const catalog = catalogForTier(match?.models ?? [], route, critical);
    const model =
      selection?.model ??
      catalog.find(
        (m) =>
          (!automaticExecutor || executorOptions(m) !== null) && (!complex || !isProvisional(m)),
      )?.slug;
    if (
      automaticExecutor &&
      complex &&
      !model &&
      match &&
      readyPeerSubscription(match) &&
      catalog.some(isProvisional)
    )
      provisionalOnly = true;
    if (
      !match ||
      !model ||
      !readyPeerSubscription(match) ||
      !match.models.some((entry) => entry.slug === model && !entry.isCustom)
    )
      continue;
    const level = automaticExecutor
      ? executorOptions(match.models.find((m) => m.slug === model)!)
      : undefined;
    // An optional second choice can use existing readings, never add a probe
    // when the primary already has a usable plan.
    const optional = role === "implementation" && choices.some((c) => c.quota === "available");
    if (optional && needsDispatchRefresh(match, model, now)) continue;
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
    // Protect normal engineering capacity when a Gemini executor remains available.
    const minimumRemaining =
      complex && backup && (choices.length > 0 || provisionalOnly)
        ? ALTERNATE_RESERVE_PERCENT
        : lowImplementationRemaining !== undefined && backup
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
      selection: selection ?? {
        instanceId: match.instanceId,
        model,
        ...(level ? { options: level } : {}),
      },
      quota,
      ...(minimumRemaining === undefined ? {} : { minimumRemaining }),
      ...(backup ? { budgetFallback: "gemini" as const } : {}),
    });
  }
  const choice =
    (complex ? choices.find((c) => c.budgetFallback && c.quota === "available") : undefined) ??
    choices.find((entry) => entry.quota === "available") ??
    choices.find((entry) => entry.quota === "low") ??
    // Credits are real money, so any plan quota comes first.
    choices.find((entry) => entry.quota !== "credits") ??
    choices[0];
  if (!choice) {
    if (held)
      return yield* new OrchestratorMcpFailure({
        code: "model_unavailable",
        message:
          "The existing delivery's model is unavailable or lacks confirmed allowance. Keep the assignment intact. Use an explicit authorized model or a new delivery to change it.",
      });
    const availableRoles = ambiguous
      ? []
      : (Object.entries(routes) as Array<[keyof typeof routes, Route]>)
          .filter(([candidateRole, route]) => {
            if (candidateRole === role) return false;
            const candidate = currentProviders.find(
              (provider) => provider.driver === route.driver && readyPeerSubscription(provider),
            );
            if (!candidate) return false;
            const candidateModel = resolveCatalogModelForTier(candidate.models, route);
            if (!candidateModel) return false;
            const candidateBudget = dispatchBudget(candidate, candidateModel, now);
            return !candidateBudget.blocked && candidateBudget.quota !== "credits";
          })
          .map(([candidateRole]) => candidateRole);
    const availableHint =
      availableRoles.length > 0 ? ` Available roles right now: ${availableRoles.join(", ")}.` : "";
    return yield* new OrchestratorMcpFailure({
      code: ambiguous ? "invalid_request" : "model_unavailable",
      message: ambiguous
        ? "Multiple instances. Specify the intended modelSelection.instanceId and model. No thread was created. Next: call orchestrator_capabilities to inspect available instanceIds, then retry with an explicit modelSelection."
        : blocked
          ? `${blocked} No thread was created.${availableHint} Next: report the quota/capacity gap to the user, use an available role if it fits, continue permitted independent work, and do not retry in a loop.`
          : `No eligible subscription advertises a ready model for this role. No thread was created.${availableHint} Next: verify provider readiness via orchestrator_capabilities or ask the user before switching providers.`,
    });
  }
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
  // Compare alternatives from the same verified series and subscription. This reads
  // only the existing catalog and allowance snapshot. No probes or speculative runs.
  if (
    role !== "reviewer" &&
    assignment.deliverable &&
    !selection &&
    !assignment.blind &&
    !complex &&
    !choice.budgetFallback &&
    choice.quota === "available" &&
    policy.quality?.length
  ) {
    const provider = currentProviders.find((p) => p.instanceId === choice.selection.instanceId);
    const peers = choices.filter(
      (c) => !c.budgetFallback && c.selection.instanceId === choice.selection.instanceId,
    );
    if (provider) {
      const tiers = role === "implementation" ? executors : [routes[role]];
      for (const tier of tiers) {
        for (const entry of catalogForTier(provider.models, tier)) {
          if (
            peers.some((p) => p.selection.model === entry.slug) ||
            !policy.quality.some(
              (o) =>
                !o.assignedOnly && o.instanceId === provider.instanceId && o.model === entry.slug,
            )
          )
            continue;
          const options = role === "implementation" ? executorOptions(entry) : undefined;
          if (options === null) continue;
          const budget = dispatchBudget(provider, entry.slug, now);
          if (budget.blocked || budget.quota !== "available") continue;
          peers.push({
            selection: {
              model: entry.slug,
              instanceId: provider.instanceId,
              ...(options ? { options } : {}),
            },
            quota: "available",
          });
        }
      }
    }
    if (peers.length > 1) {
      const ranked = chooseByQuality({
        topic: { ...assignment, workload },
        choices: peers,
        primary: choice,
        observations: policy.quality,
        now,
      });
      if (ranked.routing.reason === "verified") return ranked;
    }
  }
  return choice;
});

export function selectionBasis(
  assignment: Assignment,
  choice: Effect.Success<ReturnType<typeof selectPeerModel>>,
  requested: ModelSelection | undefined,
  previous: ModelSelection | undefined,
): typeof PeerDecision.Type.basis {
  if (requested) return "requested";
  if (previous || choice.routing?.reason === "same_delivery") return "continuation";
  if (choice.routing?.reason === "verified" || choice.routing?.reason === "rework")
    return "evidence";
  if (assignment.role === "implementation") {
    const workload = executionWorkload(assignment);
    if (workload !== "focused") return workload;
  }
  if (choice.budgetFallback) return "quota";
  if (assignment.role === "implementation")
    return choice.selection.model.endsWith("-hydrogen") ? "legacy" : "focused";
  return "role";
}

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
    ...(assignment.role === "analysis"
      ? [
          "Recompute and verify directly from raw files using scripts (Python/Node/PowerShell). Write outputs only inside your declared writePaths folder; do not edit project source or other folders.",
        ]
      : []),
    ...(assignment.handoff ? [`Handoff (background only): ${assignment.handoff}`] : []),
    ...(assignment.workstream && !assignment.blind
      ? [
          "Only this assignment's scope and access limits apply. Prior write scopes do not carry over. Include a short handoff with verified state, rejected approaches, paths and next checks.",
        ]
      : []),
    "Start your final answer with a concise standalone summary (within ~1500 characters: verdict, key numbers, evidence file paths, doubts and open decisions), then put detailed tables or derivations below (or in a file inside writePaths).",
    "Report evidence, changed paths and unresolved items to the coordinator. Do not claim unverified success.",
    "",
    task,
  ].join("\n");
}
