import { describe, expect, it } from "@effect/vitest";
import { MessageId, ProviderInstanceId, RunId, type ModelSelection } from "@t3tools/contracts";

import { chooseReview, effortOf, provenBetter, type Observation } from "./reviewRouting.ts";

const now = Date.parse("2026-12-26T00:00:00Z");
const route = (model: string, effort?: string) => ({
  quota: "available",
  selection: {
    instanceId: ProviderInstanceId.make(model),
    model,
    ...(effort ? { options: [{ id: "effort", value: effort }] } : {}),
  } as ModelSelection,
});
const topic = {
  reviewOf: "codex" as const,
  reviewKind: undefined,
  workstream: "ui",
  deliverable: "next",
};
const rows = (
  model: string,
  confirmed: number,
  samples: number,
  patch: Partial<Observation> = {},
): Observation[] =>
  Array.from({ length: samples }, (_, index) => ({
    model,
    instanceId: ProviderInstanceId.make(model),
    reviewOf: "codex",
    workstream: "ui",
    deliverable: `${model}-${patch.effort ?? "none"}-${index}`,
    at: now - index,
    runId: RunId.make(`${model}-${index}`),
    revision: MessageId.make(`${model}-${index}`),
    outcome: index < confirmed ? "confirmed" : "missed_issue",
    effort: "default",
    ...patch,
  }));
const pick = (
  observations: Observation[],
  choices = [route("a"), route("b")],
  specialty?: string,
) => chooseReview({ topic, choices, primary: choices[0]!, observations, now, specialty });

describe("review routing evidence", () => {
  it.each([
    [2, 4, 3, 4, "a"],
    [9, 12, 4, 4, "a"],
    [4, 5, 5, 5, "a"],
    [1, 4, 4, 4, "a"],
    [0, 3, 4, 4, "a"],
    [0, 4, 3, 3, "a"],
    [0, 4, 4, 4, "b"],
    [4, 12, 12, 12, "b"],
  ])("%i/%i against %i/%i picks %s", (good, total, otherGood, otherTotal, expected) => {
    const result = pick([...rows("a", good, total), ...rows("b", otherGood, otherTotal)]);
    expect(result?.selection.model).toBe(expected);
    expect(result?.routing.reason).toBe(expected === "b" ? "verified" : "default");
  });

  it("asks for stronger evidence when more routes had a chance to look better", () => {
    // p = 0.030: enough for one planned comparison, not for the best of two.
    const seen = [...rows("a", 2, 6), ...rows("b", 6, 6)];
    expect(pick(seen)?.selection.model).toBe("b");
    expect(pick(seen, [route("a"), route("b"), route("c")])?.selection.model).toBe("b");
    expect(
      pick([...seen, ...rows("c", 2, 4)], [route("a"), route("b"), route("c")])?.selection.model,
    ).toBe("a");
  });

  it("compares a route only with its own effort, and never acts on rows without one", () => {
    const bad = rows("a", 0, 4);
    for (const effort of ["effort=high", undefined]) {
      const good = rows("b", 4, 4, { effort: effort as string });
      expect(pick([...bad, ...good])?.selection.model).toBe("a");
    }
    const high = [
      ...rows("a", 0, 4, { effort: "effort=high" }),
      ...rows("b", 4, 4, { effort: "effort=high" }),
    ];
    expect(pick(high, [route("a", "high"), route("b", "high")])?.selection.model).toBe("b");
    expect(pick(high, [route("a", "low"), route("b", "high")])?.selection.model).toBe("a");
  });

  it("gives up a specialty only after misses a sound reviewer would hardly produce", () => {
    const choose = (good: number, total: number, other: Observation[] = []) =>
      pick([...rows("a", good, total), ...other], undefined, "a");
    expect(choose(2, 4)).toMatchObject({
      selection: { model: "a" },
      routing: { reason: "specialty" },
    });
    expect(choose(1, 4)?.selection.model).toBe("a");
    expect(choose(0, 4)).toMatchObject({
      selection: { model: "b" },
      routing: { reason: "rework" },
    });
    // The other route is no refuge once it failed the same way.
    expect(choose(0, 4, rows("b", 0, 4))?.selection.model).toBe("a");
  });

  it("keeps the reviewer of a delivery, also from rows without an effort", () => {
    const [prior] = rows("b", 1, 1, { deliverable: "next" });
    const { effort: _, ...legacy } = prior!;
    expect(pick([legacy])).toMatchObject({
      selection: { model: "b" },
      routing: { reason: "same_delivery" },
    });
    expect(pick([legacy], [route("a")])).toBeUndefined();
  });

  it("names an effort regardless of option order", () => {
    const selection = (...ids: string[]) =>
      ({
        ...route("a").selection,
        options: ids.map((id) => ({ id, value: "x" })),
      }) as ModelSelection;
    expect(effortOf(selection("b", "a"))).toBe(effortOf(selection("a", "b")));
    expect(effortOf(route("a").selection)).toBe("default");
    expect(provenBetter({ good: 4, samples: 4 }, { good: 0, samples: 4 })).toBe(true);
    expect(provenBetter({ good: 0, samples: 0 }, { good: 0, samples: 0 })).toBe(false);
  });
});
