import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { isShownUnderParent, threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import { isLiveSubagentShell, type ScopedThreadRef } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { threadFamilies } from "../../state/threads";

export function isSettledImportedConsultation(thread: EnvironmentThreadShell): boolean {
  return (
    thread.settledOverride === "settled" &&
    thread.source.historyOrigin === "v1_import" &&
    thread.source.creationSource === "server" &&
    thread.source.createdBy === "system" &&
    thread.title === "You are being consulted by another local AI agent." &&
    !isLiveSubagentShell(thread.source)
  );
}

export function completedChildrenByProject(
  threads: readonly EnvironmentThreadShell[],
  delegatedUnderParent: ReadonlySet<string>,
) {
  const byProject = new Map<string, EnvironmentThreadShell[]>();
  for (const thread of threads) {
    if (
      thread.archivedAt !== null ||
      thread.deletedAt !== null ||
      (!isSettledImportedConsultation(thread) &&
        (thread.source.status !== "completed" ||
          isLiveSubagentShell(thread.source) ||
          !isShownUnderParent(
            scopeThreadRef(thread.environmentId, thread.id),
            thread.lineage,
            delegatedUnderParent,
          )))
    ) {
      continue;
    }
    const key = `${thread.environmentId}:${thread.projectId}`;
    let project = byProject.get(key);
    if (project === undefined) {
      project = [];
      byProject.set(key, project);
    }
    project.push(thread);
  }
  return byProject;
}

const childFamilyRefs = (keys: string) =>
  keys.split("\n").flatMap((key) => {
    const ref = parseScopedThreadKey(key);
    return ref === null ? [] : [ref];
  });

const childFamilyReadsAtom = Atom.family((keys: string) =>
  Atom.make((get) =>
    childFamilyRefs(keys).map(({ environmentId, threadId }) =>
      threadFamilyRead(get(threadFamilies.familyAtom(environmentId, threadId))),
    ),
  ),
);

function CompletedChildrenRows({
  children,
  familyKeys,
  onOpenThread,
}: {
  children: readonly EnvironmentThreadShell[];
  familyKeys: string;
  onOpenThread: (ref: ScopedThreadRef) => void;
}) {
  const gt = useGT();
  const reads = useAtomValue(childFamilyReadsAtom(familyKeys));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retain the open project's requested family rows in the client registry
  useEffect(() => {
    const releases = childFamilyRefs(familyKeys).map(({ environmentId, threadId }) =>
      threadFamilies.mount(appAtomRegistry, environmentId, threadId),
    );
    return () => releases.forEach((release) => release());
  }, [familyKeys]);
  const loading = reads.includes("pending");
  const failed = reads.includes("failed");
  return (
    <>
      {children.length > 0 ? (
        <ul className="ml-5">
          {children.map((thread) => (
            <li key={`${thread.environmentId}:${thread.id}`}>
              <button
                type="button"
                title={thread.title}
                onClick={() => onOpenThread(scopeThreadRef(thread.environmentId, thread.id))}
                className="w-full truncate rounded-(--control-radius) px-2.5 py-1 text-left text-sm text-sidebar-foreground/80 outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                {thread.title}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {loading || failed || children.length === 0 ? (
        <p role="status" className="px-5 py-1 text-xs text-sidebar-muted-foreground">
          {loading
            ? gt("Loading…")
            : failed
              ? gt("Could not load child threads.")
              : gt("No completed child threads.")}
        </p>
      ) : null}
    </>
  );
}

export function SidebarCompletedChildren({
  children,
  familyKeys,
  onOpenThread,
  projectKey,
}: {
  children: readonly EnvironmentThreadShell[];
  familyKeys: string;
  onOpenThread: (ref: ScopedThreadRef) => void;
  projectKey: string;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  if (children.length === 0 && familyKeys.length === 0) return null;
  return (
    <li>
      <details
        data-testid="project-completed-children"
        data-project-key={projectKey}
        className="group/completed-children ml-3"
        onToggle={(event) => setOpen(event.currentTarget.open)}
      >
        <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-(--control-radius) px-2.5 py-1 text-xs text-sidebar-muted-foreground outline-none hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
          <ChevronRightIcon
            aria-hidden
            className="size-3 shrink-0 group-open/completed-children:rotate-90"
          />
          {gt("Completed child threads")}
        </summary>
        {open ? (
          <CompletedChildrenRows
            children={children.toSorted((left, right) =>
              right.updatedAt.localeCompare(left.updatedAt),
            )}
            familyKeys={familyKeys}
            onOpenThread={onOpenThread}
          />
        ) : null}
      </details>
    </li>
  );
}
