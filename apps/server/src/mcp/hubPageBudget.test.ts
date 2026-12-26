import { describe, it, expect } from "@effect/vitest";
import { hubPageBudget, fitHubListPage } from "./hubPageBudget.ts";

describe("coordinator evidence pages", () => {
  it("accounts in UTF-8, isolated by server, coordinator and run", () => {
    const service = {};
    const p = hubPageBudget(service, "one", "run1");
    const original = p.pageBytes;
    p.record("测".repeat(17000));
    expect(hubPageBudget(service, "one", "run1").pageBytes).toBeLessThan(original);
    expect(hubPageBudget(service, "two", "run1").pageBytes).toBe(original);
    expect(hubPageBudget({}, "one", "run1").pageBytes).toBe(original);
    expect(hubPageBudget(service, "one", "run2").pageBytes).toBe(original);
  });
  it("keeps every row reachable, even if a title alone exceeds a page", () => {
    const all = [{ t: "a" }, { t: "测".repeat(30000) }, { t: "c" }, { t: "d" }];
    const b = hubPageBudget({}, "one", "id");
    const seen: typeof all = [];
    let cursor: number | null = 0;
    while (cursor !== null && seen.length < 8) {
      const page: { threads: typeof all; nextCursor: number | null } = fitHubListPage(
        all.slice(cursor),
        cursor,
        all.length,
        {},
        b,
      );
      expect(page.threads.length).toBeGreaterThan(0);
      seen.push(...page.threads);
      cursor = page.nextCursor;
    }
    expect(seen).toEqual(all);
  });
});
