// @effect-diagnostics nodeBuiltinImport:off - only node:perf_hooks exposes the event loop delay histogram, node:os the load average, and node:worker_threads the independent hang watchdog.
import * as NodeOS from "node:os";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeWorkerThreads from "node:worker_threads";

import type { ServerEventLoopStall } from "@t3tools/contracts";
import { RotatingFileSink, RotatingFileSinkError } from "@t3tools/shared/logging";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as Metrics from "./Metrics.ts";

// Subtract the histogram's timer resolution; this can undercount stalls by up to RESOLUTION_MS.
const RESOLUTION_MS = 1000;
const STALL_THRESHOLD_MS = 2000;
const SAMPLE_INTERVAL = "30 seconds";
const STALL_LOG_MAX_BYTES = 256 * 1024;
// Long enough that users felt it. Shorter stalls stay in the log only.
const NOTICEABLE_STALL_MS = 5000;
// Clients show what they get, so an old stall must not explain a new drop.
const NOTICEABLE_STALL_MAX_AGE_MS = 5 * 60_000;
const WATCHDOG_HEARTBEAT_INTERVAL_MS = 1000;
const WATCHDOG_CHECK_INTERVAL_MS = 1000;
const WATCHDOG_STALL_THRESHOLD_MS = 5000;
const WATCHDOG_HARD_HANG_THRESHOLD_MS = 15_000;
const WATCHDOG_SLEEP_GAP_MS = 3000;

// Inline worker source so bundled bin.mjs and tests run without external worker file resolution.
const hangWatchdogWorkerSource = `
const fs = require("node:fs");
const path = require("node:path");
const { parentPort, workerData } = require("node:worker_threads");

const shared = new Int32Array(workerData.heartbeatBuffer);
const checkMs = workerData.checkIntervalMs;
const stallThresholdMs = workerData.stallThresholdMs;
const hardHangThresholdMs = workerData.hardHangThresholdMs;
const sleepGapMs = workerData.sleepGapMs;
const filePath = workerData.filePath;
const maxBytes = workerData.maxBytes;
const parentPid = workerData.parentPid;

const appendRecord = (record) => {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    try {
      const st = fs.statSync(filePath);
      if (st.size >= maxBytes) {
        try { fs.renameSync(filePath, filePath + ".1"); } catch {}
      }
    } catch {}
    fs.appendFileSync(filePath, JSON.stringify(record) + "\\n", "utf8");
  } catch {}
};

let prevTickAt = Date.now();
let lastSeq = Atomics.load(shared, 0);
let staleMs = 0;
let stalled = false;
let hardHangReported = false;

const timer = setInterval(() => {
  const now = Date.now();
  const stepElapsed = Math.max(0, now - prevTickAt);
  prevTickAt = now;

  // If the watchdog worker itself woke up far past its tick interval, the OS suspended/slept.
  if (stepElapsed > checkMs + sleepGapMs) {
    lastSeq = Atomics.load(shared, 0);
    staleMs = 0;
    stalled = false;
    hardHangReported = false;
    return;
  }

  const seq = Atomics.load(shared, 0);
  if (seq !== lastSeq) {
    if (stalled) {
      appendRecord({
        time: new Date(now).toISOString(),
        source: "hang-watchdog",
        phase: "recovered",
        stalledMs: staleMs,
        pid: parentPid,
      });
    }
    lastSeq = seq;
    staleMs = 0;
    stalled = false;
    hardHangReported = false;
    return;
  }

  staleMs += stepElapsed;
  if (!stalled && staleMs >= stallThresholdMs) {
    stalled = true;
    appendRecord({
      time: new Date(now).toISOString(),
      source: "hang-watchdog",
      phase: "stalled",
      stalledMs: staleMs,
      pid: parentPid,
    });
  } else if (stalled && !hardHangReported && staleMs >= hardHangThresholdMs) {
    hardHangReported = true;
    appendRecord({
      time: new Date(now).toISOString(),
      source: "hang-watchdog",
      phase: "hard-hang",
      stalledMs: staleMs,
      pid: parentPid,
    });
  }
}, checkMs);
Atomics.store(shared, 1, 1);
parentPort?.postMessage({ type: "ready" });
`;

export interface HangWatchdogOptions {
  readonly filePath: string;
  readonly maxBytes: number;
  readonly heartbeatIntervalMs?: number;
  readonly checkIntervalMs?: number;
  readonly stallThresholdMs?: number;
  readonly hardHangThresholdMs?: number;
  readonly sleepGapMs?: number;
}

/**
 * Spawns an independent lightweight worker thread watching main-thread heartbeat updates via
 * SharedArrayBuffer so hard stalls or deadlocks leave an immediate on-disk record even if the
 * main thread never recovers to flush EventLoopMonitor.
 */
export const startHangWatchdog = (options: HangWatchdogOptions) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const heartbeatIntervalMs = options.heartbeatIntervalMs ?? WATCHDOG_HEARTBEAT_INTERVAL_MS;
      const checkIntervalMs = options.checkIntervalMs ?? WATCHDOG_CHECK_INTERVAL_MS;
      const stallThresholdMs = options.stallThresholdMs ?? WATCHDOG_STALL_THRESHOLD_MS;
      const hardHangThresholdMs = options.hardHangThresholdMs ?? WATCHDOG_HARD_HANG_THRESHOLD_MS;
      const sleepGapMs = options.sleepGapMs ?? WATCHDOG_SLEEP_GAP_MS;
      const heartbeatBuffer = new SharedArrayBuffer(16);
      const shared = new Int32Array(heartbeatBuffer);
      Atomics.store(shared, 0, 1);
      // @effect-diagnostics-next-line globalTimersInEffect:off - raw Node timer is required so the heartbeat tracks the real event loop independently of Effect's clock.
      const heartbeatTimer = setInterval(() => {
        Atomics.add(shared, 0, 1);
      }, heartbeatIntervalMs);
      heartbeatTimer.unref?.();
      try {
        const worker = new NodeWorkerThreads.Worker(hangWatchdogWorkerSource, {
          eval: true,
          workerData: {
            heartbeatBuffer,
            filePath: options.filePath,
            maxBytes: options.maxBytes,
            checkIntervalMs,
            stallThresholdMs,
            hardHangThresholdMs,
            sleepGapMs,
            parentPid: process.pid,
          },
          resourceLimits: {
            maxYoungGenerationSizeMb: 2,
            maxOldGenerationSizeMb: 32,
            codeRangeSizeMb: 16,
          },
        });
        const ready = new Promise<void>((resolve) => {
          worker.once("message", () => resolve());
          worker.once("error", () => resolve());
          worker.once("exit", () => resolve());
        });
        worker.unref();
        return { heartbeatTimer, worker, ready } as const;
      } catch {
        clearInterval(heartbeatTimer);
        return undefined;
      }
    }),
    (handle) =>
      handle === undefined
        ? Effect.void
        : Effect.promise(async () => {
            clearInterval(handle.heartbeatTimer);
            await handle.worker.terminate().catch(() => undefined);
          }),
  );

export class EventLoopMonitor extends Context.Reference<{
  /**
   * The latest stall of 5 s or more, if seen in the last 5 minutes. It samples
   * first, so a stall that ended just before a client reconnected is included.
   */
  readonly latestNoticeableStall: Effect.Effect<ServerEventLoopStall | undefined>;
}>("t3/observability/EventLoopMonitor", {
  defaultValue: () => ({ latestNoticeableStall: Effect.undefined }),
}) {}

/** Delay in ns, active time in ms, CPU in µs. */
export interface EventLoopReadings {
  readonly delayMaxNs: number;
  readonly activeMs: number;
  readonly utilization: number;
  readonly usage: Pick<
    NodeJS.ResourceUsage,
    | "userCPUTime"
    | "systemCPUTime"
    | "majorPageFault"
    | "minorPageFault"
    | "involuntaryContextSwitches"
  >;
  readonly rssBytes: number;
  readonly heapUsedBytes: number;
  /** Wall time the readings cover. */
  readonly elapsedMs: number;
  /** One-minute load average, undefined on Windows. */
  readonly loadAverage: number | undefined;
  readonly cpuCount: number;
}

// Node skips the first gap after a reset, so a stall right at a sample boundary can be missed.
const makeNodeSampler = Effect.gen(function* () {
  const histogram = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const histogram = NodePerfHooks.monitorEventLoopDelay({ resolution: RESOLUTION_MS });
      histogram.enable();
      return histogram;
    }),
    (histogram) => Effect.sync(() => histogram.disable()),
  );
  let elu = NodePerfHooks.performance.eventLoopUtilization();
  let usage = process.resourceUsage();
  let sampledAt = NodePerfHooks.performance.now();

  return Effect.sync(() => {
    const nextElu = NodePerfHooks.performance.eventLoopUtilization();
    const nextUsage = process.resourceUsage();
    const nextSampledAt = NodePerfHooks.performance.now();
    const memory = process.memoryUsage();
    const loop = NodePerfHooks.performance.eventLoopUtilization(nextElu, elu);
    const readings: EventLoopReadings = {
      delayMaxNs: histogram.max,
      activeMs: loop.active,
      utilization: loop.utilization,
      usage: {
        userCPUTime: nextUsage.userCPUTime - usage.userCPUTime,
        systemCPUTime: nextUsage.systemCPUTime - usage.systemCPUTime,
        majorPageFault: nextUsage.majorPageFault - usage.majorPageFault,
        minorPageFault: nextUsage.minorPageFault - usage.minorPageFault,
        involuntaryContextSwitches:
          nextUsage.involuntaryContextSwitches - usage.involuntaryContextSwitches,
      },
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      elapsedMs: nextSampledAt - sampledAt,
      // Windows has no load average and reports 0, which a running process never sees elsewhere.
      loadAverage: NodeOS.loadavg()[0] || undefined,
      cpuCount: NodeOS.availableParallelism(),
    };
    histogram.reset();
    elu = nextElu;
    usage = nextUsage;
    sampledAt = nextSampledAt;
    return readings;
  });
});

export const stallMs = ({ delayMaxNs, activeMs }: EventLoopReadings) => {
  const delayMs = Math.round(delayMaxNs / 1e6) - RESOLUTION_MS;
  // libuv clocks run during macOS/Windows sleep; idle poll time distinguishes it from stalls.
  if (delayMs <= STALL_THRESHOLD_MS || activeMs < delayMs) return undefined;
  return delayMs;
};

// Untraced: it runs inside every 30-second tick, which already has the monitor's own span.
const recordGauges = Effect.fnUntraced(function* (readings: EventLoopReadings) {
  const cpuMs = (readings.usage.userCPUTime + readings.usage.systemCPUTime) / 1000;
  yield* Metric.update(Metrics.serverResidentBytes, readings.rssBytes);
  yield* Metric.update(Metrics.serverHeapUsedBytes, readings.heapUsedBytes);
  yield* Metric.update(Metrics.serverEventLoopUtilization, readings.utilization);
  yield* Metric.update(
    Metrics.serverEventLoopDelayMax,
    Math.max(0, Math.round(readings.delayMaxNs / 1e6) - RESOLUTION_MS),
  );
  if (readings.elapsedMs > 0) {
    yield* Metric.update(Metrics.serverCpuUtilization, cpuMs / readings.elapsedMs);
  }
});

const encodeStallLine = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

export interface StallLogOptions {
  readonly filePath: string;
  readonly watchdogFilePath?: string;
  readonly maxBytes: number;
}

const layerWith = (
  makeSampler: Effect.Effect<Effect.Effect<EventLoopReadings>, never, Scope.Scope>,
  stallLog: StallLogOptions,
  options?: { readonly enableWatchdog?: boolean },
) =>
  Layer.effect(
    EventLoopMonitor,
    Effect.gen(function* () {
      const sample = yield* makeSampler;
      if (options?.enableWatchdog !== false) {
        yield* startHangWatchdog({
          filePath: stallLog.watchdogFilePath ?? stallLog.filePath,
          maxBytes: stallLog.maxBytes,
        });
      }
      // Clients sample on connect as well as the timer, and the sampler resets shared state.
      const sampling = yield* Semaphore.make(1);
      const warmedUp = yield* Ref.make(false);
      const latestNoticeableStall = yield* Ref.make<
        { readonly stall: ServerEventLoopStall; readonly detectedAtMs: number } | undefined
      >(undefined);
      const stallSink = yield* Effect.try({
        try: () =>
          new RotatingFileSink({
            filePath: stallLog.filePath,
            maxBytes: stallLog.maxBytes,
            maxFiles: 1,
            throwOnError: true,
          }),
        catch: (cause) =>
          new RotatingFileSinkError({
            operation: "initialize",
            filePath: stallLog.filePath,
            cause,
          }),
      }).pipe(
        Effect.catch(() =>
          Effect.logWarning("event loop stall log unavailable", {
            filePath: stallLog.filePath,
          }).pipe(Effect.as(undefined)),
        ),
      );
      const tick = Effect.gen(function* () {
        const readings = yield* sample;
        yield* recordGauges(readings);
        const delayMaxMs = stallMs(readings);
        if (delayMaxMs === undefined) return;
        const { utilization, usage, rssBytes, loadAverage, cpuCount } = readings;
        const now = yield* DateTime.now;
        const detectedAt = DateTime.formatIso(now);
        if (delayMaxMs >= NOTICEABLE_STALL_MS) {
          yield* Ref.set(latestNoticeableStall, {
            detectedAtMs: DateTime.toEpochMillis(now),
            stall: {
              detectedAt,
              durationMs: delayMaxMs,
              ...(loadAverage === undefined
                ? {}
                : { loadAverage: Math.round(loadAverage * 10) / 10 }),
              cpuCount,
            },
          });
        }
        const attributes = {
          delayMaxMs,
          utilization: Math.round(utilization * 100) / 100,
          cpuUserMs: Math.round(usage.userCPUTime / 1000),
          cpuSystemMs: Math.round(usage.systemCPUTime / 1000),
          majorPageFaults: usage.majorPageFault,
          minorPageFaults: usage.minorPageFault,
          involuntaryContextSwitches: usage.involuntaryContextSwitches,
          rssMb: Math.round(rssBytes / 1024 / 1024),
        };
        yield* Effect.logWarning(`event loop stalled for ${delayMaxMs} ms`).pipe(
          Effect.withSpan("server.eventLoop.stall", { root: true, level: "Warn", attributes }),
        );
        if (stallSink !== undefined) {
          yield* encodeStallLine({ time: detectedAt, ...attributes }).pipe(
            Effect.flatMap((line) =>
              Effect.try({
                try: () => stallSink.write(`${line}\n`),
                catch: (cause) =>
                  new RotatingFileSinkError({
                    operation: "write",
                    filePath: stallLog.filePath,
                    cause,
                  }),
              }),
            ),
            Effect.catch(() =>
              Effect.logWarning("event loop stall log write failed", {
                filePath: stallLog.filePath,
              }),
            ),
          );
        }
      }).pipe(sampling.withPermits(1));
      const wait = Effect.sleep(SAMPLE_INTERVAL);
      // The first sample includes migrations and bootstrap; skip expected startup stalls.
      yield* wait.pipe(
        Effect.andThen(sampling.withPermits(1)(sample)),
        Effect.andThen(Ref.set(warmedUp, true)),
        Effect.andThen(wait.pipe(Effect.andThen(tick), Effect.forever)),
        Effect.forkScoped,
      );

      return EventLoopMonitor.of({
        latestNoticeableStall: Effect.gen(function* () {
          if (yield* Ref.get(warmedUp)) yield* tick;
          const latest = yield* Ref.get(latestNoticeableStall);
          if (latest === undefined) return undefined;
          const ageMs = DateTime.toEpochMillis(yield* DateTime.now) - latest.detectedAtMs;
          return ageMs <= NOTICEABLE_STALL_MAX_AGE_MS ? latest.stall : undefined;
        }),
      });
    }),
  );

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const { serverTracePath } = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    return layerWith(makeNodeSampler, {
      filePath: path.join(path.dirname(serverTracePath), "event-loop-stalls.ndjson"),
      // Separate file avoids concurrent rotation races with RotatingFileSink's cached byte count.
      watchdogFilePath: path.join(path.dirname(serverTracePath), "hang-watchdog.ndjson"),
      maxBytes: STALL_LOG_MAX_BYTES,
    });
  }),
);
