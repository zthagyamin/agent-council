// @effect-diagnostics nodeBuiltinImport:off globalDateInEffect:off globalTimers:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import * as EventLoopMonitor from "./EventLoopMonitor.ts";

const ms = (value: number) => value * 1e6;

// Node reports a stall of S as a gap of up to S + 1 s, the histogram resolution.
const stalled: EventLoopMonitor.EventLoopReadings = {
  delayMaxNs: ms(5_950),
  activeMs: 6_200,
  utilization: 0.176,
  usage: {
    userCPUTime: 310_400,
    systemCPUTime: 95_600,
    majorPageFault: 8_412,
    minorPageFault: 20_031,
    involuntaryContextSwitches: 57,
  },
  rssBytes: 1536 * 1024 * 1024,
  heapUsedBytes: 512 * 1024 * 1024,
  elapsedMs: 30_000,
  loadAverage: 219.43,
  cpuCount: 18,
};

describe("EventLoopMonitor", () => {
  it("ignores delay the loop spent idle, such as a system sleep", () => {
    const asleep: EventLoopMonitor.EventLoopReadings = {
      ...stalled,
      delayMaxNs: ms(600_000),
      activeMs: 900,
    };
    assert.isUndefined(EventLoopMonitor.stallMs(asleep));
    assert.strictEqual(EventLoopMonitor.stallMs({ ...asleep, activeMs: 600_000 }), 599_000);
  });

  it("writes live stalled and recovered records from the independent hang watchdog worker", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-watchdog-"));
    const logPath = NodePath.join(dir, "event-loop-stalls.ndjson");
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* EventLoopMonitor.startHangWatchdog({
              filePath: logPath,
              maxBytes: 64 * 1024,
              heartbeatIntervalMs: 30,
              checkIntervalMs: 30,
              stallThresholdMs: 90,
              hardHangThresholdMs: 500,
              sleepGapMs: 2000,
            });
            assert.isDefined(handle);
            // Wait until the worker isolate is fully booted and armed.
            yield* Effect.promise(() => handle!.ready);
            // Intentionally block the main event loop synchronously for 250 ms.
            const blockUntil = Date.now() + 250;
            while (Date.now() < blockUntil) {
              // busy wait to stall main-thread heartbeat timer
            }
            // Allow main thread to tick heartbeat again and worker to record recovery.
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 200)));
          }),
        ),
      );
      const raw = NodeFS.readFileSync(logPath, "utf8").trim();
      const lines = raw.split(/\r?\n/).map((line) => JSON.parse(line) as {
        source: string;
        phase: string;
        stalledMs: number;
      });
      assert.isTrue(lines.some((entry) => entry.source === "hang-watchdog" && entry.phase === "stalled"));
      assert.isTrue(
        lines.some((entry) => entry.source === "hang-watchdog" && entry.phase === "recovered"),
      );
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
