import { afterEach, beforeEach, describe, it, expect, vi } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  MessageId,
  RunId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import { checkDispatchBudget, needsDispatchRefresh } from "../../dispatchQuota.ts";
import { peerBrief, selectPeerModel, type PeerAssignment } from "./peerCollaboration.ts";

const stamp = "2026-12-22T03:00:00Z";
const now = Date.parse(stamp);
const opus = "claude-opus-5-6",
  sonnet = "claude-sonnet-5-6",
  fable = "claude-fable-5-2";
const neon = "gemini-4-neon";
const id = ProviderInstanceId.make("claudeAgent");
const other = ProviderInstanceId.make("antigravity");
const weekly = (name: string, usedPercent = 12) => ({
  kind: "weekly" as const,
  id: name,
  label: name,
  usedPercent,
});
function provider(gemini = false): ServerProvider {
  return {
    instanceId: gemini ? other : id,
    driver: ProviderDriverKind.make(gemini ? "antigravity" : "claudeAgent"),
    version: null,
    status: "ready",
    enabled: true,
    installed: true,
    checkedAt: stamp,
    slashCommands: [],
    skills: [],
    auth: { type: gemini ? "oauth-personal" : "Claude Pro", status: "authenticated" },
    models: (gemini
      ? [neon]
      : [opus, sonnet, fable, "claude-sonnet-5-5", "claude-fable-6-orchestrator"]
    ).map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
    usageLimits: {
      checkedAt: stamp,
      windows: [
        { kind: "session", id: gemini ? "gemini-5h" : "five_hour", label: "5h", usedPercent: 20 },
        weekly(gemini ? "gemini-weekly" : "seven_day"),
      ],
    },
  };
}
const review = {
  role: "reviewer",
  scope: "test",
  acceptance: "verify",
  reviewOf: "codex",
  workstream: "ui",
  deliverable: "next",
} as const;
const verify = { ...review, reviewKind: "verification" } as const;
const edit = { ...review, reviewKind: "editorial" } as const;
const pick = (
  assignment: typeof PeerAssignment.Type,
  providers = [provider(), provider(true)],
  evidence: Parameters<typeof selectPeerModel>[4] = [],
  pin?: string,
) =>
  selectPeerModel(
    assignment,
    providers,
    pin ? { instanceId: id, model: pin } : undefined,
    undefined,
    evidence,
  );
const verdicts = (model: string, outcome: "confirmed" | "missed_issue" | "false_positive", n = 4) =>
  Array.from({ length: n }, (_, i) => ({
    model,
    effort: "default",
    instanceId: model === neon ? other : id,
    reviewOf: "codex" as const,
    workstream: "ui",
    deliverable: model + "-" + i,
    at: now - i,
    runId: RunId.make(model + "-" + i),
    revision: MessageId.make(model + "-" + i),
    outcome,
  }));
// These cases cover a server whose owner allowed credits.
beforeEach(() => vi.stubEnv("AGENT_COUNCIL_ALLOW_CODEX_CREDITS", "1"));
afterEach(() => vi.unstubAllEnvs());

describe("review routing", () => {
  it("keeps wording checks scoped to text in the brief the reviewer sees", () => {
    expect(peerBrief(edit, "Review the copy")).toContain("Wording only");
    expect(peerBrief(edit, "Review the copy")).not.toContain("reproduce concrete failures");
    expect(peerBrief(review, "General review")).toContain("reproduce concrete failures");
  });
  it.effect(
    "never borrows fresh numbers from a different plan after refreshing a stale review",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const live = provider();
        const stale = {
          ...live,
          usageLimits: { ...live.usageLimits!, checkedAt: "2026-12-22T02:00:00Z" },
        };
        for (const changed of [
          { ...live, auth: { ...live.auth, type: "apiKey" } },
          { ...live, enabled: false },
        ]) {
          const registry = Layer.mock(ProviderRegistry.ProviderRegistry)({
            refreshUsage: () => Effect.succeed([changed]),
          });
          const out = yield* Effect.flip(pick(verify, [stale])).pipe(Effect.provide(registry));
          expect(out.code).toBe("model_unavailable");
        }
      }),
  );
  it.effect("fails closed on stale routing data and a disappearing plan at dispatch", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const live = provider();
      const stale = {
        ...live,
        usageLimits: { ...live.usageLimits!, checkedAt: "2026-12-22T02:00:00Z" },
      };
      expect(needsDispatchRefresh(stale, sonnet, now)).toBe(true);
      expect((yield* Effect.flip(pick(verify, [stale]))).code).toBe("model_unavailable");
      const check = (p: ServerProvider, model: string) =>
        checkDispatchBudget([p], { instanceId: id, model }, undefined, {
          role: "reviewer",
          quota: "available",
          routing: { reason: "specialty" },
        });
      for (const changed of [
        stale,
        { ...live, auth: { ...live.auth, type: "apiKey" } },
        {
          ...live,
          usageLimits: {
            checkedAt: stamp,
            windows: [...live.usageLimits!.windows, weekly("seven_day_sonnet", 76)],
          },
        },
      ]) {
        expect((yield* Effect.flip(check(changed, sonnet))).code).toBe("model_unavailable");
      }
      expect((yield* Effect.flip(check(live, fable))).code).toBe("model_unavailable");
      expect(yield* check(live, sonnet)).toBe("available");
      for (const changed of [stale, { ...live, auth: { ...live.auth, type: "apiKey" } }]) {
        const result = checkDispatchBudget([changed], { instanceId: id, model: opus }, undefined, {
          role: "reviewer",
          quota: "low",
          routing: { reason: "quota" },
        });
        expect((yield* Effect.flip(result)).code).toBe("model_unavailable");
      }
      expect(yield* pick(verify, undefined, null)).toMatchObject({
        selection: { model: opus },
        routing: { reason: "unavailable" },
      });
      const assigned = verdicts(neon, "confirmed").map((v) => ({
        ...v,
        assignedOnly: true as const,
      }));
      expect(
        (yield* pick(review, undefined, [...assigned, ...verdicts(opus, "missed_issue")])).selection
          .model,
      ).toBe(opus);
    }),
  );
  it.effect(
    "does not let past success route rework to credits while a subscription is available",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const paid = {
          ...provider(),
          driver: ProviderDriverKind.make("codex"),
          instanceId: ProviderInstanceId.make("codex-local"),
          auth: { type: "chatgpt", status: "authenticated" as const },
          models: [{ slug: "gpt-6.3-astra", name: "Astra", isCustom: false, capabilities: null }],
          usageLimits: {
            checkedAt: stamp,
            creditsAvailable: true,
            windows: [weekly("secondary", 100)],
          },
        };
        const prior = {
          ...verdicts("gpt-6.3-astra", "confirmed")[0]!,
          instanceId: paid.instanceId,
          deliverable: review.deliverable,
          reviewOf: "gemini" as const,
        };
        expect(
          (yield* Effect.flip(pick({ ...review, reviewOf: "gemini" }, [provider(), paid], [prior])))
            .code,
        ).toBe("model_unavailable");
      }),
  );
  it.effect(
    "uses Sonnet only for focused checks and Fable only when its plan bucket is confirmed",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        expect((yield* pick(verify)).selection.model).toBe(sonnet);
        expect((yield* pick(review)).selection.model).toBe(opus);
        expect((yield* pick(edit)).selection.model).toBe(opus);
        const live = provider();
        const withWindow = (name: string, used?: number) => [
          {
            ...live,
            usageLimits: {
              ...live.usageLimits!,
              windows: [...live.usageLimits!.windows, weekly(name, used)],
            },
          },
        ];
        expect((yield* pick(edit, withWindow("seven_day_fable"))).selection.model).toBe(fable);
        expect((yield* pick(edit, withWindow("seven_day_fable_5_2"))).selection.model).toBe(fable);
        const [later] = withWindow("seven_day_fable_5_2");
        const latest = "claude-fable-5-20";
        expect(
          (yield* pick(edit, [
            {
              ...later!,
              models: [
                ...live.models,
                { slug: latest, name: latest, isCustom: false, capabilities: null },
              ],
            },
          ])).selection.model,
        ).toBe(opus);
        expect((yield* pick(edit, withWindow("seven_day_fable", 100))).selection.model).toBe(opus);
        expect((yield* pick(verify, withWindow("seven_day_sonnet", 100))).selection.model).toBe(
          opus,
        );
        expect((yield* pick({ ...verify, reviewOf: "claude" })).selection.model).toBe(neon);
        expect((yield* pick({ ...review, blind: true, fresh: true })).selection.model).toBe(opus);
        expect((yield* pick(verify, undefined, [], opus)).selection.model).toBe(opus);
        expect(
          (yield* Effect.flip(pick({ ...verify, role: "paper", reviewOf: undefined }))).code,
        ).toBe("invalid_request");
        expect((yield* Effect.flip(pick({ ...verify, blind: true, fresh: true }))).code).toBe(
          "invalid_request",
        );
        expect((yield* Effect.flip(pick(verify, undefined, [], fable))).code).toBe(
          "invalid_request",
        );
      }),
  );
  it.effect(
    "promotes verified findings over missed issues, never using quota-blocked, stale or unrelated results",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const good = verdicts(neon, "confirmed"),
          bad = verdicts(opus, "missed_issue");
        const evidence = [...good, ...bad];
        const chosen = yield* pick(review, undefined, evidence);
        expect(chosen.selection.model).toBe(neon);
        expect(chosen.routing).toMatchObject({ reason: "verified", samples: 4, confirmed: 4 });
        expect(
          (yield* pick(review, undefined, [
            ...verdicts(opus, "confirmed"),
            ...verdicts(neon, "false_positive"),
          ])).selection.model,
        ).toBe(opus);
        for (const records of [
          evidence.map((e) => ({ ...e, workstream: "other" })),
          evidence.map((e) => ({ ...e, reviewKind: "verification" as const })),
          evidence.map((e) => ({ ...e, at: now - 32 * 86400000 })),
          evidence.map((e) => ({ ...e, at: now + 1 })),
          evidence.map((e) => ({ ...e, instanceId: ProviderInstanceId.make("other") })),
          evidence.map((e) => ({ ...e, model: e.model + "-old" })),
          [...good, ...bad.slice(0, 1)],
          [...good, ...Array.from({ length: 6 }, () => bad[0]!)],
        ]) {
          expect((yield* pick(review, undefined, records)).selection.model).toBe(opus);
        }
        const blocked = provider(true);
        expect(
          (yield* pick(
            review,
            [
              provider(),
              {
                ...blocked,
                usageLimits: { checkedAt: stamp, windows: [weekly("gemini-weekly", 100)] },
              },
            ],
            evidence,
          )).selection.model,
        ).toBe(opus);
        expect(
          (yield* pick({ ...review, blind: true, fresh: true }, undefined, evidence)).selection
            .model,
        ).toBe(opus);
        expect((yield* pick(review, undefined, evidence, opus)).selection.model).toBe(opus);
        expect(
          (yield* pick({ ...review, deliverable: bad[0]!.deliverable }, undefined, evidence))
            .selection.model,
        ).toBe(opus);
      }),
  );
  it.effect(
    "keeps the default for marginal differences and compares distinct verified versions only",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const sample = (n: number) => [
          ...verdicts(neon, "confirmed", n),
          ...verdicts(opus, "confirmed", n - 1),
          ...verdicts(opus, "missed_issue", n).slice(-1),
        ];
        expect((yield* pick(review, undefined, sample(5))).selection.model).toBe(opus);
        expect((yield* pick(review, undefined, sample(6))).selection.model).toBe(opus);
        expect((yield* pick(review, undefined, sample(3))).selection.model).toBe(opus);
      }),
  );
  it.effect(
    "reverts a new specialty with repeated verified misses to ordinary review without extra calls",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const findings = verdicts(sonnet, "false_positive").map((e) => ({
          ...e,
          reviewKind: "verification" as const,
        }));
        expect((yield* pick(verify, undefined, findings)).selection.model).toBe(opus);
        expect((yield* pick(verify, undefined, findings.slice(0, 1))).selection.model).toBe(sonnet);
      }),
  );
});
