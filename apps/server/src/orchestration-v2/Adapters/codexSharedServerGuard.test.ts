import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  CODEX_SHARED_SERVER_MEMORY_CEILING_BYTES,
  type CodexSubtreeProcessSample,
  codexOwnSubtreeMemoryBytes,
  createCodexMemoryCeilingGuard,
  createSleepAwareFrameTracker,
  withSleepAwareDeadline,
} from "./codexSharedServerGuard.ts";

const makeProc = (
  pid: number,
  ppid: number,
  name: string,
  residentBytes: number,
): CodexSubtreeProcessSample => ({
  identity: { pid, startTimeMs: 1 },
  ppid,
  name,
  residentBytes,
});

describe("codexSharedServerGuard", () => {
  it("sums launcher shim and native codex memory while excluding user shell children", () => {
    const MiB = 1024 * 1024;
    const procs = [
      makeProc(100, 1, "t3-codex-desktop.exe", 12 * MiB),
      makeProc(200, 100, "codex.exe", 900 * MiB),
      makeProc(201, 200, "codex-code-mode-host.exe", 40 * MiB),
      // User-spawned heavy build tool must NOT count toward Codex own memory.
      makeProc(300, 200, "pwsh.exe", 100 * MiB),
      makeProc(301, 300, "python.exe", 2048 * MiB),
    ];
    assert.strictEqual(codexOwnSubtreeMemoryBytes(procs, 100), (12 + 900 + 40) * MiB);
    assert.isNull(codexOwnSubtreeMemoryBytes([makeProc(100, 1, "pwsh.exe", 100 * MiB)], 100));
    assert.isNull(codexOwnSubtreeMemoryBytes(procs, 999));
  });

  it("rate-limits sampling and latches draining once memory exceeds the ceiling", () => {
    const guard = createCodexMemoryCeilingGuard({
      ceilingBytes: 1000,
      sampleMinAgeMs: 60_000,
    });
    assert.isTrue(guard.shouldSample(10_000));
    assert.deepEqual(guard.recordSample(800, 10_000), {
      newlyDraining: false,
      draining: false,
      bytes: 800,
    });
    assert.isFalse(guard.shouldSample(50_000));
    assert.isTrue(guard.shouldSample(70_000));
    assert.deepEqual(guard.recordSample(1200, 70_000), {
      newlyDraining: true,
      draining: true,
      bytes: 1200,
    });
    assert.isTrue(guard.isDraining());
    assert.isFalse(guard.shouldSample(200_000));
    assert.strictEqual(guard.lastObservedBytes(), 1200);
    assert.strictEqual(CODEX_SHARED_SERVER_MEMORY_CEILING_BYTES, Math.round(1.5 * 1024 ** 3));
  });

  it.effect("retires after silence deadline when no frames arrive", () =>
    Effect.gen(function* () {
      const tracker = createSleepAwareFrameTracker();
      const fiber = yield* Effect.forkChild(
        withSleepAwareDeadline(Effect.never, {
          tracker,
          silenceDeadlineMs: 10_000,
          hardDeadlineMs: 20_000,
          pollStepMs: 5_000,
          onTimeout: (detail) => Effect.fail(detail),
        }).pipe(Effect.flip),
      );
      yield* TestClock.adjust("10 seconds");
      const detail = yield* Fiber.join(fiber);
      assert.strictEqual(detail.silentMs, 10_000);
      assert.strictEqual(detail.activeElapsedMs, 10_000);
      assert.strictEqual(detail.pausedMs, 0);
    }),
  );

  it.effect("extends past silence deadline while sibling frames flow, up to hard cap", () =>
    Effect.gen(function* () {
      const tracker = createSleepAwareFrameTracker();
      const fiber = yield* Effect.forkChild(
        withSleepAwareDeadline(Effect.never, {
          tracker,
          silenceDeadlineMs: 10_000,
          hardDeadlineMs: 20_000,
          pollStepMs: 5_000,
          onTimeout: (detail) => Effect.fail(detail),
        }).pipe(Effect.flip),
      );
      yield* TestClock.adjust("5 seconds");
      tracker.noteFrame();
      yield* TestClock.adjust("5 seconds");
      tracker.noteFrame();
      yield* TestClock.adjust("5 seconds");
      tracker.noteFrame();
      yield* TestClock.adjust("5 seconds");
      const detail = yield* Fiber.join(fiber);
      assert.strictEqual(detail.activeElapsedMs, 20_000);
      assert.strictEqual(detail.silentMs, 0);
    }),
  );

  it.effect("excludes OS suspend wall-clock jumps from the active silence budget", () =>
    Effect.gen(function* () {
      const tracker = createSleepAwareFrameTracker();
      // Wall clock jumps +120 s on the first 5 s wake (simulating OS suspend), then advances normally.
      const readings = [1_000, 121_000, 126_000];
      let index = 0;
      const readWallMs = Effect.sync(() => readings[Math.min(index++, readings.length - 1)]!);
      const fiber = yield* Effect.forkChild(
        withSleepAwareDeadline(Effect.never, {
          tracker,
          silenceDeadlineMs: 10_000,
          hardDeadlineMs: 20_000,
          pollStepMs: 5_000,
          sleepGapThresholdMs: 15_000,
          readWallMs,
          onTimeout: (detail) => Effect.fail(detail),
        }).pipe(Effect.flip),
      );
      // First 5 s timer wakes after simulated 120 s suspend -> only 5 s active counted (not timed out yet).
      yield* TestClock.adjust("5 seconds");
      assert.isUndefined(fiber.pollUnsafe());
      // Second 5 s timer reaches 10 s active silence -> now times out with 115 s pausedMs recorded.
      yield* TestClock.adjust("5 seconds");
      const detail = yield* Fiber.join(fiber);
      assert.strictEqual(detail.pausedMs, 115_000);
      assert.strictEqual(detail.silentMs, 10_000);
      assert.strictEqual(detail.activeElapsedMs, 10_000);
    }),
  );
});
