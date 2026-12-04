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

# Start local authenticated Control Plane server (127.0.0.1:8765)
& npm.cmd start -- --allow D:\AiSpace\Development
```

## Measured Windows (`env='win32'`) Adapter Capability Matrix

| Harness | Version | Protocol | `fs_delegate` | `direct_disk_bypass` | `terminal_delegate` | `permission_req` | `session_load` | `session_resume` | Status |
| --- | --- | --- | :---: | :---: | :---: | :---: | :---: | :---: | --- |
| `dsh-acp` (`@deepseek-ai/dsh`) | `0.2.2-rc.5` | ACP stdio | `0` | **Yes** | `0` | **Yes** | `0` | `1` (declared) | Live E2E & Fork-Run verified (`5.6s`) |
| `codebuddy-acp` (`@tencent-ai/codebuddy-code`) | `2.189.0` | ACP stdio | **`1`** | **No** | `0` | **Yes** | **`1` (verified)** | `0` | Live E2E & Fork-Run verified (`hy4flash-free` / `deepseek-v4.1-flash`) |
| `deepseek-proposal` (`ProposalAdapter`) | `deepseek-flash` | HTTP Responses API | N/A (read-only) | **No** | N/A | N/A | `0` | `0` | Live E2E verified (`2.0s`) |

> Key Go/No-Go finding: `codebuddy-acp` delegates `fs/*` and verifies `session/load` (`L1` native recovery + client-fenced writes), while `dsh-acp` bypasses `fs/*` delegation (`fs_delegate=0`, `session_load=0`) and automatically falls back via `harness_capabilities` to `L2` checkpoint replay and the dedicated read-only `ProposalAdapter` for strict `byte-review` tasks.

## Architecture

- `src/domain/`: Pure domain types, canonical sorted-key JSON SHA-256 digest, cross-platform resource key normalization (`realpath` + Win32 case folding), structured `CoreError`.
- `src/storage/`: Cross-platform SQLite `STRICT` + `WAL` + exclusive `storage-lock.sqlite` (24-table v1 schema), monotonic `resource_epochs` + `resource_locks` fencing manager, versioned `Project` / `Agent` / `Harness` registries with fail-closed `harness_capabilities` lookup, sanitized `security_audit`, transactional `events` + `outbox`, persistent `runtime_state`.
- `src/workspace/`: Hardened `git` executor, `GitLedger` (`worktree add`, `write-tree`, parented `commit-tree -p` checkpoints under `refs/agentos/ckpt/`, `.gitignore` `ignored_touched` detection, `merge-base --is-ancestor` vs strict equality base lineage checks, L2 `read-tree --reset -u` replay), and `scope-guard`.
- `src/runtime/`: Protocol-agnostic `RuntimeAdapter`, cross-platform `ProcessSupervisor` (Win32 `.cmd` shim & `taskkill /T /F` tree kill / POSIX process groups), `AcpAdapter` (JSON-RPC stdio + `fs/*`, `terminal/*`, `session/request_permission` bridge), read-only HTTP `ProposalAdapter`, and `FakeDeterministicAdapter`.
- `src/core/`: `SchedulingPolicy` (task-level routing override, experiment-group slot quota, approval suspension yielding global slot while retaining session/worktree lock, Proposal path intersection mutex), deterministic L1/L2 recovery, `CronScheduler`, and `ControlPlane`.
- `src/api/` & `src/cli/`: Authenticated `127.0.0.1` REST + backpressure-guarded WebSocket server and local CLI.
