# AgentOS Core

**本地优先的多 Agent 与 Harness 控制平面（`v2.0.0`）** — 让多个编码 Agent 并行干活，但不交出仓库主权、验证标准、隔离边界与注意力。

> `v2.0.0` · `Node.js >= 22.16` · `Git >= 2.38` · `Pure TypeScript (tsc)` · `4 个运行时依赖` · `SQLite STRICT (Schema v203 · 36 表)` · `T0 / T1 双层隔离` · `零构建前端（23 ES 模块 · 严格 CSP）` · `Windows 11 主力实测`

[为什么做它](#为什么做它) · [架构总览](#架构总览) · [核心能力](#核心能力) · [5 分钟上手](#5-分钟上手) · [T1 Docker 沙箱](#t1-docker-沙箱) · [目标团队与 Reduce 合并](#目标团队与-reduce-合并) · [安全与可信边界](#安全与可信边界) · [CLI 与飞书速查](#cli-与飞书速查) · [目录结构](#目录结构) · [路线图](#路线图)

---

## 为什么做它

直接把多个 AI 编码 CLI 放进仓库里跑，很快会撞上四堵墙：

| 常见痛点 | AgentOS Core `v2.0` 的解法 |
| --- | --- |
| **黑盒失控 & 绕过写围栏**：多数开源 ACP CLI 不走客户端 `fs/*` 委托，带 Shell 直接写盘 | **Fail-Closed 能力探针 + `D9` 强制 `T1` 容器隔离**：按 `(harness_id, version, env)` 实测能力；未实测直接拒跑；`bypass=1` 执行器（如 `dsh`）强制运行在 Docker `T1-container`，引擎未启动一律拒跑 |
| **空心绿灯 & 自审失真**：没有独立检查也报“通过”，模型自称看了代码却编造路径/引用 | **诚实 `green` 门禁 + Tier 2 异构盲审 + 不可变裁决**：零独立检查最高 `amber`；`artifact` 报告默认跑路径与原文引用核查；Tier 2 盲审强制 `modelFamily` 互斥并附带负面范围声明；所有放行写入只追加 `run_adjudications` |
| **能拆不能合 & 通知刷屏**：多 Agent 并行产出分支难以合并，十几个子任务消息轰炸 IM | **DAG 编排 + 增量 3-way Reduce + 注意力防火墙**：`git merge-tree --write-tree` 零污染合并，非文本冲突跳过 AI，纯文本冲突限域求解；`exception_only` 下绿灯入静默池批量验收 |
| **跑分波动 & 踩坑不复利**：单次 Eval 翻转率高，人工拒绝的教训下次照样重犯 | **Eval `repeat=1..5` + `dev/val` 隔离 + `PolicyCompiler`**：同 `base_sha` 多次回放统计 `pass@1` / `pass-all@N` / `flaky` 与 `input_fingerprint`；从 `.blobs/` 原始轨迹 AI 起草 `P1–P4` 制度规则，经人工 `byte-review` 与哈希绑定回放门禁生效 |

---

## 架构总览

```mermaid
flowchart TB
  subgraph Entry["交互入口（Loopback / 长连接）"]
    Web["Web Workbench (23 原生 ES 模块 · 9 视图 · 严格 CSP)"]
    CLI["CLI (三态 Daemon 自动代理)"]
    Feishu["飞书 Bot (零依赖 pbbp2 长连接 · 卡片 2.0)"]
  end

  subgraph API["HTTP / WS 路由层 (src/api/)"]
    Routes["server.ts + routes/{goals,evals,policies}.ts"]
  end

  subgraph Core["Control Plane (src/core/)"]
    Goals["目标团队引擎 (14 无环模块: DAG / 6合1 / Handoff / Reduce)"]
    Truth["真值门禁 (Tier 1 确定性 + Tier 2 异构盲审 + 不可变裁决)"]
    Policy["PolicyCompiler (4 无环模块: AI 原始轨迹起草 / 哈希门禁 / 代谢)"]
    Eval["Eval Bench (repeat=1..5 / input_fingerprint / dev-val 隔离)"]
    Sched["调度与治理 (能力闸门 / 两阶段 CAS 审批 / 单调锁 / Cron)"]
  end

  subgraph Infra["隔离、执行、账本与存储"]
    Sandbox["SandboxProvider (T0 Worktree + T1 Docker / WSL2 · safe-tar)"]
    RT["RuntimeAdapter (ACP stdio / Proposal HTTP+SSE / Fake)"]
    Git["GitLedger (隔离 Worktree / Checkpoint / merge-tree)"]
    Store["SQLite WAL (Schema v203 · 36 STRICT 表) + .blobs/ SHA-256 外置仓"]
  end

  Web --> Routes
  CLI --> Routes
  Feishu --> Core
  Routes --> Core
  Core --> Sandbox
  Core --> RT
  Core --> Git
  Core --> Store
```

**极简技术栈（仅 4 个运行时依赖）**：`croner`（定时调度）、`dotenv`（环境变量加载）、`ws`（WebSocket 实时事件流）、`zod`（请求与配置强校验）。SQLite 直接使用 Node 内置 `node:sqlite`，HTTP/SSE 客户端、`.blobs/` 外置归档、`safe-tar` 容器快照同步与飞书 `pbbp2` 二进制协议均为纯标准库实现，前端零打包器（无需 Vite / Webpack）。

---

## 核心能力

### 1. 干净底座、`.blobs/` 归档与诚实会计（`v2.0-a`）
- **内容寻址大载荷外置**：大事件与原始执行轨迹自动落盘 `<dataDir>/.blobs/<sha256>.txt`（读取重哈希校验），逐字 SSE 分片合并，SQLite 主库保持轻盈；在线快照备份升级为 **`formatVersion: 2`**（`VACUUM INTO` + `blobs/` + SHA-256 清单）。
- **`unknown` 一等公民与缓存观测**：Token、耗时、费用允许为 `null`（绝不把缺失记为 `0`），记录 `prompt_cache_hit_tokens` / `miss` / `cache_write_tokens` 与微美元 `cost_micro_usd`；重启停机时间不混入 `duration_ms`。
- **确定性停机交接单**：中断/取消/超时自动生成结构化 `handoff` 摘要并保留最长 `32,000` 字 `partialSummary`，方便 L1/L2 续跑或换执行器接力。

### 2. 诚实 `green` 门禁、Tier 2 异构盲审与不可变裁决（`v2.0-b`）
- **严格零空心绿灯（D4）**：没有任何独立 Tier 1 检查或 Tier 2 盲审的 Run 最高只能得 `amber`（`unverified_no_checks`）；`artifact` 只读报告默认自动运行路径存在性与原文引用核查（`artifact_paths_exist` / `artifact_quotes_match`）。
- **测试防篡改可见化（D6）**：记录 `contract_digest` 与 `evaluator_digest`；修改/删除 `protectedTestPaths` 匹配文件时标记 `amber`（`test_files_modified`），绝不静默覆盖测试。
- **Tier 2 异构交叉盲审（D5）**：按项目 `blindReview` 策略触发（`sensitive_or_goal` / `goal_only` / `always`），强制审校者与作者 **`modelFamily` 互斥**，产出结构化 `P0/P1/P2` 发现与**负面范围声明**（`negativeScopeFlags`）；单任务 `P0/P1` 自动返工上限 `1` 轮（硬上限 `2`），Goal 合后不通过停 `review_required` 交人裁决。
- **非破坏不可变裁决**：所有放行/豁免写入只追加 `run_adjudications`（SQLite 触发器禁止 `UPDATE`/`DELETE`），绑定 `target_verdict_digest`。

### 3. `SandboxProvider` SPI 与 `T1` Docker 容器隔离（`v2.0-c`）
- **`T0-worktree` 与 `T1-container` 双层统一**：`src/sandbox/` 封装跨平台 Docker / WSL2 引擎探测、`safe-tar` 双向安全同步（拒绝 symlink/路径穿越）、只读根文件系统、非 root `1000:1000` 与资源上限（`cpus` / `memoryMb` / `pidsLimit` / `tmpfsMb`）。
- **Verifier 断网隔离（D7）**：`T1` Verifier 容器强制 **`--network none` + 零 `envRefs`**，杜绝测试阶段联网投毒或密钥泄露。
- **`bypass=1` 强制 `T1`（D9）**：任何实测 `direct_disk_write_bypass=1` 的 ACP 执行器（如 `dsh`）必须运行在 `T1-container`；Docker 未启动一律 `fail-closed` 拒跑。具备 `fs_delegate=1 && bypass=0` 的执行器（如 `codebuddy`）与只读 `proposal` 仍可在 `T0` 无 Docker 运行。

### 4. Eval `repeat=1..5` 与 `PolicyCompiler` 制度复利（`v2.0-d`）
- **可重复 Eval Bench**：支持 `--repeat 1..5` 多次独立回放，输出 `pass@1`、`pass-all@N`、`flaky` 翻转率、单题耗时与同口径成本对比（`provider-usage` vs `context-delta` 严格隔离）；按 `input_fingerprint` 绑定输入指纹，支持 `development` / `validation` holdout 拆分与 `eval compare`。
- **`PolicyCompiler`（D10 / D11）**：
  - 默认 **AI 从 `.blobs/` 未剪辑原始轨迹起草** `P1–P4` `draft` 规则（也可手工 JSON 起草），支持针对历史 Run 做反事实回放评估（`policy counterfactual`）。
  - 100% 须经人工 `byte-review`（绑定 64 位 `rule_sha`）激活；有 Eval 用例时要求完整哈希绑定回放收据，冷启动零用例项目允许显式填写 `--waiver-reason`（`bootstrap_waiver`）激活。
  - 状态机事件写入只追加 `policy_rule_events`（触发器保护），支持一键 `rollback`（可选 `--restore-previous`）与 `retire` 代谢。

### 5. 多 Agent 目标团队（Goals DAG + Reduce 收口）
- **1 节点 = 1 持久 Task + 双向同步**：重跑、续跑、分叉、对比实验全部追加在同一 `task_id` 下；工作台操作实时回写 `goal_nodes`。
- **6 合 1 节点恢复工具箱**：`确认产物继续`、`L1/L2 续跑`、`检查点分叉`、`Fork-Run 对比实验`、`干净重跑`（可切执行器并追加指引）、`跳过`。
- **增量 3-way Reduce 合并**：按 `(layer, ordinal)` 拓扑序 `git merge-tree --write-tree` 零污染合并，完整汇总导出 `GET /api/v1/goals/:id/summary.md`。

### 6. 零构建 Web Workbench（9 大视图）& 飞书长连接
- 严格 CSP（`default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self' ws://127.0.0.1:* http://127.0.0.1:*; frame-ancestors 'none'`），**23 个原生 ES 模块** + 双向磁盘扫描静态白名单。
- 9 个一级视图：**工作台**、**目标团队**、**决策中心**、**Harness Studio**、**Agent Studio**、**项目与定时**、**评估基准**、**制度编译器**、**审计与状态**（含沙箱状态、存储水位、备份与 Worktree GC）。
- 纯标准库飞书 `pbbp2` WebSocket 长连接（免公网域名）、幂等 Outbox 与卡片 2.0；Windows 原生无窗口后台 Daemon、`.NET` 托盘与免管理员开机自启。

---

## 5 分钟上手

以下命令以 **Windows PowerShell 5.1** 为例（所有脚本使用 `npm.cmd`，不依赖 `&&`）。

### 前置条件
- **Node.js `>= 22.16`**（内置 `node:sqlite`，推荐 Node 22/24/26）
- **Git `>= 2.38`**（支持 `git merge-tree --write-tree`）
- **Docker Desktop（Linux 容器）或 WSL2 Docker**（可选；仅运行 `bypass=1` 执行器如 `dsh` 或启用 `T1` Verifier 时必需）
- 至少一个可用执行器：本机 **Ollama**、免费 **ACP CLI**（如 CodeBuddy）、**Antigravity CLI (`agy acp`)**，或 **DeepSeek / OpenAI** 兼容 API

### 第 1 步：安装依赖并配置 `.env`

```powershell
git clone <your-repo-url> agentos-core
Set-Location agentos-core
& npm.cmd ci
Copy-Item .env.example .env
```

按需填写 `.env`（**密钥仅通过 `envRefs` 变量名引用，绝不明文落盘 SQLite 或提交 Git**）：

```dotenv
# 可选：本机 Ollama（零费用）
LOCAL_OLLAMA_BASE_URL=http://127.0.0.1:11434/v1/chat/completions
LOCAL_OLLAMA_MODEL=qwen3.5-4b-q6
LOCAL_OLLAMA_API_KEY=ollama

# 可选：DeepSeek API / Harness
DEEPSEEK_API_KEY=

# 可选：Antigravity CLI (agy) 无头模式 / Gemini CLI
GEMINI_API_KEY=

# 可选：飞书长连接机器人
FEISHU_APP_ID=
FEISHU_APP_SECRET=
FEISHU_ALLOWED_OPEN_IDS=

# 可选：Windows 下使用 WSL2 Docker 引擎（替代 Docker Desktop）
AGENTOS_DOCKER_WSL_DISTRO=
```

### 第 2 步：安装工具链并初始化预设

```powershell
# 可选：在 .tools/ 局部安装国产 ACP 工具链
New-Item -ItemType Directory -Path .tools -Force | Out-Null
& npm.cmd --prefix .tools install @deepseek-ai/dsh @tencent-ai/codebuddy-code

# 初始化 4 套内置预设并执行在线实测探针（不会伪造能力）
& npm.cmd run init-presets -- --probe
```

内置 **4 套** 开箱预设（按决策 `D8` 保持精简）：

| 预设 ID | 协议 | 档位 | `modelFamily` | 默认隔离 | 超时（墙钟 / 空闲） | 说明 |
| --- | :---: | :---: | :---: | :---: | :---: | --- |
| `local-qwen35-4b` | `proposal` | `local` (`$0`) | `qwen` | `readonly` | 不限 / `480s` | 本机 Ollama SSE 流式，剥离 `<think>`，适合规划与只读分析 |
| `codebuddy-hy4-flash` | `acp` | `free` (`$0`) | `hunyuan` | `T0 worktree` | `1800s` / `180s` | 支持 `fs_delegate=1` 与 `session_load=1`，无 Docker 可跑 |
| `dsh-v41-flash` | `acp` | `paid` | `deepseek` | **`T1 container`** | `1800s` / `180s` | `bypass=1`，强制 `agentos-t1-dsh:v1` 容器运行（D9） |
| `deepseek-proposal-flash` | `proposal` | `paid` | `deepseek` | `readonly` | `180s` / `180s` | 只读 HTTP Responses API 提案模式 |

> **接入更多 ACP CLI（无需改动内核）**：支持通过 `harness add` 或 **Harness Studio** 直接接入 **Antigravity (`agy acp`)**、**Codex (`@agentclientprotocol/codex-acp`)**、**Claude Code (`@agentclientprotocol/claude-agent-acp`)**、**Gemini CLI (`@google/gemini-cli`)** 与 **OpenCode (`opencode acp`)**，完整步骤见 [USER_GUIDE.md](docs/USER_GUIDE.md)。

### 第 3 步：启动控制面

```powershell
# 方式 A（推荐）：Windows 无窗口常驻后台 + 系统托盘 + 自动打开浏览器
& npm.cmd run daemon:start -- --allow D:\YourWorkspace --tray --open

# 方式 B（临时调试）：前台直接运行
& npm.cmd start -- --allow D:\YourWorkspace --port 8765
```

浏览器打开打印的 `http://127.0.0.1:8765/#access=<一次性令牌>`（自动换取 `HttpOnly; SameSite=Strict` Cookie 并立即擦除 URL 哈希）。默认数据目录为 `~/.local/share/agentos-core`。

### 第 4 步：注册项目、配置真值与运行

1. 在「**项目与定时**」注册本地 Git 仓库，配置 **真值策略**：`no_ignored_touched`、`command`（含 `linkDirs: ["node_modules"]`）、`sensitivePaths`、`protectedTestPaths` 及 `blindReview`（推荐 `sensitive_or_goal`）。
2. 在「**工作台**」提交单任务，或在「**目标团队**」提交大目标拆解 DAG 并发执行、Reduce 合并与验收。
3. 遇到人工拒绝或真值失败时，前往「**制度编译器**」从原始轨迹起草规则，并在「**评估基准**」用 `--repeat 3` 做回归验证。

---

## T1 Docker 沙箱

运行 `dsh-v41-flash` 或其他 `bypass=1` 执行器前，请先启动 Docker Desktop（Linux 容器模式）或指定 WSL2 发行版（`--wsl Ubuntu`），并构建两枚官方镜像：

```powershell
# 构建 agentos-t1-verifier:v1 与 agentos-t1-dsh:v1
& npm.cmd run sandbox:build

# 如需国内镜像加速（apt + npm）或使用 WSL2 Docker：
& npm.cmd run agentos -- sandbox build --image all --apt-mirror mirrors.aliyun.com --registry https://registry.npmmirror.com [--wsl Ubuntu]

# 查看引擎与镜像就绪状态
& npm.cmd run agentos -- sandbox status

# 预览/回收残留沙箱容器
& npm.cmd run agentos -- sandbox gc --dry-run
```

---

## 目标团队与 Reduce 合并

```mermaid
flowchart LR
  Draft["drafting / planning"] --> Wait["awaiting_approval (带 version 乐观锁)"]
  Wait --> Run["running (DAG 并发调度 + 6合1恢复)"]
  Run -- "主线失败/暂停" --> PF["partial_failed"]
  PF -- "重试/切执行器/确认/跳过" --> Run
  Run -- "仅 artifact / 零代码改动" --> Rev["review_required (默认跑路径/引用核查)"]
  Run -- "存在 workspace 改动" --> Red["reducing (按 layer, ordinal 增量 3-way)"]
  Red -- "非文本冲突 或 AI 轮次耗尽" --> Conf["conflict_escalated (read-only 告警)"]
  Conf -- "选 ours/theirs · 排除节点 · 换执行器重试" --> Red
  Red -- "合并成功 -> 单次总真值 + 可选异构盲审" --> RevAll["review_required (green / amber / red)"]
  RevAll -- "语义冲突 red / 盲审不通过: 手动 fix-truth" --> Red
  RevAll -- "apply-branch (可选, 解耦)" --> Branch["agentos/goal-shortId 分支"]
  RevAll -- "acceptGoal (写不可变裁决 + 级联收口)" --> Done["completed"]
```

**5 条核心硬不变量**：
1. **子节点原始快照永不篡改**：排除/恢复节点、AI 解冲突、语义修复均基于合成提交推进，任意子节点的 `result_tree_sha` 始终不可变。
2. **非文本冲突严格跳过 AI**：`binary`、`modify_delete`、`file_directory`、`mode_or_symlink`、`other` 直接停在 `conflict_escalated` 交人工选侧。
3. **AI 解冲突确定性围栏**：默认优选 `free` 且无写绕过的 ACP；每次求解后强制校验 `changedFiles ⊆ conflictFiles`、`no_ignored_touched` 与零冲突标记。
4. **语义冲突与盲审不通过绝不自动改全仓**：停在 `review_required`，仅人工显式触发 `fix-truth` 后拉起独立追踪 Run 修复。
5. **不静默丢代码 & 推分支与验收解耦**：`apply-branch` 不改 Goal 状态；`acceptGoal` 写入 `run_adjudications` 并级联收口已完成子任务。

---

## 安全与可信边界

### 已实现的防线
- **鉴权与网络**：仅监听 `127.0.0.1`，Origin 校验、`HttpOnly; SameSite=Strict` Cookie、`#access=` 自动擦除、WS `401` 前置探活与同 IP 60s 限频。
- **前端与静态资源**：严格 CSP（零内联脚本/样式）、23 个 ES 模块显式静态白名单与双向磁盘扫描。
- **审批、裁决与并发**：两阶段 CAS 审批（绑定 `approval_base` 与 SHA-256 摘要）、只追加 `run_adjudications` / `policy_rule_events` 触发器、单调 `fencing_token` 锁、`storage-lock.sqlite` 防双开。
- **双层隔离**：`T0` 提供目录级 `git worktree` 隔离；`T1` Verifier 强制 **`--network none` + 零 `envRefs`**；`T1` Agent 容器非 root、只读根、资源受限并通过 `safe-tar` 同步变更。
- **凭据与日志**：API Key 仅存 `.env` 变量名；滚动日志自动脱敏；`.blobs/` 读取重哈希校验；崩溃重启由 `reconcileOnBoot` 收口悬挂状态。

### 明确的非目标 / 当前边界（诚实声明）
- **单机单所有者信任模型**：切勿直接暴露到公网或多人共享环境。
- **`T1` Agent 容器的 API Key 边界（D7）**：Agent 容器不会挂载整份 `.env`，但仍会通过进程环境接收该 Harness 声明的 `envRefs` 原始密钥（`secretProxyEndpoint` 宿主注密代理接口已预留、尚未实现）；高安全场景请勿用它执行恶意代码。
- **`T0` 隔离范围**：`T0`（如 `codebuddy`）依赖 `git worktree` + 客户端 `fs/*` 委托，不隔离网络、`$HOME` 或宿主机 OS 状态。
- **Schema `v200+` 单版契约（D3）**：`v2.0` 已删除历史 `v1→v6` 迁移；打开旧 `v1.x` 库会 `fail-closed` 报错提示备份后重建。`v200 → v201 → v202 → v203` 支持无损就地升级。
- **平台验证范围**：主力实测环境为 **Windows 11 (`win32`)**；Linux / macOS 保留了分支代码，尚未完成全流程真机实测。

---

## CLI 与飞书速查

所有业务子命令内置**三态 Daemon 自动代理**（健康常驻时走 Loopback REST 转发，零 SQLite 锁冲突；`--local` 强制直连，`--require-daemon` 强制要求 Daemon）。

```powershell
# 常驻服务管理
& npm.cmd run daemon:start -- --allow D:\Workspace --tray --open
& npm.cmd run daemon:status
& npm.cmd run daemon:restart -- --tray --open
& npm.cmd run daemon:logs -- --lines 100 --follow
& npm.cmd run daemon:autostart -- enable --allow D:\Workspace
& npm.cmd run daemon:stop

# 预设、项目、真值与沙箱
& npm.cmd run init-presets -- --probe
& npm.cmd run agentos -- project add D:\Workspace\my-repo --name my-repo
& npm.cmd run agentos -- project truth-get <projectId>
& npm.cmd run agentos -- project truth-set <projectId> --version 1 --file truth.json
& npm.cmd run agentos -- harness probe <harnessId>
& npm.cmd run agentos -- sandbox status
& npm.cmd run agentos -- sandbox build --image all
& npm.cmd run agentos -- sandbox gc --dry-run

# 单任务、注意力简报与批量验收
& npm.cmd run agentos -- task submit --project <id> --title "修复构建" --desc "..." --harness codebuddy-hy4-flash
& npm.cmd run agentos -- digest
& npm.cmd run agentos -- task accept-green
& npm.cmd run agentos -- run apply-branch <runId> --branch agentos/fix-build

# 目标团队（Goals）与 Reduce 交付
& npm.cmd run agentos -- goal create --project <id> --title "并行重构" --desc "..." --harness local-qwen35-4b
& npm.cmd run agentos -- goal plan <goalId>
& npm.cmd run agentos -- goal approve <goalId> --version <v>
& npm.cmd run agentos -- goal status <goalId>
& npm.cmd run agentos -- goal reduce <goalId> [--resolver <id>] [--exclude n2] [--include n2]
& npm.cmd run agentos -- goal fix-truth <goalId> [--harness <id>] [--desc "..."]
& npm.cmd run agentos -- goal apply-branch <goalId> [--branch agentos/custom]
& npm.cmd run agentos -- goal accept <goalId>

# Eval Bench（repeat / holdout / compare）
& npm.cmd run agentos -- eval run <suiteId> --variants codebuddy-hy4-flash,dsh-v41-flash --repeat 3 --split development --wait
& npm.cmd run agentos -- eval compare --baseline <batchA> --candidate <batchB>
& npm.cmd run agentos -- eval report <batchId>

# PolicyCompiler 制度编译器（D10 / D11）
& npm.cmd run agentos -- policy list --project <id>
& npm.cmd run agentos -- policy draft --project <id> --mode ai --run <runId>
& npm.cmd run agentos -- policy counterfactual <ruleId> --run <runId>
& npm.cmd run agentos -- policy activate <ruleId> --sha <64hex> [--receipt receipt.json | --waiver-reason "冷启动暂无用例"]
& npm.cmd run agentos -- policy rollback <ruleId> --reason "误报" [--restore-previous]
& npm.cmd run agentos -- policy retire <ruleId> --reason "已被单测覆盖"

# Worktree GC 与在线快照备份（formatVersion: 2，含 .blobs/）
& npm.cmd run agentos -- worktree status
& npm.cmd run agentos -- worktree gc --dry-run
& npm.cmd run agentos -- backup create
& npm.cmd run agentos -- backup verify <backupId>
& npm.cmd run agentos -- backup restore <backupId> --out D:\RestoreCheck
```

**飞书对话指令**（仅授权 `open_id` 可执行）：

| 指令 | 中文别名 | 作用 |
| --- | :---: | --- |
| `/bind` | `绑定` | 绑定当前私聊/群聊为通知与审批目标 |
| `/status` | `状态` | 查看环境、全局并发槽、任务与待审批数 |
| `/todos` | `待办` | 列出当前待审批决策 |
| `/goals` | `目标` | 列出活跃与待处理的目标团队 |
| `/digest` | `简报` | 输出注意力简报（红/黄/绿池 + 目标团队状态） |
| `/approve <前8位ID>` | — | 批准待审批项 |
| `/reject <前8位ID>` | — | 拒绝待审批项 |

---

## 目录结构

```text
agentos-core/
├── src/
│   ├── api/                    # Loopback HTTP API、WS 实时流、静态白名单与零构建 Web UI（23 ES 模块）
│   │   ├── server.ts           # HTTP / WS 入口与鉴权中间件
│   │   ├── routes/             # 3 个无环路由模块（goals.ts / evals.ts / policies.ts）
│   │   └── public/             # index.html / style.css / app.js + 22 个原生 ES 模块
│   ├── channels/feishu/        # 零依赖 pbbp2 二进制长连接、卡片 2.0 与 Outbox 投递
│   ├── cli/                    # CLI 入口与三态 Daemon 自动代理
│   ├── core/                   # 控制面核心（调度、执行器、真值门禁、异构盲审、Eval、GC、预设）
│   │   ├── goals/              # 14 个无环子模块（blueprint/dag/delivery/failure-policy/handoff/planner/problem-framer/queries/recovery/reducer/resolver-runner/service/shared/summary）
│   │   └── policy-compiler/    # 4 个无环子模块（types/evaluator/drafter/service）
│   ├── sandbox/                # 6 个无环子模块（types/index/worktree-provider/docker-cli/docker-provider/safe-tar）
│   ├── domain/                 # 领域类型、错误码、规范化 JSON 摘要与跨平台资源键
│   ├── runtime/                # ACP / Proposal / Fake 适配器、SSE HTTP 客户端、探针、Daemon 与日志轮转
│   ├── storage/                # SQLite STRICT Schema v203（36 表）、WAL、锁、.blobs/ 归档与 backup v2
│   └── workspace/              # GitLedger、安全 Git 调用封装与路径围栏
├── docker/                     # T1 镜像定义（Dockerfile.agentos-dsh / Dockerfile.agentos-verifier）
├── scripts/                    # Windows 托盘（agentos-tray.ps1）与 T1 镜像构建（build-t1-images.ps1）
├── test/                       # 22 个测试文件（21 *.test.ts + mini-dom；22 套件 / 76 项用例，含 1 项 live Docker）
├── probes/                     # 真实环境协议与平台探针脚本（probe:*）
└── docs/                       # 用户手册、架构契约 RFC 与真机实测记录
```

---

## 测试与文档

### 校验与测试

```powershell
& npm.cmd run typecheck   # tsc --noEmit（0 错误）
& npm.cmd run build       # tsc 编译输出至 dist/
& npm.cmd test            # 编译并运行全部测试（22 套件 / 76 用例；Docker 未启动时 live Docker 项自动跳过）
```

如需针对真实本机环境单独跑协议探针，可使用 `probe:win32`、`probe:acp`、`probe:proposal`、`probe:dsh`、`probe:fork`、`probe:feishu`（详见 [package.json](package.json)）。

### 文档导航

- [完整使用指南（USER_GUIDE.md）](docs/USER_GUIDE.md) — 安装、预设与自定义 ACP CLI 接入（含 `agy`）、T1 Docker、目标团队、真值/盲审、Eval Bench、PolicyCompiler、飞书绑定与 FAQ
- [文档索引（docs/README.md）](docs/README.md) — 全仓文档目录
- [架构设计与契约 RFC（docs/design/）](docs/design/README.md) — 从立项碰撞到架构契约演进
- [真机实测手册与记录（docs/field-tests/）](docs/field-tests/README.md) — 多轮实测剧本与问题修复记录

---

## 路线图

| 阶段 | 状态 | 核心内容 |
| --- | :---: | --- |
| `v0.1` | ✅ 已完成 | SQLite 强契约、Git 账本、ACP/Proposal 适配、Web Workbench、飞书长连接、Eval Bench、Windows 常驻与托盘 |
| `v1.0 Slice 1` | ✅ 已完成 | 前置自动真值门禁、绿灯静默池与批量验收、飞书例外防火墙 + `/digest`、跨平台在线快照备份与隔离恢复 |
| `v1.1-a` / `a2` | ✅ 已完成 | 多 Agent 目标团队 DAG、1 节点=1 任务双向同步、6 合 1 恢复、Idle-First 超时、分级审计、零依赖 SSE 与 Ollama 接入 |
| `v1.2-a` | ✅ 已完成 | 增量 Git 3-way Reduce 合并、非文本跳过 AI、受限 AI 解冲突、合后单次总真值、`apply-branch`、级联验收、飞书 Goal 卡 + `/goals` |
| `v2.0-a` | ✅ 已完成 | 干净单版 Schema (`v200`)、`.blobs/` SHA-256 归档与 `backup v2`、SSE 分片合并、`unknown` 可空会计与缓存观测、确定性停机交接单 |
| `v2.0-b` | ✅ 已完成 | 诚实 `green` 门槛、`artifact` 路径/原文引用默认核查、Tier 2 `modelFamily` 互斥盲审与负面声明、只追加 `run_adjudications` |
| `v2.0-c` | ✅ 已完成 | `SandboxProvider` SPI、`T1` Docker/WSL2 隔离、`safe-tar` 同步、Verifier `--network none`、`D9` 强制 `bypass=1` 容器门禁 |
| `v2.0-d` | ✅ 已完成 | Eval `repeat=1..5` / `input_fingerprint` / `dev-val` holdout、`PolicyCompiler`（AI 原始轨迹起草 + 哈希回放门禁 + 代谢）、`api/routes/` 拆分 |
| `v2.0-e` / `v2.1` | 📋 规划中 | 真实 Dogfooding 里程碑、宿主注密代理（`secretProxyEndpoint` 消除 Agent 容器明文 Key）、大文件拆分瘦身、可选独立参考 Harness |
