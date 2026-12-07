# AgentOS Core 文档中心

欢迎查阅 `agentos-core`（**`v2.0.0`**）文档。按你的使用目的选择入口：

## 1. 上手与日常运维

- [**完整中文使用说明（USER_GUIDE.md）**](USER_GUIDE.md)：从零环境安装、内置 4 套预设与自定义 ACP CLI 接入（含 **Antigravity `agy acp`** / Codex / Claude Code / Gemini CLI / OpenCode）、**T1 Docker / WSL2 沙箱构建**、Windows 常驻与托盘、Web Workbench **9 大工作区**、Eval Bench 多次重复回放（`repeat=1..5` + `dev/val`）、**PolicyCompiler 制度编译器**、飞书长连接远程审批、`.blobs/` 与 `backup v2` 在线备份、Worktree 自动 GC 到安全边界与 FAQ。

## 2. 架构碰撞与数据契约（[`docs/design/`](design/README.md)）

记录项目从立项辩论到施工契约的完整演进过程（历史归档）：

- [**架构与数据契约定稿（权威蓝图）**](design/07-architecture-contract-final.md) — 双模式分叉、`approval_base` / `run_base`、带父侧链 checkpoint、`harness_capabilities`、SQLite `STRICT` Schema 与 C1–C6 演进路线。
- [**完整演进索引（design/README.md）**](design/README.md) — 包含两轮方案碰撞（`01`–`04`）、施工版初步共识（`05`）与 v1.2 终稿（`06`）。

## 3. 真实环境实测与问题复盘（[`docs/field-tests/`](field-tests/README.md)）

记录在 Windows 11 真实多 Harness + 飞书长连接 + 开源仓库环境下的实测剧本与缺陷闭环：

- [**`v2.0.0` 现阶段全链路真机测试指南（推荐）**](field-tests/04-v2.0-dogfooding-playbook.md) — 8 关渐进式 Dogfooding 剧本（`T0`/`T1` Docker、异构盲审、`D9` 拦截、`agy` 规划 + Reduce、Eval `repeat`、`PolicyCompiler`、`backup v2` 与观察记录表）
- [**第一次实测：2 分钟快速上手剧本**](field-tests/01-round1-quickstart.md)
- [**第二次实测（进阶版）：7 关全功能实测剧本**](field-tests/02-round2-advanced-playbook.md)
- [**实测发现的问题与修复追踪**](field-tests/03-round2-issues-and-fixes.md)（历史实测记录，已同步至 `98aaa49` 修复状态）
