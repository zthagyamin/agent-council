import type { AgentFeedbackMode } from "@t3tools/contracts";
import { coordinatorGuidance, type CoordinatorBand } from "./CoordinatorBudget.ts";
import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_HUB_SECTIONS,
  T3_CODE_LEAF_PEER_SECTIONS,
  T3_CODE_ORCHESTRATION_SECTIONS,
} from "@t3tools/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

export interface T3CodeToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
}

const normalizeAvailability = (
  availability: boolean | T3CodeToolAvailability,
): T3CodeToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (availability: boolean | T3CodeToolAvailability): string => {
  const tools = normalizeAvailability(availability);
  return [
    tools.browser ? T3_CODE_BROWSER_TOOL_INSTRUCTIONS : "",
    tools.device ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");
};

export interface CodexRuntimeInfo {
  readonly coordinatorBudget?: CoordinatorBand | undefined;
  readonly agentFeedback?: AgentFeedbackMode;
  readonly assignedLeaf?: boolean | undefined;
  readonly coordinatorHub?: boolean | undefined;
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | T3CodeToolAvailability = true,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const tools = toolInstructions(toolsAvailable);
  const sections =
    runtime.coordinatorHub === true
      ? T3_CODE_HUB_SECTIONS
      : runtime.assignedLeaf === true
        ? T3_CODE_LEAF_PEER_SECTIONS
        : T3_CODE_ORCHESTRATION_SECTIONS;
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      sections.map((section, index) => [
        `t3_code_orchestration_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: section },
      ]),
    ),
    t3_code_audio: {
      kind: "application",
      value:
        "Long recordings: use an existing timestamped transcript or local transcription first. Keep audio and base64 out of tool text. For verification, listen only to short clips around uncertain timestamps (typically 10–20 seconds). Track checked timestamps and findings so you can resume without replay. Do not stream a long recording into context in consecutive chunks. Honor explicit listening requirements and disclose any coverage gaps.",
    },
    // Each request re-reads the whole chat, so needless calls are the largest avoidable cost.
    t3_code_call_cost: {
      kind: "application",
      value: runtime.assignedLeaf
        ? "Every tool call re-sends your whole context, so make few, complete calls. Omit `yield_time_ms`, or raise it for slow commands: a short yield saves no time and adds a `wait`. When you must `wait`, use at least 60000 ms; it returns when the command ends. Batch independent reads in one `exec`."
        : 'Batch independent reads and checks in one exec. Omit `yield_time_ms` or raise it. For long jobs use // @exec: {"yield_time_ms":180000} and drain the same session via write_stdin in that exec. Use at least 60000 ms for wait. Reuse verified results until inputs change. Never repeat a write on a lost receipt. ' +
          coordinatorGuidance(runtime.coordinatorBudget ?? "unknown"),
    },
    t3_code_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({ harness: "Codex", ...runtime }),
    },
    ...(tools ? { t3_code_tools: { kind: "application", value: tools } } : {}),
  };
}
