import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  HUB_ADVERTISED_MCP_TOOLS,
  HUB_READ_MAX_BYTES,
  HUB_TURN_MAX_INSPECT_CALLS,
  HUB_TURN_MAX_READ_BYTES,
  hubAdoptedLines,
  hubAllowsLedgerMarkdown,
  hubBranches,
  hubBranchSince,
  hubBrief,
  hubClaudeDisallowedTools,
  hubLedgerDir,
  hubOf,
  hubOwnsThread,
  hubParentOf,
  hubPathInLedgerFolder,
  hubReminder,
  hubToolDenial,
  isAdoptedLine,
  makeHubNotes,
  makeHubTurnInspectionBudget,
  reportedKeys,
  reportKey,
  reportMessageId,
} from "./hub.ts";

const hub = { ledger: "G:\\research\\alt\\总控\\总控账本.md" };

describe("hubToolDenial", () => {
  it.each([
    "Read",
    "Grep",
    "AskUserQuestion",
    "ExitPlanMode",
    "mcp__t3-code__t3_thread_launch",
    "mcp__t3-code__t3_environment_read",
    "mcp__t3-code__t3_project_list",
    "mcp__t3-code__t3_worktree_status",
    "mcp__t3-code__html_preview",
    "mcp__t3-code__html_render",
  ])("lets a hub use %s", (tool) => expect(hubToolDenial(hub, { tool })).toBeUndefined());

  it("advertises only hub MCP tools (omitting t3_thread_wait) and trims Claude built-ins", () => {
    expect(HUB_ADVERTISED_MCP_TOOLS.has("t3_thread_launch")).toBe(true);
    expect(HUB_ADVERTISED_MCP_TOOLS.has("t3_environment_read")).toBe(true);
    expect(HUB_ADVERTISED_MCP_TOOLS.has("t3_thread_wait")).toBe(false);
    expect(HUB_ADVERTISED_MCP_TOOLS.has("delegate_task")).toBe(false);
    expect(hubClaudeDisallowedTools(hub)).toContain("Bash");
    expect(hubClaudeDisallowedTools(hub)).toContain("Agent");
    expect(hubClaudeDisallowedTools({ ...hub, scripts: ["C:\\kb\\kb.ps1"] })).not.toContain("Bash");
    expect(hubClaudeDisallowedTools({ ...hub, scripts: ["C:\\kb\\kb.ps1"] })).toContain("Agent");
  });

  it.each([
    "Bash",
    "PowerShell",
    "Agent",
    "Task",
    "Monitor",
    "NotebookEdit",
    "WebSearch",
    "mcp__keenable__search_web_pages",
    "mcp__t3-code__delegate_task",
    "mcp__t3-code__create_threads",
    "mcp__t3-code__t3_thread_transfer",
    "mcp__t3-code__schedule_task",
  ])("refuses %s", (tool) =>
    expect(hubToolDenial(hub, { tool })).toContain("Read (up to 400 lines"),
  );

  it.each(["Write", "Edit"])("keeps %s to notes beside the ledger or memory folder", (tool) => {
    const memoryRoots = ["C:\\Users\\demo\\.claude\\projects"];
    for (const path of [
      "G:\\research\\alt\\总控\\总控账本.md",
      "g:/research/alt/总控/2026-12/旧进度.md",
      "C:\\Users\\demo\\.claude\\projects\\G-------------\\memory\\MEMORY.md",
      "C:\\Users\\demo\\.claude\\projects\\G-------------\\memory\\sub\\note.md",
    ])
      expect(hubToolDenial(hub, { tool, path, memoryRoots })).toBeUndefined();
    for (const path of [
      "G:\\research\\alt\\执行\\a.md",
      "G:\\research\\alt\\总控2\\a.md",
      "G:\\research\\alt\\总控\\run.py",
      "C:\\Users\\demo\\.claude\\projects\\G-------------\\memory\\evil.ps1",
      "C:\\Users\\demo\\.claude\\projects\\G-------------\\other.md",
      "C:\\Users\\demo\\.claude\\settings.md",
      undefined,
    ])
      expect(hubToolDenial(hub, { tool, path, memoryRoots })).toContain("beside its ledger");
  });

  it("reads long files only in short parts", () => {
    const long = { tool: "Read", path: "G:\\big.md", bytes: HUB_READ_MAX_BYTES + 1 };
    expect(hubToolDenial(hub, long)).toContain("over 80 KB");
    expect(hubToolDenial(hub, { ...long, limit: 5000 })).toContain("over 80 KB");
    expect(hubToolDenial(hub, { ...long, limit: 200 })).toBeUndefined();
    expect(hubToolDenial(hub, { ...long, bytes: HUB_READ_MAX_BYTES })).toBeUndefined();
    // Their size on disk says nothing about the context they take.
    for (const path of ["G:\\out\\curve.PNG", "G:\\paper.pdf"])
      expect(hubToolDenial(hub, { ...long, path })).toBeUndefined();
  });

  it("caps non-ledger Read/Grep/Glob calls and cumulative text bytes per turn while exempting ledger, memory and media", () => {
    const budget = makeHubTurnInspectionBudget();
    const memoryRoots = ["C:\\Users\\demo\\.claude\\projects"];
    // Ledger folder, memory folder, and image/PDF reads never consume the per-turn budget.
    for (let i = 0; i < 12; i++) {
      expect(
        hubToolDenial(hub, {
          tool: "Read",
          path: "G:\\research\\alt\\总控\\总控账本.md",
          bytes: 30_000,
          callId: `ledger-${i}`,
          turnBudget: budget,
        }),
      ).toBeUndefined();
      expect(
        hubToolDenial(hub, {
          tool: "Grep",
          path: "G:\\research\\alt\\总控",
          callId: `ledger-grep-${i}`,
          turnBudget: budget,
        }),
      ).toBeUndefined();
      expect(
        hubToolDenial(hub, {
          tool: "Read",
          path: "C:\\Users\\demo\\.claude\\projects\\G-------------\\memory\\MEMORY.md",
          bytes: 20_000,
          memoryRoots,
          callId: `mem-${i}`,
          turnBudget: budget,
        }),
      ).toBeUndefined();
      expect(
        hubToolDenial(hub, {
          tool: "Read",
          path: "G:\\out\\chart.png",
          bytes: 300_000,
          callId: `img-${i}`,
          turnBudget: budget,
        }),
      ).toBeUndefined();
    }
    expect(budget.calls).toBe(0);
    expect(budget.readBytes).toBe(0);

    // Up to HUB_TURN_MAX_INSPECT_CALLS (6) non-ledger spot-checks pass; repeated callId is idempotent.
    for (let i = 0; i < HUB_TURN_MAX_INSPECT_CALLS; i++) {
      const tool = i % 3 === 0 ? "Read" : i % 3 === 1 ? "Grep" : "Glob";
      expect(
        hubToolDenial(hub, {
          tool,
          path: `G:\\research\\alt\\执行\\f${i}.md`,
          bytes: tool === "Read" ? 4_000 : undefined,
          callId: `spot-${i}`,
          turnBudget: budget,
        }),
      ).toBeUndefined();
    }
    // Same callId does not double-count.
    expect(
      hubToolDenial(hub, {
        tool: "Grep",
        path: "G:\\research\\alt\\执行",
        callId: "spot-1",
        turnBudget: budget,
      }),
    ).toBeUndefined();
    // 7th non-ledger inspect call in the same turn is denied with delegation guidance.
    expect(
      hubToolDenial(hub, {
        tool: "Glob",
        path: "G:\\research\\alt\\执行",
        callId: "spot-over",
        turnBudget: budget,
      }),
    ).toContain("per-turn inspection budget reached");
    // Ledger reads still work even after the non-ledger budget is spent.
    expect(
      hubToolDenial(hub, {
        tool: "Read",
        path: "G:\\research\\alt\\总控\\权威事实与红线.md",
        bytes: 12_000,
        callId: "ledger-after",
        turnBudget: budget,
      }),
    ).toBeUndefined();

    // Cumulative text bytes cap (48 KB) stops bulk reading while passage Read(limit) estimates bytes cleanly.
    const byteBudget = makeHubTurnInspectionBudget();
    // 100 lines of a 120 KB file estimates 12 KB -> allowed!
    expect(
      hubToolDenial(hub, {
        tool: "Read",
        path: "G:\\research\\alt\\执行\\big.log",
        bytes: 120_000,
        limit: 100,
        callId: "passage-1",
        turnBudget: byteBudget,
      }),
    ).toBeUndefined();
    // Reading another 30 KB (12 + 30 = 42 KB <= 48 KB) -> allowed!
    expect(
      hubToolDenial(hub, {
        tool: "Read",
        path: "G:\\research\\alt\\执行\\rep1.md",
        bytes: 30_000,
        callId: "rep-1",
        turnBudget: byteBudget,
      }),
    ).toBeUndefined();
    // Reading another 20 KB (42 + 20 = 62 KB > 48 KB) -> denied!
    expect(
      hubToolDenial(hub, {
        tool: "Read",
        path: "G:\\research\\alt\\执行\\rep2.md",
        bytes: 20_000,
        callId: "rep-2",
        turnBudget: byteBudget,
      }),
    ).toContain(`${Math.round(HUB_TURN_MAX_READ_BYTES / 1024)} KB`);

    // 72,000-byte read is under 80 KB single-file limit but hits 48 KB cumulative turn budget.
    const capBudget = makeHubTurnInspectionBudget();
    expect(
      hubToolDenial(hub, {
        tool: "Read",
        path: "G:\\research\\alt\\执行\\medium72k.ts",
        bytes: 72_000,
        callId: "read-72k",
        turnBudget: capBudget,
      }),
    ).toContain(`${Math.round(HUB_TURN_MAX_READ_BYTES / 1024)} KB`);

    // Windows `..` traversal, `\\?\` prefix, and cwd-relative paths normalize accurately.
    expect(hubPathInLedgerFolder(hub.ledger, "G:\\research\\alt\\总控\\..\\执行\\secret.md")).toBe(
      false,
    );
    expect(
      hubAllowsLedgerMarkdown(hub.ledger, "G:\\research\\alt\\总控\\..\\执行\\secret.md"),
    ).toBe(false);
    expect(
      hubPathInLedgerFolder(hub.ledger, "\\\\?\\G:\\research\\alt\\总控\\权威事实与红线.md"),
    ).toBe(true);
    expect(
      hubToolDenial(hub, {
        tool: "Read",
        path: "G:\\research\\alt\\总控\\..\\执行\\big72k.ts",
        bytes: 72_000,
        callId: "escape-72k",
        turnBudget: makeHubTurnInspectionBudget(),
      }),
    ).toContain(`${Math.round(HUB_TURN_MAX_READ_BYTES / 1024)} KB`);

    // Conservative search estimate counts against 48 KB byte budget too.
    const grepBudget = makeHubTurnInspectionBudget();
    expect(
      hubToolDenial(hub, {
        tool: "Read",
        path: "G:\\research\\alt\\执行\\almost.ts",
        bytes: 46_000,
        callId: "almost-full",
        turnBudget: grepBudget,
      }),
    ).toBeUndefined();
    expect(
      hubToolDenial(hub, {
        tool: "Grep",
        path: "G:\\research\\alt\\执行",
        callId: "grep-over-48k",
        turnBudget: grepBudget,
      }),
    ).toContain("KB");
  });

  const script = "C:\\Notes Base\\_System\\Scripts\\event.ps1";
  const withScript = { ...hub, scripts: [script] };
  it.each([
    [`pwsh -NoProfile -File "C:/Notes Base/_System/Scripts/event.ps1" -Action Write`],
    [`pwsh.exe -NoLogo -ExecutionPolicy Bypass -File '${script}' -Query "a; b | c" 2>&1`],
    [`& "${script}" -Action Write -InputPath "G:\\research\\alt\\总控\\事件.md"`],
    [`pwsh -NoProfile -File "${script}" -Action="" -Query="a; b"`],
  ])("runs a listed script itself: %s", (command) => {
    for (const tool of ["Bash", "PowerShell"])
      expect(hubToolDenial(withScript, { tool, command })).toBeUndefined();
    expect(hubToolDenial(hub, { tool: "Bash", command })).toContain("t3_thread_launch");
  });

  it.each([
    ["python train.py"],
    [`pwsh -NoProfile -File "${script}" -Action Write; python train.py`],
    [`pwsh -File "${script}" && git status`],
    [`pwsh -File "${script}"\npython train.py`],
    [`pwsh -File "${script}"\rpython train.py`],
    [`pwsh -File "${script}" -Query "$(python train.py)"`],
    [`pwsh -NoProfile -Command "python train.py" -File "${script}"`],
    [`cat "${script}"`],
    [`pwsh -File "${script}.bak"`],
    [`pwsh -File "${script}" -x \\" ; calc.exe ; \\"`],
    [`pwsh -File "${script}" -x \\' ; calc.exe ; \\'`],
    [`pwsh -File "${script}" -Query "a\\" ; calc.exe"`],
    [`pwsh -File "${script}" -Query "unclosed ; calc.exe`],
    [`& "${script}" -Action (Get-Process)`],
    [`& "${script}" -Action @(Get-Process)`],
    [`& "${script}" -Action { Get-Process }`],
    [`pwsh -File "${script}" 2>&1;calc.exe`],
    [`pwsh -File "${script}" -Query "a"2>&1;calc.exe`],
  ])("runs nothing else: %s", (command) =>
    expect(hubToolDenial(withScript, { tool: "Bash", command })).toContain("event.ps1"),
  );
});

describe("the tree", () => {
  const root = ThreadId.make("root");
  const branchA = ThreadId.make("a");
  const adoptedC = ThreadId.make("c");
  const settings = {
    collaboration: {
      remindClaudeAtStart: true,
      resumeRefusedPeers: true,
      hubs: {
        [root]: {
          ...hub,
          since: "2026-12-20T00:00:00.000Z",
          lines: { [adoptedC]: { since: "2026-12-25T02:00:00.000Z" } },
        },
        [branchA]: { ...hub, parent: root },
        b: hub,
      },
    },
  };

  it("finds hubs, branches, adopted lines and ownership uniformly", () => {
    expect(hubOf(settings, root)?.ledger).toBe(hub.ledger);
    expect(hubOf(settings, ThreadId.make("other"))).toBeUndefined();
    expect(hubBranches(settings, root)).toEqual([branchA, adoptedC]);
    expect(hubAdoptedLines(settings, root)).toEqual({
      [adoptedC]: { since: "2026-12-25T02:00:00.000Z" },
    });
    expect(isAdoptedLine(settings, root, adoptedC)).toBe(true);
    expect(isAdoptedLine(settings, root, branchA)).toBe(false);
    expect(hubBranchSince(settings, root, adoptedC)).toBe("2026-12-25T02:00:00.000Z");
    expect(hubBranchSince(settings, root, branchA)).toBe("2026-12-20T00:00:00.000Z");
    expect(hubParentOf(settings, branchA)).toBe(root);
    expect(hubParentOf(settings, adoptedC)).toBe(root);
    expect(hubParentOf(settings, root)).toBeUndefined();
    expect(hubOwnsThread(settings, root, { id: adoptedC })).toBe(true);
    expect(hubOwnsThread(settings, root, { id: branchA })).toBe(true);
    expect(hubOwnsThread(settings, root, { id: root })).toBe(false);
    expect(
      hubOwnsThread(settings, root, {
        id: ThreadId.make("exec"),
        launchedByThreadId: root,
      }),
    ).toBe(true);
    expect(hubLedgerDir("G:\\research\\alt\\总控\\总控账本.md")).toBe("G:\\research\\alt\\总控");
    expect(hubLedgerDir("/tmp/hub/ledger.md")).toBe("/tmp/hub");
  });

  it("offers branches and attach_line to a root only, and stays bounded", () => {
    expect(hubBrief(hub)).toContain("with `branch`");
    expect(hubBrief(hub)).toContain("attach_line");
    expect(hubBrief(hub)).toContain("treeOnly: true");
    expect(hubBrief(hub)).toContain("5-block HTML brief");
    expect(hubBrief({ ...hub, parent: root })).toContain("not further branches");
    expect(hubBrief(hub)).toContain(hub.ledger);
    expect(hubBrief(hub).length).toBeLessThan(4000);
    expect(hubReminder.length).toBeLessThan(400);
    expect(hubBrief(hub)).not.toContain("yourself:");
    expect(hubBrief({ ...hub, scripts: ["C:\\kb\\event.ps1"] })).toContain("C:\\kb\\event.ps1");
  });
});

describe("makeHubNotes", () => {
  it("gives the full note once per stretch of context", () => {
    const notes = makeHubNotes();
    const chat = ThreadId.make("root");
    const say = (context: string, listed: Parameters<typeof hubBrief>[0] = hub, arrives = true) => {
      const note = notes(chat, listed, context);
      if (arrives) note.delivered();
      return note.text;
    };
    expect(say("session:0", hub, false)).toBe(hubBrief(hub));
    // The first one never reached the model.
    expect(say("session:0")).toBe(hubBrief(hub));
    expect(say("session:0")).toBe(hubReminder);
    expect(say("session:1")).toBe(hubBrief(hub));
    expect(say("session:1")).toBe(hubReminder);
    const changed = { ...hub, scripts: ["C:\\kb\\event.ps1"] };
    expect(say("session:1", changed)).toBe(hubBrief(changed));
    expect(notes(ThreadId.make("other"), changed, "session:1").text).toBe(hubBrief(changed));
    // A first turn that learns its native session id at delivery still reminds on turn 2.
    const fresh = ThreadId.make("fresh");
    const first = notes(fresh, hub, "pt::0");
    expect(first.text).toBe(hubBrief(hub));
    first.delivered("pt:native-1:0");
    expect(notes(fresh, hub, "pt:native-1:0").text).toBe(hubReminder);
    // Server wakes deliver the full brief on an unbriefed stretch, and stay silent once briefed.
    const wake = ThreadId.make("wake");
    const wake1 = notes(wake, hub, "pt:s1:0", true);
    expect(wake1.text).toBe(hubBrief(hub));
    wake1.delivered("pt:s1:0");
    expect(notes(wake, hub, "pt:s1:0", true).text).toBe("");
    expect(notes(wake, hub, "pt:s1:0", false).text).toBe(hubReminder);
    expect(notes(wake, hub, "pt:s1:1", true).text).toBe(hubBrief(hub));
  });
});

describe("report ids", () => {
  it("reads back which assignments a hub was told about", () => {
    const keys = ["mcp:launch:one", "mcp:launch:two"].map(reportKey);
    expect(new Set(keys).size).toBe(2);
    expect(reportedKeys(["message:other", reportMessageId(keys)])).toEqual(new Set(keys));
    expect(reportKey("mcp:launch:one")).toBe(keys[0]);
  });
});
