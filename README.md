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
  <a href="#key-enhancements">Key Enhancements</a> ·
  <a href="#核心增强特性中文说明">中文特性说明</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#customizing-role-routing--自定义模型路由">Role Routing</a> ·
  <a href="#quickstart--本地启动">Quickstart</a> ·
  <a href="./LICENSE">MIT License</a>
</p>

---

## Overview / 项目简介

**English** — Upstream coding-agent GUIs excel at running one model thread at a time, or spawning opaque background subagents that quickly clutter your workspace, silently burn through 5-hour/weekly subscription quotas, or crash long multimodal sessions. **AgentCouncil** extends the MIT-licensed control-plane foundation into a **multi-provider council workspace** for power users who already hold local CLI/ACP subscriptions (**OpenAI Codex**, **Claude Code**, **Google Antigravity / Gemini**, and other ACP agents):

1. **Role-Based Visible Peer Council & Blind Adversarial Review**: One coordinator dispatches specialized visible peer threads or warm background seats across model families (`planning`, `architecture`, `implementation`, `backend`, `engineering`, `product`, `research`, `methods`, `statistics`, `experiment`, `paper`), enforces disjoint `writePaths` / `resources` locks, and runs cross-family `blind: true` verification where a model family never grades its own work.
2. **Execution-Role Sidebar Grouping & Automatic Folding**: Keeps 20–50+ concurrent swarm/subagent sessions organized under collapsible **Executing Sessions** and **Completed Subthreads** drawers instead of flooding your project tree.
3. **Multi-Source Subscription Quota Guard & Stale-Quota Self-Healing**: Evaluates both 5-hour and weekly subscription windows ( keeping a 5% reserve floor ) before launching peers, and automatically refreshes stale (>15 min) provider usage snapshots on demand during long unattended runs.
4. **Three-Layer Antigravity 24 MiB Inline Media Budget Recovery**: Prevents cumulative base64 image/audio/PDF reads from permanently bricking long multimodal threads via pre-flight budget guidance, proactive turn-boundary rotation, and automatic fresh-session text-context recovery.

**中文** — 当你同时拥有 **Codex**、**Claude Code** 和 **Antigravity (Gemini)** 等本地订阅时，单线程聊天很难发挥多模型交叉互证的威力，而朴素的并行子代理又极易遇到三大痛点：**左侧会话栏被几十个子代理刷屏、长跑无人值守时把某个模型的 5 小时/周额度烧穿（或因缓存过期误判额度缺失）、多模态长会话读图/音频累计超过 24 MiB 内联上限后直接报错锁死**。

**AgentCouncil** 在保留本地 Git Worktree、Web/Desktop 极速界面与零 Token 中间商加价的基础上，专门针对高强度多模型工程与科研协作做了深度改造。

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
- **5% Dual-Window Safety Floor** (`apps/server/src/mcp/dispatchQuota.ts`): Checks both 5-hour burst windows and 7-day rolling windows across native provider snapshots and local CLIProxy usage telemetry before dispatching background/peer work.
- **On-Demand Stale Snapshot Refresh** (`apps/server/src/provider/AntigravityProvider.ts`): Background maintenance polls pause when no UI client is actively focused. During long unattended runs, if a cached quota reading ages past the 15-minute freshness window (`MAX_USAGE_READING_AGE_MS`), the dispatch guard triggers a coalesced 5-second `refreshUsage` probe on demand instead of falsely skipping healthy providers.

### 4. Three-Layer Antigravity 24 MiB Inline Media Budget Recovery
- **Layer 1 — Pre-Flight Guidance**: Warns multimodal agents to downsample preview audio/contact sheets before accumulating inline base64 payloads.
- **Layer 2 — Proactive Turn Tracking**: Monitors cumulative inline media bytes across checkpoints and rotates before hitting the 24 MiB hard request ceiling.
- **Layer 3 — Post-Overflow Self-Healing** (`apps/server/src/provider/acp/AntigravityAcpSupport.ts`): Detects `request inline media budget exceeded` (`25,165,824` bytes) and transparently starts a fresh provider session seeded with the thread's preserved text context on the very next turn.

---

## 核心增强特性（中文说明）

| 模块 | 解决的实际痛点 | 核心机制与代码位置 |
| :--- | :--- | :--- |
| **可见同伴议会与盲审互证** | 单一模型容易顺着自身盲区自圆其说；普通并行改同一文件会互相覆盖 | 内置 6 类工程角色 + 5 类科研角色；支持 `blind: true` 跨家族盲审（自动排除作者所属模型家族）与 `writePaths` / `resources` 互斥写锁（`apps/server/src/mcp/toolkits/project/peerCollaboration.ts`） |
| **侧边栏执行角色分组与自动折叠** | Swarm / 多智能体并发开启几十个子会话后，左侧项目树彻底没法看 | 自动识别顶层主控会话、活跃执行会话与已完结子代理；运行中紧凑聚合计数，完成后自动收起归档（`apps/web/src/components/sidebar/sidebarExecutionRoles.ts`） |
| **多源订阅额度守卫与过期自愈** | 无人值守长跑把单一订阅烧到限流；或后台轮询休眠导致 >15 分钟旧读数误拒健康模型 | 派发前联合校验 5 小时与每周额度（预留 5% 安全底线）；发现读数过期时按需发起 5 秒合并式实时探测（`dispatchQuota.ts`、`AntigravityProvider.ts`） |
| **24 MiB 内联媒体上限三层自愈** | Antigravity 每次请求重发历史图片/音频/PDF 的 base64，累计超 24 MiB 后整条会话报废 | 事前预算约束 + 事中累计体积预警轮换 + 触顶后自动携带纯文本上下文无缝切换新底层会话（`MediaBudgetRecoveryService.ts`、`AntigravityAcpSupport.ts`） |

---

## Customizing Role Routing / 自定义模型路由

By default, AgentCouncil routes roles across a **Codex + Claude Code + Antigravity (Gemini)** triad so planning, implementation, and adversarial review span distinct model families.

If you only subscribe to **one or two providers** (for example, Codex + Claude only, or Claude Code solo), edit the role catalog mapping in:

- `apps/server/src/mcp/toolkits/project/peerCollaboration.ts`

Each role entry specifies its preferred provider family, model tier, and fallback candidates. Adjusting that table lets every `t3_thread_launch` and `delegate_task` role resolve cleanly against your own installed CLIs.

---

## Quickstart / 本地启动

### Prerequisites / 环境准备

- **Node.js** `>= 24.12.0` and **pnpm** `>= 11` (or [`vp` / Vite+](https://viteplus.dev))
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
pnpm --filter t3 typecheck
pnpm --filter @t3tools/web typecheck

# Run orchestration, quota guard, media recovery & sidebar role unit tests
cd apps/server && pnpm exec vp test run \
  src/mcp/dispatchQuota.test.ts \
  src/mcp/toolkits/project/peerCollaboration.test.ts \
  src/mcp/toolkits/project/peerSessions.test.ts \
  src/mcp/toolkits/project/handlers.test.ts \
  src/orchestration-v2/MediaBudgetRecoveryService.test.ts \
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
