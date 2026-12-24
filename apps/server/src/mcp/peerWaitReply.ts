import type {
  MessageId,
  RunId,
  ThreadId,
  OrchestratorMcpThreadReadResult,
  OrchestratorMcpThreadWaitResult,
} from "@t3tools/contracts";
export const WAIT_REPLY_MAX_CHARS = 2400;

/** A provider can end a turn cleanly without an answer, so `completed` alone proves nothing. */
export const PEER_UNDELIVERED =
  "This run ended without an answer, so nothing was delivered. Do not count it as done. Send the peer one short `t3_thread_send`: name the missing result and ask for the full answer. If that run is undelivered too, give the work to another model family.";
export function verifiedPeerReply(
  ids: { readonly threadId: ThreadId; readonly runId: RunId; readonly revision: MessageId },
  page: OrchestratorMcpThreadReadResult,
): OrchestratorMcpThreadWaitResult["peerReply"] {
  const latest = page.recentRuns[0];
  const item = page.items[0];
  if (
    !latest ||
    latest.runId !== ids.runId ||
    latest.status !== "completed" ||
    latest.delivery?.revision !== ids.revision ||
    latest.delivery.blind ||
    !item ||
    item.visibility !== "local" ||
    item.sourceThreadId !== ids.threadId ||
    item.runId !== ids.runId ||
    item.type !== "assistant_message" ||
    item.status !== "completed" ||
    item.createdBy !== "agent" ||
    item.intermediate ||
    !item.messageId ||
    item.textTruncated ||
    !item.text?.trim() ||
    item.text.length > WAIT_REPLY_MAX_CHARS
  )
    return;
  return { revision: ids.revision, messageId: item.messageId, text: item.text };
}
