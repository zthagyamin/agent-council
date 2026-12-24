import type { ResourceTelemetryProcess } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

/** Above this own-process RSS, a shared Codex app-server drains active work and recycles on idle. */
export const CODEX_SHARED_SERVER_MEMORY_CEILING_BYTES = Math.round(1.5 * 1024 * 1024 * 1024);
/** Minimum interval between on-demand memory checks; no background polling timer is kept. */
export const CODEX_MEMORY_SAMPLE_MIN_AGE_MS = 60_000;
/** Silence across the whole app-server (no response and no incoming frames) triggers retirement. */
export const CODEX_SLEEP_AWARE_SILENCE_DEADLINE_MS = 2 * 60 * 1000;
/** Hard cap for a single RPC even when other threads keep streaming frames on the shared server. */
export const CODEX_SLEEP_AWARE_HARD_DEADLINE_MS = 4 * 60 * 1000;
const DEADLINE_POLL_STEP_MS = 5_000;
/** A 5-second sleep step jumping past this gap indicates OS suspend/sleep rather than active wait. */
const SYSTEM_SLEEP_GAP_THRESHOLD_MS = 15_000;

const CODEX_PROCESS_NAME = /(?:^|[-_])codex(?:\.exe)?$|codex-code-mode-host(?:\.exe)?$/i;
const LAUNCHER_SHIM_NAME =
  /^(?:t3-codex-desktop|node|bun|deno|cmd|pwsh|powershell|sh|bash|zsh)(?:\.exe)?$/i;

export type CodexSubtreeProcessSample = Pick<
  ResourceTelemetryProcess,
  "identity" | "ppid" | "name" | "residentBytes"
>;

/**
 * Sums resident memory of the launcher chain down to the native Codex app-server processes
 * without attributing user-spawned command children (tests, builds, shells) to the server.
 * Returns null when the root PID is absent or no Codex process is present in the chain.
 */
export function codexOwnSubtreeMemoryBytes(
  processes: ReadonlyArray<CodexSubtreeProcessSample>,
  rootPid: number,
): number | null {
  const byPid = new Map<number, CodexSubtreeProcessSample>();
  const childrenByParent = new Map<number, Array<CodexSubtreeProcessSample>>();
  for (const proc of processes) {
    byPid.set(proc.identity.pid, proc);
    if (proc.ppid > 0) {
      let children = childrenByParent.get(proc.ppid);
      if (children === undefined) {
        children = [];
        childrenByParent.set(proc.ppid, children);
      }
      children.push(proc);
    }
  }

  const root = byPid.get(rootPid);
  if (root === undefined) return null;

  let totalBytes = 0;
  let foundCodex = false;
  const visited = new Set<number>();
  const queue: Array<{ readonly proc: CodexSubtreeProcessSample; readonly depth: number }> = [
    { proc: root, depth: 0 },
  ];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const pid = current.proc.identity.pid;
    if (visited.has(pid)) continue;
    visited.add(pid);

    const isCodex = CODEX_PROCESS_NAME.test(current.proc.name);
    const isRootOrShim = current.depth === 0 || LAUNCHER_SHIM_NAME.test(current.proc.name);
    if (!isCodex && !isRootOrShim) continue;

    if (isCodex) foundCodex = true;
    totalBytes += Math.max(0, current.proc.residentBytes);

    // Traverse through launcher shims and codex helper children, stopping before user shell trees.
    if (current.depth < 3) {
      for (const child of childrenByParent.get(pid) ?? []) {
        if (CODEX_PROCESS_NAME.test(child.name)) {
          queue.push({ proc: child, depth: current.depth + 1 });
        } else if (!foundCodex && LAUNCHER_SHIM_NAME.test(child.name)) {
          queue.push({ proc: child, depth: current.depth + 1 });
        }
      }
    }
  }

  return foundCodex ? totalBytes : null;
}

export interface CodexMemoryCeilingGuard {
  readonly shouldSample: (nowMs: number) => boolean;
  readonly markSampleStarted: (nowMs: number) => void;
  readonly recordSample: (
    bytes: number | null,
    nowMs: number,
  ) => { readonly newlyDraining: boolean; readonly draining: boolean; readonly bytes: number | null };
  readonly isDraining: () => boolean;
  readonly lastObservedBytes: () => number | null;
}

export function createCodexMemoryCeilingGuard(options?: {
  readonly ceilingBytes?: number;
  readonly sampleMinAgeMs?: number;
}): CodexMemoryCeilingGuard {
  const ceilingBytes = options?.ceilingBytes ?? CODEX_SHARED_SERVER_MEMORY_CEILING_BYTES;
  const sampleMinAgeMs = options?.sampleMinAgeMs ?? CODEX_MEMORY_SAMPLE_MIN_AGE_MS;
  let lastSampleAtMs = Number.NEGATIVE_INFINITY;
  let draining = false;
  let observedBytes: number | null = null;

  return {
    shouldSample: (nowMs) => !draining && nowMs - lastSampleAtMs >= sampleMinAgeMs,
    markSampleStarted: (nowMs) => {
      lastSampleAtMs = nowMs;
    },
    recordSample: (bytes, nowMs) => {
      lastSampleAtMs = nowMs;
      observedBytes = bytes;
      if (!draining && bytes !== null && bytes > ceilingBytes) {
        draining = true;
        return { newlyDraining: true, draining: true, bytes };
      }
      return { newlyDraining: false, draining, bytes };
    },
    isDraining: () => draining,
    lastObservedBytes: () => observedBytes,
  };
}

export interface SleepAwareFrameTracker {
  readonly noteFrame: () => void;
  readonly frameCount: () => number;
}

export function createSleepAwareFrameTracker(): SleepAwareFrameTracker {
  let frames = 0;
  return {
    noteFrame: () => {
      frames += 1;
    },
    frameCount: () => frames,
  };
}

export interface SleepAwareDeadlineTimeout {
  readonly activeElapsedMs: number;
  readonly silentMs: number;
  readonly pausedMs: number;
}

/**
 * Races `effect` against a sleep-aware deadline that pauses during OS suspend gaps and grants
 * extra headroom while the shared app-server is actively streaming frames for sibling threads.
 */
export function withSleepAwareDeadline<A, E, R, E2, R2>(
  effect: Effect.Effect<A, E, R>,
  options: {
    readonly tracker: SleepAwareFrameTracker;
    readonly silenceDeadlineMs?: number;
    readonly hardDeadlineMs?: number;
    readonly pollStepMs?: number;
    readonly sleepGapThresholdMs?: number;
    readonly readWallMs?: Effect.Effect<number>;
    readonly onTimeout: (detail: SleepAwareDeadlineTimeout) => Effect.Effect<never, E2, R2>;
  },
): Effect.Effect<A, E | E2, R | R2> {
  const silenceDeadlineMs = options.silenceDeadlineMs ?? CODEX_SLEEP_AWARE_SILENCE_DEADLINE_MS;
  const hardDeadlineMs = Math.max(
    silenceDeadlineMs,
    options.hardDeadlineMs ?? CODEX_SLEEP_AWARE_HARD_DEADLINE_MS,
  );
  const pollStepMs = Math.max(50, Math.min(options.pollStepMs ?? DEADLINE_POLL_STEP_MS, silenceDeadlineMs));
  const sleepGapThresholdMs = options.sleepGapThresholdMs ?? SYSTEM_SLEEP_GAP_THRESHOLD_MS;
  const readWallMs = options.readWallMs ?? Clock.currentTimeMillis;

  const deadlineWatcher = Effect.gen(function* () {
    let prevMs = yield* readWallMs;
    let lastFrameCount = options.tracker.frameCount();
    let activeElapsedMs = 0;
    let silentMs = 0;
    let pausedMs = 0;

    while (true) {
      yield* Effect.sleep(Duration.millis(pollStepMs));
      const nowMs = yield* readWallMs;
      const stepElapsed = Math.max(0, nowMs - prevMs);
      prevMs = nowMs;

      // OS suspend jumps wall clock far beyond the scheduled sleep interval; exclude that pause.
      let activeStep = stepElapsed;
      if (stepElapsed > pollStepMs + sleepGapThresholdMs) {
        pausedMs += stepElapsed - pollStepMs;
        activeStep = pollStepMs;
      }

      activeElapsedMs += activeStep;
      const currentFrames = options.tracker.frameCount();
      if (currentFrames !== lastFrameCount) {
        lastFrameCount = currentFrames;
        silentMs = 0;
      } else {
        silentMs += activeStep;
      }

      if (silentMs >= silenceDeadlineMs || activeElapsedMs >= hardDeadlineMs) {
        return yield* options.onTimeout({ activeElapsedMs, silentMs, pausedMs });
      }
    }
  });

  return Effect.scoped(
    Effect.gen(function* () {
      const workFiber = yield* Effect.forkScoped(effect);
      const timerFiber = yield* Effect.forkScoped(deadlineWatcher);
      return yield* Effect.raceFirst(Fiber.join(workFiber), Fiber.join(timerFiber));
    }),
  );
}
