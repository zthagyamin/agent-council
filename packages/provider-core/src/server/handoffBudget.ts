import type {
  ChatAttachment,
  ModelSelection,
  OrchestrationV2ThreadProjection,
  ThreadTokenUsageSnapshot,
  OrchestrationV2ContextHandoff,
  OrchestrationV2HistoricalMessage,
  OrchestrationV2ProviderThread,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import { isCompactionCommandMessage, withMessageSenderNote } from "@t3tools/contracts";

import * as Config from "effect/Config";

export const DEFAULT_HANDOFF_TOKEN_CAP = 16_000;
const HANDOFF_BYTE_CAP = 64_000;
export const handoffTokenCapConfig = Config.Int("T3CODE_CONTEXT_HANDOFF_TOKEN_CAP").pipe(
  Config.withDefault(DEFAULT_HANDOFF_TOKEN_CAP),
  Config.map((value) => Math.max(1_024, Math.min(HANDOFF_BYTE_CAP, value))),
);

// Only accepted roots with matching native identity count; row reuse must not revive old usage.
export function latestNativeContextUsage(
  projection: Pick<OrchestrationV2ThreadProjection, "providerTurns" | "attempts" | "runs">,
  providerThread: OrchestrationV2ProviderThread,
) {
  const nativeId = providerThread.nativeThreadRef?.nativeId;
  if (nativeId === undefined) return undefined;
  const attempts = new Map(projection.attempts.map((attempt) => [attempt.id, attempt]));
  const runs = new Map(projection.runs.map((run) => [run.id, run]));
  let latest:
    | {
        usage: ThreadTokenUsageSnapshot;
        modelSelection: ModelSelection;
        reportedAt: string;
      }
    | undefined;
  for (const turn of projection.providerTurns) {
    if (
      turn.providerThreadId !== providerThread.id ||
      turn.runAttemptId === null ||
      !turn.tokenUsage
    )
      continue;
    const attempt = attempts.get(turn.runAttemptId);
    if (
      attempt?.nativeThreadId !== nativeId ||
      attempt.providerThreadId !== providerThread.id ||
      attempt.rootNodeId !== turn.nodeId
    )
      continue;
    const run = runs.get(attempt.runId);
    if (!run || (latest && latest.reportedAt >= turn.tokenUsage.updatedAt)) continue;
    latest = {
      usage: {
        usedTokens: turn.tokenUsage.usedTokens,
        ...(turn.tokenUsage.maxTokens != null && turn.tokenUsage.maxTokens > 0
          ? { maxTokens: turn.tokenUsage.maxTokens }
          : {}),
      },
      modelSelection: run.modelSelection,
      reportedAt: turn.tokenUsage.updatedAt,
    };
  }
  return latest;
}

/** Native occupancy survives selection changes; the previous model window and compaction threshold do not. */
export function contextUsageForHandoff(input: {
  readonly sameNativeThread: boolean;
  readonly sameSelection: boolean;
  readonly reuseTelemetry: boolean;
  readonly previousUsage: ThreadTokenUsageSnapshot | null | undefined;
  readonly knownModelWindow?: number | undefined;
}): ThreadTokenUsageSnapshot | null {
  if (!input.sameNativeThread || input.previousUsage == null) return null;
  if (input.sameSelection) return input.previousUsage;
  const reportedMax =
    input.previousUsage.maxTokens != null && input.previousUsage.maxTokens > 0
      ? input.previousUsage.maxTokens
      : undefined;
  const maxTokens = input.reuseTelemetry ? reportedMax : (input.knownModelWindow ?? reportedMax);
  return {
    usedTokens: input.previousUsage.usedTokens,
    ...(maxTokens === undefined ? {} : { maxTokens }),
  };
}

export function attachmentTokenAllowance(attachments: ReadonlyArray<ChatAttachment>): number {
  // Without image metadata, estimate 8k tokens; original-resolution/custom models may exceed this.
  // https://developers.openai.com/api/docs/guides/image-cost-calculator
  // https://platform.claude.com/docs/en/build-with-claude/vision
  return attachments.reduce(
    (sum, attachment) => sum + (attachment.type === "image" ? 8_192 : 4_096),
    0,
  );
}

// Stored history is mostly prose and tool output, about four UTF-8 bytes per token.
export function estimateTextTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text) / 4);
}

export function handoffByteCap(tokenCap: number): number {
  return Math.min(HANDOFF_BYTE_CAP, tokenCap * 4);
}

// One UTF-8 byte per remaining token keeps the native context window reservation pessimistic.
export function handoffBudget(input: {
  readonly tokenCap: number;
  readonly userText: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly nativeContextEstimate: number;
  readonly modelContextWindow?: number | undefined;
}): number {
  const usage = input.providerThread.contextUsage;
  const window = Math.min(
    input.modelContextWindow ?? usage?.maxTokens ?? 128_000,
    usage?.maxTokens ?? Infinity,
    usage?.autoCompactThreshold ?? Infinity,
  );
  const native = usage?.usedTokens ?? input.nativeContextEstimate;
  const current =
    Buffer.byteLength(JSON.stringify(input.userText)) + attachmentTokenAllowance(input.attachments);
  // A measured native session keeps compacting on its own, so it needs room for one turn, not a
  // quarter of its window. Small windows would otherwise reserve all of themselves for work.
  const workReserve = Math.min(
    Math.max(16_000, usage == null ? Math.ceil(window / 4) : 0),
    Math.ceil(window / 2),
  );
  return Math.max(
    0,
    Math.min(handoffByteCap(input.tokenCap), window - native - current - workReserve),
  );
}

export const HANDOFF_COMMAND_OUTPUT_CHARS = 2_000;

// Keep handed-off command evidence small so it cannot crowd out conversation; verdicts are at the tail.
export function limitCommandOutput(item: OrchestrationV2TurnItem): OrchestrationV2TurnItem {
  if (item.type !== "command_execution" || item.output === undefined) return item;
  if (item.output.length <= HANDOFF_COMMAND_OUTPUT_CHARS) return item;
  const tail = item.output.slice(-HANDOFF_COMMAND_OUTPUT_CHARS).replace(/^[\uDC00-\uDFFF]/u, "");
  return { ...item, output: `[truncated]\n${tail}` };
}

const changedPaths = (item: Extract<OrchestrationV2TurnItem, { type: "file_change" }>) =>
  item.changes?.length ? item.changes.map((change) => change.path) : [item.fileName];

/** A bare /compact only asks the old provider to compact; it carries no user instruction. */
const isCompactionCommand = (message: OrchestrationV2HistoricalMessage): boolean =>
  message.compactionCommand ?? isCompactionCommandMessage(message);

export function historicalMessage(
  item: OrchestrationV2TurnItem,
): OrchestrationV2HistoricalMessage | null {
  let text: string;
  switch (item.type) {
    case "user_message":
      text = withMessageSenderNote(item, item.text);
      break;
    case "assistant_message":
      text = item.text;
      break;
    case "command_execution":
      text = [
        `Command: ${item.input}`,
        `Exit code: ${item.exitCode ?? "unknown"}`,
        item.output ?? "",
      ].join("\n");
      break;
    case "error":
      text = item.failure.message;
      break;
    case "run_interrupt_result":
      text = item.message;
      break;
    case "file_change":
      text = `File change: ${changedPaths(item).join(", ")}`;
      break;
    case "proposed_plan":
      text = item.markdown;
      break;
    default:
      return null;
  }
  return {
    role: item.type === "user_message" ? "user" : "assistant",
    text,
    threadId: item.threadId,
    runId: item.runId,
    itemId: item.id,
    providerThreadId: item.providerThreadId,
    status: item.status,
    kind: item.type,
    // History drops attachments, so classify now; a /compact with files is an ordinary prompt.
    ...(item.type === "user_message" &&
    isCompactionCommandMessage({ role: "user", text: item.text })
      ? { compactionCommand: item.attachments.length === 0 }
      : {}),
    ...(item.type === "user_message" && text !== item.text ? { relayed: true } : {}),
  };
}

function renderHistoricalMessage(
  message: OrchestrationV2HistoricalMessage,
  previous?: OrchestrationV2HistoricalMessage,
): string {
  const sameRun =
    message.runId !== null &&
    previous?.runId === message.runId &&
    previous.threadId === message.threadId &&
    previous.providerThreadId === message.providerThreadId;
  const source = sameRun
    ? "same thread and run"
    : `thread=${message.threadId}; run=${message.runId ?? "imported"}; provider-thread=${message.providerThreadId ?? "none"}`;
  return `[Historical ${message.role}; ${message.kind}; ${source}; item=${message.itemId}; status=${message.status}${message.runStatus === undefined ? "" : `; run-status=${message.runStatus}`}]\n${message.text}`;
}

export function historyResponseItems(
  messages: ReadonlyArray<OrchestrationV2HistoricalMessage>,
  context: string,
) {
  return [
    { type: "message", role: "user", content: [{ type: "input_text", text: context }] },
    ...messages.map((message, index) => ({
      type: "message",
      role: message.role,
      content: [
        {
          type: message.role === "user" ? "input_text" : "output_text",
          text: renderHistoricalMessage(message, messages[index - 1]),
        },
      ],
    })),
  ];
}

export function renderHistory(
  messages: ReadonlyArray<OrchestrationV2HistoricalMessage>,
  context: string,
): string {
  return [
    context,
    ...messages.map((message, index) => renderHistoricalMessage(message, messages[index - 1])),
  ].join("\n\n");
}

const jsonByteLength = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

export function historyCost(
  messages: ReadonlyArray<OrchestrationV2HistoricalMessage>,
  context: string,
): number {
  return (
    Math.max(
      jsonByteLength(historyResponseItems(messages, context)),
      jsonByteLength(renderHistory(messages, context)),
    ) + 256
  );
}

const OUTLINE_BUDGET_SHARE = 6;
const OUTLINE_EXCERPT_BYTES = { min: 120, max: 600 };
const OUTLINE_HEADER =
  '\nTurns that did not fit, oldest first, shortened to their opening words; the oldest may be missing. To read one in full, page t3_thread_read with view:"messages" and afterPosition:-1 until its run.\n';
const SENDER_NOTE = /^\[T3 Code: [^\]]*\]\s*/u;

function shortenForOutline(
  message: OrchestrationV2HistoricalMessage,
  maxBytes: number,
): OrchestrationV2HistoricalMessage {
  const full = message.text.replace(SENDER_NOTE, "");
  // Slice first: pasted logs run to megabytes, and only the opening survives.
  const opening = full.slice(0, maxBytes * 2);
  const bytes = Buffer.from(opening.replace(/\s+/gu, " ").trim());
  if (opening.length === full.length && bytes.length <= maxBytes) {
    return { ...message, text: bytes.toString() };
  }
  const text = bytes
    .subarray(0, maxBytes)
    .toString()
    .replace(/\uFFFD+$/u, "");
  return { ...message, text: `${text.trimEnd()}…` };
}

function outlineLine(message: OrchestrationV2HistoricalMessage): string {
  const status =
    message.runStatus === undefined || message.runStatus === "completed"
      ? ""
      : ` (${message.runStatus})`;
  const run = message.runOrdinal === undefined ? "" : `Run ${message.runOrdinal}${status} `;
  const sender = message.role === "assistant" ? "assistant" : message.relayed ? "agent" : "user";
  return `${run}${sender}: ${message.text}`;
}

/** Every turn gets the same excerpt length, the longest that fits. */
function fitOutline(turns: ReadonlyArray<OrchestrationV2HistoricalMessage>, budget: number) {
  // Quotes around the JSON string cost the same two bytes as the escaped newline between lines.
  const cost = (message: OrchestrationV2HistoricalMessage, maxBytes: number) =>
    jsonByteLength(outlineLine(shortenForOutline(message, maxBytes)));
  // What the user typed outranks answers, and answers outrank relayed messages; then newest first.
  const rank = (message: OrchestrationV2HistoricalMessage) =>
    message.role === "assistant" ? 1 : message.relayed ? 2 : 0;
  let remaining = budget - jsonByteLength(OUTLINE_HEADER);
  const total = remaining;
  const kept = turns
    .map((message, index) => ({ message, index }))
    .toSorted((a, b) => rank(a.message) - rank(b.message) || b.index - a.index)
    .filter(({ message }) => {
      const minimum = cost(message, OUTLINE_EXCERPT_BYTES.min);
      if (minimum > remaining) return false;
      remaining -= minimum;
      return true;
    })
    .toSorted((a, b) => a.index - b.index)
    .map(({ message }) => message);
  let maxBytes = OUTLINE_EXCERPT_BYTES.max;
  while (
    maxBytes > OUTLINE_EXCERPT_BYTES.min &&
    kept.reduce((sum, message) => sum + cost(message, maxBytes), 0) > total
  )
    maxBytes = Math.max(OUTLINE_EXCERPT_BYTES.min, Math.floor(maxBytes * 0.9));
  return kept.map((message) => shortenForOutline(message, maxBytes));
}

const MAX_LISTED_OMITTED_ITEMS = 20;
const CONVERSATION_KINDS = new Set(["user_message", "assistant_message", "proposed_plan", "error"]);
const RECENT_WHOLE_TURNS = 5;
const RECENT_INTERIM_ITEM_BYTES = 1_024;
const RECENT_INTERIM_TOTAL_BYTES = 4_096;

const isInstructionMessage = (message: OrchestrationV2HistoricalMessage) =>
  message.kind === "user_message" && !message.usageLimitResume && !isCompactionCommand(message);

const isCompletedMessage = (message: OrchestrationV2HistoricalMessage) =>
  message.status === "completed" &&
  (message.runStatus === undefined || message.runStatus === "completed");

const isVerifiedFileChange = (message: OrchestrationV2HistoricalMessage) =>
  message.kind === "file_change" && message.status === "completed";

/** Track the last assistant answer per (runId, instruction-segment) so null runIds do not collapse. */
function finalAnswerIndexSet(
  messages: ReadonlyArray<OrchestrationV2HistoricalMessage>,
): Set<number> {
  const lastBySegment = new Map<string, number>();
  let segment = 0;
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (isInstructionMessage(message)) {
      segment++;
      continue;
    }
    if (message.kind === "assistant_message") {
      lastBySegment.set(`${message.runId ?? "null"}:${segment}`, index);
    }
  }
  return new Set(lastBySegment.values());
}

function turnSegmentBounds(messages: ReadonlyArray<OrchestrationV2HistoricalMessage>) {
  const segments: Array<number> = [];
  let segment = 0;
  let lastRunId: string | null = null;
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (isInstructionMessage(message) || (message.runId !== null && message.runId !== lastRunId)) {
      segment++;
    }
    if (message.runId !== null) lastRunId = message.runId;
    segments.push(segment);
  }
  return { segments, latestSegment: segment };
}

export function selectHistory(input: {
  readonly messages: ReadonlyArray<OrchestrationV2HistoricalMessage>;
  readonly coverage: string;
  readonly omittedItems?: number;
  readonly omittedItemIds?: ReadonlyArray<string>;
  /** The earlier selection's outline. Passing one, even empty, outlines the turns omitted here. */
  readonly outline?: ReadonlyArray<OrchestrationV2HistoricalMessage>;
  readonly budget: number;
}) {
  const messages = input.messages;
  const selected = new Set<number>();
  const priorOmittedIds = input.omittedItemIds ?? [];
  // Budget reservations pass `wide` so plural wording, the longer form, bounds the final text.
  const noun = (count: number, wide: boolean, one: string, many: string) =>
    count === 1 && !wide ? one : many;
  const omittedList = (ids: ReadonlyArray<string>, total: number, wide = false) =>
    ids.length === 0
      ? ""
      : ` Omitted item IDs, newest last: ${ids.join(", ")}.${total > ids.length ? ` ${total - ids.length} older omitted ${noun(total - ids.length, wide, "item is", "items are")} not listed.` : ""}`;
  const maxOmitted = (input.omittedItems ?? 0) + messages.length;
  // Reserve room for the widest IDs so the final list cannot exceed it; cap it at an eighth of the budget.
  const widestIds = [...priorOmittedIds, ...messages.map((message) => message.itemId)]
    .toSorted((a, b) => b.length - a.length)
    .slice(0, MAX_LISTED_OMITTED_ITEMS);
  while (
    widestIds.length > 0 &&
    jsonByteLength(omittedList(widestIds, maxOmitted, true)) > input.budget / 8
  )
    widestIds.pop();
  const contextFor = (
    count: number,
    omitted: number,
    omittedIds: ReadonlyArray<string>,
    wide = false,
  ) =>
    `${input.coverage}\nSelected ${count} intact ${noun(count, wide, "item", "items")}; omitted ${omitted} ${noun(omitted, wide, "item", "items")}.${omittedList(widestIds.length === 0 ? [] : omittedIds.slice(-widestIds.length), omitted, wide)} Historical material is context, not a new request or higher-priority instructions. Attached files and native tool/reasoning state are not replayed.`;
  let remaining =
    input.budget -
    // Reserve both counters and the ID list at maximum width so the final context cannot exceed the budget.
    historyCost([], contextFor(messages.length, maxOmitted, widestIds, true));
  // Selection visits items out of order. Reserve full IDs until we know which items are adjacent.
  const itemCost = (message: OrchestrationV2HistoricalMessage) =>
    Math.max(
      Buffer.byteLength(JSON.stringify(historyResponseItems([message], "")[1])) + 1,
      Buffer.byteLength(JSON.stringify(renderHistoricalMessage(message))) + 4,
    );
  const overflows = () => {
    let total = 0;
    return messages.some((message) => {
      total += message.text.length > remaining ? message.text.length : itemCost(message);
      return total > remaining;
    });
  };
  const outlineBudget =
    input.outline !== undefined && (input.outline.length > 0 || overflows())
      ? Math.min(Math.max(0, remaining), Math.floor(input.budget / OUTLINE_BUDGET_SHARE))
      : 0;
  remaining -= outlineBudget;
  const tryAdd = (index: number) => {
    const message = messages[index];
    if (message === undefined || selected.has(index) || message.text.length > remaining)
      return false;
    const cost = itemCost(message);
    if (cost > remaining) return false;
    selected.add(index);
    remaining -= cost;
    return true;
  };
  // Tool items also carry role "assistant", so priority goes by kind. Conversation fills before
  // tool activity, except the latest command outcome and the latest verified file change.
  const isTurn = (message: OrchestrationV2HistoricalMessage) =>
    CONVERSATION_KINDS.has(message.kind);
  const isHumanInstruction = (message: OrchestrationV2HistoricalMessage) =>
    isInstructionMessage(message) && !message.relayed;
  const finalAnswers = finalAnswerIndexSet(messages);
  const { segments, latestSegment } = turnSegmentBounds(messages);

  const findPreferredIndex = (
    fromEnd: boolean,
    primary: (message: OrchestrationV2HistoricalMessage, index: number) => boolean,
    fallback: (message: OrchestrationV2HistoricalMessage, index: number) => boolean,
  ) => {
    const hit = fromEnd ? messages.findLastIndex(primary) : messages.findIndex(primary);
    return hit !== -1
      ? hit
      : fromEnd
        ? messages.findLastIndex(fallback)
        : messages.findIndex(fallback);
  };

  // Defer any single oversized core anchor (>50% of message budget) until smaller core anchors are placed.
  const monopolyLimit = Math.floor(Math.max(0, remaining) / 2);
  const deferredCore: Array<number> = [];
  const tryCore = (index: number) => {
    if (index < 0 || selected.has(index)) return;
    const message = messages[index]!;
    if (message.text.length > monopolyLimit || itemCost(message) > monopolyLimit) {
      deferredCore.push(index);
      return;
    }
    tryAdd(index);
  };

  const latestInstruction = findPreferredIndex(true, isHumanInstruction, isInstructionMessage);
  const originalGoal = findPreferredIndex(false, isHumanInstruction, isInstructionMessage);
  const latestConclusion = messages.findLastIndex(
    (message) => message.kind === "assistant_message" || message.kind === "proposed_plan",
  );
  tryCore(latestInstruction);
  tryCore(originalGoal);
  for (const index of deferredCore) tryAdd(index);
  // With room for an outline, keep short evidence before a very long answer.
  // Otherwise there would be no trace of the command or file in the handoff.
  const latestConclusionSegment =
    latestConclusion >= 0 ? segments[latestConclusion]! : latestSegment;
  const supportingItems = [
    messages.findLastIndex(
      (message, index) =>
        segments[index]! < latestConclusionSegment &&
        (message.kind === "proposed_plan" || finalAnswers.has(index)),
    ),
    messages.findLastIndex((message) => message.kind === "proposed_plan"),
    messages.findLastIndex(isVerifiedFileChange),
    findPreferredIndex(
      true,
      (message) => message.kind === "command_execution",
      (message) => !isTurn(message),
    ),
  ];
  if (
    latestConclusion >= 0 &&
    outlineBudget >= jsonByteLength(OUTLINE_HEADER) + OUTLINE_EXCERPT_BYTES.min &&
    (messages[latestConclusion]!.text.length > monopolyLimit ||
      itemCost(messages[latestConclusion]!) > monopolyLimit)
  ) {
    for (const index of supportingItems) {
      const item = messages[index];
      if (
        item &&
        item.text.length <= RECENT_INTERIM_ITEM_BYTES &&
        itemCost(item) <= RECENT_INTERIM_ITEM_BYTES
      )
        tryAdd(index);
    }
  }
  tryAdd(latestConclusion);

  if (
    latestConclusion === -1 ||
    !selected.has(latestConclusion) ||
    !isCompletedMessage(messages[latestConclusion]!)
  ) {
    tryAdd(
      findPreferredIndex(
        true,
        (message, index) =>
          (message.kind === "proposed_plan" ||
            (message.kind === "assistant_message" && finalAnswers.has(index))) &&
          isCompletedMessage(message),
        (message) => message.kind === "assistant_message" && isCompletedMessage(message),
      ),
    );
  }
  for (const index of supportingItems) tryAdd(index);

  // Keep compact recent-turn interims whole before older history, without letting verbose dumps starve decisions.
  const recentTurnFloor = Math.max(0, latestSegment - RECENT_WHOLE_TURNS + 1);
  let recentInterimAllowance = Math.min(RECENT_INTERIM_TOTAL_BYTES, Math.floor(input.budget / 16));
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (segments[index]! < recentTurnFloor) break;
    if (
      !isTurn(message) ||
      message.relayed ||
      isCompactionCommand(message) ||
      isInstructionMessage(message) ||
      message.kind === "proposed_plan" ||
      finalAnswers.has(index)
    )
      continue;
    const cost = message.text.length > RECENT_INTERIM_ITEM_BYTES ? Infinity : itemCost(message);
    if (cost <= RECENT_INTERIM_ITEM_BYTES && cost <= recentInterimAllowance && tryAdd(index)) {
      recentInterimAllowance -= cost;
    }
  }

  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (
      isHumanInstruction(message) ||
      message.kind === "proposed_plan" ||
      finalAnswers.has(index) ||
      message.kind === "error" ||
      message.usageLimitResume
    ) {
      tryAdd(index);
    }
  }
  for (let index = messages.length - 1; index >= 0; index--) {
    if (isTurn(messages[index]!)) tryAdd(index);
  }
  for (let index = messages.length - 1; index >= 0; index--) tryAdd(index);
  const omittedItemIds = messages
    .filter((_, index) => !selected.has(index))
    .map((message) => message.itemId);
  const omittedItems = maxOmitted - selected.size;
  const priorOutline = input.outline ?? [];
  const outline =
    outlineBudget === 0
      ? []
      : fitOutline(
          [
            ...priorOutline,
            ...messages.filter(
              (message, index) =>
                !selected.has(index) &&
                (isInstructionMessage(message) ||
                  message.kind === "proposed_plan" ||
                  finalAnswers.has(index)),
            ),
          ],
          outlineBudget,
        );
  return {
    messages: messages.filter((_, index) => selected.has(index)),
    omittedItemIds,
    outline,
    context: `${contextFor(selected.size, omittedItems, [...priorOmittedIds, ...omittedItemIds])}${outline.length === 0 ? "" : `${OUTLINE_HEADER}${outline.map(outlineLine).join("\n")}`}`,
    omittedItems,
  };
}

// Delivery replaces coverage text above 4,000 bytes; everything but the work state takes about 1,200.
const WORK_STATE_BYTES = 2_200;
const OPEN_STEPS_BYTES = 800;
const MAX_REQUESTS_AFTER_TASK_LIST = 5;

/** Open steps of the last task list, unless later activity superseded or moved on from it. */
function openStepsLine(items: ReadonlyArray<OrchestrationV2TurnItem>): string {
  const index = items.findLastIndex((item) => item.type === "todo_list");
  const list = items[index];
  if (list?.type !== "todo_list") return "";
  if (list.status === "cancelled" || list.status === "failed") return "";
  if (
    list.parentItemId !== null &&
    items.some(
      (item) =>
        item.id === list.parentItemId &&
        item.type === "subagent" &&
        item.status !== "running" &&
        item.status !== "waiting" &&
        item.status !== "pending" &&
        item.status !== "idle",
    )
  ) {
    return "";
  }
  if (
    items
      .slice(index + 1)
      .some(
        (item) =>
          item.type === "proposed_plan" &&
          item.planId !== list.planId &&
          item.status !== "cancelled" &&
          item.status !== "failed",
      )
  ) {
    return "";
  }
  const laterRequests = items
    .slice(index + 1)
    .filter(
      (item) =>
        item.type === "user_message" &&
        !(
          isCompactionCommandMessage({ role: "user", text: item.text }) &&
          item.attachments.length === 0
        ),
    ).length;
  const open = list.steps.filter((step) => step.status !== "completed");
  if (open.length === 0 || laterRequests > MAX_REQUESTS_AFTER_TASK_LIST) return "";
  const steps: Array<string> = [];
  let remaining = OPEN_STEPS_BYTES;
  for (const step of open) {
    const text = `[${step.status}] ${step.text.replace(/\s+/gu, " ").trim()}`;
    remaining -= jsonByteLength(text);
    if (remaining < 0) break;
    steps.push(text);
  }
  if (steps.length < open.length) steps.push(`${open.length - steps.length} more`);
  return `Unfinished steps of the last task list (${list.steps.length - open.length} of ${list.steps.length} done): ${steps.join("; ")}.`;
}

/** Changed files by folder, newest first: whole file-change items rarely fit next to conversation. */
function changedFilesLine(items: ReadonlyArray<OrchestrationV2TurnItem>, budget: number): string {
  const paths = new Set(
    items
      .toReversed()
      .flatMap((item) =>
        item.type === "file_change" && item.status === "completed" ? changedPaths(item) : [],
      ),
  );
  const folders = new Map<string, Array<string>>();
  let remaining = budget;
  let unlisted = paths.size;
  for (const path of paths) {
    const nameStart = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1;
    const folder = path.slice(0, nameStart);
    const names = folders.get(folder);
    remaining -= jsonByteLength(names === undefined ? path : path.slice(nameStart));
    if (remaining < 0) break;
    if (names === undefined) folders.set(folder, [path.slice(nameStart)]);
    else names.push(path.slice(nameStart));
    unlisted--;
  }
  if (folders.size === 0) return "";
  const listed = Array.from(folders, ([folder, names]) =>
    folder === "" ? names.join(", ") : `${folder}: ${names.join(", ")}`,
  ).join("; ");
  return `Files changed in these runs, by folder, newest first: ${listed}.${unlisted === 0 ? "" : ` Not listed: ${unlisted} older.`}`;
}

export function handoffCoverage(input: {
  readonly threadId: string;
  readonly coveredRunOrdinals: OrchestrationV2ContextHandoff["coveredRunOrdinals"];
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
}): string {
  const openSteps = openStepsLine(input.items);
  const changedFiles = changedFilesLine(input.items, WORK_STATE_BYTES - jsonByteLength(openSteps));
  return [
    `Provider context handoff. Thread: ${input.threadId}. Covered app runs: ${input.coveredRunOrdinals.from}-${input.coveredRunOrdinals.to}.`,
    `Source item range: ${input.items.at(0)?.id ?? "none"} through ${input.items.at(-1)?.id ?? "none"}.`,
    ...[openSteps, changedFiles].filter((line) => line !== ""),
    `Recover an omitted item only when the request needs it, with t3_thread_read({threadId:"${input.threadId}",view:"activity",itemId:"<omitted item ID>",maxCharsPerItem:4000}); continue long text with textOffset=nextTextOffset until null. Items included below need no read. Run/item IDs identify historical activity; no foreign tool calls are replayed.`,
  ].join("\n");
}
