import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  PlanId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  RunId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2HistoricalMessage,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { handoffCoverage, historyCost, selectHistory } from "./handoffBudget.ts";

const now = DateTime.makeUnsafe("2026-12-22T00:00:00Z");
const threadId = ThreadId.make("thread:handoff-priority");
const providerThreadId = ProviderThreadId.make("provider-thread:source");

const historical = (
  id: string,
  run: number | null,
  role: "user" | "assistant",
  text: string,
  extra?: Partial<OrchestrationV2HistoricalMessage>,
): OrchestrationV2HistoricalMessage => ({
  itemId: TurnItemId.make(id),
  role,
  text,
  threadId,
  runId: run === null ? null : RunId.make(`run:${run}`),
  providerThreadId,
  status: "completed",
  kind: role === "user" ? "user_message" : "assistant_message",
  ...extra,
});

const itemBase = (id: string, run: number) => ({
  id: TurnItemId.make(id),
  threadId,
  runId: RunId.make(`run:${run}`),
  nodeId: null,
  providerThreadId,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed" as const,
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
});

describe("handoffBudget priority and stale-state counterexamples", () => {
  it("never overflows budget when outline share exceeds remaining bytes after coverage", () => {
    const budget = 2_000;
    const coverage = "Context coverage summary: " + "c".repeat(1_350);
    const messages = [
      historical("u1", 1, "user", "hi"),
      historical("a1", 1, "assistant", "x".repeat(600)),
    ];
    const selected = selectHistory({
      messages,
      coverage,
      outline: [],
      budget,
    });
    assert.isAtMost(historyCost(selected.messages, selected.context), budget);
  });

  it("keeps the original user goal when the latest assistant reply would monopolize the budget", () => {
    const goal = historical(
      "u1",
      1,
      "user",
      "Original goal: keep public API backwards compatible and preserve v1 token handling. " +
        "C".repeat(320),
    );
    const decision = historical(
      "a1",
      1,
      "assistant",
      "Key decision: preserve v1 token parser in legacy.ts. " + "K".repeat(1_600),
    );
    const followUp = historical("u2", 2, "user", "Run full diagnostics.");
    const verboseReply = historical("a2", 2, "assistant", "D".repeat(5_700));
    const budget = 8_500;
    const selected = selectHistory({
      messages: [goal, decision, followUp, verboseReply],
      coverage: "runs 1-2",
      outline: [],
      budget,
    });
    const ids = new Set(selected.messages.map((m) => m.itemId));
    assert.isTrue(ids.has(goal.itemId));
    assert.isTrue(ids.has(followUp.itemId));
    assert.isTrue(ids.has(decision.itemId));
    assert.isAtMost(historyCost(selected.messages, selected.context), budget);
  });

  it("keeps the previous round key decision and plan ahead of redundant progress updates", () => {
    const goal = historical("u1", 1, "user", "Migrate auth to JWT without breaking v1.");
    const plan = historical("p1", 1, "assistant", "Plan: RS256 rotation + HMAC fallback.", {
      kind: "proposed_plan",
    });
    const prevDecision = historical(
      "a1-final",
      1,
      "assistant",
      "Round 1 decision: auth/jwt.ts uses dual verification. " + "K".repeat(250),
    );
    const currentAsk = historical("u2", 2, "user", "Apply migration and verify.");
    const progress = Array.from({ length: 14 }, (_, i) =>
      historical(`a2-p${i + 1}`, 2, "assistant", `Progress ${i + 1}: ` + "P".repeat(420)),
    );
    const latestReply = historical("a2-final", 2, "assistant", "Build failed on import cycle.");
    const budget = 10_000;
    const selected = selectHistory({
      messages: [goal, plan, prevDecision, currentAsk, ...progress, latestReply],
      coverage: "runs 1-2",
      outline: [],
      budget,
    });
    const ids = new Set(selected.messages.map((m) => m.itemId));
    assert.isTrue(ids.has(goal.itemId));
    assert.isTrue(ids.has(plan.itemId));
    assert.isTrue(ids.has(prevDecision.itemId));
    assert.isTrue(ids.has(currentAsk.itemId));
    assert.isTrue(ids.has(latestReply.itemId));
    assert.isAtMost(historyCost(selected.messages, selected.context), budget);
  });

  it("prefers human-typed instructions over relayed messages and keeps completed conclusion before interrupted output", () => {
    const relayedStart = historical("u0-relay", 1, "user", "[T3 Code: agent] Bootstrapped", {
      relayed: true,
    });
    const humanGoal = historical("u1-human", 2, "user", "Human goal: " + "G".repeat(350));
    const completedDecision = historical(
      "a2-done",
      2,
      "assistant",
      "Verified decision: " + "V".repeat(350),
      { status: "completed", runStatus: "completed" },
    );
    const humanLatest = historical("u3-human", 3, "user", "Verify edge case: " + "H".repeat(350));
    const interruptedProgress = historical(
      "a3-p1",
      3,
      "assistant",
      "Log dump: " + "L".repeat(1_200),
      {
        status: "interrupted",
        runStatus: "interrupted",
      },
    );
    const interruptedTail = historical("a3-tail", 3, "assistant", "Stopped mid-check.", {
      status: "interrupted",
      runStatus: "interrupted",
    });
    const relayedEnd = historical(
      "u4-relay",
      4,
      "user",
      "[T3 Code: schedule] " + "S".repeat(3_200),
      {
        relayed: true,
      },
    );
    const budget = 5_500;
    const selected = selectHistory({
      messages: [
        relayedStart,
        humanGoal,
        completedDecision,
        humanLatest,
        interruptedProgress,
        interruptedTail,
        relayedEnd,
      ],
      coverage: "runs 1-4",
      budget,
    });
    const ids = new Set(selected.messages.map((m) => m.itemId));
    assert.isTrue(ids.has(humanGoal.itemId));
    assert.isTrue(ids.has(completedDecision.itemId));
    assert.isTrue(ids.has(humanLatest.itemId));
    assert.isAtMost(historyCost(selected.messages, selected.context), budget);
  });

  it("protects both latest command outcome and latest verified file change when file change comes last", () => {
    const goal = historical("u1", 1, "user", "Update config and run tests.");
    const cmd = historical("c1", 1, "assistant", "Command: vp test\nExit code: 0\nAll passed", {
      kind: "command_execution",
    });
    const verifiedEdit = historical("f1", 1, "assistant", "File change: src/config.ts", {
      kind: "file_change",
      status: "completed",
    });
    const failedEdit = historical("f2", 2, "assistant", "File change: src/broken.ts", {
      kind: "file_change",
      status: "failed",
    });
    const filler = Array.from({ length: 12 }, (_, i) =>
      historical(`a-fill-${i}`, i + 3, "assistant", "F".repeat(500)),
    );
    const budget = 5_000;
    const selected = selectHistory({
      messages: [goal, cmd, verifiedEdit, ...filler, failedEdit],
      coverage: "runs 1-14",
      budget,
    });
    const ids = new Set(selected.messages.map((m) => m.itemId));
    assert.isTrue(ids.has(cmd.itemId));
    assert.isTrue(ids.has(verifiedEdit.itemId));
    assert.isAtMost(historyCost(selected.messages, selected.context), budget);
  });

  it("does not let a long older response displace a newer response that fits", () => {
    const messages = [
      historical("goal", 1, "user", "Preserve format."),
      historical("older", 1, "assistant", "b".repeat(5_100)),
      historical("latest", 2, "user", "Keep failures."),
      historical("command", 2, "assistant", "tests passed", { kind: "command_execution" }),
      historical("reply", 2, "assistant", "x".repeat(4_000)),
    ];
    const selected = selectHistory({ messages, coverage: "runs 1–2", budget: 8192, outline: [] });
    assert.isTrue(selected.messages.some((m) => m.itemId === "reply"));
    assert.isAtMost(historyCost(selected.messages, selected.context), 8192);
  });

  it("keeps small work receipts ahead of a reply larger than half the space", () => {
    const messages = [
      historical("goal", 1, "user", "Preserve format. " + "a".repeat(420)),
      historical("choice", 1, "assistant", "Approved decision. " + "b".repeat(520)),
      historical("latest", 2, "user", "Keep failures."),
      historical("relay", 2, "user", "Peer progress. " + "c".repeat(1_080), { relayed: true }),
      historical("command", 2, "assistant", "test complete", { kind: "command_execution" }),
      historical("file", 2, "assistant", "File change: sample.json", { kind: "file_change" }),
      historical("reply", 2, "assistant", "Summary. " + "x".repeat(4_960)),
    ];
    const budget = 8192;
    const selected = selectHistory({ messages, coverage: "runs 1–2", budget, outline: [] });
    const ids = selected.messages.map((m) => m.itemId);
    for (const message of messages.filter((m) => !m.relayed && m.itemId !== "reply"))
      assert.include(ids, message.itemId);
    assert.isTrue([...selected.messages, ...selected.outline].some((m) => m.itemId === "reply"));
    assert.isAtMost(historyCost(selected.messages, selected.context), budget);
  });

  it("preserves per-turn final answers when runId is null and outlines omitted proposed plans", () => {
    const u1 = historical("u1", null, "user", "First imported request " + "A".repeat(950));
    const a1Interim = historical("a1-i", null, "assistant", "Interim note");
    const a1Final = historical(
      "a1-f",
      null,
      "assistant",
      "First imported answer " + "B".repeat(950),
    );
    const p1 = historical("p1", null, "assistant", "Imported plan " + "C".repeat(950), {
      kind: "proposed_plan",
    });
    const u2 = historical("u2", null, "user", "Second imported request " + "D".repeat(950));
    const a2Final = historical(
      "a2-f",
      null,
      "assistant",
      "Second imported answer " + "E".repeat(950),
    );
    const selected = selectHistory({
      messages: [u1, a1Interim, a1Final, p1, u2, a2Final],
      coverage: "imported",
      outline: [],
      budget: 5_000,
    });
    const outlineIds = new Set(selected.outline.map((m) => m.itemId));
    const keptIds = new Set(selected.messages.map((m) => m.itemId));
    assert.isTrue(keptIds.has(a1Final.itemId) || outlineIds.has(a1Final.itemId));
    assert.isTrue(keptIds.has(p1.itemId) || outlineIds.has(p1.itemId));
    assert.isFalse(outlineIds.has(a1Interim.itemId));
    assert.isAtMost(historyCost(selected.messages, selected.context), 5_000);
  });

  it("drops stale, cancelled, superseded, or settled-subagent todo lists and failed file changes from coverage", () => {
    const coverageOf = (...items: ReadonlyArray<OrchestrationV2TurnItem>) =>
      handoffCoverage({ threadId, coveredRunOrdinals: { from: 1, to: 1 }, items });

    const cancelledTodo: OrchestrationV2TurnItem = {
      ...itemBase("todo-cancelled", 1),
      type: "todo_list",
      status: "cancelled",
      planId: PlanId.make("plan-cancelled"),
      steps: [{ id: "1", text: "Stale cancelled step", status: "pending" }],
    };
    assert.notInclude(coverageOf(cancelledTodo), "Unfinished steps");

    const oldTodo: OrchestrationV2TurnItem = {
      ...itemBase("todo-old", 1),
      type: "todo_list",
      planId: PlanId.make("plan-1"),
      steps: [{ id: "1", text: "Old plan step", status: "pending" }],
    };
    const newerPlan: OrchestrationV2TurnItem = {
      ...itemBase("plan-new", 2),
      type: "proposed_plan",
      planId: PlanId.make("plan-2"),
      markdown: "New direction",
      streaming: false,
    };
    assert.notInclude(coverageOf(oldTodo, newerPlan), "Unfinished steps");

    const subagentDone: OrchestrationV2TurnItem = {
      ...itemBase("subagent-item", 1),
      type: "subagent",
      status: "completed",
      subagentId: NodeId.make("node:subagent"),
      origin: "app_owned",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      childThreadId: null,
      prompt: "Investigate",
      result: "Done",
    };
    const subagentTodo: OrchestrationV2TurnItem = {
      ...itemBase("todo-subagent", 1),
      parentItemId: subagentDone.id,
      type: "todo_list",
      planId: PlanId.make("plan-sub"),
      steps: [{ id: "1", text: "Subagent internal step", status: "pending" }],
    };
    assert.notInclude(coverageOf(subagentDone, subagentTodo), "Unfinished steps");

    const compacts = Array.from({ length: 6 }, (_, i) => ({
      ...itemBase(`compact-${i}`, i + 2),
      type: "user_message" as const,
      createdBy: "user" as const,
      creationSource: "web" as const,
      messageId: MessageId.make(`m-c-${i}`),
      inputIntent: "turn_start" as const,
      text: "/compact",
      attachments: [],
    }));
    assert.include(coverageOf(oldTodo, ...compacts), "Unfinished steps");

    const failedFileChange: OrchestrationV2TurnItem = {
      ...itemBase("fc-failed", 1),
      type: "file_change",
      status: "failed",
      fileName: "src/not-applied.ts",
    };
    const okFileChange: OrchestrationV2TurnItem = {
      ...itemBase("fc-ok", 1),
      type: "file_change",
      status: "completed",
      fileName: "src/applied.ts",
    };
    const filesCoverage = coverageOf(okFileChange, failedFileChange);
    assert.include(filesCoverage, "applied.ts");
    assert.notInclude(filesCoverage, "not-applied.ts");
    for (const status of [
      "interrupted",
      "running",
      "waiting",
      "pending",
      "idle",
      "cancelled",
    ] as const)
      assert.notInclude(coverageOf({ ...failedFileChange, status }), "not-applied.ts");
  });
});
