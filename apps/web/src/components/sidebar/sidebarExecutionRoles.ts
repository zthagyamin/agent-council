import { peerModelFamily } from "@t3tools/contracts";

const roleOrder = [
  "experiment",
  "methods",
  "analysis",
  "statistics",
  "paper",
  "engineering",
  "planning",
  "backend",
  "product",
  "implementation",
  "research",
  "architecture",
  "reviewer",
  "review",
  "test",
  "design",
] as const;

export type SidebarExecutionRole = (typeof roleOrder)[number];

export const TEAM_IDLE_DECAY_MS = 72 * 60 * 60 * 1000;

// Match server seats, including independent experiment lanes and reviewer families.
export function teamSeat(thread: {
  readonly source: object & {
    readonly advisory?: true;
    readonly delivery?:
      | { readonly isolated?: true; readonly blind?: true; readonly experimentLane?: string }
      | undefined;
  };
  readonly providerInstanceId: string;
  readonly modelSelection: { readonly model: string };
  readonly worktreePath: string | null;
}): string | undefined {
  const role = sidebarExecutionRole(thread.source);
  const delivery = thread.source.delivery;
  if (
    !role ||
    (!delivery && thread.source.advisory !== true) ||
    delivery?.isolated ||
    delivery?.blind
  )
    return undefined;
  const family =
    role === "reviewer"
      ? peerModelFamily(thread.providerInstanceId, thread.modelSelection.model)
      : "";
  return JSON.stringify([role, family, thread.worktreePath ?? "", delivery?.experimentLane ?? ""]);
}

// Pick a representative before checking availability: a failed replacement must not
// silently bring an older worker back onto the roster. Decay is display-only.
export function recurringTeam<T>(
  threads: readonly T[],
  options: {
    keyOf: (thread: T) => string;
    updatedAt: (thread: T) => number;
    seatOf: (thread: T) => string | undefined;
    available: (thread: T) => boolean;
    isActive?: (thread: T) => boolean;
    nowMs?: number;
    idleDecayMs?: number;
  },
): ReadonlySet<string> | undefined {
  const { keyOf, updatedAt, isActive = () => false } = options;
  const nowMs = options.nowMs ?? Date.now();
  const idleDecayMs = options.idleDecayMs ?? TEAM_IDLE_DECAY_MS;
  const members = new Map<string, T>();
  for (const thread of threads) {
    const seat = options.seatOf(thread);
    if (seat === undefined) continue;
    const prior = members.get(seat);
    if (
      !prior ||
      updatedAt(thread) > updatedAt(prior) ||
      (updatedAt(thread) === updatedAt(prior) && keyOf(thread) > keyOf(prior))
    )
      members.set(seat, thread);
  }
  if (!members.size) return undefined;
  return new Set(
    [...members.values()]
      .filter(
        (thread) =>
          options.available(thread) &&
          (isActive(thread) || nowMs - updatedAt(thread) <= idleDecayMs),
      )
      .map(keyOf),
  );
}

export function sidebarExecutionRole(source: object): SidebarExecutionRole | undefined {
  const role = "executionRole" in source ? source.executionRole : undefined;
  return roleOrder.find((candidate) => candidate === role);
}

export type SidebarExecutionRoleEntry<T> =
  | { readonly kind: "thread"; readonly thread: T }
  | {
      readonly kind: "role";
      readonly role: SidebarExecutionRole;
      readonly current: readonly T[];
      readonly history: readonly T[];
    };

export type ExecutionEntry<T> =
  | SidebarExecutionRoleEntry<T>
  | {
      readonly kind: "tasks";
      readonly team?: true;
      readonly current: readonly T[];
      readonly history: readonly T[];
    };

export function groupSidebarTasks<T>(
  entries: readonly SidebarExecutionRoleEntry<T>[],
  options: {
    threads: readonly T[];
    keyOf: (thread: T) => string;
    deliverableOf: (thread: T) => string | undefined;
    priority: (thread: T) => number;
    updatedAt: (thread: T) => number;
    manualOrder: boolean;
    team?: ReadonlySet<string> | undefined;
    subagents?: ReadonlySet<string> | undefined;
  },
): ExecutionEntry<T>[] {
  const { keyOf, deliverableOf, priority, updatedAt, threads, manualOrder, subagents } = options;
  const manual = new Set<string>();
  type Task = { priority: number; updated: number; members: T[] };
  const tasks = new Map<string, Task>();
  const advisors = new Set<SidebarExecutionRole>([
    "methods",
    "statistics",
    "paper",
    "review",
    "research",
    "reviewer",
  ]);
  const executionOrder = (entry: SidebarExecutionRoleEntry<T>) =>
    entry.kind === "role" && advisors.has(entry.role) ? 1 : 0;
  for (const entry of entries.toSorted((a, b) => executionOrder(a) - executionOrder(b))) {
    if (entry.kind === "thread") {
      const key = keyOf(entry.thread);
      if (!subagents?.has(key)) {
        manual.add(key);
        continue;
      }
      // Native provider subagents are ephemeral helpers: keep active/attention/open ones
      // visible, and fold idle/completed ones directly into collapsible history so they
      // neither bloat the Team roster nor crowd out peer tasks.
      if (priority(entry.thread) === 3) continue;
      tasks.set("subagent:" + key, {
        priority: priority(entry.thread),
        updated: updatedAt(entry.thread) || 0,
        members: [entry.thread],
      });
      continue;
    }
    for (const thread of entry.current) {
      if (options.team && !options.team.has(keyOf(thread)) && priority(thread) === 3) continue;
      // Unkeyed work has no evidence of sharing an outcome with another row.
      const id = deliverableOf(thread);
      const key = id === undefined ? "thread:" + keyOf(thread) : "delivery:" + id;
      const task = tasks.get(key) ?? { priority: 3, updated: 0, members: [] };
      task.priority = Math.min(task.priority, priority(thread));
      task.updated = Math.max(task.updated, updatedAt(thread) || 0);
      task.members.push(thread);
      tasks.set(key, task);
    }
  }
  if (!tasks.size && !options.team && !subagents?.size) return [...entries];
  const recent = [...tasks.values()].sort(
    (a, b) => a.priority - b.priority || b.updated - a.updated,
  );
  let idle = 0;
  const current = recent
    .filter((task) => options.team !== undefined || task.priority < 3 || idle++ < 3)
    .flatMap((task) => task.members);
  const selected = new Set(current.map(keyOf));
  const history = threads.filter(
    (thread) => !manual.has(keyOf(thread)) && !selected.has(keyOf(thread)),
  );
  if (!manualOrder) history.sort((a, b) => updatedAt(b) - updatedAt(a));
  const ordered = manualOrder ? threads.filter((thread) => selected.has(keyOf(thread))) : current;
  const result: ExecutionEntry<T>[] = [];
  let cursor = 0;
  let batch: T[] = [];
  // Preserve manual rows in position, even when interleaved with automatic members.
  for (const thread of threads) {
    if (manual.has(keyOf(thread))) {
      if (batch.length) result.push({ kind: "tasks", current: batch, history: [] });
      batch = [];
      result.push({ kind: "thread", thread });
    } else if (selected.has(keyOf(thread))) {
      batch.push(ordered[cursor++]!);
    }
  }
  if (batch.length || (!selected.size && history.length))
    result.push({ kind: "tasks", current: batch, history });
  else if (history.length) {
    const index = result.findLastIndex((row) => row.kind === "tasks");
    const last = result[index];
    if (last?.kind === "tasks") result[index] = { ...last, history };
  }
  return options.team
    ? result.map((row) => (row.kind === "tasks" ? { ...row, team: true as const } : row))
    : result;
}

export const LOOSE_IDLE_PREVIEW_COUNT = 5;

// Rows without a role seat (older launches, hand-filed or configured members) have no newer
// generation to replace them, so a long-lived controller would list every one it ever ran.
export function looseIdleOverflow<T>(
  threads: readonly T[],
  options: {
    keyOf: (thread: T) => string;
    isLoose: (thread: T) => boolean;
    keepVisible: (thread: T) => boolean;
    updatedAt: (thread: T) => number;
    manualOrder: boolean;
  },
): ReadonlySet<string> {
  const { keyOf, isLoose, keepVisible, updatedAt, manualOrder } = options;
  const idle = threads.filter((thread) => isLoose(thread) && !keepVisible(thread));
  if (idle.length <= LOOSE_IDLE_PREVIEW_COUNT) return new Set();
  const overflow = new Set(idle.map(keyOf));
  const recent = idle.toSorted((a, b) => updatedAt(b) - updatedAt(a));
  // A hand-sorted list keeps its top rows, and fresh results still surface.
  for (const thread of [
    ...recent.slice(0, LOOSE_IDLE_PREVIEW_COUNT),
    ...(manualOrder ? idle.slice(0, LOOSE_IDLE_PREVIEW_COUNT) : []),
  ])
    overflow.delete(keyOf(thread));
  return overflow;
}

export function foldSidebarSubagents<T>(
  entries: readonly SidebarExecutionRoleEntry<T>[],
  options: {
    keyOf: (thread: T) => string;
    priority: (thread: T) => number;
    updatedAt: (thread: T) => number;
    subagents: ReadonlySet<string>;
    manualOrder?: boolean;
  },
): ExecutionEntry<T>[] {
  if (!options.subagents.size) return [...entries];
  const kept: ExecutionEntry<T>[] = [];
  const history: T[] = [];
  for (const entry of entries) {
    if (
      entry.kind === "thread" &&
      options.subagents.has(options.keyOf(entry.thread)) &&
      options.priority(entry.thread) === 3
    ) {
      history.push(entry.thread);
      continue;
    }
    kept.push(entry);
  }
  if (!history.length) return kept;
  if (!options.manualOrder) history.sort((a, b) => options.updatedAt(b) - options.updatedAt(a));
  return [...kept, { kind: "tasks", current: [], history }];
}

export function groupSidebarExecutionRoles<T>({
  threads,
  automatic,
  keyOf,
  roleOf,
  deliverableOf,
  keepVisible,
}: {
  readonly threads: readonly T[];
  readonly automatic: readonly { readonly childKey: string; readonly createdAtMs: number }[];
  readonly keyOf: (thread: T) => string;
  readonly roleOf: (thread: T) => SidebarExecutionRole | undefined;
  readonly deliverableOf?: (thread: T) => string | undefined;
  readonly keepVisible: (thread: T) => boolean;
}): SidebarExecutionRoleEntry<T>[] {
  const automaticByKey = new Map(automatic.map((link) => [link.childKey, link.createdAtMs]));
  const members = new Map<SidebarExecutionRole, { thread: T; key: string; createdAt: number }[]>();
  const slots = threads.flatMap((thread): (SidebarExecutionRoleEntry<T> | null)[] => {
    const key = keyOf(thread);
    const createdAt = automaticByKey.get(key);
    const role = roleOf(thread);
    if (role === undefined || createdAt === undefined) return [{ kind: "thread", thread }];
    const member = { thread, key, createdAt };
    const group = members.get(role);
    if (group !== undefined) {
      group.push(member);
      return [];
    }
    members.set(role, [member]);
    return [null];
  });
  const groups = roleOrder.flatMap((role): SidebarExecutionRoleEntry<T>[] => {
    const group = members.get(role);
    if (group === undefined) return [];
    const latest = new Map<string | undefined, (typeof group)[number]>();
    for (const member of group) {
      const key = deliverableOf?.(member.thread);
      const prior = latest.get(key);
      if (
        !prior ||
        member.createdAt > prior.createdAt ||
        (member.createdAt === prior.createdAt && member.key > prior.key)
      )
        latest.set(key, member);
    }
    const current: T[] = [];
    const history: T[] = [];
    for (const member of group) {
      (member === latest.get(deliverableOf?.(member.thread)) || keepVisible(member.thread)
        ? current
        : history
      ).push(member.thread);
    }
    return [{ kind: "role", role, current, history }];
  });
  const entries: SidebarExecutionRoleEntry<T>[] = [];
  let nextRole = 0;
  for (const slot of slots) {
    if (slot !== null) entries.push(slot);
    else {
      const group = groups[nextRole++];
      if (group !== undefined) entries.push(group);
    }
  }
  return entries;
}
