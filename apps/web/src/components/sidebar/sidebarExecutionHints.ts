import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../../connection/catalog";
import { environmentShell } from "../../state/shell";
import type { SidebarAutomaticExecutionLink } from "./sidebarAutomaticExecution";

const EMPTY_LINKS: readonly SidebarAutomaticExecutionLink[] = [];
const emptyLinksAtom = Atom.make(EMPTY_LINKS);
let previousLinks = EMPTY_LINKS;

const snapshotLinksAtom = Atom.make((get) => {
  const links: SidebarAutomaticExecutionLink[] = [];
  for (const environmentId of enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))) {
    const { snapshot, removedAt } = get(environmentShell.stateValueAtom(environmentId));
    const rows = Option.getOrNull(snapshot)?.executionLinks ?? [];
    for (const row of rows) {
      if (removedAt.has(row.threadId) || removedAt.has(row.parentThreadId)) continue;
      links.push({
        parentKey: scopedThreadKey(scopeThreadRef(environmentId, row.parentThreadId)),
        childKey: scopedThreadKey(scopeThreadRef(environmentId, row.threadId)),
        createdAtMs: DateTime.toEpochMillis(row.createdAt),
        kind: row.kind,
      });
    }
  }
  if (
    links.length === previousLinks.length &&
    links.every((next, index) => {
      const previous = previousLinks[index]!;
      return (
        next.parentKey === previous.parentKey &&
        next.childKey === previous.childKey &&
        next.createdAtMs === previous.createdAtMs &&
        next.kind === previous.kind
      );
    })
  )
    return previousLinks;
  previousLinks = links;
  return links;
}).pipe(Atom.withLabel("web-sidebar-execution-snapshot-links"));

export function useSidebarExecutionSnapshotHints(enabled: boolean) {
  return useAtomValue(enabled ? snapshotLinksAtom : emptyLinksAtom);
}

export function sidebarAutomaticExecutionSince(): number | null {
  const time = Date.parse(import.meta.env?.VITE_T3_SIDEBAR_AUTOMATIC_EXECUTION_SINCE ?? "");
  return Number.isFinite(time) ? time : null;
}

export function mergeSidebarExecutionHints(
  snapshotLinks: readonly SidebarAutomaticExecutionLink[],
  threads: readonly EnvironmentThreadShell[],
  sinceMs: number | null,
): readonly SidebarAutomaticExecutionLink[] {
  if (sinceMs === null) return EMPTY_LINKS;
  const links = new Map(
    snapshotLinks
      .filter((link) => link.createdAtMs >= sinceMs)
      .map((link) => [link.childKey, link]),
  );
  for (const thread of threads) {
    const { environmentId, id, lineage, delegatedFrom } = thread;
    const childKey = scopedThreadKey(scopeThreadRef(environmentId, id));
    if (thread.archivedAt !== null || thread.deletedAt !== null) {
      links.delete(childKey);
      continue;
    }
    const createdAtMs = Date.parse(thread.createdAt);
    if (!Number.isFinite(createdAtMs) || createdAtMs < sinceMs) continue;
    const nativeParent =
      lineage.relationshipToParent === "subagent" ? lineage.parentThreadId : null;
    const launchedBy = thread.source.launchedByThreadId;
    const owner =
      nativeParent !== null
        ? { ref: scopeThreadRef(environmentId, nativeParent), kind: "subagent" as const }
        : delegatedFrom != null
          ? {
              ref: scopeThreadRef(delegatedFrom.environmentId, delegatedFrom.threadId),
              kind: "peer" as const,
            }
          : launchedBy !== undefined
            ? { ref: scopeThreadRef(environmentId, launchedBy), kind: "launch" as const }
            : null;
    if (owner !== null) {
      links.set(childKey, {
        childKey,
        parentKey: scopedThreadKey(owner.ref),
        createdAtMs,
        kind: owner.kind,
      });
    }
  }
  return [...links.values()];
}
