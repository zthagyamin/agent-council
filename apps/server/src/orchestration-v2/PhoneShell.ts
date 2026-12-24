import {
  isBackgroundPeerThread,
  isListedThreadLineage,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellStreamItem,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";

/**
 * The native phone app lists every top-level thread flat, and only knows to nest subagents. The
 * desktop sidebar nests the peers a coordinator launched under it, so without this the phone shows
 * hundreds of agent threads the user never opened. The app itself comes from the store, so the
 * server describes those peers to it as subagents. Stored threads are not changed.
 */
export function phoneThreadShell(thread: OrchestrationV2ThreadShell): OrchestrationV2ThreadShell {
  if (
    thread.launchedByThreadId === undefined ||
    !isListedThreadLineage(thread.lineage) ||
    !isBackgroundPeerThread(thread) ||
    // A peer that waits for the user has to be reachable from the list.
    thread.pendingRuntimeRequest !== null ||
    (thread.pendingGuestMessageCount ?? 0) > 0
  ) {
    return thread;
  }
  return {
    ...thread,
    lineage: {
      parentThreadId: thread.launchedByThreadId,
      relationshipToParent: "subagent",
      rootThreadId: thread.launchedByThreadId,
    },
  };
}

export function phoneShellSnapshot(
  snapshot: OrchestrationV2ShellSnapshot,
): OrchestrationV2ShellSnapshot {
  return { ...snapshot, threads: snapshot.threads.map(phoneThreadShell) };
}

export function phoneShellItem(
  item: OrchestrationV2ShellStreamItem,
): OrchestrationV2ShellStreamItem {
  if (item.kind === "thread.updated") return { ...item, thread: phoneThreadShell(item.thread) };
  if (item.kind === "snapshot") return { ...item, snapshot: phoneShellSnapshot(item.snapshot) };
  return item;
}

/** The app's HTTP reads name no surface, only their platform's HTTP stack. */
export function isPhoneAppUserAgent(userAgent: string | undefined): boolean {
  return userAgent !== undefined && /^okhttp\/|\bCFNetwork\//.test(userAgent);
}

// The first cursor this process saw from a phone. Rows cached before it may come from a build that
// listed peers, so a resume from an older cursor reads a snapshot instead.
let phoneFloor: number | undefined;

export function phoneMayResume(afterSequence: number, headSequence: number): boolean {
  phoneFloor ??= headSequence;
  return afterSequence >= phoneFloor;
}
