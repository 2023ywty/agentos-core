# AgentOS Core

**本地优先的多 Agent 与 Harness 控制平面** — 让多个编码 Agent 并行干活，但不交出仓库主权、验证标准与注意力。

> `Node.js >= 22.16` · `Git >= 2.38` · `Pure TypeScript (tsc)` · `4 个运行时依赖` · `SQLite STRICT (Schema v6)` · `零构建前端（严格 CSP）` · `Windows 11 主力实测`

[为什么做它](#为什么做它) · [架构总览](#架构总览) · [核心能力](#核心能力) · [5 分钟上手](#5-分钟上手) · [目标团队与 Reduce 合并](#目标团队与-reduce-合并) · [安全与可信边界](#安全与可信边界) · [CLI 与飞书速查](#cli-与飞书速查) · [目录结构](#目录结构) · [路线图](#路线图)

---

## 为什么做它

直接把多个 AI 编码 CLI 放进仓库里跑，很快会撞上三堵墙：

| 常见痛点 | AgentOS Core 的解法 |
| --- | --- |
| **黑盒失控**：Agent 自称支持沙箱或只读，实际偷偷改盘、改 `.gitignore`、越界执行外部命令 | **Fail-Closed 能力实测闸门**：执行器先在隔离环境跑真实探针、按 `(harness_id, version, env)` 记录实测能力；未实测直接拒跑，绕过写围栏的 CLI 显式标灰为 `worktree-only-unverified` |
| **能拆不能合**：多 Agent 并行产出一堆分支/目录，人工手工 merge 冲突比自己写还累 | **DAG 编排 + 增量 3-way Reduce 收口**：基于 `git merge-tree --write-tree` 在对象库零污染合并；非文本冲突严格跳过 AI；纯文本冲突由受限 AI 在 `changedFiles ⊆ conflictFiles` 围栏内限次求解；语义冲突绝不自动改全仓 |
| **绿灯靠自报 & 通知刷屏**：十几个子任务完成/重试消息轰炸 IM，但“没报错”不代表真通过 | **宿主确定性真值门禁 + 注意力防火墙**：由宿主机在不可变树快照上运行项目真值检查，给出 `green / amber / red` 判定；`exception_only` 模式下绿灯进入静默池批量验收，仅异常/冲突/审批推送飞书 |

---

## 架构总览

```mermaid
flowchart TB
  subgraph Entry["交互入口（Loopback / 长连接）"]
    Web["Web Workbench (20 原生 ES 模块 · 严格 CSP)"]
    CLI["CLI (三态 Daemon 自动代理)"]
    Feishu["飞书 Bot (零依赖 pbbp2 长连接 · 卡片 2.0)"]
  end

  subgraph Core["Control Plane (src/core/)"]
    Goals["目标团队引擎 (12 无环模块: DAG / 6合1恢复 / Reduce)"]
    Truth["真值门禁与注意力简报 (truth-grader / truth-service)"]
    Sched["调度与并发槽 (Fork-Run 配额 / 路径互斥 / Cron)"]
    Eval["Eval Bench (多模型回归评估 · CAS 租约评分)"]
    Gov["治理内核 (能力闸门 / 两阶段 CAS 审批 / 单调锁)"]
  end

  subgraph Infra["执行、账本与存储"]
    RT["RuntimeAdapter (ACP stdio / Proposal HTTP / SSE / Fake)"]
    Git["GitLedger (隔离 Worktree / Checkpoint / merge-tree)"]
    DB["SQLite WAL (Schema v6 · 33 STRICT 表 · 在线快照备份)"]
  end

  Web --> Core
  CLI --> Core
  Feishu --> Core
  Core --> RT
  Core --> Git
  Core --> DB
```

**极简技术栈（仅 4 个运行时依赖）**：`croner`（定时调度）、`dotenv`（环境变量加载）、`ws`（WebSocket 实时事件流）、`zod`（请求与配置强校验）。SQLite 直接使用 Node 内置 `node:sqlite`，HTTP/SSE 客户端与飞书 `pbbp2` 二进制协议均为纯标准库实现，前端零打包器（无需 Vite / Webpack）。

---

## 核心能力

### 1. 协议无关执行器桥接 & 零依赖流式 SSE
- 统一 `RuntimeAdapter` 接口，支持 **`acp`**（stdio JSON-RPC 编码 CLI）、**`proposal`**（HTTP OpenAI / Responses API 只读提案）与 **`fake`**（确定性测试替身）。
- 内置纯 `node:http` / `node:https` 流式客户端（`src/runtime/http-llm.ts`），绕过 `undici` 默认 300s `headersTimeout`，自动补全 `/v1/chat/completions`，逐块 SSE 重置空闲计时，自动剥离 `<think>` 推理块，并支持按执行器配置 `maxUpstreamChars` 上游裁剪。
- **Idle-First 双超时体系**：区分总墙钟 `timeoutMs`（支持 `0` 不限时）与静默空闲 `idleTimeoutMs`；超时自动抓取 `timeout` 检查点并保留最长 `32,000` 字 `partialSummary`，落态为 `interrupted` 便于续跑。

### 2. 不可变 Git 账本与三种交付模式
- **`byte-review`**（提案模式）：先产出补丁并做 SHA-256 规范化摘要审批，批准后再原子落盘（零变更自动跳过空审批）。
- **`evidence-review`**（工作区模式）：在隔离 `git worktree` 中执行，按工具调用频次自动写入带父侧链的检查点（`refs/agentos/ckpt/...`），结束后捕获不可变树快照与 `.gitignore` 越界清单。
- **`artifact`**（只读报告模式）：供 Proposal / ACP 节点产出完整 Markdown 分析报告，自动有界展开目录 `scopeHints`，不改动仓库文件。
- 所有已捕获快照均支持 **L1/L2 恢复**、**时间旅行分叉**、**Diff 预览**、**导出 `.patch`** 与**原子推送隔离分支**（`apply-branch`，绝不触碰 `main` 或当前检出分支）。

### 3. 多 Agent 目标团队（Goals DAG + Reduce 收口）
- **1 节点 = 1 持久 Task + 双向同步**：重跑、续跑、分叉、对比实验全部追加在同一 `task_id` 下（零僵尸任务）；在工作台验收或选出实验胜出者会实时回写 `goal_nodes` 并推进 DAG。
- **6 合 1 节点恢复工具箱**：`确认产物继续`、`L1/L2 续跑`、`检查点分叉`、`Fork-Run 对比实验`、`干净重跑`（可切换执行器并追加指引）、`跳过`；同执行器超时自动重试优先走 L1/L2 续跑。
- **分级外溢审计 & 诚实判定**：只读 `git remote -v` 与临时目录纯读归为 `in-worktree`；仅含 `ask` 建议性告警的产物支持人工确认继续，硬拒绝严格 0 重试；`optional` 支线节点永不阻塞 `critical` 主线；跳过 `critical` 节点降级为 `amber`，杜绝假 `green`。
- **完整汇总导出**：汇总报告全文不截断，支持一键复制与下载 `GET /api/v1/goals/:id/summary.md`。

### 4. 前置自动真值门禁 & 注意力防火墙
- 项目级 `truth_profile_json` 定义确定性检查项（如 `no_ignored_touched`、`command` 构建/测试命令、`paths_within_scope`、敏感路径 `sensitivePaths` 等），日常任务与 Eval Bench 共用同一套 `truth-grader.ts`。
- 支持 `linkDirs: ["node_modules"]` 通过 NTFS Junction / symlink 零拷贝复用依赖目录（与 `prepare` 互斥，清理前先解链，绝不触碰源仓）。
- `exception_only` 模式下，`green` 交付自动静默进入绿灯池并支持批量验收；`amber` / `red` / 审批 / 冲突即时推送提醒。

### 5. 平行对照（Fork-Run）与回归评估集（Eval Bench）
- 同一冻结 `base_sha` 并发对比多模型/多 Harness；严格区分 **`provider-usage`**（服务商实报）与 **`context-delta`**（上下文差分估算），跨口径自动屏蔽避免误导。
- Eval Bench 支持从历史任务一键导入 Case、并发配额防饥饿、心跳续租 CAS 评分与原子取消批次。

### 6. 零构建 Web Workbench（8 大视图）
- 严格 CSP（`default-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'`），20 个原生 ES 模块 + 双向磁盘扫描静态白名单。
- 8 个一级视图：**工作台**、**目标团队**（SVG DAG 看板 + Reduce 交付与冲突面板）、**决策中心**、**Harness Studio**（档位徽标 / 在线探针 / 单价与超时）、**Agent Studio**、**项目与定时**、**评估基准**、**审计与状态**（存储观测 + 一键 Worktree GC）。
- 全站弹窗防误触守卫：禁用遮罩误关，脏表单退出弹出内联确认条。

### 7. 飞书零依赖长连接通道
- 纯标准库实现飞书 `pbbp2` 二进制 WebSocket 长连接（内网 NAT 后免公网域名即可用），另支持可选签名 HTTP Webhook 回调。
- 幂等 Outbox + 卡片 2.0：支持单任务审批/验收卡、**Goal 蓝图审批卡**（带 `version` 乐观锁）、**Goal 全绿验收卡**（仅 `green` 允许手机一键验收）、只读冲突/异常/预算止损卡；Goal 子节点的常规复核、失败与中断通知自动抑制，避免重复刷屏。

### 8. Windows 原生常驻与数据安全垫
- 无窗口后台 Daemon、`.NET` 系统托盘、免管理员登录自启、滚动脱敏日志、Worktree 自动 GC。
- 跨平台 `VACUUM INTO` 在线快照备份 + SHA-256 校验 + 强制隔离目录恢复。

---

## 5 分钟上手

以下命令以 **Windows PowerShell 5.1** 为例（所有脚本使用 `npm.cmd`）。

### 前置条件
- **Node.js `>= 22.16`**（需内置 `node:sqlite`）
- **Git `>= 2.38`**（需支持 `git merge-tree --write-tree`）
- 至少一个可用执行器：本机 **Ollama**、免费 **ACP CLI**（如 CodeBuddy），或 **OpenAI / DeepSeek** 兼容 API Key

### 第 1 步：安装依赖并配置 `.env`

```powershell
git clone <your-repo-url> agentos-core
Set-Location agentos-core
& npm.cmd install
Copy-Item .env.example .env
```

按需在 `.env` 中填入凭据（**凭据仅通过变量名 `envRefs` 引用，绝不明文写入 SQLite 或提交 Git**）：

```dotenv
# 可选：本机 Ollama（零费用）
LOCAL_OLLAMA_BASE_URL=http://127.0.0.1:11434/v1/chat/completions
LOCAL_OLLAMA_MODEL=qwen3.5-4b-q6
LOCAL_OLLAMA_API_KEY=ollama

# 可选：DeepSeek API / Harness
DEEPSEEK_API_KEY=

# 可选：飞书长连接机器人
FEISHU_APP_ID=
FEISHU_APP_SECRET=
FEISHU_ALLOWED_OPEN_IDS=
```

### 第 2 步：初始化内置 Harness 预设并实测探针

```powershell
& npm.cmd run init-presets -- --probe
```

内置 4 套开箱预设（仅初始化不会伪造能力，加 `--probe` 或稍后在 Web「Harness Studio」点在线探针才会写入实测能力）：

| 预设 ID | 协议 | 档位 | 默认目标 / 命令 | 默认超时（墙钟 / 空闲） | 说明 |
| --- | :---: | :---: | --- | :---: | --- |
| `local-qwen35-4b` | `proposal` | `local` (`$0`) | `http://127.0.0.1:11434/v1/chat/completions` | 不限 / `300s` | 本机 Ollama SSE 流式，剥离 `<think>`，适合规划与只读分析 |
| `codebuddy-hy4-flash` | `acp` | `free` (`$0`) | `.tools/.../codebuddy --acp --model hy4flash-free` | `1800s` / `180s` | 支持 `fs_delegate` 写围栏与 `session_load` |
| `dsh-v41-flash` | `acp` | `paid` | `.tools/.../dsh acp` | `1800s` / `180s` | 需在 `.env` 配 `DEEPSEEK_API_KEY`；直接写盘标记为 `allowDirectDiskWrite` |
| `deepseek-proposal-flash` | `proposal` | `paid` | `https://api.deepseek.com/responses` | `180s` / `180s` | 只读 HTTP Responses API 提案模式 |

> 也可以在 Harness Studio 或 `harness add` 中接入任意自定义 ACP CLI 或 OpenAI 兼容 HTTP 端点。

### 第 3 步：启动控制面

**方式 A：Windows 常驻后台 + 系统托盘 + 自动打开浏览器（推荐）**

```powershell
& npm.cmd run daemon:start -- --allow D:\YourWorkspace --tray --open
```

**方式 B：前台运行（便于直接观察控制台日志）**

```powershell
& npm.cmd start -- --allow D:\YourWorkspace --port 8765
```

浏览器打开控制台打印的 `http://127.0.0.1:8765/#access=<一次性令牌>`（登录后建立 `HttpOnly; SameSite=Strict` Cookie 并自动擦除 URL 中的令牌）。默认数据目录为 `~/.local/share/agentos-core`。

### 第 4 步：注册项目并启动首个目标团队

1. 在 Web「**项目与定时**」注册本地 Git 仓库，按需配置 **真值策略**（例如 `no_ignored_touched` + `npm.cmd run build` 并设置 `linkDirs: ["node_modules"]`）。
2. 进入「**目标团队**」→ 新建 Goal → 选择规划器（`plannerHarnessId`）生成子目标 DAG → 微调节点（`workspace` 改代码 / `artifact` 出报告、`critical` 主线 / `optional` 支线、`isolated` / `upstream-summary` / `blind-diff` 上下文）。
3. 点击「**批准并启动**」（或在飞书蓝图卡一键批准）→ 自动并发调度 → 若有代码改动则自动执行 Reduce 合并与单次项目总真值 → 审阅 Diff / 推送隔离分支 / 点击「**验收汇总**」级联收口。

---

## 目标团队与 Reduce 合并

```mermaid
flowchart LR
  Draft["drafting / planning"] --> Wait["awaiting_approval (带 version 乐观锁)"]
  Wait --> Run["running (DAG 并发调度 + 6合1恢复)"]
  Run -- "主线失败/暂停" --> PF["partial_failed"]
  PF -- "重试/切执行器/确认/跳过" --> Run
  Run -- "仅 artifact / 零代码改动" --> Rev["review_required (green / amber)"]
  Run -- "存在 workspace 改动" --> Red["reducing (按 layer, ordinal 增量 3-way)"]
  Red -- "非文本冲突 或 AI 轮次耗尽" --> Conf["conflict_escalated (read-only 告警)"]
  Conf -- "选 ours/theirs · 排除节点 · 换执行器重试" --> Red
  Red -- "合并成功 -> 执行 1 次项目总真值" --> RevAll["review_required (green / amber / red)"]
  RevAll -- "语义冲突 red: 手动 fix-truth" --> Red
  RevAll -- "apply-branch (可选, 解耦)" --> Branch["agentos/goal-shortId 分支"]
  RevAll -- "acceptGoal (级联验收子任务)" --> Done["completed"]
```

**5 条核心硬不变量**：
1. **子节点原始快照永不篡改**：排除/恢复节点、AI 解冲突、语义修复均基于合成提交（`refs/agentos/goals/<id>/...`）推进，任何子节点的 `result_tree_sha` 始终不可变。
2. **非文本冲突严格跳过 AI**：`binary`、`modify_delete`、`file_directory`、`mode_or_symlink`、`other` 直接停在 `conflict_escalated`，交由人类选择 `ours`/`theirs` 或排除节点。
3. **AI 解冲突确定性围栏**：默认优选 `free` 且无写绕过的 ACP；每次求解后宿主机强制校验 `changedFiles ⊆ conflictFiles`、`no_ignored_touched` 与零冲突标记（`<<<<<<<` / `=======` / `>>>>>>>` / `|||||||`），越界直接打回。
4. **语义冲突绝不自动改全仓**：干净合并但总真值 `red` 时停在 `review_required (red)`，仅在人类显式触发 `fix-truth` 后拉起独立追踪 Run 修复；失败时保留原 `merged_tree_sha` 并自动回滚状态。
5. **不静默丢代码 & 推分支与验收解耦**：`optional` 节点冲突耗尽同样停在 `conflict_escalated` 显式确认；`apply-branch` 不改变 Goal 状态，`acceptGoal` 会级联将已完成子任务收口为 `completed`（不触发子任务飞书刷屏）。

---

## 安全与可信边界

### 已实现的防线
- **鉴权与网络**：仅监听 `127.0.0.1`，Origin 校验、`HttpOnly; SameSite=Strict` Cookie、`#access=` 自动擦除、WS `401` 前置探活与同 IP `auth_required` 60s 限频。
- **前端与静态资源**：严格 CSP（零内联脚本/样式）、显式静态白名单与双向磁盘扫描。
- **审批与并发**：两阶段 CAS 审批（绑定 `approval_base` 与 SHA-256 规范化摘要）、单调递增 fencing token 锁、`storage-lock.sqlite` 防双实例写库。
- **凭据与日志**：API Key 仅通过 `.env` 变量名引用，滚动日志文件自动脱敏，崩溃重启由 `reconcileOnBoot` 自动收口悬挂 Run 与 `reducing` 轮次。

### 明确的非目标 / 当前边界（诚实声明）
- **当前为 `T0` 目录级隔离（非强沙箱）**：`git worktree` 仅隔离工作目录，**不隔离**网络访问、`$HOME` 目录或宿主机 OS 状态；执行不受信任代码请勿依赖它替代容器/VM。
- **绕过型执行器**：开启 `allowDirectDiskWrite` 的 ACP CLI（如 `dsh`）可在其进程内直接写盘；控制面会将其 `write_enforcement` 诚实标为 `worktree-only-unverified`，并在结束后通过 Git 账本复核完整 Diff 与 `.gitignore` 越界。
- **平台验证范围**：主力实测环境为 **Windows 11 (`win32`)**；Linux / macOS 在代码中保留了平台分支，尚未完成全流程真机实测。

---

## CLI 与飞书速查

所有业务子命令均内置**三态 Daemon 自动代理**：检测到同 `--data-dir` 的健康常驻服务时自动通过 Loopback HTTP 转发（零 SQLite 锁冲突）；可用 `--local` 强制直连本地库，或 `--require-daemon` 要求必须连上 Daemon。

```powershell
# 常驻服务管理
& npm.cmd run daemon:start -- --allow D:\Workspace --tray --open
& npm.cmd run daemon:status
& npm.cmd run daemon:restart -- --tray --open
& npm.cmd run daemon:logs -- --lines 100 --follow
& npm.cmd run daemon:autostart -- enable --allow D:\Workspace
& npm.cmd run daemon:stop

# 预设、项目与真值策略
& npm.cmd run init-presets -- --probe
& npm.cmd run agentos -- project add D:\Workspace\my-repo --name my-repo
& npm.cmd run agentos -- project truth-set <projectId> --version 1 --file truth.json
& npm.cmd run agentos -- harness probe <harnessId>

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
& npm.cmd run agentos -- goal verify <goalId>
& npm.cmd run agentos -- goal diff <goalId>
& npm.cmd run agentos -- goal patch <goalId> --out goal.patch
& npm.cmd run agentos -- goal apply-branch <goalId> [--branch agentos/custom]
& npm.cmd run agentos -- goal accept <goalId>

# Eval Bench、Worktree GC 与在线快照备份
& npm.cmd run agentos -- eval run <suiteId> --variants codebuddy-hy4-flash,dsh-v41-flash --wait
& npm.cmd run agentos -- worktree status
& npm.cmd run agentos -- worktree gc --dry-run
& npm.cmd run agentos -- backup create
& npm.cmd run agentos -- backup verify <backupId>
& npm.cmd run agentos -- backup restore <backupId> --out D:\RestoreCheck
```

**飞书对话指令**（向机器人发送，仅授权 `open_id` 可执行）：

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
│   ├── api/                 # Loopback HTTP API、WS 实时流、静态白名单与零构建 Web UI（20 ES 模块）
│   ├── channels/feishu/     # 零依赖 pbbp2 二进制长连接、卡片 2.0 构造器与 Outbox 投递
│   ├── cli/                 # CLI 入口与三态 Daemon 自动代理
│   ├── core/                # 控制面核心（调度、执行器、真值门禁、Eval Bench、GC、预设、恢复）
│   │   └── goals/           # 目标团队 12 个无环子模块（全部 < 700 行）
│   │       ├── service.ts           # 协调入口、推进循环与级联验收
│   │       ├── blueprint.ts         # 蓝图创建、版本编辑与批准启动
│   │       ├── planner.ts           # Commander 自动拆解 DAG
│   │       ├── dag.ts               # Kahn 拓扑分层、就绪计算与下游遍历
│   │       ├── failure-policy.ts    # 故障分类与重试/返工/降级决策矩阵
│   │       ├── recovery.ts          # 6 合 1 节点恢复与工作台双向同步
│   │       ├── reducer.ts           # 增量 (layer, ordinal) 3-way 合并编排
│   │       ├── resolver-runner.ts   # 受限 ACP / Proposal 解冲突执行与校验
│   │       ├── delivery.ts          # 总真值评估、手动语义修复、Patch 与推分支
│   │       ├── queries.ts           # 列表/详情聚合查询与成本统计
│   │       ├── summary.ts           # 节点上下文组装与全文 Markdown 汇总
│   │       └── shared.ts            # 共享类型与只读辅助函数
│   ├── domain/              # 领域类型、错误码、规范化 JSON 摘要与跨平台资源键
│   ├── runtime/             # ACP / Proposal / Fake 适配器、SSE HTTP 客户端、探针、Daemon 与日志轮转
│   ├── storage/             # SQLite STRICT Schema v6（33 表）、WAL、锁、审计 Outbox 与在线备份
│   └── workspace/           # GitLedger、安全 Git 调用封装与路径围栏
├── test/                    # 18 个测试文件（17 套 node:test 套件 / 52 项用例）
├── probes/                  # 真实环境协议与平台探针脚本（probe:*）
├── scripts/                 # Windows 托盘与运维辅助脚本
└── docs/                    # 用户手册、架构契约 RFC 与真机实测记录
```

---

## 测试与文档

### 校验与测试

```powershell
& npm.cmd run typecheck   # tsc --noEmit（0 错误）
& npm.cmd run build       # tsc 编译输出至 dist/
& npm.cmd test            # 编译并运行全部测试（当前 17 套件 / 52 用例）
```

如需针对真实本机环境单独跑协议探针，可使用 `probe:win32`、`probe:acp`、`probe:proposal`、`probe:dsh`、`probe:fork`、`probe:feishu`（详见 [package.json](package.json)）。

### 文档导航

- [完整使用指南（USER_GUIDE.md）](docs/USER_GUIDE.md) — 安装、预设配置、目标团队、真值策略、飞书绑定与故障排查
- [文档索引（docs/README.md）](docs/README.md) — 全仓文档目录
- [架构设计与契约 RFC（docs/design/）](docs/design/README.md) — 从初版讨论到最终架构契约
- [真机实测手册与记录（docs/field-tests/）](docs/field-tests/README.md) — 多轮实测剧本与问题修复记录

---

## 路线图

| 阶段 | 状态 | 核心内容 |
| --- | :---: | --- |
| `v0.1` | ✅ 已完成 | SQLite 强契约、Git 账本、ACP/Proposal 适配、Web Workbench、飞书长连接、Eval Bench、Windows 常驻与托盘 |
| `v1.0 Slice 1` | ✅ 已完成 | 前置自动真值门禁、绿灯静默池与批量验收、飞书例外防火墙 + `/digest`、跨平台在线快照备份与隔离恢复 |
| `v1.1-a` / `a2` | ✅ 已完成 | 多 Agent 目标团队 DAG、1 节点=1 任务双向同步、6 合 1 恢复、Idle-First 超时、分级审计、零依赖 SSE 与本机 Ollama 接入 |
| `v1.2-a` | ✅ 已完成 | 增量 Git 3-way Reduce 合并、非文本跳过 AI、受限 AI 解冲突、合后单次总真值、`apply-branch`、级联验收、飞书 Goal 卡 + `/goals`、`goals/` 12 模块无环拆分 |
| `v1.2-b` | 🚧 下一阶段 | 异构交叉盲审（`modelFamily` 互斥 + 结构化 `P0/P1` 返工）、Artifact 报告路径/符号确定性核查、诚实 `green` 收紧 |
| `v1.2-c` | 📋 规划中 | `PolicyCompiler` — 将人工拒因与踩坑一键编译为可证伪的 `PolicyRule` 与 Eval 回归用例 |
| `v1.2-d` | 💤 按需触发 | `T1` 容器级强沙箱、SQLite 大载荷事件日志外置与 SSE 分片合并、Linux / macOS 实机验证 |
