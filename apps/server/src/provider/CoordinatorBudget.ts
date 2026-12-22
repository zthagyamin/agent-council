import type { ServerProviderUsageLimits } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { codexDispatchState } from "@t3tools/shared/usageLimits";
import { hashToolInput } from "@t3tools/provider-core/server/McpProviderSessions";
import { codexRateLimitsToLimits, type CodexRateLimitSnapshot } from "./codexUsageLimits.ts";

export type CoordinatorBand = "credits" | "conserve" | "plan" | "unknown";

// These are checkpoints for avoiding waste, never permission to spend or to skip a check.
const budgets = {
  credits: { updates: 8, input: 1_000_000 },
  conserve: { updates: 12, input: 1_500_000 },
  unknown: { updates: 16, input: 2_000_000 },
  plan: { updates: 24, input: 3_000_000 },
} as const;

export function coordinatorBand(
  limits: ServerProviderUsageLimits | undefined,
  now: number,
): CoordinatorBand {
  if (!limits) return "unknown";
  const state = codexDispatchState(limits, now);
  if (state === "stale") return "unknown";
  if (state === "credits") return "credits";
  return state !== "plan" ||
    limits.windows.some((w) => (w.kind === "weekly" || w.kind === "session") && w.usedPercent >= 90)
    ? "conserve"
    : "plan";
}

export function coordinatorGuidance(band: CoordinatorBand): string {
  const budget = budgets[band];
  const status =
    band === "credits"
      ? "Weekly allowance exhausted. Existing credits may be in use. "
      : band === "conserve"
        ? "Conserve limited plan capacity. "
        : "";
  return (
    status +
    "For a quick check, batch reads once. For larger work, reassess every " +
    budget.updates +
    " responses or " +
    budget.input / 1_000_000 +
    "M input tokens. Continue for missing evidence, fixes and verification. Drop redundant calls and optional panels. Never cut required checks, change effort or claim unverified results."
  );
}

export interface CreditSample {
  readonly balance: number;
  readonly reset: number;
}

// Account streams can mix several windows and other clients. Never persist an absolute balance.
export function readCreditSample(
  snapshot: CodexRateLimitSnapshot,
  now: number,
): CreditSample | undefined {
  const c = snapshot.credits;
  if (
    (snapshot.limitId && snapshot.limitId !== "codex") ||
    !c?.hasCredits ||
    c.unlimited ||
    !c.balance?.trim() ||
    !/^\d+(?:\.\d+)?$/.test(c.balance.trim()) ||
    !Number.isFinite(Number(c.balance))
  )
    return;
  const weekly = [snapshot.primary, snapshot.secondary].find(
    (w) => w?.windowDurationMins === 10080,
  );
  if (!weekly?.resetsAt || weekly.resetsAt * 1000 <= now || weekly.usedPercent !== 100) return;
  const limits = codexRateLimitsToLimits({
    snapshot,
    checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
  });
  if (coordinatorBand(limits, now) !== "credits") return;
  return { balance: Number(c.balance), reset: weekly.resetsAt };
}

// The server does not know the interface language, so the notice follows the computer's language.
const chineseSystem = () => /^zh\b/i.test(Intl.DateTimeFormat().resolvedOptions().locale);
export const coordinatorNoticeTitle = (chinese = chineseSystem()) =>
  chinese ? "总控用量" : "Coordinator usage";

const creditStep = 25;
export function createCoordinatorBudget(chinese = chineseSystem()) {
  let updates = 0,
    input = 0,
    output = 0,
    level = 0;
  let band: CoordinatorBand = "unknown";
  let baseline: CreditSample | undefined;
  let last: CreditSample | undefined;
  let invalidated = false;
  const checks = new Map<string, string>();
  let repeated = false,
    reported = false;
  const decline = () =>
    baseline && last && !invalidated ? Math.max(0, baseline.balance - last.balance) : 0;
  const noticeText = () => {
    const drop = decline();
    const fell = drop >= 0.1 ? Math.round(drop * 10) / 10 : undefined;
    if (!chinese)
      return [
        "The coordinator received " + updates + " usage updates this turn,",
        "about " + input.toLocaleString("en-US") + " input tokens",
        "(cached input included, compactions may be missed).",
        ...(band === "credits"
          ? ["The weekly allowance is used up, so credits may be in use."]
          : []),
        ...(fell === undefined
          ? []
          : ["The account fell by about " + fell + " credits, possibly from other chats too."]),
        ...(repeated
          ? [
              "The same command returned the same result three times. Reuse evidence that still holds.",
            ]
          : []),
      ].join(" ");
    const credits = band === "credits" ? "周额度已用尽，可能正在用积分。" : "";
    const change =
      fell === undefined ? "" : "本轮观测期间账户净减少约 " + fell + " 点，可能含其他会话。";
    const repeat = repeated ? "检测到三次相同命令返回相同结果，请复用仍有效的证据。" : "";
    const quantity = input >= 10000 ? Math.round(input / 1000) / 10 + " 万" : String(input);
    return (
      "本轮总控已收到 " +
      updates +
      " 次用量更新，观测输入约 " +
      quantity +
      " token（含缓存，可能漏计压缩）。" +
      credits +
      change +
      repeat
    );
  };
  const notice = () => ({ updates, repeated, message: noticeText() });
  return {
    command(
      id: string,
      event: {
        readonly input: string;
        readonly output?: string | undefined;
        readonly exitCode?: number | undefined;
      },
      cwd?: string | null,
    ) {
      if (
        repeated ||
        checks.has(id) ||
        event.exitCode !== 0 ||
        !event.output ||
        event.input.length + event.output.length > 65536
      )
        return;
      // Never infer that a command is safe to skip from its name. Compare finished outputs.
      const fingerprint = hashToolInput({
        cwd: cwd ?? null,
        command: event.input,
        output: event.output,
      });
      checks.set(id, fingerprint);
      if (checks.size > 12) checks.delete(checks.keys().next().value!);
      if ([...checks.values()].filter((k) => k === fingerprint).length >= 3) repeated = true;
    },
    observe(
      next: CoordinatorBand,
      inTokens: number,
      outTokens: number,
      sample: CreditSample | undefined,
    ) {
      if (
        !Number.isSafeInteger(inTokens) ||
        !Number.isSafeInteger(outTokens) ||
        inTokens < input ||
        outTokens < output ||
        (inTokens === input && outTokens === output)
      )
        return;
      input = inTokens;
      output = outTokens;
      updates++;
      band = next;
      if (!sample || band !== "credits") {
        baseline = undefined;
        last = undefined;
      } else {
        if (last && (last.reset !== sample.reset || sample.balance > last.balance))
          invalidated = true;
        baseline ??= sample;
        last = sample;
      }
      const budget = budgets[band];
      const pressure = Math.max(
        updates / budget.updates,
        input / budget.input,
        decline() / creditStep,
      );
      const nextLevel = pressure < 1 ? 0 : 1 + Math.floor(Math.log2(pressure));
      if (nextLevel <= level && (!repeated || reported)) return;
      level = Math.max(level, nextLevel);
      reported = repeated;
      return notice();
    },
    finish: () => (level > 0 || repeated ? notice() : undefined),
  };
}
