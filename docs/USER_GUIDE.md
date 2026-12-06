# AgentOS Core 使用说明（完整用户指南）

> **AgentOS Core** 是一个**本地优先（Local-First）**的多 Agent / 多 Harness 控制面与工作台，适用于在 Windows（及 macOS / Linux）本机统一编排、隔离执行、人类审批、横向评估和版本化交付多个 AI 编程助手（如 DeepSeek `dsh`、腾讯 `CodeBuddy`、自定义 ACP CLI 或 OpenAI / DeepSeek 兼容 HTTP API）。
>
> 本文档面向**本机日常使用者**以及 **Fork / Clone 本仓库的新用户**，从零环境安装到常驻运维、飞书远程审批与回归评估集（Eval Bench）全部给出可直接复制执行的步骤。

---

## 目录

1. [核心概念（3 分钟看懂）](#1-核心概念3-分钟看懂)
2. [环境要求与从零安装](#2-环境要求与从零安装)
3. [5 分钟快速上手](#3-5-分钟快速上手)
4. [Windows 常驻后台、系统托盘与 CLI 自动代理](#4-windows-常驻后台系统托盘与-cli-自动代理)
5. [Web Workbench 七大工作区指南](#5-web-workbench-七大工作区指南)
6. [评估与回归基准集（Eval Bench）实战](#6-评估与回归基准集eval-bench实战)
7. [飞书远程审批与通知接入（免公网域名）](#7-飞书远程审批与通知接入免公网域名)
8. [Worktree 自动 GC 与磁盘水位运维](#8-worktree-自动-gc-与磁盘水位运维)
9. [完整 CLI 命令速查表](#9-完整-cli-命令速查表)
10. [安全模型、隔离边界与必读声明](#10-安全模型隔离边界与必读声明)
11. [常见问题排查（FAQ）](#11-常见问题排查faq)

---

## 1. 核心概念（3 分钟看懂）

AgentOS Core **本身不是单个 LLM CLI**，而是架在多个编程 Agent 之上的**本地调度与治理层**：

| 概念 | 含义 | 解决什么问题 |
| --- | --- | --- |
| **Project（授权项目）** | 位于 `--allow` 白名单根目录内的本地 Git 仓库 | 所有执行都在独立 `git worktree` 中完成，**绝不直接污染源仓当前分支与工作区** |
| **Harness（执行器）** | 底层工具适配器，支持 3 种协议：`acp`（ACP stdio CLI）、`proposal`（只读 HTTP Responses / Chat Completions API）、`fake`（单测确定性模拟器） | 用统一控制面同时驱动多家模型与 CLI，配置版本化且**只存环境变量名，绝不落盘密钥** |
| **Capability Gate（能力闸门）** | 针对每个 `(harness_id, version_id, env)` 的实测能力矩阵（`harness_capabilities`） | 坚持 **fail-closed（未实测即拒绝）**；实测区分哪些 Harness 真走客户端文件围栏（`fs_delegate=1`），哪些绕过围栏直接写盘（`direct_disk_write_bypass=1`） |
| **Agent（智能体）** | 绑定在项目下的版本化角色配置（系统指令 + 默认 Harness + Git 已提交的 Skills） | 沉淀可复用的团队角色与技能包（`.agents/skills/<name>/SKILL.md`，按 `blobSha` 锁定） |
| **两种验收级别** | `byte-review`（落盘前必须人工逐字节审批提案）vs `evidence-review`（在隔离 worktree 内自动执行，事后按 Diff 与宿主实证验收） | 文档/配置/高敏修改走 `byte-review`；常规编码/测试走 `evidence-review` |
| **Git Tree 账本** | 每次检查点与完成快照都固化为源仓 `.git` 内的不可变 `tree_sha` 与 `refs/agentos/ckpt/<runId>/<seq>` | 任意时刻可查看 Diff、导出 `.patch`、原子推送到新隔离分支 `apply-branch`，或从任意历史检查点时间旅行分叉 |

---

## 2. 环境要求与从零安装

### 2.1 基础环境要求

- **操作系统**：Windows 10 / 11（完整实测支持，含无窗口后台常驻、系统托盘与开机自启；核心服务与 CLI 同样兼容 macOS / Linux）
- **Node.js**：`>= 22.16`（推荐 Node 22 LTS 或 Node 24/26，直接使用内置 `node:sqlite`，**无需安装 Python / Visual Studio C++ 构建工具**）
- **Git**：`>= 2.38`（确保 `git` 已在 `PATH` 中）

验证本机版本（Windows PowerShell）：

```powershell
node -v
git --version
```

> **Windows PowerShell 提示**：如果系统启用了脚本执行策略限制，直接运行 `npm` 可能提示无法加载 `npm.ps1`。本文档中的 PowerShell 示例统一使用 `& npm.cmd ...`（在 CMD / Git Bash / macOS / Linux 下直接用 `npm ...` 即可）。

### 2.2 克隆仓库、编译并运行自检测试

```powershell
git clone <你的仓库地址> agentos-core
cd agentos-core

# 安装核心依赖（仅 4 个轻量运行依赖：croner、dotenv、ws、zod）
& npm.cmd ci

# 类型检查 + 编译 + 运行全部 17 套自动化测试（零外网依赖，约 40 秒）
& npm.cmd run typecheck
& npm.cmd test
```

看到 `pass 51 / fail 0` 即表示核心底座在你的机器上完全就绪。

### 2.3 配置环境变量（`.env`）

复制模板并按需填写（**`.env` 已在 `.gitignore` 中，切勿提交到 Git**）：

```powershell
Copy-Item .env.example .env
```

`.env` 各字段说明：

```ini
# 1) DeepSeek / OpenAI Responses 兼容 API（供 dsh-v41-flash 与 deepseek-proposal-flash 使用）
DEEPSEEK_API_KEY=sk-your-key-here
DEEPSEEK_BASE_URL=https://api.deepseek.com/v1
DEEPSEEK_MODEL=deepseek-flash

# 2) 可选：本机零成本 Ollama / OpenAI 兼容模型（供 local-qwen35-4b 预设使用）
LOCAL_OLLAMA_API_KEY=ollama
LOCAL_OLLAMA_BASE_URL=http://127.0.0.1:11434/v1/chat/completions
LOCAL_OLLAMA_MODEL=qwen3.5-4b-q6

# 3) 可选：接入其他第三方 CLI 时按需配置（通常原生 CLI 自己维护登录态）
ANTHROPIC_API_KEY=
OPENAI_API_KEY=

# 3) 可选：飞书审批与通知通道（使用长连接，内网即可，无需公网 HTTPS 域名；详见第 7 节）
FEISHU_APP_ID=
FEISHU_APP_SECRET=
FEISHU_RECEIVE_ID=
FEISHU_RECEIVE_ID_TYPE=chat_id
FEISHU_ALLOWED_OPEN_IDS=
# 仅在启用公网 HTTP Webhook 兜底时需要：
FEISHU_VERIFICATION_TOKEN=
FEISHU_ENCRYPT_KEY=
```

### 2.4 安装国产 ACP 工具链（可选，推荐）

`.tools/` 目录位于 `.gitignore` 中，Fork 仓库后默认不包含第三方 CLI。若想直接使用内置国产预设（`dsh-v41-flash`、`codebuddy-hy4-flash`），可在项目根目录的 `.tools/` 下局部安装，不影响全局环境：

```powershell
New-Item -ItemType Directory -Path .tools -Force | Out-Null
& npm.cmd --prefix .tools install @deepseek-ai/dsh @tencent-ai/codebuddy-code
```

- **DeepSeek `dsh`**：读取 `.env` 中的 `DEEPSEEK_API_KEY`，无需单独登录。
- **腾讯 `codebuddy`**：首次使用需运行一次 `.tools\node_modules\.bin\codebuddy.cmd` 完成本机账号登录（默认免费档 `hy4flash-free` 即可实测）。
- **只用 HTTP Proposal 模式**：如果你暂时不想安装任何本地 CLI，只需配置 `DEEPSEEK_API_KEY` 即可直接使用 `deepseek-proposal-flash`（纯 HTTP 只读提案模式）。
- **接入你自己的其他 ACP CLI / HTTP API**：在 Web Workbench 的 **Harness Studio** 或用 `harness add` 手动注册即可，完全不绑定上述工具。

---

## 3. 5 分钟快速上手

下面以 Windows PowerShell 为例，假设你的日常代码仓库都放在 `D:\Projects` 下（请替换为你自己的目录）：

### Step 1：启动控制面（推荐常驻后台 + 系统托盘）

**方式 A（推荐日常使用）：Windows 无窗口后台常驻 + 托盘 + 自动打开浏览器**

```powershell
& npm.cmd run daemon:start -- --allow D:\Projects --tray --open
```

**方式 B（临时调试）：前台直接运行**

```powershell
& npm.cmd start -- --allow D:\Projects
```

启动后会打印类似如下地址：

```text
AgentOS Workbench: http://127.0.0.1:8765/#access=<一次性随机访问令牌>
```

> **安全说明**：服务默认仅监听 `127.0.0.1`。浏览器打开带 `#access=` 的链接后，前端会自动调用 `POST /api/v1/login` 换取 `HttpOnly; SameSite=Strict` 会话 Cookie，并**立即从地址栏擦除 `#access=` 哈希**。

### Step 2：初始化 Harness 预设并执行在线实测探针

可以在浏览器进入 **Harness Studio** 点击「一键初始化国产预设」再逐个点「在线实测探针」，也可以直接用一条 CLI（如果后台 Daemon 正在运行，CLI 会自动通过本机 REST 代理转发，不会发生锁冲突）：

```powershell
& npm.cmd run agentos -- init-presets --probe
```

这一步会：
1. 幂等注册 `dsh-v41-flash`、`codebuddy-hy4-flash`、`deepseek-proposal-flash` 三套预设（只存环境变量名，不存密钥）；
2. 在隔离临时目录内真跑在线探针，实测并落盘每个工具在当前系统（`win32`）上的 `fs_delegate`、`direct_disk_write_bypass`、`session_load` 等真实能力（探针 JSONL 证据自动落盘在 `<dataDir>/probe-artifacts/`）。

> **为什么必须先探针？** AgentOS Core 默认 **fail-closed**：没有当前版本与平台实测记录的 Harness 在启动子进程前会被直接拦截（`422/409 capability_unmeasured`），绝不靠猜测放行。

### Step 3：注册一个本地 Git 项目

目标目录必须满足三个安全条件：
1. 位于启动时 `--allow` 允许的根目录之内（可多次传 `--allow` 指定多个根目录）；
2. 是合法 Git 仓库根目录且至少已有 1 次提交（`HEAD` 存在）；
3. 不与 AgentOS 数据目录重叠。

在 Workbench 的 **项目与定时 → + 注册项目** 注册，或执行：

```powershell
& npm.cmd run agentos -- project add D:\Projects\my-app --name "My App"
```

### Step 4：提交任务、审查 Diff 并原子交付到隔离分支

你可以在 Workbench 的 **工作台 → + 新建任务** 提交，也可以通过 CLI 提交：

```powershell
# 1) 查看当前项目 ID
& npm.cmd run agentos -- status

# 2) 提交一个 evidence-review 编码任务（在隔离 worktree 内自动执行）
& npm.cmd run agentos -- task submit `
  --project <projectId> `
  --title "新增工具函数并补充单测" `
  --desc "在 src/utils.ts 新增 formatSize 函数并在 test/utils.test.ts 补单测" `
  --harness codebuddy-hy4-flash `
  --paths src/utils.ts,test/utils.test.ts

# 3) 或提交一个 byte-review 高敏文档/配置任务（先生成提案，人工审批后才写盘）
& npm.cmd run agentos -- task submit `
  --project <projectId> `
  --title "更新 README 快速上手说明" `
  --desc "在 README.md 补充环境变量说明" `
  --harness deepseek-proposal-flash `
  --paths README.md `
  --acceptance-kind byte-review
```

任务完成后，在工作台检查：
- **着色统一 Diff**（`run_base..result_tree_sha`）
- **可信证据来源**：区分宿主实证（`client-executed`）与模型自述（`agent-claimed`）
- **写盘围栏状态**：`client-fenced`（经客户端围栏）、`readonly-proposal`（只读提案）或 `worktree-only-unverified`（Harness 绕过 `fs/*` 直接写了 worktree）
- **`.gitignore` 盲区告警**：若模型改动了被 `.gitignore` 忽略的文件会显式标黄提示

确认满意后，一键点击 **验收交付**，再选择：
- **导出 `.patch`**：下载标准 Git 补丁文件；或
- **应用到新分支（`apply-branch`）**：原子 `commit-tree` + `update-ref` 在源仓创建隔离分支（如 `agentos/my-feature`），**拒绝覆盖 `main` / 当前分支 / 已存在分支**，你随时可以 `git diff main..agentos/my-feature` 后自行合并。

---

## 4. Windows 常驻后台、系统托盘与 CLI 自动代理

AgentOS Core 内置零依赖 Windows 常驻方案，适合 7×24 挂机跑定时调度和飞书长连接审批。

### 4.1 Daemon 生命周期命令

| 命令 | 说明 |
| --- | --- |
| `& npm.cmd run daemon:start -- --allow D:\Projects --tray` | 启动无窗口后台常驻进程（支持 `--port`、`--max-concurrent-runs`、`--env-file`、`--no-feishu`、`--open`、`--tray`、`--data-dir`） |
| `& npm.cmd run daemon:status` | 查看存活状态、PID、端口、运行时间、飞书长连接状态、开机自启状态与概览计数 |
| `& npm.cmd run daemon:open` | 用默认浏览器打开带一次性访问令牌的 Workbench |
| `& npm.cmd run daemon:logs -- --lines 100 --follow` | 查看或实时追踪轮转日志（类似 `tail -f`） |
| `& npm.cmd run daemon:tray` | 单独拉起 Windows 系统托盘伴侣图标（`.NET NotifyIcon`） |
| `& npm.cmd run daemon:restart` | 优雅重启后台进程（保留已保存的 `daemon-config.json` 参数；遇到 PID 身份不匹配 409 时可加 `--force`） |
| `& npm.cmd run daemon:stop` | 鉴权调用 `POST /api/v1/system/shutdown` 优雅关闭飞书、活跃 Run 与 SQLite WAL；必要时加 `--force` |
| `& npm.cmd run daemon:autostart -- enable --allow D:\Projects` | 在当前用户 Windows Startup 目录写入无窗口 `AgentOS-Core.vbs` 开机自启（**无需管理员权限**） |
| `& npm.cmd run daemon:autostart -- disable` | 移除开机自启 |

### 4.2 数据目录结构与凭据安全

默认数据目录为 `~/.local/share/agentos-core`（Windows 下为 `C:\Users\<用户名>\.local\share\agentos-core`，可通过 `--data-dir` 指定任意独立目录实现多实例隔离）：

```text
<dataDir>/
├── agentos.sqlite          # SQLite STRICT + WAL 主状态库（28 张表，Schema v4）
├── storage-lock.sqlite     # 独占进程锁（防双开写坏库）
├── daemon-state.json       # 运行元数据（PID / 端口 / instanceId，不含任何密钥）
├── daemon.token            # 访问令牌（0600 权限，永不写入日志）
├── daemon-config.json      # 持久化启动参数（--allow / --port / --env-file 等）
├── logs/
│   ├── agentos.log         # 进程内轮转日志（单文件 5 MiB × 最多 5 份，自动脱敏凭据）
│   └── agentos.log.1..5
├── worktrees/              # 隔离会话工作树（支持自动 GC 回收）
└── probe-artifacts/        # 在线能力探针原始 JSONL 证据
```

### 4.3 CLI 自动代理（常驻与命令行无缝共存）

只要本机 `<dataDir>` 对应的 Daemon 正在运行，**所有业务 CLI 命令**（`status`、`init-presets`、`feishu`、`project`、`harness`、`agent`、`task`、`approval`、`run`、`eval`、`worktree`）都会在打开 SQLite **之前**：
1. 读取 `daemon-state.json` 与 `daemon.token`；
2. 严格校验 `origin` 必须为本机回环地址（`127.0.0.1` / `localhost` / `[::1]`）、PID 存活，且 `GET /api/v1/health` 返回的 `instanceId` 与状态文件一致；
3. 验证通过后自动携带 `Authorization: Bearer <token>` 通过本机 HTTP REST 转发，**彻底避免与常驻 Daemon 争抢 `storage-lock.sqlite`**。

控制开关与三态行为：
- **Daemon 存活且健康校验通过（`ready`）**：自动走本机回环 REST 代理；
- **Daemon 进程存活但健康检查超时/未就绪（`unready`）**：明确提示 daemon 正在启动或未就绪，引导稍候重试、查看 `daemon status` / `daemon logs` 或显式加 `--local`，绝不悄悄回退去撞 SQLite 独占锁报错；
- **无运行中的 Daemon（`not_running`）**：无缝回退为本地直连模式；
- `--local`：强制走本地直连 SQLite（跳过代理与就绪检查）；
- `--require-daemon`：给自动化脚本使用，若未检测到健康 Daemon 则立即报错退出，绝不静默回退离线模式。

---

## 5. Web Workbench 七大工作区指南

Workbench 为**零构建、严格 CSP** 原生 ES 模块应用，通过 WebSocket 实时同步事件流。

1. **工作台（Workbench）**：
   - 按项目与状态（全部 / 待处理 / 运行中 / 已完成）筛选任务；
   - 查看每个 Run 的着色 Diff、检查点时间线、`.gitignore` 污染警告与围栏状态；
   - 支持**时间旅行分叉**（从任意历史 Checkpoint 开出新分支或换用另一 Harness 续跑）；
   - 支持**多路 Fork-Run 实验对比**：同一任务克隆给多个 Harness 并行执行，同口径 Token 汇总对比，**跨口径（`provider-usage` vs `context-delta`）自动显示 `—`** 避免拿苹果比橘子；
   - 验收交付后可一键下载 `.patch` 或 `apply-branch` 推送隔离分支。
2. **决策中心（Decision Center）**：
   - 集中处理所有待审批的 `proposal_write`（落盘提案）与 `tool_call`（工具提权 / 外部副作用）；
   - 高亮提示 `external-effect`、精确核对 `subject_digest`、实时展示过期倒计时，并可在拒绝或批准时打上 `feedback_tag`（如 `scope-drift`、`wrong-edit`、`unsafe-command`）沉淀后续回归用例。
3. **Harness Studio**：
   - 查看所有版本化 Harness 配置与按平台区分的实测能力矩阵；
   - 一键初始化国产预设，或对单个 Harness 触发「在线实测探针」实时刷新 `fs_delegate` / `direct_disk_write_bypass` / `session_load` 状态；
   - 可手动注册任意自定义 ACP CLI 或 OpenAI / DeepSeek 兼容 HTTP Proposal 接口。
4. **Agent Studio**：
   - 为项目创建版本化 Agent（角色说明、默认 Harness、审批偏好）；
   - 自动扫描项目 Git `HEAD` 中已提交的 Skills（`.agents/skills/<name>/SKILL.md`、`.claude/`、`.codex/`、`.opencode/`，刻意忽略未提交的本地脏文件），预览并按 `blobSha` 锁定绑定。
5. **项目与定时（Projects & Schedules）**：
   - 注册/重命名已授权 Git 项目；
   - 配置 `Cron`、`Interval` 或 `Once` 定时任务，支持暂停、恢复与立即手动触发，重启后自动区分宽限期内应补跑与停机漏跑。
6. **评估基准（Eval Bench）**：
   - 详见下方 [第 6 节](#6-评估与回归基准集eval-bench实战)。
7. **审计与状态（Audit & Status）**：
   - 实时查看运行平台、并发槽占用、注册适配器、数据目录；
   - **飞书通道面板**：查看长连接状态、绑定推送目标、一键补发 Outbox；
   - **存储与 Worktree 运维面板**：查看 Worktree / SQLite / 日志磁盘水位、配置保留策略、dry-run 预览与一键清理；
   - **安全拒绝审计日志（`security_audit`）**：完整追溯所有鉴权失败、越权路径、围栏冲突与能力闸门拦截记录。

---

## 6. 评估与回归基准集（Eval Bench）实战

Eval Bench 用于把日常踩过的坑沉淀成**可重复回放的回归测试集**，在同一冻结 `base_sha` 上横向对比不同 Harness、模型或 Agent 版本的真实通过率、耗时与同口径 Token 成本。

### 6.1 六类宿主确定性检查（Checks）

所有评分均由控制面宿主在不可变 Git 快照上确定性执行（不轻信模型自述）：

| 检查类型 `kind` | 关键字段 | 用途说明 |
| --- | --- | --- |
| `file_changed` | `path` | 断言指定相对路径文件在本次 Diff 中发生了改动 |
| `diff_contains` | `pattern`, `isRegex?` | 断言统一 Diff 包含指定文本或正则 |
| `file_contains` | `path`, `pattern`, `isRegex?` | 直接从不可变 Git Tree 读取目标文件内容并匹配 |
| `no_ignored_touched` | `allowPrefixes?` | 断言未修改 `.gitignore` 覆盖的文件；可配置 `allowPrefixes: ["dist/", "node_modules/"]` 放行模型自测时产生的构建/依赖缓存，同时继续严拦 `.env` / 密钥等敏感文件 |
| `paths_within_scope` | `paths?` | **核心防漂移检查**：断言本次改动的全部文件集合 `⊆` 允许路径（缺省沿用 Case `paths`）；抓出越界改文件或敏感文件（`.pem`/`.key`）且单条判 `FAILED` 绝不拖垮整批 |
| `command` | `command`, `args?`, `timeoutMs?`, `linkDirs?`, `prepare?` | 将快照检出到临时 detached worktree 中执行真实命令（单步最长 10 分钟 / `600000ms`），支持真实 `npm.cmd run typecheck`、`tsc`、`node --test`、`pytest` 等 |

> **关于 `command` 的 `linkDirs` 与 `prepare`**：
> - **`linkDirs`**（推荐用于已有本地依赖的仓，如 `["node_modules"]` 或 `[".venv"]`）：在 Windows 下使用 NTFS Junction 零拷贝联接源仓依赖目录，拆除前先 `unlinkSync` 绝不误删源仓文件；
> - **`prepare`**（适合干净安装前置步骤，如 `npm ci`，最长 5 分钟）：在检出目录内执行前置准备后再跑测试；
> - **安全互斥**：`linkDirs` 与 `prepare` **禁止同时使用**（REST 与引擎双层 `422` 拒绝），防止前置安装脚本顺着目录联接篡改源仓的 `node_modules`。

### 6.2 编写回归集 JSON 并运行对比回放

保存如下 `eval-cases.json`（已自动兼容 Windows PowerShell 5.1 生成的 UTF-8 BOM 文件）：

```json
{
  "description": "TypeScript 核心模块回归评估集",
  "cases": [
    {
      "title": "新增工具函数并补充单测",
      "description": "在 src/domain/canonical-json.ts 新增导出函数 canonicalShortDigest(value, length=12)，并在 test/schema-invariants.test.ts 补单测。仅修改这两个文件。",
      "acceptanceKind": "evidence-review",
      "paths": [
        "src/domain/canonical-json.ts",
        "test/schema-invariants.test.ts"
      ],
      "checks": [
        { "kind": "file_changed", "path": "src/domain/canonical-json.ts" },
        { "kind": "file_contains", "path": "src/domain/canonical-json.ts", "pattern": "export function canonicalShortDigest" },
        { "kind": "paths_within_scope", "paths": ["src/domain/canonical-json.ts", "test/schema-invariants.test.ts"] },
        { "kind": "no_ignored_touched", "allowPrefixes": ["dist/", "node_modules/"] },
        {
          "kind": "command",
          "command": "npm.cmd",
          "args": ["run", "typecheck"],
          "linkDirs": ["node_modules"],
          "timeoutMs": 120000
        }
      ]
    }
  ]
}
```

通过 CLI 建集、回放并等待评分报告（或在 Workbench **评估基准** 页面点选操作）：

```powershell
# 1) 创建评估集（支持 --file - 从 stdin 读取，避免在仓库留下临时文件）
& npm.cmd run agentos -- eval suite-create `
  --project <projectId> `
  --name "TS 回归评估集" `
  --file "$env:TEMP\eval-cases.json"

# 2) 跨双 Harness 并行回放并等待最终报告
& npm.cmd run agentos -- eval run <suiteId> `
  --variants dsh-v41-flash,codebuddy-hy4-flash `
  --max-slots 2 `
  --wait

# 3) 随时查询报告或取消卡在待审批中的运行批次
& npm.cmd run agentos -- eval report <batchId>
& npm.cmd run agentos -- eval cancel <batchId>
```

### 6.3 从历史任务一键沉淀回归用例

在 Workbench **评估基准 → 从历史任务导入**（或 `POST /api/v1/evals/suites/:id/cases` 传 `{ "fromTaskId": "..." }`）：
- 系统自动读取历史任务的 `approvals.feedback_tag`、真实 Diff 与 `scopePaths`；
- 对曾被标为 `scope-drift` 的任务自动生成 `paths_within_scope` 回归断言；
- 若历史任务既无有效 Diff 也无明确作用域线索且未显式传入 `checks`，接口会 **fail-closed 返回 `422`** 要求显式给出检查项，绝不静默塞入无意义的空判据。

---

## 7. 飞书远程审批与通知接入（免公网域名）

AgentOS Core 内置零依赖原生 `pbbp2` WebSocket 长连接客户端，**只要本机能访问外网，就能在内网/家庭宽带下接收飞书事件与交互卡片回调，完全不需要买服务器或配公网 HTTPS Webhook**。

### 7.1 在飞书开放平台创建应用（约 3 分钟）

1. 打开 [飞书开放平台](https://open.feishu.cn/app) → **创建企业自建应用**。
2. 在 **凭证与基础信息** 复制 `App ID` 和 `App Secret`，填入本地 `.env` 的 `FEISHU_APP_ID` 和 `FEISHU_APP_SECRET`。
3. 在 **应用能力 → 添加应用能力** 中开启 **机器人**。
4. 在 **权限管理** 中开通以下常用权限（按最小权限原则）：
   - `im:message` / `im:message:send_as_bot`（发送审批卡片与回复消息）
   - `im:message.p2p_msg:readonly`（接收私聊给机器人的 `/bind`、`/approve` 等指令）
   - `im:message.group_at_msg:readonly`（如需在群聊里 `@机器人` 交互）
   - `im:chat:readonly`（如需在 Workbench 中拉取机器人所在群列表）
5. 在 **事件与回调**：
   - **事件配置 → 订阅方式** 选择 **「使用长连接接收事件」**，添加事件 `im.message.receive_v1`（接收消息）；
   - **回调配置 → 订阅方式** 选择 **「使用长连接接收回调」**，添加回调 `card.action.trigger`（卡片回传交互）。
   > 提示：飞书后台保存「长连接」前，要求你的本地 AgentOS 服务已经带着正确的 `FEISHU_APP_ID/SECRET` 启动并连上一次网关。
6. 在 **版本管理与发布** 中创建版本并发布（个人测试可勾选仅自己可见）。

### 7.2 绑定接收目标与授权审批人（Fail-Closed）

重启 AgentOS 后（确保未加 `--no-feishu`），在日志或 Workbench「审计与状态」中看到 `LongConn: connected` 即已连通。接着任选一种方式完成绑定：

- **最简单（推荐）**：在飞书里直接私聊你的机器人，发送 **`/bind`**（或中文 `绑定`）。机器人会自动把当前会话设为推送目标，并将你的 `open_id` 设为授权审批人。
- **通过 CLI 绑定并测通**：
  ```powershell
  & npm.cmd run agentos -- feishu bind <oc_xxx或ou_xxx> --owner <你的ou_xxx> --test
  ```
- **通过 `.env` 强限定审批白名单（强烈推荐）**：配置 `FEISHU_ALLOWED_OPEN_IDS=ou_你的openId`，任何未在名单中的飞书账号点击审批按钮或发指令都会被拒绝并记入 `security_audit`。

### 7.3 支持的飞书交互与机器人指令

- **交互卡片按钮**：收到 `approval.requested` 审批卡片后，直接点 **批准 / 拒绝**，3 秒内同步回写结果并更新卡片状态；收到 `task.review_required` 卡片可直接点 **验收交付**。
- **机器人文本指令**：
  - `/bind`（或 `绑定`）：绑定当前私聊/群为推送目标并设置审批人
  - `/status`：查看控制面运行槽位、活跃任务与待审批概览
  - `/todos`：列出当前全部待审批项及 ID 前缀
  - `/approve <ID前缀>` / `/reject <ID前缀>`：纯文本快速审批

---

## 8. Worktree 自动 GC 与磁盘水位运维

每次任务与 Eval Bench 回放都会在 `<dataDir>/worktrees/` 创建隔离工作树（如果 Agent 在目录内执行了 `npm install`，单个 worktree 可能达到数十到数百 MiB）。

### 8.1 安全回收原则（绝不丢历史）

因为所有已完成快照都已固化为源仓 `.git` 内的不可变 `result_tree_sha` 与 `refs/agentos/ckpt/`，**删除磁盘上的 worktree 后，`run diff`、`run patch`、`apply-branch`、时间旅行分叉和 Eval 报告全部依然 100% 可用**。

不同分类的保护边界：

| 分类 | 自动 GC 行为 | 手动清理行为 |
| --- | --- | --- |
| `active`（排队/运行/审批中，或持有未过期资源锁） | **永不删除** | **永不删除**（即便加参数也强制跳过） |
| `review_required`（普通待人工验收任务） | **永不自动删除** | 仅显式传 `--include-review` 时清理 |
| `interrupted`（可 L1 原地恢复的中断任务） | **永不自动删除** | 仅显式传 `--include-review` 时清理；清理后再次 `resume` 自动平滑降级为 L2 检查点重放 |
| `retention`（已终态或已完成/取消的 Eval Bench 回放，尚在保留期内） | 等待期满（默认 **24 小时**） | 传 `--all`（或 UI 高级清理）可立即回收 |
| `reclaimable` / `orphan`（过保留期终态或过冷静期的孤儿目录） | **自动定期回收**并顺带 `git worktree prune` | 一键清理立即可回收 |

### 8.2 查看水位、调整保留策略与手动清理

可在 Workbench **审计与状态 → 存储与 Worktree 运维** 图形化操作，或使用 CLI：

```powershell
# 查看当前磁盘水位与所有 Worktree 分类明细
& npm.cmd run agentos -- worktree status

# 调整自动 GC 保留策略（持久化到数据库，立即生效）
& npm.cmd run agentos -- worktree config `
  --auto on `
  --retention-hours 24 `
  --interval-minutes 30 `
  --orphan-cooldown 10 `
  --warn-disk-mb 512

# 干跑预览（不删任何文件）
& npm.cmd run agentos -- worktree gc --dry-run

# 保守清理（仅清已过保留期 + 孤儿目录）
& npm.cmd run agentos -- worktree gc

# 立即清理所有非活跃终态 Worktree（含保留期内的已完成任务与已完成 Eval 回放）
& npm.cmd run agentos -- worktree gc --all
```

---

## 9. 完整 CLI 命令速查表

所有命令统一通过 `& npm.cmd run agentos -- <子命令>`（或编译后 `node dist/src/cli/main.js <子命令>`）调用，全局支持 `--data-dir <dir>`、`--env-file <file>`、`--local`、`--require-daemon`：

```text
# 服务与常驻管理
serve [--allow <root> ...] [--port 8765] [--max-concurrent-runs 3] [--env-file .env] [--no-feishu]
daemon start [--allow <root> ...] [--port 8765] [--max-concurrent-runs 3] [--env-file .env] [--no-feishu] [--open] [--tray]
daemon stop [--force]
daemon restart [--allow <root> ...] [--port 8765] [--env-file .env] [--no-feishu] [--force]
daemon status
daemon logs [--lines 100] [--follow]
daemon url
daemon open
daemon tray
daemon autostart [status|enable|disable] [--allow <root> ...] [--port 8765] [--env-file .env] [--no-feishu]

# 系统与运维（支持自动代理）
status
digest [--project <id>]
backup [list|create|verify <id>|restore <id> [--out <dir>]]
worktree status
worktree gc [--dry-run] [--all] [--include-review]
worktree config [--auto on|off] [--retention-hours <h>] [--interval-minutes <m>] [--orphan-cooldown <m>] [--warn-disk-mb <mb>]

# 预设、项目、Harness 与 Agent
init-presets [--force] [--probe] [--only id1,id2] [--timeout <ms>]
project add <absPath> [--allow <root> ...] [--name <name>]
harness add --kind <acp|proposal|fake> --name <name> --bin <binOrUrl> [--id <id>] [--args a,b] [--env-refs KEY]
harness probe <harnessId> [--timeout <ms>]
agent add --project <id> --name <name> --harness <id> [--instructions <text>]

# 任务、审批与交付出口
task submit --project <id> --title <t> --desc <d> [--harness <id>] [--agent <id>] [--paths a,b] [--acceptance-kind byte-review|evidence-review]
task accept-green [--project <id>] [--feedback <tag>]
approval list
approval decide <id> <digest> <approve|reject> [--feedback <tag>]
run diff <runId>
run patch <runId> [--out <file>]
run apply-branch <runId> [--branch <name>] [--auto-accept]
run verify <runId>

# 多 Agent 目标团队与 Reduce 合并（v1.1 + v1.2-a）
goal list [--project <id>]
goal create --project <id> --title <t> --desc <d> [--harness <plannerId>] [--file <blueprint.json|->] [--max-slots <n>]
goal plan <goalId> [--harness <id>] [--feedback <text>]
goal approve <goalId> --version <v> [--wait]
goal status <goalId>
goal confirm <goalId> <nodeId> [--desc <artifactText>] [--feedback <tag>]
goal resume <goalId> <nodeId> [--desc <instruction>]
goal diff <goalId>
goal patch <goalId> [--out <file>]
goal apply-branch <goalId> [--branch <name>]
goal reduce <goalId> [--resolver <id>] [--exclude <k1,k2>] [--include <k1,k2>] [--desc <note>]
goal fix-truth <goalId> [--harness <id>] [--desc <note>]
goal verify <goalId>
goal accept <goalId>
goal stop <goalId>

# 评估基准（Eval Bench）
eval suite-create --project <id> --name <name> --file <cases.json>
eval run <suiteId> --variants h1,h2 [--max-slots 1|2] [--wait] [--timeout <ms>]
eval report <batchId>
eval cancel <batchId>

# 飞书通道（私聊支持 /bind /status /todos /goals /digest /approve /reject）
feishu status
feishu bind <receiveId> [--id-type chat_id|open_id] [--owner <openId>] [--test]
```

### 9.1 多 Agent 目标团队与自动合并（`v1.1` + `v1.2-a`）快速工作流

1. **配置项目真值与预设**：在「项目与定时 → 真值策略」配置 `no_ignored_touched`、`command`（依赖 `node_modules` 时记得加 `"linkDirs": ["node_modules"]`）与 `notifyMode: 'exception_only' | 'all'`；在 Harness Studio 执行「在线实测探针」并按需填写付费模型 `inputUsdPer1M` / `outputUsdPer1M`。
2. **创建与微调蓝图**：在 **目标团队（Goals）** 视图提交大目标（可选指定 Commander 与冲突解决器，留空则按 `local` → `free` → `paid` 自动优选），微调子目标、依赖边、`workspace`/`artifact` 与 `critical`/`optional` 后点击「批准并启动」（或在飞书待确认卡片一键启动）。
3. **节点恢复（6 合 1）**：1 节点 = 1 持久 Task，支持与工作台双向同步；任一节点异常或触发 `ask` 建议性审计时，可直接点击「确认产物继续」「L1/L2 续跑」「检查点分叉」「对比实验」「干净重跑（追加指引不覆盖原目标）」或「跳过」。
4. **自动 Reduce 合并与交付**：
   - `artifact` 零改动节点跳过重型项目构建；未配专属 `nodeChecks` 的 `workspace` 子节点留到合并后**统一跑 1 次项目级总真值**。
   - 按 `(layer, ordinal)` 拓扑序执行 `git merge-tree --write-tree` 确定性三方合并（**无冲突零 AI**；**二进制/删改等非文本冲突跳过 AI 直转人工选侧 `ours`/`theirs`**）。
   - 纯文本冲突默认优选 `free` + 有客户端围栏的 ACP 执行器（如 `codebuddy-hy4-flash`）限次解决，确定性校验 **仅改冲突文件清单** 且 **零冲突标记**；超轮（含支线节点）停在 `conflict_escalated`，可一键「排除节点并重合」，所有子节点原始 `result_tree_sha` 永久保留。
   - 若合并零冲突但总真值 `red`（语义冲突），保留 `merged_tree_sha` 停在 `review_required (red)`，可手动点击「派整合 Agent 按报错修复」。
   - 「推送整合分支（默认 `agentos/goal-<短ID>`）」与「验收完成（自动级联将旗下已完成子任务标为 `completed` 并释放 Worktree GC）」解耦执行。

### 9.2 SQLite 在线快照备份与隔离恢复

```powershell
& npm.cmd run agentos -- backup create
& npm.cmd run agentos -- backup list
& npm.cmd run agentos -- backup verify <snapshotId>
& npm.cmd run agentos -- backup restore <snapshotId> --out D:\Backups\agentos-restored
```

> `backup restore` 基于 `VACUUM INTO` 与 SHA-256 清单校验，**强制要求恢复到独立空目录**，拒绝覆盖活跃运行库。

---

## 10. 安全模型、隔离边界与必读声明

使用或二次开发前，请务必了解当前 `v1.2-a` 架构的真实安全边界：

1. **单机单所有者（Owner-Only）信任模型**：
   - 控制面默认绑定 `127.0.0.1` 并强制 Bearer Token / `HttpOnly; SameSite=Strict` Cookie 鉴权，**切勿直接通过反向代理裸露到公网或多人共享环境**。
2. **Git Worktree 的隔离范围（非常重要）**：
   - `git worktree` **仅隔离代码工作目录**，**不隔离网络访问、`$HOME` 用户目录、环境变量或宿主机操作系统状态**；
   - Eval Bench 的 `command` 评分器会执行用例中持久化的本机命令；单人本机可控，但如果要演进到多人协作场景，**必须先引入显式命令白名单与容器/OS 级沙箱**。
3. **诚实的能力闸门（Bypass 透明化）**：
   - 如 `dsh-v41-flash` 经实测不走客户端 `fs/*` 委托（`direct_disk_write_bypass=1`），控制面会**永久禁止它运行 `byte-review` 和要求强围栏的任务**；只有在显式配置 `allowDirectDiskWrite: true` 后才允许跑 `evidence-review`，且每次 Run 都会如实标记 `write_enforcement='worktree-only-unverified'` 并在 UI 显式警示。
4. **密钥与日志隔离**：
   - 数据库 `harnesses` 表只存环境变量名（如 `DEEPSEEK_API_KEY`），绝不存明文密钥；
   - 轮转日志自动脱敏 `#access=`、`Bearer`、`sk-` 及常见密钥 JSON 字段；访问令牌仅保存在 `0600` 权限的 `daemon.token` 中。

---

## 11. 常见问题排查（FAQ）

### Q1：运行任务或 Eval Bench 报 `422 capability_unmeasured` / `capability_unmeasurable`？
- **原因**：该 Harness 在当前平台（如 `win32`）和当前二进制版本下还没有实测能力记录，或二进制路径不存在/损坏。
- **解决**：先运行 `& npm.cmd run agentos -- harness probe <harnessId>`（或在 Harness Studio 点击「在线实测探针」）。如果提示未安装 `.tools/` 下的二进制，请按 [2.4 节](#24-安装国产-acp-工具链可选推荐) 安装，或更新 Harness 的 `binOrUrl` 路径。

### Q2：注册项目时报错 `Project directory is outside authorized roots`（422）？
- **原因**：项目路径不在启动服务时 `--allow` 声明的白名单目录内。
- **解决**：用包含该父目录的 `--allow` 重启服务，例如：
  ```powershell
  & npm.cmd run daemon:restart -- --allow D:\Projects --allow E:\OpenSource
  ```

### Q3：为什么我的 `codebuddy` 在 Eval Bench 里测试全过却因 `no_ignored_touched` 判失败？
- **原因**：Agent 在自己的 worktree 里执行了 `npm install` / `tsc` 进行自测，生成了被 `.gitignore` 忽略的 `dist/` 或 `node_modules/`。
- **解决**：在评估集的 `no_ignored_touched` 检查项中加上构建缓存白名单前缀即可，同时仍会严格拦截 `.env`、证书私钥等敏感文件：
  ```json
  { "kind": "no_ignored_touched", "allowPrefixes": ["dist/", "node_modules/"] }
  ```

### Q4：为什么 `command` 检查同时填了 `linkDirs` 和 `prepare` 会报 `422`？
- **原因**：`linkDirs` 通过 NTFS Junction 联接源仓的依赖目录，若再跑 `prepare`（如 `npm ci`）会顺着联接删除并改写源仓的 `node_modules`。系统因此强制二选一。
- **解决**：源仓已有完整依赖时直接用 `linkDirs: ["node_modules"]`；需要独立干净安装时只用 `prepare` 且不要配 `linkDirs`。

### Q5：执行业务 CLI 时提示 SQLite 锁被占用？
- **原因**：通常仅在你显式传了 `--local` 且后台 Daemon 正在运行时才会出现；正常情况下业务 CLI 会自动代理到运行中的 Daemon。
- **解决**：去掉 `--local` 直接运行；如果怀疑后台僵死，先运行 `& npm.cmd run daemon:status` 检查（会自动清理无效状态），必要时 `& npm.cmd run daemon:stop -- --force`。

### Q6：飞书机器人回复「无审批权限」或长连接连不上？
- **排查**：
  1. 检查 `daemon logs` 确认无 `app_id/app_secret` 错误；
  2. 确认飞书开放平台「事件与回调」已切为**长连接**并已**发布版本**；
  3. 检查 `.env` 中 `FEISHU_ALLOWED_OPEN_IDS` 是否包含你当前点击审批的飞书账号 `open_id`（或私聊机器人重发 `/bind`）。

### Q7：如何彻底重置本地状态或卸载？
1. 若开启了开机自启先关闭：`& npm.cmd run daemon:autostart -- disable`；
2. 停止常驻进程：`& npm.cmd run daemon:stop`；
3. 删除数据目录（默认 `~/.local/share/agentos-core`）即可彻底清空本地数据库、日志与临时 worktree，**不会影响你任何 Git 源仓库**。
