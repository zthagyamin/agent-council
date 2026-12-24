import {
  isListedThreadLineage,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  isPhoneAppUserAgent,
  phoneMayResume,
  phoneShellItem,
  phoneShellSnapshot,
  phoneThreadShell,
} from "./PhoneShell.ts";

const now = DateTime.makeUnsafe("2026-12-23T00:00:00Z");
const controllerId = ThreadId.make("controller");
const shell = (overrides: Partial<OrchestrationV2ThreadShell>) =>
  ({
    id: ThreadId.make("peer"),
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: "peer" },
    launchedByThreadId: controllerId,
    latestUserAuthoredMessageAt: null,
    pinnedAt: null,
    pendingRuntimeRequest: null,
    ...overrides,
  }) as OrchestrationV2ThreadShell;
const listed = (thread: OrchestrationV2ThreadShell) =>
  isListedThreadLineage(phoneThreadShell(thread).lineage);

describe("phone thread list", () => {
  it("nests a launched peer under its coordinator", () => {
    expect(phoneThreadShell(shell({})).lineage).toEqual({
      parentThreadId: controllerId,
      relationshipToParent: "subagent",
      rootThreadId: controllerId,
    });
  });

  it("keeps every thread the user has a reason to open", () => {
    const { launchedByThreadId: _launcher, ...own } = shell({});
    expect(listed(own)).toBe(true);
    expect(listed(shell({ latestUserAuthoredMessageAt: now }))).toBe(true);
    expect(listed(shell({ pinnedAt: now }))).toBe(true);
    expect(listed(shell({ pendingGuestMessageCount: 1 }))).toBe(true);
    expect(
      listed(
        shell({
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("r"),
            kind: "command",
            createdAt: now,
          },
        }),
      ),
    ).toBe(true);
  });

  it("maps snapshots and live updates and leaves other items alone", () => {
    const peer = shell({});
    const snapshot = { threads: [peer] } as unknown as OrchestrationV2ShellSnapshot;
    expect(phoneShellSnapshot(snapshot).threads[0]?.lineage.relationshipToParent).toBe("subagent");
    const updated = phoneShellItem({
      kind: "thread.updated",
      sequence: 1,
      location: "active",
      thread: peer,
    });
    expect(updated.kind === "thread.updated" && updated.thread.lineage.parentThreadId).toBe(
      controllerId,
    );
    const marker = { kind: "synchronized" } as const;
    expect(phoneShellItem(marker)).toBe(marker);
  });

  it("recognizes only the native app", () => {
    expect(isPhoneAppUserAgent("okhttp/5.4.0")).toBe(true);
    expect(isPhoneAppUserAgent("T3Code/12 CFNetwork/1568.100.1 Darwin/24.0.0")).toBe(true);
    expect(isPhoneAppUserAgent("Mozilla/5.0 (Linux; Android 16) Chrome/159.0 Mobile")).toBe(false);
    expect(isPhoneAppUserAgent(undefined)).toBe(false);
  });

  it("reads a fresh snapshot once for rows cached before this server started", () => {
    expect(phoneMayResume(90, 100)).toBe(false);
    expect(phoneMayResume(100, 100)).toBe(true);
    expect(phoneMayResume(105, 140)).toBe(true);
    expect(phoneMayResume(90, 140)).toBe(false);
  });
});
