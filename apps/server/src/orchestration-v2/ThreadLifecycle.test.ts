import { describe, expect, it } from "@effect/vitest";
import { classify, type Seat, stageNote } from "./LifecyclePolicy.ts";
import {
  clientRpcRequiredScopes,
  WS_METHODS,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
} from "@t3tools/contracts";
const day = 86400000;
const seat: Seat = {
  id: "mcp:launch:1",
  owner: "root",
  key: "role",
  created: 1,
  changed: 1,
  project: "p",
  completed: true,
  delivered: true,
  temporary: false,
  parallel: false,
  blocked: false,
  hub: false,
  busy: false,
  personal: false,
  archived: false,
  automatic: false,
  restored: false,
};
const next = { ...seat, id: "mcp:launch:2", created: 2, changed: 2 };
const check = (patch: Partial<Seat>, days = 8, others: Seat[] = []) =>
  classify([{ ...seat, ...patch }, ...others], days * day + 1).get(seat.id);
describe("maintenance", () => {
  it("sleeps warm seats without retiring them", () =>
    expect(check({}, 180)).toMatchObject({ state: "sleeping", reusable: true, eligible: false }));
  it("only retires replaced seats in the same scope after three days", () => {
    expect(check({}, 3, [next])).toMatchObject({ eligible: true, reason: "replaced" });
    expect(check({}, 2, [next])?.eligible).toBe(false);
    for (const p of [
      { owner: "other" },
      { key: "other" },
      { project: "other" },
      { temporary: true },
      { archived: true },
      { created: 1 },
      { changed: 1 },
      { blocked: true },
      { completed: false },
    ])
      expect(check({}, 4, [{ ...next, ...p }])?.eligible).toBe(false);
  });
  it("does not offer an older seat while its newer replacement is busy, protected, or still unconfirmed", () => {
    for (const patch of [
      { busy: true },
      { delivered: false },
      { blocked: true },
      { retired: true },
      { restored: true },
      { completed: false },
    ]) {
      expect(check({}, 7, [{ ...next, ...patch }])).toMatchObject({
        eligible: false,
        reusable: false,
      });
    }
    expect(check({}, 7, [{ ...next, temporary: true }])).toMatchObject({
      eligible: false,
      reusable: true,
    });
    expect(check({}, 7, [{ ...next, created: 1 }])).toMatchObject({
      eligible: false,
      reusable: false,
    });
    expect(check({ delivered: false }, 7)).toMatchObject({ eligible: false, reusable: true });
    expect(check({ retired: true })).toMatchObject({ eligible: false, reusable: false });
  });

  it("keeps a reusable overflow and ages isolated leaf tasks for seven days", () => {
    expect(check({ temporary: true }, 6)?.eligible).toBe(false);
    expect(check({ temporary: true }, 7)?.eligible).toBe(true);
    expect(check({ temporary: true, parallel: true }, 7)?.eligible).toBe(false);
  });
  it("never archives protected, unconfirmed, resumed or invalid work", () => {
    for (const patch of [
      { busy: true },
      { completed: false },
      { delivered: false },
      { blocked: true },
      { hub: true },
      { restored: true },
      { owner: null },
      { personal: true },
      { archived: true },
      { changed: NaN },
      { changed: 100 * day },
    ])
      expect(check({ temporary: true, ...patch })?.eligible).toBe(false);
  });
  it("distinguishes manual and automatic archives", () => {
    expect(check({ archived: true })?.reason).toBe("manual");
    expect(check({ archived: true, automatic: true })?.reason).toBe("automatic");
    expect(check({ personal: true, owner: null }, 31)).toMatchObject({
      reason: "suggestion",
      eligible: false,
    });
  });
  it("scopes maintenance separately from read access", () => {
    const scopes = (action: string) =>
      clientRpcRequiredScopes(WS_METHODS.serverThreadLifecycle, { action });
    expect(scopes("preview")).toEqual([AuthOrchestrationReadScope]);
    expect(scopes("restore")).toContain(AuthOrchestrationOperateScope);
    expect(scopes("configure")).toEqual(
      expect.arrayContaining([AuthSettingsWriteScope, AuthOrchestrationOperateScope]),
    );
  });
  it("makes bounded, labelled handoffs and carries unresolved work", () => {
    const note = stageNote(
      { title: "Test", threadId: "a", updatedAt: "2026", state: "active", reason: "busy" },
      ["a".repeat(9000), "latest user correction"],
      ["previous result" + "b".repeat(4000), "new result"],
      ["open"],
    );
    expect(note.length).toBeLessThan(5000);
    expect(note).toContain("open");
    expect(note).toContain("previous result");
    expect(note).toContain("latest user correction");
    expect(note).toContain("new result");
    expect(note).toContain("截断");
  });
});
