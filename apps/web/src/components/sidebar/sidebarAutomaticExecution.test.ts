import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { makeThreadFixture } from "../../test-fixtures";
import {
  automaticExecutionThreadPriority,
  executionAncestors,
  foldDormantAutomaticExecutions,
  groupSidebarAutomaticExecutions,
  hasVisibleExecutionDescendant,
  rootExecutionOwner,
  selectDormantAutomaticExecutionKeys,
  type SidebarAutomaticExecutionLink,
} from "./sidebarAutomaticExecution";
import {
  groupSidebarExecutionRoles,
  groupSidebarTasks,
  recurringTeam,
  sidebarExecutionRole,
  TEAM_IDLE_DECAY_MS,
  teamSeat,
} from "./sidebarExecutionRoles";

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

  it("supports up to three automatic levels (root -> branch -> executor) and rejects deeper chains or cycles", () => {
    const result = group(
      [
        link("env:worker", "env:nested"),
        link("env:nested", "env:too-deep"),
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
          "env:nested",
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
        ["env:worker", ["env:nested"]],
      ]),
    );
    const owners = new Map([
      ["env:worker", "env:owner"],
      ["env:nested", "env:worker"],
    ]);
    expect(rootExecutionOwner("env:nested", owners)).toBe("env:owner");
    expect(rootExecutionOwner("env:worker", owners)).toBe("env:owner");
    expect(rootExecutionOwner("env:owner", owners)).toBeUndefined();
    expect([...executionAncestors("env:nested", owners)]).toEqual([
      "env:nested",
      "env:worker",
      "env:owner",
    ]);
  });

  it("only uses explicit execution folders when automatic grouping is disabled, except explicit hub tree links", () => {
    const manualFolders = new Map([["env:owner", ["env:seed"]]]);
    const result = group([link("env:owner", "env:new")], { manualFolders, sinceMs: null });

    expect(result.folders).toBe(manualFolders);
    expect(result.automatic.size).toBe(0);

    // Explicit hub parent/lines links bypass sinceMs and manuallyPlacedKeys (V4 R5 fix).
    const explicitAdopted: SidebarAutomaticExecutionLink = {
      parentKey: "env:root-hub",
      childKey: "env:old-line",
      createdAtMs: enabledSince - 10_000,
      kind: "launch",
      explicit: true,
    };
    const explicitResult = group(
      [
        explicitAdopted,
        link("env:other-chat", "env:root-hub", enabledSince, "launch"),
        link("env:old-line", "env:leaf", enabledSince, "peer"),
      ],
      {
        sinceMs: enabledSince,
        manuallyPlacedKeys: new Set(["env:old-line"]),
        availableControllers: new Set(["env:other-chat", "env:root-hub", "env:old-line"]),
        rootHubKeys: new Set(["env:root-hub"]),
      },
    );
    // Root hub stays at depth 0 (ignores implicit launchedBy from env:other-chat),
    // adopted old line nests under root-hub despite older timestamp & manual placement,
    // and leaf nests under old-line at depth 2.
    expect(explicitResult.folders).toEqual(
      new Map([
        ["env:root-hub", ["env:old-line"]],
        ["env:old-line", ["env:leaf"]],
      ]),
    );
  });
});

describe("dormant automatic execution folding and auto-wake", () => {
  const environmentId = EnvironmentId.make("local");
  const projectId = ProjectId.make("proj");
  const NOW_MS = Date.parse("2026-12-25T06:00:00.000Z");
  const RECENT_ISO = new Date(NOW_MS - 60_000).toISOString();
  const STALE_ISO = new Date(NOW_MS - TEAM_IDLE_DECAY_MS - 60_000).toISOString();

  const keyOf = (thread: EnvironmentThreadShell) =>
    scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));

  const makeShell = (
    id: string,
    overrides: Parameters<typeof makeThreadFixture>[0] & {
      readonly sourceOverrides?: Partial<EnvironmentThreadShell["source"]>;
    } = {},
  ): EnvironmentThreadShell => {
    const { sourceOverrides, ...rest } = overrides;
    const base = makeThreadFixture({
      environmentId,
      projectId,
      id: ThreadId.make(id),
      title: id,
      createdAt: RECENT_ISO,
      updatedAt: RECENT_ISO,
      ...rest,
    });
    return {
      ...base,
      createdAt: rest.createdAt ?? RECENT_ISO,
      updatedAt: rest.updatedAt ?? RECENT_ISO,
      source: {
        ...base.source,
        ...sourceOverrides,
      },
    };
  };

  it("folds ordinary completed idle automatic sessions into history without mutating session state and preserves reusable seats", () => {
    const owner = makeShell("owner");
    const ordinaryLaunch = makeShell("ordinary-launch", {
      sourceOverrides: { status: "completed", launchedByThreadId: owner.id },
    });
    const ordinaryPeer = makeShell("ordinary-peer", {
      delegatedFrom: { environmentId, threadId: owner.id, title: owner.title },
      sourceOverrides: { status: "completed" },
    });
    const isolatedRole = makeShell("isolated-role", {
      sourceOverrides: {
        status: "completed",
        launchedByThreadId: owner.id,
        executionRole: "implementation",
        delivery: {
          role: "implementation",
          deliverable: "iso-1",
          revision: MessageId.make("rev-iso"),
          label: "Isolated task",
          isolated: true,
        },
      },
    });
    const unseatedRole = makeShell("unseated-role", {
      sourceOverrides: {
        status: "completed",
        launchedByThreadId: owner.id,
        executionRole: "research",
      },
    });
    const reusableSeat = makeShell("reusable-seat", {
      sourceOverrides: {
        status: "completed",
        launchedByThreadId: owner.id,
        executionRole: "backend",
        delivery: {
          role: "backend",
          deliverable: "api-1",
          revision: MessageId.make("rev-api"),
          label: "Backend seat",
        },
      },
    });
    const staleSeat = makeShell("stale-seat", {
      createdAt: STALE_ISO,
      updatedAt: STALE_ISO,
      sourceOverrides: {
        status: "completed",
        launchedByThreadId: owner.id,
        executionRole: "methods",
        delivery: {
          role: "methods",
          deliverable: "old-methods",
          revision: MessageId.make("rev-methods"),
          label: "Stale methods",
        },
      },
    });
    const subagentDone = makeShell("subagent-done", {
      lineage: {
        rootThreadId: owner.id,
        parentThreadId: owner.id,
        relationshipToParent: "subagent",
      },
      sourceOverrides: { status: "completed" },
    });
    const freshIdleLaunch = makeShell("fresh-idle-launch", {
      sourceOverrides: { status: "idle", launchedByThreadId: owner.id },
    });

    const children = [
      ordinaryLaunch,
      ordinaryPeer,
      isolatedRole,
      unseatedRole,
      reusableSeat,
      staleSeat,
      subagentDone,
      freshIdleLaunch,
    ];
    const links: SidebarAutomaticExecutionLink[] = [
      {
        parentKey: keyOf(owner),
        childKey: keyOf(ordinaryLaunch),
        createdAtMs: NOW_MS - 10,
        kind: "launch",
      },
      {
        parentKey: keyOf(owner),
        childKey: keyOf(ordinaryPeer),
        createdAtMs: NOW_MS - 20,
        kind: "peer",
      },
      {
        parentKey: keyOf(owner),
        childKey: keyOf(isolatedRole),
        createdAtMs: NOW_MS - 30,
        kind: "launch",
      },
      {
        parentKey: keyOf(owner),
        childKey: keyOf(unseatedRole),
        createdAtMs: NOW_MS - 40,
        kind: "launch",
      },
      {
        parentKey: keyOf(owner),
        childKey: keyOf(reusableSeat),
        createdAtMs: NOW_MS - 50,
        kind: "launch",
      },
      {
        parentKey: keyOf(owner),
        childKey: keyOf(staleSeat),
        createdAtMs: NOW_MS - TEAM_IDLE_DECAY_MS - 60_000,
        kind: "launch",
      },
      {
        parentKey: keyOf(owner),
        childKey: keyOf(subagentDone),
        createdAtMs: NOW_MS - 60,
        kind: "subagent",
      },
      {
        parentKey: keyOf(owner),
        childKey: keyOf(freshIdleLaunch),
        createdAtMs: NOW_MS - 70,
        kind: "launch",
      },
    ];
    const snapshot = structuredClone(children);

    const activeTeamKeys = recurringTeam(children, {
      keyOf,
      updatedAt: (t) => Date.parse(t.updatedAt),
      seatOf: teamSeat,
      available: (t) => t.source.status === "completed",
      nowMs: NOW_MS,
    });
    expect(activeTeamKeys).toEqual(new Set([keyOf(reusableSeat)]));

    const dormant = selectDormantAutomaticExecutionKeys({
      threads: children,
      links,
      routeRowThreadKey: null,
      routeAncestors: new Set(),
      localVisits: {},
      filedExecutionKeys: new Set(),
      childControllerKeys: new Set(),
      registeredHubKeys: new Set(),
      activeTeamKeys,
      nowMs: NOW_MS,
    });

    expect(dormant).toEqual(
      new Set([
        keyOf(ordinaryLaunch),
        keyOf(ordinaryPeer),
        keyOf(isolatedRole),
        keyOf(unseatedRole),
        keyOf(staleSeat),
        keyOf(subagentDone),
      ]),
    );
    expect(children).toEqual(snapshot);

    // Verify end-to-end integration with role/task selectors in both Team and Tasks views.
    const priority = (thread: EnvironmentThreadShell) =>
      automaticExecutionThreadPriority(thread, {
        links,
        routeRowThreadKey: null,
        routeAncestors: new Set(),
        localVisits: {},
        filedExecutionKeys: new Set(),
        childControllerKeys: new Set(),
        registeredHubKeys: new Set(),
        nowMs: NOW_MS,
      });
    const roles = groupSidebarExecutionRoles({
      threads: children,
      automatic: links,
      keyOf,
      roleOf: (t) => sidebarExecutionRole(t.source),
      deliverableOf: (t) => t.source.delivery?.deliverable,
      keepVisible: (t) => priority(t) < 3 || !!activeTeamKeys?.has(keyOf(t)),
    });
    const taskEntries = foldDormantAutomaticExecutions(
      groupSidebarTasks(roles, {
        threads: children,
        keyOf,
        deliverableOf: (t) => t.source.delivery?.deliverable,
        priority,
        updatedAt: (t) => Date.parse(t.updatedAt),
        subagents: dormant,
        manualOrder: false,
      }),
      {
        dormantKeys: dormant,
        keyOf,
        updatedAt: (t) => Date.parse(t.updatedAt),
        manualOrder: false,
      },
    );

    const currentIds = taskEntries.flatMap((e) =>
      (e.kind === "thread" ? [e.thread] : e.current).map((t) => t.id),
    );
    const historyIds = taskEntries.flatMap((e) =>
      e.kind === "thread" ? [] : e.history.map((t) => t.id),
    );
    expect(currentIds.sort()).toEqual(["fresh-idle-launch", "reusable-seat"]);
    expect(historyIds.sort()).toEqual([
      "isolated-role",
      "ordinary-launch",
      "ordinary-peer",
      "stale-seat",
      "subagent-done",
      "unseated-role",
    ]);
    // Display entry stays quiet when only dormant/idle descendants exist on a plain controller.
    expect(hasVisibleExecutionDescendant([ordinaryLaunch, subagentDone], {}, NOW_MS)).toBe(false);
  });

  it("wakes a dormant session automatically when a new task arrives or attention is needed", () => {
    const owner = makeShell("owner");
    const sleeping = makeShell("worker-1", {
      sourceOverrides: { status: "completed", launchedByThreadId: owner.id },
    });
    const links: SidebarAutomaticExecutionLink[] = [
      {
        parentKey: keyOf(owner),
        childKey: keyOf(sleeping),
        createdAtMs: NOW_MS - 1000,
        kind: "launch",
      },
    ];

    expect(
      selectDormantAutomaticExecutionKeys({
        threads: [sleeping],
        links,
        routeRowThreadKey: null,
        routeAncestors: new Set(),
        localVisits: {},
        filedExecutionKeys: new Set(),
        childControllerKeys: new Set(),
        registeredHubKeys: new Set(),
        nowMs: NOW_MS,
      }),
    ).toEqual(new Set([keyOf(sleeping)]));

    const wokenRunning = {
      ...sleeping,
      runtime: {
        status: "running" as const,
        activeRunId: RunId.make("run-2"),
        providerInstanceId: sleeping.providerInstanceId,
        providerName: "Codex",
        lastError: null,
        updatedAt: RECENT_ISO,
      },
    };
    expect(
      selectDormantAutomaticExecutionKeys({
        threads: [wokenRunning],
        links,
        routeRowThreadKey: null,
        routeAncestors: new Set(),
        localVisits: {},
        filedExecutionKeys: new Set(),
        childControllerKeys: new Set(),
        registeredHubKeys: new Set(),
        nowMs: NOW_MS,
      }).size,
    ).toBe(0);
    expect(hasVisibleExecutionDescendant([wokenRunning], {}, NOW_MS)).toBe(true);

    const wokenBackgroundWait = {
      ...sleeping,
      pendingBackgroundTasks: [
        { id: "bg-1", kind: "command", status: "running", description: "build" },
      ] as unknown as EnvironmentThreadShell["pendingBackgroundTasks"],
      runtime: {
        status: "idle" as const,
        activeRunId: null,
        providerInstanceId: sleeping.providerInstanceId,
        providerName: "Codex",
        lastError: null,
        updatedAt: RECENT_ISO,
      },
    };
    expect(
      selectDormantAutomaticExecutionKeys({
        threads: [wokenBackgroundWait],
        links,
        routeRowThreadKey: null,
        routeAncestors: new Set(),
        localVisits: {},
        filedExecutionKeys: new Set(),
        childControllerKeys: new Set(),
        registeredHubKeys: new Set(),
        nowMs: NOW_MS,
      }).size,
    ).toBe(0);
    expect(hasVisibleExecutionDescendant([wokenBackgroundWait], {}, NOW_MS)).toBe(true);
  });

  it("protects selected, pinned, unread, pending, failed, manual, and 3-level hub/attached lines", () => {
    const owner = makeShell("owner");
    const selected = makeShell("selected", {
      sourceOverrides: { status: "completed", launchedByThreadId: owner.id },
    });
    const pinned = makeShell("pinned", {
      pinnedAt: RECENT_ISO,
      sourceOverrides: { status: "completed", launchedByThreadId: owner.id },
    });
    const unreadPeer = makeShell("unread-peer", {
      delegatedFrom: { environmentId, threadId: owner.id, title: owner.title },
      lastVisitedAt: new Date(NOW_MS - 120_000).toISOString(),
      latestRun: {
        runId: RunId.make("run-unread"),
        status: "completed",
        requestedAt: RECENT_ISO,
        startedAt: RECENT_ISO,
        completedAt: RECENT_ISO,
        assistantMessageId: MessageId.make("m-unread"),
      },
      sourceOverrides: { status: "completed" },
    });
    const failed = makeShell("failed", {
      sourceOverrides: { status: "failed", launchedByThreadId: owner.id },
    });
    const pendingApproval = makeShell("pending-approval", {
      hasPendingApprovals: true,
      sourceOverrides: { status: "completed", launchedByThreadId: owner.id },
    });
    const manualChild = makeShell("manual-child", {
      sourceOverrides: { status: "completed" },
    });
    const filedChild = makeShell("filed-child", {
      sourceOverrides: { status: "completed", launchedByThreadId: owner.id },
    });
    const branchController = makeShell("branch-controller", {
      sourceOverrides: { status: "completed", launchedByThreadId: owner.id },
    });
    const attachedHubLine = makeShell("attached-hub-line", {
      sourceOverrides: { status: "completed" },
    });
    const registeredHub = makeShell("registered-hub", {
      sourceOverrides: { status: "completed", launchedByThreadId: owner.id },
    });

    const threads = [
      selected,
      pinned,
      unreadPeer,
      failed,
      pendingApproval,
      manualChild,
      filedChild,
      branchController,
      attachedHubLine,
      registeredHub,
    ];
    const links: SidebarAutomaticExecutionLink[] = [
      { parentKey: keyOf(owner), childKey: keyOf(selected), createdAtMs: NOW_MS, kind: "launch" },
      { parentKey: keyOf(owner), childKey: keyOf(pinned), createdAtMs: NOW_MS, kind: "subagent" },
      { parentKey: keyOf(owner), childKey: keyOf(unreadPeer), createdAtMs: NOW_MS, kind: "peer" },
      { parentKey: keyOf(owner), childKey: keyOf(failed), createdAtMs: NOW_MS, kind: "launch" },
      {
        parentKey: keyOf(owner),
        childKey: keyOf(pendingApproval),
        createdAtMs: NOW_MS,
        kind: "launch",
      },
      // manualChild is intentionally NOT in links (comes from manualFolders).
      { parentKey: keyOf(owner), childKey: keyOf(filedChild), createdAtMs: NOW_MS, kind: "launch" },
      {
        parentKey: keyOf(owner),
        childKey: keyOf(branchController),
        createdAtMs: NOW_MS,
        kind: "launch",
      },
      {
        parentKey: keyOf(owner),
        childKey: keyOf(attachedHubLine),
        createdAtMs: NOW_MS,
        kind: "launch",
        explicit: true,
      },
      {
        parentKey: keyOf(owner),
        childKey: keyOf(registeredHub),
        createdAtMs: NOW_MS,
        kind: "launch",
      },
    ];

    const dormant = selectDormantAutomaticExecutionKeys({
      threads,
      links,
      routeRowThreadKey: keyOf(selected),
      routeAncestors: new Set([keyOf(selected), keyOf(branchController)]),
      localVisits: {},
      filedExecutionKeys: new Set([keyOf(filedChild)]),
      childControllerKeys: new Set([keyOf(branchController)]),
      registeredHubKeys: new Set([keyOf(registeredHub)]),
      nowMs: NOW_MS,
    });

    expect(dormant.size).toBe(0);
    expect(hasVisibleExecutionDescendant([pinned], {}, NOW_MS)).toBe(true);
    expect(hasVisibleExecutionDescendant([unreadPeer], {}, NOW_MS)).toBe(true);
    expect(hasVisibleExecutionDescendant([failed], {}, NOW_MS)).toBe(true);
    expect(hasVisibleExecutionDescendant([pendingApproval], {}, NOW_MS)).toBe(true);
  });
});
