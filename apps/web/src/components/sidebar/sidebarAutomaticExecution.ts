export interface SidebarAutomaticExecutionLink {
  readonly parentKey: string;
  readonly childKey: string;
  readonly createdAtMs: number;
  readonly kind: "subagent" | "launch" | "peer";
}

interface SidebarAutomaticExecutionInput {
  readonly links: readonly SidebarAutomaticExecutionLink[];
  readonly manualFolders: ReadonlyMap<string, readonly string[]>;
  readonly manuallyPlacedKeys: ReadonlySet<string>;
  readonly availableControllers: ReadonlySet<string>;
  readonly sinceMs: number | null;
}

export function groupSidebarAutomaticExecutions({
  links,
  manualFolders,
  manuallyPlacedKeys,
  availableControllers,
  sinceMs,
}: SidebarAutomaticExecutionInput): {
  readonly folders: ReadonlyMap<string, readonly string[]>;
  readonly automatic: ReadonlyMap<string, readonly SidebarAutomaticExecutionLink[]>;
} {
  const automatic = new Map<string, SidebarAutomaticExecutionLink[]>();
  if (sinceMs === null || !Number.isFinite(sinceMs) || links.length === 0) {
    return { folders: manualFolders, automatic };
  }

  const manualChildren = new Set([...manualFolders.values()].flat());
  const byChild = new Map<string, SidebarAutomaticExecutionLink>();
  const conflicts = new Set<string>();
  for (const link of links) {
    const { parentKey, childKey, createdAtMs } = link;
    if (
      parentKey === childKey ||
      !Number.isFinite(createdAtMs) ||
      createdAtMs < sinceMs ||
      manualFolders.has(childKey) ||
      manualChildren.has(childKey) ||
      manuallyPlacedKeys.has(childKey)
    ) {
      continue;
    }
    const previous = byChild.get(childKey);
    if (previous === undefined) {
      byChild.set(childKey, link);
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
  const candidateChildren = new Set(candidates.map(({ childKey }) => childKey));
  candidates.sort(
    (left, right) =>
      left.createdAtMs - right.createdAtMs || left.childKey.localeCompare(right.childKey),
  );
  for (const link of candidates) {
    if (candidateChildren.has(link.parentKey)) continue;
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
