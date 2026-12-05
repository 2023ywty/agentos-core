# 第 2 轮架构碰撞：Antigravity 源码复核与修正

> 阶段：深入复核 `agent-os 2.0` 源码后的第 2 轮修正｜核心结论：**单机阶段不接开源调度引擎（Temporal/Restate），坚持自研 SQLite 调度 + 接入标准化开源 Harness**。

深入读完 2.0 的核心源码（`agent-os/src/storage/migrations.ts`、`agent-os/src/v2/core.ts`、`agent-os/src/v2/agents.ts`、`agent-os/src/v2/skills.ts`、`agent-os/src/v2/scheduler.ts`、`agent-os/src/v2/runtime.ts`、`agent-os/src/v2/codex.ts`）以及设计文档（`agent-os/docs/v2/02-Architecture.md`、`agent-os/docs/v2/05-Plugin-SDK.md`）后，我的判断比上一轮更明确、也更具体了：

> **这两个问题的答案是相反的：**
> - **开源调度：不需要接入**（单机/小团队阶段，2.0 的 SQLite 调度范式已经远比引入 Temporal/Restate 划算）。
> - **开源 Harness：需要接入**（必须用开源 Harness / 标准协议替换掉 2.0 现有的执行层，不能继续沿用 2.0 的无工具包装）。

下面给你拆解看完源码后的真实依据。

---

### 一、为什么「不需要」接入开源调度？

逐行看完 `agent-os/src/v2/scheduler.ts`（仅 185 行）和 `agent-os/src/v2/core.ts` (L705–L741) 的 `kick()` / `recover()` 后，结论非常清晰：**2.0 的调度层本身就是这套代码最成熟、性价比最高的部分。**

1. **它用极少的代码就解决了单机 Agent 调度的 90% 痛点**：
   - **定时调度**（`LocalScheduler`）：基于 `croner` + SQLite，185 行就做完了 `once/interval/cron`、时区校验、停机跳过不盲目补跑、防重叠跳过、`m3_schedule_firings` 幂等去重、锁定 Agent 版本与显式升级。
   - **并发与队列控制**（`kick()`）：不到 40 行 SQL，就实现了全局并发上限、已审批 Run 优先、同 Session 严格串行、停用 Agent 自动暂停队列、恢复启用自动继续。
   - **崩溃恢复**（`recover()`）：重启自动识别在途 Run、标记中断并阻塞同会话后续排队任务，防止盲目覆盖。
2. **你真正缺的调度能力，自研只要几百行，引入 Temporal 反而亏本**：
   - **路由式调度**：放开 `agent-os/src/v2/core.ts` (L222–L227) 的 `assertAgentPolicy`，在 `task_runs` 上记录本次实际选中的 Harness，十几行改动。
   - **多 Agent 编排 / 轻 DAG**：2.0 目前只硬编码了 `m3_plan_jobs`（产品）和 `m3_reviews`（审查）两种父子任务；如果你要通用 DAG，完全可以按 `agent-os/docs/v2/02-Architecture.md` (L124) 的规划，在同一个 SQLite 事务里加一张 `workflow_nodes / edges` 表支持 `agent / condition / approval / parallel / notify`，零外部运维组件。
3. **唯一需要引入开源调度（Temporal / Restate）的触发条件**：
   - 只有当你明确要做**多机分布式 Worker 抢占调度**，或**单条工作流需要挂起数天并跨版本做严格确定性重放**时，才值得引入。否则就是净运维负担。

---

### 二、为什么「需要」接入开源 Harness？

深入对比 `agent-os/docs/v2/05-Plugin-SDK.md` (L40–L56) 和实际源码 `agent-os/src/v2/runtime.ts` / `agent-os/src/v2/codex.ts` 后，能看清一个关键事实：**连 2.0 作者自己在设计文档里都知道真正需要什么，只是代码实现时为了躲开沙箱做了极限妥协。**

1. **2.0 现有执行层的“真实面目”根本撑不起你的目标**：
   - `agent-os/docs/v2/05-Plugin-SDK.md` (L40–L56) 原本规划的 `RuntimeAdapter` 是流式事件（`AsyncIterable<RuntimeEvent>`）、工具追踪（`tool_started/tool_completed`）、原生审批（`approval_requested`）和多种沙箱模式；
   - 但落到代码里，`agent-os/src/v2/runtime.ts` (L68–L73) 和 `agent-os/src/v2/codex.ts` (L71–L116) 硬编码了一大堆极易失效的 CLI 实验参数（甚至手拼了 `chatgpt.com/backend-api/codex` 的 Toml 配置），禁掉了所有工具，强制人类手选 1–12 个文本文件（`policy: 'selected-text-files-v1'`）。
   - 如果你的核心任务是 **“编辑和调度 Agent 与 Harness”**，留着这层执行器，你编辑的只是“不同提示词的文本补全器”，根本不是现代 Harness。
2. **不要从零手写通用 Harness，也不要只靠手搓 CLI Flag**：
   - 一个真正能干活的 Harness 需要处理：多模型上下文压缩、工具循环、LSP/检索、错误自愈、流式事件、运行时工具权限拦截、沙箱隔离。自己写一套无底洞，会直接吞掉你做“编辑与调度平台”的全部精力。
   - **正确做法是把开源 Harness 当“可插拔后端”接进来，而不是当项目基座**：
     - **协议层**：按 `agent-os/docs/v2/05-Plugin-SDK.md` (L40–L56) 的流式 `RuntimeAdapter` 契约，优先实现一个 **ACP（Agent Client Protocol）适配器**——一次对接即可统一驱动 **OpenCode**、**Goose**、**Claude Code / Codex（ACP 模式）**，原生拿到流式轨迹和运行时权限回调。
     - **深度可编辑 Harness 层**：当你不仅要“切换 Harness”，还要在 UI 里**编辑 Harness 的工具白名单、MCP、Hook、沙箱策略、模型配置**时，**OpenCode**（TypeScript、原生 ACP、模型无关）是最契合的开源后端；需要云端/强容器隔离时，再把 **OpenHands Agent Server / SDK** 接成另一个 `RuntimeAdapter`（和你自己的 `dsh` 平级）。

---

### 三、最终修正后的落地蓝图

| 层级 | 决策 | 具体怎么做 |
| --- | --- | --- |
| **控制面与配置契约** | **自研（借鉴 2.0，不 fork）** | 抽取 2.0 最精华的 `agent-os/src/storage/migrations.ts`、`agent-os/src/v2/agents.ts`、`agent-os/src/v2/skills.ts` 范式到你自己的新仓库：保留 `STRICT` 表、版本不可变快照、Git Blob 锁 Skill、乐观锁、幂等键、Outbox、审计；**删掉 `m2_/m3_` 历史前缀和 `paths_json` 强制绑定**，新增版本化的 `harnesses` 配置表。 |
| **调度层** | **自研（不接开源调度）** | 沿用 2.0 的 **SQLite 事务队列 + `croner`**，放开 `assertAgentPolicy` 支持路由式调度，后续按需加轻量 DAG 表。 |
| **执行层（Harness + 沙箱）** | **接入开源 Harness** | 扔掉 2.0 的 `selected-text-files-v1` 执行循环；实现流式 `RuntimeAdapter`（`start / onEvent / onApproval / cancel`），通过 **ACP** 接入 **OpenCode / Goose / Claude Code / Codex**（以及你自己的 `dsh`），工作区用 **Git Worktree + Docker 沙箱**（顺手彻底解决 2.0 在 Windows 跑不起来的问题）。 |

**一句话结论**：深度看完 2.0 后，最精准的组合其实是 **“2.0 的控制面与 SQLite 调度范式（自己掌控，不接开源调度） + 标准化开源 Harness（ACP / OpenCode / 可选 OpenHands 适配器 + Worktree/Docker 沙箱）”**。这样既不背 2.0 仓库和 Temporal 的重包袱，又不被 2.0 阉割的执行层锁死上限。
