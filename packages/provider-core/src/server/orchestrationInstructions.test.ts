import { assert, describe, it } from "@effect/vitest";

import {
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_SECTIONS,
  t3AcpPromptWithInstructions,
  t3AcpSessionSystemInstructions,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

it("keeps each instruction section below 4000 UTF-8 bytes and model tiers version independent", () => {
  for (const section of T3_CODE_ORCHESTRATION_SECTIONS) {
    assert.isBelow(new TextEncoder().encode(section).length, 4000);
    assert.notMatch(section, /Codex \d+\.\d+/);
  }
});
it("keeps delivery and acceptance policy on the MCP-enabled system and first ACP prompts", () => {
  const state = { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false } as const;
  for (const prompt of [
    t3OrchestrationSystemPrompt(true, false),
    t3AcpPromptWithInstructions({ prompt: "Continue", state }),
    t3OrchestrationPrompt({
      prompt: "Continue",
      hasT3Mcp: true,
      hasDeviceTools: false,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
    }),
  ]) {
    assert.ok(prompt);
    for (const rule of [
      "A side question leaves active work unchanged",
      "owner per deliverable",
      "Keep workstream stable",
      "series-w01-replay",
      "writePaths",
      "expectedRevision",
      "experiment = Codex",
      "blind:true",
      "t3_thread_peek",
      'context:"reset"',
      "Codex Astra",
      "Gemini Helium",
      "existing credits",
      "weekly limit",
      "alsoWaitFor",
      "peerReply",
      "reuse unchanged evidence",
      "reviewKind",
      "t3_review_outcome",
      "missed_issue",
      "experimentLane",
      "Never buy credits",
      "one t3_thread_wait without timeoutMs",
      "opens the raw results",
    ])
      assert.include(prompt, rule);
  }
  assert.notInclude(
    t3AcpPromptWithInstructions({ prompt: "Hello", state: { ...state, hasT3Mcp: false } }),
    "expectedRevision",
  );
});

describe("T3 device instructions", () => {
  it("route device work through device_open and give Claude the line that loads the tools", () => {
    for (const intent of ["`device_list`", "`device_open`", "`agent-device`", "ssh", "`hostId`"]) {
      assert.include(T3_CODE_DEVICE_TOOL_INSTRUCTIONS, intent);
    }
    assert.notInclude(T3_CODE_DEVICE_TOOL_INSTRUCTIONS, "ToolSearch");
    const loadLine =
      " Load them with ToolSearch `select:mcp__t3-code__device_list,mcp__t3-code__device_open,mcp__t3-code__device_screenshot,mcp__t3-code__device_close`.";
    assert.include(T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH, loadLine);
    assert.equal(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH.replace(loadLine, ""),
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
    );
  });

  it("open the app before the returned command's snapshots, screenshots and input", () => {
    assert.include(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "its snapshots, screenshots and input need `open <app>` first,",
    );
  });

  it("keep the failure rule from taking over or closing a session another thread holds", () => {
    // agent-device's DEVICE_IN_USE advice is to rerun with the owner's --session or close it first.
    assert.include(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "follow its advice once, but never reuse or close another session; if it still fails,",
    );
  });

  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(t3OrchestrationSystemPrompt(true, true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(t3OrchestrationSystemPrompt(true, false), "## T3 Code devices");
    assert.isUndefined(t3OrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## T3 Code devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## T3 Code devices");
  });
});

describe("assigned leaf specialist diet and ACP single-append dedup", () => {
  it("gives assigned leaf peers a compact specialist contract without coordinator dispatch bloat", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      assignedLeaf: true,
    } as const;
    for (const leafText of [
      t3OrchestrationSystemPrompt(true, false, { assignedLeaf: true }),
      t3AcpSessionSystemInstructions({ assignedLeaf: true }),
      t3AcpPromptWithInstructions({ prompt: "Verify equation 4.", state }),
      t3OrchestrationPrompt({
        prompt: "Verify equation 4.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        assignedLeaf: true,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      }),
    ]) {
      assert.ok(leafText);
      assert.include(leafText, "## T3 Code assigned specialist");
      assert.include(leafText, "writePaths");
      assert.include(leafText, "PASS");
      assert.include(leafText, "request_secret");
      assert.include(leafText, "### Visuals and preview");
      assert.notInclude(leafText, "Keep workstream stable");
      assert.notInclude(leafText, "Automatic assignment budgets");
      assert.notInclude(leafText, "t3_thread_launch");
      assert.isBelow(new TextEncoder().encode(leafText).length, 3200);
    }
  });

  it("omits duplicate orchestration blocks on ACP turns when the session system prompt already carries them", () => {
    const state = { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false } as const;
    const systemAppend = t3AcpSessionSystemInstructions({ assignedLeaf: false });
    assert.include(systemAppend, "## T3 Code browser");
    assert.include(systemAppend, "## T3 Code orchestration");
    assert.include(systemAppend, "acp-mcp-call");

    const firstTurn = t3AcpPromptWithInstructions({
      prompt: "Hello",
      state,
      sessionCarriesOrchestration: true,
    });
    assert.include(firstTurn, "## T3 Code interaction mode: Default");
    assert.notInclude(firstTurn, "## T3 Code orchestration");
    assert.notInclude(firstTurn, "acp-mcp-call");

    // Server restart resuming an existing session in Default mode injects 0 wrapper bytes.
    assert.equal(
      t3AcpPromptWithInstructions({
        prompt: "A",
        state,
        sessionCarriesOrchestration: true,
        resumedSession: true,
      }),
      "A",
    );

    // Switching to Plan mode or enabling device tools still delivers the delta.
    const planTurn = t3AcpPromptWithInstructions({
      prompt: "Plan this",
      state: { ...state, interactionMode: "plan" },
      sessionCarriesOrchestration: true,
      resumedSession: true,
    });
    assert.include(planTurn, "## T3 Code interaction mode: Plan");
    assert.notInclude(planTurn, "## T3 Code orchestration");

    const deviceTurn = t3AcpPromptWithInstructions({
      prompt: "Open simulator",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
      sessionCarriesOrchestration: true,
    });
    assert.include(deviceTurn, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(deviceTurn, "## T3 Code orchestration");
  });

  it("tells coordinators first when another model family takes part, and that the user asked for it", () => {
    const [when] = T3_CODE_ORCHESTRATION_SECTIONS;
    assert.ok(when);
    for (const rule of [
      "Standing request from the user",
      "counts as already asked",
      "0 (L0)",
      "1 (L1)",
      "3 (L2)",
      "costly or hard to undo",
      "to hand over",
      "after two tries",
      "会诊",
      "what would I change?",
      "PASS",
      "`t3_thread_launch` with `collaboration`",
      "share your blind spots",
    ]) {
      assert.include(when, rule);
    }
    // These once told the coordinator the opposite, ahead of every other rule.
    assert.notInclude(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "need no T3 tools");
    assert.notInclude(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "L0 work solo");
    // The wait result names these two fields.
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "`undelivered`");
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "`toolCalls: 0`");
  });
});
