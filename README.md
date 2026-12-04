# agentos-core

Local-first Control Plane for editing and scheduling Agents and Harnesses (v0.1 foundation).

## Quick Start

```powershell
# Typecheck
& npm.cmd run typecheck

# Build & run all contract and E2E tests
& npm.cmd test

# Run Experiment B (Windows platform capability verification)
& npm.cmd run probe:win32

# Run Experiment A (ACP protocol capability probe -> emits SQL INSERT)
& npm.cmd run probe:acp -- --harness dsh-acp --cmd .tools\node_modules\.bin\dsh.cmd --args acp --env-refs DEEPSEEK_API_KEY --model deepseek-flash

# Run live E2E probes (requires .env with DEEPSEEK_API_KEY)
& npm.cmd run probe:proposal
& npm.cmd run probe:dsh
& npm.cmd run probe:fork

# Start local authenticated Control Plane + Web Workbench UI (127.0.0.1:8765)
& npm.cmd start -- --allow D:\AiSpace\Development
# Opens at: http://127.0.0.1:8765/#access=<one-time-token>
```

## Web Workbench UI (`src/api/public/`)

Zero-build, strict-CSP (`default-src 'self'; script-src 'self'; style-src 'self'`) local workbench served directly by `agentos-core` with `HttpOnly; SameSite=Strict` cookie login (`POST /api/v1/login`) and live WebSocket cursor sync (`/api/v1/ws`):

- **工作台 (Workbench)**: Create tasks (with auto-inferred `byte-review` / `evidence-review` and task-level Harness routing override), review colored unified diffs (`run_base..tree_sha`), verify `client-executed` vs `agent-claimed` trust evidence, see honest `worktree-only-unverified` bypass warnings when a harness skips client `fs/*` fencing, spot `.gitignore` `ignoredTouched` warnings, inspect C4 write-side timelines, fork from any Checkpoint, compare multi-Harness Fork-Run experiments (suppressing cross-source `provider-usage` vs `context-delta` token comparisons as `—`), download `.patch`, and atomically apply accepted snapshots to a new Git branch (`apply-branch`).
- **决策中心 (Decision Center)**: Review pending `proposal_write` and `tool_call` approvals showing both `kind` and `acceptance_kind`, highlighted `external-effect` warnings, live expiry countdowns, optional `feedback_tag`, and exact `subject_digest` verification.
- **Harness Studio**: Manage versioned Harnesses (with domestic presets for `dsh-acp`, `codebuddy-acp`, and `deepseek-proposal` referencing env var names only) and inspect the `harness_capabilities` matrix including `direct_disk_write_bypass` and explicit `unmeasured (fail-closed)` badges.
- **Agent Studio**: Create and version project-scoped Agents, preview and bind Git-committed Skills (`.agents/skills/<name>/SKILL.md` pinned by `blobSha`).
- **项目与定时 / 审计与状态**: Register authorized Git repos (optimistic-lock rename), manage Cron/Interval/Once schedules (`pause`/`resume`/`run`), and view runtime slots and `security_audit` denial logs.

## Measured Windows (`env='win32'`) Adapter Capability Matrix

| Harness | Version | Protocol | `fs_delegate` | `direct_disk_bypass` | `terminal_delegate` | `permission_req` | `session_load` | `session_resume` | Status |
| --- | --- | --- | :---: | :---: | :---: | :---: | :---: | :---: | --- |
| `dsh-acp` (`@deepseek-ai/dsh`) | `0.2.2-rc.5` | ACP stdio | `0` | **Yes** | `0` | **Yes** | `0` | `1` (declared) | Live E2E & Fork-Run verified (`5.6s`) |
| `codebuddy-acp` (`@tencent-ai/codebuddy-code`) | `2.189.0` | ACP stdio | **`1`** | **No** | `0` | **Yes** | **`1` (verified)** | `0` | Live E2E & Fork-Run verified (`hy4flash-free` / `deepseek-v4.1-flash`) |
| `deepseek-proposal` (`ProposalAdapter`) | `deepseek-flash` | HTTP Responses API | N/A (read-only) | **No** | N/A | N/A | `0` | `0` | Live E2E verified (`2.0s`) |

> Key Go/No-Go finding & active capability gate: `codebuddy-acp` delegates `fs/*` (`direct_disk_write_bypass=0`) and verifies `session/load` (`client-fenced` + `L1` native recovery), while `dsh-acp` bypasses `fs/*` (`fs_delegate=0`, `direct_disk_write_bypass=1`, `session_load=0`). `ControlPlane.executeRun` actively enforces `harness_capabilities` fail-closed before spawning external binaries: unmeasured harnesses and bypassing harnesses are blocked on `byte-review` and on `requireApproval` / `requireClientWriteFence` runs, and bypassing harnesses may only run `evidence-review` when explicitly opted in via `policy.allowDirectDiskWrite=true` (persisted and surfaced as `write_enforcement='worktree-only-unverified'`).

## Architecture

- `src/domain/`: Pure domain types, canonical sorted-key JSON SHA-256 digest, cross-platform resource key normalization (`realpath` + Win32 case folding), structured `CoreError`.
- `src/storage/`: Cross-platform SQLite `STRICT` + `WAL` + exclusive `storage-lock.sqlite` (24-table v2 schema with `direct_disk_write_bypass`, `token_source`, and `write_enforcement`), monotonic `resource_epochs` + `resource_locks` fencing manager, versioned `Project` / `Agent` / `Harness` registries with fail-closed `harness_capabilities` lookup, sanitized `security_audit`, transactional `events` + `outbox`, persistent `runtime_state`.
- `src/workspace/`: Hardened `git` executor, `GitLedger` (`worktree add`, `write-tree`, parented `commit-tree -p` checkpoints under `refs/agentos/ckpt/`, `.gitignore` `ignored_touched` detection, `merge-base --is-ancestor` vs strict equality base lineage checks, L2 `read-tree --reset -u` replay), and `scope-guard`.
- `src/runtime/`: Protocol-agnostic `RuntimeAdapter`, cross-platform `ProcessSupervisor` (Win32 `.cmd` shim & `taskkill /T /F` tree kill / POSIX process groups), `AcpAdapter` (JSON-RPC stdio + `fs/*`, `terminal/*`, `session/request_permission` bridge + explicit `provider-usage` vs `context-delta` token source tagging), read-only HTTP `ProposalAdapter`, and `FakeDeterministicAdapter`.
- `src/core/`: `SchedulingPolicy` (task-level routing override, experiment-group slot quota, approval suspension yielding global slot while retaining session/worktree lock, Proposal path intersection mutex), `evaluateCapabilityGate` fail-closed execution gate, `evaluateTokenComparison` cross-source guard, deterministic L1/L2 recovery, `CronScheduler`, and `ControlPlane`.
- `src/api/`, `src/cli/`, & `test/`: Authenticated `127.0.0.1` REST + Cookie/WebSocket server, zero-build Web Workbench UI, local CLI, and 9 automated test suites (including real `index.html` + `app.js` DOM assertions).
