# agentos-core

面向 **Agent 与 Harness 的编辑、治理、调度与评估** 的本地优先（Local-First）控制平面（v0.1）。

> **文档导航**：[**docs/README.md**](docs/README.md)
> - **与参考仓库 `agent-os 2.0` 的客观对比（12 维度双向实据）**：[**跳转 ↓**](#与-agent-os-20-客观现状对比)
> - **完整中文使用说明**（零基础安装、国产工具链、Windows 常驻/托盘、Web Workbench、Eval Bench、飞书长连接与 FAQ）：[**docs/USER_GUIDE.md**](docs/USER_GUIDE.md)
> - **架构与数据契约定稿（RFC v2.0）**：[**docs/design/07-architecture-contract-final.md**](docs/design/07-architecture-contract-final.md)（含两轮架构碰撞全记录：[**docs/design/**](docs/design/README.md)）
> - **真实环境实测剧本与问题修复追踪**：[**docs/field-tests/**](docs/field-tests/README.md)

---

## 核心特性

- **多 Harness 统一接入与能力闸门（Fail-Closed）**：通过协议无关的 `RuntimeAdapter` 同时编排 ACP stdio CLI（如 DeepSeek `dsh`、腾讯 `CodeBuddy`）与只读 HTTP 提案模型（`ProposalAdapter`）。每个 `(harness_id, version_id, env)` 的真实写围栏能力经在线隔离探针实测落入 `harness_capabilities` 表，未实测或绕过客户端围栏的执行器会在启动前被硬拦截。
- **双模式交付与不可变 Git 账本**：
  - 高敏/文档任务走 **`byte-review`**（逐字节提案审批后落盘，零变更不造空审批）；
  - 常规编码任务走 **`evidence-review`**（在独立 `git worktree` 中隔离执行，事后核对着色 Diff、测试实证与 `.gitignore` 越界提示）。
  - 所有检查点与快照以不可变 `tree_sha` 与带父侧引用（`refs/agentos/ckpt/`）存入源仓对象库，**绝不污染主分支工作区**，验收后可导出 `.patch` 或原子推送到新隔离分支（`apply-branch`）。
- **平行对比（Fork-Run）、时间旅行与回归评估集（Eval Bench）**：在同一冻结 `base_sha` 上并发运行多个 Harness / Agent 版本对比 Diff、耗时、写围栏状态与同口径 Token（跨 `provider-usage` / `context-delta` 自动屏蔽为 `—`）；可从任意 Checkpoint 分叉探索；支持宿主自动执行构建/测试脚本给多模型打分。
- **Windows 原生常驻体验**：内置无窗口后台服务、系统托盘图标、免管理员登录自启、三态 CLI 自动代理（零 SQLite 锁冲突）与可配置保留窗口的 Worktree 自动 GC。
- **免公网域名飞书远程审批**：内置零依赖飞书 `pbbp2` WebSocket 长连接，在局域网/本机即可接收交互卡片通知并直接从手机批准、拒绝或验收交付。

---

## 与 `agent-os 2.0` 客观现状对比

> [!NOTE]
> **两条线已不是同一产品的两个版本。** `agentos-core` 是能在本机跑起来的执行控制面；`agent-os 2.0` 是 POSIX 之上的多 Bot 协作工作系统。下列 12 项按源码实测现状双向列出，**未实测的能力一律标注「未验证」，不写「已支持」**。

<div align="center">

<h3>12 项维度 · 6 : 3 : 3</h3>

<p>
  <img alt="agentos-core 领先 6 项" src="https://img.shields.io/badge/agentos--core_%E9%A2%86%E5%85%88-6_%E9%A1%B9-1f6feb?style=flat-square">
  <img alt="各有取舍 3 项" src="https://img.shields.io/badge/%E5%90%84%E6%9C%89%E5%8F%96%E8%88%8D-3_%E9%A1%B9-d97706?style=flat-square">
  <img alt="agent-os 2.0 领先 3 项" src="https://img.shields.io/badge/agent--os_2.0_%E9%A2%86%E5%85%88-3_%E9%A1%B9-8250df?style=flat-square">
</p>

<p><strong>执行与可验证归 core，协作与可恢复归 2.0。</strong></p>

</div>

| 结论分组 | 项数 | 覆盖维度 |
| :--- | :---: | :--- |
| **`agentos-core` 明确领先** | **6** | 真工具 Harness 与能力闸 · Git 账本与 Fork-Run · Eval Bench · Worktree 与自动 GC · 常驻与 CLI 代理 · 飞书卡片审批 |
| **各有取舍** | **3** | 适配系统（Windows ↔ POSIX）· 强容器沙箱（双方均无）· 工程结构（模块化 ↔ 克制） |
| **`agent-os 2.0` 明确领先** | **3** | 多角色协作流 · 多飞书 Bot 与话题绑定 · SQLite 快照备份恢复 |

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/comparison-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/comparison-light.svg">
    <img alt="agentos-core 与 agentos-2.0 客观现状对比矩阵" src="docs/assets/comparison-light.svg" width="880">
  </picture>
  <br>
  <sub><b>图 1</b>　● 完整可用　◉ 部分可用 / 明显短板　○ 缺失　　|　　左列蓝点 = agentos-core　　右列绿点 = agent-os 2.0</sub>
</p>

### `agentos-core` 领先（6 项）

| 维度 | `agentos-core`（`7eceeb9`） | `agent-os 2.0`（`84c869d`） |
| :--- | :--- | :--- |
| **真工具 Harness + 能力实测闸** | ● ACP + Proposal 双协议，支持完整工具链、在线能力探针入表与 fail-closed 能力闸门 | ◉ 硬编码 Claude/Codex 且禁用全部工具，仅做声明文件 JSON 提案（不能搜全仓或跑测试） |
| **Git 账本 / 时间旅行 / Fork-Run** | ● `approval_base`/`run_base` 拆分、带父侧链 checkpoint、分叉探索与多模型平行对比 | ○ 仅单次快照，无侧链检查点、时间旅行分叉或平行对比实验组 |
| **Eval Bench 宿主实证评估** | ● 统一 `base_sha` 多版本并发回放、真跑构建/单测、跨口径 Token 自动屏蔽为 `—` | ○ 无回归评估集与宿主自动打分体系 |
| **Worktree 隔离与自动 GC** | ● `git worktree` 轻量隔离、磁盘水位告警（`512 MiB`）与保留策略自动 GC（清目录不丢 Diff） | ◉ 全量 `git clone --no-local` 拷贝对象库，无 worktree 与磁盘水位自动回收 |
| **本机常驻 / 托盘 / CLI 自动代理** | ● 无窗口 Windows Daemon、`.NET` 托盘、开机自启与三态 CLI 自动代理（零 SQLite 锁冲突） | ○ 仅前台 `start:v2` 进程，无常驻守护、系统托盘或 CLI 代理 |
| **飞书交互审批闭环** | ● 零依赖 `pbbp2` 长连接 + Card 2.0 一键批准/拒绝/验收 + 私聊指令 | ◉ 支持群话题文本审批，但卡片回调仅做「刷新状态」按钮，无一键审批卡片交互 |

### 各有取舍（3 项）

| 维度 | `agentos-core`（`7eceeb9`） | `agent-os 2.0`（`84c869d`） |
| :--- | :--- | :--- |
| **适配系统（已实测）** | ◉ **Windows**：Windows 11 实测全通；虽留 POSIX 分支，但未在 Linux/macOS 实跑且测试/模板含少量 win32 残留 | ◉ **macOS / Linux**：POSIX 可用；硬编码 POSIX 权限位（`0o077`）与负 PID 强杀，Windows 无法直接运行 |
| **强容器沙箱 / 无绕过写隔离** | ◉ `Proposal`/`codebuddy` 受客户端围栏保护，但 `dsh` 绕过 `fs/*` 直接写盘，Eval 命令直跑宿主机（无容器） | ◉ 靠一刀切禁工具实现写前字节硬保证，但代价是彻底失去工具能力，且同样无容器沙箱 |
| **工程结构与自动化测试** | ◉ 前端拆 17 个 ES 模块 + 5,811 行后端测试，但 core 仍有 4 个 850–1,090 行大文件且 UI 单测偏薄 | ◉ 总代码更克制（16k 行）且核心状态机/通道有测（2,385 行），但 `app.js` 达 1,632 行且混居 v1 遗留 |

### `agent-os 2.0` 领先（3 项）

| 维度 | `agentos-core`（`7eceeb9`） | `agent-os 2.0`（`84c869d`） |
| :--- | :--- | :--- |
| **多角色协作流（规划 / 审查）** | ○ 目前仅单任务与平行实验组，尚未实现产品拆解或跨角色自动审查流 | ● 已完整实现 `m3_plan_jobs` + `m3_reviews`（产品方案确认 → 开发 → 只读审查流水线） |
| **多飞书 Bot 实例 / 群话题绑定** | ○ 当前为单飞书应用个人控制面，不支持多实例热更新与群话题线程绑定 | ● 支持最多 12 个版本化飞书实例热更新及群聊/话题线程与任务持久绑定 |
| **SQLite 快照备份与隔离恢复** | ○ 尚无内置一键快照备份、校验与恢复命令（亦无 v1 历史迁移负担） | ● 内置校验备份、只读检查恢复模式、`--activate-restored` 激活与 v1 历史迁移（仅 POSIX） |

---

## 快速开始（Windows PowerShell）

环境要求：**Node.js `>= 22.16`**（内置 `node:sqlite`，无需 Python 或 C++ 构建工具）与 **Git**。

```powershell
# 1. 安装依赖、类型检查并运行全部 14 套自动化测试（35 项用例）
& npm.cmd ci
& npm.cmd run typecheck
& npm.cmd test

# 2. 配置环境变量（按需填写 DeepSeek API Key / 飞书应用凭证）
Copy-Item .env.example .env

# 3. （可选）将国产 ACP CLI 安装到项目本地 .tools/ 目录（已 gitignore）
New-Item -ItemType Directory -Path .tools -Force | Out-Null
& npm.cmd --prefix .tools install @deepseek-ai/dsh @tencent-ai/codebuddy-code

# 4. 启动 Windows 无窗口常驻后台 + 系统托盘 + 自动打开 Web Workbench
& npm.cmd run daemon:start -- --allow D:\Projects --tray --open

# 或者在前台直接运行（默认监听 127.0.0.1:8765）
& npm.cmd start -- --allow D:\Projects

# 5. 常驻运维与日常 CLI（常驻运行中会自动代理到 Daemon，不触发 SQLite 锁冲突）
& npm.cmd run daemon:status
& npm.cmd run daemon:logs -- --lines 100 --follow
& npm.cmd run daemon:autostart -- enable --allow D:\Projects
& npm.cmd run daemon:stop

& npm.cmd run agentos -- init-presets --probe
& npm.cmd run agentos -- project add D:\Projects\my-app --name "My App"
& npm.cmd run agentos -- status
& npm.cmd run agentos -- worktree status
& npm.cmd run agentos -- worktree config --retention-hours 24 --warn-disk-mb 512 --auto on
& npm.cmd run agentos -- worktree gc --dry-run

# 6. 平台与实时协议探针（需先配置 .env）
& npm.cmd run probe:win32
& npm.cmd run probe:acp -- --harness dsh-acp --cmd .tools\node_modules\.bin\dsh.cmd --args acp --env-refs DEEPSEEK_API_KEY --model deepseek-flash
& npm.cmd run probe:proposal
& npm.cmd run probe:dsh
& npm.cmd run probe:fork
& npm.cmd run probe:feishu
```

---

## Windows 常驻模式与运维（`src/runtime/daemon.ts`, `src/runtime/log-rotator.ts`, `scripts/agentos-tray.ps1`）

专为本地 24/7 运行（飞书长连接 + 定时任务调度）打造的零外部依赖常驻层：

- **无窗口后台生命周期**：`daemon start|stop|restart|status|url|open|logs` 以独立进程启动 `serve --daemon-worker`（`windowsHide: true`、`stdio: 'ignore'`），支持 `restart --force`，使用 `--port 0` 随机端口启动时自动将实际监听端口回写 `daemon-config.json`。
- **优雅停机与防 PID 复用护栏**：`GET /api/v1/health` 暴露每轮启动唯一的 `instanceId`（不泄露 OS PID 或本机路径）；`daemon stop` 优先通过鉴权接口 `POST /api/v1/system/shutdown` 优雅关闭飞书 WS、在途任务与 SQLite WAL，仅在核验实例身份后才回退 `taskkill /T /F`（默认拒绝强杀未核验的复用 PID，除非显式传入 `--force`）。
- **进程内滚动日志与密钥脱敏**：时间戳日志写入 `<dataDir>/logs/agentos.log`（`5 MiB × 5` 归档，切档前在进程内关闭句柄以避免 Win32 `EBUSY` 锁错误），自动脱敏 `#access=`、`Bearer`、`sk-` 及敏感 JSON 字段；访问令牌仅以 `0600` 权限保存在 `<dataDir>/daemon.token`，绝不落入 `daemon-state.json` 或日志。
- **免管理员开机自启与系统托盘**：`daemon autostart enable|disable|status` 在当前用户 Windows 启动目录维护无弹窗 `AgentOS-Core.vbs`（非敏感参数持久化在 `daemon-config.json`）；`daemon tray` 启动零依赖 PowerShell `.NET NotifyIcon` 托盘图标，支持健康状态徽标、双击打开工作台、查看日志以及一键重启/停机。
- **三态 CLI 自动代理（`src/cli/daemon-client.ts`, `src/cli/daemon-proxy.ts`）**：所有业务 CLI（`status`、`init-presets`、`feishu`、`project`、`harness`、`agent`、`task`、`approval`、`run`、`eval`、`worktree`）自动核验常驻进程的回环 origin + PID + `/api/v1/health` `instanceId`：就绪时携 `daemon.token` 透明代理，进程存活但尚未就绪时明确报错提示稍候或使用 `--local`，无常驻进程时自动回落本地直连；`--local` 撞锁时会直接给出持锁 Daemon 的 PID 与 origin 提示。
- **Worktree 自动 GC 与磁盘水位（`src/core/worktree-gc.ts`）**：按可配置保留时长（默认 `24h`）与磁盘告警阈值（默认 `512 MiB`）定期清理已终态会话（含已完成/已取消的 Eval Bench 回放）的 worktree 目录，同时严格保护活跃/持锁任务、`review_required` 待验收交付物及可 L1 原地续跑的 `interrupted` 会话（手动强制清理后可平滑降级至 L2 检查点续跑）；清理 worktree 后所有历史 Diff、Patch 与 Checkpoint 仍在 Git 对象库中完好保留。

---

## Web Workbench 工作台（`src/api/public/`, `src/api/static-assets.ts`）

零前端打包构建、严格 CSP（`default-src 'self'; script-src 'self'; style-src 'self'`）的本地可视化控制台，拆分为 17 个严格无环的原生 ES 模块（`app.js` + `js/**`），通过显式 fail-closed 静态白名单（`src/api/static-assets.ts`，含磁盘双向差集测试）提供服务，采用 `HttpOnly; SameSite=Strict` Cookie 会话与实时 WebSocket 游标同步（`/api/v1/ws`）：

- **工作台（Workbench）**：创建任务（自动推断 `byte-review` / `evidence-review`、带 Capability Gate 能力提示与任务级 Harness 路由覆盖）、查看着色统一 Diff（`run_base..tree_sha`）、核对 `client-executed` vs `agent-claimed` 证据可信度与 `worktree-only-unverified` 绕过提示、查看 `.gitignore` 越界告警（`ignoredTouched`）、浏览 C4 写入侧检查点时间轴、从任意 Checkpoint 分叉、发起多 Harness Fork-Run 对比（跨口径 Token 自动显示 `—`）、导出 `.patch` 及一键原子推送隔离分支（`apply-branch`，自动拒绝零变更空提交）。
- **决策中心（Decision Center）**：统一审理待决 `proposal_write` 与 `tool_call` 审批，展示 `kind` 与 `acceptance_kind`、高亮 `external-effect` 外溢风险、实时倒计时、可选拒绝归因标签（`feedback_tag`）及精确 `subject_digest` 防篡改校验。
- **Harness Studio**：一键初始化本地国产预设（`dsh-v41-flash`、`codebuddy-hy4-flash`、`deepseek-proposal-flash`，仅存环境变量名不落盘密钥）、在线触发隔离探针实测（`POST /api/v1/harnesses/:id/probe`）、启用/停用软删（`DELETE /api/v1/harnesses/:id`），并直观展示 `harness_capabilities` 矩阵与未实测 fail-closed 状态。
- **Agent Studio**：创建并版本化管理项目级 Agent 角色，扫描预览并按 `blobSha` 锁定已提交至 Git `HEAD` 的 Skills（`.agents/skills/<name>/SKILL.md`）。
- **评估基准（Eval Bench）**：创建项目级回归评估集（支持 CLI `--file -` stdin 导入，或从历史任务导入并按 `feedback_tag` + Diff + `scopePaths` 自动推断实质判据，拒绝空判据返回 `422`）；在统一冻结 `base_sha` 上并发回放多组 Harness / Agent 版本，启动前执行 Capability Gate 与二进制预检；支持原子取消卡在审批中的批次（`eval cancel <batchId>`）；宿主侧以带心跳续租的 CAS 租约执行校验（`file_changed`、`diff_contains`、`file_contains`、`no_ignored_touched`、`paths_within_scope` 以及互斥支持 `linkDirs` NTFS Junction 或 `prepare` 的独立 worktree `command` 检查；**安全提示：独立 worktree 仅隔离工作目录，不隔离网络/`$HOME`/宿主机 OS，持久化命令假定为单人本地信任边界，多人协作前需先加显式命令白名单**）；评估矩阵直接展示通过率、耗时、同口径 Token、`tokenSource`、`writeEnforcement` 与 `feedback_tag` 分布。
- **项目与定时 / 审计与状态**：注册白名单内 Git 仓库（乐观锁重命名）、管理 Cron/Interval/Once 定时任务（含 `acceptanceKind`/`paths` 配置与 `pause`/`resume`/`run`）、观测并发槽位、磁盘/Worktree 水位与保留策略、查阅 `security_audit` 安全拒绝审计日志，以及配置飞书通知目标与 Outbox 投递状态。

---

## 飞书远程审批与通知渠道（`src/channels/feishu/`）

零依赖飞书 Open API 客户端 + 原生 `pbbp2`（proto2）WebSocket 长连接，无需任何公网域名或内网穿透即可在本地 Windows 运行：

- `.env` 中配置 `FEISHU_APP_ID` 与 `FEISHU_APP_SECRET` 后自动启动（可通过 `--no-feishu` 关闭）。
- 消费 SQLite `outbox` 并以 `uuid = event.event_id` 幂等去重，自动投递交互式 Card JSON 2.0 通知，覆盖 `approval.requested`、`task.review_required`、`run.failed`、`run.interrupted`、`task.completed` 与 `experiment.decided`。
- 执行卡片审批/验收交付（`card.action.trigger`）与 `/approve`、`/reject` 机器人指令前强制执行 fail-closed 操作人鉴权（校验 `FEISHU_ALLOWED_OPEN_IDS` 或已绑定 `ownerOpenId`），未授权尝试记入 `security_audit`，成功/幂等跳过/校验失败全路径输出结构化日志。
- 支持私聊指令 `/bind`、`/status`、`/todos`、`/approve <id前缀>`、`/reject <id前缀>`，同时保留可选的签名 HTTP Webhook 入口（`POST /api/v1/channels/feishu/callback`）。

---

## Windows（`env='win32'`）实测适配器能力矩阵

| Harness | 版本 | 协议 | `fs_delegate` | `direct_disk_bypass` | `terminal_delegate` | `permission_req` | `session_load` | `session_resume` | 实测状态 |
| --- | --- | --- | :---: | :---: | :---: | :---: | :---: | :---: | --- |
| `dsh-acp`（`@deepseek-ai/dsh`） | `0.2.2-rc.5` | ACP stdio | `0` | **是** | `0` | **是** | `0` | `1`（声明） | 端到端与 Fork-Run 实测通过（`5.6s`） |
| `codebuddy-acp`（`@tencent-ai/codebuddy-code`） | `2.189.0` | ACP stdio | **`1`** | **否** | `0` | **是** | **`1`（已验证）** | `0` | 端到端与 Fork-Run 实测通过（`hy4flash-free` / `deepseek-v4.1-flash`） |
| `deepseek-proposal`（`ProposalAdapter`） | `deepseek-flash` | HTTP Responses API | N/A（纯只读） | **否** | N/A | N/A | `0` | `0` | 端到端实测通过（`2.0s`） |

> **关键 Go/No-Go 结论与能力闸门行为**：`codebuddy-acp` 真实委派 `fs/*`（`direct_disk_write_bypass=0`）并验证通过 `session/load`（支持 `client-fenced` 与 `L1` 原地恢复）；而 `dsh-acp` 会绕过客户端 `fs/*` 直接写盘（`fs_delegate=0`、`direct_disk_write_bypass=1`、`session_load=0`）。`ControlPlane.executeRun` 在拉起外部进程前按 `harness_capabilities` 表执行 fail-closed 拦截：未实测或绕过围栏的 Harness 禁止执行 `byte-review` 以及要求客户端写围栏/写前审批的任务，仅在显式开启 `policy.allowDirectDiskWrite=true` 时允许运行 `evidence-review`（并诚实落库展示为 `write_enforcement='worktree-only-unverified'`）。

---

## 代码架构

- `src/domain/`：纯领域类型、规范化排序键 JSON SHA-256 摘要、跨平台资源键规范化（`realpath` + Win32 大小写折叠）与结构化 `CoreError`。
- `src/storage/`：跨平台 SQLite `STRICT` + `WAL` + 独占锁 `storage-lock.sqlite`（28 张表 v4 Schema，含 `direct_disk_write_bypass`、`token_source`、`write_enforcement` 与 Eval Bench `grading_claimed_at` CAS 租约列）、单调 `resource_epochs` + `resource_locks` 围栏锁、版本化 `Project` / `Agent` / `Harness` 注册表与 fail-closed `harness_capabilities` 查表、脱敏 `security_audit`、事务 `events` + `outbox` 与持久化 `runtime_state`。
- `src/workspace/`：加固 `git` 执行器、`GitLedger`（`worktree add`、`write-tree`、带显式身份与父提交的 `commit-tree -p` 侧引用 `refs/agentos/ckpt/`、`.gitignore` 越界检测、`merge-base --is-ancestor` 谱系校验、L2 `read-tree --reset -u` 恢复、只读树读取与带安全 NTFS Junction 拆解的独立 worktree 评分检出）与 `scope-guard`。
- `src/runtime/`：协议无关 `RuntimeAdapter`、跨平台 `ProcessSupervisor`（Win32 `.cmd` 封装与 `taskkill /T /F` 等退出清理 / POSIX 进程组）、`AcpAdapter`（JSON-RPC stdio + `fs/*` / `terminal/*` / `session/request_permission` 桥接 + 自主外溢 `tool_call` 审计拦截 + 活动空闲超时与审批暂停 + 超时 `partialSummary` 留存 + `provider-usage` / `context-delta` 显式打标）、共享在线 `capability-prober`、只读 HTTP `ProposalAdapter`、`FakeDeterministicAdapter`、进程内 `RotatingFileLogger` 与 `DaemonManager`（配套零依赖 Win32 `scripts/agentos-tray.ps1`）。
- `src/core/`：`SchedulingPolicy`（任务级路由覆盖、实验组槽位配额、审批挂起释放全局槽位同时保留会话/工作区锁、Proposal 路径相交互斥）、纯领域门禁 `gates.ts`（`evaluateCapabilityGate`、`evaluateTokenComparison`、`inferAcceptanceKind`）、`DeliveryService`（Diff/Patch/拒绝零变更空提交的原子 `apply-branch`/Git HEAD Skills 读取）、`RunExecutor`（执行生命周期、`provider-usage` 权威口径覆盖、零变更跳过空审批、工具审批挂起、提案落盘与优雅中止）、`WorktreeGcService`（可配置保留自动 GC 与磁盘水位观测）、`EvalBenchService`（含 `no_ignored_touched.allowPrefixes` 豁免）、确定性 L1/L2 恢复、`CronScheduler` 与轻量化 `ControlPlane` 门面。
- `src/api/`、`src/channels/feishu/`、`src/cli/` & `test/`：鉴权 `127.0.0.1` REST + Cookie/WebSocket 服务（`server.ts`、`realtime.ts`、fail-closed `static-assets.ts` 白名单、字段路径级 Zod 报错）、零打包模块化 Web Workbench UI（`src/api/public/app.js` + `js/**`）、飞书 `pbbp2` 长连接审批渠道、支持三态常驻自动代理的 CLI，以及 **14 套自动化测试（35 项用例）**（含真实 `index.html` + 模块化 `app.js` DOM 断言、静态资源磁盘双向校验、Windows 常驻 Daemon E2E、CLI 自动代理与 Worktree GC 回归测试）。
