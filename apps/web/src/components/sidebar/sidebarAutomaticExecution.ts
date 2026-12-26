import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  effectiveSnoozed,
  hasUnseenRunFailure,
} from "@t3tools/client-runtime/state/thread-settled";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import {
  hasUnseenCompletion,
  resolveSidebarThreadStatus,
  resolveThreadLastVisitedAt,
  sidebarActivity,
} from "../Sidebar.logic";
import { TEAM_IDLE_DECAY_MS, teamSeat, type ExecutionEntry } from "./sidebarExecutionRoles";

export interface SidebarAutomaticExecutionLink {
  readonly parentKey: string;
  readonly childKey: string;
  readonly createdAtMs: number;
  readonly kind: "subagent" | "launch" | "peer";
  /** Explicit hub hierarchy edges (`hub.parent` / `hub.lines`) bypass `sinceMs` and manual folder overrides. */
  readonly explicit?: boolean | undefined;
}

/** Root (0) -> branch coordinator (1) -> executor (2): 3 sidebar levels total. */
export const MAX_AUTOMATIC_EXECUTION_DEPTH = 2;

/** Walks `executionOwners` to the top-level ancestor key (cycle-safe), or undefined when unowned. */
export function rootExecutionOwner(
  key: string,
  executionOwners: ReadonlyMap<string, string>,
): string | undefined {
  let current = executionOwners.get(key);
  if (current === undefined) return undefined;
  const seen = new Set<string>([key]);
  while (true) {
    if (seen.has(current)) return current;
    seen.add(current);
    const parent = executionOwners.get(current);
    if (parent === undefined) return current;
    current = parent;
  }
}

/** Returns `[key, parent, grandparent, ...]` (cycle-safe) for route reveal and folder opening. */
export function executionAncestors(
  key: string,
  executionOwners: ReadonlyMap<string, string>,
): ReadonlySet<string> {
  const ancestors = new Set<string>([key]);
  let current = executionOwners.get(key);
  while (current !== undefined && !ancestors.has(current)) {
    ancestors.add(current);
    current = executionOwners.get(current);
  }
  return ancestors;
}

interface SidebarAutomaticExecutionInput {
  readonly links: readonly SidebarAutomaticExecutionLink[];
  readonly manualFolders: ReadonlyMap<string, readonly string[]>;
  readonly manuallyPlacedKeys: ReadonlySet<string>;
  readonly availableControllers: ReadonlySet<string>;
  readonly sinceMs: number | null;
  /** Top-level root hubs ignore implicit `launchedBy` parent edges so they anchor at depth 0. */
  readonly rootHubKeys?: ReadonlySet<string> | undefined;
}

export function groupSidebarAutomaticExecutions({
  links,
  manualFolders,
  manuallyPlacedKeys,
  availableControllers,
  sinceMs,
  rootHubKeys,
}: SidebarAutomaticExecutionInput): {
  readonly folders: ReadonlyMap<string, readonly string[]>;
  readonly automatic: ReadonlyMap<string, readonly SidebarAutomaticExecutionLink[]>;
} {
  const automatic = new Map<string, SidebarAutomaticExecutionLink[]>();
  const hasExplicit = links.some((link) => link.explicit === true);
  if (links.length === 0 || (!hasExplicit && (sinceMs === null || !Number.isFinite(sinceMs)))) {
    return { folders: manualFolders, automatic };
  }

  const manualChildren = new Set([...manualFolders.values()].flat());
  const byChild = new Map<string, SidebarAutomaticExecutionLink>();
  const conflicts = new Set<string>();
  for (const link of links) {
    const { parentKey, childKey, createdAtMs, explicit } = link;
    if (parentKey === childKey) continue;
    if (explicit !== true) {
      if (
        sinceMs === null ||
        !Number.isFinite(sinceMs) ||
        !Number.isFinite(createdAtMs) ||
        createdAtMs < sinceMs ||
        manualFolders.has(childKey) ||
        manualChildren.has(childKey) ||
        manuallyPlacedKeys.has(childKey) ||
        rootHubKeys?.has(childKey) === true
      ) {
        continue;
      }
    } else if (manualFolders.has(childKey) || manualChildren.has(childKey)) {
      continue;
    }
    const previous = byChild.get(childKey);
    if (previous === undefined) {
      byChild.set(childKey, link);
    } else if (explicit === true && previous.explicit !== true) {
      byChild.set(childKey, link);
      conflicts.delete(childKey);
    } else if (explicit !== true && previous.explicit === true) {
      continue;
    } else if (previous.parentKey !== parentKey) {
      // Unavailable owners can still contradict otherwise usable evidence.
      conflicts.add(childKey);
    }
  }

  const candidates = [...byChild.values()].filter(
    ({ parentKey, childKey }) =>
      !conflicts.has(childKey) &&
      availableControllers.has(parentKey) &&
      !manualChildren.has(parentKey),
  );
  const candidateParentByChild = new Map(
    candidates.map(({ childKey, parentKey }) => [childKey, parentKey] as const),
  );
  const depthCache = new Map<string, number>();
  const depthOf = (key: string, visiting = new Set<string>()): number => {
    const cached = depthCache.get(key);
    if (cached !== undefined) return cached;
    const parent = candidateParentByChild.get(key);
    if (parent === undefined) {
      depthCache.set(key, 0);
      return 0;
    }
    if (visiting.has(key)) return Number.POSITIVE_INFINITY;
    visiting.add(key);
    const parentDepth = depthOf(parent, visiting);
    visiting.delete(key);
    const depth = Number.isFinite(parentDepth) ? parentDepth + 1 : Number.POSITIVE_INFINITY;
    depthCache.set(key, depth);
    return depth;
  };
  candidates.sort(
    (left, right) =>
      left.createdAtMs - right.createdAtMs || left.childKey.localeCompare(right.childKey),
  );
  for (const link of candidates) {
    if (depthOf(link.childKey) > MAX_AUTOMATIC_EXECUTION_DEPTH) continue;
    const members = automatic.get(link.parentKey);
    if (members === undefined) automatic.set(link.parentKey, [link]);
    else members.push(link);
  }

  if (automatic.size === 0) return { folders: manualFolders, automatic };
  const folders = new Map(manualFolders);
  for (const [parentKey, members] of automatic) {
    folders.set(parentKey, [
      ...(manualFolders.get(parentKey) ?? []),
      ...members.map(({ childKey }) => childKey),
    ]);
  }
  return { folders, automatic };
}

export interface AutomaticExecutionPriorityContext {
  readonly links: readonly SidebarAutomaticExecutionLink[];
  readonly routeRowThreadKey: string | null;
  readonly routeAncestors: ReadonlySet<string>;
  readonly localVisits: Readonly<Record<string, string>>;
  readonly filedExecutionKeys: ReadonlySet<string>;
  readonly childControllerKeys: ReadonlySet<string>;
  readonly registeredHubKeys: ReadonlySet<string>;
  readonly nowMs?: number | undefined;
}

export interface DormantAutomaticExecutionInput extends AutomaticExecutionPriorityContext {
  readonly threads: readonly EnvironmentThreadShell[];
  readonly activeTeamKeys?: ReadonlySet<string> | undefined;
}

function threadKeyOf(thread: Pick<EnvironmentThreadShell, "environmentId" | "id">): string {
  return scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
}

function withResolvedLastVisit(
  thread: EnvironmentThreadShell,
  localVisits: Readonly<Record<string, string>>,
  threadKey = threadKeyOf(thread),
): EnvironmentThreadShell {
  const lastVisitedAt =
    resolveThreadLastVisitedAt(thread.lastVisitedAt, localVisits[threadKey]) ?? null;
  return lastVisitedAt === thread.lastVisitedAt ? thread : { ...thread, lastVisitedAt };
}

function isUnsettledFailure(thread: EnvironmentThreadShell, seen: EnvironmentThreadShell): boolean {
  if (thread.settledOverride === "settled") return false;
  if (thread.runtime?.status === "failed" || thread.runtime?.lastErrorClass === "usage_limit") {
    return true;
  }
  if (thread.latestRun?.status === "failed") {
    return hasUnseenRunFailure(seen) || thread.source.status === "failed";
  }
  return thread.source.status === "failed";
}

function isCompletedWithoutFailure(thread: EnvironmentThreadShell): boolean {
  if (
    thread.source.status === "failed" ||
    thread.latestRun?.status === "failed" ||
    thread.runtime?.status === "failed"
  ) {
    return false;
  }
  return thread.source.status === "completed" || thread.latestRun?.status === "completed";
}

/**
 * Classifies an execution folder child into `0` (attention/failure), `1` (active/waiting),
 * `2` (protected: selected, ancestor, pinned, unread, snoozed, explicit hub/branch, or filed),
 * or `3` (unprotected idle).
 */
export function automaticExecutionThreadPriority(
  thread: EnvironmentThreadShell,
  context: AutomaticExecutionPriorityContext,
): 0 | 1 | 2 | 3 {
  const threadKey = threadKeyOf(thread);
  const seen = withResolvedLastVisit(thread, context.localVisits, threadKey);
  const activity = sidebarActivity(thread, context.localVisits[threadKey]);
  if (activity === "attention" || isUnsettledFailure(thread, seen)) return 0;

  const status = resolveSidebarThreadStatus(thread);
  if (
    activity === "running" ||
    status === "working" ||
    status === "preparing" ||
    status === "waiting" ||
    thread.runtime?.status === "running"
  ) {
    return 1;
  }

  const nowIso = new Date(context.nowMs ?? Date.now()).toISOString();
  const isExplicitLink = context.links.some(
    (link) => link.childKey === threadKey && link.explicit === true,
  );
  if (
    threadKey === context.routeRowThreadKey ||
    context.routeAncestors.has(threadKey) ||
    thread.pinnedAt !== null ||
    hasUnseenCompletion(seen) ||
    effectiveSnoozed(thread, { now: nowIso }) ||
    isExplicitLink ||
    context.childControllerKeys.has(threadKey) ||
    context.registeredHubKeys.has(threadKey) ||
    context.filedExecutionKeys.has(threadKey)
  ) {
    return 2;
  }
  return 3;
}

/**
 * Identifies ordinary completed idle automatic execution children that should fold into
 * collapsible dormant history without mutating any session/seat state on the thread.
 */
export function selectDormantAutomaticExecutionKeys(
  input: DormantAutomaticExecutionInput,
): ReadonlySet<string> {
  const dormant = new Set<string>();
  if (input.links.length === 0 || input.threads.length === 0) return dormant;

  const linkByChild = new Map<string, SidebarAutomaticExecutionLink>();
  for (const link of input.links) {
    linkByChild.set(link.childKey, link);
  }
  const nowMs = input.nowMs ?? Date.now();

  for (const thread of input.threads) {
    const threadKey = threadKeyOf(thread);
    const link = linkByChild.get(threadKey);
    if (link === undefined) continue;
    if (automaticExecutionThreadPriority(thread, input) < 3) continue;

    if (link.kind === "subagent") {
      dormant.add(threadKey);
      continue;
    }

    if (!isCompletedWithoutFailure(thread)) continue;
    if (input.activeTeamKeys?.has(threadKey)) continue;

    // Preserve active reusable team seats within the 72h idle decay window unless
    // Team view already selected a newer seat representative in `activeTeamKeys`.
    const seat = teamSeat(thread);
    if (seat !== undefined) {
      const activityMs =
        Date.parse(resolveThreadActivityTimestamp(thread) ?? thread.createdAt) || 0;
      if (nowMs - activityMs <= TEAM_IDLE_DECAY_MS && input.activeTeamKeys === undefined) {
        continue;
      }
    }

    dormant.add(threadKey);
  }
  return dormant;
}

/**
 * Moves dormant automatic execution entries from `current` (or standalone `thread` rows) into
 * collapsible `history` without mutating any thread state.
 */
export function foldDormantAutomaticExecutions<T>(
  entries: readonly ExecutionEntry<T>[],
  options: {
    readonly dormantKeys: ReadonlySet<string>;
    readonly keyOf: (thread: T) => string;
    readonly updatedAt: (thread: T) => number;
    readonly manualOrder: boolean;
  },
): ExecutionEntry<T>[] {
  const { dormantKeys, keyOf, updatedAt, manualOrder } = options;
  if (dormantKeys.size === 0) return [...entries];

  const result: ExecutionEntry<T>[] = [];
  const looseDormant: T[] = [];
  for (const entry of entries) {
    if (entry.kind === "thread") {
      if (dormantKeys.has(keyOf(entry.thread))) looseDormant.push(entry.thread);
      else result.push(entry);
      continue;
    }
    const moved: T[] = [];
    const current = entry.current.filter((thread) => {
      if (dormantKeys.has(keyOf(thread))) {
        moved.push(thread);
        return false;
      }
      return true;
    });
    if (moved.length === 0) {
      result.push(entry);
      continue;
    }
    const history = [...entry.history, ...moved];
    if (!manualOrder) history.sort((a, b) => updatedAt(b) - updatedAt(a));
    result.push({ ...entry, current, history });
  }

  if (looseDormant.length > 0) {
    if (!manualOrder) looseDormant.sort((a, b) => updatedAt(b) - updatedAt(a));
    const existingTasksIndex = result.findLastIndex((entry) => entry.kind === "tasks");
    const existingTasks = existingTasksIndex >= 0 ? result[existingTasksIndex] : undefined;
    if (existingTasks?.kind === "tasks") {
      const history = [...existingTasks.history, ...looseDormant];
      if (!manualOrder) history.sort((a, b) => updatedAt(b) - updatedAt(a));
      result[existingTasksIndex] = { ...existingTasks, history };
    } else {
      result.push({ kind: "tasks", current: [], history: looseDormant });
    }
  }
  return result;
}

/**
 * Returns true when an otherwise idle plain controller should surface its execution folder entry
 * because a descendant needs attention, is active/waiting, is pinned, has unread output, or failed.
 */
export function hasVisibleExecutionDescendant(
  descendants: readonly EnvironmentThreadShell[],
  localVisits: Readonly<Record<string, string>>,
  nowMs = Date.now(),
): boolean {
  const nowIso = new Date(nowMs).toISOString();
  return descendants.some((thread) => {
    const threadKey = threadKeyOf(thread);
    const seen = withResolvedLastVisit(thread, localVisits, threadKey);
    const activity = sidebarActivity(thread, localVisits[threadKey]);
    const status = resolveSidebarThreadStatus(thread);
    return (
      activity === "attention" ||
      activity === "running" ||
      status === "working" ||
      status === "preparing" ||
      status === "waiting" ||
      thread.runtime?.status === "running" ||
      thread.pinnedAt !== null ||
      hasUnseenCompletion(seen) ||
      isUnsettledFailure(thread, seen) ||
      effectiveSnoozed(thread, { now: nowIso })
    );
  });
}
