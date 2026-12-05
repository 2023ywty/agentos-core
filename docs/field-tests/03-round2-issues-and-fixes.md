# AgentOS Core 实测发现的问题与修复追踪

> 来源：[第二次实测（进阶版）](02-round2-advanced-playbook.md) 1–7 关 + 三轮定向探针
> 发现基线：Windows 11（`win32`）/ Windows 常驻 Daemon / `agentos-core @ 998878e`
> 修复收口：`agentos-core @ 98aaa49`（全部 P0、P1 `1-1`–`1-3`、全部 P2 及 2 项 P3 已修复并通过 14/14 测试套件、35/35 自动化用例）

> [!NOTE]
> **修复进度总览（已同步至 `98aaa49`）**
>
> 本文保留了实测基线 `998878e` 时的原始现象、源码行号定位与根因分析，并在每条记录中同步了提交 `98aaa49` 的修复状态：
> - **P0（0-1 ~ 0-4）**：4/4 **已修**
> - **P1（1-1 ~ 1-4）**：3/4 **已修**（`1-4` 仅属状态文件冗余，保持低优先暂留）
> - **P2（2-1 ~ 2-6）**：6/6 **已修**
> - **P3 结构债**：2 项（静态白名单磁盘双向扫描、`warnDiskMb` 默认降为 512 MiB）**已修**；4 项（大文件拆分与 `workbench-ui.test.ts` 扩充）留待后续重构轮次。

---

## P0 安全闸门：会让人误以为「已经保护了」

### 0-1 `externalEffectDefault: 'ask'` 对自主执行 harness 是死配置

- **现象**：`dsh-v41-flash` 跑任务时三次外部访问（`Invoke-WebRequest`、`web_fetch`、`curl.exe` 抓 upstream README），全部放行，`approvals` 表 0 行。
- **根因**：`classifyEffectClass` 分类是对的（都标了 `external-effect`），但审批门只挂在 `session/request_permission` 回调上（`src/runtime/acp-adapter.ts:221` 附近）。`dsh` 是自主执行型（`direct_disk_write_bypass=1`），**从不发这个回调**，于是策略字段被跳过。
- **对比**：`terminal/create` 那条线（`acp-adapter.ts:347`）有拦截分支，`tool_call` 通知线（`acp-adapter.ts:502-509`）只记录不拦。
- **修法**：在 `tool_call` 路径上按 `policy.externalEffectDefault === 'ask'` 写 `security_audit.denied('runtime', 'tool_call', 'external_effect_denied', { runId })`，并中止未授权外溢调用；不能静默放行。
- **状态**：**已修（`98aaa49`）** — `AcpAdapter` 在 `tool_call` 通知上按 `externalEffectDefault` 写入 `security_audit` 拒绝审计并中止未经许可的自主外溢工具调用，且在 `test/acp-bridge.test.ts` 补齐回归测试。

### 0-2 byte-review 越界拦截没有回归测试，真机也测不到

- **现象**：`test/acp-bridge.test.ts:163` 用例名写着 “enforcing hard allowlist”，实际只断言「合规 edit 落进 `proposedEdits`」+「磁盘未被改」，**一条越界断言都没有**。
- **真机也测不到**：用 `deepseek-proposal-flash`（paths 只填 `README.md`）两次要求改 `package.json`，模型两次自我审查拒绝（「package.json 不在允许修改的路径列表」），run 停在 `waiting_approval` 且 `edits=[]`。拦截是模型自律，不是系统。
- **注入响应后确认闸是好的**：本地 mock 返回 `edits:[{path:'package.json'}]` → `422 / denial=file_scope / Path outside Proposal hard allowlist: package.json`，`README` 未变、`package.json` 未生成、事件只到 `started,usage`。负对照 `./README.md` 正常产出 proposal 且磁盘不变。
- **拦截点在 `src/runtime/proposal-adapter.ts:196`**，比 `run-executor.ts:579` 更早——越界 edits 出不了 adapter。
- **修法**：给上面那个用例补一段越界分支：mock 返回 `package.json`，断言 `rejects` 且 `err.denial === 'file_scope'`。
- **状态**：**已修（`98aaa49`）** — `test/acp-bridge.test.ts` 已补齐越界修改 `package.json` 断言（验证 `422 / denial=file_scope` 与零磁盘写入）。

### 0-3 墙钟硬预算 ≠ 空闲超时，同规模任务随机生死

- **现象**：同一任务第一次 87.4 秒被杀（`ACP execution timed out after 90000ms`），第二次 85.1 秒自然结束。**差 1.2 秒。**
- **根因**：`acp-adapter.ts:203` 的 `setTimeout` 从 spawn 起算，是**整轮墙钟预算**，不是单步、也不是空闲超时。事件时间线里 agent 自己申请了 `wait_agent timeout_ms=120000`，而当时只剩 33 秒——子 agent 耗时不可预测 × 外层定死预算 = 结构性风险。
- **修法**：改成「最长 event 间隔超过 N 秒才算死」+ 总上限兜底。本次实测最长间隔仅 2.7 秒，判据很清楚。
- **状态**：**已修（`98aaa49`）** — `AcpAdapter` 改为活动空闲超时（`idleTimeoutMs`，有事件即重置、等待人工审批期间暂停计时）+ 墙钟总上限（`timeoutMs` 兜底），预设默认总上限同步放宽至 300s。

### 0-4 超时被杀时已产出的文本全部丢弃

- **现象**：第一次超时那次，agent 其实已经定位到 README 第 42 行的中文标点问题，但 `textChunks` 全丢，只留一句错误。
- **根因**：`acp-adapter.ts:658` 的 `summary` 只在 `session/prompt` 成功返回后拼接；超时走 `failAll` → reject → 整段 throw，`textChunks`（`:155` 声明）跟着没了。
- **影响**：90 秒的产出零留存，重跑一遍等于白烧 API。
- **修法**：在超时/失败路径把已累积的 `textChunks` 落为 `partialSummary`，写入错误上下文/摘要保留。
- **状态**：**已修（`98aaa49`）** — `AcpAdapter` 与 `RunExecutor` 在超时或异常中断时保留已收集的 `partialSummary` 并持久化留存。

---

## P1 状态与交付语义：会让「看见的」和「实际」不一致

### 1-1 零变更的 run 仍然进 `waiting_approval`，会造出空审批

- **现象**：进阶 6 连做两次，模型明确回「没有可提交的文件变更」，run 仍停在 `waiting_approval`，审批列表多一条空提案，需手动 `POST /api/v1/runs/:id/stop` 收掉（state 变 `cancelled`）。纯读任务（进阶 3 的巡检）也一样。
- **连带**：`result_tree_sha == base tree` 时 UI 仍显示「快照：xxxx」，验收页 diff 为空；`delivery-service.ts:197` 的 `applyRunToBranch` 不判零变更，会建一个空 diff 的 commit。
- **修法**：`run-executor.ts:576` 进审批分支前先判 `edits.length === 0`，直接跳过空审批；`applyRunToBranch` 前判零变更直接返回 `422`。
- **状态**：**已修（`98aaa49`）** — `RunExecutor` 对零变更提案不再创建空 `waiting_approval` 审批，`DeliveryService.applyRunToBranch` 检测到零变更文件时拒绝创建空提交（`422`）。

### 1-2 `daemon restart` 遇到 409 会停在半路

- **现象**：daemon 的 PID 活着但 `/health` 的 `instanceId` 对不上时，`stop()` 抛 `409 Refusing to terminate PID …`（`src/runtime/daemon.ts:526-532`）。`restart` 直线调用 `stop` 再 `start` 时无法透传 `--force`。
- **修法**：`restart` 支持 `--force` 选项透传给 `stop()`，避免遇到 409 时无法单步恢复。
- **状态**：**已修（`98aaa49`）** — CLI `daemon restart` 与 `DaemonManager.restart` 新增 `--force` 支持。

### 1-3 `--port 0` 会被写进 `daemon-config.json`

- **现象**：用 `daemon start --port 0`（让系统分配）启动后，配置文件里存的是 `0`；下次登录自启读到 `0`，端口漂移，CLI 自动代理找不到。
- **修法**：启动成功后把**实际监听端口**回写配置，而不是回写入参 `0`。
- **状态**：**已修（`98aaa49`）** — `DaemonManager.start` 在验证健康后，当 `merged.port === 0` 且 `state.port > 0` 时将实际监听端口回写 `daemon-config.json`。

### 1-4 状态文件里的 `stalePidMismatch` 不会自我清理

- **现象**：PID 活着但 health 不匹配时，`getStatus` 返回 `running:false, stalePidMismatch:true`（`daemon.ts:336-348`），但 `daemon-state.json` 不动，于是每次查询都要重新走一遍 health 探测。
- **备注**：CLI 侧的三态（`084f944`）已经能区分「活着但没就绪」和「没在跑」，**这一条只是状态文件冗余，不是功能错误**。
- **状态**：**暂留（低优先）**。

---

## P2 交互与可观测性

### 2-1 `warn-disk-mb` 填 1024 被判无效，提示「最接近 1025」

- **复现**：审计与状态 → 存储与 Worktree 运维 → 保留策略设置 → 告警阈值填 `1024` → 提交，浏览器提示「请输入有效值，最接近的两个有效值是 961 和 1025」。
- **根因**：`src/api/public/js/views/audit.js:374` 同时写了 `min='1'` 和 `step='64'`。HTML number input 的合法值序列是 `min + n × step`，即 **1、65、129 … 1025**，**1024 本身不在序列里**。而后端默认值恰好是 1024（`worktree-gc.ts:30`），所以面板一打开就是 `stepMismatch` 状态。
- **修法**：前端改为 `step='1'`，与后端范围（`1–1048576`）保持一致。
- **状态**：**已修（`98aaa49`）** — `src/api/public/js/views/audit.js` 已改为 `step="1"`，且 `DEFAULT_WORKTREE_GC_CONFIG.warnDiskMb` 同步调低至 `512`。

### 2-2 评估矩阵不显示口径字段

- **现象**：API 已返回 `tokenIn / tokenOut / tokenSource / writeEnforcement`，但 Case × Variant 矩阵单元格只渲染 `gradeBadge + n/m + 耗时 + 查看Diff`（`src/api/public/js/views/evals.js:301-322`），只有 scoreboard 有。
- **影响**：想在同一行看出「谁绕了写围栏」「谁的口径是 `context-delta`」，得逐个点开。
- **修法**：单元格加两行元数据标签（`tokenSource` 与 `writeEnforcement`）。
- **状态**：**已修（`98aaa49`）** — `src/api/public/js/views/evals.js` 矩阵单元格已直接展示 `tokenSource` 与 `writeEnforcement` 状态。

### 2-3 飞书卡片审批成功路径零日志

- **现象**：`handleCardAction`（`src/channels/feishu/service.ts:461`）成功分支不打日志，点完卡片只能靠卡片颜色变化判断；出问题（重复点击、CAS 失败）时查不到痕迹。
- **修法**：成功 / 幂等跳过 / 校验失败三条分支各补一行结构化 `console.info`，带 `approvalId` 前 8 位与结果。
- **状态**：**已修（`98aaa49`）** — `src/channels/feishu/service.ts` 已补充结构化卡片回调日志。

### 2-4 `--local` 的锁错误不告诉你是谁占着

- **现象**：`status --local` 输出 `Data directory is already locked by another AgentOS instance`，exit 1（fail-closed 正确），但不含持锁 PID 或 origin。
- **修法**：从 `daemon-state.json` 读 `pid`/`origin` 附在后面，并提示跑 `daemon status` 或省略 `--local` 自动代理。
- **状态**：**已修（`98aaa49`）** — `src/storage/database.ts` 在锁冲突报错中自动附加 `daemon-state.json` 的 `pid`、`origin` 与排查提示。

### 2-5 harness 只能建和改，不能删

- **现象**：`POST /api/v1/harnesses` 有 create / update（带 version 乐观锁），**没有 DELETE**。实测中想临时挂一个 mock harness 做越界验证，发现删不掉，只能覆盖现有记录再改回。
- **修法**：加 `DELETE /api/v1/harnesses/:id`（软停用 `enabled=0`）并在 UI 提供启用/停用操作。
- **状态**：**已修（`98aaa49`）** — 新增 `DELETE /api/v1/harnesses/:id` 软停用端点，并在 Harness Studio 增加启用/停用按钮；同时顺手补齐了定时任务弹窗的 `acceptanceKind`/`paths` 配置项与新建任务弹窗的 Capability Gate 提示。

### 2-6 实测会在仓库里留下未追踪文件

- **现象**：进阶 4 按要求在仓库目录建的 `eval-dashboard.json` 会一直挂在 `git status` 里。
- **修法**：剧本改成写到临时目录（`--file "$env:TEMP\eval-dashboard.json"`），并在 CLI 里支持 `--file -` 读 stdin。
- **状态**：**已修（`98aaa49`）** — `src/cli/main.ts` 的 `eval suite-create` 已支持 `--file -` 从标准输入读取，且 [02-round2-advanced-playbook.md](02-round2-advanced-playbook.md) 已改为写入 `$env:TEMP`。

---

## P3 结构债（不影响当下正确性）

| 项 | 现状与进展 | 状态 |
|---|---|---|
| `src/core/eval-bench.ts` | 约 1,059 行，后端单文件偏大 | 待后续拆分 |
| `src/api/public/style.css` | 约 1,167 行，前端单样式文件偏大 | 待后续拆分 |
| `src/core/worktree-gc.ts` | 约 841 行，core 层体量较大 | 待后续拆分 |
| 静态模块白名单测试 | 原先遍历 `STATIC_JS_MODULES` 常量本身，属自我指涉；新增文件不会被发现 | **已修（`98aaa49`）** — `test/workbench-api.test.ts` 已改为扫磁盘 `js/` 目录 + 双向差集断言 |
| `test/workbench-ui.test.ts` | 仍只有 1 个 `it()`；手动跑通的 7 视图渲染探针尚未全部固化进自动化测试 | 待后续扩充 |
| worktree 默认告警阈值 | 实测期间积到 13 个 / 118 MiB，建议把默认告警阈值从 1024 MiB 调低到 512 MiB | **已修（`98aaa49`）** — `DEFAULT_WORKTREE_GC_CONFIG.warnDiskMb` 已下调至 `512` |

---

## 更早一轮已修（供对照，不用再查）

- `084f944` CLI 自动代理三态化：区分「daemon 活着但未就绪」与「未运行」。
- `7afa681` `win32` 下 `killProcessTree` 等待子进程真正退出 + 重试清理，修复 `codebuddy` 探针 `EPERM` 失败。
- `998878e` `GitLedger.captureSnapshot` 显式传入 `commit-tree` 作者身份，未配置本地 `user.name` 的仓库也能正常打快照。
- 更早（`0fe8898` 等）：`paths_within_scope` 改用永不抛的 `normalizeObservedRepoPath` + 逐 check `try/catch`（修复单个 `.pem` 文件导致整批 `422` 永久 pending）；租约 120s + 15s 心跳 + 每 check 续租；`linkDirs + prepare` 同时出现直接 `422`；`cancelBatch` 改单事务 CAS，不再永久卡 `waiting_approval`。

## 不属于代码的问题（外部平台配置）

- 飞书点「确认验收快照」提示「该应用尚未配置卡片回调」：需要在飞书开放平台**订阅 `card.action.trigger`**，并**创建版本发布**（订阅页在应用详情底部「已订阅的回调」）。
- 飞书回调页若只看到三个旧选项，通常是因为当前应用版本偏旧；发布新版本后回调列表才会补齐。
