# agentos-core

Local-first Control Plane for editing, governing, and evaluating Agents and Harnesses (v0.1).

> **完整文档导航**：请先看 [**docs/README.md**](docs/README.md)
> - **使用说明**（零基础安装、国产工具链、Windows 常驻/托盘、Web Workbench、Eval Bench、飞书长连接与 FAQ）：[**docs/USER_GUIDE.md**](docs/USER_GUIDE.md)
> - **架构与数据契约（定稿 RFC）**：[**docs/design/07-architecture-contract-final.md**](docs/design/07-architecture-contract-final.md)（含两轮架构碰撞全记录：[**docs/design/**](docs/design/README.md)）
> - **实测剧本与问题修复追踪**：[**docs/field-tests/**](docs/field-tests/README.md)

## Quick Start

```powershell
# 1. Install dependencies, typecheck & run all 14 automated test suites
& npm.cmd ci
& npm.cmd run typecheck
& npm.cmd test

# 2. Configure environment variables (optional DeepSeek API / Feishu LongConn)
Copy-Item .env.example .env

# 3. Optional: install domestic ACP CLIs locally into .tools/ (gitignored)
New-Item -ItemType Directory -Path .tools -Force | Out-Null
& npm.cmd --prefix .tools install @deepseek-ai/dsh @tencent-ai/codebuddy-code

# 4. Start as a windowless Windows resident daemon + system tray + auto-open Workbench
& npm.cmd run daemon:start -- --allow D:\Projects --tray --open

# Or run in foreground on 127.0.0.1:8765
& npm.cmd start -- --allow D:\Projects

# 5. Manage daemon & seamlessly run business CLI commands (auto-proxies to running daemon, zero SQLite lock conflict)
& npm.cmd run daemon:status
& npm.cmd run daemon:logs -- --lines 100 --follow
& npm.cmd run daemon:autostart -- enable --allow D:\Projects
& npm.cmd run daemon:stop

& npm.cmd run agentos -- init-presets --probe
& npm.cmd run agentos -- project add D:\Projects\my-app --name "My App"
& npm.cmd run agentos -- status
& npm.cmd run agentos -- worktree status
& npm.cmd run agentos -- worktree config --retention-hours 24 --auto on
& npm.cmd run agentos -- worktree gc --dry-run

# 6. Platform & live protocol probes (requires .env)
& npm.cmd run probe:win32
& npm.cmd run probe:acp -- --harness dsh-acp --cmd .tools\node_modules\.bin\dsh.cmd --args acp --env-refs DEEPSEEK_API_KEY --model deepseek-flash
& npm.cmd run probe:proposal
& npm.cmd run probe:dsh
& npm.cmd run probe:fork
& npm.cmd run probe:feishu
```

## Windows Resident Mode (`src/runtime/daemon.ts`, `src/runtime/log-rotator.ts`, `scripts/agentos-tray.ps1`)

Zero-dependency background service wrapper tailored for local Windows 24/7 operation (Feishu LongConn + Cron schedules):

- **Windowless Background Lifecycle**: `daemon start|stop|restart|status|url|open|logs` runs `serve --daemon-worker` detached (`windowsHide: true`, `stdio: 'ignore'`) without locking out CLI control commands.
- **Graceful Shutdown & PID-Reuse Guard**: `GET /api/v1/health` exposes a per-boot `instanceId` (no OS PID or paths leaked); `daemon stop` invokes authenticated `POST /api/v1/system/shutdown` so Feishu WS, active runs, and SQLite WAL close cleanly before falling back to `taskkill /T /F` only on verified instances (refusing to kill unverified recycled PIDs unless `--force`).
- **In-Process Rotating Logs & Secret Redaction**: Writes timestamped logs to `<dataDir>/logs/agentos.log` (5 MiB × 5 archives, closed in-process before rename to avoid Win32 `EBUSY` handle locks) and automatically redacts `#access=`, `Bearer`, `sk-`, and secret JSON fields; the access token lives solely in `<dataDir>/daemon.token` (`0600`), never in `daemon-state.json` or logs.
- **No-Admin Logon Autostart & System Tray**: `daemon autostart enable|disable|status` manages a windowless `AgentOS-Core.vbs` launcher in the user's Windows Startup folder (persisting non-secret options in `daemon-config.json`); `daemon tray` launches a zero-dependency PowerShell `.NET NotifyIcon` tray icon with live health badge, double-click Workbench open, log viewer, and restart/stop actions.
- **Seamless CLI Auto-Proxy (`src/cli/daemon-client.ts`, `src/cli/daemon-proxy.ts`)**: All business CLI commands (`status`, `init-presets`, `feishu`, `project`, `harness`, `agent`, `task`, `approval`, `run`, `eval`, `worktree`) automatically verify the running daemon's loopback origin + PID + `/api/v1/health` `instanceId` before forwarding with `daemon.token` — eliminating SQLite exclusive-lock contention while staying fail-closed against port reuse or non-loopback spoofing (`--local` / `--require-daemon` overrides supported).
- **Worktree Auto-GC & Disk Watermark (`src/core/worktree-gc.ts`)**: Periodically reclaims terminal session worktrees (including completed/cancelled Eval Bench replays) past the configurable retention window (default `24h`, tunable via `worktree config`, REST `POST /api/v1/system/worktrees/config`, or Workbench Audit view) while strictly protecting active/locked runs, `review_required` deliverables, and L1-resumable `interrupted` sessions (degrading cleanly to L2 checkpoint replay if manually GC'd); all historical diffs, patches, and checkpoints remain intact in Git objects.

## Web Workbench UI (`src/api/public/`, `src/api/static-assets.ts`)

Zero-build, strict-CSP (`default-src 'self'; script-src 'self'; style-src 'self'`) local workbench split into 17 strictly acyclic native browser/Node ES modules (`app.js` + `js/**` using relative `.js` imports only) served via an explicit fail-closed static allowlist (`src/api/static-assets.ts`, returning `404` on unlisted/traversal paths), with `HttpOnly; SameSite=Strict` cookie login (`POST /api/v1/login`) and live WebSocket cursor sync (`/api/v1/ws`):

- **工作台 (Workbench)**: Create tasks (with auto-inferred `byte-review` / `evidence-review` and task-level Harness routing override), review colored unified diffs (`run_base..tree_sha`), verify `client-executed` vs `agent-claimed` trust evidence, see honest `worktree-only-unverified` bypass warnings when a harness skips client `fs/*` fencing, spot `.gitignore` `ignoredTouched` warnings, inspect C4 write-side timelines, fork from any Checkpoint, compare multi-Harness Fork-Run experiments (suppressing cross-source `provider-usage` vs `context-delta` token comparisons as `—`), download `.patch`, and atomically apply accepted snapshots to a new Git branch (`apply-branch`).
- **决策中心 (Decision Center)**: Review pending `proposal_write` and `tool_call` approvals showing both `kind` and `acceptance_kind`, highlighted `external-effect` warnings, live expiry countdowns, optional `feedback_tag`, and exact `subject_digest` verification.
- **Harness Studio**: One-click initialize local domestic presets (`dsh-v41-flash`, `codebuddy-hy4-flash`, `deepseek-proposal-flash`, referencing env var names only), trigger live isolated online capability probes per Harness (`POST /api/v1/harnesses/:id/probe`), and inspect the `harness_capabilities` matrix including `direct_disk_write_bypass` and explicit `unmeasured (fail-closed)` badges.
- **Agent Studio**: Create and version project-scoped Agents, preview and bind Git-committed Skills (`.agents/skills/<name>/SKILL.md` pinned by `blobSha`).
- **评估基准 (Eval Bench)**: Create project-scoped regression suites (or import historical tasks with automatic substantive check inference from `feedback_tag` + diff + `scopePaths`, inferring `paths_within_scope` for `scope-drift` and failing closed with `422` rather than falling back to empty checks), replay cases across multiple Harness / Agent revisions on a single frozen `base_sha` with up-front Capability Gate & binary probe pre-flight (`422` `capability_unmeasured` / `capability_unmeasurable` before creating rows), cancel parked `running` batches atomically (`POST /api/v1/evals/batches/:id/cancel` / CLI `eval cancel <batchId>` + boot reconciliation), grade via heartbeat-renewed CAS host-executed checks (`file_changed`, `diff_contains`, `file_contains`, `no_ignored_touched`, `paths_within_scope`, and detached-worktree `command` with mutually exclusive `linkDirs` NTFS junctions OR `prepare` up to 10m; **note: detached worktree isolates working directory only — NOT network/`$HOME`/host OS — and persisted commands assume a single-owner local trust boundary; add an explicit command allowlist before multi-user collaboration**), and compare pass rate, avg/P50 latency, same-source Token totals (`—` across mismatched sources), risk counts, and `feedback_tag` distributions.
- **项目与定时 / 审计与状态**: Register authorized Git repos (optimistic-lock rename), manage Cron/Interval/Once schedules (`pause`/`resume`/`run`), inspect runtime slots, disk/Worktree watermarks (with retention policy configuration, dry-run preview, and one-click GC), `security_audit` denial logs, and manage the Feishu channel target binding and Outbox dispatch.

## Feishu Approval & Notification Channel (`src/channels/feishu/`)

Zero-dependency Feishu Open API client + native `pbbp2` (proto2) WebSocket Long Connection (works behind NAT on local Windows without any public HTTPS webhook):

- Automatically starts when `FEISHU_APP_ID` and `FEISHU_APP_SECRET` are present in `.env` (disable via `--no-feishu`).
- Consumes SQLite `outbox` with Feishu `uuid = event.event_id` deduplication to deliver interactive Card JSON 2.0 notifications for `approval.requested`, `task.review_required`, `run.failed`, `run.interrupted`, `task.completed`, and `experiment.decided`.
- Enforces fail-closed remote operator authorization (`FEISHU_ALLOWED_OPEN_IDS` or bound `ownerOpenId`) before executing `card.action.trigger` approvals/delivery acceptance or `/approve` `/reject` bot commands, logging unauthorized attempts to `security_audit`.
- Supports bot commands (`/bind`, `/status`, `/todos`, `/approve <id-prefix>`, `/reject <id-prefix>`) as well as an optional signed HTTP webhook (`POST /api/v1/channels/feishu/callback` requiring `FEISHU_ENCRYPT_KEY` or `FEISHU_VERIFICATION_TOKEN`).

## Measured Windows (`env='win32'`) Adapter Capability Matrix

| Harness | Version | Protocol | `fs_delegate` | `direct_disk_bypass` | `terminal_delegate` | `permission_req` | `session_load` | `session_resume` | Status |
| --- | --- | --- | :---: | :---: | :---: | :---: | :---: | :---: | --- |
| `dsh-acp` (`@deepseek-ai/dsh`) | `0.2.2-rc.5` | ACP stdio | `0` | **Yes** | `0` | **Yes** | `0` | `1` (declared) | Live E2E & Fork-Run verified (`5.6s`) |
| `codebuddy-acp` (`@tencent-ai/codebuddy-code`) | `2.189.0` | ACP stdio | **`1`** | **No** | `0` | **Yes** | **`1` (verified)** | `0` | Live E2E & Fork-Run verified (`hy4flash-free` / `deepseek-v4.1-flash`) |
| `deepseek-proposal` (`ProposalAdapter`) | `deepseek-flash` | HTTP Responses API | N/A (read-only) | **No** | N/A | N/A | `0` | `0` | Live E2E verified (`2.0s`) |

> Key Go/No-Go finding & active capability gate: `codebuddy-acp` delegates `fs/*` (`direct_disk_write_bypass=0`) and verifies `session/load` (`client-fenced` + `L1` native recovery), while `dsh-acp` bypasses `fs/*` (`fs_delegate=0`, `direct_disk_write_bypass=1`, `session_load=0`). `ControlPlane.executeRun` actively enforces `harness_capabilities` fail-closed before spawning external binaries: unmeasured harnesses and bypassing harnesses are blocked on `byte-review` and on `requireApproval` / `requireClientWriteFence` runs, and bypassing harnesses may only run `evidence-review` when explicitly opted in via `policy.allowDirectDiskWrite=true` (persisted and surfaced as `write_enforcement='worktree-only-unverified'`).

## Architecture

- `src/domain/`: Pure domain types, canonical sorted-key JSON SHA-256 digest, cross-platform resource key normalization (`realpath` + Win32 case folding), structured `CoreError`.
- `src/storage/`: Cross-platform SQLite `STRICT` + `WAL` + exclusive `storage-lock.sqlite` (28-table v4 schema with `direct_disk_write_bypass`, `token_source`, `write_enforcement`, and Eval Bench tables including `grading_claimed_at` CAS lease column), monotonic `resource_epochs` + `resource_locks` fencing manager, versioned `Project` / `Agent` / `Harness` registries with fail-closed `harness_capabilities` lookup, sanitized `security_audit`, transactional `events` + `outbox`, persistent `runtime_state`.
- `src/workspace/`: Hardened `git` executor, `GitLedger` (`worktree add`, `write-tree`, parented `commit-tree -p` checkpoints under `refs/agentos/ckpt/`, `.gitignore` `ignored_touched` detection, `merge-base --is-ancestor` vs strict equality base lineage checks, L2 `read-tree --reset -u` replay, read-only tree reads & detached-worktree grader checkouts with safe `linkDirs` NTFS junction teardown), and `scope-guard`.
- `src/runtime/`: Protocol-agnostic `RuntimeAdapter`, cross-platform `ProcessSupervisor` (Win32 `.cmd` shim & `taskkill /T /F` tree kill / POSIX process groups), `AcpAdapter` (JSON-RPC stdio + `fs/*`, `terminal/*`, `session/request_permission` bridge + explicit `provider-usage` vs `context-delta` token source tagging), shared online `capability-prober`, read-only HTTP `ProposalAdapter`, `FakeDeterministicAdapter`, in-process `RotatingFileLogger`, and `DaemonManager` (plus zero-dependency Win32 `scripts/agentos-tray.ps1`).
- `src/core/`: `SchedulingPolicy` (task-level routing override, experiment-group slot quota, approval suspension yielding global slot while retaining session/worktree lock, Proposal path intersection mutex), pure domain gates (`gates.ts`: fail-closed `evaluateCapabilityGate`, `evaluateTokenComparison` cross-source guard, `inferAcceptanceKind`), `DeliveryService` (`delivery-service.ts`: diff/patch/atomic `apply-branch`/Git HEAD skill reads), `RunExecutor` (`run-executor.ts`: run execution lifecycle with authoritative `provider-usage` precedence over `context-delta`, tool approval gating, proposal apply, graceful shutdown/abort), `WorktreeGcService` (`worktree-gc.ts`: configurable retention auto-GC & disk watermark observability), `EvalBenchService` (including `no_ignored_touched.allowPrefixes` build-cache exemptions), deterministic L1/L2 recovery, `CronScheduler`, and slimmed `ControlPlane` facade.
- `src/api/`, `src/channels/feishu/`, `src/cli/`, & `test/`: Authenticated `127.0.0.1` REST + Cookie/WebSocket server (`server.ts`, `realtime.ts`, fail-closed `static-assets.ts` allowlist, storage/GC endpoints, field-path Zod validation errors), zero-build modular ES Web Workbench UI (`src/api/public/app.js` + `js/**`), Feishu `pbbp2` Long Connection + Outbox approval channel, local CLI with verified daemon auto-proxy (`daemon`, `worktree`, `init-presets`, `harness probe`, `feishu`, `eval` / `eval cancel`), and 14 automated test suites (35 tests, including real `index.html` + modular `app.js` DOM assertions, live Windows detached daemon E2E, CLI auto-proxy, and Worktree GC).
