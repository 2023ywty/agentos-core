# 第 1 轮架构碰撞：Antigravity 初始方案

> 阶段：立项初期方案探讨（第 1 轮）｜核心立场：**三条路线对比，引入开源 Harness 与 ACP/MCP 协议 + `git worktree` 隔离**。

如果你的核心目标是 **“做 Agent 和 Harness 的编辑与调度”**，我的明确建议是：

> **选路线 3：开源调度（或轻量化可控内核）+ 开源 Harness（统一走 ACP/MCP 协议）+ 真实沙箱**；  
> 不要直接基于成品开源 AgentOS 二次开发，也不要原样照搬本仓库 2.0 的执行层。

原因很简单：**“Agent 与 Harness 的编辑和调度”本身就是你的核心竞争力（Core Domain）**，必须完全掌握在自己手里；而底层的 **Harness 运行循环**和**隔离沙箱**是极易过时、又极其繁琐的基础设施，应该直接站在成熟开源项目的肩膀上。

---

### 一、三条路线横向对比

| 维度 | 路线 1：基于本仓库 `agent-os 2.0` | 路线 2：基于成品开源 AgentOS（OpenHands / Emdash / Vibe Kanban） | 路线 3：开源调度 + 开源 Harness 组合（推荐） |
| --- | --- | --- | --- |
| **Agent 编辑** | 已有版本化 Agent + Git Blob 锁定 Skills，底子很好 | 偏向任务看板/固定角色，深度自定义模型与版本治理受限 | 可完全按需设计 `AgentSpec`（版本、Prompt、Skills、MCP、预算、权限） |
| **Harness 编辑** | **最差**：2.0 把 CLI 工具全禁了，执行契约写死为“喂 12 文件→吐 JSON” | **较差**：Harness 和 UI/控制面强耦合，改内部机制要和上游架构打架 | **最好**：Harness 是一等可插拔对象，既能编排外部 CLI，也能深度改开源 Harness |
| **调度能力** | 单机 SQLite 状态机极稳，但只支持线性队列 + 简单子任务，无 DAG | 自带 Worktree/PR 闭环，但调度模型偏向固定研发流 | 可按规模选 SQLite 状态机或 Temporal/Restate 耐久工作流（支持 DAG/重试/长时恢复） |
| **跨平台（Windows）** | 2.0 执行层和锁文件硬编码 POSIX，Windows 不可直接跑 | Docker/WSL2 方案较成熟 | 用 Docker/WSL2 沙箱 + 跨平台协议，Windows/macOS/Linux 通吃 |
| **研发投入比** | 需推倒重写整个 `runtime`/`workspace` 层并拆 `core.ts` | 前期快，后期 70% 精力花在绕开上游假设 | 架构最干净，所有精力聚焦在“编辑 + 调度”核心价值上 |

---

### 二、最推荐的两个落地配方（按规模二选一）

#### 配方 A：本地优先 / 个人或小团队 / TypeScript 全栈（最快出成果）

**架构思路**：**“借鉴/抽取 2.0 的控制面工程范式 + 彻底换掉它的执行层”**

1. **控制平面 & 调度内核（自研可控，复用 2.0 精华）**
   - 直接复用本仓库 `agent-os/src/storage/migrations.ts` 的 SQLite `STRICT` + `WAL` + 乐观锁 + 幂等键 + Outbox + 审计 + 快照恢复设计，但**去掉 v1 遗留与 `m2_/m3_` 历史表名**，从一开始就以 `AgentSpec`、`HarnessSpec`、`Workflow/Run` 为一等公民建模。
2. **Harness 接入与编辑层（ACP 协议 + OpenCode）**
   - **对外统一采用 ACP（Agent Client Protocol，JSON-RPC over stdio）+ MCP**：写一套标准适配器，就能同时调度 **OpenCode（`opencode acp`）**、**Goose**、**Claude Code**、**Codex CLI**，原生获得流式工具轨迹、会话续接和**运行时工具权限拦截**（不用再像 2.0 那样一刀切禁用工具）。
   - **需要深度编辑 Harness 内部行为时**（如自定义上下文组装/压缩、工具白名单、Hook、停止条件、验证器）：以 **OpenCode**（TypeScript、开源、模型无关、原生 ACP）作为默认可编辑开源 Harness 底座。
3. **隔离与验证层（Worktree + Docker）**
   - 用真正的 **`git worktree`**（替代 2.0 的全量 `git clone`）+ **Docker / DevContainer** 提供统一沙箱，让 Agent 在隔离环境里真正能搜全仓、跑 `pnpm test` / `pytest` / 构建并自我修复，同时兼容 Windows（WSL2）与 macOS/Linux。

#### 配方 B：平台级 / 多人多机 / 复杂多 Agent DAG 编排

如果你的目标不是单机工具，而是面向团队或长时间无人值守的复杂多 Agent 编排平台：

1. **开源耐久调度内核**：选 **Restate**（轻量、TypeScript/Go 友好、极适合 Agent 长时等待人工审批与工具重试）或 **Temporal**（工业界耐久执行天花板，适合大规模 DAG、定时巡检、崩溃无损续跑）。
2. **开源 Harness 引擎**：
   - Python 技术栈首选 **OpenHands Software Agent SDK**（目前开源软件工程 Harness 成熟度最高，自带事件流、沙箱抽象与 ACP 互操作）；
   - TypeScript 技术栈首选 **OpenCode + ACP**。
3. **沙箱提供层**：抽象统一的 `SandboxProvider` 接口，本地接 **Docker**，云端/并发扩展接 **Daytona / E2B / Firecracker**。
4. **你重点自研的部分**：**Agent & Harness Studio（编辑、版本化、Diff、评估回放）+ 调度控制台（队列、审批、成本预算、实时日志观测）**。

---

### 三、给你的 3 条关键避坑建议

1. **不要在 `agent-os 2.0` 现有的“无工具 JSON Runtime”上叠加功能**  
   2.0 的控制面代码（数据库约束、并发锁、防 Git 注入、审批防篡改、压测脚本）非常值得精读和借鉴，但它的 `runtime.ts` / `codex.ts` / `workspace.ts` 是为了规避沙箱而做的权宜之计。一旦你在那套契约上继续开发，你的 AgentOS 永远只能做“小文件文本补全”，做不出真正的 Agent 调度平台。
2. **把“Harness 编辑”拆成清晰的三层抽象，别和具体 CLI 耦合**  
   从第一天起就在数据模型里把这三个对象解耦：
   - **Agent**：角色、System Prompt、Skills、MCP 工具集、模型偏好、Token/费用预算；
   - **Harness**：执行引擎（ACP/OpenCode/Claude Code/Codex/OpenHands SDK）、工具策略、上下文与重试规则、前/后置 Hook、自动验证门禁（lint/test）；
   - **Sandbox**：Worktree / Docker / 远程容器与网络/文件权限边界。
3. **先打通“单任务真沙箱 + 流式观测 + 人工审批工具调用”最小闭环**  
   不要一开始就做飞书多 Bot、3D 办公室或硬件联动。先把 **“编辑一个 Agent + 选定一个 Harness 配置 → 派发到 Worktree/Docker 沙箱 → 实时看到工具调用与测试通过 → 人工审批落盘/提 PR”** 跑顺，后面接飞书、Cron、多 Agent 协作只是顺手加渠道和调度策略的事。

如果你已经确定了偏好的技术栈（TypeScript 还是 Python）和目标形态（本机工具还是团队服务），我可以进一步帮你画出具体的目录骨架和核心数据契约。
