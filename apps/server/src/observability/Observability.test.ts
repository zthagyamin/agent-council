import { describe, expect, it } from "@effect/vitest";
import type { EffectTraceRecord } from "@t3tools/shared/observability";

import { shouldRecordServerTraceSpan } from "./Observability.ts";

function makeSpan(overrides: Partial<EffectTraceRecord>): EffectTraceRecord {
  return {
    type: "effect-span",
    name: "sqlite",
    kind: "internal",
    traceId: "trace-1",
    spanId: "span-1",
    sampled: true,
    startTimeUnixNano: "1000000",
    endTimeUnixNano: "2000000",
    durationMs: 1,
    attributes: {},
    events: [],
    links: [],
    exit: { _tag: "Success" },
    ...overrides,
  };
}

describe("shouldRecordServerTraceSpan", () => {
  it("drops fast successful high-frequency SQLite and stdout-split noise spans", () => {
    for (const name of [
      "sqlite",
      "sql.transaction",
      "BEGIN",
      "COMMIT",
      "SAVEPOINT",
      "RELEASE",
      "ServerSecretStore.get",
      "antigravityAuthSupport.splitStdoutLines",
      "antigravityAuthSupport.handleStdoutLine",
    ]) {
      expect(shouldRecordServerTraceSpan(makeSpan({ name, durationMs: 2 }))).toBe(false);
    }
  });

  it("retains slow noise spans, failed spans, spans with events, and normal application spans", () => {
    expect(shouldRecordServerTraceSpan(makeSpan({ name: "sqlite", durationMs: 25 }))).toBe(true);
    expect(
      shouldRecordServerTraceSpan(
        makeSpan({ name: "sqlite", durationMs: 1, exit: { _tag: "Failure", cause: "SQLITE_BUSY" } }),
      ),
    ).toBe(true);
    expect(
      shouldRecordServerTraceSpan(
        makeSpan({
          name: "COMMIT",
          durationMs: 1,
          events: [{ name: "warn", timeUnixNano: "1", attributes: {} }],
        }),
      ),
    ).toBe(true);
    expect(
      shouldRecordServerTraceSpan(
        makeSpan({ name: "orchestrationV2.EventSink.write", durationMs: 1 }),
      ),
    ).toBe(true);
  });
});
