// @effect-diagnostics-next-line nodeBuiltinImport:off -- Synchronous per-item fingerprints keep raw media out of async queues.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Positional reads into a reusable buffer resume at the last complete JSONL line.
import * as NodeFSP from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Check host-native realpath containment in the same Node reader.
import * as NodePath from "node:path";

// Codex emits the same contextCompaction notification for summaries and media
// eviction. Only a matching replacement history can distinguish the two.
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const digest = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

class History {
  readonly text: string[] = [];
  readonly audio: string[] = [];
  valid = true;
  add(item: unknown) {
    if (!record(item)) {
      this.valid = false;
      return;
    }
    switch (item.type) {
      case "additional_tools":
      case "configuration_update":
      case "reasoning":
        return;
      case "message":
        if (!Array.isArray(item.content)) this.valid = false;
        this.text.push(digest([item.type, item.role, item.content]));
        return;
      case "function_call":
      case "custom_tool_call":
        this.text.push(digest([item.type, item.call_id, item.name, item.input, item.arguments]));
        return;
      case "function_call_output":
      case "custom_tool_call_output": {
        if (typeof item.call_id !== "string") this.valid = false;
        const parts = Array.isArray(item.output)
          ? item.output.filter((part: unknown) => {
              if (!record(part)) {
                this.valid = false;
                return true;
              }
              if (part.type !== "input_audio")
                return !(part.type === "input_text" && part.text === "");
              if (typeof part.audio_url !== "string" || !part.audio_url) this.valid = false;
              this.audio.push(digest([this.text.length, item.call_id, part.audio_url]));
              return false;
            })
          : item.output;
        this.text.push(digest([item.type, item.call_id, parts]));
        return;
      }
      default:
        this.valid = false;
    }
  }
  removedFrom(before: History) {
    if (
      !this.valid ||
      !before.valid ||
      this.audio.length >= before.audio.length ||
      this.text.length !== before.text.length ||
      !this.text.every((part, i) => part === before.text[i])
    )
      return;
    let index = 0;
    for (const part of before.audio) if (this.audio[index] === part) index++;
    return index === this.audio.length ? before.audio.length - index : undefined;
  }
}

export class AudioCleanupTracker {
  private history = new History();
  private identified = false;
  private readonly events: Array<{
    time: number;
    turn: string | undefined;
    count: number | undefined;
  }> = [];
  private readonly session: string;
  constructor(session: string) {
    this.session = session;
  }
  consume(row: unknown) {
    if (!record(row) || !record(row.payload)) throw new Error("Invalid Codex record");
    const p = row.payload;
    if (row.type === "session_meta") {
      if (this.identified || p.id !== this.session) throw new Error("Unexpected Codex session");
      this.identified = true;
      return;
    }
    if (!this.identified) throw new Error("Missing Codex session");
    if (row.type === "response_item") this.history.add(p);
    if (row.type !== "compacted") return;
    const after = new History();
    if (Array.isArray(p.replacement_history))
      for (const item of p.replacement_history) after.add(item);
    else after.valid = false;
    const time = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
    if (!Number.isFinite(time)) throw new Error("Invalid Codex timestamp");
    const turn = record(p.resume_metadata) ? p.resume_metadata.last_started_turn_id : null;
    this.events.push({
      time,
      turn: typeof turn === "string" && turn.length <= 128 ? turn : undefined,
      count:
        p.message === "" && p.compaction_response_id === null
          ? after.removedFrom(this.history)
          : undefined,
    });
    this.history = after;
  }
  match(turn: string, start: number, end: number) {
    const events = this.events.filter((e) => e.time >= start && e.time <= end);
    return events.length === 1 && events[0]?.turn === turn ? events[0].count : undefined;
  }
}

// One exact local rollout only. Cache offsets and fingerprints, never transcript
// text, audio or credentials. A partial last line is retried on the next read.
const MiB = 1024 * 1024;
type Scan = {
  tracker: AudioCleanupTracker;
  offset: number;
  ino: number;
  size: number;
  modified: number;
};
const scans = new Map<string, Scan>();
const pending = new Map<string, Promise<AudioCleanupTracker | undefined>>();
async function scan(home: string, id: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(id)) return;
  // @effect-diagnostics-next-line globalDate:off -- Codex filenames use the host local calendar, not UTC.
  const date = new Date(Number.parseInt(id.replaceAll("-", "").slice(0, 12), 16));
  const pad = (n: number) => String(n).padStart(2, "0");
  const day = [String(date.getFullYear()), pad(date.getMonth() + 1), pad(date.getDate())];
  const stamp =
    day.join("-") +
    "T" +
    [date.getHours(), date.getMinutes(), date.getSeconds()].map(pad).join("-");
  const root = await NodeFSP.realpath(NodePath.join(home, "sessions"));
  const suffix = NodePath.join(...day, "rollout-" + stamp + "-" + id + ".jsonl");
  const file = await NodeFSP.realpath(NodePath.join(root, suffix));
  if (NodePath.relative(root, file) !== suffix) return;
  const handle = await NodeFSP.open(file, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 256 * MiB) return;
    const old = scans.get(file);
    scans.delete(file);
    const state =
      old &&
      old.ino === stat.ino &&
      (old.size < stat.size || (old.size === stat.size && old.modified === stat.mtimeMs))
        ? old
        : { tracker: new AudioCleanupTracker(id), offset: 0, ino: stat.ino, size: 0, modified: 0 };
    const buffer = Buffer.allocUnsafe(Math.min(MiB, stat.size - state.offset));
    let pos = state.offset;
    let fragments: Buffer[] = [];
    while (pos < stat.size) {
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, stat.size - pos),
        pos,
      );
      if (!bytesRead) return;
      const chunk = buffer.subarray(0, bytesRead);
      let start = 0;
      for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
        const tail = chunk.subarray(start, end);
        const line = fragments.length ? Buffer.concat([...fragments, tail]) : tail;
        if (line.length) state.tracker.consume(JSON.parse(line.toString("utf8")));
        fragments = [];
        start = end + 1;
        state.offset = pos + start;
      }
      if (start < bytesRead) fragments.push(Buffer.from(chunk.subarray(start)));
      pos += bytesRead;
      if (pos - state.offset > 16 * MiB) return;
    }
    state.size = stat.size;
    state.modified = stat.mtimeMs;
    if (scans.size >= 6) scans.delete(scans.keys().next().value!);
    scans.set(file, state);
    return state.tracker;
  } finally {
    await handle.close();
  }
}

export function readAudioCleanup(home: string, id: string) {
  const key = home + "\0" + id;
  const current = pending.get(key);
  if (current) return current;
  const result = scan(home, id)
    .catch(() => undefined)
    .finally(() => pending.delete(key));
  pending.set(key, result);
  return result;
}
