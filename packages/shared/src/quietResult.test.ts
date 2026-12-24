import { describe, expect, it } from "vite-plus/test";

import { isQuietTurnResult, QUIET_TURN_MARKER } from "./quietResult.ts";

describe("isQuietTurnResult", () => {
  it("recognizes standalone NO_REPLY and common Markdown wrappers", () => {
    expect(isQuietTurnResult(QUIET_TURN_MARKER)).toBe(true);
    expect(isQuietTurnResult("  NO_REPLY  \n")).toBe(true);
    expect(isQuietTurnResult("**NO_REPLY**")).toBe(true);
    expect(isQuietTurnResult("`NO_REPLY`")).toBe(true);
    expect(isQuietTurnResult("NO_REPLY.")).toBe(true);
    expect(isQuietTurnResult("NO_REPLY\nNO_REPLY")).toBe(true);
  });

  it("rejects prose, Chinese alert clauses, identifiers, code fences, and empty strings", () => {
    expect(isQuietTurnResult("")).toBe(false);
    expect(isQuietTurnResult("   ")).toBe(false);
    expect(isQuietTurnResult("NO_REPLY_TOKEN")).toBe(false);
    expect(isQuietTurnResult("NO_REPLY because everything looks fine")).toBe(false);
    expect(isQuietTurnResult("All good.\nNO_REPLY")).toBe(false);
    expect(isQuietTurnResult("```\nNO_REPLY\n```")).toBe(false);
    expect(isQuietTurnResult("Found 2 issues in logs.")).toBe(false);
    // Regression cases: Chinese has no spaces and alert suffixes must never be swallowed.
    expect(isQuietTurnResult("NO_REPLY，但磁盘只剩5%，请处理")).toBe(false);
    expect(isQuietTurnResult("NO_REPLY。备份失败")).toBe(false);
    expect(isQuietTurnResult("NO_REPLY（有2个任务失败）")).toBe(false);
    expect(isQuietTurnResult("NO_REPLY:disk-full")).toBe(false);
    expect(isQuietTurnResult("NO_REPLY-FAILED")).toBe(false);
  });

  it("handles pathological repeated emphasis safely without backtracking stalls", () => {
    const start = performance.now();
    const evil = `${"**NO_REPLY**".repeat(20)} trailing prose`;
    expect(isQuietTurnResult(evil)).toBe(false);
    expect(performance.now() - start).toBeLessThan(50);
  });
});
