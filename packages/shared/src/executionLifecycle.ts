import type { ExecutionIndexEntry, ExecutionScope, ThreadId } from "@t3tools/contracts";

/** Follow only positive execution links. Walk through archived nodes to reach still-live descendants. */
export function executionMembers(
  rows: readonly ExecutionIndexEntry[],
  root: ThreadId,
  action: "thread.archive" | "thread.delete",
  manual: readonly ThreadId[],
  excluded: readonly ThreadId[],
) {
  const omit = new Set(excluded);
  const assigned = new Set(manual);
  const children = new Map<ThreadId, ExecutionIndexEntry[]>();
  for (const row of rows) {
    const owner = assigned.has(row.id) ? root : row.owner;
    if (!owner || row.id === root || omit.has(row.id)) continue;
    const siblings = children.get(owner);
    if (siblings) siblings.push(row);
    else children.set(owner, [row]);
  }
  const seen = new Set([root]);
  const members: ExecutionIndexEntry[] = [];
  for (const owner of seen)
    for (const row of children.get(owner) ?? []) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      if (action === "thread.delete" || !row.archived) members.push(row);
    }
  return members;
}

export function executionScopeError(
  rows: readonly ExecutionIndexEntry[],
  root: ThreadId,
  action: "thread.archive" | "thread.delete",
  scope: ExecutionScope,
) {
  const current = executionMembers(rows, root, action, scope.manual, scope.excluded);
  const accepted = new Set(scope.members);
  if (current.length !== scope.members.length || current.some((row) => !accepted.has(row.id)))
    return "Execution group changed. Review the updated selection and retry.";
  if (
    current.some((row) => row.busy) ||
    (current.length && rows.some((row) => row.id === root && row.busy))
  )
    return "An execution thread is active. Wait for it to finish or stop it first.";
  return undefined;
}
