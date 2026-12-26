import { afterEach, beforeEach, describe, it, expect, vi } from "@effect/vitest";
import { ProviderInstanceId, ProviderDriverKind, type ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { checkDispatchBudget, dispatchBudget } from "./dispatchQuota.ts";

const stamp = "2026-01-01T00:00:00Z";
const now = Date.parse(stamp);
const id = ProviderInstanceId.make("agy-test");
const gemini = (weekly: number, session: number): ServerProvider => ({
  instanceId: id,
  driver: ProviderDriverKind.make("antigravity"),
  enabled: true,
  installed: true,
  status: "ready",
  auth: { status: "authenticated", type: "oauth-personal" },
  version: null,
  checkedAt: stamp,
  models: [],
  slashCommands: [],
  skills: [],
  usageLimits: {
    checkedAt: stamp,
    windows: [
      { kind: "weekly", label: "Weekly", id: "gemini-weekly", usedPercent: weekly },
      { kind: "session", label: "Session", id: "gemini-5h", usedPercent: session },
      { kind: "weekly", label: "Third party", id: "3p-weekly", usedPercent: 100 },
    ],
  },
});
// The server owner allowed credits here. The first case below covers the default.
beforeEach(() => vi.stubEnv("AGENT_COUNCIL_ALLOW_CODEX_CREDITS", "1"));
afterEach(() => vi.unstubAllEnvs());
describe("subscription dispatch gate", () => {
  it.effect("never spends credits unless the person running the server allowed it", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const provider: ServerProvider = {
        ...gemini(0, 0),
        driver: ProviderDriverKind.make("codex"),
        auth: { status: "authenticated", type: "chatgpt" },
        usageLimits: {
          checkedAt: stamp,
          creditsAvailable: true,
          windows: [{ kind: "weekly", id: "secondary", label: "Weekly", usedPercent: 100 }],
        },
      };
      const selection = { instanceId: id, model: "gpt-6.3-astra" };
      for (const value of [undefined, "", "0", "true"]) {
        vi.stubEnv("AGENT_COUNCIL_ALLOW_CODEX_CREDITS", value);
        expect(dispatchBudget(provider, selection.model, now).quota).toBe("unknown");
        const failure = yield* Effect.flip(
          checkDispatchBudget([provider], selection, undefined, { quota: "credits" }),
        );
        expect(failure.message).toContain("Spending credits is off");
      }
      vi.stubEnv("AGENT_COUNCIL_ALLOW_CODEX_CREDITS", "1");
      expect(yield* checkDispatchBudget([provider], selection)).toBe("credits");
    }),
  );
  it.effect(
    "checks the subscription again when a normal paid-capable provider changes after selection",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        for (const [driver, type, model] of [
          ["codex", "chatgpt", "gpt-6.3-astra"],
          ["claudeAgent", "Claude Pro", "claude-opus-5-6"],
        ] as const) {
          const base = {
            ...gemini(40, 10),
            driver: ProviderDriverKind.make(driver),
            auth: { status: "authenticated" as const, type },
            usageLimits: {
              checkedAt: stamp,
              windows: [
                {
                  id: driver === "codex" ? "secondary" : "seven_day",
                  kind: "weekly" as const,
                  label: "weekly",
                  usedPercent: 40,
                },
              ],
            },
          };
          const plan = (provider: ServerProvider) =>
            checkDispatchBudget([provider], { model, instanceId: id }, undefined, {
              role: driver === "codex" ? "backend" : "product",
              quota: "available",
            });
          expect(yield* plan(base)).toBe("available");
          for (const changed of [
            { ...base, auth: { ...base.auth, type: "apiKey" } },
            { ...base, installed: false },
            { ...base, auth: { ...base.auth, endpoint: "https://other.example" } },
            { ...base, usageLimits: undefined },
          ]) {
            expect((yield* Effect.flip(plan(changed))).code).toBe("model_unavailable");
          }
        }
      }),
  );
  it.effect("rejects account drift inside a refresh and between selection and submission", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const g = gemini(20, 20);
      const initial = {
        ...g,
        auth: {
          ...g.auth,
          profileId: "profile-a",
          workspaceId: "org-a",
          email: "user@example.invalid",
        },
      };
      const target = { instanceId: id, model: "gemini-helium" };
      const route = { role: "implementation", quota: "available", selectedProvider: initial };
      for (const patch of [
        { email: "new@example.invalid" },
        { profileId: "profile-b" },
        { workspaceId: "org-b" },
      ]) {
        const other = { ...initial, auth: { ...initial.auth, ...patch } };
        const mock = Layer.mock(ProviderRegistry.ProviderRegistry)({
          refreshUsage: () => Effect.succeed([other]),
        });
        const stale = { ...initial, usageLimits: undefined };
        for (const row of [other, stale]) {
          const failure = yield* Effect.flip(
            checkDispatchBudget([row], target, undefined, route),
          ).pipe(Effect.provide(mock));
          expect(failure.code).toBe("model_unavailable");
          expect(failure.message).not.toContain("@example.invalid");
        }
      }
      expect(yield* checkDispatchBudget([initial], target, undefined, route)).toBe("available");
    }),
  );
  it.effect(
    "rechecks the selected subscription and availability before a Gemini assignment starts",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const live = gemini(40, 10);
        const model = "gemini-helium";
        for (const provider of [
          { ...live, auth: { status: "authenticated" as const, type: "apiKey" } },
          { ...live, auth: { ...live.auth, endpoint: "https://proxy.example" } },
          { ...live, enabled: false },
          { ...live, installed: false },
          { ...live, status: "error" as const },
        ]) {
          const failure = yield* Effect.flip(
            checkDispatchBudget([provider], { model, instanceId: id }, undefined, {
              role: "implementation",
              quota: "available",
            }),
          );
          expect(failure.code).toBe("model_unavailable");
        }
      }),
  );
  it.effect("protects direct targets and resumes only after a confirmed reading", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      for (const model of ["gemini-4-carbon", "gemini-4-neon", "gemini-4-hydrogen"]) {
        const dispatch = (providers: ServerProvider[]) =>
          checkDispatchBudget(providers, { instanceId: id, model });
        for (const providers of [
          [],
          [gemini(97.46, 1)],
          [gemini(0, 95)],
          [gemini(100, 0)],
          [gemini(1, 100)],
        ])
          expect((yield* Effect.flip(dispatch(providers))).code).toBe("model_unavailable");
        yield* dispatch([gemini(0, 0)]);
      }
    }),
  );
  it.effect("continues Codex work on approved credits only once its plan limit is used up", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const spent = (driver: string, creditsAvailable?: true): ServerProvider => ({
        ...gemini(0, 0),
        driver: ProviderDriverKind.make(driver),
        auth: { status: "authenticated", type: "chatgpt" },
        usageLimits: {
          checkedAt: stamp,
          windows: [
            {
              id: "primary",
              kind: "weekly",
              label: "Weekly",
              usedPercent: 100,
              resetsAt: "2026-01-05T00:00:00Z",
            },
          ],
          ...(creditsAvailable ? { creditsAvailable } : {}),
        },
      });
      const selection = { instanceId: id, model: "gpt-6.3-astra" };
      expect(
        dispatchBudget(
          { ...spent("codex", true), auth: { status: "authenticated", type: "apiKey" } },
          selection.model,
          now,
        ).blocked,
      ).toBeTruthy();
      expect(dispatchBudget(spent("codex", true), selection.model, now)).toEqual({
        quota: "credits",
        remaining: 0,
        blocked: undefined,
      });
      yield* checkDispatchBudget([spent("codex", true)], selection);
      for (const provider of [spent("codex"), spent("claudeAgent", true)])
        expect((yield* Effect.flip(checkDispatchBudget([provider], selection))).code).toBe(
          "model_unavailable",
        );
      // Plan quota that is left, or already renewed, is used before any credits.
      const [weekly] = spent("codex", true).usageLimits!.windows;
      for (const window of [
        { ...weekly!, usedPercent: 40 },
        { ...weekly!, resetsAt: "2025-12-31T00:00:00Z" },
      ])
        expect(
          dispatchBudget(
            {
              ...spent("codex"),
              usageLimits: { checkedAt: stamp, windows: [window], creditsAvailable: true },
            },
            selection.model,
            now,
          ).quota,
        ).not.toBe("credits");
    }),
  );
  it("requires fresh weekly exhaustion and a fresh credit confirmation, never just a short window", () => {
    const weekly = { kind: "weekly", id: "secondary", label: "Weekly", usedPercent: 100 } as const;
    const session = { kind: "session", id: "primary", label: "Session", usedPercent: 100 } as const;
    const expired = "2025-12-31T22:55:00Z";
    const read = (overrides: Partial<NonNullable<ServerProvider["usageLimits"]>>) =>
      dispatchBudget(
        {
          ...gemini(0, 0),
          driver: ProviderDriverKind.make("codex"),
          auth: { status: "authenticated", type: "chatgpt" },
          usageLimits: {
            checkedAt: stamp,
            windows: [session, weekly],
            creditsAvailable: true,
            ...overrides,
          },
        },
        "gpt-6.3-astra",
        now,
      );
    expect(read({}).quota).toBe("credits");
    for (const invalid of [
      { windows: [session, { ...weekly, usedPercent: 60 }] },
      { windows: [session] },
      { checkedAt: expired },
      { creditsCheckedAt: expired },
      { checkedAt: "2026-01-01T02:00:00Z" },
      { unavailable: { reason: "probeFailed" as const } },
      { zeroSpendCap: true },
      { windows: [{ ...weekly, resetsAt: expired }] },
      { windows: [{ ...weekly, resetsAt: "invalid" }] },
      { windows: [{ ...weekly, modelIds: ["unrelated"] }, session] },
      {
        windows: [
          weekly,
          { kind: "monthly" as const, id: "individual", label: "Cap", usedPercent: 100 },
        ],
      },
    ]) {
      expect(read(invalid).quota, JSON.stringify(invalid)).not.toBe("credits");
      expect(read(invalid).blocked, JSON.stringify(invalid)).toBeTruthy();
    }
    expect(read({ windows: [{ ...weekly, usedPercent: 60 }] }).quota).toBe("available");
  });
  it.effect("probes Codex once on stale credits and rechecks the result before dispatch", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const provider: ServerProvider = {
        ...gemini(0, 0),
        driver: ProviderDriverKind.make("codex"),
        auth: { status: "authenticated", type: "chatgpt" },
        usageLimits: {
          checkedAt: stamp,
          creditsAvailable: true,
          creditsCheckedAt: "2025-12-31T22:00:00Z",
          windows: [{ kind: "weekly", id: "secondary", label: "Weekly", usedPercent: 100 }],
        },
      };
      const selection = { instanceId: id, model: "gpt-6.3-astra" };
      const calls = yield* Ref.make(0);
      const layer = Layer.mock(ProviderRegistry.ProviderRegistry)({
        refreshUsage: () =>
          Ref.update(calls, (n) => n + 1).pipe(
            Effect.as([
              {
                ...provider,
                usageLimits: {
                  ...provider.usageLimits!,
                  creditsCheckedAt: stamp,
                },
              },
            ]),
          ),
      });
      yield* checkDispatchBudget([provider], selection).pipe(Effect.provide(layer));
      expect(yield* Ref.get(calls)).toBe(1);
      expect((yield* Effect.flip(checkDispatchBudget([provider], selection))).code).toBe(
        "model_unavailable",
      );
    }),
  );
  it.effect("rejects a last-moment change to credits or a depleted alternate", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const p: ServerProvider = {
        ...gemini(0, 0),
        driver: ProviderDriverKind.make("codex"),
        auth: { status: "authenticated", type: "chatgpt" },
        usageLimits: {
          checkedAt: stamp,
          creditsAvailable: true,
          windows: [{ kind: "weekly", id: "secondary", label: "Weekly", usedPercent: 100 }],
        },
      };
      const target = { instanceId: id, model: "gpt-6.3-astra" };
      for (const selected of [
        { quota: "available" },
        { quota: "low" },
        { quota: "available", budgetFallback: "gemini" as const },
      ])
        expect(
          (yield* Effect.flip(checkDispatchBudget([p], target, undefined, selected))).code,
        ).toBe("model_unavailable");
      yield* checkDispatchBudget([p], target, undefined, { quota: "credits" });
      const low = {
        ...p,
        usageLimits: {
          ...p.usageLimits!,
          windows: [{ ...p.usageLimits!.windows[0]!, usedPercent: 92 }],
        },
      };
      expect(
        (yield* Effect.flip(
          checkDispatchBudget([low], target, undefined, {
            quota: "available",
            budgetFallback: "gemini",
          }),
        )).code,
      ).toBe("model_unavailable");
      expect(yield* checkDispatchBudget([low], target, undefined, { quota: "credits" })).toBe(
        "low",
      );
    }),
  );
  it("does not spend stale, failed or incomplete Gemini readings", () => {
    const p = gemini(0, 0);
    const read = (provider: ServerProvider) => dispatchBudget(provider, "gemini-4-neon", now);
    expect(read({ ...p, usageLimits: undefined }).blocked).toBeTruthy();
    expect(
      read({ ...p, usageLimits: { ...p.usageLimits!, unavailable: { reason: "probeFailed" } } })
        .blocked,
    ).toBeTruthy();
    expect(
      read({ ...p, usageLimits: { ...p.usageLimits!, checkedAt: "invalid" } }).blocked,
    ).toBeTruthy();
    expect(dispatchBudget(p, "gemini-4-neon", now + 901000).blocked).toBeTruthy();
    expect(read(gemini(94, 0))).toMatchObject({ quota: "low", remaining: 6, blocked: undefined });
    expect(read(gemini(2, 30))).toMatchObject({
      quota: "available",
      remaining: 70,
      blocked: undefined,
    });
  });

  it.effect(
    "refreshes stale or expired-reset Gemini readings on demand without probing confirmed reserve blocks",
    () =>
      Effect.gen(function* () {
        const currentStamp = "2026-01-01T00:20:00Z";
        const currentNow = Date.parse(currentStamp);
        yield* TestClock.setTime(currentNow);
        const refreshCalls = yield* Ref.make(0);
        const staleProvider = gemini(68, 28); // checkedAt = 00:00:00Z (20m old > 15m TTL)
        const freshProvider: ServerProvider = {
          ...staleProvider,
          checkedAt: currentStamp,
          usageLimits: {
            ...staleProvider.usageLimits!,
            checkedAt: currentStamp,
          },
        };
        const registryLayer = Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([staleProvider]),
          refreshUsage: () =>
            Ref.update(refreshCalls, (n) => n + 1).pipe(Effect.as([freshProvider])),
        } as unknown as Partial<ProviderRegistry.ProviderRegistry["Service"]>);

        yield* checkDispatchBudget([staleProvider], {
          instanceId: id,
          model: "gemini-4-carbon",
        }).pipe(Effect.provide(registryLayer));
        expect(yield* Ref.get(refreshCalls)).toBe(1);

        // Fresh reading already at 5% reserve must NOT trigger an extra refresh probe.
        const reserveBlocked: ServerProvider = {
          ...gemini(96, 10),
          checkedAt: currentStamp,
          usageLimits: {
            ...gemini(96, 10).usageLimits!,
            checkedAt: currentStamp,
          },
        };
        const failure = yield* Effect.flip(
          checkDispatchBudget([reserveBlocked], {
            instanceId: id,
            model: "gemini-4-carbon",
          }).pipe(Effect.provide(registryLayer)),
        );
        expect(failure.code).toBe("model_unavailable");
        expect(yield* Ref.get(refreshCalls)).toBe(1);
        // A once-exhausted reading past its TTL needs a new probe too.
        yield* checkDispatchBudget([gemini(100, 40)], {
          instanceId: id,
          model: "gemini-4-carbon",
        }).pipe(Effect.provide(registryLayer));
        expect(yield* Ref.get(refreshCalls)).toBe(2);
      }),
  );
});
