import type {
  CheckpointId,
  MessageId,
  NodeId,
  OrchestrationV2Checkpoint,
  OrchestrationV2DomainEvent,
  OrchestrationV2ContextHandoff,
  OrchestrationV2StoredEvent,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
  OrchestrationV2ThreadStreamItem,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import {
  dedupeSubagentBodies,
  dedupeTurnItemBodies,
} from "@t3tools/shared/orchestrationV2DedupedBodies";
import { MCP_APP_OUTPUT_KEY, readMcpAppReference } from "@t3tools/shared/mcpApp";
import {
  commandIndicatesFailure,
  compactDynamicToolOutput,
  omitToolOutputImageData,
  toolOutputImageBlocks,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";

// A checkpoint over vendored or generated trees can list 15k+ files; the card needs a prefix.
const MAX_WIRE_CHECKPOINT_FILES = 200;
const MAX_DETAIL_STRING_BYTES = 32_768;
const MAX_DYNAMIC_VALUE_BYTES = 16_384;
const MAX_ON_DEMAND_BYTES = 256 * 1024;
export const MAX_STORED_COMMAND_INPUT_BYTES = 64 * 1024;
export const MAX_STORED_COMMAND_OUTPUT_BYTES = 128 * 1024;
export const MAX_STORED_DYNAMIC_TOOL_BYTES = 128 * 1024;
export const MAX_STORED_SUBAGENT_TEXT_BYTES = 128 * 1024;
const MAX_STORAGE_NESTED_DEPTH = 16;
const TRUNCATION_MARKER = "\n… output truncated for transport";
const TRUNCATION_MARKER_BYTES = Buffer.byteLength(TRUNCATION_MARKER, "utf8");

function truncateDetail(
  value: string | undefined,
  maxBytes = MAX_DETAIL_STRING_BYTES,
): string | undefined {
  if (
    value === undefined ||
    (value.length <= maxBytes && Buffer.byteLength(value, "utf8") <= maxBytes)
  ) {
    return value;
  }
  // The marker counts toward the cap, so projecting truncated text again leaves it unchanged.
  const budget = maxBytes - TRUNCATION_MARKER_BYTES;
  // UTF-8 needs at least one byte per UTF-16 unit; encode only a potentially fitting prefix.
  const prefix = Buffer.from(value.slice(0, budget), "utf8")
    .subarray(0, budget)
    .toString("utf8")
    .replace(/\uFFFD$/u, "");
  return `${prefix}${TRUNCATION_MARKER}`;
}

/** Keep opening context and final tail (exceeding CommandOutputHub's 64 KB viewport) within maxBytes. */
function truncateHeadTail(
  value: string | undefined,
  maxBytes: number,
  headRatio = 0.25,
): string | undefined {
  if (value === undefined) return undefined;
  const totalBytes = Buffer.byteLength(value, "utf8");
  if (totalBytes <= maxBytes) return value;
  const placeholder = `\n… [${totalBytes} bytes omitted for storage] …\n`;
  const maxMarkerBytes = Buffer.byteLength(placeholder, "utf8");
  if (maxBytes <= maxMarkerBytes + 32) {
    return truncateDetail(value, maxBytes);
  }
  const contentBudget = maxBytes - maxMarkerBytes;
  const headBudget = Math.floor(contentBudget * headRatio);
  const tailBudget = contentBudget - headBudget;
  const head = Buffer.from(value.slice(0, headBudget), "utf8")
    .subarray(0, headBudget)
    .toString("utf8")
    .replace(/\uFFFD$/u, "");
  const tailSlice = value.slice(Math.max(0, value.length - tailBudget));
  const tailBuf = Buffer.from(tailSlice, "utf8");
  const tail = (
    tailBuf.length <= tailBudget ? tailBuf : tailBuf.subarray(tailBuf.length - tailBudget)
  )
    .toString("utf8")
    .replace(/^\uFFFD+/u, "");
  const keptBytes = Buffer.byteLength(head, "utf8") + Buffer.byteLength(tail, "utf8");
  const omittedBytes = Math.max(0, totalBytes - keptBytes);
  const marker = `\n… [${omittedBytes} bytes omitted for storage] …\n`;
  return `${head}${marker}${tail}`;
}

function truncateHeadTailForJsonStorage(value: string, maxJsonBytes: number): string {
  const encodedBytes = (text: string) => Buffer.byteLength(JSON.stringify(text), "utf8");
  if (encodedBytes(value) <= maxJsonBytes) return value;
  let budget = Math.max(64, maxJsonBytes - 2);
  let candidate = truncateHeadTail(value, budget) ?? "";
  while (encodedBytes(candidate) > maxJsonBytes && budget > 128) {
    const excessRatio = maxJsonBytes / encodedBytes(candidate);
    budget = Math.max(128, Math.floor(budget * excessRatio * 0.95));
    candidate = truncateHeadTail(value, budget) ?? "";
  }
  return candidate;
}

function boundNestedStringsForStorage(
  value: unknown,
  preservedObjects: ReadonlySet<unknown>,
  maxStringBytes: number,
  depth: number,
  sharedBudget?: { remainingBytes: number },
): unknown {
  if (depth > MAX_STORAGE_NESTED_DEPTH || value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    const effectiveMax =
      sharedBudget === undefined
        ? maxStringBytes
        : Math.min(maxStringBytes, Math.max(256, sharedBudget.remainingBytes));
    const bounded = truncateHeadTail(value, effectiveMax) ?? "";
    if (sharedBudget !== undefined) {
      sharedBudget.remainingBytes = Math.max(
        0,
        sharedBudget.remainingBytes - Buffer.byteLength(bounded, "utf8"),
      );
    }
    return bounded;
  }
  if (typeof value !== "object") return value;
  if (preservedObjects.has(value)) return value;
  if (Array.isArray(value)) {
    let next: Array<unknown> | undefined;
    for (let index = 0; index < value.length; index += 1) {
      const entry = value[index];
      const bounded = boundNestedStringsForStorage(
        entry,
        preservedObjects,
        maxStringBytes,
        depth + 1,
        sharedBudget,
      );
      if (bounded !== entry) {
        next ??= value.slice();
        next[index] = bounded;
      }
    }
    return next ?? value;
  }
  const record = value as Record<string, unknown>;
  let next: Record<string, unknown> | undefined;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    const entry = record[key];
    const bounded = boundNestedStringsForStorage(
      entry,
      preservedObjects,
      maxStringBytes,
      depth + 1,
      sharedBudget,
    );
    if (bounded !== entry) {
      next ??= { ...record };
      next[key] = bounded;
    }
  }
  return next ?? value;
}

function boundDynamicToolValueForStorage(
  value: unknown,
  maxBytes: number,
  preserveServedImages: boolean,
): unknown {
  if (
    value === undefined ||
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number"
  ) {
    return value;
  }
  if (typeof value === "string") {
    return truncateHeadTailForJsonStorage(value, maxBytes);
  }
  if (
    preserveServedImages &&
    typeof value === "object" &&
    "result" in value &&
    MCP_APP_OUTPUT_KEY in value
  ) {
    const record = value as Record<string, unknown>;
    const app = readMcpAppReference(record[MCP_APP_OUTPUT_KEY]);
    if (app !== undefined) {
      // Preserve MCP App CallToolResult intact up to MAX_ON_DEMAND_BYTES (matching boundToolOutput).
      if (boundDynamicValue(record.result) === record.result) {
        return value;
      }
      return {
        ...record,
        result: boundToolResult(record.result),
      };
    }
  }
  const servedImages = preserveServedImages ? toolOutputImageBlocks(value) : [];
  if (servedImages.length > 0) {
    const sharedBudget = { remainingBytes: maxBytes };
    return boundNestedStringsForStorage(
      value,
      new Set<unknown>(servedImages),
      maxBytes,
      0,
      sharedBudget,
    );
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value) ?? String(value);
  } catch {
    return "Unserializable tool value";
  }
  if (Buffer.byteLength(serialized, "utf8") <= maxBytes) {
    return value;
  }
  const withBoundedStrings = boundNestedStringsForStorage(
    value,
    new Set(),
    Math.floor(maxBytes / 2),
    0,
  );
  if (withBoundedStrings !== value) {
    try {
      const reserialized = JSON.stringify(withBoundedStrings) ?? "";
      if (Buffer.byteLength(reserialized, "utf8") <= maxBytes) {
        return withBoundedStrings;
      }
      serialized = reserialized;
    } catch {
      // Fall through to bounded serialized text below.
    }
  }
  const compactMeta = preserveServedImages ? compactDynamicToolOutput(value) : undefined;
  if (compactMeta !== undefined) {
    const metaBytes = Buffer.byteLength(JSON.stringify(compactMeta), "utf8");
    const textBudget = Math.max(256, maxBytes - metaBytes - 64);
    return {
      ...compactMeta,
      truncated: true,
      output: truncateHeadTailForJsonStorage(serialized, textBudget),
    };
  }
  return truncateHeadTailForJsonStorage(serialized, maxBytes);
}

/** Bound stored diffs to the client wire limit to avoid retaining invisible data in SQLite and heap. */
export function boundFileChangeForStorage(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type !== "file_change") return item;
  const { diffStr, oldStr, newStr } = item;
  const bounded = {
    ...item,
    ...(diffStr === undefined ? {} : { diffStr: truncateDetail(diffStr) }),
    ...(oldStr === undefined ? {} : { oldStr: truncateDetail(oldStr) }),
    ...(newStr === undefined ? {} : { newStr: truncateDetail(newStr) }),
  };
  return bounded.diffStr === diffStr && bounded.oldStr === oldStr && bounded.newStr === newStr
    ? item
    : bounded;
}

/** Bound oversized turn item payloads before persisting to orchestration_events and SQLite projections. */
export function boundTurnItemForStorage(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  switch (item.type) {
    case "file_change":
      return boundFileChangeForStorage(item);
    case "command_execution": {
      const input = truncateDetail(item.input, MAX_STORED_COMMAND_INPUT_BYTES) ?? "";
      const output = truncateHeadTail(item.output, MAX_STORED_COMMAND_OUTPUT_BYTES);
      const outputChanged = output !== item.output;
      const shouldFreezeFailureFlag =
        outputChanged && item.exitCode === undefined && item.outputIndicatesFailure === undefined;
      if (input === item.input && !outputChanged && !shouldFreezeFailureFlag) {
        return item;
      }
      return {
        ...item,
        input,
        ...(output === undefined ? {} : { output }),
        ...(shouldFreezeFailureFlag ? { outputIndicatesFailure: commandIndicatesFailure(item) } : {}),
      };
    }
    case "dynamic_tool": {
      const input = boundDynamicToolValueForStorage(
        item.input,
        MAX_STORED_DYNAMIC_TOOL_BYTES,
        false,
      );
      const output = boundDynamicToolValueForStorage(
        item.output,
        MAX_STORED_DYNAMIC_TOOL_BYTES,
        true,
      );
      return input === item.input && output === item.output
        ? item
        : {
            ...item,
            input,
            ...(output === undefined ? {} : { output }),
          };
    }
    case "subagent": {
      const prompt = truncateDetail(item.prompt, MAX_STORED_COMMAND_INPUT_BYTES) ?? "";
      const progress = truncateHeadTail(item.progress, MAX_STORED_COMMAND_INPUT_BYTES);
      const result =
        item.result === null
          ? null
          : (truncateHeadTail(item.result, MAX_STORED_SUBAGENT_TEXT_BYTES) ?? null);
      return prompt === item.prompt && progress === item.progress && result === item.result
        ? item
        : {
            ...item,
            prompt,
            ...(progress === undefined ? {} : { progress }),
            result,
          };
    }
    default:
      return item;
  }
}

function summarizeDynamicValue(value: unknown): unknown {
  let serialized: string;
  try {
    if (typeof value === "string" && value.length > MAX_DYNAMIC_VALUE_BYTES) {
      serialized = value;
    } else {
      const json = JSON.stringify(value) ?? String(value);
      if (Buffer.byteLength(json, "utf8") <= MAX_DYNAMIC_VALUE_BYTES) {
        return value;
      }
      serialized = typeof value === "string" ? value : json;
    }
  } catch {
    serialized = "Unserializable tool output";
  }

  // Splitting and normalizing every line can allocate far more than the input.
  const start = /\S/u.exec(serialized)?.index;
  let firstLine = start === undefined ? "Large tool output" : "";
  let pendingSpace = false;
  for (let index = start ?? serialized.length; index < serialized.length; index += 1) {
    const character = serialized[index]!;
    if (character === "\n") break;
    if (/\s/u.test(character)) {
      pendingSpace = true;
      continue;
    }
    if (pendingSpace) firstLine += " ";
    firstLine += character;
    pendingSpace = false;
    if (firstLine.length > 160) break;
  }
  const last = firstLine.charCodeAt(158);
  const end = last >= 0xd800 && last <= 0xdbff ? 158 : 159;
  return {
    summary: firstLine.length <= 160 ? firstLine : `${firstLine.slice(0, end).trimEnd()}…`,
    truncated: true,
  };
}

type CheckpointFiles = Pick<OrchestrationV2Checkpoint, "files" | "filesTotal">;

// Same input, same output object: snapshot compaction relies on shared item identity.
const cappedCheckpointFiles = new WeakMap<object, object>();

function capCheckpointFiles<T extends CheckpointFiles>(value: T): T {
  if (value.files.length <= MAX_WIRE_CHECKPOINT_FILES || value.filesTotal !== undefined) {
    return value;
  }
  const cached = cappedCheckpointFiles.get(value);
  if (cached !== undefined) return cached as T;
  let additions = 0;
  let deletions = 0;
  for (const file of value.files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  const capped = {
    ...value,
    files: value.files.slice(0, MAX_WIRE_CHECKPOINT_FILES),
    filesTotal: { count: value.files.length, additions, deletions },
  };
  cappedCheckpointFiles.set(value, capped);
  return capped;
}

/** Idempotent; bounded snapshots that skip `projectThreadProjectionForWire` still need it. */
export function capProjectionCheckpointFilesForWire(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  const checkpoints = projection.checkpoints.map(capCheckpointFiles);
  const turnItems = projection.turnItems.map(capCheckpointItemFiles);
  const visibleTurnItems = projection.visibleTurnItems.map((row) => {
    const item = capCheckpointItemFiles(row.item);
    return item === row.item ? row : { ...row, item };
  });
  const unchanged = (next: ReadonlyArray<unknown>, previous: ReadonlyArray<unknown>) =>
    next.every((value, index) => value === previous[index]);
  return unchanged(checkpoints, projection.checkpoints) &&
    unchanged(turnItems, projection.turnItems) &&
    unchanged(visibleTurnItems, projection.visibleTurnItems)
    ? projection
    : { ...projection, checkpoints, turnItems, visibleTurnItems };
}

function capCheckpointItemFiles(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  return item.type === "checkpoint" ? capCheckpointFiles(item) : item;
}

export function projectTurnItemForWire(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  switch (item.type) {
    case "checkpoint":
      return capCheckpointFiles(item);
    case "handoff": {
      const { summary: _summary, ...projected } = item;
      return projected;
    }
    case "command_execution": {
      const { output, outputIndicatesFailure: _storedFailure, ...projected } = item;
      // A successful search can print "ENOENT" or "exit code 2", so output text
      // decides only when the provider reported no exit code.
      const failed = commandIndicatesFailure(item);
      return {
        ...projected,
        ...(failed ? { outputIndicatesFailure: true } : {}),
        ...(output?.trim() ? { outputOmitted: true } : {}),
      };
    }
    case "file_change": {
      const { diffStr, oldStr: _old, newStr: _new, ...projected } = item;
      return item.status === "failed" && diffStr?.trim()
        ? { ...projected, diffStr: truncateDetail(diffStr) }
        : projected;
    }
    case "subagent":
      return {
        ...item,
        prompt: truncateDetail(item.prompt) ?? "",
        progress: truncateDetail(item.progress),
        result: item.result === null ? null : (truncateDetail(item.result) ?? null),
      };
    case "dynamic_tool": {
      const { output: rawOutput, ...projected } = item;
      const output = compactDynamicToolOutput(rawOutput);
      return {
        ...projected,
        input: summarizeDynamicValue(item.input),
        ...(output === undefined ? {} : { output }),
        ...(hasDynamicValue(rawOutput) ? { outputOmitted: true } : {}),
      };
    }
    default:
      return item;
  }
}

function hasDynamicValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return typeof value !== "object" || Object.keys(value).length > 0;
}

function boundDynamicValue(value: unknown): unknown {
  if (value === undefined) return value;
  if (typeof value === "string") return truncateDetail(value, MAX_ON_DEMAND_BYTES);
  let json: string;
  try {
    json = JSON.stringify(value) ?? String(value);
  } catch {
    return "Unserializable tool value";
  }
  return Buffer.byteLength(json, "utf8") <= MAX_ON_DEMAND_BYTES
    ? value
    : truncateDetail(json, MAX_ON_DEMAND_BYTES);
}

/** Preserve ordered image markers in truncated output so clients can load images by index. */
function boundToolResult(output: unknown): unknown {
  const omitted = omitToolOutputImageData(output);
  const bounded = boundDynamicValue(omitted);
  if (typeof bounded !== "string" || typeof omitted === "string") return bounded;
  const images = toolOutputImages(omitted);
  return images.length === 0
    ? bounded
    : [
        { type: "text", text: bounded },
        ...images.map((image) => ({ type: "image", mimeType: image.mimeType })),
      ];
}

function boundToolOutput(output: unknown): unknown {
  if (typeof output !== "object" || output === null || !("result" in output)) {
    return boundToolResult(output);
  }
  const app =
    MCP_APP_OUTPUT_KEY in output ? readMcpAppReference(output[MCP_APP_OUTPUT_KEY]) : undefined;
  if (app === undefined) return boundToolResult(output);
  // The app receives this result, so its image data stays unless it is too large to send.
  const fits = boundDynamicValue(output.result) === output.result;
  return {
    [MCP_APP_OUTPUT_KEY]: app,
    result: fits ? output.result : boundToolResult(output.result),
  };
}

export function projectTurnItemForDetail(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  switch (item.type) {
    case "command_execution":
      return {
        ...item,
        input: truncateDetail(item.input, MAX_ON_DEMAND_BYTES) ?? "",
        output: truncateDetail(item.output, MAX_ON_DEMAND_BYTES),
      };
    case "dynamic_tool":
      return {
        ...item,
        input: boundDynamicValue(item.input),
        output: boundToolOutput(item.output),
      };
    case "subagent":
      return {
        ...item,
        prompt: truncateDetail(item.prompt, MAX_ON_DEMAND_BYTES) ?? "",
        progress: truncateDetail(item.progress, MAX_ON_DEMAND_BYTES),
        result:
          item.result === null ? null : (truncateDetail(item.result, MAX_ON_DEMAND_BYTES) ?? null),
      };
    case "file_change":
      return {
        ...projectTurnItemForWire(item),
        ...(item.diffStr === undefined
          ? {}
          : { diffStr: truncateDetail(item.diffStr, MAX_ON_DEMAND_BYTES) }),
        ...(!item.diffStr?.trim() && item.oldStr !== undefined
          ? { oldStr: truncateDetail(item.oldStr, MAX_ON_DEMAND_BYTES) }
          : {}),
        ...(!item.diffStr?.trim() && item.newStr !== undefined
          ? { newStr: truncateDetail(item.newStr, MAX_ON_DEMAND_BYTES) }
          : {}),
      };
    case "handoff":
      return projectTurnItemForWire(item);
    default:
      return item;
  }
}

export function projectContextHandoffForWire(
  handoff: OrchestrationV2ContextHandoff,
): OrchestrationV2ContextHandoff {
  const { history: _history, delivery: _delivery, ...projected } = handoff;
  return { ...projected, summaryText: "" };
}

export function projectThreadProjectionForWire(
  projection: OrchestrationV2ThreadProjection,
): OrchestrationV2ThreadProjection {
  const projectedById = new Map<string, OrchestrationV2TurnItem>();
  const project = (item: OrchestrationV2TurnItem) => {
    const key = `${item.threadId}:${item.id}`;
    const existing = projectedById.get(key);
    if (existing !== undefined) return existing;
    const projected = projectTurnItemForWire(item);
    projectedById.set(key, projected);
    return projected;
  };
  return {
    ...projection,
    checkpoints: projection.checkpoints.map(capCheckpointFiles),
    contextHandoffs: projection.contextHandoffs.map(projectContextHandoffForWire),
    turnItems: projection.turnItems.map(project),
    visibleTurnItems: projection.visibleTurnItems.map((row) => ({
      ...row,
      item: project(row.item),
    })),
  };
}

export function projectDomainEventForWire(
  event: OrchestrationV2DomainEvent,
): OrchestrationV2DomainEvent {
  return event.type === "turn-item.updated"
    ? { ...event, payload: projectTurnItemForWire(event.payload) }
    : event.type === "context-handoff.updated"
      ? { ...event, payload: projectContextHandoffForWire(event.payload) }
      : event.type === "checkpoint.captured"
        ? { ...event, payload: capCheckpointFiles(event.payload) }
        : event;
}

// Keyed on the stored event PubSub hands every subscriber, so all of them share one projection
// and LiveStreamBudget sizes it once. Consumers must not mutate the shared result.
const projectedStoredEvents = new WeakMap<OrchestrationV2StoredEvent, OrchestrationV2StoredEvent>();

export function projectStoredEventForWire(
  stored: OrchestrationV2StoredEvent,
): OrchestrationV2StoredEvent {
  const cached = projectedStoredEvents.get(stored);
  if (cached !== undefined) return cached;
  const event = projectDomainEventForWire(stored.event);
  if (event === stored.event) return stored;
  const projected = { ...stored, event };
  projectedStoredEvents.set(stored, projected);
  return projected;
}

type ThreadStreamEvent = Extract<OrchestrationV2ThreadStreamItem, { readonly kind: "event" }>;

const threadStreamEvents = new WeakMap<OrchestrationV2StoredEvent, ThreadStreamEvent>();

/** For an event already projected for the wire; subscribers share the item and its cached size. */
export function threadStreamEventItem(stored: OrchestrationV2StoredEvent): ThreadStreamEvent {
  const cached = threadStreamEvents.get(stored);
  if (cached !== undefined) return cached;
  const item = { kind: "event" as const, sequence: stored.sequence, event: stored.event };
  threadStreamEvents.set(stored, item);
  return item;
}

const LIVE_DEDUPE_MEMORY = 32;

function remember<K, V>(memory: Map<K, V>, key: K, value: V): void {
  memory.delete(key);
  memory.set(key, value);
  if (memory.size > LIVE_DEDUPE_MEMORY) memory.delete(memory.keys().next().value as K);
}

/**
 * One per subscription, after coalescing, so it remembers only records the client received. A
 * record event comes before the turn item that repeats its body, so the item (or a repeated
 * subagent record) ships blank and marked. The other order, or a forgotten record, only costs
 * bytes: the repeat ships whole.
 */
export function makeLiveBodyDeduper(): (
  item: OrchestrationV2ThreadStreamItem,
) => OrchestrationV2ThreadStreamItem {
  const messageText = new Map<MessageId, string>();
  const checkpointFiles = new Map<CheckpointId, OrchestrationV2Checkpoint["files"]>();
  const subagents = new Map<NodeId, Pick<OrchestrationV2Subagent, "prompt" | "result">>();
  const source = {
    messageText: (id: MessageId) => messageText.get(id),
    checkpointFiles: (id: CheckpointId) => checkpointFiles.get(id),
    subagent: (id: NodeId) => subagents.get(id),
  };
  const rememberSubagent = ({ id, prompt, result }: OrchestrationV2Subagent) =>
    remember(subagents, id, { prompt, result });
  return (item) => {
    if (item.kind === "snapshot") {
      // The client now holds exactly these records; their bodies are never blanked.
      const { messages, checkpoints, subagents: records } = item.projection;
      for (const message of messages) remember(messageText, message.id, message.text);
      for (const checkpoint of checkpoints)
        remember(checkpointFiles, checkpoint.id, checkpoint.files);
      for (const subagent of records) rememberSubagent(subagent);
      return item;
    }
    if (item.kind !== "event") return item;
    const { event } = item;
    switch (event.type) {
      case "message.updated":
        remember(messageText, event.payload.id, event.payload.text);
        return item;
      case "checkpoint.captured":
        remember(checkpointFiles, event.payload.id, event.payload.files);
        return item;
      case "subagent.updated": {
        const payload = dedupeSubagentBodies(event.payload, subagents.get(event.payload.id));
        rememberSubagent(event.payload);
        return payload === event.payload ? item : { ...item, event: { ...event, payload } };
      }
      case "turn-item.updated": {
        const payload = dedupeTurnItemBodies(event.payload, source);
        return payload === event.payload ? item : { ...item, event: { ...event, payload } };
      }
      default:
        return item;
    }
  };
}
