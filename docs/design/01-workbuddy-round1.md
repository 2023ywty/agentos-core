# 第 1 轮架构碰撞：WorkBuddy 初始方案

> 阶段：立项初期方案探讨（第 1 轮）｜核心立场：**选契约、不选基座；借鉴 `agent-os 2.0` 约束，不 fork 上游分支**。

## 一、先说明“调度”指哪种，否则答案会跑偏

你的“Agent 和 Harness 的编辑和调度”，可能有两种含义，2.0 只支持第一种：

| 调度语义 | 表现 | 2.0 现状 |
|---|---|---|
| **绑定式**：Agent 是一个版本化配置，它绑定哪个 harness 也是配置的一部分；换 harness = 发新版本 | 你在 UI 里改一个 Agent，从 codex 换到 claude，这是新版本，旧 Run 保留旧绑定 | ✅ 已实现（`agents.ts` 的 `runtimeId` 是 `AgentSettings` 字段，`m5_agents` 存版本） |
| **路由式**：同一任务按能力/成本/可用性分发到不同 harness，Agent 不绑死 | “这个任务要长上下文 → 排给 codex；那个要读代码库 → 排给 opencode” | ❌ 被显式禁止（`core.ts:218` `assertAgentPolicy`：`指定 Runtime 与 Agent 绑定不一致` 直接 422） |

所以第一个问题：**你要的是“编辑 agent 时顺带选 harness”，还是“调度器自己选 harness”？** 前者 2.0 已经对了，后者要改契约。

## 二、三个选项真正给你什么

| | 2.0 | OpenHands SDK | Temporal + codex/opencode |
|---|---|---|---|
| 给你**上半层**（Agent 定义、版本、审批、验收、审计） | ✅ 全部，34 张表已建 | ❌ 没有。Agent 是**代码对象** `Agent(llm=, tools=[...])`，没有“编辑”语义 | ❌ 完全没有，你得自己建 |
| 给你**下半层**（workspace 抽象、事件流、沙箱、工具） | ❌ 只有本地 git clone + 调用 CLI | ✅ 顶级：Workspace 三实现可换、typed events、action risk assessment、OpenAPI + TS client | ⚠️ 只给持久化原语，执行层还得自己拼 |
| 给你**调度原语** | ⚠️ 手写 lease + CAS + 串行，单机够用 | ❌ 在另一个仓库（automation），且是 cron/webhook 触发 | ✅ 确定性重放、幂等、版本化、长挂起 |
| 你要付的代价 | 自己补 Windows 兼容、上游是别人的实验分支 | 在 Python 对象外面再造一层“配置→代码”编译器，等于两套数据模型 | 单机引入 Temporal server（Go 二进制 + DB + UI），**代码总量不减**，只是换了地方写 |

看清楚这张表：**三个选项各自缺的正好是另一个的强项**。所以“选哪个当基座”这个问法本身有问题。

## 三、我的推荐：选契约，不选基座

**基座应该是“谁拥有契约”，不是“谁执行得最好”。** 你的产品本体不是 harness，而是那套**Agent 版本 + Task/Run 状态机 + 人工闸门 + 交付验收**——这四样正好是 2.0 唯一已经写进 schema 的东西，也是 OpenHands 和 Temporal 都没有的东西。

所以：**以 2.0 为蓝本，但不要 fork 它的分支。**

具体说，是「抄契约，不抄仓库」：

- 2.0 是 jaguarliuu 的并行实验分支，37 个提交、单人每天改 schema、落后 main 35 个提交。你 fork 它，就永久背合并成本，还要替别人的设计背锅。
- 正确做法：在你自己拥有 main 的仓库里新建实现，把 `migrations.ts`（439 行）和 `core.ts` 的状态机搬过来当起点，**搬完就归你**。两三天能搬完，之后不用再跟上游。

搬完之后立刻做三件“扶正契约”的事，这三件不是优化，是**你产品定义的一部分**：

1. **Runtime 注册表 + 能力声明**。现在 `detectClaude/detectCodex` 硬编码在 `start.ts:44`，`Runtime` 接口只有 7 个字段。改成：每个 runtime 自报 `canWrite / canResume / canPlan / canStream / cost`，注册表从配置或目录扫描发现。**这一改，“接入一个新 harness”变成加一个文件，而不是改三处代码。**
2. **给 `run()` 加事件回调**。现在它只返回终态 `{summary, edits, nativeId, plan}`，跑十分钟 UI 只能显示“运行中”。加一条 `onEvent(phase, detail)` 通道，写进 `task_run_events`——这是 OpenHands typed events 的最小可用版本，也是“编辑 harness”时唯一能让你判断它干活好不好的东西。
3. **放开 `assertAgentPolicy`**，允许任务指定 runtime（默认取 agent 绑定值），并在 `m2_runs` 里记本次实际用的 runtime。这就是“路由式调度”的全部改动——十几行，比引入 Temporal 便宜两个数量级。
这样切分之后，“选哪个基座”就消失了：**只有契约层需要你永久拥有，实现层随时可换**。codex 已经在里面了；什么时候要容器隔离，就写一个 `openhands-runtime.ts` 指向它的 Agent Server（它已经有 REST/WS + OpenAI 兼容网关），上层一行不改。

## 四、我为什么不推荐另外两条

**OpenHands SDK 当基座**：它的 Agent 是**代码对象**，没有“编辑”这个概念。你要做编辑器，就得在 Python 对象外面再造一层 `配置 → Agent(...)` 的编译器和一套版本表——那等于同时维护两套数据模型，而且它的 OpenAPI 一动你就得跟。**它最适合当“第四个 runtime”，不适合当骨架。**

**Temporal + 开源 harness**：它给你的是持久化原语，不是产品。你得自己建定义存储、版本表、审批表、验收状态机、UI——**代码总量不减，只是从 `core.ts` 挪到 activity 里**。而且单机自用要额外跑 Temporal server（Go 二进制 + 数据库 + UI），对一个“自己用的工作台”是净负担。它的价值只在一种情况下兑现：**挂起几天等审批、跨机器重启要强一致重放**——你现在没有这个需求。

## 五、什么情况下我会改口

给我四个里任意一个成立，上面这套就不成立：

1. 你要**多租户**或给外部人装 → 必须有沙箱，直接以 OpenHands SDK 为执行层甚至骨架；
2. 要接 **5 个以上 harness**，且每个都需要工具级轨迹 → 自己做事件模型不划算，用它的 typed events；
3. 需要 **Windows/macOS 双端分发** → 2.0 现在连 Windows 都跑不起来（5 处 POSIX 权限位 + 2 处 `process.platform` 白名单），你得先补，这部分工作量不小；
4. 任务**单次运行超过 1 小时**或需要跨天挂起 → 手写租约+对账开始撑不住，那时引 Temporal 才值。

## 六、如果认这个方案，第一周就做三件事

1. 把 `migrations.ts` + `core.ts` 搬进你自己的仓库（**不 fork 2.0 分支**），顺手补 Windows 那两类补丁；
2. `Runtime` 加能力声明 + 注册表，`run()` 加事件回调写 `task_run_events`；
3. 放开 `assertAgentPolicy` 的 runtime 一致性校验，改成“任务可覆盖、默认取绑定、Run 记录实际值”。

做完这三件，你就有了一个**能改 Agent、能换 Harness、能审能验**的骨架，第三周就能拿你的 dsh 当第二个实现去验证接口是不是真的够用——**接口只有被第二个实现撞过才算设计完**。

一句话：**别把 AgentOS 建在 harness 上，建在“描述 agent 和 harness 的那份 schema”上；2.0 是这份 schema 目前最好的公开草稿，但它只值得抄，不值得 fork。**
