# 架构碰撞与数据契约设计（Design RFCs）

本目录完整沉淀了 `agentos-core` 立项初期围绕**「以 Agent 与 Harness 的编辑和调度为核心的本地优先 AgentOS」**展开的多轮架构碰撞、交叉核实与最终施工契约。

> [!TIP]
> 如果你只想快速了解当前代码库所依据的**最终权威架构与数据契约**，直接阅读 [**07-architecture-contract-final.md**](07-architecture-contract-final.md) 即可。

## 文档演进脉络

| 序号 | 文件 | 阶段与核心内容 |
| --- | --- | --- |
| 01 | [01-workbuddy-round1.md](01-workbuddy-round1.md) | **第 1 轮（WorkBuddy）**：区分「绑定式 vs 路由式」调度，提出「选契约、不选基座；借鉴 2.0 约束，不 fork 上游分支」 |
| 02 | [02-antigravity-round1.md](02-antigravity-round1.md) | **第 1 轮（Antigravity）**：三条路线对比，提出引入开源 Harness 与 ACP/MCP 标准协议 + `git worktree` 替代全量 clone |
| 03 | [03-workbuddy-round2.md](03-workbuddy-round2.md) | **第 2 轮（WorkBuddy 复核）**：逐行核验源码后采纳 ACP + Worktree，补充「调度是 Policy 问题」「不能靠文档假设安全边界」 |
| 04 | [04-antigravity-round2.md](04-antigravity-round2.md) | **第 2 轮（Antigravity 源码复核）**：源码复核后修正判断——单机阶段拒绝引入 Temporal/Restate，坚持自研 SQLite 调度 + 接入开源 Harness |
| 05 | [05-initial-consensus-v1.md](05-initial-consensus-v1.md) | **初步共识（施工版 v1 / v1.1）**：冻结四条主干决策，补充列级修订批注（S1–S6）与初版 SQLite DDL 附录 |
| 06 | [06-consensus-draft.md](06-consensus-draft.md) | **共识碰撞终稿（v1.2）**：落地 Tree 快照账本、围栏锁、审批票据过期约束，并提出 C1–C6 产品升维路线批注 |
| 07 | [07-architecture-contract-final.md](07-architecture-contract-final.md) | **架构与数据契约定稿（v2.0 权威蓝图）**：经 SQLite/Git 实测复核后定稿——拆分 `approval_base` / `run_base`、带父侧链 checkpoint、`experiment_groups`、`harness_capabilities.env` 与可执行路线图 |

## 设计结论与当前实现对照

定稿（`07`）中的核心约束及 `v2.0` 架构升级已落地在 `agentos-core` `v2.0.0` 代码中：

- **SQLite `STRICT` Schema `v203`（36 表）+ `WAL` + 围栏锁 + `.blobs/` 外置归档 + `backup v2`**：`src/storage/`
- **Git Worktree + 带父侧链 Checkpoint（`refs/agentos/ckpt/`）+ `.gitignore` 越界可见化**：`src/workspace/`
- **`SandboxProvider` SPI（`T0` Worktree / `T1` Docker & WSL2 + `safe-tar` 同步 + Verifier `--network none`）**：`src/sandbox/`
- **协议无关 `RuntimeAdapter`（`AcpAdapter` + `ProposalAdapter` + `FakeDeterministicAdapter`）+ 在线实测能力表 `harness_capabilities`**：`src/runtime/`
- **诚实 `green` 门禁 + Tier 2 异构盲审 + 不可变 `run_adjudications`、多 Agent 目标团队 DAG / Reduce（`goals/` 14 模块）、Eval Bench（`repeat=1..5` + `dev/val`）、`PolicyCompiler`（`policy-compiler/` 4 模块）、Worktree 自动 GC**：`src/core/`
