# AgentOS 架构共识（施工版 v1）

> 更新时间：2026-12-05（经多轮交叉核实与 9 处结构性修正后收口）  
> 增补：2026-12-05 v1.1 —— 补 6 条「列级」共识（S1–S6，随文批注），DDL 见**附录 A**  
> 核心目标：**构建以「Agent 与 Harness 的编辑和调度」为核心任务的 AgentOS，明确已冻结的主干决策与待实测的前置门槛。**

---

## 一、对现有 `agent-os 2.0` 的核实与处置

经逐行核对源码，`agent-os 2.0` 是一份**“控制平面工程素养极高，但执行层被安全策略过度受限”**的实验分支。我们的处置原则是：**不 fork 仓库，也不直接抄代码，而是以 2.0 的约束为清单，在新仓库重画 Schema。**

| 维度 | 2.0 现状（已核实） | 处置策略 |
| --- | --- | --- |
| **约束与治理纪律** | SQLite `STRICT` 表、复合外键、乐观锁、幂等键、版本化 Agent + Git Blob 锁定 Skills、审批/验收/审计、Outbox | **保留清单**：逐条审视这些约束在双模式 + 多 Harness 下是否仍成立，然后重画干净 Schema |
| **历史包袱与硬编码** | `m2_`/`m3_`/`m5_` 表前缀、`paths_json` 强绑定、`source IN ('agents','claude')`、`policy: 'selected-text-files-v1'` | **彻底剥离**：绝不连债一起搬运 |
| **单机调度底座** | SQLite 事务队列 + `croner`（约 250 行），支持并发上限、同 Session 串行、已审批优先、停用暂停队列、定时去重 | **沿用底座，重做策略**：单机足够稳，重点自研业务调度 Policy |
| **执行层（Runtime）** | Claude 传 `--tools ''`，Codex 传 `--sandbox read-only`，手选 1–12 文件/48KB 上限、吐全量替换 JSON、无流式事件 | **彻底作废**：替换为协议无关的流式 `RuntimeAdapter` |
| **工作区与跨平台** | 实为 `git clone --no-local`（全量复制对象库）；硬编码 `darwin`/`linux` 与 POSIX 权限位 / 负 PID 强杀，Windows 不可运行 | **重写**：改用 `git worktree add` + 按需容器，原生跨 Windows / macOS / Linux |

---

## 二、已冻结的四条核心主干决策

### 1. 拥有上层契约，不选成品 AgentOS 当骨架
- **不以 OpenHands / Emdash / Vibe Kanban 为骨架**：OpenHands SDK 的 Agent 是代码对象，缺少一等“配置编辑与版本化”语义；二次开发成品平台会把大量精力耗在与上游假设对抗上。**OpenHands 适合作为可插拔的 `OpenHandsAdapter`，不适合做骨架。**
- **独立新仓库拥有自己的 `main`**：Agent 版本、Harness 版本、Task/Run 状态机、调度策略、审批闸门、交付验收与审计，必须沉淀在自己完全掌控的 Schema 中。

### 2. 不接入开源调度引擎（现阶段明确拒绝 Temporal / Restate）
- **调度首先是 Policy 问题，不是引擎选型问题**：Agent × Harness × 沙箱的匹配规则、并发槽位、审批挂起让出运行位、任务级路由覆盖，无论用 SQLite 还是 Temporal 都必须自己写。
- **正视 2.0 `recover()` 的局限**：2.0 的 `recover()` 只是**诚实放弃**（标记中断并阻塞同会话），在 40 分钟的 Agentic 长任务里不可接受。但解法不是急着上 Temporal，而是 **Worktree 中途 checkpoint commit + `task_run_events` 摘要落库**，支持两级恢复：
  - **L1（Adapter 支持 `session/load`）**：原地恢复原生会话；
  - **L2（不支持 `session/load`）**：基于最新 checkpoint commit 的 Worktree 状态 + 历史事件摘要，新开会话做**有状态续接（Stateful Continuation）**，不白烧前期成果。
- **改口条件**（按任务生命周期与拓扑，而非按团队人数）：仅当出现**多机分布式 Worker 抢占**，或**单任务需跨天挂起并在多次进程升级间强一致确定性重放**时，再引入 Temporal / Restate。

> [!WARNING]
> **S1 · checkpoint 会改变验收基线，必须钉死 `base_sha`**
>
> `L2` 的 checkpoint commit 一旦推进分支，验收 diff 的起点就成了一个**隐含选择**：从 `base` 算是全部改动，从「最后一次 checkpoint」算只剩最后一段——前 30 分钟的工作会静默地从验收面板消失。
> - `task_runs` 增加 `base_sha TEXT NOT NULL`（run 开始时的 worktree HEAD），验收一律 `git diff <base_sha>..HEAD`；
> - checkpoint **不要 `commit` 到分支**，用 `git commit-tree` + `git update-ref refs/agentos/ckpt/<run_id>/<n>` 存侧引用，否则导出的补丁里会混进 N 个 wip 提交；
> - **「历史事件摘要」必须是确定性的**：改了哪些文件 / 跑了什么命令 / 退出码 / 未决项，从 `task_run_events` 提取；LLM 只负责压缩文本块，不参与「上一轮做到哪」的判定——否则软判断就进了状态迁移，与「判定与结算用确定性代码」的锚点冲突。

### 3. 协议无关的 `RuntimeAdapter`：接入外部 ACP，不 fork 上游 Harness
- **抽象协议无关的 `RuntimeAdapter`，而不是绑定单一协议**：在控制面与具体执行引擎之间抽一层薄抽象，下面并列挂 `AcpAdapter`（覆盖支持 ACP 的外部 Agent）、`OpenHandsAdapter`（HTTP/WS + OpenAPI）以及可选的只读提案适配器。
- **优先走 ACP 接入外部 Harness，绝不 fork OpenCode 等高频仓库**：控制面一年变一次，Harness 一个月变一次，fork 上游 Harness 等于背上复利债务。外部 Harness（`claude-code-acp`、`codex-acp`、`opencode acp`、`goose`）统一作为配置驱动的后端接入。
- **清醒看待自研 ACP Server 的成本**：ACP 只规定接口，不帮你写工具循环、上下文压缩与中断语义——**写 ACP Server 的 80% 工作量就是写 Harness（工时按月算，不按适配器算）**。因此第一阶段不急着自研 `dsh`，先用外部 Adapter 把上层契约和调度跑顺。

### 4. 原生跨平台起步
- Windows / macOS / Linux 通用实现从第一天落位，不搬运 2.0 中任何 POSIX 权限位（`0o077`）与负 PID 进程组强杀代码。

---

## 三、目标架构与职责拆分

### 1. 四层架构图

```mermaid
flowchart TB
  UI["Web / CLI / IM 入口"] --> CP["控制平面 & 上层契约\nProject / Agent版本 / Harness版本 / 审批 / 验收分叉 / 审计"]
  CP --> SCH["自研调度策略层 · SQLite 事务\n共用：路由匹配 / 并发位 / 会话串行 / 挂起让位 / Cron / 轻DAG"]
  SCH --> RAD["协议无关执行抽象 · RuntimeAdapter\n能力协商 / 流式事件 / 权限回调 / 取消语义"]
  RAD --> ACP["AcpAdapter · JSON-RPC over stdio\nclaude-code-acp / codex-acp / opencode / goose"]
  RAD --> OH["OpenHandsAdapter · REST/WS\n按需远程/容器后端"]
  RAD --> PROP["可选：ProposalAdapter\n纯只读结构化提案后端"]
  RAD --> WS["工作区与按需沙箱\ngit worktree add + 按需 Docker/WSL2"]
```

> [!WARNING]
> **S2 · `ProposalAdapter` 不是「可选」，是「条件必需」**
>
> 图中标为「可选」，但 §四 第 1 条 fallback 一旦触发（3 个 adapter 中有 2 个不委派 `fs/*`），它就是 Proposal 模式——也就是论文 / 高敏文档这一整类场景——的**唯一实现**。
> 排期后果：按「可选」排，会先做完 Agentic 链路，然后在第一份真实文档任务上发现没有可用后端。应改为「**条件必需的备用通道**」，与 `AcpAdapter` 同期交付最小版，并在 M1 范围里显式列出。

### 2. 调度策略拆表（明确共用边界与模式专属边界）

| 归属 | 调度与冲突控制能力 | 说明 |
| --- | --- | --- |
| **两模式共用（核心护城河）** | 绑定默认 + 任务级路由覆盖 | Agent 存默认 Harness，任务可覆盖，`task_runs` 记录本次实际执行器 |
| **两模式共用** | 并发运行位、同 Session 串行、审批挂起让位 | 等待人工审批时释放并发槽位，避免少数长审批堵死全局 |
| **两模式共用** | Cron 定时触发去重、按需轻量 DAG | 保留 2.0 触发幂等纪律，未来按需加节点/边表 |
| **仅 Agentic 模式** | Worktree 隔离 + **合并冲突检测** | Agent 拥有工具，实际修改会超出事前声明，冲突只能在 Worktree 合并/验收阶段处理 |
| **仅 Proposal 模式** | **文件/路径相交互斥** | 仅在强约束声明文件范围的提案模式下成立 |

> [!CAUTION]
> **S3 · 这张表有两行，目前一行也实现不了**
>
> **（1）「文件/路径相交互斥」缺字段**：§五.2 的 v1 Schema 清单里没有任何声明写域的列（`tasks` 只有 `acceptance_kind`）。**没有可比对的字段，这条策略写不出来。** 字段要留，但语义必须分裂：
> - Proposal 下 = **硬白名单**（越界即拒）；
> - Agentic 下 = **上下文选择 + 事后越界告警**（agent 实际改什么，事前不可知）。
>
> **（2）「审批挂起让位」只对了一半**：让出的应是**全局并发位**；必须保留的是**同 Session 串行位 + worktree 写锁**。否则被唤醒的旧 run 会写进已被新 run 占住的 worktree，等于把两个会话并发改同一份东西的问题从窗口挪进了队列。
> 需要 `resource_locks(resource_key, run_id, fencing_token, lease_until)`：唤醒后写盘前校验围栏仍属于自己的那一份，不等则放弃并记 `fenced`。这张表 2.0 的 `03-Data-Design.md:56` 有设计、代码里**零实现**，是唯一抄不到、必须自己补的。

### 3. 双执行模式与验收状态机分叉

两种模式**共享 Task/Run 生命周期，但验收契约在第一版 Schema 中显式分叉**，通过字段 `acceptance_kind TEXT NOT NULL CHECK(acceptance_kind IN ('evidence-review', 'byte-review'))` 区分：

| 模式 | 定位 | 验收通过条件（`acceptance_kind`） | 执行与降级策略 |
| --- | --- | --- | --- |
| **Agentic 模式（默认）** | 软件工程研发、需搜全仓/跑测试/自愈 | `evidence-review`：测试/检查通过 **且** 人工看过 Git Diff | `AcpAdapter` / `OpenHandsAdapter` + `git worktree add`（+ 按需容器）+ 中途 checkpoint commit |
| **Proposal 模式（可选）** | 论文修改、高敏文档、关键配置 | `byte-review`：人工确认**确切字节**后由控制面落盘 | 若实测主流 ACP Adapter 委派 `fs/write_text_file`，可走 ACP 拦截转提案；**否则独立走 `ProposalAdapter`（只读 + 结构化补丁），不绑死 ACP** |

> [!WARNING]
> **S4 · 验收有三个缺口**
>
> **1）证据缺少可信度分级。** Agentic 的通过条件是「测试通过 **且** 人工看过 Git Diff」；但若 adapter 自己跑测试、只上报一行 `passed`，你批的是**它说的话**而不是事实。加 `evidence.source TEXT CHECK(source IN ('client-executed','agent-claimed'))`，验收页把后者显式标出。Agentic 既然作为默认，这一条比补任何功能都重要。
> **2）默认值应按资产类型推断**，不是全局 Agentic：代码库 → `evidence-review`；单文档 / 非代码资产 → `byte-review`。
> **3）`docx` 上「人工看过 Git Diff」不成立。** OOXML 的 diff 不可读，验收面板需先解包转文本（docx → md）再比对，否则那半句通过条件是空头支票。同理，验收 diff 的 `-p2` 前缀约定只对文本补丁有效，二进制资产要另走「整份替换 + 人工选边」。

---

## 四、前置验证门槛（Go/No-Go Gate · 暂未验证）

> [!WARNING]
> **关键单点前提（必须先测再敲死细节）**
>
> 以下三项设计目前均为**待验假设**，严禁靠协议文档做安全承诺：
> 1. **客户端委派边界**：ACP Adapter 是否真正将 `fs/write_text_file`、`terminal/*` 委派给客户端执行；
> 2. **审批挂起稳定性**：`session/request_permission` 挂起等待人工决策期间会话是否存活、拒绝后 Agent 是停住还是继续硬做；
> 3. **会话续接能力**：Adapter 是否声明并真实支持 `session/load` / `session/resume`。
>
> **硬性判据**：
> - 若 3 个主流 Adapter 中有 2 个不委派 `fs/*` → Proposal 模式直接走独立 `ProposalAdapter`（或推迟到 M2），绝不把字节审计链压在不可靠的委派上；
> - 若主流 Adapter 普遍不支持 `session/load` → 崩溃恢复直接以 **L2（Worktree checkpoint + 事件摘要新起会话）** 为主路径；
> - 若审批挂起不稳定 → 高危工具策略降级为“事前沙箱约束 + 事后 Diff 验收”。

> [!WARNING]
> **S5 · 判据必须落成数据，否则会重演 2.0 同一个病**
>
> 本文档 §一 批评的正是「`05-Plugin-SDK.md` 写了 `AsyncIterable<RuntimeEvent>`，实现里砍成 `--tools ''`」——**文档与实现脱节**。§四 这三条判据如果只留在这份 Markdown 里，就是同一个病的下一轮：第二周你会靠记忆判断“哪个 adapter 真委派了 fs”。
> 把实验 A 的产出直接写进表：`harness_capabilities(harness_id, version_id, fs_delegate, terminal_delegate, session_load, session_resume, measured_at, evidence_ref)`。
> 如此，「能力降级」是一条代码分支（查表 → 选 adapter → 换恢复路径），而不是文档脚注。**判据的产出物应该是 INSERT，不是一张 Word 表格。**
> 附带一处措辞要改：第 1 条 fallback 写「或推迟到 M2」，但论文场景只走这条路（见 S2），推迟等于该场景整体延后——要么明确「M1 只交付代码场景」，要么按条件必需排期，不要含糊。

---

## 五、第一周落地行动清单（拆实验、控工期）

### 第 1 步：拆成两个独立环境跑完实测（产出两张能力矩阵表，而非一句“跑通了”）
1. **实验 A · 协议事实表（WSL2 / Linux）**  
   排除 Windows 平台干扰，实测 `claude-code-acp`、`codex-acp`、`opencode acp`：
   - 核对 `initialize` 能力声明与真实行为是否一致；
   - 核对 `fs/*`、`terminal/*` 是否反向回调客户端；
   - 核对 `request_permission` 挂起/拒绝与 `session/load` 实测结果（必须区分“没报错”和“参数没送到”）。
2. **实验 B · 平台行为表（Windows）**  
   单独验证 `npx` 垫片、`taskkill /T`（或 Job Object）终止子进程树、文件锁、含空格/中文路径与 UTF-8 编码。

### 第 2 步：在新仓库钉死最小核心契约（v0.1）
- 重画干净的 SQLite Schema：`projects`、`agents`（版本化 + Skills）、`harnesses`（版本化）、`sessions`、`tasks`（含 `acceptance_kind`）、`task_runs`（记录实际执行的 Harness 与版本）、`task_run_events`、`approvals`、`artifacts`、`audit`。
- 钉死协议无关的 `RuntimeAdapter` 接口与调度 Policy 接口。

> [!NOTE]
> **S6 · 这份清单要补 6 项（3 张表 + 3 处字段），全是「列」不是「功能」**
>
> 新增表：`task_scope`（写域声明）、`resource_locks` + `fencing_token`（围栏）、`harness_capabilities`（能力矩阵）；
> 新增字段：`task_runs.base_sha`（运行基线）、`task_run_events.evidence_source`（证据来源）、`approvals.kind`（票据种类）。
> 共同点：**全是「事后补极贵、事前一行」的列**。按「数据契约不可逆、先定小定稳」的原则，它们应该出现在第一版 Schema 里，而不是等实现时想起来。可粘贴的 DDL 见**附录 A**。

### 第 3 步：用“两个外部 Adapter”撞穿接口（延后自研 Harness）
- 先打通 **第 1 个外部 ACP Adapter**，跑通“编辑 Agent/Harness → 路由调度 → 流式事件 → 权限审批 → Worktree Diff 验收”的最小闭环；
- 紧接着接入 **第 2 个外部 Adapter**（另一家 ACP 或 `OpenHandsAdapter`）撞穿接口边界，验证协议无关性与能力降级；
- 自研 Harness（如 `dsh`）工时按月单独评估，留到外部 Adapter 确实无法满足差异化需求时再立项。

---

## 六、诚实提醒

- **自研总量不减，只是落在正确的位置**：干净 Schema + 调度 Policy + 协议无关 `RuntimeAdapter` + Worktree/沙箱 + 权限桥 + UI 的代码量不会少于 2.0，但每一行都沉淀在核心产品资产上。
- **先产出两张实测表，再定版 M1 范围**：待 Week 1 实测结果回填第四节判据后，即可将本文档升级为正式的 M1 施工单。

---

## 附录 A · 补充共识 v1.1：v0.1 Schema 的必含项

> 六条，全部是「列」而非「功能」。加列几乎零成本，改语义极贵。它们不改变任何一条主干决策，只把已经想清楚的事落到表上。

### A1 运行基线与写域

```sql
-- 建表时直接带上，不要事后 ALTER：
-- SQLite 的 ADD COLUMN 若为 NOT NULL 必须给 DEFAULT，否则报 "Cannot add a NOT NULL column with default value NULL"
--   task_runs.base_sha TEXT NOT NULL      -- run 开始时 worktree 的 HEAD，之后不再变

-- 写域声明：Proposal = 硬白名单（越界即拒）；Agentic = 上下文选择（越界仅告警）
CREATE TABLE task_scope (
  task_id  TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id),
  mode     TEXT NOT NULL CHECK (mode IN ('proposal', 'agentic')),
  base_sha TEXT NOT NULL,
  paths_json TEXT NOT NULL CHECK (json_valid(paths_json))
) STRICT;
```

`base_sha` 同时出现在 `task_runs` 与 `task_scope` 是有意的：前者是「这一次跑基于哪个提交」，后者是「这个任务被批准基于哪个提交」。两者不等时（任务重放、会话换 base）必须显式提醒，不能静默沿用。

### A2 资源锁与围栏

```sql
CREATE TABLE resource_locks (
  resource_key  TEXT PRIMARY KEY NOT NULL,   -- 'session:<id>' / 'worktree:<repo>:<path>'
  run_id        TEXT NOT NULL REFERENCES task_runs(id),
  fencing_token INTEGER NOT NULL,            -- 单调递增，每次授予 +1
  lease_until   INTEGER NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('held', 'suspended'))
) STRICT;
```

三条不变量（缺一条这套就白做）：

1. **挂起只释放全局并发位**：`state='suspended'` 的行**仍然存在**，同 Session 串行位不放；
2. **写盘前校验围栏**：`UPDATE ... WHERE resource_key=? AND run_id=? AND fencing_token=?`，影响行数必须恰好 1，否则放弃写入并记 `fenced`；
3. **过期即失效**：`lease_until` 到点未续，持有者视同失去所有权；恢复需重新申请并拿新 token，旧 token 一律拒绝。

### A3 证据来源

```sql
-- 放在 task_run_events 建表语句里（一次执行可产生多条证据，逐条标注）：
--   evidence_source TEXT NOT NULL CHECK (evidence_source IN ('client-executed', 'agent-claimed'))
-- 同理：SQLite 不支持事后加 CHECK，所以这一列必须在 CREATE TABLE 时就写全
```

验收页必须把 `agent-claimed` 显式标出来。**没有这一列，「验收」会把 agent 的自述当成事实。**

### A4 Harness 能力矩阵（实验 A 的产出物）

```sql
CREATE TABLE harness_capabilities (
  harness_id   TEXT NOT NULL,
  version_id   TEXT NOT NULL,
  fs_delegate  INTEGER NOT NULL CHECK (fs_delegate IN (0, 1)),
  terminal_delegate INTEGER NOT NULL CHECK (terminal_delegate IN (0, 1)),
  session_load INTEGER NOT NULL CHECK (session_load IN (0, 1)),
  session_resume INTEGER NOT NULL CHECK (session_resume IN (0, 1)),
  measured_at  INTEGER NOT NULL,
  evidence_ref TEXT NOT NULL,               -- 指向原始 JSON-RPC 抓包
  PRIMARY KEY (harness_id, version_id)
) STRICT;
```

### A5 审批票据种类

```sql
-- 在 approvals 的 CREATE TABLE 内声明（SQLite 无 ALTER ... ADD CONSTRAINT，唯一索引也要建表时或独立 CREATE UNIQUE INDEX）：
--   kind TEXT NOT NULL CHECK (kind IN ('proposal_write', 'tool_call', 'delivery_accept')),
--   ...
CREATE UNIQUE INDEX approvals_once ON approvals (kind, subject_digest);
```

三种 kind 的动作语义互斥（批准并落盘 / 允许本次调用 / 验收通过或退回）。共表可以，共「一种待办」不行——否则审批中心只能显示一个笼统的「待处理」，而按钮该长什么样完全取决于 kind。

附带两条纪律：

- 任何待办查询必须 `JOIN tasks` 取 `acceptance_kind`，**不能只看 `task_run.state`**；
- `subject_digest` 用**规范化 JSON**（键排序）再 sha256。2.0 的 `digest()` 是 `sha256(JSON.stringify(obj))`，键序敏感，跨版本重算会对不上。

### A6 一句话

这六项里，`base_sha`、`resource_locks.fencing_token`、`evidence_source` 若推迟，代价不是「以后重写」——而是**已经在跑的任务无法追溯，且系统无法区分「测试真的过了」和「它说过了」**。
