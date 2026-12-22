import { describe, expect, it } from "@effect/vitest";
import type { ServerProviderUsageLimits } from "@t3tools/contracts";
import {
  createCoordinatorBudget,
  coordinatorBand,
  coordinatorNoticeTitle,
  readCreditSample,
} from "./CoordinatorBudget.ts";
import { buildCodexAdditionalContext } from "./CodexDeveloperInstructions.ts";
import {
  takeCoordinatorHint,
  setCoordinatorHint,
  clearCoordinatorHint,
} from "./coordinatorPacing.ts";

const now = Date.parse("2026-12-22T03:00:00Z");
const plan = (weekly: number, session = 23): ServerProviderUsageLimits => ({
  checkedAt: "2026-12-22T03:00:00.000Z",
  creditsAvailable: true,
  windows: [
    { id: "primary", label: "5h", kind: "session", usedPercent: session },
    { id: "secondary", label: "week", kind: "weekly", usedPercent: weekly },
  ],
});
const sample = (left: string, weekly = 100) =>
  readCreditSample(
    {
      limitId: "codex",
      primary: { windowDurationMins: 10080, usedPercent: weekly, resetsAt: now / 1000 + 3600 },
      credits: { hasCredits: true, unlimited: false, balance: left },
    },
    now,
  );
describe("automatic coordinator budget", () => {
  it("flags three identical successful checks in this turn only, never treats a changed result or a failed run as proof", () => {
    const g = createCoordinatorBudget(true);
    const event = { input: "check", output: "ok", exitCode: 0 };
    g.command("first", event);
    g.command("first", event);
    g.command("second", { ...event, exitCode: 1 });
    g.command("third", { ...event, output: "updated" });
    g.command("fourth", event);
    expect(g.observe("plan", 20, 2, undefined)).toBeUndefined();
    g.command("fifth", event);
    expect(g.observe("plan", 40, 4, undefined)?.message).toContain("相同");
    expect(g.observe("plan", 60, 6, undefined)).toBeUndefined();
    expect(createCoordinatorBudget().finish()).toBeUndefined();
  });
  it("keeps feedback scoped to the live turn, consumes once and ignores stale cleanup", () => {
    const s = {},
      g = {},
      h = {};
    setCoordinatorHint(s, g, false);
    expect(takeCoordinatorHint({})).toBeUndefined();
    setCoordinatorHint(s, h, true);
    clearCoordinatorHint(s, g);
    expect(takeCoordinatorHint(s)).toContain("unchanged");
    expect(takeCoordinatorHint(s)).toBeUndefined();
    setCoordinatorHint(s, h, false);
    clearCoordinatorHint(s, h);
    expect(takeCoordinatorHint(s)).toBeUndefined();
  });
  it("never treats a short limit or an old reading as credit permission", () => {
    expect(coordinatorBand(plan(100), now)).toBe("credits");
    expect(coordinatorBand(plan(100), now + 3600000)).toBe("unknown");
    expect(coordinatorBand(plan(34, 100), now)).toBe("conserve");
    expect(coordinatorBand(plan(93), now)).toBe("conserve");
    expect(coordinatorBand(plan(34), now)).toBe("plan");
    expect(coordinatorBand(undefined, now)).toBe("unknown");
    expect(sample("17", 20)).toBeUndefined();
    expect(sample("Infinity")).toBeUndefined();
    expect(
      readCreditSample(
        { limitId: "spark", credits: { hasCredits: true, unlimited: false, balance: "1" } },
        now,
      ),
    ).toBeUndefined();
  });
  it("escalates once at each new pressure level, ignores duplicate counters and resets per turn", () => {
    const guard = createCoordinatorBudget();
    const notices = [];
    for (let i = 1; i <= 32; i++) {
      const n = guard.observe("credits", i * 10, i, undefined);
      if (n) notices.push(n);
      expect(guard.observe("credits", i * 10, i, undefined)).toBeUndefined();
    }
    expect(notices.map((x) => x.updates)).toEqual([8, 16, 32]);
    expect(guard.finish()?.updates).toBe(32);
    const other = createCoordinatorBudget();
    expect(other.observe("plan", 1000001, 2, undefined)).toBeUndefined();
    expect(other.finish()).toBeUndefined();
    expect(other.observe("credits", 1000100, 4, undefined)?.updates).toBe(2);
  });
  it("only reports the observed account drop within a valid weekly window, never a balance", () => {
    const g = createCoordinatorBudget(true);
    g.observe("credits", 100, 1, sample("9876"));
    const n = g.observe("credits", 300, 4, sample("9849.7"));
    expect(n?.message).toContain("26.3");
    expect(n?.message).toContain("账户");
    expect(n?.message).not.toContain("9876");
    expect(n?.message).not.toContain("9849");
    expect(g.observe("credits", 301, 5, sample("9849.7"))).toBeUndefined();
    g.observe("plan", 400, 6, undefined);
    expect(g.finish()?.message).not.toContain("26.3");
  });
  it("writes the same facts in English on other systems", () => {
    const g = createCoordinatorBudget(false);
    const event = { input: "check", output: "ok", exitCode: 0 };
    for (const id of ["a", "b", "c"]) g.command(id, event);
    g.observe("credits", 100, 1, sample("9876"));
    g.observe("credits", 1234567, 4, sample("9849.7"));
    const message = g.finish()?.message;
    expect(message).toBe(
      "The coordinator received 2 usage updates this turn, about 1,234,567 input tokens " +
        "(cached input included, compactions may be missed). " +
        "The weekly allowance is used up, so credits may be in use. " +
        "The account fell by about 26.3 credits, possibly from other chats too. " +
        "The same command returned the same result three times. Reuse evidence that still holds.",
    );
    expect(message).not.toMatch(/9876|9849|[\u4e00-\u9fff]/);
    expect([coordinatorNoticeTitle(false), coordinatorNoticeTitle(true)]).toEqual([
      "Coordinator usage",
      "总控用量",
    ]);
  });
  it("does not count deposits, crossed resets or invalid samples as spending", () => {
    const g = createCoordinatorBudget();
    g.observe("credits", 25, 1, sample("200"));
    g.observe("credits", 26, 2, sample("201"));
    g.observe("credits", 27, 3, sample("150"));
    expect(g.finish()?.message ?? "").not.toContain("50");
    const h = createCoordinatorBudget();
    h.observe("credits", 50, 2, sample("1000"));
    expect(
      h.observe("credits", 60, 3, { ...sample("4")!, reset: now / 1000 + 10000 }),
    ).toBeUndefined();
  });
  it("preserves quality and defers only discretionary work in a tight budget", () => {
    const context = buildCodexAdditionalContext({
      model: "gpt-6.3-astra",
      reasoningEffort: "max",
      coordinatorBudget: "credits",
    });
    expect(context.t3_code_call_cost!.value).toContain("credits");
    expect(context.t3_code_call_cost!.value).toContain("write_stdin");
    expect(context.t3_code_call_cost!.value).toContain("verification");
    expect(context.t3_code_runtime!.value).toContain("max");
    const leaf = buildCodexAdditionalContext({
      model: "a",
      assignedLeaf: true,
      coordinatorBudget: "credits",
    });
    expect(leaf.t3_code_call_cost!.value).not.toContain("credits");
  });
});
