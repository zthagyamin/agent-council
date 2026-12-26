import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { MAX_AUTOMATIC_EXECUTION_DEPTH, executionAncestors } from "./sidebarAutomaticExecution";

// The rows React paints and the numbered jumps, shift-selection and DnD targets
// must all use the same depth-first order, including open history slices.
export function visibleProjectRows<T>(
  roots: readonly T[],
  folders: ReadonlyMap<string, { readonly open: boolean; readonly visibleThreads: readonly T[] }>,
  keyOf: (row: T) => string,
): T[] {
  const rows: T[] = [];
  const descend = (siblings: readonly T[], depth: number) => {
    for (const thread of siblings) {
      rows.push(thread);
      if (depth >= MAX_AUTOMATIC_EXECUTION_DEPTH) continue;
      const folder = folders.get(keyOf(thread));
      if (folder?.open) descend(folder.visibleThreads, depth + 1);
    }
  };
  descend(roots, 0);
  return rows;
}

type Thread = EnvironmentThreadShell;
type Segment = { key: string; label: string };
type PathGroup = { parts: Segment[]; threads: Thread[] };

/** Filter results keep their real project and owner path. A heading never
 * becomes a fake thread, a numbered jump, or a second copy of a result. */
export function groupFilteredThreads(
  matches: readonly Thread[],
  folders:
    | readonly {
        group: { projectKey: string; displayName: string };
        familyThreads: readonly Thread[];
      }[]
    | null,
  owners: ReadonlyMap<string, string>,
  titles: ReadonlyMap<string, string>,
  keyOf: (thread: Thread) => string,
) {
  const groups = new Map<string, PathGroup>();
  const projectByKey = new Map<string, { projectKey: string; displayName: string }>();
  for (const folder of folders ?? []) {
    for (const row of folder.familyThreads) projectByKey.set(keyOf(row), folder.group);
  }
  for (const row of matches) {
    const key = keyOf(row);
    const group = projectByKey.get(key);
    const ancestors = [...executionAncestors(key, owners)].slice(1).reverse();
    const id = JSON.stringify([
      group?.projectKey ?? row.environmentId,
      group ? null : row.projectId,
      ...ancestors,
    ]);
    let bucket = groups.get(id);
    if (!bucket) {
      const parts: Segment[] = group
        ? [{ key: "project:" + group.projectKey, label: group.displayName }]
        : [];
      for (const ancestor of ancestors) {
        const label = titles.get(ancestor);
        if (label) parts.push({ key: "owner:" + ancestor, label });
      }
      bucket = { parts, threads: [] };
      groups.set(id, bucket);
    }
    bucket.threads.push(row);
  }
  const headings = new Map<string, Segment[]>();
  const paths = new Map<string, string>();
  const threads: Thread[] = [];
  for (const group of groups.values()) {
    const path = group.parts.map((s) => s.label).join(" › ");
    if (path && group.threads[0]) headings.set(keyOf(group.threads[0]), group.parts);
    for (const thread of group.threads) {
      threads.push(thread);
      if (path) paths.set(keyOf(thread), path);
    }
  }
  return { headings, threads, paths };
}
