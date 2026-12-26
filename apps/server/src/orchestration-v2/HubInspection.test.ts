import { describe, expect, it } from "vite-plus/test";

import {
  HUB_READ_MAX_BYTES,
  HUB_TURN_MAX_INSPECT_CALLS,
  HUB_TURN_MAX_READ_BYTES,
  enforceHubClientTextRead,
  hubAllowsLedgerMarkdown,
  hubInspectionDenial,
  hubPathInLedgerFolder,
  isHubMemoryMarkdown,
  isHubMemoryPath,
  makeHubTurnInspectionBudget,
  makeHubTurnInspectionTracker,
  reconcileHubTurnInspection,
  resolveHubInspectPath,
} from "./HubInspection.ts";

describe("HubInspection", () => {
  const hub = { ledger: "G:\\research\\alt\\总控\\总控账本.md" };
  const memoryRoots = ["C:\\Users\\demo\\.claude\\projects"];

  it("normalizes Windows extended prefixes, dot segments, slashes, and cwd-relative paths", () => {
    expect(resolveHubInspectPath("G:\\research\\alt\\总控\\..\\执行\\secret.md")).toBe(
      "G:/research/alt/执行/secret.md",
    );
    expect(resolveHubInspectPath("\\\\?\\G:\\research\\alt\\总控\\权威事实与红线.md")).toBe(
      "G:/research/alt/总控/权威事实与红线.md",
    );
    expect(resolveHubInspectPath("..\\执行\\item.ts", "G:\\research\\alt\\总控")).toBe(
      "G:/research/alt/执行/item.ts",
    );

    expect(hubPathInLedgerFolder(hub.ledger, "G:\\research\\alt\\总控\\..\\执行\\secret.md")).toBe(
      false,
    );
    expect(
      hubAllowsLedgerMarkdown(hub.ledger, "G:\\research\\alt\\总控\\..\\执行\\secret.md"),
    ).toBe(false);
    expect(hubPathInLedgerFolder(hub.ledger, "\\\\?\\G:\\research\\alt\\总控\\计划.md")).toBe(true);
    expect(hubAllowsLedgerMarkdown(hub.ledger, "\\\\?\\G:\\research\\alt\\总控\\计划.md")).toBe(
      true,
    );
    expect(
      isHubMemoryPath(
        "C:\\Users\\demo\\.claude\\projects\\slug\\memory\\..\\..\\secret.md",
        memoryRoots,
      ),
    ).toBe(false);
    expect(
      isHubMemoryMarkdown("c:/users/demo/.claude/projects/slug/memory/sub/prefs.md", memoryRoots),
    ).toBe(true);
  });

  it("blocks 72,000-byte reads, allows small spot checks, and reconciles long-line output bytes idempotently", () => {
    const tracker = makeHubTurnInspectionTracker();
    const turn1 = tracker.forTurn("turn-1");

    // 72,000 bytes <= 80,000 single-file cap, but > 48,000 per-turn cap.
    expect(
      hubInspectionDenial(hub, {
        tool: "Read",
        path: "G:\\research\\alt\\执行\\f72k.ts",
        bytes: 72_000,
        callId: "c-72k",
        turnBudget: turn1,
      }),
    ).toContain(`${Math.round(HUB_TURN_MAX_READ_BYTES / 1024)} KB`);

    // >80,000 without limit fails single-file cap.
    expect(
      hubInspectionDenial(hub, {
        tool: "Read",
        path: "G:\\research\\alt\\执行\\big.log",
        bytes: HUB_READ_MAX_BYTES + 1,
        callId: "c-big",
        turnBudget: turn1,
      }),
    ).toContain("over 80 KB");

    // Long-line Read with limit: 5 pre-charges conservatively (600 B), then reconciliation charges 72,000 B.
    expect(
      hubInspectionDenial(hub, {
        tool: "Read",
        path: "G:\\research\\alt\\执行\\longline.js",
        bytes: 72_000,
        limit: 5,
        callId: "c-long",
        turnBudget: turn1,
      }),
    ).toBeUndefined();
    expect(turn1.readBytes).toBe(600);
    // Replaying same callId is idempotent.
    expect(
      hubInspectionDenial(hub, {
        tool: "Read",
        path: "G:\\research\\alt\\执行\\longline.js",
        bytes: 72_000,
        limit: 5,
        callId: "c-long",
        turnBudget: turn1,
      }),
    ).toBeUndefined();
    expect(turn1.calls).toBe(1);

    reconcileHubTurnInspection(turn1, {
      callId: "c-long",
      tool: "Read",
      actualBytes: 72_000,
    });
    // Repeating reconcile with same bytes is idempotent.
    reconcileHubTurnInspection(turn1, {
      callId: "c-long",
      tool: "Read",
      actualBytes: 72_000,
    });
    expect(turn1.readBytes).toBe(72_000);

    // Subsequent tiny non-ledger Read/Grep in turn 1 is denied.
    expect(
      hubInspectionDenial(hub, {
        tool: "Read",
        path: "G:\\research\\alt\\执行\\tiny.ts",
        bytes: 100,
        callId: "c-tiny",
        turnBudget: turn1,
      }),
    ).toContain(`${Math.round(HUB_TURN_MAX_READ_BYTES / 1024)} KB`);
    expect(
      hubInspectionDenial(hub, {
        tool: "Grep",
        path: "G:\\research\\alt\\执行",
        callId: "c-grep",
        turnBudget: turn1,
      }),
    ).toContain(`${Math.round(HUB_TURN_MAX_READ_BYTES / 1024)} KB`);

    // Turn 2 resets cleanly.
    const turn2 = tracker.forTurn("turn-2");
    expect(turn2.calls).toBe(0);
    expect(turn2.readBytes).toBe(0);
    for (let i = 0; i < HUB_TURN_MAX_INSPECT_CALLS; i++) {
      expect(
        hubInspectionDenial(hub, {
          tool: "Grep",
          path: "G:\\research\\alt\\执行",
          callId: `t2-${i}`,
          turnBudget: turn2,
        }),
      ).toBeUndefined();
    }
    expect(
      hubInspectionDenial(hub, {
        tool: "Glob",
        path: "G:\\research\\alt\\执行",
        callId: "t2-over",
        turnBudget: turn2,
      }),
    ).toContain("per-turn inspection budget reached");
  });

  it("enforces client-served reads paired with permission pre-charges and rejects oversized long-line slices", () => {
    const budget = makeHubTurnInspectionBudget();
    const target = "G:\\research\\alt\\执行\\min.js";
    expect(
      hubInspectionDenial(hub, {
        tool: "Read",
        path: target,
        bytes: 100_000,
        limit: 5,
        callId: "perm-1",
        turnBudget: budget,
      }),
    ).toBeUndefined();
    expect(budget.calls).toBe(1);
    expect(budget.readBytes).toBe(600);

    // Oversized actual slice (72 KB single line) is rejected before delivery without corrupting call/byte budget.
    expect(
      enforceHubClientTextRead(hub, budget, {
        path: target,
        actualBytes: 72_000,
      }),
    ).toContain("48,000 bytes");
    expect(budget.readBytes).toBe(0);

    // Paired normal read reconciles without double counting calls.
    const small = "G:\\research\\alt\\执行\\ok.ts";
    expect(
      hubInspectionDenial(hub, {
        tool: "Read",
        path: small,
        bytes: 12_000,
        callId: "perm-2",
        turnBudget: budget,
      }),
    ).toBeUndefined();
    expect(
      enforceHubClientTextRead(hub, budget, {
        path: small,
        actualBytes: 12_000,
      }),
    ).toBeUndefined();
    expect(budget.calls).toBe(2);
    expect(budget.readBytes).toBe(12_000);
  });
});
