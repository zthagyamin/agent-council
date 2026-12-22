import {
  OrchestratorMcpFailure,
  type ProviderInstanceId,
  type ServerProvider,
  type ModelSelection,
} from "@t3tools/contracts";
import { exhaustedUsageWindow } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { windowLimitsModel } from "../provider/claudeUsageLimits.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";

const READING_TTL = 15 * 60_000;
const GEMINI_RESERVE = 5;
export const STALE_GEMINI_QUOTA_MESSAGE =
  "Gemini needs fresh 5-hour and weekly readings. Wait for the usage monitor to confirm capacity.";

export function dispatchBudget(provider: ServerProvider, model: string, now: number) {
  const gemini = provider.driver === "antigravity" && !/^(claude|gpt)-/i.test(model);
  const limits = provider.usageLimits;
  const unknown = {
    quota: "unknown" as const,
    remaining: 0,
    blocked: gemini ? STALE_GEMINI_QUOTA_MESSAGE : undefined,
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
    // The user approved spending existing Codex credits past the plan limit (2026-12-22).
    // No other provider may continue on paid use.
    if (provider.driver === "codex" && limits.creditsAvailable)
      return { quota: "credits" as const, remaining: 0, blocked: undefined };
    return {
      ...unknown,
      blocked: "The applicable subscription limit was reached. Wait for confirmed recovery.",
    };
  }
  const age = now - Date.parse(limits.checkedAt);
  if (
    limits.unavailable ||
    !Number.isFinite(age) ||
    age < -60_000 ||
    age > READING_TTL ||
    !applicable.length ||
    applicable.some(
      (w) =>
        !Number.isFinite(w.usedPercent) ||
        w.usedPercent < 0 ||
        (w.resetsAt !== undefined && !(Date.parse(w.resetsAt) > now)),
    )
  )
    return unknown;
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

export const refreshStaleGeminiUsage = Effect.fn("mcp.refreshStaleGeminiUsage")(function* (
  providers: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId,
  model: string,
  explicitRegistry?: ProviderRegistry.ProviderRegistry["Service"],
): Effect.fn.Return<ReadonlyArray<ServerProvider>> {
  const target = providers.find((row) => row.instanceId === instanceId);
  if (!target) return providers;
  const now = yield* Clock.currentTimeMillis;
  if (!needsGeminiUsageRefresh(target, model, now)) return providers;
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
  if (!updated) return providers;
  return providers.map((row) =>
    row.instanceId === instanceId
      ? {
          ...row,
          checkedAt: updated.checkedAt,
          ...(updated.usageLimits !== undefined
            ? { usageLimits: updated.usageLimits }
            : {}),
        }
      : row,
  );
});

export const checkDispatchBudget = Effect.fn("mcp.checkDispatchBudget")(function* (
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection,
  registry?: ProviderRegistry.ProviderRegistry["Service"],
) {
  const resolvedProviders = yield* refreshStaleGeminiUsage(
    providers,
    selection.instanceId,
    selection.model,
    registry,
  );
  const provider = resolvedProviders.find((row) => row.instanceId === selection.instanceId);
  const blocked = provider
    ? dispatchBudget(provider, selection.model, yield* Clock.currentTimeMillis).blocked
    : /^gemini-/i.test(selection.model)
      ? "Gemini instance has no quota reading."
      : undefined;
  if (blocked)
    return yield* new OrchestratorMcpFailure({
      code: "model_unavailable",
      message:
        blocked + " No new work was dispatched. Do not retry via another account or paid endpoint.",
    });
});
