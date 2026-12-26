> [!IMPORTANT]
> **Unofficial Fork & Trademark Notice / 非官方衍生分支与商标声明**
>
> **AgentCouncil** is an **unofficial community fork** derived from the MIT-licensed [T3 Code (`pingdotgg/t3code`)](https://github.com/pingdotgg/t3code) source code (`v0.1.12`). It is **not affiliated with, endorsed by, sponsored by, or maintained by T3 Tools, Inc.**
> "T3 Code", "T3 Connect", and "T3 Tools" are trademarks of T3 Tools, Inc. All official T3 logos, wordmarks, and application icons have been replaced in accordance with [`TRADEMARK.md`](./TRADEMARK.md).
>
> **AgentCouncil** 是基于 MIT 开源协议授权的 `pingdotgg/t3code`（`v0.1.12`）源码构建的**非官方社区衍生版本**，与 **T3 Tools, Inc.** 不存在任何隶属、官方背书、赞助或维护关系。原项目商标权归 T3 Tools, Inc. 所有（详见 [`TRADEMARK.md`](./TRADEMARK.md)）。

<p align="center">
  <img src="./assets/prod/logo.svg" width="88" height="88" alt="AgentCouncil Triad Logo" />
</p>

<h1 align="center">AgentCouncil</h1>

<p align="center">
  <strong>Multi-Model Peer Council, Blind Review Triangulation &amp; Quota-Aware Orchestration for Coding &amp; Research Agents</strong><br />
  面向多模型协同编程与科研推演的「可见同伴议会 + 盲审互证 + 订阅额度自愈」桌面控制平面
</p>

<p align="center">
  <a href="#whats-new--最近更新">What's New</a> ·
  <a href="#key-enhancements">Key Enhancements</a> ·
  <a href="#核心增强特性中文说明">中文特性说明</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#customizing-role-routing--自定义模型路由">Role Routing</a> ·
  <a href="#quickstart--本地启动">Quickstart</a> ·
  <a href="./CONTRIBUTING.md">Contribute / 参与贡献</a> ·
  <a href="./SECURITY.md">Security / 安全反馈</a> ·
  <a href="./LICENSE">MIT License</a>
</p>

---

## Overview / 项目简介

**English** — Upstream coding-agent GUIs excel at running one model thread at a time, or spawning opaque background subagents that quickly clutter your workspace, silently burn through 5-hour/weekly subscription quotas, or crash long multimodal sessions. **AgentCouncil** extends the MIT-licensed control-plane foundation into a **multi-provider council workspace** for power users who already hold local CLI/ACP subscriptions (**OpenAI Codex**, **Claude Code**, **Google Antigravity / Gemini**, and other ACP agents):

1. **Role-Based Visible Peer Council & Blind Adversarial Review**: One coordinator dispatches specialized visible peer threads or warm background seats across model families (`planning`, `architecture`, `implementation`, `backend`, `engineering`, `product`, `research`, `methods`, `statistics`, `experiment`, `paper`), enforces disjoint `writePaths` / `resources` locks, and runs cross-family `blind: true` verification where a model family never grades its own work.
2. **Execution-Role Sidebar Grouping & Automatic Folding**: Keeps 20–50+ concurrent swarm/subagent sessions organized under collapsible **Executing Sessions** and **Completed Subthreads** drawers instead of flooding your project tree.
3. **Multi-Source Subscription Quota Guard & Stale-Quota Self-Healing**: Checks 5-hour and weekly subscription windows before launching peers (Gemini keeps a 5% reserve, Codex needs a current weekly reading), and refreshes readings older than 15 minutes on demand during long unattended runs.
4. **Three-Layer Antigravity 24 MiB Inline Media Budget Recovery**: Prevents cumulative base64 image/audio/PDF reads from permanently bricking long multimodal threads via pre-flight budget guidance, proactive turn-boundary rotation, and automatic fresh-session text-context recovery.

**中文** — 当你同时拥有 **Codex**、**Claude Code** 和 **Antigravity (Gemini)** 等本地订阅时，单线程聊天很难发挥多模型交叉互证的威力，而朴素的并行子代理又极易遇到三大痛点：**左侧会话栏被几十个子代理刷屏、长跑无人值守时把某个模型的 5 小时/周额度烧穿（或因缓存过期误判额度缺失）、多模态长会话读图/音频累计超过 24 MiB 内联上限后直接报错锁死**。

**AgentCouncil** 在保留本地 Git Worktree、Web/Desktop 极速界面与零 Token 中间商加价的基础上，专门针对高强度多模型工程与科研协作做了深度改造。

---

## What's New / 最近更新

### 2026-12-26

**English**

- **Coordinator trees.** Group related work under a coordinator, keep independent branches separate from direct assignments, and inspect delivery receipts before accepting results.
- **Sidebar navigation.** Collapse a project without losing its activity counts. Filter by pinned, pending or running threads, then locate the selected thread in the tree. Manual order takes priority.
- **Model selection.** Bounded implementation tasks prefer Gemini Helium when available. Hydrogen remains a compatibility option. Dispatch checks subscription headroom again before work starts. Codex credits remain off by default.
- **Session management.** Inspect stalled work, missing receipts and storage use in Settings. Create a handoff locally. Automatic archiving is opt-in and only covers eligible idle execution sessions.

**中文**

- **总控与分支**。同一总控可管理多条工作线，区分独立分支和直属任务。验收时可以核对交付回执。
- **侧栏导航**。收起项目仍能看到活动和待办数量。按置顶、待处理或进行中筛选后，可定位到会话在树中的位置。手动排序优先。
- **模型分配**。范围明确的实现任务优先选用可用的 Gemini Helium，保留 Hydrogen 兼容选项。启动前再次核对订阅额度，默认关闭 Codex 积分消费。
- **会话管理**。在设置中查看停滞任务、缺失回执和存储占用，也可以在本地生成交接简报。自动归档默认关闭，开启后只处理符合条件的闲置执行会话。

### 2026-12-24

**English**

- **Bounded storage and online historical compaction.** Single tool outputs are capped before persisting into SQLite, trace and native event log retention caps are tightened, and an online cursor pass shrinks historical oversized settled `turn_items` so incremental vacuum reclaims disk space without downtime.
- **Shared Codex `app-server` memory-ceiling draining and sleep-aware deadlines.** Samples only the Codex launcher and native subtree (excluding user shells and builds) against a `1.5 GiB` ceiling, drains cleanly only after in-flight RPCs, turns, and background work hit zero, and excludes OS suspend jumps from request liveness timeouts.
- **Independent hang watchdog and Windows commit-limit headroom.** A bundle-safe `worker_threads` + `SharedArrayBuffer` watchdog records real main-thread stalls to a dedicated `hang-watchdog.ndjson` log, and Windows memory telemetry uses `min(physicalFree, commitHeadroom)`.
- **Quiet `NO_REPLY` scheduled settlement and dispatch recovery hints.** Completed scheduled monitoring runs whose entire reply is `NO_REPLY` auto-settle only when no pin, snooze, opt-out, PR watch, pending work, or earlier unread alert would be overwritten; peer dispatch refusals include short `Next:` recovery guidance.
- **Cross-family checks, sidebar stability, and Antigravity refusal recovery.** Keeps pinned threads in a fixed order, scopes completion dots to user threads, collapses agent-started threads on mobile, automatically resumes an Antigravity turn once after a read-only refusal, and rejects blank or tool-free completions.

**中文**

- **落库体积收口与历史大记录在线瘦身**：对单条工具输出在落库前做体积上限保护，收紧 trace 与原生事件日志保留上限，并新增按游标推进的在线历史大记录瘦身通道，配合增量清理免停机回收磁盘空间。
- **共享 Codex `app-server` 内存上限优雅排空与抗休眠超时**：仅统计 Codex 自身进程树（不误算用户终端与编译子进程），超过 `1.5 GiB` 上限时锁存排空并在所有在途请求、回合和后台任务归零后平滑回收；请求超时自动剔除系统休眠造成的时钟跳变。
- **独立线程卡死看门狗与 Windows 虚拟提交余量**：通过打包安全的 `worker_threads` + `SharedArrayBuffer` 看门狗在主线程阻塞时独立写盘 `hang-watchdog.ndjson`；Windows 可用内存取物理空闲与虚拟提交余量的较小值。
- **定时任务 `NO_REPLY` 静默自动归档与派单拒绝提示**：纯 `NO_REPLY` 巡检结果自动归档，同时严格保护置顶、延后、关闭自动归档、PR 监听、未完任务与历史未读告警；同伴派单被拒时附带简短可执行的 `Next:` 恢复指引。
- **跨家族复核、侧边栏稳序与防空白回复**：固定置顶会话顺序、完成绿点只针对用户自身会话、手机端收起代理子会话；Antigravity 只读拦截触发早退时自动补跑一次，并将空白或零工具答复判为未完成。

### 2026-12-22

**English**

- **Switching models keeps far more of the chat.** The next model gets the recent turns, one line for each older turn, the files changed most recently and the steps still open. Long histories are read in pages. This includes ten fixes ported from upstream.
- **Assigned peers get a short brief** instead of the whole coordinator manual, and cannot start further threads.
- **Fewer, longer waits.** One call can wait for up to five peers, for up to 4.5 minutes (Codex, Claude) or 165 seconds (Antigravity), and can bring back a short finished answer.
- **Usage checkpoints for Codex coordinators.** A turn that grows large gets a reminder to batch reads and reuse evidence. It never stops work or skips a check.
- **Narrow reviews.** A reviewer can be asked for a regression check or a wording check only. Whether its findings held up is stored on your machine and used to choose the next reviewer.
- **Separate experiment threads** for prediction, scoring and analysis, at most five active at once.
- **Sidebar.** Long idle lists fold into history, and each header shows how many threads are current and how many are in history.
- **Codex credits stay off by default.** See [Codex credits](#codex-credits--codex-积分).

**中文**

- **换模型时带得走更多内容**：最近几轮原文、更早每轮一行要点、最近改过的文件、没做完的步骤都会交给新模型。很长的聊天分页读取。其中十个修复移植自上游。
- **受派的同伴只收到一份简短说明**，不再附带整份总控手册，也不能再开新会话。
- **等得更久、次数更少**：一次最多等五个同伴，Codex 和 Claude 最长 4.5 分钟，Antigravity 最长 165 秒，还能直接带回较短的最终答复。
- **Codex 总控的用量提醒**：一轮变得很大时，提醒合并读取、复用证据。不会中止工作，也不会跳过检查。
- **范围更小的审查**：可以只请审查者复查回归或只看措辞。结论是否站得住会记录在你的电脑上，用来挑选下一位审查者。
- **实验分开进行**：预测、评分、分析各用一个单独的会话，最多同时五个。
- **侧边栏**：长期空闲的会话收进历史，标题上分别显示当前和历史的数量。
- **默认不花 Codex 积分**，见 [Codex 积分](#codex-credits--codex-积分)。

---

## Architecture

```mermaid
flowchart TD
    User["User / Researcher"] --> Coord["Coordinator Thread"]
    Coord -->|"t3_thread_launch / delegate_task"| Guard["Quota & Ownership Guard"]

    subgraph QuotaSelfHealing["Multi-Source Quota Guard"]
        Guard --> FreshCheck{"Snapshot > 15m old?"}
        FreshCheck -->|"Yes"| Probe["On-Demand refreshUsage Probe"]
        FreshCheck -->|"No"| Floor["Enforce >= 5% 5h & Weekly Floor"]
        Probe --> Floor
    end

    Floor --> Router["Role & Blind-Review Router"]
    Guard --> Locks["Disjoint writePaths & Resource Locks"]

    subgraph TriadCouncil["Cross-Family Peer Council (Warm Seats)"]
        Router -->|"Architecture / Counterexample"| Claude["Claude Code Family"]
        Router -->|"Backend / Stats / Audit"| Codex["Codex CLI Family"]
        Router -->|"Planning / Multimodal / Synthesis"| Gemini["Antigravity / Gemini Family"]
    end

    Claude & Codex & Gemini --> MediaGuard["3-Layer 24 MiB Media Budget Recovery"]
    MediaGuard --> Sidebar["Execution-Role Sidebar (Active vs Auto-Folded Completed)"]
```

---

## Key Enhancements

### 1. Role-Based Visible Peer Council & Research Triangulation

- **11 Purpose-Built Roles** (`apps/server/src/mcp/toolkits/project/peerCollaboration.ts`):
  - **Engineering Roles**: `planning`, `architecture`, `implementation`, `backend`, `engineering`, `product`
  - **Scientific Research Roles**: `research` (triangulated framing), `methods` (derivations & assumptions), `statistics` (identification, leakage & power checks), `experiment` (reproducible runs & baselines), `paper` (claim-to-evidence audit)
- **Cross-Family Blind Review (`blind: true`)**: Automatically excludes the author's model family and routes verification to an independent provider family with sanitized neutral prompts (no author thesis leakage).
- **Warm Role Seats & Disjoint Write Locks**: Reuses idle role seats per workstream (`context: "reset"` / `fresh: true`) while blocking overlapping `writePaths` or shared `resources` before race conditions can corrupt a working tree.

### 2. Execution-Role Sidebar Grouping & Automatic Subagent Folding

- **Clean Hierarchy at Scale** (`apps/web/src/components/sidebar/sidebarExecutionRoles.ts`): Distinguishes top-level user threads from delegated peers and subagents.
- **Live Status Rollups**: Active delegated runs surface under a compact **Executing Sessions** indicator with live counts, while finished subagents automatically fold into **Completed Subthreads** so 50+ subagent runs never push your active projects off-screen.

### 3. Multi-Source Quota Guard & Stale-Reading Self-Healing

- **Dual-Window Check** (`apps/server/src/mcp/dispatchQuota.ts`): Checks both 5-hour burst windows and 7-day rolling windows across native provider snapshots and local CLIProxy usage telemetry before dispatching background/peer work. Gemini keeps a 5% reserve in both windows. Codex needs a current weekly reading.
- **On-Demand Stale Snapshot Refresh** (`apps/server/src/mcp/dispatchQuota.ts`): Background maintenance polls pause when no UI client is actively focused. During long unattended runs, if a cached reading is older than 15 minutes, the dispatch guard asks Gemini, Codex or Claude for a new one instead of falsely skipping a healthy provider.

### 4. Three-Layer Antigravity 24 MiB Inline Media Budget Recovery

- **Layer 1 — Pre-Flight Guidance**: Warns multimodal agents to downsample preview audio/contact sheets before accumulating inline base64 payloads.
- **Layer 2 — Proactive Turn Tracking**: Monitors cumulative inline media bytes across checkpoints and rotates before hitting the 24 MiB hard request ceiling.
- **Layer 3 — Post-Overflow Self-Healing** (`apps/server/src/provider/acp/AntigravityAcpSupport.ts`): Detects `request inline media budget exceeded` (`25,165,824` bytes) and transparently starts a fresh provider session seeded with the thread's preserved text context on the very next turn.

---

## 核心增强特性（中文说明）

| 模块                             | 解决的实际痛点                                                                    | 核心机制与代码位置                                                                                                                                                                               |
| :------------------------------- | :-------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **可见同伴议会与盲审互证**       | 单一模型容易顺着自身盲区自圆其说；普通并行改同一文件会互相覆盖                    | 内置 6 类工程角色 + 5 类科研角色；支持 `blind: true` 跨家族盲审（自动排除作者所属模型家族）与 `writePaths` / `resources` 互斥写锁（`apps/server/src/mcp/toolkits/project/peerCollaboration.ts`） |
| **侧边栏执行角色分组与自动折叠** | Swarm / 多智能体并发开启几十个子会话后，左侧项目树彻底没法看                      | 自动识别顶层主控会话、活跃执行会话与已完结子代理；运行中紧凑聚合计数，完成后自动收起归档（`apps/web/src/components/sidebar/sidebarExecutionRoles.ts`）                                           |
| **多源订阅额度守卫与过期自愈**   | 无人值守长跑把单一订阅烧到限流；或后台轮询休眠导致 >15 分钟旧读数误拒健康模型     | 派发前联合校验 5 小时与每周额度（Gemini 预留 5%，Codex 必须有最新的周额度读数）；读数过期时按需重新读取（`dispatchQuota.ts`）                                                                    |
| **24 MiB 内联媒体上限三层自愈**  | Antigravity 每次请求重发历史图片/音频/PDF 的 base64，累计超 24 MiB 后整条会话报废 | 事前预算约束 + 事中累计体积预警轮换 + 触顶后自动携带纯文本上下文无缝切换新底层会话（`MediaBudgetRecoveryService.ts`、`AntigravityAcpSupport.ts`）                                                |

---

## Customizing Role Routing / 自定义模型路由

By default, AgentCouncil routes roles across a **Codex + Claude Code + Antigravity (Gemini)** triad so planning, implementation, and adversarial review span distinct model families.

If you only subscribe to **one or two providers** (for example, Codex + Claude only, or Claude Code solo), edit the role catalog mapping in:

- `apps/server/src/mcp/toolkits/project/peerCollaboration.ts`

Each role entry specifies its preferred provider family, model tier, and fallback candidates. Adjusting that table lets every `t3_thread_launch` and `delegate_task` role resolve cleanly against your own installed CLIs.

Claude roles currently expect a **Claude Pro** sign-in. For another Claude plan, change `isClaudeProSubscription` in `apps/server/src/mcp/dispatchQuota.ts`.
Claude 角色目前只认 **Claude Pro** 登录。用其他 Claude 套餐时，改 `apps/server/src/mcp/dispatchQuota.ts` 里的 `isClaudeProSubscription`。

### Codex credits / Codex 积分

When the weekly Codex limit is used up, AgentCouncil stops sending new work to Codex. To let it continue on credits you already have, start the server with:

Codex 周额度用完后，AgentCouncil 不再给 Codex 派新任务。想让它用你已有的积分继续，启动时加上：

```bash
AGENT_COUNCIL_ALLOW_CODEX_CREDITS=1 pnpm dev
```

```powershell
$env:AGENT_COUNCIL_ALLOW_CODEX_CREDITS = "1"; pnpm dev
```

When a completed assignment would start another Codex turn automatically, the coordinator keeps the report pending until the subscription allows it or the server owner has explicitly enabled eligible credits.

执行会话交付后，如果自动通知会启动新一轮 Codex 对话，总控会先核对额度。额度不足时保留待送达的结果，等订阅恢复或服务器管理者明确允许使用符合条件的已有积分。

Credits are real money. They are used only after a fresh reading confirms that the weekly limit is reached, and AgentCouncil never buys any. A Codex chat you run yourself follows the settings of your own ChatGPT account.
积分是真钱：只有最新读数确认周额度用完后才会用到，AgentCouncil 也不会替你购买。你自己直接开的 Codex 聊天，按你 ChatGPT 账户的设置走。

---

## Quickstart / 本地启动

### Prerequisites / 环境准备

- **Node.js** `26.13.1` and **pnpm** `12.14.0`, the versions pinned in `package.json` (or [`vp` / Vite+](https://viteplus.dev))
- At least one supported coding agent CLI installed and authenticated on your machine:
  - **Codex CLI**: `codex login`
  - **Claude Code**: `claude auth login`
  - **Antigravity ACP (`agy`)** or any [ACP-compatible agent](./docs/user/providers-acp.md)

### Run from Source / 源码运行

```bash
# 1. Clone the repository
git clone https://github.com/zthagyamin/agent-council.git
cd agent-council

# 2. Install workspace dependencies
pnpm install

# 3. Start Web UI + Local Orchestration Server (http://localhost:5733)
pnpm dev

# Or launch the Electron Desktop application
pnpm dev:desktop
```

### Run Typecheck & Targeted Tests / 类型检查与测试

```bash
# Typecheck server & web packages
pnpm exec vp run --filter t3 typecheck
pnpm exec vp run --filter @t3tools/web typecheck

# Run orchestration, quota guard, media recovery & sidebar role unit tests
cd apps/server && pnpm exec vp test run \
  src/mcp/dispatchQuota.test.ts \
  src/mcp/toolkits/project/boundedRouting.test.ts \
  src/mcp/toolkits/project/peerRouting.test.ts \
  src/mcp/toolkits/project/peerCollaboration.test.ts \
  src/mcp/toolkits/project/peerSessions.test.ts \
  src/mcp/toolkits/project/handlers.test.ts \
  src/orchestration-v2/ContextHandoffBudget.test.ts \
  src/orchestration-v2/MediaBudgetRecoveryService.test.ts \
  src/provider/CoordinatorBudget.test.ts \
  src/provider/AntigravityProvider.test.ts \
  src/provider/acp/AntigravityAcpSupport.test.ts
```

---

## Credits, License & Trademark Compliance / 致谢、开源协议与商标合规

- **Source Code License**: Released under the **[MIT License](./LICENSE)**.
  - Original upstream code: `Copyright (c) 2026 T3 Tools Inc.`
  - AgentCouncil modifications: `Copyright (c) 2026 zthagyamin and AgentCouncil contributors`
- **Upstream Acknowledgement**: Built upon the outstanding open-source architecture of [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code) (`v0.1.12`).
- **Trademark Policy**: As required by [`TRADEMARK.md`](./TRADEMARK.md), the MIT License covers source code only and grants no rights to T3 Tools, Inc. names, logos, wordmarks, or icons. AgentCouncil uses independent project naming and original vector/raster brand assets, and clearly identifies itself as an unofficial derivative project.
