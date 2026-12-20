import { describe, expect, it } from "vite-plus/test";
import { AudioCleanupTracker, readAudioCleanup } from "./CodexAudioCleanup.ts";

const text = { type: "message", role: "user", content: [{ type: "input_text", text: "retain" }] };
const output = (clips: string[], value = "notes") => ({
  type: "function_call_output",
  call_id: "a",
  output: [
    { type: "input_text", text: value },
    ...clips.map((audio_url) => ({ type: "input_audio", audio_url })),
  ],
});
const timestamp = "2026-01-01T00:00:00.000Z";
const time = Date.parse(timestamp);
function replay(replacement_history: unknown[], message = "") {
  const tracker = new AudioCleanupTracker("session");
  tracker.consume({ type: "session_meta", payload: { id: "session" } });
  for (const payload of [text, output(["first", "second"])])
    tracker.consume({ type: "response_item", payload });
  tracker.consume({
    type: "compacted",
    timestamp,
    payload: {
      message,
      compaction_response_id: null,
      resume_metadata: { last_started_turn_id: "turn" },
      replacement_history,
    },
  });
  return tracker;
}
describe("Codex audio eviction evidence", () => {
  it("rejects missing or mismatched provenance", async () => {
    expect(await readAudioCleanup("", "../other")).toBeUndefined();
    const tracker = new AudioCleanupTracker("session");
    expect(() => tracker.consume({ type: "session_meta", payload: { id: "other" } })).toThrow();
    expect(() => tracker.consume({ type: "response_item", payload: text })).toThrow();
  });
  it("never infers a cleanup from ambiguous timestamps", () => {
    const tracker = replay([text, output(["second"])]);
    tracker.consume({ type: "compacted", timestamp, payload: { message: "summary" } });
    expect(tracker.match("turn", time, time + 50)).toBeUndefined();
  });
  it("requires the same turn and time interval", () => {
    const tracker = replay([text, output(["second"])]);
    expect(tracker.match("turn", time - 2, time + 50)).toBe(1);
    expect(tracker.match("other", time - 2, time + 50)).toBeUndefined();
    expect(tracker.match("turn", time + 1, time + 50)).toBeUndefined();
  });
  it("keeps text changes, summary, lost output, replaced audio and unknowns as compactions", () => {
    for (const tracker of [
      replay([output([])]),
      replay([text, output([], "changed")]),
      replay([text]),
      replay([text, output(["third"])]),
      replay([text, output([])], "summary"),
      replay([text, output(["first", "second"])]),
      replay([]),
    ])
      expect(tracker.match("turn", time, time)).toBeUndefined();
  });
});
