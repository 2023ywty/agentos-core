# 真实环境实测剧本与问题复盘（Field Tests）

本目录记录了 `agentos-core` 在 Windows 11 真实环境（DeepSeek `dsh`、腾讯 `CodeBuddy`、DeepSeek HTTP `ProposalAdapter`、飞书长连接与真实开源 React + Vite 仓库）下的两轮端到端实测剧本，以及实测暴露的问题清单与修复闭环。

## 文档清单

| 序号 | 文件 | 说明 |
| --- | --- | --- |
| 01 | [01-round1-quickstart.md](01-round1-quickstart.md) | **第一次实测：2 分钟快速上手剧本**（常驻 Daemon + 托盘、一键国产预设与探针、飞书 `/bind`、`byte-review` 审批、Fork-Run 对比与 Worktree 水位） |
| 02 | [02-round2-advanced-playbook.md](02-round2-advanced-playbook.md) | **第二次实测（进阶版）：7 关全功能实测剧本**（Agent 版本化与 Git Skills 锁定、手机飞书审批与拒绝归因、双模型 Fork-Run 与时间旅行、真 `vite build` Eval Bench、定时任务、安全闸门压测、Worktree GC 后历史完好验证） |
| 03 | [03-round2-issues-and-fixes.md](03-round2-issues-and-fixes.md) | **第二次实测发现的问题与修复追踪**：完整记录在 `998878e` 实测期间暴露的 P0/P1/P2/P3 问题、根因定位与提交 `98aaa49` 中的修复状态对照 |
| 04 | [04-v2.0-dogfooding-playbook.md](04-v2.0-dogfooding-playbook.md) | **`v2.0.0` 现阶段全链路真机测试指南（推荐当前使用）**：围绕 5 个已探针 Harness（含 `dsh` `T1` 容器与 `antigravity-agy` `gemini-4-hydrogen · medium`）设计的 8 关渐进式剧本（`T0`/`T1`、异构盲审、`D9` 负向压测、Goals DAG + `artifact` 核查、Eval `repeat=3` + `dev/val`、`PolicyCompiler`、`backup v2` 恢复演练与观察打分表） |

## 实测闭环摘要

- **第一轮实测**暴露并推动修复了 3 个真实环境问题：CLI 自动代理三态判定（`084f944`）、Win32 下 `codebuddy` 探针临时目录 `EPERM`（`7afa681`）、无本地 `user.name` 仓库快照失败（`998878e`）。
- **第二轮（进阶版）实测**系统性挖掘出 13 项 P0/P1/P2 缺陷与 2 项可立刻落地的 P3 项（外溢工具审计、越界回归测试、活动空闲超时与超时文本留存、零变更空审批、`daemon restart --force` / `--port 0`、`warn-disk-mb` 步进校验、评估矩阵口径展示、飞书卡片成功日志、锁错误持锁者提示、Harness 软停用、`--file -` stdin 与磁盘双向静态资源测试），已于提交 `98aaa49` 统一收口并通过 14/14 测试套件（35/35 用例）。
