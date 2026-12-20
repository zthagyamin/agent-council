import { describe, it, expect } from "@effect/vitest";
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
describe("subscription dispatch gate", () => {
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
      }),
  );
});
