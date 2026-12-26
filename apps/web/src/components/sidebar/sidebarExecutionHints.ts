import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { enabledEnvironmentIds } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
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

/**
 * Explicit coordinator hub hierarchy links (`hub.parent` and adopted `hub.lines`) read directly
 * from live server settings so display trees update immediately without touching `ExecutionIndex`.
 */
export function deriveHubSidebarLinks(
  serverConfigs: ReadonlyMap<EnvironmentId, EnvironmentServerConfig>,
  threads: readonly EnvironmentThreadShell[],
): {
  readonly links: readonly SidebarAutomaticExecutionLink[];
  readonly rootHubKeys: ReadonlySet<string>;
} {
  const activeKeys = new Set(
    threads
      .filter((thread) => thread.archivedAt === null && thread.deletedAt === null)
      .map((thread) => scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))),
  );
  const links: SidebarAutomaticExecutionLink[] = [];
  const rootHubKeys = new Set<string>();
  const seenChild = new Set<string>();
  for (const [environmentId, config] of serverConfigs) {
    const hubs = config.settings?.collaboration?.hubs;
    if (!hubs) continue;
    for (const [rawId, hub] of Object.entries(hubs)) {
      const hubKey = scopedThreadKey(scopeThreadRef(environmentId, rawId as ThreadId));
      if (hub.parent === undefined && activeKeys.has(hubKey)) {
        rootHubKeys.add(hubKey);
      }
      if (hub.parent !== undefined && hub.parent !== rawId) {
        const parentKey = scopedThreadKey(scopeThreadRef(environmentId, hub.parent));
        if (activeKeys.has(parentKey) && activeKeys.has(hubKey) && !seenChild.has(hubKey)) {
          seenChild.add(hubKey);
          const ts = hub.since ? Date.parse(hub.since) : 0;
          links.push({
            parentKey,
            childKey: hubKey,
            createdAtMs: Number.isFinite(ts) ? ts : 0,
            kind: "launch",
            explicit: true,
          });
        }
      }
      if (hub.lines) {
        for (const [lineId, line] of Object.entries(hub.lines)) {
          if (lineId === rawId) continue;
          const childKey = scopedThreadKey(scopeThreadRef(environmentId, lineId as ThreadId));
          if (activeKeys.has(hubKey) && activeKeys.has(childKey) && !seenChild.has(childKey)) {
            seenChild.add(childKey);
            const ts = Date.parse(line.since);
            links.push({
              parentKey: hubKey,
              childKey,
              createdAtMs: Number.isFinite(ts) ? ts : 0,
              kind: "launch",
              explicit: true,
            });
          }
        }
      }
    }
  }
  return { links, rootHubKeys };
}

export function mergeSidebarExecutionHints(
  snapshotLinks: readonly SidebarAutomaticExecutionLink[],
  threads: readonly EnvironmentThreadShell[],
  sinceMs: number | null,
  hubLinks: readonly SidebarAutomaticExecutionLink[] = EMPTY_LINKS,
): readonly SidebarAutomaticExecutionLink[] {
  const links = new Map<string, SidebarAutomaticExecutionLink>();
  if (sinceMs !== null) {
    for (const link of snapshotLinks) {
      if (link.createdAtMs >= sinceMs) links.set(link.childKey, link);
    }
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
  }
  for (const hubLink of hubLinks) {
    links.set(hubLink.childKey, hubLink);
  }
  return [...links.values()];
}
