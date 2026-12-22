import { expect, it } from "@effect/vitest";
import {
  ThreadId,
  RunId,
  MessageId,
  TurnItemId,
  type OrchestratorMcpThreadReadResult,
} from "@t3tools/contracts";
import { verifiedPeerReply } from "./peerWaitReply.ts";

const threadId = ThreadId.make("mcp:launch:one");
const runId = RunId.make("test-run");
const revision = MessageId.make("revision");
const owner = ThreadId.make("parent");
const ids = { threadId, runId, revision };
const latest = { runId, status: "completed" as const, delivery: { revision } };
const item = {
  runId,
  sourceThreadId: threadId,
  messageId: MessageId.make("answer"),
  type: "assistant_message",
  createdBy: "agent" as const,
  visibility: "local" as const,
  status: "completed" as const,
  itemId: TurnItemId.make("a"),
  text: "verified",
  textTruncated: false,
};
const read = (update = {}, runChanges = {}) =>
  ({
    items: [{ ...item, ...update }],
    recentRuns: [{ ...latest, ...runChanges }],
  }) as unknown as OrchestratorMcpThreadReadResult;

it("only bundles a complete local result from the exact peer run and revision", () => {
  expect(verifiedPeerReply(ids, read())).toEqual({
    revision,
    messageId: item.messageId,
    text: "verified",
  });
  for (const bad of [
    { textTruncated: true },
    { text: " " },
    { text: null },
    { text: "a".repeat(2401) },
    { intermediate: true },
    { createdBy: "user" },
    { sourceThreadId: owner },
    { runId: "old" },
    { visibility: "inherited" },
    { status: "running" },
    { type: "system_notice" },
    { messageId: null },
  ]) {
    expect(verifiedPeerReply(ids, read(bad))).toBeUndefined();
  }
  for (const bad of [
    { runId: "different" },
    { status: "failed" },
    { delivery: { revision: "superseded" } },
    { delivery: { revision, blind: true } },
  ]) {
    expect(verifiedPeerReply(ids, read({}, bad))).toBeUndefined();
  }
});
