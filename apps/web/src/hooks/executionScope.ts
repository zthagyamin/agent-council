import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type {
  ExecutionIndexEntry,
  ExecutionScope,
  ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { executionMembers } from "@t3tools/shared/executionLifecycle";
import { getLocalStorageItem } from "./useLocalStorage";
import {
  resolveSidebarExecutionFolders,
  SIDEBAR_EXECUTION_FOLDERS_KEY,
  sidebarExecutionFoldersSchema,
} from "../components/sidebar/sidebarExecutionFolders";
import {
  SIDEBAR_FOLDER_THREAD_PLACEMENT_KEY,
  sidebarFolderPlacementSchema,
} from "../components/sidebar/sidebarFolderOrder";

export function executionSelection(
  target: ScopedThreadRef,
  rows: readonly ExecutionIndexEntry[],
  action: "thread.archive" | "thread.delete",
  saved = getLocalStorageItem(SIDEBAR_EXECUTION_FOLDERS_KEY, sidebarExecutionFoldersSchema) ?? {},
  placements = getLocalStorageItem(
    SIDEBAR_FOLDER_THREAD_PLACEMENT_KEY,
    sidebarFolderPlacementSchema,
  ) ?? {},
) {
  const { environmentId, threadId } = target;
  const folders = resolveSidebarExecutionFolders(
    rows.map(({ id }) => ({ id, environmentId })),
    saved,
  );
  const owned = folders.get(scopedThreadKey(target)) ?? [];
  const index = new Map(rows.map((row) => [row.id, row]));
  const manual: ThreadId[] = [];
  for (const key of owned) {
    const ref = parseScopedThreadKey(key);
    if (ref?.environmentId === environmentId && index.has(ref.threadId)) manual.push(ref.threadId);
  }
  const protectedKeys = new Set([
    ...Object.keys(placements),
    ...folders.keys(),
    ...[...folders.values()].flat(),
  ]);
  const override = new Set(manual);
  const excluded = rows
    .filter(
      (row) =>
        row.id !== threadId &&
        row.owner !== null &&
        !override.has(row.id) &&
        protectedKeys.has(scopedThreadKey(scopeThreadRef(environmentId, row.id))),
    )
    .map((row) => row.id);
  const selected = executionMembers(rows, threadId, action, manual, excluded);
  const scope: ExecutionScope = { members: selected.map((row) => row.id), manual, excluded };
  return {
    scope,
    busy:
      selected.some((row) => row.busy) ||
      (selected.length > 0 && index.get(threadId)?.busy === true),
  };
}
