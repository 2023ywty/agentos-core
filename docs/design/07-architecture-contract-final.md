# AgentOS 架构与数据契约 · 定稿

> 状态：**施工蓝图 v2.0（定稿）**  
> 形成时间：2026-12-05  
> 核心任务：**构建以「Agent 与 Harness 的编辑和调度」为核心的本地优先 AgentOS**  
> 本版依据：v1.2 契约 + 一轮实测（SQLite 建表 10 项断言、git worktree/tree/侧引用 12 项验证）+ C1–C6 能力路线图的可行性复核

> [!NOTE]
> **与 v1.2 的差别（只读这一节就够）**
>
> v1.2 的四条主干决策、双模式分叉、调度拆表全部保留不动。本版改的是**三处会让未来功能被自家契约拒掉的硬伤**，以及把六条创造性批注从「愿景」降级成「带前提、带成本的路线图」：
> 1. **`base_sha` 一个字段拆成两个**：`tasks.approval_base`（审批合法性，不可变）与 `task_runs.run_base`（本次起点，可为分叉点）。原「两个 base 不等即 409」改为**后代判定**——否则 Fork-Run 与时间旅行会被契约直接拒掉。
> 2. **checkpoint 提交必须带父**，不是无父。实测：无父提交 `merge-base --is-ancestor` 判定失败（exit=1），带父可判定（exit=0），且 `git log --graph` 能直接得到时间轴。
> 3. **验收区间固定为 `run_base..tree_sha`**，不是 `approval_base..tree_sha`。前者才是「这一跑改了什么」，后者会把分叉点之前的历史改动重复计入。
> 另新增：`experiment_group_id` + `experiment_groups` 表（C1 的分组键与胜出者）、`cost_micro_usd`（替代 REAL）、`harness_capabilities.env`（同 adapter 在不同 OS 能力不同）、`ignored_touched_json`（验收盲区可见化）。
> C1–C6 的兑现顺序与降级承诺见**第七节**：两条可做，两条半做，一条需先改判据，一条延后。

---

## 一、核心结论

**独立新建仓库；以 `agent-os 2.0` 的约束纪律为清单重画 SQLite Schema；自研业务调度 Policy 与围栏锁（不引入 Temporal）；通过协议无关的 `RuntimeAdapter` 接入外部 ACP / OpenHands 后端（不 fork 上游 Harness）；以 `git worktree` + 按需容器替代全量 clone；Week 1 先用数据化实测锁死能力边界，能力值入表、代码查表降级。**

一句话定性：**这是一个「面向 agent 进程的控制平面」，不是 harness。它的稀缺价值在「Agent/Harness 的版本化编辑 + 任务/运行状态机 + 人工闸门 + 交付验收」这四样，执行层应当外包。**

---

## 二、对 `agent-os 2.0` 的核实与取舍

| 维度 | 2.0 实测现状 | 处置 |
| --- | --- | --- |
| **治理与数据纪律** | SQLite `STRICT`、复合外键、乐观锁、幂等键、版本化 Agent + Git Blob 锁定 Skills、审批/验收/审计、Outbox | **逐条审视后保留**：作为约束清单重画，不复制 SQL |
| **历史债与硬编码** | `m2_`/`m3_`/`m5_` 表前缀、`source IN ('agents','claude')`、`policy:'selected-text-files-v1'` | **彻底剥离**：绝不连债搬运 |
| **单机调度底座** | SQLite 事务队列 + `croner`（约 250 行），并发位/同 Session 串行/定时去重 | **沿用底座、重做策略**：补路由覆盖、资源围栏、模式分叉冲突控制、实验组配额 |
| **崩溃恢复 `recover()`** | 重启后在途 Run 标中断并阻塞同会话——**诚实放弃**，不是续跑 | **升级为两级恢复**：带父 ckpt 侧链 + 确定性事件摘要 |
| **执行层（Runtime）** | Claude `--tools ''`、Codex `--sandbox read-only`、硬编码 CLI Flag、手选 1–12 文件/48KB、无流式事件 | **彻底作废**：换协议无关的流式 `RuntimeAdapter` |
| **工作区与跨平台** | `git clone --no-local` 全量复制；硬编码 `darwin`/`linux`、POSIX `0o077`、负 PID 强杀 | **原生重写**：`git worktree add` + 按需容器，第一天支持 Win/mac/Linux |
| **仓库关系** | 他人高频变动的实验分支，混居 v1 代码 | **绝不 fork**：新建自有 `main` 的仓库 |

> 2.0 最值得抄的四处（其余别抄）：`digest` 摘要、`consuming → consumed` 两阶段消费、`expires_at` 默认拒绝、`policy: 'selected-text-files-v1'` 这个「写域声明」的形状。
> 2.0 文档有、代码里没有的（要自己补的第一张表）：`resource_locks` + `fencing_token`（`grep` 零命中，只在 `03-Data-Design.md:56` 存在）。

---

## 三、四条冻结主干

1. **拥有上层契约，不以成品开源 AgentOS 为骨架。** OpenHands SDK 的 Agent 是代码对象，没有一等的「配置编辑与版本化」语义；Emdash / Vibe Kanban 会把精力耗在与上游假设对抗上。它们适合当执行后端。
2. **单机阶段拒绝引入 Temporal / Restate。** 调度首先是 Policy（匹配与互斥）问题，不是引擎选型；两种底座下核心策略都要自己写。单机引外部调度服务是净运维负担。  
   *改口条件*：出现**多机分布式 Worker 抢占**，或**单任务需跨天挂起并在多次进程升级间强一致重放**时。
3. **协议无关的 `RuntimeAdapter`，接 ACP，不 fork 上游。** 控制面一年变一次，harness 一个月变一次，fork 是复利债务。同时清醒认知：**写 ACP Server 的 80% 工作量就是写 harness，工时按月算**；第一阶段用两个外部 Adapter 撞穿接口，自研 `dsh` 延后立项。
4. **文档与实现绑定在同一份数据上。** 能力矩阵入 `harness_capabilities`，能力降级走代码查表分支，杜绝「文档写了 `AsyncIterable<RuntimeEvent>`，代码砍成 `--tools ''`」这种脱节。

---

## 四、目标架构与职责边界

### 1. 四层架构

```mermaid
flowchart TB
  UI["Web / CLI / IM 入口"] --> CP["控制平面 & 上层契约\nProject / Agent版本 / Harness版本 / 审批 / 验收分叉 / 审计"]
  CP --> SCH["自研调度策略层 · SQLite 事务\n路由覆盖 / 并发位 / 会话串行 / 实验组配额 / 挂起让位 / 围栏锁 / Cron / 轻DAG"]
  SCH --> RAD["协议无关执行抽象 · RuntimeAdapter\n能力协商 / 流式事件 / 权限回调 / 取消语义"]
  RAD --> ACP["AcpAdapter · JSON-RPC over stdio\nclaude-code-acp / codex-acp / opencode / goose"]
  RAD --> OH["OpenHandsAdapter · REST/WS\n按需远程/容器后端"]
  RAD --> PROP["ProposalAdapter · 条件必需备用通道\n只读 + 结构化提案后端"]
  RAD --> WS["隔离工作区与按需沙箱\ngit worktree add + 按需 Docker/WSL2"]
```

> `ProposalAdapter` 是**条件必需**，不是可选：一旦实测发现两个主流 ACP Adapter 不委派 `fs/write_text_file`，它就是文档/论文类场景的唯一实现。M1 必须二选一：**把最小版纳入 M1 同期交付，或明确声明 M1 只交付代码场景**。
> `OpenHandsAdapter` 与 ACP 是**两个协议**，不要在图上直连。`RuntimeAdapter` 必须是协议无关的薄抽象，否则第一天省事、第二天被绑死。

### 2. 调度策略与冲突控制

| 归属 | 能力项 | 设计要点 |
| --- | --- | --- |
| 共用 | 绑定默认 + 任务级路由覆盖 | Agent 存默认 Harness；任务可覆盖；`task_runs` 记本次实际 harness 与版本 |
| 共用 | 全局并发位 + 挂起让位 | 挂起**只释放全局并发位**，**必须保留 Session 串行位与 Worktree 写锁**（围栏校验） |
| 共用 | 同 Session 串行、Cron 去重、轻 DAG | 沿用 2.0 幂等纪律；DAG 边表等 M1 范围锁定后再建，避免死表 |
| 共用 | **实验组配额** | 同一 `experiment_group_id` 的并发 Run **合计只占 1 个全局位**（可配 2）。否则 5 路 Fork-Run 会瞬间打满运行位、饿死普通任务 |
| 仅 Agentic | Worktree 隔离 + **合并冲突检测** | Agent 有工具，实际改动不可事前锁定；冲突在合并/验收阶段检测 |
| 仅 Proposal | **路径相交互斥** | 判据是 `task_scope.paths_json` 集合相交，越界即拒；模式由 `tasks.acceptance_kind` 唯一决定 |

### 3. 双模式与验收分叉

| 模式 | 默认资产 | `acceptance_kind` | 验收通过条件 | 执行要点 |
| --- | --- | --- | --- | --- |
| **Agentic** | 代码仓库 | `evidence-review` | 测试/检查通过 **且** 人工看过 `diff run_base..tree_sha` | 证据须分 `client-executed` / `agent-claimed`，UI 显式标出后者 |
| **Proposal** | 单文档、论文、高敏配置 | `byte-review` | 人工确认**确切字节**后由控制面落盘 | 文本走补丁预览；`.docx` 等二进制先段落投影或整份替换人工选边 |

**模式判定不存 `mode` 列**：`acceptance_kind` 是唯一真相源，默认值按资产类型推断（代码库 → `evidence-review`，单文档 → `byte-review`）。

### 4. 基线与审批合法性（本版核心修正）

两个基线必须分开，否则「分叉」与「防漂移」不能共存：

| 字段 | 语义 | 可变性 | 用途 |
| --- | --- | --- | --- |
| `tasks.approval_base` | 任务被批准时的仓库提交 | **不可变** | 审批合法性：这批字节/这次执行是否基于用户看到的视图 |
| `task_runs.run_base` | 本次 Run 的实际起点 | 每次 Run 写入 | 验收区间左端：`diff run_base..tree_sha` = 这一跑改了什么 |

**409 判据按模式分叉**：

- **Proposal（`byte-review`）**：必须 `run_base == approval_base`，严格相等。提案字节必须基于同一个视图，任何漂移都 409 要求重新审批。
- **Agentic（`evidence-review`）**：`git merge-base --is-ancestor approval_base run_base` 必须为 0（即 `run_base` 是 `approval_base` 的后代或本身）。这同时放行两类合法场景：**主分支前进后重跑**、**从中间快照分叉**。

> 原 v1.2 的「两个 base 不等即 409」在 Agentic 下是错的：主分支前进、Fork-Run、时间旅行分叉都会让两者不等，功能会被自己的契约拒掉。**严格相等只对 `byte-review` 成立。**

### 5. 快照账本：带父 ckpt + tree 是验收单位

**为什么不按 `HEAD` 算 diff**：设计禁止把 checkpoint 提交到工作分支，于是 `HEAD` 全程停在 `run_base`。此时 `git diff run_base..HEAD` 比较同一个提交，恒为 0 行（实测确认）。

- **Run 启动**：把 Worktree 当前 `HEAD` 写入 `task_runs.run_base`（此后不可变）；
- **Run 结束**：`git add -A && git write-tree` 得 `tree_sha`，写入 `task_run_events` 终态事件；
- **验收**：`git diff run_base tree_sha`——覆盖全部改动（含未提交），且可复现：事后有人动工作区，存档证据不会漂移；
- **中途快照**：`write-tree` 取 tree，再 `git commit-tree <tree> -p <prev> -m ckpt`，**带父提交**，挂 `refs/agentos/ckpt/<run_id>/<n>`。`prev` 是上一个 ckpt，首次为 `run_base`。

> **实测：`-p` 不能省。** 无父提交时 `git merge-base --is-ancestor base ckpt` 返回 1（判定失败），后代校验无法实现，时间轴也断成孤立节点；带父后返回 0，`git log --oneline --graph` 得到 `ckpt2 → ckpt → base` 完整链条，而 `git diff base ckpt` 仍只含本次改动，补丁导出不受影响。
> **必须挂 ref**：无引用对象会被 `git gc` 清掉。代价是 `git log --all` 会看到 ckpt 提交（实测出现 `3e70357 ckpt`）——不污染分支，但需 prune 策略（见 5.3）。

- **两级恢复**：Adapter 支持 `session/load` 走 **L1 原地续接**；不支持走 **L2：`git read-tree --reset -u <tree_sha>` 回放到新 Worktree + 确定性事件摘要，新起会话**。L2 的新 Run 必须把 `run_base` 设为该 ckpt 的 **commit sha**（不是 HEAD——回放后 HEAD 不变、与工作区内容脱钩，实测确认）。
- **确定性摘要**：改了哪些文件 / 跑了什么命令 / 退出码 / 未决项，由代码从 `task_run_events` 提取；LLM 只压缩长文本，不参与状态迁移判定。

一句话：**commit 是「谁在什么时候写了什么」，tree 是「内容是什么」。验收要后者。**

---

## 五、v0.1 核心数据契约

### 1. 表清单

- **定义与配置**：`projects`、`agents` / `agent_revisions` / `agent_skills`、`harnesses` / `harness_revisions` / `harness_capabilities`
- **执行与状态**：`sessions`、`tasks`（`acceptance_kind` + `approval_base`）、`task_scope`、`task_runs`（`run_base` / `experiment_group_id` / 成本列）、`task_run_events`（`evidence_source` / `tree_sha`）、`experiment_groups`
- **治理与锁**：`resource_locks` + `resource_epochs`、`approvals`（`kind` / `expires_at` / `state` / `feedback_tag`）、`artifacts`、`events`、`outbox`、`security_audit`

### 2. 必含契约与 DDL（建表即落位）

> SQLite 不支持事后 `ADD CONSTRAINT`，也不允许无默认值的 `ADD COLUMN ... NOT NULL`。以下必须一次写全。索引可事后建，但部分唯一索引的 `WHERE` 要一次定对。
> **以下 DDL 已在 `node:sqlite` / SQLite 3.53.4 实建通过，10 项行为断言全过（见第九节）。**

#### (1) 任务与运行基线

```sql
CREATE TABLE tasks (
  id              TEXT PRIMARY KEY NOT NULL,
  project_id      TEXT NOT NULL REFERENCES projects(id),
  acceptance_kind TEXT NOT NULL CHECK (acceptance_kind IN ('byte-review', 'evidence-review')),
  approval_base   TEXT NOT NULL,          -- 任务被批准时的提交，不可变
  state           TEXT NOT NULL,
  created_at      INTEGER NOT NULL
) STRICT;

CREATE TABLE task_runs (
  id                  TEXT PRIMARY KEY NOT NULL,
  task_id             TEXT NOT NULL REFERENCES tasks(id),
  run_base            TEXT NOT NULL,      -- 本次起点：base 提交或 ckpt 提交
  parent_run_id       TEXT REFERENCES task_runs(id),  -- 派生自哪一跑
  fork_from_tree      TEXT,               -- 分叉自哪个 tree（时间旅行）
  experiment_group_id TEXT REFERENCES experiment_groups(id),
  harness_id          TEXT NOT NULL,
  harness_version     TEXT NOT NULL,
  state               TEXT NOT NULL,
  started_at          INTEGER NOT NULL,
  duration_ms         INTEGER,
  token_in            INTEGER,
  token_out           INTEGER,
  cost_micro_usd      INTEGER             -- 微美元整数，不用 REAL
) STRICT;

-- 写域声明：Proposal 下是硬白名单（越界即拒）；Agentic 下是上下文选择（越界告警）
CREATE TABLE task_scope (
  task_id    TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id),
  paths_json TEXT NOT NULL CHECK (json_valid(paths_json))
) STRICT;
```

> `run_base` 与 `approval_base` 有意双存，但**语义不同、判据不同**（见 4.4）。两者相等不是必须条件；Agentic 只要求 `approval_base` 是 `run_base` 的祖先。
> `cost_micro_usd` 用整数：`REAL` 是 float64，累加与聚合排序会漂；展示时除以 `1e6`。

#### (2) 实验组（Fork-Run 的载体）

```sql
CREATE TABLE experiment_groups (
  id             TEXT PRIMARY KEY NOT NULL,
  task_id        TEXT NOT NULL REFERENCES tasks(id),
  base_sha       TEXT NOT NULL,           -- 组内所有 Run 的共同起点
  created_by     TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  winning_run_id TEXT REFERENCES task_runs(id),  -- 人工选出的胜出者
  decided_at     INTEGER
) STRICT;
```

> 这张表不是「提前为 M2 铺路」，而是 M1 建 `task_runs` 时的必要外键目标。没有分组键，「并排对比」「按组算成本」都写不出来，而 `parent_run_id` 表达的是**派生关系**，不是**并列关系**。
> **注意循环外键**：`experiment_groups.winning_run_id → task_runs.id` 与 `task_runs.experiment_group_id → experiment_groups.id` 互为引用。写入顺序必须是「先建组（`winning_run_id` 为 NULL）→ 建 Run → 回填胜出者」；删除顺序相反，先清 `winning_run_id` 再删 Run 再删组。若用 `ON DELETE CASCADE` 会直接成环报错，**不要加**。

#### (3) 资源锁、围栏令牌与键规范化

```sql
-- 令牌计数器独立存放：锁行会被释放复用，计数不能跟着归零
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
  CHECK ((state = 'free') = (run_id IS NULL))
) STRICT;
```

**四条铁律**：

1. **授予在一个事务里**：`UPDATE resource_epochs SET last_token=last_token+1 WHERE resource_key=? RETURNING last_token` → 拿到唯一 token → 写锁行 `held` + `lease_until`。令牌单调性由 epochs 保证，**重启后从表里续，不从 0 起**。
2. **挂起只释放全局并发位**：`suspended` 行仍在，Session 串行位与 Worktree 写锁不释放。唤醒后写盘前 `UPDATE ... WHERE resource_key=? AND run_id=? AND fencing_token=?`，影响行数必须恰好 1，否则放弃并记 `fenced`。
3. **过期即失权**：`lease_until` 到点即视为无人持有，接管方直接领新 token，原持有者下次写入必然在第 2 条失败。
4. **GC**：`resource_epochs` **永不删除**（删了围栏就失效）；`resource_locks` 允许删 `state='free' AND lease_until < now-7d` 的行。原「锁行永不 DELETE」的原意是保住计数，而计数已搬去 epochs，因此这条可放松——否则每开一个 Worktree 就多一个 key，表会无限增长。

**资源键规范化（跨平台必做）**：`realpath` 解析链接 → 盘符与路径大小写折叠 → 拼 key。Windows 上 NTFS 不区分大小写且有 junction / 长路径，`C:\Repo` 与 `c:\repo\` 会生成两个 key 指向同一目录，锁直接失效。此项进实验 B 判据。

#### (4) 证据可信度分级

```sql
CREATE TABLE task_run_events (
  id                   TEXT PRIMARY KEY NOT NULL,
  run_id               TEXT NOT NULL REFERENCES task_runs(id),
  seq                  INTEGER NOT NULL,
  kind                 TEXT NOT NULL,     -- tool_call / message / checkpoint / terminal / error
  evidence_source      TEXT NOT NULL CHECK (evidence_source IN ('client-executed', 'agent-claimed')),
  tree_sha             TEXT,              -- checkpoint / 终态事件必填
  payload_json         TEXT CHECK (payload_json IS NULL OR json_valid(payload_json)),
  ignored_touched_json TEXT CHECK (ignored_touched_json IS NULL OR json_valid(ignored_touched_json)),
  created_at           INTEGER NOT NULL
) STRICT;
```

> 验收界面必须把 `agent-claimed` 显式标出。否则「测试通过」只是 agent 自述，验收会把自述当事实。
> `ignored_touched_json` 记录**被 `.gitignore` 覆盖但确实被改动**的路径（见 5.3 缺口 A）。

#### (5) Harness 实测能力矩阵

```sql
CREATE TABLE harness_capabilities (
  harness_id        TEXT NOT NULL,
  version_id        TEXT NOT NULL,
  env               TEXT NOT NULL CHECK (env IN ('linux', 'win32', 'darwin')),
  fs_delegate       INTEGER NOT NULL CHECK (fs_delegate IN (0, 1)),
  terminal_delegate INTEGER NOT NULL CHECK (terminal_delegate IN (0, 1)),
  session_load      INTEGER NOT NULL CHECK (session_load IN (0, 1)),
  session_resume    INTEGER NOT NULL CHECK (session_resume IN (0, 1)),
  measured_at       INTEGER NOT NULL,
  evidence_ref      TEXT NOT NULL,       -- 指向原始 JSON-RPC 抓包
  PRIMARY KEY (harness_id, version_id, env)
) STRICT;
```

> **`env` 是主键的一部分**：同一个 adapter 在 Linux 与 Windows 上的委派行为可能不同（路径处理、信号、子进程），能力值必须分环境记录，否则用 Linux 的实测结论去跑 Windows 就是新的「文档与实现脱节」。
> **查表落空 fail-closed**：无行 ≠ 能力齐全，而是「未实测」。按 `fs_delegate=0, session_load=0` 跑，UI 标 `unmeasured`。否则新接一个 harness 的第一天，就是安全假设最松的一天。

#### (6) 审批票据：种类、过期、一次性消费

```sql
CREATE TABLE approvals (
  id             TEXT PRIMARY KEY NOT NULL,
  run_id         TEXT NOT NULL REFERENCES task_runs(id),
  kind           TEXT NOT NULL CHECK (kind IN ('proposal_write', 'tool_call', 'delivery_accept')),
  seq            INTEGER NOT NULL,
  subject_digest TEXT NOT NULL,          -- 规范化 JSON 的 SHA-256
  base_sha       TEXT NOT NULL,
  effect_class   TEXT NOT NULL CHECK (effect_class IN ('in-worktree', 'external-effect')),
  state          TEXT NOT NULL CHECK (state IN
                   ('pending', 'approved', 'consuming', 'consumed',
                    'rejected', 'expired', 'interrupted', 'failed')),
  expires_at     INTEGER NOT NULL,
  decided_at     INTEGER,
  decided_by     TEXT,
  feedback_tag   TEXT                    -- missing-test / scope-drift / style …
) STRICT;

CREATE UNIQUE INDEX approvals_one_per_run
  ON approvals (run_id, kind) WHERE kind IN ('proposal_write', 'delivery_accept');
CREATE UNIQUE INDEX approvals_tool_call_once
  ON approvals (run_id, seq) WHERE kind = 'tool_call';
```

**五条铁律**：

1. **原子消费**：`UPDATE approvals SET state='consumed' WHERE id=? AND state='pending' AND subject_digest=? AND expires_at > ?`，影响行数必须恰好 1；0 行即视为已消费或已过期，本次不写。
2. **过期默认拒绝**：`expires_at <= now()` 一律判 `expired` 并落事件，不重试、不猜测。授权不能由自然语言注入。
3. **摘要规范化**：对**键递归排序后的 JSON** 求 SHA-256。`JSON.stringify` 键序敏感，跨版本重算会对不上（2.0 的 `digest()` 就是这个坑）。
4. **按钮语义由 kind 决定**：待办查询必须 `JOIN tasks` 取 `acceptance_kind`，不可仅凭 `task_runs.state` 渲染——`proposal_write` 是「批准并落盘」、`tool_call` 是「允许本次调用」、`delivery_accept` 是「验收通过 / 退回」。
5. **`effect_class` 决定默认动作**：`in-worktree` 可事后验收，`external-effect` 必须事前拦截且默认 `deny` 而非 `ask`（见 7·C5）。

> 不要用 `UNIQUE(kind, subject_digest)`：同一条 `pnpm test` 出现在两个 Run 里 digest 相同，第二次插入会被唯一索引直接拒掉，审批报 500。

### 3. 四个已知覆盖缺口（实测发现）

**缺口 A：`.gitignore` 覆盖的路径不进 tree。** 实测：被 `*.log` 忽略的 `debug.log` 被 `git add -A` 排除，未进 tree。而 `.env`、`dist/`、`.next/` 正好都在 ignore 里。
处理：不做 `git add -f`（会把密钥入库）；改为「检测到 ignored 路径被改动 → 写 `ignored_touched_json` → 验收页显式提示本次 diff 不含这些路径」。**用户必须知道验收视野的边界在哪。**

**缺口 B：ckpt ref 会进入 `git log --all`。** 实测出现 `3e70357 ckpt`。不污染分支（`--branches` 干净），但 `--all` / `fsck` / `branch --contains` 会遍历到。
处理：prune 策略——每个 Run 保留最近 N 个（默认 20），被 `artifacts` 引用的一律保留，其余 `git update-ref -d` + 定期 `gc --prune=now`。

**缺口 C：`read-tree -u` 不带 `--reset` 是硬报错，不是静默失败。** 实测：`fatal: -u is meaningless without -m, --reset, or --prefix`。
处理：文档与实现统一写 `git read-tree --reset -u <tree>`。好消息是漏参数会立刻炸，不会伪装成「恢复成功但文件没回来」。

**缺口 D：`write-tree` 的可复现性受换行符影响。** 实测 `git add` 时出现 `LF will be replaced by CRLF`。同一工作区内连续两次 `write-tree` 一致，但**跨 worktree（不同 `core.autocrlf`）可能不可比**，今日「证据可复现」会在明天变成「两个 tree_sha 不知道谁对」。
处理：项目级 `.gitattributes` 强制 `* text=auto eol=lf`（或按项目约定统一），并禁在 worktree 内改 `core.autocrlf`。此项进实验 B。

---

## 六、Week 1 前置验证门槛（Go / No-Go）

三项待验前提，**严禁靠协议文档做安全假设**。结果直接 `INSERT` 进 `harness_capabilities`（带 `env`），代码查表降级；无行一律按最保守能力处理。

| 待验前提 | 实测目标 | 降级判据与预案 |
| --- | --- | --- |
| **客户端委派边界** | `fs/write_text_file`、`terminal/*` 是否反向回调客户端 | 3 个 adapter 中 2 个不委派 → Proposal 走独立 `ProposalAdapter`，或 M1 只交付代码场景 |
| **审批挂起稳定性** | `request_permission` 挂起期间会话是否存活、拒绝后是否停住 | 不稳定或拒绝后仍硬做 → 高危操作降级为「事前容器约束 + 事后 Diff 验收」 |
| **会话续接能力** | 是否真实支持 `session/load` / `session/resume` | 普遍不支持 → 崩溃恢复默认 L2（ckpt 回放 + 确定性摘要，新起会话） |

**两条实验必须分开做**，否则分不清「adapter 没委派」和「Windows 上 spawn/信号不工作」：

- **实验 A（WSL2 / Linux，产出协议事实）**：`initialize` 能力位、`fs/*` 委派、`request_permission` 挂起/拒绝、`session/load`。判据必须能区分「没报错」与「参数没送到」。
- **实验 B（Windows，产出平台事实）**：`npx` 垫片、`taskkill /T` / Job Object 终止子进程树、跨平台文件锁、空格与中文路径、UTF-8、**资源键规范化**（`realpath` + 大小写折叠后同一目录必须得到同一 key）、**`write-tree` 可复现性**（见缺口 D）。

---

## 七、能力路线图（C1–C6 的可行性裁决）

> v1.2 的六条批注是「产品升维联想」，方向对，但工程量被系统性低估。本节把它们改写成**带前提、带成本、带降级承诺**的路线图。

| # | 主张 | 真实前提 | 裁决 | 里程碑 |
| --- | --- | --- | --- | --- |
| **C1** | Fork-Run 平行宇宙对照 | `experiment_group_id` + 带父 ckpt + 可比的客观指标 | **可做，依赖三样前置** | M2 前半 |
| **C2** | 先探后派 / 异构交叉审查 | 一次额外调用；历史数据；交叉审查成本 2× | **前半可做，后半降为可选** | M2 后半 / M3 |
| **C3** | 资产投影层（docx 进 worktree） | 只有节点级投影才保真；「无损往返」不成立 | **降到 L2，L3 明确不做** | M3 |
| **C4** | 黑匣子时间轴 + 时间旅行 | 「改了什么」可靠；「读了什么」依赖 `fs_delegate` | **写侧可做，读侧标 unmeasured** | M2（写侧） |
| **C5** | 可逆性分层 + 信任梯度 | 「worktree 内 100% 可逆」**不成立** | **判据改对后可做，价值最高** | M2 |
| **C6** | 失败驱动的元反射进化 | ≥30 条带标签失败样本 + 验证闸 | **延后，且必须带回放验证** | M3+ |

### C1 · Fork-Run（可做，前提缺一不可）

技术上没有障碍：`git worktree` 天然支持多开（实测两个 worktree 并存、共享 refs/objects、各自独立 index）。三个真实约束：

1. **配额**：N 路并发会瞬间打满 2–5 个运行位 → 必须按 `experiment_group_id` 合计占位（见 4.2）。
2. **可比性**：不同 Agent 改的文件集不同，`diff --stat` 不能排序。可自动排序的只有测试通过率、耗时、token、成本——而前两者恰好要求 `evidence_source='client-executed'`，**又落回「adapter 是否委派」这个单点假设**。
3. **样本**：「人类选了 A」是弱标签，前 30 次不能用于自动路由。所谓「私有 Benchmark」是**滞后兑现**的资产，不是第一天就有的能力。

### C2 · 智能路由（前半可做，后半别做默认）

- **先探后派**：Scout 是一次额外调用，成本可忽略（$0.001 级），但**延迟是真的**（每任务 +3 秒），且「历史同类任务通过率」冷启动为空 → 前 N 个任务只能靠静态规则。收益滞后。
- **异构交叉审查**：成本 2×，收益真实（同源盲区确实存在）但**无法度量**（你没法知道它本来会漏什么）。必须标为「高风险任务的可选策略」，**不能做默认**——否则每个任务都翻倍成本。

### C3 · 资产投影（承诺必须降级）

**「docx → md → docx 无损往返」不成立。** 本机实测：`pandoc` 未安装、`python-docx` 导入失败、无 LibreOffice——这条链路连工具都不在。即便装上，往返必然丢：`numbering.xml`（列表编号）、样式继承、分节与页眉页脚、域代码（TOC / 交叉引用）、批注与修订、表格 `gridSpan`/`vMerge`、图片锚定方式。

三级承诺：

| 级别 | 内容 | 成本 | 判定 |
| --- | --- | --- | --- |
| **L1** | 纯文本（md / tex / csv / 代码）进 worktree | 已有 | ✅ 现在就能用 |
| **L2** | **OOXML 节点级投影**：只对 `w:t` 文本节点读改写，其余 XML 树原样搬；diff 粒度到段落 | 2–3 周 | ✅ 值得做 |
| **L3** | 任意 Office 资产全保真往返 | 不可估 | ❌ 明确不做 |

> L2 还带来一个额外好处：段落级 diff 让「文档版单元测试」成为可能（字数、术语一致性、引用编号完整性 → `client-executed` 证据）。但**它与 `task_scope.paths_json` 有路径域错位**：`paths_json` 存原路径（`.docx`），投影后工作路径是 `.md`。统一规则：**`paths_json` 一律存投影后路径，原路径只作展示字段**。

### C4 · 时间轴（写侧可做，读侧别承诺）

- **「改坏了哪一行」可靠**：tree 快照 + `diff run_base..tree_sha`，实测成立。
- **「读了什么」不可靠**：只有在 `fs_delegate=1` 时 client 才看得见 `fs/read_text_file`；adapter 自己读则无痕。Windows 的 `ReadDirectoryChangesW` 只看写不看读。**标 `unmeasured`，不要画一个看起来完整的「读了 A、B、C」时间轴去骗人。**
- **颗粒度**：每次 `write-tree` 是 O(变更文件数)（git 有 stat cache），限定范围（只快照 `task_scope` 声明路径 + 新增）即可毫秒级。全仓几万文件时需频控（每 N 分钟或每 M 次工具调用）。
- **分叉**：`read-tree --reset -u` 可行（实测），但**必须配 4.4 的后代判定**，否则会被 409 拒掉。

### C5 · 可逆性分层（价值最高，但判据先改对）

**原文断言「隔离 worktree 内的本地读写与测试天然 100% 可逆」是错的。** worktree 只隔离工作目录，不隔离网络、`$HOME`、系统状态。反例全是常规动作：`pnpm test` 连生产库、发 webhook、调付费 API、写全局缓存、`npm publish`、`git push`。

**改对后的判据**——按「副作用是否越出 worktree」分类，不按「在不在 worktree 里」：

| `effect_class` | 例子 | 审批策略 |
| --- | --- | --- |
| `in-worktree` | 改文件、跑本地单测、`git diff` | **不事前打断**，验收时一起看 |
| `external-effect` | `git push`、发消息、写外部 API、`npm publish`、超额烧 token、改未受控原件 | **事前拦截**，且默认 `deny` 而非 `ask` |

**信任梯度也要改度量**：不是「连续 N 次通过就降级」（会被简单任务刷高），而是「同类 `effect_class` 动作的历史失败率 × 本次任务风险等级」。且降级只对 `in-worktree` 生效，`external-effect` 永不自动降级。

> 这一条是六条里唯一**真正能消灭审批疲劳**的：把 90% 的可逆动作从「事前问」挪到「事后看」，只对不可逆的外泄动作打断。它不需要任何新原语。

### C6 · 元反射进化（延后，且必须带闸）

- **样本前提**：`feedback_tag` 是人工标注，需要 ≥30 条同类失败才有信号。前期标注量不足时，自动复盘只会产出噪音。
- **必须接验证闸**：「LLM 改 LLM」的改动要在历史任务上回放并提升分数才接受，否则是自我强化——一次误判被固化成规则，之后永远错。
- **预算上限**：每次只允许追加/替换有限条目（如 skill 总量 +10% 封顶），否则半年后 system prompt 几千行。

> 顺序建议：C6 排在 C1 之后。C1 产出的「带胜出者的历史任务」正好是 C6 的验证集——**没有 C1，C6 无法自证有效**。

---

## 八、施工路线与工期

| 阶段 | 内容 | 时长（单人） |
| --- | --- | --- |
| **Week 1** | 实验 A / B → `harness_capabilities` INSERT → 能力矩阵表 → 锁 M1 范围 | 1 周 |
| **M1-a** | 新仓库 + v0.1 Schema + 迁移框架 + 围栏锁 + 调度 Policy | 2–3 周 |
| **M1-b** | 第 1 个 `AcpAdapter` 打通最小闭环（编辑 → 路由 → 流式 → 审批 → `diff run_base..tree_sha` 验收） | 2–3 周 |
| **M1-c** | 第 2 个外部 Adapter 撞穿接口 + 薄 UI（决策中心 / 验收 / 时间轴写侧） | 2–4 周 |
| **M2** | C1（含 `experiment_group_id`）+ C5（`effect_class`）+ C4 写侧 | +4–6 周 |
| **M3** | C3 的 L2（docx 节点级）+ C2 前半 + C6（样本够了再做） | +4–6 周 |

**自研总量不减，只是落在正确的位置。** 干净 Schema + 调度 Policy + 围栏锁 + 协议无关 Adapter + Worktree/沙箱 + 权限桥 + UI 的工作量不会少于 2.0（14k 行），但每一行都在核心资产上。**别把 ACP client 侧（`fs/*`、`terminal/*`、权限应答、能力降级）算成「适配一下」——那是 400–600 行，坑在编码、路径校验、输出流与取消，不在协议。**

---

## 九、实测记录（本版依据，可复跑）

**SQLite 侧**（`node:sqlite`，`sqlite_version 3.53.4`，内存库，10/10 通过）：

| 断言 | 结果 |
| --- | --- |
| 全部 `STRICT` 表 + 部分唯一索引 + `CHECK((state='free')=(run_id IS NULL))` 一次建成功 | OK |
| 两个不同 Run 的同 digest `tool_call` 均可插入 | OK |
| 同一 Run 第二张 `proposal_write` 被唯一索引拒 | OK |
| `state='free'` 但 `run_id` 非空被 CHECK 拒 | OK |
| `RETURNING` 取到 1→2 单调令牌 | OK |
| 旧 token 的围栏 UPDATE 影响 0 行，合法 token 1 行 | OK |
| `cost_micro_usd INTEGER` 与 `REAL` 均可在 STRICT 表 | OK |
| `json_valid` 拒绝非法 JSON | OK |

**git 侧**（临时仓库，`git 2.55.0.windows.3`）：

| 断言 | 结果 |
| --- | --- |
| `diff base HEAD` = 0 行（旧写法之病）；`diff base tree` = 2 files changed | 确认 |
| `git add -A` 前后 `write-tree` 不同（必须 add） | 确认 |
| 不挂 ref 的 tree/commit 会被 gc 回收；挂 `refs/agentos/` 后可查 | 确认 |
| `update-ref` 后分支与 HEAD 均未变 | 确认 |
| **无父 ckpt：`merge-base --is-ancestor base ckpt` exit=1（判定失败）** | 确认 |
| **带父 ckpt：同判定 exit=0，`log --graph` 得 `ckpt2 → ckpt → base`** | 确认 |
| 带父后 `diff base ckpt` 仍只含本次改动 | 确认 |
| `read-tree -u` 无 `--reset` 直接 `fatal`，不是静默失败 | 确认 |
| L2 回放后 HEAD 不变但工作区已变（`status` 显示 `M`/`A`）→ `run_base` 必须取 ckpt commit | 确认 |
| ignore 文件（`debug.log`）不进 tree | 确认 |
| `git log --all` 会列出 ckpt 提交 | 确认 |
| 无 pandoc / python-docx / LibreOffice（C3 链路零依赖） | 确认 |

---

## 十、修订记录（v1.2 → v2.0）

| # | v1.2 写法 | 问题 | v2.0 写法 |
| --- | --- | --- | --- |
| 1 | 两个 `base_sha`（`task_runs` / `task_scope`），不等即 409 | 严格相等禁掉了 Fork-Run、时间旅行分叉、主分支前进后重跑——C1 与 C4 被自家契约拒掉 | 拆 `tasks.approval_base`（不可变）与 `task_runs.run_base`（每跑可变）；Proposal 严格相等，Agentic 用 `merge-base --is-ancestor` 后代判定 |
| 2 | checkpoint 用**无父提交** | `merge-base --is-ancestor` 判定失败（实测 exit=1），时间轴断成孤立节点，分叉合法性无法校验 | 改为 `commit-tree -p <prev>`（带父），实测 exit=0 且 `log --graph` 完整 |
| 3 | 验收 `diff base_sha tree_sha` | 分叉后左端是「批准基线」，会把分叉点之前的历史改动重复计入 | 验收区间固定 `run_base..tree_sha` |
| 4 | 无实验组概念 | C1 的「并排对比」「按组算成本」无分组键；`parent_run_id` 是派生关系不是并列关系 | 新增 `experiment_groups` 表 + `task_runs.experiment_group_id`；组内合计占 1 个并发位 |
| 5 | `cost_usd REAL` | float64 累加与聚合排序会漂 | `cost_micro_usd INTEGER` |
| 6 | `harness_capabilities` 无 `env` | 同一 adapter 在 Linux / Windows 委派行为可能不同，用一侧结论跑另一侧 | 主键加 `env`，分环境实测 |
| 7 | 锁行「永不 DELETE」 | 计数已搬去 `resource_epochs`，锁行可删；否则每开一个 Worktree 多一个 key，表无限增长 | `epochs` 永不删；`locks` 可删 `free` 且过期 7 天的行 |
| 8 | 未提 `.gitignore` 覆盖路径 | 验收 diff 天生看不到 `.env`/`dist`，用户以为「全部改动都在这」 | `task_run_events.ignored_touched_json` + 验收页显式提示 |
| 9 | 未提 ckpt 会进 `log --all` | 侧引用会污染 `--all` / `fsck` 的遍历 | prune 策略：每 Run 保留最近 20，被 `artifacts` 引用的永久保留 |
| 10 | 「`read-tree` 默认只改索引」 | 表述不准：单用 `-u` 是硬报错，不是静默 | 统一写 `read-tree --reset -u` |
| 11 | 未提换行符 | 跨 worktree 的 `tree_sha` 可能因 `core.autocrlf` 不可比，「证据可复现」失真 | 项目级 `.gitattributes` 统一 `eol=lf`；缺口 D 入实验 B |
| 12 | 审批无 `effect_class` | C5 的可逆性判据无处存放 | `approvals.effect_class`，`external-effect` 默认 `deny` |

**未改动**：四条主干决策、双模式分叉（`acceptance_kind` 唯一真相源）、调度拆表、Week 1 拆实验的顺序。

---

## 十一、仍待决（不阻塞 M1）

1. **`events` 与 `task_run_events` 的职责边界**——两者现在会重复。建议：`events` 只放领域事件（WS 推送 / 审计），`task_run_events` 只放执行轨迹（时间轴 / 恢复），M1 用代码约定，M2 再拆表。
2. **`outbox` 的用途**——2.0 里它承担 IM 消息补发；M1 若只做 Web，可先空置但要保留表，免得 M2 加 IM 时改状态机。
3. **轻 DAG 的节点/边表**——M1 若不做，建了就是死表。等 Week 1 实测完、M1 范围锁定后再定。
4. **M1 是否含 `ProposalAdapter`**——取决于实验 A 的结论。这是唯一必须在 Week 1 结束后立刻拍板的范围问题。

---

> **一句话收束**：这份设计的稀缺处在于「审批 / 验收 / 围栏」这套纪律，而不是执行层。所以所有「能力升维」都必须先过一道许可检查——**先问契约许不许，再问工程量够不够**。v1.2 的六条批注里，有三条就是没过这道检查：它们想改变基线，而基线当时被冻着。本版把冻结点改成「带闸的门」，C1 与 C4 从此可以合法地走进去。
