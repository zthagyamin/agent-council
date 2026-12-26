import { afterEach, beforeEach, describe, it, expect, vi } from "@effect/vitest";
import {
  MessageId,
  RunId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import { checkDispatchBudget } from "../../dispatchQuota.ts";
import { selectionBasis, selectPeerModel, type PeerAssignment } from "./peerCollaboration.ts";

const stamp = "2026-12-22T03:00:00Z";
const staleStamp = "2026-12-22T02:00:00Z";
const futureReset = "2026-12-22T08:00:00Z";
const pastReset = "2026-12-22T02:55:00Z";
const now = Date.parse(stamp);

const antigravityId = ProviderInstanceId.make("antigravity");
const codexId = ProviderInstanceId.make("codex");
const claudeId = ProviderInstanceId.make("claudeAgent");

function makeAntigravity(options?: {
  readonly instanceId?: ProviderInstanceId;
  readonly sessionUsed?: number;
  readonly weeklyUsed?: number;
  readonly checkedAt?: string;
  readonly resetsAt?: string;
  readonly authType?: string;
  readonly endpoint?: string;
  readonly models?: ReadonlyArray<{ slug: string; isCustom?: boolean }>;
  readonly usageLimits?: ServerProvider["usageLimits"];
}): ServerProvider {
  const checkedAt = options?.checkedAt ?? stamp;
  const sessionUsed = options?.sessionUsed ?? 20;
  const weeklyUsed = options?.weeklyUsed ?? 20;
  return {
    instanceId: options?.instanceId ?? antigravityId,
    driver: ProviderDriverKind.make("antigravity"),
    version: null,
    status: "ready",
    enabled: true,
    installed: true,
    checkedAt,
    slashCommands: [],
    skills: [],
    auth: {
      type: options?.authType ?? "oauth-personal",
      status: "authenticated",
      ...(options?.endpoint ? { endpoint: options.endpoint } : {}),
    },
    models: (
      options?.models ?? [
        { slug: "gemini-4-hydrogen" },
        { slug: "gemini-4-carbon" },
        { slug: "gemini-4-neon" },
      ]
    ).map((m) => ({
      slug: m.slug,
      name: m.slug,
      isCustom: m.isCustom ?? false,
      capabilities: null,
    })),
    usageLimits:
      "usageLimits" in (options ?? {})
        ? options?.usageLimits
        : {
            checkedAt,
            windows: [
              {
                kind: "session",
                id: "gemini-5h",
                label: "5h",
                usedPercent: sessionUsed,
                ...(options?.resetsAt ? { resetsAt: options.resetsAt } : {}),
              },
              {
                kind: "weekly",
                id: "gemini-weekly",
                label: "Weekly",
                usedPercent: weeklyUsed,
              },
              {
                kind: "weekly",
                id: "3p-weekly",
                label: "3P",
                usedPercent: 100,
              },
            ],
          },
  };
}

function makeCodex(options?: {
  readonly instanceId?: ProviderInstanceId;
  readonly sessionUsed?: number;
  readonly weeklyUsed?: number;
  readonly checkedAt?: string;
  readonly resetsAt?: string;
  readonly authType?: string;
  readonly endpoint?: string;
  readonly creditsAvailable?: boolean;
  readonly creditsCheckedAt?: string;
  readonly models?: ReadonlyArray<{ slug: string; isCustom?: boolean }>;
  readonly usageLimits?: ServerProvider["usageLimits"];
}): ServerProvider {
  const checkedAt = options?.checkedAt ?? stamp;
  const weeklyUsed = options?.weeklyUsed ?? 20;
  return {
    instanceId: options?.instanceId ?? codexId,
    driver: ProviderDriverKind.make("codex"),
    version: null,
    status: "ready",
    enabled: true,
    installed: true,
    checkedAt,
    slashCommands: [],
    skills: [],
    auth: {
      type: options?.authType ?? "chatgpt",
      status: "authenticated",
      ...(options?.endpoint ? { endpoint: options.endpoint } : {}),
    },
    models: (options?.models ?? [{ slug: "gpt-6.2-sol" }, { slug: "gpt-6.3-astra" }]).map((m) => ({
      slug: m.slug,
      name: m.slug,
      isCustom: m.isCustom ?? false,
      capabilities: null,
    })),
    usageLimits:
      "usageLimits" in (options ?? {})
        ? options?.usageLimits
        : {
            checkedAt,
            ...(options?.creditsAvailable ? { creditsAvailable: true } : {}),
            ...(options?.creditsCheckedAt ? { creditsCheckedAt: options.creditsCheckedAt } : {}),
            windows: [
              ...(options?.sessionUsed !== undefined
                ? [
                    {
                      kind: "session" as const,
                      id: "primary",
                      label: "5h",
                      usedPercent: options.sessionUsed,
                      ...(options?.resetsAt ? { resetsAt: options.resetsAt } : {}),
                    },
                  ]
                : []),
              {
                kind: "weekly",
                id: "secondary",
                label: "Weekly",
                usedPercent: weeklyUsed,
                ...(options?.resetsAt && options?.sessionUsed === undefined
                  ? { resetsAt: options.resetsAt }
                  : {}),
              },
            ],
          },
  };
}

function makeClaude(weeklyUsed = 20): ServerProvider {
  return {
    instanceId: claudeId,
    driver: ProviderDriverKind.make("claudeAgent"),
    version: null,
    status: "ready",
    enabled: true,
    installed: true,
    checkedAt: stamp,
    slashCommands: [],
    skills: [],
    auth: { type: "Claude Pro", status: "authenticated" },
    models: [
      { slug: "claude-opus-5-5", name: "claude-opus-5-5", isCustom: false, capabilities: null },
    ],
    usageLimits: {
      checkedAt: stamp,
      windows: [
        { kind: "session", id: "five_hour", label: "5h", usedPercent: 10 },
        { kind: "weekly", id: "seven_day", label: "Weekly", usedPercent: weeklyUsed },
      ],
    },
  };
}

const implAssignment = (
  overrides?: Partial<typeof PeerAssignment.Type>,
): typeof PeerAssignment.Type => ({
  role: "implementation",
  scope: "apps/server/src/mcp/toolkits/project/peerCollaboration.ts",
  acceptance: "vp test run passes",
  ...overrides,
});

// These cases cover a server whose owner allowed credits.
beforeEach(() => vi.stubEnv("AGENT_COUNCIL_ALLOW_CODEX_CREDITS", "1"));
afterEach(() => vi.unstubAllEnvs());

describe("V6 model and quota boundaries", () => {
  const helium = "gemini-helium",
    hydrogen = "gemini-4-hydrogen";
  const sol = "gpt-6.2-sol";
  const he = (levels = ["high", "xhigh"]) => ({
    slug: helium,
    name: "Gemini Helium",
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          type: "select" as const,
          id: "thought_level",
          label: "Thinking",
          role: "reasoning" as const,
          options: levels.map((id) => ({ id, label: id, isDefault: id === "xhigh" })),
          currentValue: "xhigh",
        },
      ],
    },
  });
  const gem = (opts?: Parameters<typeof makeAntigravity>[0], available = [he()]) => {
    const p = makeAntigravity(opts);
    return { ...p, models: [...available, ...p.models] };
  };
  const pick = (
    g: ServerProvider,
    selection?: Parameters<typeof selectPeerModel>[2],
    assignment = implAssignment(),
  ) => selectPeerModel(assignment, [g, makeCodex({ weeklyUsed: 15 })], selection, undefined);
  it.effect(
    "an advertised regression can return to the approved same-tier model without changing provider or buying credits",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const current = "gpt-6.3-astra",
          upgrade = "gpt-6.4-astra";
        const task = implAssignment({
          role: "backend",
          workstream: "sync",
          deliverable: "new",
          writePaths: ["src/sync.ts"],
        });
        const provider = makeCodex({ models: [{ slug: upgrade }, { slug: current }] });
        const quality = [current, upgrade].flatMap((model) =>
          Array.from({ length: 4 }, (_, index) => ({
            instanceId: codexId,
            model,
            effort: "default",
            role: "backend",
            workload: "focused" as const,
            workstream: "sync",
            deliverable: model + index,
            revision: MessageId.make(model + index),
            runId: RunId.make(model + index),
            at: now - index,
            outcome: model === current ? ("accepted" as const) : ("defect" as const),
          })),
        );
        const auto = (p = provider, rows = quality) =>
          selectPeerModel(task, [p], undefined, undefined, [], { quality: rows });
        expect((yield* auto(provider, [])).selection.model).toBe(upgrade);
        expect((yield* auto()).selection.model).toBe(current);
        expect(
          (yield* auto(
            provider,
            quality.map((row) => ({ ...row, workstream: "other" })),
          )).selection.model,
        ).toBe(upgrade);
        expect(
          (yield* auto({
            ...provider,
            models: provider.models.map((m) => (m.slug === current ? { ...m, isLegacy: true } : m)),
          })).selection.model,
        ).toBe(upgrade);
        const noOldQuota = {
          ...provider,
          usageLimits: {
            ...provider.usageLimits!,
            windows: [
              ...provider.usageLimits!.windows,
              {
                kind: "weekly" as const,
                id: "previous",
                label: "old",
                modelIds: [current],
                usedPercent: 100,
              },
            ],
          },
        };
        expect((yield* auto(noOldQuota)).selection.model).toBe(upgrade);
        expect(
          (yield* selectPeerModel(
            task,
            [provider],
            { instanceId: codexId, model: upgrade },
            undefined,
            [],
            { quality },
          )).selection.model,
        ).toBe(upgrade);
        const staged = {
          ...provider,
          models: provider.models.map((m) =>
            m.slug === upgrade ? { ...m, badge: "new" as const } : m,
          ),
        };
        expect((yield* auto(staged, [])).selection.model).toBe(current);
        expect(
          (yield* auto(
            {
              ...staged,
              models: staged.models.map((m) => ({ ...m, isDefault: m.slug === upgrade })),
            },
            [],
          )).selection.model,
        ).toBe(upgrade);
      }),
  );
  it.effect(
    "avoids new series for migrations and reports why when Sol is stale or within reserve",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const migration = implAssignment({ writePaths: ["db/migrations/042.sql"] });
        const g = gem(),
          fresh = {
            ...g,
            models: g.models.map((m) => (m.slug === helium ? { ...m, badge: "new" as const } : m)),
          };
        for (const c of [
          makeCodex({ checkedAt: staleStamp }),
          makeCodex({ weeklyUsed: 76 }),
          makeCodex({ weeklyUsed: 100, creditsAvailable: true }),
        ]) {
          const choice = yield* selectPeerModel(migration, [fresh, c], undefined, undefined);
          expect(choice.selection.model).toBe(hydrogen);
          expect(selectionBasis(migration, choice, undefined, undefined)).toBe("migration");
        }
        const selected = yield* selectPeerModel(
          migration,
          [fresh, makeCodex({ weeklyUsed: 75 })],
          undefined,
          undefined,
        );
        expect(selected.selection.model).toBe(sol);
        expect(selectionBasis(migration, selected, undefined, undefined)).toBe("migration");
        expect((yield* pick(fresh)).selection.model).toBe(helium);
        // A provisional successor alone is not a migration model. Use the funded
        // engineer if available, otherwise require a deliberate choice.
        const solo = { ...fresh, models: fresh.models.filter((m) => m.slug === helium) };
        expect((yield* pick(solo, undefined, migration)).selection.model).toBe(sol);
        const empty = yield* Effect.flip(
          selectPeerModel(migration, [solo, makeCodex({ weeklyUsed: 76 })], undefined, undefined),
        );
        expect(empty.code).toBe("model_unavailable");
      }),
  );
  it.effect("does not lift an advertised lower thinking setting on automatic bounded work", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      for (const level of ["low", "medium"]) {
        const d = he([level, "high", "xhigh"]);
        d.capabilities.optionDescriptors[0]!.currentValue = level;
        expect((yield* pick(gem({}, [d]))).selection).toMatchObject({
          model: helium,
          options: [{ id: "thought_level", value: level }],
        });
      }
    }),
  );
  it.effect("accepts directory and file module boundaries consistently", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      for (const writePaths of [
        ["packages/one", "apps/two", "services/three"],
        ["apps/web/a", "apps/web/b", "apps/server/c", "packages/lib"],
      ]) {
        expect(
          (yield* pick(gem(), undefined, implAssignment({ writePaths }))).selection.model,
        ).toBe(sol);
      }
    }),
  );
  it.effect(
    "verified evidence changes only equivalent unpinned routes, not the task class or an active owner",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const task = implAssignment({
          workstream: "task",
          deliverable: "next",
          writePaths: ["apps/web/button.tsx"],
        });
        const quality = [helium, hydrogen].flatMap((model) =>
          Array.from({ length: 4 }, (_, index) => ({
            instanceId: antigravityId,
            model,
            effort: model === helium ? "thought_level=high" : "default",
            role: "implementation",
            workload: "focused" as const,
            workstream: "task",
            deliverable: model + index,
            revision: MessageId.make(model + index),
            runId: RunId.make(model + index),
            at: now - index,
            outcome: model === helium ? ("rework" as const) : ("accepted" as const),
          })),
        );
        const choices = [gem(), makeCodex()];
        const choose = (assignment = task, rows = quality) =>
          selectPeerModel(assignment, choices, undefined, undefined, [], { quality: rows });
        const evidence = yield* choose();
        expect(evidence.selection.model).toBe(hydrogen);
        expect(evidence.routing).toMatchObject({ reason: "verified", samples: 4 });
        const pin = { instanceId: antigravityId, model: helium };
        expect(
          (yield* selectPeerModel(task, choices, undefined, undefined, [], {
            quality,
            previous: pin,
          })).selection,
        ).toEqual(pin);
        expect(
          (yield* selectPeerModel(task, choices, pin, undefined, [], { quality })).selection,
        ).toEqual(pin);
        expect((yield* choose({ ...task, blind: true, fresh: true })).selection.model).toBe(helium);
        expect(
          (yield* choose({ ...task, writePaths: ["migrations/003.sql"] })).selection.model,
        ).toBe(sol);
        expect(
          (yield* choose(
            task,
            quality.map((row) => ({ ...row, assignedOnly: true as const })),
          )).selection.model,
        ).toBe(helium);
        expect(
          (yield* choose(
            task,
            quality.filter((row) => row.runId !== hydrogen + "1"),
          )).selection.model,
        ).toBe(helium);
      }),
  );
  it.effect(
    "chooses the named successor at high on an ordinary launch, regardless of numeric name or catalog order",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        for (const g of [
          gem(),
          gem({ models: [] }),
          gem({
            models: [
              { slug: "gemini-8-hydrogen" },
              { slug: "gemini-supernova" },
              { slug: "gemini-4-helium-beta" },
            ],
          }),
          { ...gem(), models: gem().models.toReversed() },
        ]) {
          const chosen = yield* pick(g);
          expect(chosen.selection).toEqual({
            model: helium,
            instanceId: antigravityId,
            options: [{ id: "thought_level", value: "high" }],
          });
          expect(chosen.quota).toBe("available");
        }
      }),
  );
  it.effect(
    "keeps user model and effort choices and refuses unrelated models, unsupported wrappers and paid proxies",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        for (const model of [helium, hydrogen]) {
          const pin = {
            instanceId: antigravityId,
            model,
            options: [{ id: "thought_level", value: "xhigh" }],
          };
          expect((yield* pick(gem(), pin)).selection).toEqual(pin);
          expect((yield* Effect.flip(pick(gem({ sessionUsed: 95 }), pin))).code).toBe(
            "model_unavailable",
          );
        }
        const alias = "gemini-4-helium-beta";
        expect(
          (yield* Effect.flip(
            pick(gem({ models: [{ slug: alias }] }), { model: alias, instanceId: antigravityId }),
          )).code,
        ).toBe("invalid_request");
        for (const item of [
          gem({ endpoint: "https://proxy.example" }),
          gem({ authType: "apiKey" }),
          gem({ models: [{ slug: "gemini-4-helium-orchestrator" }] }, []),
        ]) {
          expect((yield* Effect.flip(pick(item))).code).toBe("model_unavailable");
        }
      }),
  );
  it.effect(
    "never uses an unoffered higher level and keeps the prior executor as an eligible alternative",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        expect((yield* pick(gem({}, [he(["xhigh"])]))).selection.model).toBe(hydrogen);
        expect(
          (yield* pick({
            ...gem(),
            models: [{ ...he(), isCustom: true }, ...makeAntigravity().models],
          })).selection.model,
        ).toBe(hydrogen);
        expect(
          (yield* pick({
            ...gem(),
            models: [{ ...he(), isLegacy: true }, ...makeAntigravity().models],
          })).selection.model,
        ).toBe(hydrogen);
        expect((yield* Effect.flip(pick(gem({ models: [] }, [he(["xhigh"])])))).code).toBe(
          "model_unavailable",
        );
      }),
  );
  it.effect("no downgrade across a stale or exhausted Gemini pool, no credit fallback", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      expect((yield* Effect.flip(pick(gem({ checkedAt: staleStamp })))).code).toBe(
        "model_unavailable",
      );
      for (const used of [95, 100]) {
        const c = yield* pick(gem({ weeklyUsed: used }));
        expect(c.selection.model).toBe(sol);
        expect(c.budgetFallback).toBe("gemini");
        const blocked = yield* Effect.flip(
          selectPeerModel(
            implAssignment(),
            [gem({ weeklyUsed: used }), makeCodex({ weeklyUsed: 100, creditsAvailable: true })],
            undefined,
            undefined,
          ),
        );
        expect(blocked.code).toBe("model_unavailable");
      }
    }),
  );
  it.effect(
    "does not ask for a second reading for an unused fallback or borrow fresh numbers from a changed login",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        let calls = 0;
        const refreshed = Layer.mock(ProviderRegistry.ProviderRegistry)({
          refreshUsage: () =>
            Effect.sync(() => {
              calls++;
              return [gem({ authType: "apiKey" }), makeCodex()];
            }),
        });
        const g = gem();
        const filtered = {
          ...g,
          usageLimits: {
            ...g.usageLimits!,
            windows: g.usageLimits!.windows.map((w) => ({ ...w, modelIds: [helium] })),
          },
        };
        const result = yield* pick(filtered).pipe(Effect.provide(refreshed));
        expect(result.selection.model).toBe(helium);
        expect(calls).toBe(0);
        const invalid = yield* Effect.flip(
          pick(gem({ checkedAt: staleStamp })).pipe(Effect.provide(refreshed)),
        );
        expect(invalid.code).toBe("model_unavailable");
        expect(calls).toBe(1);
      }),
  );
  it.effect("does not spend credits for a retained alternate or switch the owner on a retry", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const task = implAssignment({ workstream: "task", deliverable: "one" });
      const previous = { instanceId: codexId, model: sol };
      for (const c of [
        makeCodex({ weeklyUsed: 100, creditsAvailable: true }),
        makeCodex({ weeklyUsed: 95 }),
      ]) {
        const problem = yield* Effect.flip(
          selectPeerModel(task, [gem(), c], undefined, undefined, [], { previous }),
        );
        expect(problem.code).toBe("model_unavailable");
      }
      const retained = yield* selectPeerModel(
        task,
        [gem(), makeCodex()],
        undefined,
        undefined,
        [],
        { previous },
      );
      expect(retained.selection).toEqual(previous);
      expect(retained.quota).toBe("available");
      const force = yield* selectPeerModel(
        { ...task, fresh: true },
        [gem(), makeCodex()],
        undefined,
        undefined,
        [],
        { previous },
      );
      expect(force.selection.model).toBe(helium);
    }),
  );
  it.effect(
    "does not refresh a stale optional second provider for a migration with a healthy primary",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        let calls = 0;
        const registry = Layer.mock(ProviderRegistry.ProviderRegistry)({
          refreshUsage: () =>
            Effect.sync(() => {
              calls++;
              return [makeCodex()];
            }),
        });
        const choice = yield* selectPeerModel(
          implAssignment({ writePaths: ["migrations/003.sql"] }),
          [gem(), makeCodex({ checkedAt: staleStamp })],
          undefined,
          undefined,
        ).pipe(Effect.provide(registry));
        expect(calls).toBe(0);
        expect(choice.selection.model).toBe(helium);
      }),
  );
  it.effect(
    "model-specific exhaustion can fall back inside the pool without routing to an unrelated model",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const g = gem();
        const limited = {
          ...g,
          usageLimits: {
            ...g.usageLimits!,
            windows: [
              ...g.usageLimits!.windows,
              {
                id: "gemini-helium-cap",
                kind: "weekly" as const,
                label: "Helium",
                modelIds: [helium],
                usedPercent: 100,
              },
            ],
          },
        };
        expect((yield* pick(limited)).selection.model).toBe(hydrogen);
        expect((yield* pick(g)).selection.model).toBe(helium);
      }),
  );
  it.effect(
    "explicit migration paths choose an already approved engineering model without joining a new plan",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const migration = implAssignment({ writePaths: ["db/migrations/042.sql"] });
        expect((yield* pick(gem(), undefined, migration)).selection.model).toBe(sol);
        const pinned = { instanceId: antigravityId, model: helium };
        expect((yield* pick(gem(), pinned, migration)).selection).toEqual(pinned);
        const cheaper = yield* selectPeerModel(
          migration,
          [gem(), makeCodex({ weeklyUsed: 100, creditsAvailable: true })],
          undefined,
          undefined,
        );
        expect(cheaper.selection.model).toBe(helium);
        expect(cheaper.quota).toBe("available");
        const textOnly = implAssignment({
          scope: "migrations were mentioned in a document",
          writePaths: ["docs/notes.md"],
        });
        expect((yield* pick(gem(), undefined, textOnly)).selection.model).toBe(helium);
      }),
  );
});

describe("bounded implementation quota routing", () => {
  it.effect(
    "reserve threshold: keeps Hydrogen when Gemini is 6-10% and Codex is also tight (<25%), switches only with ample fresh headroom, and restores on recovery",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);

        // Gemini 6-10% (low) + Codex 11% (also tight) => stay on Hydrogen, do not crowd Sol.
        for (const geminiRemaining of [6, 8, 10]) {
          const providers = [
            makeAntigravity({ sessionUsed: 100 - geminiRemaining, weeklyUsed: 20 }),
            makeCodex({ weeklyUsed: 89 }), // 11% remaining
          ];
          const decision = yield* selectPeerModel(
            implAssignment(),
            providers,
            undefined,
            undefined,
          );
          expect(decision).toEqual({
            selection: { instanceId: antigravityId, model: "gemini-4-hydrogen" },
            quota: "low",
          });
          expect(
            yield* checkDispatchBudget(providers, decision.selection, undefined, {
              role: "implementation",
              ...decision,
            }),
          ).toBe("low");
        }

        // Codex 20% or 24% (below 25% reserve) still keeps Hydrogen when Gemini is 6-10%.
        for (const codexRemaining of [15, 20, 24]) {
          const providers = [
            makeAntigravity({ sessionUsed: 94, weeklyUsed: 20 }), // 6% remaining
            makeCodex({ sessionUsed: 100 - codexRemaining, weeklyUsed: 20 }),
          ];
          const decision = yield* selectPeerModel(
            implAssignment(),
            providers,
            undefined,
            undefined,
          );
          expect(decision).toEqual({
            selection: { instanceId: antigravityId, model: "gemini-4-hydrogen" },
            quota: "low",
          });
        }

        // Both fresh and Codex has >= 25% remaining (with >= 15% margin over Gemini low) => allow Sol fallback.
        for (const [geminiRemaining, codexRemaining] of [
          [10, 25],
          [8, 75],
        ] as const) {
          const providers = [
            makeAntigravity({ weeklyUsed: 100 - geminiRemaining }),
            makeCodex({ weeklyUsed: 100 - codexRemaining }),
          ];
          const decision = yield* selectPeerModel(
            implAssignment(),
            providers,
            undefined,
            undefined,
          );
          expect(decision).toEqual({
            selection: { instanceId: codexId, model: "gpt-6.2-sol" },
            quota: "available",
            budgetFallback: "gemini",
            minimumRemaining: 25,
          });
          expect(
            yield* checkDispatchBudget(providers, decision.selection, undefined, {
              role: "implementation",
              ...decision,
            }),
          ).toBe("available");
          for (const changed of [
            makeCodex({ weeklyUsed: 89 }),
            makeCodex({ authType: "apiKey" }),
          ]) {
            const denied = yield* Effect.flip(
              checkDispatchBudget([providers[0]!, changed], decision.selection, undefined, {
                role: "implementation",
                ...decision,
              }),
            );
            expect(denied.code).toBe("model_unavailable");
          }
        }

        // Gemini confirmed unusable (<= 5% reserve or 100% exhausted) + Codex 11% (available subscription) => allow Sol.
        for (const blockedGemini of [
          makeAntigravity({ sessionUsed: 95, weeklyUsed: 10 }), // 5% reserve
          makeAntigravity({ sessionUsed: 10, weeklyUsed: 100 }), // exhausted
        ]) {
          const providers = [blockedGemini, makeCodex({ weeklyUsed: 89 })];
          const decision = yield* selectPeerModel(
            implAssignment(),
            providers,
            undefined,
            undefined,
          );
          expect(decision).toEqual({
            selection: { instanceId: codexId, model: "gpt-6.2-sol" },
            quota: "available",
            budgetFallback: "gemini",
          });
        }

        // Recovery: Gemini recovers to 8% (low) while Codex is 11% => restores Hydrogen.
        expect(
          yield* selectPeerModel(
            implAssignment(),
            [makeAntigravity({ sessionUsed: 92 }), makeCodex({ weeklyUsed: 89 })],
            undefined,
            undefined,
          ),
        ).toEqual({
          selection: { instanceId: antigravityId, model: "gemini-4-hydrogen" },
          quota: "low",
        });

        // Recovery: Gemini recovers to 12% (available) even while Codex is 90% => restores Hydrogen without probing stale Codex.
        const refreshCalls = yield* Ref.make(0);
        const registry = Layer.mock(ProviderRegistry.ProviderRegistry)({
          refreshUsage: () =>
            Ref.update(refreshCalls, (n) => n + 1).pipe(Effect.as([makeCodex({ weeklyUsed: 10 })])),
        });
        const restored = yield* selectPeerModel(
          implAssignment(),
          [
            makeAntigravity({ sessionUsed: 88, weeklyUsed: 20 }),
            makeCodex({ checkedAt: staleStamp, weeklyUsed: 10 }),
          ],
          undefined,
          undefined,
        ).pipe(Effect.provide(registry));
        expect(restored).toEqual({
          selection: { instanceId: antigravityId, model: "gemini-4-hydrogen" },
          quota: "available",
        });
        expect(yield* Ref.get(refreshCalls)).toBe(0);
      }),
  );

  it.effect(
    "stale readings: never falls back on unconfirmed stale Gemini, refreshes once when possible, and ignores stale Codex",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);

        // Stale Gemini that remains stale after refresh must fail closed even if Codex has 80% available.
        for (const staleGemini of [
          makeAntigravity({ checkedAt: staleStamp, sessionUsed: 98 }),
          makeAntigravity({ resetsAt: pastReset, sessionUsed: 100 }),
          makeAntigravity({ usageLimits: undefined }),
          makeAntigravity({
            usageLimits: {
              checkedAt: stamp,
              windows: [{ kind: "session", id: "gemini-5h", label: "5h", usedPercent: 10 }],
            },
          }),
        ]) {
          const providers = [staleGemini, makeCodex({ weeklyUsed: 20 })];
          const registry = Layer.mock(ProviderRegistry.ProviderRegistry)({
            refreshUsage: () => Effect.succeed(providers),
          });
          const err = yield* Effect.flip(
            selectPeerModel(implAssignment(), providers, undefined, undefined).pipe(
              Effect.provide(registry),
            ),
          );
          expect(err.code).toBe("model_unavailable");
        }

        // Stale Gemini refreshed to 8% (low) + Codex 11% => keeps Hydrogen.
        const staleLow = makeAntigravity({ checkedAt: staleStamp, sessionUsed: 98 });
        const freshLow = makeAntigravity({
          checkedAt: stamp,
          sessionUsed: 92,
          resetsAt: futureReset,
        });
        const codexTight = makeCodex({ weeklyUsed: 89 });
        const lowRegistry = Layer.mock(ProviderRegistry.ProviderRegistry)({
          refreshUsage: () => Effect.succeed([freshLow, codexTight]),
        });
        expect(
          yield* selectPeerModel(
            implAssignment(),
            [staleLow, codexTight],
            undefined,
            undefined,
          ).pipe(Effect.provide(lowRegistry)),
        ).toEqual({
          selection: { instanceId: antigravityId, model: "gemini-4-hydrogen" },
          quota: "low",
        });

        // Stale Gemini refreshed to confirmed 4% reserve + Codex 75% => allows Sol fallback.
        const freshReserve = makeAntigravity({ checkedAt: stamp, sessionUsed: 96 });
        const codexAmple = makeCodex({ weeklyUsed: 25 });
        const reserveRegistry = Layer.mock(ProviderRegistry.ProviderRegistry)({
          refreshUsage: () => Effect.succeed([freshReserve, codexAmple]),
        });
        expect(
          yield* selectPeerModel(
            implAssignment(),
            [staleLow, codexAmple],
            undefined,
            undefined,
          ).pipe(Effect.provide(reserveRegistry)),
        ).toEqual({
          selection: { instanceId: codexId, model: "gpt-6.2-sol" },
          quota: "available",
          budgetFallback: "gemini",
        });

        // Fresh low Gemini (8%) + stale Codex claiming 90% remaining (stays stale) => stays on Hydrogen.
        const staleCodex = makeCodex({ checkedAt: staleStamp, weeklyUsed: 10 });
        const stayRegistry = Layer.mock(ProviderRegistry.ProviderRegistry)({
          refreshUsage: () => Effect.succeed([freshLow, staleCodex]),
        });
        expect(
          yield* selectPeerModel(
            implAssignment(),
            [freshLow, staleCodex],
            undefined,
            undefined,
          ).pipe(Effect.provide(stayRegistry)),
        ).toEqual({
          selection: { instanceId: antigravityId, model: "gemini-4-hydrogen" },
          quota: "low",
        });

        // Fresh low Gemini (8%) + stale Codex that refreshes to fresh 80% => switches to Sol.
        const refreshCodexRegistry = Layer.mock(ProviderRegistry.ProviderRegistry)({
          refreshUsage: () => Effect.succeed([freshLow, makeCodex({ weeklyUsed: 20 })]),
        });
        expect(
          yield* selectPeerModel(
            implAssignment(),
            [freshLow, staleCodex],
            undefined,
            undefined,
          ).pipe(Effect.provide(refreshCodexRegistry)),
        ).toEqual({
          selection: { instanceId: codexId, model: "gpt-6.2-sol" },
          quota: "available",
          budgetFallback: "gemini",
          minimumRemaining: 25,
        });

        // Confirmed reserve Gemini (4%) + stale Codex (fails refresh) => fails closed, never borrows unconfirmed Codex quota.
        const failCodex = yield* Effect.flip(
          selectPeerModel(implAssignment(), [freshReserve, staleCodex], undefined, undefined).pipe(
            Effect.provide(
              Layer.mock(ProviderRegistry.ProviderRegistry)({
                refreshUsage: () => Effect.succeed([freshReserve, staleCodex]),
              }),
            ),
          ),
        );
        expect(failCodex.code).toBe("model_unavailable");
      }),
  );

  it.effect(
    "subscription and instance/model hard constraints: never spends credits, apiKey, proxy endpoints, or unapproved instances",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const reserveGemini = makeAntigravity({ sessionUsed: 96 });
        const lowGemini = makeAntigravity({ sessionUsed: 92 });

        for (const nonPlanCodex of [
          makeCodex({ weeklyUsed: 100, creditsAvailable: true }),
          makeCodex({ weeklyUsed: 20, authType: "apiKey" }),
          makeCodex({ weeklyUsed: 20, endpoint: "https://proxy.example" }),
          makeCodex({ weeklyUsed: 90 }), // low (10%) cannot be budgetFallback
        ]) {
          // Low Gemini stays on Hydrogen rather than switching to non-plan/low Codex.
          expect(
            yield* selectPeerModel(
              implAssignment(),
              [lowGemini, nonPlanCodex],
              undefined,
              undefined,
            ),
          ).toEqual({
            selection: { instanceId: antigravityId, model: "gemini-4-hydrogen" },
            quota: "low",
          });
          // Confirmed reserve Gemini fails closed instead of falling back to credits/apiKey/proxy/low Sol.
          const err = yield* Effect.flip(
            selectPeerModel(implAssignment(), [reserveGemini, nonPlanCodex], undefined, undefined),
          );
          expect(err.code).toBe("model_unavailable");
        }

        // Non-subscription Antigravity fails closed rather than bypassing to Sol.
        for (const badPrimary of [
          makeAntigravity({ authType: "apiKey" }),
          makeAntigravity({ endpoint: "https://proxy.example" }),
          makeAntigravity({ models: [{ slug: "gemini-4-hydrogen", isCustom: true }] }),
          makeAntigravity({ models: [{ slug: "gemini-4-hydrogen-orchestrator" }] }),
        ]) {
          const err = yield* Effect.flip(
            selectPeerModel(
              implAssignment(),
              [badPrimary, makeCodex({ weeklyUsed: 10 })],
              undefined,
              undefined,
            ),
          );
          expect(err.code).toBe("model_unavailable");
        }

        // Multiple Antigravity instances without caller match -> ambiguous invalid_request.
        const secondAntigravity = makeAntigravity({
          instanceId: ProviderInstanceId.make("antigravity-2"),
          sessionUsed: 10,
        });
        const ambiguous = yield* Effect.flip(
          selectPeerModel(
            implAssignment(),
            [reserveGemini, secondAntigravity, makeCodex({ weeklyUsed: 10 })],
            undefined,
            undefined,
          ),
        );
        expect(ambiguous.code).toBe("invalid_request");

        // Caller on antigravity-2 does not jump to antigravity-1 even if antigravity-2 is at reserve; uses allowed Sol instead.
        const callerPinnedInstance = yield* selectPeerModel(
          implAssignment(),
          [
            makeAntigravity({ sessionUsed: 10 }),
            makeAntigravity({
              instanceId: ProviderInstanceId.make("antigravity-2"),
              sessionUsed: 96,
            }),
            makeCodex({ weeklyUsed: 20 }),
          ],
          undefined,
          { instanceId: ProviderInstanceId.make("antigravity-2"), model: "gemini-4-neon" },
        );
        expect(callerPinnedInstance).toEqual({
          selection: { instanceId: codexId, model: "gpt-6.2-sol" },
          quota: "available",
          budgetFallback: "gemini",
        });
      }),
  );

  it.effect(
    "pinned models and blind assignments keep exact identity without automatic alternate fallback",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const lowGemini = makeAntigravity({ sessionUsed: 92 });
        const reserveGemini = makeAntigravity({ sessionUsed: 96 });
        const ampleCodex = makeCodex({ weeklyUsed: 10 });

        // Pinned Hydrogen keeps Hydrogen even when low and Sol has 90% remaining.
        expect(
          yield* selectPeerModel(
            implAssignment(),
            [lowGemini, ampleCodex],
            { instanceId: antigravityId, model: "gemini-4-hydrogen" },
            undefined,
          ),
        ).toEqual({
          selection: { instanceId: antigravityId, model: "gemini-4-hydrogen" },
          quota: "low",
        });

        // Pinned Hydrogen fails closed at reserve instead of switching to Sol.
        expect(
          (yield* Effect.flip(
            selectPeerModel(
              implAssignment(),
              [reserveGemini, ampleCodex],
              { instanceId: antigravityId, model: "gemini-4-hydrogen" },
              undefined,
            ),
          )).code,
        ).toBe("model_unavailable");

        // Pinning Sol on implementation role is rejected.
        expect(
          (yield* Effect.flip(
            selectPeerModel(
              implAssignment(),
              [lowGemini, ampleCodex],
              { instanceId: codexId, model: "gpt-6.2-sol" },
              undefined,
            ),
          )).code,
        ).toBe("invalid_request");

        // Blind implementation assignment keeps primary and never uses alternates.
        expect(
          yield* selectPeerModel(
            implAssignment({ blind: true, fresh: true }),
            [lowGemini, ampleCodex],
            undefined,
            undefined,
          ),
        ).toEqual({
          selection: { instanceId: antigravityId, model: "gemini-4-hydrogen" },
          quota: "low",
        });
        expect(
          (yield* Effect.flip(
            selectPeerModel(
              implAssignment({ blind: true, fresh: true }),
              [reserveGemini, ampleCodex],
              undefined,
              undefined,
            ),
          )).code,
        ).toBe("model_unavailable");
      }),
  );

  it.effect(
    "research and peer role protection: preserves engineering, methods, research, architecture, planning, statistics, paper and reviewer constraints",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(now);

        // Engineering stays on Sol (even when Sol is 8% low and Hydrogen is 90% available).
        expect(
          yield* selectPeerModel(
            implAssignment({ role: "engineering" }),
            [makeAntigravity({ weeklyUsed: 10 }), makeCodex({ weeklyUsed: 92 })],
            undefined,
            undefined,
          ),
        ).toEqual({
          selection: { instanceId: codexId, model: "gpt-6.2-sol" },
          quota: "low",
        });

        // Implementation at 8% low does not steal Sol 11%, leaving Sol available for engineering.
        const sharedTightProviders = [
          makeAntigravity({ sessionUsed: 92 }),
          makeCodex({ weeklyUsed: 89 }),
        ];
        expect(
          yield* selectPeerModel(implAssignment(), sharedTightProviders, undefined, undefined),
        ).toEqual({
          selection: { instanceId: antigravityId, model: "gemini-4-hydrogen" },
          quota: "low",
        });
        expect(
          yield* selectPeerModel(
            implAssignment({ role: "engineering" }),
            sharedTightProviders,
            undefined,
            undefined,
          ),
        ).toEqual({
          selection: { instanceId: codexId, model: "gpt-6.2-sol" },
          quota: "available",
        });

        // Methods (Gemini Carbon) never falls back to Codex or Claude even at 4% reserve.
        expect(
          (yield* Effect.flip(
            selectPeerModel(
              implAssignment({ role: "methods" }),
              [makeAntigravity({ sessionUsed: 96 }), makeCodex({ weeklyUsed: 10 }), makeClaude(10)],
              undefined,
              undefined,
            ),
          )).code,
        ).toBe("model_unavailable");

        // Research preserves Astra fallback and Opus >= 25% reserve rule.
        expect(
          yield* selectPeerModel(
            implAssignment({ role: "research" }),
            [
              makeAntigravity({ sessionUsed: 96 }),
              makeCodex({ weeklyUsed: 89 }), // 11% available Astra
              makeClaude(10),
            ],
            undefined,
            undefined,
          ),
        ).toEqual({
          selection: { instanceId: codexId, model: "gpt-6.3-astra" },
          quota: "available",
          budgetFallback: "gemini",
        });
        expect(
          (yield* Effect.flip(
            selectPeerModel(
              implAssignment({ role: "research" }),
              [
                makeAntigravity({ sessionUsed: 96 }),
                makeClaude(80), // 20% < 25% Opus reserve
              ],
              undefined,
              undefined,
            ),
          )).code,
        ).toBe("model_unavailable");
        expect(
          yield* selectPeerModel(
            implAssignment({ role: "research" }),
            [
              makeAntigravity({ sessionUsed: 96 }),
              makeClaude(75), // 25% meets Opus reserve
            ],
            undefined,
            undefined,
          ),
        ).toEqual({
          selection: { instanceId: claudeId, model: "claude-opus-5-5" },
          quota: "available",
          budgetFallback: "gemini",
        });

        // Planning & architecture preserve Astra fallback; statistics stays on Astra; paper stays on Opus.
        expect(
          yield* selectPeerModel(
            implAssignment({ role: "planning" }),
            [makeAntigravity({ sessionUsed: 96 }), makeCodex({ weeklyUsed: 20 })],
            undefined,
            undefined,
          ),
        ).toMatchObject({ selection: { model: "gpt-6.3-astra" }, budgetFallback: "gemini" });
        expect(
          yield* selectPeerModel(
            implAssignment({ role: "architecture" }),
            [makeAntigravity({ sessionUsed: 96 }), makeCodex({ weeklyUsed: 20 })],
            undefined,
            undefined,
          ),
        ).toMatchObject({ selection: { model: "gpt-6.3-astra" }, budgetFallback: "gemini" });
        expect(
          yield* selectPeerModel(
            implAssignment({ role: "statistics" }),
            [makeAntigravity({ weeklyUsed: 10 }), makeCodex({ weeklyUsed: 20 })],
            undefined,
            undefined,
          ),
        ).toEqual({
          selection: { instanceId: codexId, model: "gpt-6.3-astra" },
          quota: "available",
        });
        expect(
          yield* selectPeerModel(
            implAssignment({ role: "paper" }),
            [makeAntigravity({ weeklyUsed: 10 }), makeClaude(20)],
            undefined,
            undefined,
          ),
        ).toEqual({
          selection: { instanceId: claudeId, model: "claude-opus-5-5" },
          quota: "available",
        });
      }),
  );
});
