import { it, expect } from "@effect/vitest";
import { routes, resolveCatalogModelForTier } from "./peerCollaboration.ts";
it("selects the latest published tier without wrapper or custom upgrades across every routed role", () => {
  const upgrades = {
    astra: "gpt-6.10-astra",
    sol: "gpt-7-sol",
    carbon: "gemini-5-carbon",
    neon: "gemini-5-neon",
    helium: "gemini-5-helium",
    opus: "claude-opus-6",
  };
  let cases = 0;
  for (const route of Object.values(routes)) {
    const current = { slug: route.preferredModel };
    const newer = { slug: upgrades[route.tier] };
    for (let mask = 0; mask < 8; mask++) {
      const catalog = [
        ...(mask & 1 ? [current] : []),
        ...(mask & 2 ? [newer] : []),
        { slug: newer.slug.replace(/\d+/, "99"), isCustom: true },
        { slug: newer.slug.replace(/\d+/, "88") + "-orchestrator" },
      ];
      if (mask & 4) catalog.reverse();
      expect(resolveCatalogModelForTier(catalog, route)).toBe(
        mask & 2 ? newer.slug : mask & 1 ? current.slug : undefined,
      );
      cases++;
    }
  }
  expect(Object.keys(routes).sort()).toEqual([
    "analysis",
    "architecture",
    "backend",
    "engineering",
    "experiment",
    "implementation",
    "methods",
    "paper",
    "planning",
    "product",
    "research",
    "statistics",
  ]);
  expect(cases).toBe(8 * Object.keys(routes).length);
});
