import {
  ANTIGRAVITY_DEFAULT_MODEL,
  type AntigravityAuthMethod,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  PROVIDER_SEND_TURN_MAX_IMAGE_BYTES,
  type ProviderSendTurnInput,
  type RuntimeMode,
} from "@t3tools/contracts";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- permissionDisposition runs synchronously without an Effect FileSystem service.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- local memory roots join cleanly without async Path service.
import * as NodePath from "node:path";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import {
  makeAntigravityStderrHandler,
  makeAntigravityStdoutTransform,
} from "../antigravityAuthSupport.ts";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  acpPermissionDisposition,
  acpWritePathsAllowRequest,
  isAcpMutationKind,
  unknownRecord,
  type AcpRuntimePolicy,
} from "@t3tools/provider-acp/server/clientPolicy";
import type { AcpSessionModeState } from "@t3tools/provider-acp/server/runtimeModel";
import { T3_MCP_TOOL_NAMES } from "@t3tools/shared/t3McpToolPresentation";
import packageJson from "../../../package.json" with { type: "json" };
import {
  HUB_ADVERTISED_MCP_TOOLS,
  HUB_READ_MAX_BYTES,
  HUB_READ_MAX_LINES,
  HUB_TURN_MAX_INSPECT_CALLS,
  HUB_TURN_MAX_READ_BYTES,
  NOT_READ_AS_TEXT,
  hubInspectionDenial,
  hubLedgerDir,
  hubPathInLedgerFolder,
  isHubMemoryPath,
  makeHubTurnInspectionTracker,
  normalizeHubComparePath,
  reconcileHubTurnInspection,
  resolveHubInspectPath,
  runsListedScript,
  type HubInspectTool,
  type HubTurnInspectionBudget,
  type HubTurnInspectionTracker,
} from "../../orchestration-v2/hub.ts";
import {
  extractAcpCommandLine,
  isReadOnlyInspectionCommand,
} from "../readOnlyInspectionCommand.ts";
import { normalizeAntigravitySessionUpdate } from "./AntigravityProtocol.ts";

export interface AntigravityAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  | "authMethodId"
  | "authenticateEagerly"
  | "cancelBehavior"
  | "clientCapabilities"
  | "clientInfo"
  | "onStderr"
  | "resumeMethod"
  | "sessionMeta"
  | "transformSessionUpdate"
  | "transformStdout"
> {
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly onAuthorizationUrl?: (url: string) => Effect.Effect<void, EffectAcpErrors.AcpError>;
  /** Serve `fs/read_text_file` from T3 instead of the agent's native reader. */
  readonly clientFileReads?: boolean;
  readonly clientCapabilities?: AcpSessionRuntime.AcpSessionRuntimeOptions["clientCapabilities"];
  /** The installed version, known before `initialize`; it picks the client name. */
  readonly runtimeVersion?: string | null;
  /** Conversational sessions only; helpers and probes leave the system prompt untouched. */
  readonly sessionSystemPromptAppend?: string;
  readonly authMethod?: AntigravityAuthMethod;
}

function parseAntigravityVersion(version: string | null | undefined) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? "");
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersions(left: ReadonlyArray<number>, right: ReadonlyArray<number>) {
  for (let index = 0; index < 3; index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

// `agy acp` 1.5.1 offers every model to every ACP client; older runtimes allowlist editors.
export const OPEN_MODEL_ACCESS_RELEASE = [1, 5, 1] as const;
// `agy acp` 1.5.0 steers a running turn with the next prompt; the 1.4 harness queues it.
const PROMPT_STEERING_RELEASE = [1, 5, 0] as const;

export const antigravitySteersWithPrompt = (
  initializeResult: EffectAcpSchema.InitializeResponse,
) => {
  const parsed = parseAntigravityVersion(initializeResult.agentInfo?.version);
  return parsed !== undefined && compareVersions(parsed, PROMPT_STEERING_RELEASE) >= 0;
};

/** Whether a runtime that reported its version serves T3 Code, not only allowlisted editors. */
export const antigravityServesT3Code = (version: string) => {
  const parsed = parseAntigravityVersion(version);
  return parsed === undefined || compareVersions(parsed, OPEN_MODEL_ACCESS_RELEASE) >= 0;
};

export const antigravityAppendsSystemPrompt = (
  initializeResult: EffectAcpSchema.InitializeResponse,
) => {
  const extension = initializeResult.agentCapabilities?._meta?.antigravity;
  return (
    Predicate.isObject(extension) &&
    Predicate.isObject(extension.systemPrompt) &&
    extension.systemPrompt.append === true
  );
};

export function antigravitySessionMeta(
  initializeResult: EffectAcpSchema.InitializeResponse,
  systemPromptAppend?: string,
): EffectAcpSchema.NewSessionRequest["_meta"] | undefined {
  return systemPromptAppend !== undefined && antigravityAppendsSystemPrompt(initializeResult)
    ? { antigravity: { systemPrompt: { append: systemPromptAppend } } }
    : undefined;
}

export const makeAntigravityAcpRuntime = Effect.fn("makeAntigravityAcpRuntime")(function* (
  input: AntigravityAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  SecureRandom.SecureRandom | Scope.Scope
> {
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...input,
      authMethodId: input.authMethod ?? "oauth-personal",
      authenticateEagerly: true,
      resumeMethod: "resume",
      cancelBehavior: "wait-for-prompt",
      clientInfo: { name: "t3-code", title: "T3 Code", version: packageJson.version },
      sessionMeta: (initializeResult) =>
        antigravitySessionMeta(initializeResult, input.sessionSystemPromptAppend),
      clientCapabilities: {
        ...input.clientCapabilities,
        // Advertising writes swaps the agent's diff edits for whole-file client_edit_file.
        fs: {
          readTextFile: input.clientFileReads === true,
          writeTextFile: false,
        },
        terminal: false,
      },
      transformStdout: makeAntigravityStdoutTransform(
        input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {},
      ),
      onStderr: makeAntigravityStderrHandler(
        input.onAuthorizationUrl ? { onAuthorizationUrl: input.onAuthorizationUrl } : {},
      ),
      transformSessionUpdate: normalizeAntigravitySessionUpdate,
    }).pipe(
      Layer.provide(
        Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, input.childProcessSpawner),
      ),
    ),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});

export function antigravityPermissionMode(runtimeMode: RuntimeMode): string {
  switch (runtimeMode) {
    case "full-access":
      return "yolo";
    case "auto-accept-edits":
      return "auto_edit";
    case "auto":
      return "auto";
    case "approval-required":
      return "default";
  }
}

/**
 * The agy CLI rejects `yolo` and `auto_edit`, and sessions without native Auto reject `auto`.
 * Those stay in `default`, where it asks before acting and T3 answers from the live runtime
 * policy, so permission changes apply on the next turn without a restart.
 */
export function antigravitySessionMode(
  modeId: string,
  modeState: AcpSessionModeState | undefined,
): string {
  if (modeId === "auto") {
    return modeState?.availableModes.some((mode) => mode.id === "auto") === true
      ? "auto"
      : "default";
  }
  return modeId === "yolo" || modeId === "auto_edit" ? "default" : modeId;
}

// Only calls that name T3's server: before agy 1.5.8 "Running <tool>" names no server, so another
// MCP server's tool of the same name would pass.
const ANTIGRAVITY_T3_MCP_TITLE = /^Run mcp_t3-code_(?<tool>[A-Za-z0-9_]+)\??$/;

// call_mcp_tool is the one call whose rawInput names a server and tool; in every other call
// rawInput is the tool's own arguments.
const ANTIGRAVITY_PROXIED_MCP_TITLE = /^MCP Tool (?<tool>[A-Za-z0-9_]+)\??$/;

function extractAntigravityT3McpTool(
  request: EffectAcpSchema.RequestPermissionRequest,
): string | undefined {
  const title = request.toolCall.title?.trim() ?? "";
  const rawInput = unknownRecord(request.toolCall.rawInput);
  const proxiedTool = ANTIGRAVITY_PROXIED_MCP_TITLE.exec(title)?.groups?.tool;
  if (proxiedTool !== undefined) {
    return rawInput?.ServerName === "t3-code" &&
      rawInput.ToolName === proxiedTool &&
      T3_MCP_TOOL_NAMES.has(proxiedTool)
      ? proxiedTool
      : undefined;
  }
  if (typeof rawInput?.CommandLine === "string") return undefined;
  const tool = ANTIGRAVITY_T3_MCP_TITLE.exec(title)?.groups?.tool;
  return tool !== undefined && T3_MCP_TOOL_NAMES.has(tool) ? tool : undefined;
}

function isAntigravityT3McpRequest(request: EffectAcpSchema.RequestPermissionRequest): boolean {
  return extractAntigravityT3McpTool(request) !== undefined;
}

const hubInspectionBudgets = new WeakMap<object, HubTurnInspectionTracker>();

export interface AntigravityPermissionDispositionOptions {
  readonly turnKey?: string | null | undefined;
  readonly preview?: boolean | undefined;
  readonly budget?: HubTurnInspectionBudget | undefined;
  readonly memoryRoots?: ReadonlyArray<string> | undefined;
}

export function defaultAntigravityHubMemoryRoots(): ReadonlyArray<string> {
  const roots: string[] = [];
  const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
  if (typeof claudeConfigDir === "string" && claudeConfigDir.trim().length > 0) {
    roots.push(NodePath.join(claudeConfigDir.trim(), "projects"));
  }
  const home = NodeOS.homedir();
  if (home.length > 0) {
    roots.push(NodePath.join(home, ".claude", "projects"));
  }
  return roots;
}

function extractAntigravityInspectPath(
  request: EffectAcpSchema.RequestPermissionRequest,
): string | undefined {
  const locationPath = request.toolCall.locations?.[0]?.path;
  if (typeof locationPath === "string" && locationPath.length > 0) return locationPath;
  const rawInput = unknownRecord(request.toolCall.rawInput);
  for (const key of ["Path", "AbsolutePath", "SearchPath", "DirectoryPath", "file_path", "path"]) {
    const candidate = rawInput?.[key];
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return undefined;
}

function extractAntigravityInspectLimit(rawInput: unknown): number | undefined {
  const rec = unknownRecord(rawInput);
  if (rec === undefined) return undefined;
  if (typeof rec.limit === "number") return rec.limit;
  const start =
    typeof rec.StartLine === "number"
      ? rec.StartLine
      : typeof rec.startLine === "number"
        ? rec.startLine
        : undefined;
  const end =
    typeof rec.EndLine === "number"
      ? rec.EndLine
      : typeof rec.endLine === "number"
        ? rec.endLine
        : undefined;
  if (start !== undefined && end !== undefined && end >= start) {
    return end - start + 1;
  }
  return undefined;
}

function statAntigravityLocalFileBytes(filePath: string): number | undefined {
  try {
    const stat = NodeFS.statSync(filePath, { throwIfNoEntry: false });
    return stat?.isFile() ? stat.size : undefined;
  } catch {
    return undefined;
  }
}

export function extractAntigravityToolOutputBytes(update: {
  readonly rawOutput?: unknown;
  readonly content?: unknown;
}): number {
  const measureValue = (value: unknown): number => {
    if (value === undefined || value === null) return 0;
    if (typeof value === "string") return Buffer.byteLength(value, "utf8");
    if (Array.isArray(value)) {
      let total = 0;
      for (const item of value) total += measureValue(item);
      return total;
    }
    if (typeof value === "object") {
      const rec = value as Record<string, unknown>;
      if (rec.type === "image") return 0;
      if (typeof rec.text === "string") return Buffer.byteLength(rec.text, "utf8");
      if (typeof rec.content === "string") return Buffer.byteLength(rec.content, "utf8");
      if (rec.content !== undefined) return measureValue(rec.content);
      if (rec.file !== undefined && typeof rec.file === "object" && rec.file !== null) {
        const fileRec = rec.file as Record<string, unknown>;
        if (typeof fileRec.content === "string") {
          return Buffer.byteLength(fileRec.content, "utf8");
        }
      }
      return Buffer.byteLength(JSON.stringify(rec), "utf8");
    }
    return Buffer.byteLength(String(value), "utf8");
  };
  // ACP often includes the same result twice, raw and projected for display.
  return Math.max(measureValue(update.rawOutput), measureValue(update.content));
}

/** Tracks native ACP tool_call metadata per turn so tool_call_update reconciles actual bytes cleanly. */
export function makeAntigravityHubNotificationReconciler(memoryRoots?: ReadonlyArray<string>) {
  let activeTurnKey: string | undefined;
  let toolMetaByCallId = new Map<string, { kind?: string; path?: string; title?: string }>();
  return (
    notification: EffectAcpSchema.SessionNotification,
    policy: AcpRuntimePolicy,
    turnKey: string,
    budget: HubTurnInspectionBudget,
  ) => {
    if (policy.coordinatorHubPolicy === undefined) return;
    if (activeTurnKey !== turnKey) {
      activeTurnKey = turnKey;
      toolMetaByCallId = new Map();
    }
    const update = notification.update;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return;
    }
    const existingMeta = toolMetaByCallId.get(update.toolCallId) ?? {};
    const updateRecord = unknownRecord(update) ?? {};
    const rawInput = unknownRecord(updateRecord.rawInput);
    const locations = Array.isArray(updateRecord.locations)
      ? (updateRecord.locations as ReadonlyArray<{ readonly path?: string }>)
      : undefined;
    const candidatePath =
      locations?.[0]?.path ??
      ["Path", "AbsolutePath", "SearchPath", "DirectoryPath", "file_path", "path"]
        .map((key) => rawInput?.[key])
        .find((val): val is string => typeof val === "string" && val.length > 0);
    const mergedMeta = {
      ...(updateRecord.kind !== undefined
        ? { kind: String(updateRecord.kind) }
        : existingMeta.kind !== undefined
          ? { kind: existingMeta.kind }
          : {}),
      ...(candidatePath !== undefined
        ? { path: candidatePath }
        : existingMeta.path !== undefined
          ? { path: existingMeta.path }
          : {}),
      ...(typeof updateRecord.title === "string"
        ? { title: updateRecord.title }
        : existingMeta.title !== undefined
          ? { title: existingMeta.title }
          : {}),
    };
    toolMetaByCallId.set(update.toolCallId, mergedMeta);

    const existingCharge = budget.chargesByCallId.get(update.toolCallId);
    const mappedTool: HubInspectTool | undefined =
      existingCharge?.tool ??
      (mergedMeta.kind === "read" ? "Read" : mergedMeta.kind === "search" ? "Grep" : undefined);
    if (mappedTool === undefined) return;

    const status = updateRecord.status;
    const actualBytes = extractAntigravityToolOutputBytes({
      rawOutput: updateRecord.rawOutput,
      content: updateRecord.content,
    });
    if (status !== "completed" && actualBytes === 0) return;

    const resolvedPath =
      mergedMeta.path !== undefined
        ? resolveHubInspectPath(mergedMeta.path, policy.cwd)
        : undefined;
    const roots = memoryRoots ?? defaultAntigravityHubMemoryRoots();
    const isExempt =
      (mappedTool === "Read" &&
        resolvedPath !== undefined &&
        NOT_READ_AS_TEXT.test(resolvedPath)) ||
      (resolvedPath !== undefined &&
        (hubPathInLedgerFolder(policy.coordinatorHubPolicy.ledger, resolvedPath, policy.cwd) ||
          isHubMemoryPath(resolvedPath, roots, policy.cwd)));

    // Client-served `client_view_file` already accounted exact UTF-8 bytes in `handleReadTextFile`;
    // skip adding a duplicate unseen slot if an identical normalized path was already served.
    const isClientServedDuplicate =
      existingCharge === undefined &&
      mergedMeta.title?.toLowerCase().includes("client_view_file") === true &&
      resolvedPath !== undefined &&
      [...budget.chargesByCallId.values()].some(
        (charge) =>
          charge.normalizedPath === normalizeHubComparePath(resolvedPath, policy.cwd) &&
          charge.actualBytes !== undefined,
      );
    if (isClientServedDuplicate) return;

    reconcileHubTurnInspection(budget, {
      callId: update.toolCallId,
      tool: mappedTool,
      actualBytes,
      exempt: isExempt,
      countCallIfUnseen: status === "completed",
      ...(resolvedPath === undefined ? {} : { path: resolvedPath }),
      cwd: policy.cwd,
    });
  };
}

export function antigravityPermissionDisposition(
  policy: AcpRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
  options?: AntigravityPermissionDispositionOptions,
) {
  if (policy.advisoryReadOnly === true) {
    const kind = request.toolCall.kind ?? "other";
    if (kind === "read" || kind === "search" || kind === "think") {
      return acpPermissionDisposition(policy, request) === "deny" ? "deny" : "allow";
    }
    if (kind === "execute") {
      const commandLine = extractAcpCommandLine(request.toolCall);
      return commandLine !== undefined && isReadOnlyInspectionCommand(commandLine)
        ? "allow"
        : "deny";
    }
    return "deny";
  }
  if (policy.coordinatorHubPolicy !== undefined) {
    const kind = request.toolCall.kind ?? "other";
    const t3McpTool = extractAntigravityT3McpTool(request);
    if (t3McpTool !== undefined) {
      // Allow t3_thread_wait through so T3's handler returns HUB_WAIT_NEXT cleanly instead of ending agy's turn.
      return HUB_ADVERTISED_MCP_TOOLS.has(t3McpTool) || t3McpTool === "t3_thread_wait"
        ? "allow"
        : "deny";
    }
    if (kind === "read" || kind === "search" || kind === "think") {
      if (acpPermissionDisposition(policy, request) === "deny") return "deny";
      if (kind === "read" || kind === "search") {
        let budget = options?.budget;
        if (budget === undefined) {
          let tracker = hubInspectionBudgets.get(policy);
          if (tracker === undefined) {
            tracker = makeHubTurnInspectionTracker();
            hubInspectionBudgets.set(policy, tracker);
          }
          budget = tracker.forTurn(options?.turnKey);
        }
        const inspectPath = extractAntigravityInspectPath(request);
        const resolvedPath =
          inspectPath !== undefined ? resolveHubInspectPath(inspectPath, policy.cwd) : undefined;
        const limit =
          kind === "read" ? extractAntigravityInspectLimit(request.toolCall.rawInput) : undefined;
        const bytes =
          kind === "read" && resolvedPath !== undefined
            ? statAntigravityLocalFileBytes(resolvedPath)
            : undefined;
        const denial = hubInspectionDenial(policy.coordinatorHubPolicy, {
          tool: kind === "read" ? "Read" : "Grep",
          path: resolvedPath ?? inspectPath,
          cwd: policy.cwd,
          bytes,
          limit,
          memoryRoots: options?.memoryRoots ?? defaultAntigravityHubMemoryRoots(),
          callId: request.toolCall.toolCallId,
          turnBudget: budget,
          preview: options?.preview,
        });
        if (denial !== undefined) return "deny";
      }
      return "allow";
    }
    if (isAcpMutationKind(kind)) {
      const ledgerDir = hubLedgerDir(policy.coordinatorHubPolicy.ledger);
      return acpWritePathsAllowRequest({ ...policy, allowedWritePaths: [ledgerDir] }, request, {
        markdownOnly: true,
      })
        ? "allow"
        : "deny";
    }
    if (kind === "execute") {
      const scripts = policy.coordinatorHubPolicy.scripts;
      const commandLine = extractAcpCommandLine(request.toolCall);
      return scripts?.length && commandLine !== undefined && runsListedScript(commandLine, scripts)
        ? "allow"
        : "deny";
    }
    return "deny";
  }
  if (policy.allowedWritePaths !== undefined && policy.allowedWritePaths.length > 0) {
    const kind = request.toolCall.kind ?? "other";
    if (isAcpMutationKind(kind) && !acpWritePathsAllowRequest(policy, request)) {
      return "deny";
    }
  }
  const disposition = acpPermissionDisposition(policy, request);
  if (disposition === "deny") return "deny";
  // T3 authorizes its own MCP server, so Auto and Auto-accept edits run it unasked, as Claude does.
  if (
    (policy.runtimeMode === "auto" || policy.runtimeMode === "auto-accept-edits") &&
    (policy.approvalPolicy === undefined || policy.approvalPolicy === "never") &&
    isAntigravityT3McpRequest(request)
  ) {
    return "allow";
  }
  // agy's Auto has already reviewed what it sends; the user decides unless the sandbox forbids it.
  return policy.runtimeMode === "auto" ? "ask" : disposition;
}

const READ_ONLY_PEER_ALLOWS =
  "Reading files, web search and read commands work: Get-Content, Get-ChildItem, Select-String, rg, git log. Compute from a data file with a pipeline such as `Get-Content a.csv | ConvertFrom-Csv | Measure-Object -Property score -Average`.";

/**
 * agy ends its turn as soon as a tool call is refused, so a read-only peer that tries a script
 * would stop without an answer. `antigravityPermissionDisposition` decides what is refused.
 */
export const antigravityAutomaticRefusals = (policy: AcpRuntimePolicy) =>
  policy.advisoryReadOnly === true
    ? {
        limits: `<read_only_assignment>
T3 Code enforces read-only access here. ${READ_ONLY_PEER_ALLOWS} Python, other scripts, calculators and anything that writes are refused, and a refused call ends your turn before you can answer, so do not try them.
</read_only_assignment>`,
        ...(policy.resumeAfterRefusal === false
          ? {}
          : {
              followUp: `T3 Code refused that call and will refuse it again: this assignment is read-only. ${READ_ONLY_PEER_ALLOWS} Carry on with these and finish the assignment. End with your complete answer in full, even if you already wrote part of it, and say what you could not check.`,
            }),
      }
    : policy.coordinatorHubPolicy !== undefined
      ? {
          limits: `<coordinator_hub_limit>
T3 Code enforces coordinator hub limits here. You have a light per-turn spot-check budget (up to ${HUB_TURN_MAX_INSPECT_CALLS} non-ledger/non-memory read/search calls and ${HUB_TURN_MAX_READ_BYTES.toLocaleString("en-US")} bytes / ~${Math.round(HUB_TURN_MAX_READ_BYTES / 1024)} KB of text; single reads over ${Math.round(HUB_READ_MAX_BYTES / 1000)} KB require line bounds <= ${HUB_READ_MAX_LINES} lines; your ledger folder, memory folder, and images/PDFs are exempt). When ACP pre-call search/read size is unknown, T3 charges a conservative estimate and reconciles actual returned UTF-8 bytes after execution (client fs/read_text_file slices exceeding remaining budget are blocked before returning; native ACP tools that bypass permission/client-read hooks are reconciled post-hoc on tool_call_update). Delegate directory scans, multi-file digging, commands, edits and heavy analysis via t3_thread_launch (collaboration). You may edit only .md files beside your ledger (${policy.coordinatorHubPolicy.ledger}) and use coordinator T3 MCP tools.${policy.coordinatorHubPolicy.scripts?.length ? ` Allowed scripts: ${policy.coordinatorHubPolicy.scripts.join(", ")}.` : " Shell commands are refused."}
</coordinator_hub_limit>`,
          ...(policy.resumeAfterRefusal === false
            ? {}
            : {
                followUp: `T3 Code refused that call because this chat is a coordinator hub (only .md edits beside ${policy.coordinatorHubPolicy.ledger}${policy.coordinatorHubPolicy.scripts?.length ? `, allowlisted scripts (${policy.coordinatorHubPolicy.scripts.join(", ")})` : ""}, and up to ${HUB_TURN_MAX_INSPECT_CALLS} non-ledger/non-memory read/search spot-checks / ${HUB_TURN_MAX_READ_BYTES.toLocaleString("en-US")} bytes (~${Math.round(HUB_TURN_MAX_READ_BYTES / 1024)} KB) per turn are permitted directly, with <= ${HUB_READ_MAX_LINES}-line passages for files over ${Math.round(HUB_READ_MAX_BYTES / 1000)} KB). Delegate directory scans, multi-file reading, commands, code edits and heavy analysis to a Gemini \`research\` or \`analysis\` executor via t3_thread_launch with collaboration. Continue your turn now.`,
              }),
        }
      : policy.allowedWritePaths !== undefined && policy.allowedWritePaths.length > 0
        ? {
            limits: `<write_scope_limit>
T3 Code allows you to run scripts (Python, Node, PowerShell) to recompute and verify numbers from raw files, and to write files ONLY inside: ${policy.allowedWritePaths.join(", ")}. File edits outside those folders are refused.
</write_scope_limit>`,
            ...(policy.resumeAfterRefusal === false
              ? {}
              : {
                  followUp: `T3 Code refused that file edit because it is outside your allowed write folder(s): ${policy.allowedWritePaths.join(", ")}. You may still read any needed file, run verification scripts, and write outputs only inside your allowed folder(s). Continue and end with your complete summary-first answer.`,
                }),
          }
        : undefined;

/** The runtime mode an Antigravity session mode grants; the inverse of `antigravityPermissionMode`. */
export function antigravityRuntimeModeForSessionMode(modeId: string): RuntimeMode | undefined {
  switch (modeId) {
    case "yolo":
      return "full-access";
    case "auto_edit":
      return "auto-accept-edits";
    case "auto":
      return "auto";
    case "default":
      return "approval-required";
    default:
      return undefined;
  }
}

export function antigravityModelOptions(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
) {
  const model = configOptions.find((option) => option.id === "model");
  if (model?.type !== "select") return [];
  return model.options.flatMap((entry) => ("value" in entry ? [entry] : entry.options));
}

/** Runtime 1.4 reports thinking as its own option; 1.3 encoded it in the model ID. */
export function antigravityThinkingConfig(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
) {
  const option = configOptions?.find((candidate) => candidate.category === "thought_level");
  return option?.type === "select" ? option : undefined;
}

/**
 * Runtime 1.4 lists `gemini-3.8-flash` where 1.3 listed `gemini-3.8-flash-high`. The agent
 * still accepts the old IDs, so pass them through; the current model may have no thinking option.
 */
function legacyAntigravityFamily(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
  model: string,
) {
  return antigravityModelOptions(configOptions)
    .map((option) => option.value)
    .filter((family) => model.startsWith(`${family}-`))
    .toSorted((left, right) => right.length - left.length)[0];
}

function resolveAntigravityModel(input: {
  readonly configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>;
  readonly model: string | null | undefined;
  readonly defaultModel?: string | undefined;
}): string | undefined {
  const modelConfig = input.configOptions.find((option) => option.id === "model");
  const current = modelConfig?.type === "select" ? modelConfig.currentValue : undefined;
  if (input.model && input.model !== ANTIGRAVITY_DEFAULT_MODEL) return input.model;
  const options = antigravityModelOptions(input.configOptions);
  return input.defaultModel &&
    (options.some((option) => option.value === input.defaultModel) ||
      legacyAntigravityFamily(input.configOptions, input.defaultModel) !== undefined)
    ? input.defaultModel
    : current;
}

/** Never replace a saved selection with the default returned by a cold resume. */
export const applyAntigravityAcpModelSelection = Effect.fn("applyAntigravityAcpModelSelection")(
  function* <E>(input: {
    readonly runtime: Pick<
      AcpSessionRuntime.AcpSessionRuntime["Service"],
      "getConfigOptions" | "setModel" | "setConfigOption"
    >;
    readonly model: string | null | undefined;
    readonly defaultModel?: string | undefined;
    readonly mapError: (cause: EffectAcpErrors.AcpError) => E;
  }): Effect.fn.Return<string | undefined, E> {
    const configOptions = yield* input.runtime.getConfigOptions;
    const modelConfig = configOptions.find((option) => option.id === "model");
    const current = modelConfig?.type === "select" ? modelConfig.currentValue : undefined;
    const resolved = resolveAntigravityModel({
      configOptions,
      model: input.model,
      defaultModel: input.defaultModel,
    });
    const explicit = Boolean(input.model) && input.model !== ANTIGRAVITY_DEFAULT_MODEL;
    if (resolved === undefined || (!explicit && resolved === current)) return current;
    const options = antigravityModelOptions(configOptions);
    const legacyFamily = options.some((option) => option.value === resolved)
      ? undefined
      : legacyAntigravityFamily(configOptions, resolved);
    if (legacyFamily !== undefined) {
      yield* input.runtime
        .setConfigOption("model", resolved, { allowUnlistedValue: true })
        .pipe(Effect.mapError(input.mapError));
      return legacyFamily;
    }
    if (!options.some((option) => option.value === resolved)) {
      return yield* Effect.fail(
        input.mapError(
          EffectAcpErrors.AcpRequestError.invalidParams(
            `Antigravity model '${resolved}' is unavailable for this Google account. Select an available model.`,
          ),
        ),
      );
    }
    yield* input.runtime.setModel(resolved).pipe(Effect.mapError(input.mapError));
    return resolved;
  },
);

const IMAGE_MIME_TYPES = new Set(["image/bmp", "image/jpeg", "image/png", "image/webp"]);
const AUDIO_MIME_TYPES = new Set([
  "audio/aac",
  "audio/flac",
  "audio/mp3",
  "audio/mpeg",
  "audio/mp4",
  "audio/m4a",
  "audio/x-m4a",
  "audio/ogg",
  "audio/wav",
  "audio/x-wav",
  "audio/webm",
]);
const ANTIGRAVITY_MAX_AUDIO_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const TEXT_MIME_TYPES = new Set([
  "application/json",
  "application/ld+json",
  "application/javascript",
  "application/typescript",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/x-sh",
]);
const TEXT_FILE_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".mdx",
  ".json",
  ".jsonl",
  ".yaml",
  ".yml",
  ".toml",
  ".xml",
  ".csv",
  ".tsv",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".html",
  ".css",
  ".scss",
  ".less",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".h",
  ".cc",
  ".cpp",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".bash",
  ".zsh",
  ".sql",
  ".graphql",
  ".svelte",
  ".vue",
  ".log",
  ".diff",
  ".patch",
  ".ini",
  ".conf",
]);
const ANTIGRAVITY_MAX_TEXT_ATTACHMENT_BYTES = 1024 * 1024;
const MAX_TOTAL_ATTACHMENT_BYTES = PROVIDER_SEND_TURN_MAX_FILE_BYTES;

export const buildAntigravityPrompt = Effect.fn("buildAntigravityPrompt")(function* (input: {
  readonly input: ProviderSendTurnInput["input"];
  readonly attachments: ProviderSendTurnInput["attachments"];
  readonly resolveAttachmentPath: (
    attachment: NonNullable<ProviderSendTurnInput["attachments"]>[number],
  ) => string | null;
  readonly promptCapabilities: EffectAcpSchema.AgentCapabilities["promptCapabilities"];
}): Effect.fn.Return<
  ReadonlyArray<EffectAcpSchema.ContentBlock>,
  EffectAcpErrors.AcpError,
  FileSystem.FileSystem | Path.Path
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const blocks: Array<EffectAcpSchema.ContentBlock> = [];
  const text = input.input?.trim();
  if (text) blocks.push({ type: "text", text });
  let totalBytes = 0;

  for (const attachment of input.attachments ?? []) {
    const isPastedText =
      attachment.type === "file" &&
      "source" in attachment &&
      attachment.source?._tag === "pasted-text";
    // The text already carries the path; keep folded pastes lazy so agents can search without embedding the whole file.
    const mimeType = attachment.mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    const image = attachment.type === "image" && IMAGE_MIME_TYPES.has(mimeType);
    const audio = attachment.type === "file" && AUDIO_MIME_TYPES.has(mimeType);
    const pdf = attachment.type === "file" && mimeType === "application/pdf";
    const textFile =
      attachment.type === "file" &&
      (mimeType.startsWith("text/") ||
        TEXT_MIME_TYPES.has(mimeType) ||
        TEXT_FILE_EXTENSIONS.has(path.extname(attachment.name).toLowerCase()));
    const isPathOnly =
      (attachment.type === "image" && (!image || input.promptCapabilities?.image !== true)) ||
      (attachment.type === "file" &&
        (isPastedText ||
          (audio
            ? input.promptCapabilities?.audio !== true
            : !(pdf || textFile) || input.promptCapabilities?.embeddedContext !== true)));
    const attachmentPath = input.resolveAttachmentPath(attachment);
    if (!attachmentPath) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Invalid attachment '${attachment.name}'.`,
      );
    }
    const info = yield* fileSystem
      .stat(attachmentPath)
      .pipe(
        Effect.mapError(() =>
          EffectAcpErrors.AcpRequestError.invalidParams(
            `Could not read attachment '${attachment.name}'.`,
          ),
        ),
      );
    if (info.type !== "File") {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Could not read attachment '${attachment.name}'.`,
      );
    }
    if (isPathOnly) continue;
    const size = Number(info.size);
    const limit = image
      ? PROVIDER_SEND_TURN_MAX_IMAGE_BYTES
      : audio
        ? ANTIGRAVITY_MAX_AUDIO_ATTACHMENT_BYTES
        : pdf
          ? MAX_TOTAL_ATTACHMENT_BYTES
          : ANTIGRAVITY_MAX_TEXT_ATTACHMENT_BYTES;
    if (
      attachment.type === "file" &&
      (size > limit || totalBytes + size > MAX_TOTAL_ATTACHMENT_BYTES)
    ) {
      continue;
    }
    totalBytes += size;
    if (size > limit || totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Image '${attachment.name}' is too large. Antigravity accepts images up to 10 MiB and 50 MiB of native attachments per message.`,
      );
    }
    const uri = yield* path.toFileUrl(attachmentPath).pipe(
      Effect.map((url) => url.href),
      Effect.mapError(() =>
        EffectAcpErrors.AcpRequestError.invalidParams(`Invalid attachment '${attachment.name}'.`),
      ),
    );
    if (pdf) {
      blocks.push({ type: "resource_link", uri, name: attachment.name, mimeType, size });
      continue;
    }
    const bytes = yield* fileSystem.stream(attachmentPath, { bytesToRead: limit + 1 }).pipe(
      Stream.runCollect,
      Effect.map((chunks) => Buffer.concat(chunks)),
      Effect.mapError(() =>
        EffectAcpErrors.AcpRequestError.invalidParams(
          `Could not read attachment '${attachment.name}'.`,
        ),
      ),
    );
    totalBytes += bytes.length - size;
    if (bytes.length > limit || totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      return yield* EffectAcpErrors.AcpRequestError.invalidParams(
        `Attachment '${attachment.name}' changed while being read and is too large.`,
      );
    }
    if (image) {
      blocks.push({ type: "image", data: Buffer.from(bytes).toString("base64"), mimeType });
    } else if (audio) {
      blocks.push({ type: "audio", data: Buffer.from(bytes).toString("base64"), mimeType });
    } else {
      const encoding =
        bytes[0] === 0xff && bytes[1] === 0xfe
          ? "UTF-16LE"
          : bytes[0] === 0xfe && bytes[1] === 0xff
            ? "UTF-16BE"
            : "UTF-8";
      const decoded = Option.liftThrowable((data: Uint8Array) =>
        new TextDecoder(encoding, { fatal: true }).decode(data),
      )(bytes);
      // Other encodings and binary data stay path-only so the agent reads them with its own tools.
      if (Option.isNone(decoded) || decoded.value.includes("\0")) {
        totalBytes -= bytes.length;
        continue;
      }
      blocks.push({ type: "resource", resource: { uri, mimeType, text: decoded.value } });
    }
  }
  if (blocks.length === 0) {
    return yield* EffectAcpErrors.AcpRequestError.invalidParams(
      "A turn requires text or supported attachments.",
    );
  }
  return blocks;
});
