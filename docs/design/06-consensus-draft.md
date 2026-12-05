# AgentOS 架构与数据契约：共识碰撞终稿

> 状态：**施工蓝图 v1.2（契约修订：tree 快照账本 / 围栏令牌载体 / 审批票据过期与分区唯一）**  
> 形成时间：2026-12-05  
> 核心任务：**构建以「Agent 与 Harness 的编辑和调度」为核心的本地优先 AgentOS**

> [!NOTE]
> **创造性延伸批注索引（C1–C6 · 2026-12-05 补）**
>
> 原文一字未改，另加 6 处跳脱工程防御视角的**产品升维批注**（不扩张 M1 范围，但明确 M2+ 的高杠杆演进方向与 3 组 M1 零成本 Schema 伏笔）：
> - **C1** · §三：平行宇宙对照实验（Fork-Run / Harness Lab）
> - **C2** · §四.2：先探后派 + 异构交叉审查（智能路由）
> - **C3** · §四.3：资产投影层（打破代码与论文/知识库次元壁）
> - **C4** · §四.4：黑匣子时间轴 + 时间旅行分叉（Flight Recorder）
> - **C5** · §五.2(5)：按「可逆性」重构审批 + 信任梯度（消灭审批疲劳）
> - **C6** · §五.2(5)：失败驱动的元反射进化（PR for Your Agent）
> - **伏笔** · §五末：M1 顺手预留的 3 组轻量列

---

## 一、核心结论（一句话定调）

**独立新建仓库，以 `agent-os 2.0` 的约束纪律为清单重画 SQLite Schema，自研业务调度 Policy 与围栏锁（不引入 Temporal），通过协议无关的 `RuntimeAdapter` 接入外部 ACP / OpenHands 后端（不 fork 上游 Harness），以 `git worktree` + 按需容器替代全量 clone，并在第一周先用数据化实测锁死能力边界。**

---

## 二、对 `agent-os 2.0` 的核实与取舍清单

| 维度 | 2.0 实测现状 | 处置原则 |
| --- | --- | --- |
| **治理与数据纪律** | SQLite `STRICT`、复合外键、乐观锁、幂等键、版本化 Agent + Git Blob 锁定 Skills、审批/验收/审计、Outbox | **逐条审视并保留**：在双模式 + 多 Harness 约束下重画干净 Schema，不直接复制 SQL |
| **历史债与硬编码** | `m2_`/`m3_`/`m5_` 表前缀、`source IN ('agents','claude')`、`policy: 'selected-text-files-v1'` | **彻底剥离**：绝不连债搬运 |
| **单机调度底座** | SQLite 事务队列 + `croner`（约 250 行），并发位/同 Session 串行/定时去重 | **沿用底座，重做策略**：补齐路由覆盖、资源围栏锁、模式分叉冲突控制 |
| **崩溃恢复 `recover()`** | 重启后将途 Run 标中断并阻塞同会话——本质是**诚实放弃**，不是续跑 | **升级为两级恢复**：tree 快照 + 侧引用锚点 + 确定性事件摘要，避免长任务白烧 |
| **执行层（Runtime）** | Claude `--tools ''`、Codex `--sandbox read-only`、硬编码 CLI Flag、手选 1–12 文件/48KB 上限、无流式事件 | **彻底作废**：替换为协议无关的流式 `RuntimeAdapter` |
| **工作区与跨平台** | `git clone --no-local` 全量复制对象库；硬编码 `darwin`/`linux`、POSIX `0o077` 权限位与负 PID 强杀 | **原生重写**：`git worktree add` + 按需容器，从第一天支持 Windows / macOS / Linux |
| **仓库关系** | 他人高频变动的实验分支，且混居 v1 代码 | **绝不 fork**：新建自己拥有 `main` 的仓库 |

---

## 三、已冻结的四条架构主干

1. **拥有上层契约，不以成品开源 AgentOS 为骨架**  
   OpenHands SDK 的 Agent 是代码对象，缺乏一等“配置编辑与版本化”语义；二次开发 Emdash / Vibe Kanban / OpenHands 会把精力耗在与上游假设对抗上。它们适合作为可插拔的执行后端，不适合做骨架。
2. **单机阶段拒绝引入开源调度引擎（Temporal / Restate）**  
   调度首先是 **Policy（匹配与互斥策略）问题**，不是引擎选型问题；无论用 SQLite 还是 Temporal，核心策略都要自己写。单机引入外部调度服务是净运维负担。  
   *改口条件*：仅当出现**多机分布式 Worker 抢占**，或**单任务需跨天挂起并在多次进程升级间强一致确定性重放**时再引入。
3. **协议无关的 `RuntimeAdapter`：接入外部 ACP，不 fork 上游 Harness**  
   控制面一年变一次，Harness 一个月变一次，fork OpenCode 等高频仓库是复利债务。同时清醒认知：**写 ACP Server 的 80% 工作量就是写 Harness（工时按月算）**，第一阶段先用两个外部 Adapter 撞穿接口，自研 Harness（如 `dsh`）延后立项。
4. **文档与实现绑定在同一份数据上**  
   第一周实测的能力矩阵直接写入数据库表 `harness_capabilities`，能力降级走代码查表分支，杜绝“设计文档与实际实现脱节”。

> [!TIP]
> **批注 C1 · 把「编辑 Harness」升维成「平行宇宙对照实验场」（Fork-Run）**
>
> 仅靠静态版本表编辑 Agent/Harness，改完好不好全凭体感。既然底座已有 `base_sha`、`tree_sha`、`git worktree`、`task_run_events` 与 `evidence_source`，系统天然具备**平行宇宙分叉对比**能力：
> - 对同一个真实任务（同一 `base_sha`），一键发起 **Fork-Run**：并发开多个 Worktree 分别跑不同 Agent/Harness 版本组合；
> - 验收面板并排摊开真实 `git diff <base_sha> <tree_sha>`、测试通过率、耗时与 Token 成本，人类直接点选胜出者合并；
> - **复利效应**：每一次人工胜出选择都在自动沉淀该项目的**私有真实 Benchmark**，未来改 Prompt/Skill/Harness 可直接回放历史真实任务量化打分，把玄学调参变成科学实验。

---

## 四、目标架构与职责边界

### 1. 四层架构图

```mermaid
flowchart TB
  UI["Web / CLI / IM 入口"] --> CP["控制平面 & 上层契约\nProject / Agent版本 / Harness版本 / 审批 / 验收分叉 / 审计"]
  CP --> SCH["自研调度策略层 · SQLite 事务\n共用：路由覆盖 / 并发位 / 会话串行 / 挂起让位 / 围栏锁 / Cron / 轻DAG"]
  SCH --> RAD["协议无关执行抽象 · RuntimeAdapter\n能力协商 / 流式事件 / 权限回调 / 取消语义"]
  RAD --> ACP["AcpAdapter · JSON-RPC over stdio\nclaude-code-acp / codex-acp / opencode / goose"]
  RAD --> OH["OpenHandsAdapter · REST/WS\n按需远程/容器后端"]
  RAD --> PROP["ProposalAdapter · 条件必需备用通道\n纯只读结构化提案后端"]
  RAD --> WS["隔离工作区与按需沙箱\ngit worktree add + 按需 Docker/WSL2"]
```

> 注：`ProposalAdapter` 定位为**条件必需的备用通道**——一旦实测发现主流 ACP Adapter 不委派 `fs/write_text_file`，它就是文档/论文类场景的唯一实现。M1 范围须明确二选一：**要么把最小版 `ProposalAdapter` 纳入 M1 同期交付，要么明确声明 M1 仅交付代码场景。**

### 2. 调度策略与冲突控制拆表

| 归属 | 能力项 | 设计要点 |
| --- | --- | --- |
| **两模式共用（核心护城河）** | 绑定默认 + 任务级路由覆盖 | Agent 存默认 Harness，任务提交时可覆盖，`task_runs` 记录本次实际执行器与版本 |
| **两模式共用** | 全局并发位 + 审批挂起让位 | 审批挂起**只释放全局并发位**，**必须保留同 Session 串行位与 Worktree 写锁**（见 `resource_locks` 围栏） |
| **两模式共用** | 同 Session 串行、Cron 去重、按需轻 DAG | 沿用 2.0 定时幂等纪律，未来按需加节点/边表 |
| **仅 Agentic 模式** | Worktree 隔离 + **合并冲突检测** | Agent 拥有工具，实际改动不可事前锁定，冲突在合并/验收阶段检测 |
| **仅 Proposal 模式** | **文件/路径相交互斥** | 模式由 `tasks.acceptance_kind` 唯一决定（**不另存 `mode` 列**）；互斥判据是 `task_scope.paths_json` 的路径集合相交，越界即拒 |

> [!TIP]
> **批注 C2 · 调度演进：先探后派 + 异构交叉审查**
>
> 在“默认绑定 + 人工覆盖”之上，调度 Policy 可自然长出两种极高性价比的智能策略：
> - **先探后派（Scout-then-Execute）**：任务进入后先用极便宜的只读 Scout 3 秒画像（文件数、跨模块度、资产类型 + 历史同类任务通过率/均价），自动决定路由给快而便宜的 Harness，还是强推理 Harness + 容器沙箱；
> - **异构交叉审查（Cross-Model Adversarial Review）**：调度器强制规定“用 A 模型/Harness 写的代码，默认自动路由给 B 模型/Harness 审查”，用异构对抗天然规避同源盲区，收敛后再交人类终审。

### 3. 双执行模式与验收分叉

两种模式共享 Task/Run 生命周期，但在第一版 Schema 通过 `tasks.acceptance_kind` 显式分叉——**这一列是模式的唯一真相源**，不另设 `mode` 字段，避免两个真相源可各自被改。默认值按资产类型推断，而非全局写死：

| 模式 | 默认适用资产 | `acceptance_kind` | 验收通过条件 | 执行与比对要点 |
| --- | --- | --- | --- | --- |
| **Agentic 模式** | 代码仓库 | `evidence-review` | 测试/检查通过 **且** 人工看过 Git Diff | 证据必须区分 `client-executed` 与 `agent-claimed`，UI 显式标出后者 |
| **Proposal 模式** | 单文档、论文、高敏配置 | `byte-review` | 人工确认**确切字节**后由控制面落盘 | 文本走补丁预览；OOXML（如 `.docx`）等二进制资产先解包转文本比对或走整份替换人工选边 |

> [!TIP]
> **批注 C3 · 用「资产投影层」打破代码与文档/知识库的次元壁**
>
> 代码能享受 Worktree + `tree_sha` + 自动化测试红利，而 `.docx` / PPT / 表格 / Obsidian 笔记不行，本质只差一层轻量的 **Asset Projection（资产投影器）**：
> - 非代码资产进入 Worktree 时自动投影为规范化文本树（如 `.docx → 结构化 Markdown + 样式清单`）；
> - Agent 在投影层上同样能用工具检索、改写，甚至运行**“文档版单元测试”**（字数、术语一致性、引用编号完整性、格式合规检查，产出 `client-executed` 证据）；
> - 人类看可读 Diff 验收通过后再无损反向合成。借此可从“代码 AgentOS”平滑升维为**个人通用数字资产操作系统**。

### 4. 运行快照与验收基线（Tree 对象是唯一账本）

**为什么不按 `HEAD` 算 diff**：本设计禁止把 checkpoint 提交到工作分支，于是 `HEAD` 全程停在 `base_sha` 不动。此时 `git diff <base_sha>..HEAD` 比较的是**同一个提交**，结果恒为 0 行，验收页会永远空白。因此验收比对的右端必须是 **tree 对象**，不是 `HEAD`。

- **Run 启动**：把 Worktree 当时的 `HEAD` 写入 `task_runs.base_sha`（此后不可变），同时写入 `task_scope.base_sha` 作为「任务被批准时的基线」；
- **Run 结束**：`git add -A && git write-tree` 得到 `tree_sha`，写入 `task_run_events` 的终态事件；
- **验收**：`git diff <base_sha> <tree_sha>`——覆盖全部改动（含未提交部分），且**可复现**：事后有人改动工作区，不会让已存档的证据漂移；
- **中途快照**：同样 `write-tree` 取 tree，再用 `git commit-tree <tree> -m ckpt` 生成一个**无父提交**把 tree 包住，挂到 `refs/agentos/ckpt/<run_id>/<n>`。**必须挂 ref**，否则无引用对象会被 `git gc` 清掉；**分支与 `HEAD` 一律不动**，导出补丁因此干净；
- **两级恢复**：Adapter 支持 `session/load` 时走 **L1 原地续接**；不支持时走 **L2（`git read-tree --reset -u <tree_sha>` 把快照回放到工作区 + 确定性事件摘要，新起会话续接）**。注意 `read-tree` 默认只改索引，必须带 `-u` 才会改工作区；
- **确定性摘要**：「改了哪些文件 / 跑了什么命令 / 退出码 / 未决项」由代码从 `task_run_events` 提取；LLM 只负责压缩长文本块，**不参与状态迁移判定**。

一句话：**commit 是「谁在什么时候写了什么」，tree 是「内容是什么」。验收要的是后者，所以不许用前者当基线。**

> [!TIP]
> **批注 C4 · 把 Tree 快照与侧引用做成「黑匣子时间轴 + 时间旅行分叉」**
>
> `refs/agentos/ckpt/<run_id>/<n>`（tree 快照）与 `task_run_events` 不仅用于崩溃兜底，更是极具辨识度的交互引擎：
> - **黑匣子时间轴（Flight Recorder）**：像视频剪辑软件一样拖动时间轴，回放 Agent 在第几分钟读了什么、改坏了哪一行、何时陷入死循环；
> - **时间旅行分叉（Time-Travel Fork）**：发现 Agent 在第 12 分钟走偏时，无需从零重跑——直接选中第 12 分钟的 `tree_sha`，`git read-tree --reset -u <tree_sha>` 拉起新 Worktree：**“从这里分叉，把 Harness 从 Codex 换成 Claude，补一句方向提示，重跑后半段。”**

---

## 五、v0.1 核心数据契约（SQLite STRICT Schema 蓝图）

### 1. 核心表清单
- **定义与配置**：`projects`、`agents` / `agent_revisions` / `agent_skills`、`harnesses` / `harness_revisions`、`harness_capabilities`
- **执行与状态**：`sessions`、`tasks`（`acceptance_kind` 是模式唯一真相源）、`task_scope`、`task_runs`（含 `base_sha`、实际 `harness_id/version`）、`task_run_events`（含 `evidence_source` 与 `tree_sha`）
- **治理与锁**：`resource_locks` + `resource_epochs`（围栏令牌的持久载体）、`approvals`（含 `kind`、`expires_at`、`state`）、`artifacts`、`events`、`outbox`、`security_audit`

### 2. 五项必含契约与核心 DDL（建表即落位，禁止事后补洞）

> 原则：SQLite 不支持事后 `ADD CONSTRAINT`，也不允许无默认值的 `ADD COLUMN ... NOT NULL`。以下列与表必须在 v0.1 `CREATE TABLE` 时一次写全；索引可以事后 `CREATE INDEX`，但**部分唯一索引的 `WHERE` 子句要跟着 kind 语义一次定对**。

#### (1) 运行基线与写域声明（`task_runs.base_sha` + `task_scope`）
```sql
-- 在 task_runs 建表语句中必含：
--   base_sha TEXT NOT NULL  -- 本次 Run 启动时的 worktree HEAD，之后不可变

-- 写域声明：Proposal = 硬白名单（越界即拒）；Agentic = 上下文选择（越界仅事后告警）
-- 模式不在这里存：由 tasks.acceptance_kind 唯一决定
CREATE TABLE task_scope (
  task_id    TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id),
  base_sha   TEXT NOT NULL,
  paths_json TEXT NOT NULL CHECK (json_valid(paths_json))
) STRICT;
```
> `task_runs.base_sha`（本次实际基线）与 `task_scope.base_sha`（任务批准基线）有意双存。两者不等意味着「任务被批准的视图」与「这次跑的起点」不是同一个提交——**必须 fail-closed**：返回 `409 approval_scope`，要求重新发起审批，禁止静默沿用、也禁止用「提醒用户」代替拦截（2.0 的 `core.ts:944` 就是 `revision !== proposal.revision` 直接 409，照抄）。

#### (2) 资源锁、围栏令牌与资源键规范化（`resource_locks` + `resource_epochs`）

```sql
-- 令牌计数器必须独立存放：锁行会被释放并复用，计数器不能跟着归零
CREATE TABLE resource_epochs (
  resource_key TEXT PRIMARY KEY NOT NULL,
  last_token   INTEGER NOT NULL CHECK (last_token >= 0)
) STRICT;

CREATE TABLE resource_locks (
  resource_key  TEXT PRIMARY KEY NOT NULL,   -- 'session:<id>' / 'worktree:<realpath 折叠大小写>:<rel>'
  run_id        TEXT REFERENCES task_runs(id),
  fencing_token INTEGER NOT NULL,
  lease_until   INTEGER NOT NULL,
  state         TEXT NOT NULL CHECK (state IN ('held', 'suspended', 'free')),
  CHECK ((state = 'free') = (run_id IS NULL))   -- 释放态必须无持有者
) STRICT;
```

**四条铁律**：

1. **锁行永不 `DELETE`**：释放 = `state='free'`、`run_id=NULL`，行留着。否则下一次授予从 1 重新计数，旧持有者带着 `token=1` 回来仍能通过校验，围栏形同虚设。
2. **授予在一个事务里完成**：`UPDATE resource_epochs SET last_token=last_token+1 WHERE resource_key=? RETURNING last_token` → 拿到唯一 token → 写入锁行 `state='held'`、`lease_until`。令牌单调性由 `resource_epochs` 保证，**重启后从表里续，不从 0 起**。
3. **挂起只释放全局并发位**：`state='suspended'` 的行仍在，同 Session 串行位与 Worktree 写锁不释放。唤醒后写盘前必须 `UPDATE ... WHERE resource_key=? AND run_id=? AND fencing_token=?`，影响行数必须恰好 1，否则放弃写入并记 `fenced`。
4. **过期即失去所有权**：`lease_until` 到点即视为无人持有，不等原持有者主动释放；接管方直接走第 2 条领新 token，原持有者的下一次写入必然在第 3 条失败。

**资源键规范化（跨平台必做）**：`session:<session_id>` 与 `worktree:<realpath>:<相对路径>`。Windows 上 NTFS 不区分大小写，且存在 junction 与长路径，`C:\Repo` 与 `c:\repo\` 会生成两个 key 指向同一目录，锁直接失效。规则：先 `realpath` 解析链接，再对盘符与路径做大小写折叠，最后拼 key。这条要进实验 B 的判据。

#### (3) 证据可信度分级（`task_run_events.evidence_source`）
```sql
-- 在 task_run_events 建表语句中必含：
--   evidence_source TEXT NOT NULL CHECK (evidence_source IN ('client-executed', 'agent-claimed'))
```
> 验收界面必须将 `agent-claimed` 显式标出，防止将 Agent 自述误当真实测试结果。

#### (4) Harness 实测能力矩阵（`harness_capabilities`）
```sql
CREATE TABLE harness_capabilities (
  harness_id        TEXT NOT NULL,
  version_id        TEXT NOT NULL,
  fs_delegate       INTEGER NOT NULL CHECK (fs_delegate IN (0, 1)),
  terminal_delegate INTEGER NOT NULL CHECK (terminal_delegate IN (0, 1)),
  session_load      INTEGER NOT NULL CHECK (session_load IN (0, 1)),
  session_resume    INTEGER NOT NULL CHECK (session_resume IN (0, 1)),
  measured_at       INTEGER NOT NULL,
  evidence_ref      TEXT NOT NULL,           -- 指向原始 JSON-RPC 抓包
  PRIMARY KEY (harness_id, version_id)
) STRICT;
```
> **查表落空必须 fail-closed**：表里没有行 ≠ 能力齐全，而是「这个版本还没实测」。取不到行时按最保守值运行（`fs_delegate=0`、`session_load=0`）、UI 标 `unmeasured`，**禁止回落到「默认放行」**。否则新增一个 Harness 的第一天，就是安全假设最松的一天。

#### (5) 审批票据：种类、过期与一次性消费（`approvals`）

```sql
CREATE TABLE approvals (
  id             TEXT PRIMARY KEY NOT NULL,
  run_id         TEXT NOT NULL REFERENCES task_runs(id),
  kind           TEXT NOT NULL CHECK (kind IN ('proposal_write', 'tool_call', 'delivery_accept')),
  seq            INTEGER NOT NULL,          -- 本次 Run 内的第几次请求，从 1 起
  subject_digest TEXT NOT NULL,             -- 被批对象规范化 JSON 的 SHA-256
  base_sha       TEXT NOT NULL,             -- 提案模式必填：视图基于哪个提交
  state          TEXT NOT NULL CHECK (state IN
                   ('pending', 'approved', 'consuming', 'consumed',
                    'rejected', 'expired', 'interrupted', 'failed')),
  expires_at     INTEGER NOT NULL,          -- 审批票据不能永久有效
  decided_at     INTEGER
) STRICT;

-- 提案 / 验收：每次 Run 最多一张票
CREATE UNIQUE INDEX approvals_one_per_run
  ON approvals (run_id, kind) WHERE kind IN ('proposal_write', 'delivery_accept');
-- 工具调用：同一 Run 内按序号唯一，参数相同的多次调用互不影响
CREATE UNIQUE INDEX approvals_tool_call_once
  ON approvals (run_id, seq) WHERE kind = 'tool_call';
```

**为什么不用 `UNIQUE(kind, subject_digest)`**：`subject_digest` 只对参数取摘要。同一条 `pnpm test` 出现在两个 Run 里，digest 完全相同，第二次插入会被唯一索引直接拒掉，审批请求报 500。粒度必须按 kind 拆开。

**四条铁律**：

1. **原子消费**：`UPDATE approvals SET state='consumed' WHERE id=? AND state='pending' AND subject_digest=? AND expires_at > ?`，影响行数必须恰好 1；0 行即视为已被他人消费或已过期，本次不写。
2. **过期默认拒绝**：`expires_at <= now()` 一律判 `expired` 并落事件，不重试、不猜测、不因「用户好像同意过」而放行。授权不能由自然语言注入。
3. **摘要规范化**：`subject_digest` 必须对**键递归排序后的 JSON** 求 SHA-256。`JSON.stringify` 键序敏感，跨版本重算会对不上（2.0 的 `digest()` 就是这个坑）。
4. **按钮语义由 kind 决定**：待办查询必须 `JOIN tasks` 取 `acceptance_kind`，不可仅凭 `task_run.state` 渲染按钮——`proposal_write` 是「批准并落盘」、`tool_call` 是「允许本次调用」、`delivery_accept` 是「验收通过 / 退回」。三者共表可以，共「一种待办」不行。

> [!TIP]
> **批注 C5 · 按「可逆性」重构审批 + 信任梯度（消灭审批疲劳）**
>
> 5 个 Agent 并发时，高频 `request_permission` 弹窗会把人类变成“人肉点同意的按键猴”。应引入**可逆性分层**与**信任梯度（Trust Ledger）**：
> - 隔离 Worktree 内的本地读写与测试天然 **100% 可逆**（大不了删 Worktree）；真正配得上实时打断人类的，只应是**不可逆的外部副作用**（`git push`、发外部消息、写外部 API、超额烧 Token、改未受控原件）；
> - 若某 `Agent + Harness` 在本项目连续 N 次拿满 `client-executed` 通过且零越界，系统可建议将低风险动作从“事前拦截”升级为“事后抽检”；一旦翻车自动回退信用。

> [!TIP]
> **批注 C6 · 失败驱动的「元反射进化」（PR for Your Agent）**
>
> 人类每一次打回返工、拒绝工具调用、指出 Diff 坏味道，都是关于“当前 Agent/Harness 哪里不够好”的最高信噪比信号。
> - 当某类返工或拒绝重复出现时，由元反射流程自动复盘失败事件，向你提交一份**“给 Agent/Harness 提的 PR”**（例如：建议追加某条 Skill、收紧工具白名单、或在 Harness 后置检查中强制加入单测）；
> - 人类一键批准即发布为 `Agent vN+1 / Harness vM+1`，让你的工程品味与审美持续蒸馏进版本化的配置资产中，形成越用越强的复利系统。

> [!NOTE]
> **M1 可顺手埋下的 3 组轻量 Schema 伏笔（零架构负担，支撑 C1–C6 平滑生长）**
>
> 不扩张 M1 功能范围，只需在 v0.1 建表时顺手多留 3 组可空列：
> 1. **`task_runs` 加 `parent_run_id TEXT` 与 `fork_from_tree TEXT`**（指向某次快照的 `tree_sha`）→ 支撑平行宇宙 Fork-Run 与时间旅行分叉；
> 2. **`approvals` / 验收记录加 `feedback_tag TEXT`**（如 `missing-test`、`scope-drift`、`style`）→ 支撑元反射进化与私有 Benchmark；
> 3. **`task_runs` 加 `duration_ms INTEGER`、`token_in INTEGER`、`token_out INTEGER`、`cost_usd REAL`** → 支撑信任梯度、对照评测与成本感知路由。

---

## 六、Week 1 前置验证门槛（Go/No-Go Gate）

以下三项为**待验前提**，严禁靠协议文档做安全假设。实验结果必须直接 `INSERT` 进 `harness_capabilities`，由代码查表决定运行时降级路径；**查表无行一律按最保守能力处理，禁止默认放行**。

| 待验前提 | 实测目标 | 触发降级判据与预案 |
| --- | --- | --- |
| **1. 客户端委派边界** | `fs/write_text_file`、`terminal/*` 是否反向回调客户端 | 若 3 个主流 Adapter 中有 2 个不委派 `fs/*` → Proposal 模式直接走独立 `ProposalAdapter`（或明确 M1 仅交付代码场景） |
| **2. 审批挂起稳定性** | `session/request_permission` 挂起期间会话是否存活、拒绝后是否停住 | 若挂起不稳定或拒绝后仍硬做 → 高危操作降级为“事前容器沙箱约束 + 事后 Diff 验收” |
| **3. 会话续接能力** | 是否声明并真实支持 `session/load` / `session/resume` | 若普遍不支持 → 崩溃恢复默认走 **L2（最新 tree 快照 + 确定性摘要，新起会话续接）** |

---

## 七、第一周落地施工路线

### 第 1 步：拆环境、跑实测（产出两张表 + SQL INSERT）
1. **实验 A · 协议事实表（WSL2 / Linux）**  
   隔离 Windows 干扰，实测 `claude-code-acp`、`codex-acp`、`opencode acp`，抓包验证 `initialize`、`fs/*` 委派、`request_permission` 挂起/拒绝、`session/load`，结果写入 `harness_capabilities`（严格区分“没报错”和“参数没送到”）。
2. **实验 B · 平台行为表（Windows）**  
   单独验证 `npx` 垫片、`taskkill /T` / Job Object 终止子进程树、跨平台文件锁、含空格与中文路径、UTF-8 编码；外加两项容易漏的：**资源键规范化**（`realpath` + 大小写折叠后同一目录必须得到同一 key）与 **`write-tree` 的可复现性**（CRLF / `.gitattributes` 归一化不能让同一份工作区产出两个 `tree_sha`）。

### 第 2 步：在新仓库初始化 v0.1 核心契约
- 按第五节完整落位 SQLite `STRICT` Schema 与迁移框架；
- 钉死协议无关的 `RuntimeAdapter` 接口与调度 Policy + `resource_locks` 围栏逻辑。

### 第 3 步：用“两个外部 Adapter”撞穿接口
- 先打通第 1 个外部 `AcpAdapter`，跑通“编辑 Agent/Harness → 路由调度 → 流式事件 → 权限审批 → Worktree Diff 验收（`base_sha` vs `tree_sha`）”最小闭环；
- 紧接着接入第 2 个外部 Adapter（另一家 ACP 或 `OpenHandsAdapter`）验证协议无关性与查表降级；
- 自研 Harness（如 `dsh`）工时按月单独评估，延后至外部 Adapter 无法满足差异化需求时再立项。

---

## 八、工期与工程现实提醒

- **自研总量不减，只是落在正确的位置**：干净 Schema + 调度 Policy + 围栏锁 + 协议无关 `RuntimeAdapter` + Worktree/沙箱 + 权限桥 + UI 的工作量不会少于 2.0，但每一行都沉淀在核心产品资产上。
- **先拿实测数据，再锁 M1 范围**：Week 1 的实验 A/B 完成后，用真实能力数据定稿 M1 交付清单，即可进入编码阶段。

---

## 九、修订记录（v1.1 → v1.2）

本次不新增任何能力，只修七处「照 v1.1 写代码会立刻出错」的地方。

| # | 原写法 | 问题 | 现写法 |
| --- | --- | --- | --- |
| 1 | 禁止 commit 到分支 + 验收用 `git diff base..HEAD` | 两条规则互相抵消：`HEAD` 全程等于 `base`，diff 恒为 0 行，验收页永远空白 | 验收右端改为 tree：`git diff base_sha tree_sha`；快照 `write-tree`，用空提交包住挂 `refs/agentos/` |
| 2 | `fencing_token` 只在锁行上「每次 +1」 | 锁行被释放/复用（或 `DELETE`）后计数归零，旧持有者以旧 token 复活即可通过校验 | 新增 `resource_epochs(resource_key, last_token)`，锁行只增不删，加 `free` 态 |
| 3 | `CHECK(state IN ('held','suspended'))` | 没有「已释放」态，释放只能删行 | `state IN ('held','suspended','free')` + `CHECK((state='free')=(run_id IS NULL))` |
| 4 | `UNIQUE(kind, subject_digest)` | digest 只对参数取摘要，同一条命令在不同 Run 出现即被唯一索引拒掉，审批报 500 | 拆两条部分唯一索引：`(run_id, kind)` 与 `(run_id, seq)` |
| 5 | `approvals` 无 `expires_at`、无状态枚举 | 审批票据永久有效；2.0 是 `expires_at NOT NULL` + 8 态 CHECK + `core.ts:585` 三条件放行 | 补 `expires_at`、`state`、`decided_at`，写死「过期默认拒绝」 |
| 6 | `task_scope.mode` 与 `tasks.acceptance_kind` 并存 | 两个真相源可各自被改，能构造出 `proposal` + `evidence-review` 的矛盾组合 | 删 `mode`，`acceptance_kind` 唯一决定模式 |
| 7 | 两个 `base_sha` 不等时「必须显式提醒」 | 「提醒」不是可执行语义，等于留了个人肉判断的口子 | 改为 fail-closed：`409 approval_scope`，要求重新审批 |

另补两条 fail-closed 分支：`harness_capabilities` 查表无行按最保守能力运行；资源键在 Windows 上必须 `realpath` + 大小写折叠，否则同一目录生成两个 key、锁失效。

**未改动**：四条主干决策、双模式分叉、调度策略拆表、Week 1 拆实验的顺序——这些经多轮核实后不再动。
