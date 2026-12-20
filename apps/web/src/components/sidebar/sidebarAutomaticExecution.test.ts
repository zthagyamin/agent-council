import { describe, expect, it } from "vite-plus/test";
import {
  groupSidebarAutomaticExecutions,
  type SidebarAutomaticExecutionLink,
} from "./sidebarAutomaticExecution";

const enabledSince = 100;
const link = (
  parentKey: string,
  childKey: string,
  createdAtMs = enabledSince,
  kind: SidebarAutomaticExecutionLink["kind"] = "subagent",
): SidebarAutomaticExecutionLink => ({ parentKey, childKey, createdAtMs, kind });

function group(
  links: readonly SidebarAutomaticExecutionLink[],
  overrides: Partial<Parameters<typeof groupSidebarAutomaticExecutions>[0]> = {},
) {
  return groupSidebarAutomaticExecutions({
    links,
    manualFolders: new Map(),
    manuallyPlacedKeys: new Set(),
    availableControllers: new Set(["env:owner"]),
    sinceMs: enabledSince,
    ...overrides,
  });
}

describe("sidebar automatic executions", () => {
  it("appends eligible executions in stable order without changing the existing order", () => {
    const native = link("env:owner", "env:a");
    const launched = link("env:owner", "env:b", enabledSince, "launch");
    const peer = link("env:owner", "other:peer", enabledSince + 1, "peer");
    const manualFolders = new Map([["env:owner", ["env:seed-b", "env:seed-a"]]]);
    const result = group(
      [peer, launched, link("env:owner", "env:old", enabledSince - 1), native, native],
      { manualFolders },
    );

    expect(result.folders.get("env:owner")).toEqual([
      "env:seed-b",
      "env:seed-a",
      "env:a",
      "env:b",
      "other:peer",
    ]);
    expect(result.automatic.get("env:owner")).toEqual([native, launched, peer]);
    expect(manualFolders.get("env:owner")).toEqual(["env:seed-b", "env:seed-a"]);
  });

  it("lets explicit execution folders and manual sidebar placements win", () => {
    const manualFolders = new Map([
      ["env:owner", ["env:seed"]],
      ["env:preferred", ["env:manually-owned"]],
      ["env:empty", []],
    ]);
    const result = group(
      [
        link("env:owner", "env:seed"),
        link("env:owner", "env:manually-owned"),
        link("env:owner", "env:manually-moved"),
        link("env:owner", "env:preferred"),
        link("env:empty", "env:new"),
      ],
      {
        manualFolders,
        manuallyPlacedKeys: new Set(["env:manually-moved", "env:manually-owned"]),
        availableControllers: new Set(["env:owner", "env:preferred", "env:empty"]),
      },
    );

    expect([...result.folders]).toEqual([
      ["env:owner", ["env:seed"]],
      ["env:preferred", ["env:manually-owned"]],
      ["env:empty", ["env:new"]],
    ]);
    expect([...result.automatic]).toEqual([["env:empty", [link("env:empty", "env:new")]]]);
  });

  it("waits for an available controller and leaves conflicting or self links ungrouped", () => {
    const lateOwner = link("env:late-owner", "env:recovered");
    const links = [
      lateOwner,
      link("env:owner", "env:conflicted"),
      link("env:unavailable-owner", "env:conflicted"),
      link("env:owner", "env:owner"),
      link("env:owner", "env:unknown-date", Number.NaN),
    ];

    expect(group(links).folders.size).toBe(0);
    expect(
      group(links, {
        availableControllers: new Set(["env:owner", "env:late-owner"]),
      }).automatic,
    ).toEqual(new Map([["env:late-owner", [lateOwner]]]));
  });

  it("keeps automatic folders flat even when an execution launches further work", () => {
    const result = group(
      [
        link("env:worker", "env:nested"),
        link("env:owner", "env:worker"),
        link("env:manual-worker", "env:other-nested"),
        link("env:loop-a", "env:loop-b"),
        link("env:loop-b", "env:loop-a"),
      ],
      {
        manualFolders: new Map([["env:manual-controller", ["env:manual-worker"]]]),
        availableControllers: new Set([
          "env:owner",
          "env:worker",
          "env:manual-worker",
          "env:loop-a",
          "env:loop-b",
        ]),
      },
    );

    expect(result.folders).toEqual(
      new Map([
        ["env:manual-controller", ["env:manual-worker"]],
        ["env:owner", ["env:worker"]],
      ]),
    );
  });

  it("only uses explicit execution folders when automatic grouping is disabled", () => {
    const manualFolders = new Map([["env:owner", ["env:seed"]]]);
    const result = group([link("env:owner", "env:new")], { manualFolders, sinceMs: null });

    expect(result.folders).toBe(manualFolders);
    expect(result.automatic.size).toBe(0);
  });
});
