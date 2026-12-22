import { expect, it } from "vite-plus/test";

import {
  foldSidebarSubagents,
  groupSidebarExecutionRoles,
  looseIdleOverflow,
  sidebarExecutionRole,
  groupSidebarTasks,
  recurringTeam,
  teamSeat,
} from "./sidebarExecutionRoles";

const HOUR = 60 * 60 * 1000;
const NOW = 1_000 * HOUR;

type Peer = {
  key: string;
  source: {
    executionRole: string;
    advisory?: true;
    status: string;
    delivery?: {
      deliverable?: string;
      workstream?: string;
      isolated?: true;
      blind?: true;
      experimentLane?: "prediction" | "scoring" | "analysis";
    };
  };
  providerInstanceId: string;
  modelSelection: { model: string; options?: readonly { id: string; value: unknown }[] };
  worktreePath: string | null;
  branch?: string;
  hoursAgo: number;
  priority: number;
};

const peer = (key: string, role: string, model: string, extra: Partial<Peer> = {}): Peer => ({
  key,
  source: { executionRole: role, status: "completed", delivery: { deliverable: key } },
  providerInstanceId: model.startsWith("claude")
    ? "claudeAgent"
    : model.startsWith("gemini")
      ? "antigravity"
      : "codex",
  modelSelection: { model },
  worktreePath: null,
  hoursAgo: 1,
  priority: 3,
  ...extra,
});

const teamOf = (rows: readonly Peer[]) =>
  recurringTeam(rows, {
    keyOf: (x) => x.key,
    updatedAt: (x) => NOW - x.hoursAgo * HOUR,
    seatOf: teamSeat,
    available: (x) => x.source.status === "completed" || x.priority < 3,
    isActive: (x) => x.priority < 3,
    nowMs: NOW,
  });

const sidebarView = (rows: readonly Peer[]) => {
  const team = teamOf(rows);
  const keyOf = (x: Peer) => x.key;
  const updatedAt = (x: Peer) => NOW - x.hoursAgo * HOUR;
  const priority = (x: Peer) => x.priority;
  const deliverableOf = (x: Peer) => {
    const d = x.source.delivery;
    return d?.isolated ? "isolated:" + d.deliverable : d?.deliverable;
  };
  const roles = groupSidebarExecutionRoles({
    threads: rows,
    automatic: rows.map((x) => ({ childKey: x.key, createdAtMs: updatedAt(x) })),
    keyOf,
    roleOf: (x) => sidebarExecutionRole(x.source),
    deliverableOf,
    keepVisible: (x) => priority(x) < 3 || !!team?.has(x.key),
  });
  const entries = groupSidebarTasks(roles, {
    threads: rows,
    keyOf,
    deliverableOf,
    priority,
    updatedAt,
    team,
    manualOrder: false,
  });
  const current = entries.flatMap((e) => (e.kind === "thread" ? [e.thread] : e.current));
  const history = entries.flatMap((e) => (e.kind === "thread" ? [] : e.history));
  return { team, current: current.map(keyOf), history: history.map(keyOf) };
};

it("keeps prediction and scoring seats visible even with a common study workstream", () => {
  const seats = (["prediction", "scoring"] as const).map((experimentLane) =>
    peer(experimentLane, "experiment", "gpt-6.3-astra", {
      source: {
        executionRole: "experiment",
        status: "completed",
        delivery: { experimentLane, workstream: "study", deliverable: experimentLane },
      },
    }),
  );
  expect(teamOf(seats)).toEqual(new Set(["prediction", "scoring"]));
});

it("converges a 24-member multi-workstream roster to bounded role seats without losing threads", () => {
  const ws = (workstream: string, deliverable: string) => ({
    source: {
      executionRole: "",
      status: "completed",
      delivery: { workstream, deliverable },
    },
  });
  const withRole = (p: Peer, role: string, workstream: string, deliverable: string): Peer => {
    const base = ws(workstream, deliverable).source;
    return { ...p, source: { ...base, executionRole: role } };
  };
  const rows: Peer[] = [
    ["exp-bench", "bench", "bench-main", "gpt-6.3-astra"],
    ["exp-adm-1", "bench-routing-a", "bench-routing-w1", "gpt-6.3-astra"],
    ["exp-adm-2", "bench-routing-b", "bench-routing-w2", "gpt-6.4-astra"],
    ["exp-sep-1", "bench-indexing-a", "bench-indexing-w3", "gpt-6.3-astra"],
    ["exp-sep-2", "bench-indexing-b", "bench-indexing-w4", "gpt-6.4-astra"],
    ["exp-pur", "bench-caching-a", "bench-caching-w5", "gpt-6.4-astra"],
    ["exp-r1-1", "bench", "bench-w01-replay", "gpt-6.3-astra"],
    ["exp-r1-2", "bench", "bench-w02-controls", "gpt-6.4-astra"],
  ]
    .map(([key, workstream, deliverable, model], i) =>
      withRole(
        peer(key!, "experiment", model!, {
          hoursAgo: 1 + i,
          modelSelection: {
            model: model!,
            ...(i % 2 ? { options: [{ id: "reasoningEffort", value: "high" }] } : {}),
          },
          branch: "b" + i,
        }),
        "experiment",
        workstream!,
        deliverable!,
      ),
    )
    .concat(
      (
        [
          ["methods", "gemini-3-pro"],
          ["statistics", "gpt-6.3-astra"],
          ["paper", "claude-opus-5-5"],
        ] as const
      ).flatMap(([role, model], r) =>
        [0, 1, 2].map((i) =>
          withRole(
            peer(`${role}-${i}`, role, model, { hoursAgo: 2 + r + i * 5 }),
            role,
            i ? `bench-caching-${i}` : "bench",
            `bench-${role}-w${10 + i}`,
          ),
        ),
      ),
    )
    .concat(
      [
        peer("rev-claude-1", "reviewer", "claude-opus-5-5", { hoursAgo: 9 }),
        peer("rev-claude-2", "reviewer", "claude-opus-6", { hoursAgo: 3 }),
        peer("rev-codex-1", "reviewer", "gpt-6.3-astra", { hoursAgo: 8 }),
        peer("rev-codex-2", "reviewer", "gpt-6.4-astra", { hoursAgo: 4 }),
      ],
      [
        peer("fresh-iso-1", "experiment", "gpt-6.4-astra", {
          hoursAgo: 0.5,
          source: {
            executionRole: "experiment",
            status: "completed",
            delivery: { deliverable: "bench-iso-w1", isolated: true },
          },
        }),
        peer("fresh-iso-2", "experiment", "gpt-6.4-astra", {
          hoursAgo: 0.6,
          source: {
            executionRole: "experiment",
            status: "completed",
            delivery: { deliverable: "bench-iso-w2", isolated: true },
          },
        }),
        peer("blind-rev", "reviewer", "claude-opus-6", {
          hoursAgo: 0.2,
          source: {
            executionRole: "reviewer",
            status: "completed",
            delivery: { deliverable: "bench-blind-w1", blind: true },
          },
        }),
      ],
    );
  expect(rows).toHaveLength(24);
  const snapshot = structuredClone(rows);
  const view = sidebarView(rows);
  expect([...view.team!].sort()).toEqual([
    "exp-bench",
    "methods-0",
    "paper-0",
    "rev-claude-2",
    "rev-codex-2",
    "statistics-0",
  ]);
  expect(view.current.length).toBeLessThanOrEqual(7);
  expect(view.current.toSorted()).toEqual([...view.team!].sort());
  expect([...view.current, ...view.history].sort()).toEqual(rows.map((x) => x.key).sort());
  expect(new Set([...view.current, ...view.history]).size).toBe(24);
  expect(rows).toEqual(snapshot);
});

it("keeps one seat across model upgrades and option jitter", () => {
  const upgrade = [
    peer("astra-63", "experiment", "gpt-6.3-astra", { hoursAgo: 10 }),
    peer("astra-64", "experiment", "gpt-6.4-astra", { hoursAgo: 2 }),
  ];
  const view = sidebarView(upgrade);
  expect([...view.team!]).toEqual(["astra-64"]);
  expect(view.current).toEqual(["astra-64"]);
  expect(view.history).toEqual(["astra-63"]);

  const jitter = [
    peer("high", "engineering", "gpt-6.4-sol", {
      hoursAgo: 5,
      modelSelection: {
        model: "gpt-6.4-sol",
        options: [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: false },
        ],
      },
    }),
    peer("bare", "engineering", "gpt-6.4-sol", {
      hoursAgo: 1,
      modelSelection: { model: "gpt-6.4-sol", options: [] },
    }),
  ];
  expect([...teamOf(jitter)!]).toEqual(["bare"]);
});

it("splits reviewers by model family and merges upgrades within a family", () => {
  const split = [
    peer("claude", "reviewer", "claude-opus-5-5", { hoursAgo: 3 }),
    peer("codex", "reviewer", "gpt-6.3-astra", { hoursAgo: 2 }),
  ];
  expect([...teamOf(split)!].sort()).toEqual(["claude", "codex"]);
  const merged = [
    peer("opus-55", "reviewer", "claude-opus-5-5", { hoursAgo: 3 }),
    peer("opus-6", "reviewer", "claude-opus-6", { hoursAgo: 2 }),
  ];
  expect([...teamOf(merged)!]).toEqual(["opus-6"]);
  const otherCheckout = [
    peer("main", "backend", "gpt-6.3-astra"),
    peer("tree", "backend", "gpt-6.3-astra", { worktreePath: "/w/tree" }),
  ];
  expect([...teamOf(otherCheckout)!].sort()).toEqual(["main", "tree"]);
});

it("decays idle seats after 72 hours for display only and never folds active members", () => {
  const rows = [
    peer("fresh", "experiment", "gpt-6.4-astra", { hoursAgo: 71 }),
    peer("stale", "methods", "gemini-3-pro", { hoursAgo: 73 }),
    peer("running", "paper", "claude-opus-6", { hoursAgo: 200, priority: 1 }),
    peer("approval", "statistics", "gpt-6.4-astra", { hoursAgo: 200, priority: 0 }),
    peer("open", "backend", "gpt-6.4-astra", { hoursAgo: 200, priority: 2 }),
  ];
  const snapshot = structuredClone(rows);
  const view = sidebarView(rows);
  expect([...view.team!].sort()).toEqual(["approval", "fresh", "open", "running"]);
  expect(view.current).toEqual(["approval", "running", "open", "fresh"]);
  expect(view.history).toEqual(["stale"]);
  expect(rows).toEqual(snapshot);
  expect(sidebarView([peer("only", "methods", "gemini-3-pro", { hoursAgo: 100 })])).toEqual({
    team: new Set(),
    current: [],
    history: ["only"],
  });
});

it("seats advisors without a deliverable when marked advisory, keeps legacy untagged threads out of team mode, and keeps isolated/blind work off the roster", () => {
  const advisor = peer("advisor", "research", "gemini-4-neon", {
    source: {
      executionRole: "research",
      advisory: true,
      status: "completed",
    },
  });
  expect(teamSeat(advisor)).toBeDefined();
  const legacyNoDelivery = peer("legacy", "methods", "gemini-4-carbon", {
    source: { executionRole: "methods", status: "completed" },
  });
  expect(teamSeat(legacyNoDelivery)).toBeUndefined();
  const iso = peer("iso", "experiment", "gpt-6.4-astra", {
    source: {
      executionRole: "experiment",
      status: "completed",
      delivery: { deliverable: "x", isolated: true },
    },
  });
  const blind = peer("blind", "reviewer", "claude-opus-6", {
    source: {
      executionRole: "reviewer",
      status: "completed",
      delivery: { deliverable: "y", blind: true },
    },
  });
  expect(teamSeat(iso)).toBeUndefined();
  expect(teamSeat(blind)).toBeUndefined();
  expect(teamSeat(peer("untagged", "unknown-role", "gpt-6.4-astra"))).toBeUndefined();
  expect(sidebarView([advisor, iso, blind])).toMatchObject({
    current: ["advisor"],
    history: ["iso", "blind"],
  });
  const runningBlind = { ...blind, priority: 1 };
  expect(sidebarView([advisor, runningBlind]).current).toEqual(["blind", "advisor"]);
});

it("does not revive an older generation when the newest seat holder is retired", () => {
  const rows = [
    peer("old", "experiment", "gpt-6.3-astra", { hoursAgo: 10 }),
    peer("taken-over", "experiment", "gpt-6.4-astra", {
      hoursAgo: 1,
      source: {
        executionRole: "experiment",
        status: "interrupted",
        delivery: { deliverable: "taken-over" },
      },
    }),
  ];
  expect(teamOf(rows)).toEqual(new Set());
});

it("protects active and selected sessions beyond the recent limit and honors manual positions", () => {
  const threads = ["a", "manual", "b", "c", "d", "e", "busy", "open", "question"];
  const entries = groupSidebarExecutionRoles({
    threads,
    automatic: threads
      .filter((t) => t !== "manual")
      .map((childKey, createdAtMs) => ({ childKey, createdAtMs })),
    keyOf: (t) => t,
    roleOf: () => "backend",
    deliverableOf: (t) => t,
    keepVisible: () => false,
  });
  const result = groupSidebarTasks(entries, {
    threads,
    keyOf: (t) => t,
    deliverableOf: (t) => t,
    priority: (t) => (t === "question" ? 0 : t === "busy" ? 1 : t === "open" ? 2 : 3),
    updatedAt: (t) => threads.length - threads.indexOf(t),
    manualOrder: true,
  });
  expect(result).toEqual([
    { kind: "tasks", current: ["a"], history: [] },
    { kind: "thread", thread: "manual" },
    { kind: "tasks", current: ["b", "c", "busy", "open", "question"], history: ["d", "e"] },
  ]);
});

it("keeps related work together, raises blocked work and folds older generations once", () => {
  const rows = ["a", "b", "b-old", "c", "b-review", "d", "e", "f", "manual"];
  const entries = groupSidebarExecutionRoles({
    threads: rows,
    automatic: rows.slice(0, -1).map((childKey, i) => ({ childKey, createdAtMs: 20 - i })),
    keyOf: (t) => t,
    roleOf: (t) => (t === "b-review" ? "paper" : "engineering"),
    deliverableOf: (t) => t.split("-")[0],
    keepVisible: () => false,
  });
  const tasks = groupSidebarTasks(entries, {
    threads: rows,
    keyOf: (t) => t,
    deliverableOf: (t) => t.split("-")[0],
    priority: (t) => (t === "b-review" ? 0 : t === "c" ? 1 : 3),
    updatedAt: (t) => rows.length - rows.indexOf(t),
    manualOrder: false,
  });
  expect(tasks).toEqual([
    { kind: "tasks", current: ["b", "b-review", "c", "a", "d", "e"], history: ["b-old", "f"] },
    { kind: "thread", thread: "manual" },
  ]);
});

it("preserves the latest session per deliverable and marks the research owner separately", () => {
  expect(sidebarExecutionRole({ executionRole: "experiment" })).toBe("experiment");
  const threads = ["search-v1", "audio-v1", "search-v2", "legacy"];
  const entries = groupSidebarExecutionRoles({
    threads,
    automatic: threads.map((childKey, createdAtMs) => ({ childKey, createdAtMs })),
    keyOf: (t) => t,
    roleOf: () => "engineering",
    deliverableOf: (t) => (t === "legacy" ? undefined : t.split("-")[0]),
    keepVisible: () => false,
  });
  expect(entries).toEqual([
    {
      kind: "role",
      role: "engineering",
      current: ["audio-v1", "search-v2", "legacy"],
      history: ["search-v1"],
    },
  ]);
});

it("groups only confirmed role-bearing children in fixed role order", () => {
  const threads = [
    { key: "paper", source: { executionRole: "paper" } },
    { key: "manual", source: { executionRole: "methods" } },
    { key: "engineering", source: { executionRole: "engineering" } },
    { key: "methods", source: { executionRole: "methods" } },
    { key: "statistics", source: { executionRole: "statistics" } },
    { key: "untagged", source: {}, title: "Methods researcher" },
  ];
  const entries = groupSidebarExecutionRoles({
    threads,
    automatic: threads
      .filter(({ key }) => key !== "manual")
      .map(({ key }, createdAtMs) => ({
        childKey: key,
        createdAtMs,
      })),
    keyOf: (thread) => thread.key,
    roleOf: (thread) => sidebarExecutionRole(thread.source),
    keepVisible: () => false,
  });
  expect(entries.map((entry) => (entry.kind === "role" ? entry.role : entry.thread.key))).toEqual([
    "methods",
    "manual",
    "statistics",
    "paper",
    "engineering",
    "untagged",
  ]);
});

it("keeps the newest generation and protected rows visible in their supplied order", () => {
  const threads = ["latest", "history-second", "route", "history-first", "running", "attention"];
  const entries = groupSidebarExecutionRoles({
    threads,
    automatic: [
      { childKey: "latest", createdAtMs: 60 },
      { childKey: "route", createdAtMs: 50 },
      { childKey: "running", createdAtMs: 40 },
      { childKey: "attention", createdAtMs: 30 },
      { childKey: "history-first", createdAtMs: 20 },
      { childKey: "history-second", createdAtMs: 10 },
    ],
    keyOf: (key) => key,
    roleOf: () => "methods",
    keepVisible: (key) => key === "route" || key === "running" || key === "attention",
  });
  expect(entries).toEqual([
    {
      kind: "role",
      role: "methods",
      current: ["latest", "route", "running", "attention"],
      history: ["history-second", "history-first"],
    },
  ]);
});

it("folds idle native subagents into history in team and task views while keeping active and manual rows visible", () => {
  const backend = peer("backend-seat", "backend", "gpt-6.3-astra", { hoursAgo: 1 });
  const reviewer = peer("reviewer-seat", "reviewer", "gpt-6.3-astra", { hoursAgo: 2 });
  const subRunning = peer("sub-running", "", "gemini-4-neon", {
    source: { executionRole: "", status: "running" },
    priority: 1,
    hoursAgo: 1,
  });
  const subIdleNew = peer("sub-idle-new", "", "gemini-4-neon", {
    source: { executionRole: "", status: "completed" },
    hoursAgo: 2,
  });
  const subIdleOld = peer("sub-idle-old", "", "gemini-4-neon", {
    source: { executionRole: "", status: "completed" },
    hoursAgo: 6,
  });
  const manual = peer("manual-pin", "", "gpt-6.3-astra", {
    source: { executionRole: "", status: "completed" },
    hoursAgo: 10,
  });
  const rows = [backend, reviewer, subRunning, subIdleOld, subIdleNew, manual];
  const subagents = new Set(["sub-running", "sub-idle-old", "sub-idle-new"]);
  const team = teamOf(rows);
  const keyOf = (x: Peer) => x.key;
  const updatedAt = (x: Peer) => NOW - x.hoursAgo * HOUR;
  const priority = (x: Peer) => x.priority;
  const deliverableOf = (x: Peer) => x.source.delivery?.deliverable;
  const roles = groupSidebarExecutionRoles({
    threads: rows,
    automatic: rows
      .filter((x) => x.key !== "manual-pin")
      .map((x) => ({
        childKey: x.key,
        createdAtMs: updatedAt(x),
      })),
    keyOf,
    roleOf: (x) => sidebarExecutionRole(x.source),
    deliverableOf,
    keepVisible: (x) => priority(x) < 3 || !!team?.has(x.key),
  });

  const teamEntries = groupSidebarTasks(roles, {
    threads: rows,
    keyOf,
    deliverableOf,
    priority,
    updatedAt,
    team,
    subagents,
    manualOrder: false,
  });
  expect(
    teamEntries.map((entry) =>
      entry.kind === "thread"
        ? { kind: "thread", key: entry.thread.key }
        : {
            kind: entry.kind,
            team: entry.kind === "tasks" ? entry.team : undefined,
            current: entry.current.map(keyOf),
            history: entry.history.map(keyOf),
          },
    ),
  ).toEqual([
    {
      kind: "tasks",
      team: true,
      current: ["sub-running", "backend-seat", "reviewer-seat"],
      history: ["sub-idle-new", "sub-idle-old"],
    },
    { kind: "thread", key: "manual-pin" },
  ]);

  const peerExtras = [
    peer("peer-a", "engineering", "gpt-6.3-astra", { hoursAgo: 3 }),
    peer("peer-b", "planning", "gemini-4-neon", { hoursAgo: 4 }),
    peer("peer-c", "research", "gemini-4-neon", { hoursAgo: 5 }),
  ];
  const taskRows = [...peerExtras, subIdleNew, subIdleOld, manual];
  const taskRoles = groupSidebarExecutionRoles({
    threads: taskRows,
    automatic: taskRows
      .filter((x) => x.key !== "manual-pin")
      .map((x) => ({ childKey: x.key, createdAtMs: updatedAt(x) })),
    keyOf,
    roleOf: (x) => sidebarExecutionRole(x.source),
    deliverableOf,
    keepVisible: () => false,
  });
  const taskEntries = groupSidebarTasks(taskRoles, {
    threads: taskRows,
    keyOf,
    deliverableOf,
    priority,
    updatedAt,
    subagents: new Set(["sub-idle-new", "sub-idle-old"]),
    manualOrder: false,
  });
  expect(
    taskEntries.flatMap((entry) => (entry.kind === "thread" ? [] : entry.current.map(keyOf))),
  ).toEqual(["peer-a", "peer-b", "peer-c"]);
  expect(
    taskEntries.flatMap((entry) => (entry.kind === "thread" ? [] : entry.history.map(keyOf))),
  ).toEqual(["sub-idle-new", "sub-idle-old"]);
});

it("handles subagent-only folders and legacy Roles view with foldSidebarSubagents", () => {
  const running = peer("sub-run", "", "gemini-4-neon", {
    source: { executionRole: "", status: "running" },
    priority: 1,
    hoursAgo: 1,
  });
  const idleNew = peer("sub-1", "", "gemini-4-neon", { hoursAgo: 2 });
  const idleOld = peer("sub-2", "", "gemini-4-neon", { hoursAgo: 5 });
  const manual = peer("manual", "", "gpt-6.3-astra", { hoursAgo: 6 });
  const rows = [running, idleOld, idleNew, manual];
  const subagents = new Set(["sub-run", "sub-1", "sub-2"]);
  const keyOf = (x: Peer) => x.key;
  const updatedAt = (x: Peer) => NOW - x.hoursAgo * HOUR;
  const priority = (x: Peer) => x.priority;
  const baseEntries = groupSidebarExecutionRoles({
    threads: rows,
    automatic: rows
      .filter((x) => x.key !== "manual")
      .map((x) => ({ childKey: x.key, createdAtMs: updatedAt(x) })),
    keyOf,
    roleOf: (x) => sidebarExecutionRole(x.source),
    keepVisible: (x) => priority(x) < 3,
  });

  const subagentOnly = groupSidebarTasks(baseEntries, {
    threads: rows,
    keyOf,
    deliverableOf: () => undefined,
    priority,
    updatedAt,
    subagents,
    manualOrder: false,
  });
  expect(
    subagentOnly.map((entry) =>
      entry.kind === "thread"
        ? { kind: "thread", key: entry.thread.key }
        : {
            kind: entry.kind,
            current: entry.current.map(keyOf),
            history: entry.history.map(keyOf),
          },
    ),
  ).toEqual([
    { kind: "tasks", current: ["sub-run"], history: ["sub-1", "sub-2"] },
    { kind: "thread", key: "manual" },
  ]);

  const rolePeer = peer("role-peer", "methods", "gemini-4-neon", { hoursAgo: 1 });
  const mixed = groupSidebarExecutionRoles({
    threads: [rolePeer, running, idleOld, idleNew, manual],
    automatic: [rolePeer, running, idleOld, idleNew].map((x) => ({
      childKey: x.key,
      createdAtMs: updatedAt(x),
    })),
    keyOf,
    roleOf: (x) => sidebarExecutionRole(x.source),
    keepVisible: (x) => priority(x) < 3,
  });
  const folded = foldSidebarSubagents(mixed, { keyOf, priority, updatedAt, subagents });
  expect(
    folded.map((entry) =>
      entry.kind === "role"
        ? { kind: "role", role: entry.role, current: entry.current.map(keyOf) }
        : entry.kind === "thread"
          ? { kind: "thread", key: entry.thread.key }
          : {
              kind: "tasks",
              current: entry.current.map(keyOf),
              history: entry.history.map(keyOf),
            },
    ),
  ).toEqual([
    { kind: "role", role: "methods", current: ["role-peer"] },
    { kind: "thread", key: "sub-run" },
    { kind: "thread", key: "manual" },
    { kind: "tasks", current: [], history: ["sub-1", "sub-2"] },
  ]);
});

it("folds only the idle excess of 100 roleless rows and honors a hand-sorted top", () => {
  const rows = Array.from({ length: 100 }, (_, i) => ({ key: "t" + i, updated: i }));
  const protectedKeys = new Set(["t1", "t2"]);
  const visible = (manualOrder: boolean, threads = rows) => {
    const overflow = looseIdleOverflow(threads, {
      keyOf: (row) => row.key,
      isLoose: () => true,
      keepVisible: (row) => protectedKeys.has(row.key),
      updatedAt: (row) => row.updated,
      manualOrder,
    });
    return threads.filter((row) => !overflow.has(row.key)).map((row) => row.key);
  };
  const recent = ["t95", "t96", "t97", "t98", "t99"];
  expect(visible(false)).toEqual(["t1", "t2", ...recent]);
  expect(visible(true)).toEqual(["t0", "t1", "t2", "t3", "t4", "t5", "t6", ...recent]);
  expect(visible(false, rows.slice(0, 7))).toHaveLength(7);
});
