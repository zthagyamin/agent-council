import {
  isProviderAvailable,
  OrchestratorMcpFailure,
  type ProviderInstanceId,
  type ServerProvider,
  type ModelSelection,
} from "@t3tools/contracts";
import {
  codexDispatchState,
  dispatchReadingCurrent,
  exhaustedUsageWindow,
} from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { windowLimitsModel } from "../provider/claudeUsageLimits.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";

const STALE_CODEX_QUOTA_MESSAGE =
  "Codex needs a current weekly allowance and credit reading. No new work was dispatched.";
const GEMINI_RESERVE = 5;
// Credits are real money: only the person who starts the server can allow dispatch to spend them.
const creditsAllowed = () => process.env.AGENT_COUNCIL_ALLOW_CODEX_CREDITS === "1";
export const STALE_GEMINI_QUOTA_MESSAGE =
  "Gemini needs fresh 5-hour and weekly readings. Wait for the usage monitor to confirm capacity.";

type Subscription = Pick<ServerProvider, "instanceId" | "driver" | "auth">;
// Compare the identifiers already supplied by this instance, in memory only.
// Do not include identity fields in receipts, errors or outcome history.
function sameSubscription(a: Subscription, b: Subscription) {
  return (
    a.instanceId === b.instanceId &&
    a.driver === b.driver &&
    a.auth.type === b.auth.type &&
    a.auth.endpoint === b.auth.endpoint &&
    (a.auth.profileId === undefined || a.auth.profileId === b.auth.profileId) &&
    (a.auth.workspaceId === undefined || a.auth.workspaceId === b.auth.workspaceId) &&
    (a.auth.email === undefined || a.auth.email.toLowerCase() === b.auth.email?.toLowerCase())
  );
}

/** Shared by route selection and the final dispatch gate. No API keys or custom endpoints. */
export function readyPeerSubscription(provider: ServerProvider) {
  const { auth } = provider;
  if (
    !isProviderAvailable(provider) ||
    !provider.enabled ||
    !provider.installed ||
    provider.status !== "ready" ||
    auth.status !== "authenticated" ||
    auth.endpoint
  )
    return false;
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
export function isClaudeProSubscription(provider: ServerProvider) {
  return (
    provider.driver === "claudeAgent" &&
    provider.auth.status === "authenticated" &&
    !provider.auth.endpoint &&
    /^(?:claude)?pro(?:subscription)?$/i.test(provider.auth.type?.replace(/[ _-]/g, "") ?? "")
  );
}

// Optional Claude reviewers require headroom in both plan windows. A catalog
// entry alone does not establish that Fable is included in this subscription.
export function reviewAllowance(
  provider: ServerProvider,
  model: string,
  budget: ReturnType<typeof dispatchBudget>,
) {
  if (provider.driver !== "claudeAgent" || !/^claude-(sonnet|fable)-/i.test(model)) return true;
  const windows =
    provider.usageLimits?.windows.filter(
      (w) =>
        (!w.modelIds || w.modelIds.includes(model)) &&
        (!w.providerIds || w.providerIds.includes(model.split("/")[0]!)) &&
        windowLimitsModel(w, model),
    ) ?? [];
  return (
    isClaudeProSubscription(provider) &&
    budget.quota === "available" &&
    budget.remaining >= 25 &&
    windows.some((w) => w.kind === "session" && w.id === "five_hour") &&
    windows.some((w) => w.kind === "weekly" && w.id === "seven_day") &&
    (!/^claude-fable-/i.test(model) ||
      windows.some(
        (w) =>
          w.kind === "weekly" &&
          (w.id === "seven_day_fable" ||
            w.id ===
              "seven_day_" + model.toLowerCase().slice("claude-".length).replaceAll("-", "_")),
      ))
  );
}

export function dispatchBudget(provider: ServerProvider, model: string, now: number) {
  const gemini = provider.driver === "antigravity" && !/^(claude|gpt)-/i.test(model);
  const limits = provider.usageLimits;
  const codex = provider.driver === "codex" && provider.auth.type === "chatgpt";
  const unknown = {
    quota: "unknown" as const,
    remaining: 0,
    blocked: gemini ? STALE_GEMINI_QUOTA_MESSAGE : codex ? STALE_CODEX_QUOTA_MESSAGE : undefined,
  };
  if (!limits) return unknown;
  const windows = limits.windows.filter(
    (w) =>
      (!w.modelIds || w.modelIds.includes(model)) &&
      (!w.providerIds || w.providerIds.includes(model.split("/")[0]!)) &&
      (provider.driver !== "claudeAgent" || windowLimitsModel(w, model)) &&
      (provider.driver !== "antigravity" ||
        (gemini ? !/^3p-/i.test(w.id) : !/^gemini-/i.test(w.id))),
  );
  const applicable = windows.filter((w) => w.kind === "session" || w.kind === "weekly");
  const stale =
    limits.unavailable ||
    !dispatchReadingCurrent(limits.checkedAt, now) ||
    !applicable.length ||
    applicable.some(
      (w) =>
        !Number.isFinite(w.usedPercent) ||
        w.usedPercent < 0 ||
        w.usedPercent > 100 ||
        (w.resetsAt !== undefined && !(Date.parse(w.resetsAt) > now)),
    );
  if (provider.driver === "codex") {
    switch (codexDispatchState({ ...limits, windows }, now)) {
      case "stale":
        return { ...unknown, blocked: STALE_CODEX_QUOTA_MESSAGE };
      case "session":
        return {
          ...unknown,
          blocked:
            "Codex short window exhausted. Credits are only approved after weekly exhaustion.",
        };
      case "credits":
        if (!creditsAllowed())
          return {
            ...unknown,
            blocked: "Codex weekly allowance exhausted. Spending credits is off on this server.",
          };
        if (
          provider.auth.status === "authenticated" &&
          !provider.auth.endpoint &&
          provider.auth.type === "chatgpt"
        )
          return { quota: "credits" as const, remaining: 0, blocked: undefined };
        return {
          ...unknown,
          blocked: "Existing credits are only approved for the Codex subscription.",
        };
      case "blocked":
        return {
          ...unknown,
          blocked: "Codex weekly allowance exhausted. No confirmed usable credits.",
        };
    }
  }
  // An old 100% reading must be rechecked just like an old positive balance.
  if (gemini && stale) return unknown;
  if (
    exhaustedUsageWindow(
      {
        ...provider,
        usageLimits: { ...limits, windows: provider.driver === "codex" ? applicable : windows },
      },
      now,
      model,
    )
  ) {
    return {
      ...unknown,
      blocked: "The applicable subscription limit was reached. Wait for confirmed recovery.",
    };
  }
  if (stale) return unknown;
  // Both Gemini windows must be identified. Neither the unrelated 3p pool
  // nor a reset timestamp alone constitutes evidence of recovered capacity.
  if (
    gemini &&
    !["session", "weekly"].every((kind) =>
      applicable.some((w) => w.kind === kind && /^gemini-/i.test(w.id)),
    )
  )
    return unknown;
  const remaining = Math.min(...applicable.map((w) => 100 - w.usedPercent));
  if (gemini && remaining <= GEMINI_RESERVE)
    return {
      ...unknown,
      blocked:
        "Gemini is at the 5% reserve in its 5-hour or weekly window. Wait for a fresh reading above reserve.",
    };
  const quota =
    remaining <= 10
      ? ("low" as const)
      : applicable.some((w) => w.kind === "weekly")
        ? ("available" as const)
        : ("unknown" as const);
  return { quota, remaining, blocked: undefined };
}

/**
 * True only when a ready, authenticated Antigravity Gemini target is blocked because its
 * 5-hour/weekly reading is missing, stale (>15m), probeFailed, or past its reset timestamp
 * (never when already confirmed exhausted or at the 5% reserve).
 */
export function needsGeminiUsageRefresh(
  provider: ServerProvider,
  model: string,
  now: number,
): boolean {
  return (
    provider.driver === "antigravity" &&
    !/^(claude|gpt)-/i.test(model) &&
    provider.enabled &&
    provider.installed &&
    provider.status === "ready" &&
    provider.auth.status === "authenticated" &&
    provider.usageLimits?.unavailable?.reason !== "unsupported" &&
    dispatchBudget(provider, model, now).blocked === STALE_GEMINI_QUOTA_MESSAGE
  );
}

export function needsDispatchRefresh(provider: ServerProvider, model: string, now: number) {
  if (provider.driver === "claudeAgent" && /^claude-(sonnet|fable|opus)-/i.test(model)) {
    const limits = provider.usageLimits;
    const budget = dispatchBudget(provider, model, now);
    return (
      provider.enabled &&
      provider.installed &&
      provider.status === "ready" &&
      isClaudeProSubscription(provider) &&
      limits?.unavailable?.reason !== "unsupported" &&
      (!limits ||
        !!limits.unavailable ||
        !dispatchReadingCurrent(limits.checkedAt, now) ||
        (budget.quota === "unknown" && !budget.blocked))
    );
  }
  if (provider.driver !== "codex") return needsGeminiUsageRefresh(provider, model, now);
  return (
    provider.enabled &&
    provider.installed &&
    provider.status === "ready" &&
    provider.auth.status === "authenticated" &&
    provider.auth.type === "chatgpt" &&
    provider.usageLimits?.unavailable?.reason !== "unsupported" &&
    dispatchBudget(provider, model, now).blocked === STALE_CODEX_QUOTA_MESSAGE
  );
}
export const refreshDispatchUsage = Effect.fn("mcp.refreshDispatchUsage")(function* (
  providers: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId,
  model: string,
  explicitRegistry?: ProviderRegistry.ProviderRegistry["Service"],
): Effect.fn.Return<ReadonlyArray<ServerProvider>> {
  const target = providers.find((row) => row.instanceId === instanceId);
  if (!target) return providers;
  const now = yield* Clock.currentTimeMillis;
  if (!needsDispatchRefresh(target, model, now)) return providers;
  const registry =
    explicitRegistry ??
    Option.getOrUndefined(yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry));
  if (!registry || typeof registry.refreshUsage !== "function") {
    return providers;
  }
  const refreshed = yield* registry
    .refreshUsage(instanceId)
    .pipe(Effect.catchCause(() => Effect.succeed(providers)));
  const updated = refreshed.find((row) => row.instanceId === instanceId);
  // A refreshed allowance must still belong to this provider and subscription.
  if (
    (target.driver === "antigravity" ||
      target.driver === "codex" ||
      target.driver === "claudeAgent") &&
    (!updated ||
      !sameSubscription(target, updated) ||
      !readyPeerSubscription(updated) ||
      !updated.usageLimits)
  ) {
    return providers.map((row) =>
      row.instanceId === instanceId ? { ...row, usageLimits: undefined } : row,
    );
  }
  if (!updated) return providers;
  return providers.map((row) =>
    row.instanceId === instanceId
      ? {
          ...row,
          checkedAt: updated.checkedAt,
          ...(updated.usageLimits !== undefined ? { usageLimits: updated.usageLimits } : {}),
        }
      : row,
  );
});

export const checkDispatchBudget = Effect.fn("mcp.checkDispatchBudget")(function* (
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection,
  registry?: ProviderRegistry.ProviderRegistry["Service"],
  decision?: {
    readonly quota: string;
    readonly budgetFallback?: "gemini" | undefined;
    readonly minimumRemaining?: number | undefined;
    readonly selectedProvider?: Subscription | undefined;
    readonly role?: string | undefined;
    readonly routing?: { readonly reason: string } | undefined;
  },
) {
  const resolvedProviders = yield* refreshDispatchUsage(
    providers,
    selection.instanceId,
    selection.model,
    registry,
  );
  const provider = resolvedProviders.find((row) => row.instanceId === selection.instanceId);
  const budget =
    provider && dispatchBudget(provider, selection.model, yield* Clock.currentTimeMillis);
  let blocked = budget?.blocked;
  if (!provider && (decision || /^gemini-/i.test(selection.model))) {
    blocked = "The selected instance has no quota reading.";
  }
  // Never silently upgrade the cost of an already selected task between
  // choosing a route and sending the request, including an automatic alternate.
  if (decision && budget && !blocked) {
    if (
      !provider ||
      !readyPeerSubscription(provider) ||
      (decision.selectedProvider && !sameSubscription(decision.selectedProvider, provider)) ||
      (decision.quota !== "unknown" && budget.quota === "unknown") ||
      (decision.routing?.reason === "verified" && budget.quota !== "available")
    )
      blocked = "The selected subscription, instance or allowance changed before dispatch.";
    if (
      decision.role === "reviewer" &&
      provider &&
      ((provider.driver === "claudeAgent" && !isClaudeProSubscription(provider)) ||
        !reviewAllowance(provider, selection.model, budget) ||
        (decision.routing &&
          (budget.quota === "unknown" ||
            (decision.quota === "available" && budget.quota !== "available"))))
    )
      blocked = "Review allowance changed before dispatch. Select again with a fresh plan reading.";
    if (
      decision.budgetFallback &&
      (budget.quota !== "available" ||
        budget.remaining < (decision.minimumRemaining ?? 0) ||
        (provider?.driver === "claudeAgent" && budget.remaining < 25))
    ) {
      blocked = "The alternate no longer has the required subscription allowance.";
    } else if (budget.quota === "credits" && decision.quota !== "credits") {
      blocked = "The selected plan allowance changed before dispatch. Credits were not used.";
    }
  }
  if (blocked)
    return yield* new OrchestratorMcpFailure({
      code: "model_unavailable",
      message:
        blocked + " No new work was dispatched. Do not retry via another account or paid endpoint.",
    });
  return budget?.quota;
});
