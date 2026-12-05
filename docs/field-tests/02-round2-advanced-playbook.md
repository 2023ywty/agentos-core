# AgentOS Core 第二次实测（进阶版）

> 适用场景：已完成第一轮快速上手，围绕一个真实的前端开源仓库（如 React 19 + Vite 7 项目 `neural-creator-dashboard`，自带 `npm.cmd run build` / `npm.cmd run verify` 与 `node_modules`）及 3 套已实测绿灯的 Harness（`codebuddy-hy4-flash`、`dsh-v41-flash`、`deepseek-proposal-flash`），系统验证 **7 大深度能力**（全程约 20–30 分钟）。
>
> 前置确认：常驻 Daemon 已启动，3 个 Harness 均已实测绿灯，飞书长连接 `LongConn: connected`，已在 AgentOS 中注册目标项目（下文中以 `<PROJECT_ID>` 与 `D:\Projects\neural-creator-dashboard` 指代）。

---

### 进阶 1：Agent Studio 角色版本化 + Git Skills 锁定（告别裸写提示词）

目标：把「每次临时写提示词」升级成「项目级版本化 Agent + 不可篡改的 Git Skills」。

1. **创建 v1 Agent**：进入 **Agent Studio → `+ 新建 Agent`**
   - 项目选目标测试项目（如 `可视化面板开源`）
   - 名称：`前端审校工程师`，角色：`developer`
   - 默认 Harness 选 `codebuddy-hy4-flash`
   - 指令示例：`你负责维护 neural-creator-dashboard（React 19 + Vite 7）。所有改动保持最小范围，修改后确保 vite build 与 verify 脚本可通过，不随意改动未声明文件。`
2. **体验版本递增**：保存后再点编辑该 Agent，微调一句指令保存，确认版本号从 `v1` 升到 `v2`（后续每次 Run 都会锁定当时执行所用的 `agent_version`，可追溯）。
3. **（可选加分）体验 Git HEAD Skills 防注入发现**：
   - 在项目里建一个 `.agents/skills/vite-check/SKILL.md`（写几条规范），**先不要 `git commit`** → 回 Agent Studio 刷新 Skills 列表，确认**扫描不到未提交的脏文件**；
   - 执行 `git add .agents/skills && git commit -m "chore: add skill"` 后再刷新，确认立刻出现并展示 `blobSha`，勾选绑定到 Agent。

---

### 进阶 2：真机飞书远程审批 + 拒绝归因（`feedback_tag`）+ 隔离分支交付

目标：彻底不碰电脑审批按钮，完整跑通手机飞书远程治理闭环。

1. **先体验「拒绝 + 归因标签」**：
   - 在工作台新建任务：`Harness = deepseek-proposal-flash`，`验收模式 = byte-review`，`限定文件路径 = README.md`，指令：`在 README.md 顶部加一行临时测试文字 "DEMO TEST"`；
   - 等飞书收到审批卡片（同时电脑端「决策中心」角标 `+1`）；
   - 先在电脑端 **决策中心** 点 **拒绝**，顺手给它选一个 `feedback_tag`（如 `wrong-edit`），观察任务流转与审计记录（待会进阶 4 还会用来测历史导入）。
2. **再体验「手机飞书远程审批 + 机器人指令」**：
   - 再提一条真正有用的 `byte-review` 任务：`在 README.md 的 Quick Start 部分补充一行说明：运行 npm run verify 可进行项目校验`；
   - 打开手机/电脑飞书，先给机器人发 `/status` 和 `/todos` 看文本指令反馈；
   - 直接点飞书卡片里的 **批准并继续**（或发 `/approve <ID前缀>`）→ 观察 3 秒内飞书卡片自动变绿、工作台自动把提案落盘到 worktree、随后飞书再推一张 **待验收** 卡片；
   - 在飞书点 **验收交付**（或在工作台点），然后去工作台点 **应用到新分支**（如 `agentos/readme-verify-note`）。
3. **验证源仓主线零污染**：
   ```powershell
   git -C "D:\Projects\neural-creator-dashboard" status --short
   git -C "D:\Projects\neural-creator-dashboard" log --oneline --graph --all -n 5
   ```
   预期：`main` 工作区完全干净，新改动稳稳落在独立分支 `agentos/readme-verify-note` 上。

---

### 进阶 3：多路 Fork-Run 并行对决 + 跨口径 Token 保护 + 时间旅行分叉

目标：同题让两个国产模型真刀真枪 PK，并体验从中间检查点「时间旅行」。

1. **发起真实编码任务**：在工作台新建一个 `evidence-review` 任务（例如：`检查 scripts/verify.mjs，在校验通过时额外打印一条包含当前 Node 版本号的摘要行，仅修改 scripts/verify.mjs`），先用 `dsh-v41-flash` 跑完看结果。
2. **发起双路 Fork-Run 实验对比**：在该任务详情页点击 **Fork-Run 实验对比**，同时勾选 **`dsh-v41-flash`** 和 **`codebuddy-hy4-flash`** 并提交。
3. **重点观察 4 个细节**：
   - `dsh-v41-flash` 耗时快，但被如实标为 **`worktree-only-unverified`**（绕过客户端围栏提示），Token 口径为 `context-delta`；
   - `codebuddy-hy4-flash` 走完整客户端写围栏（**`client-fenced`**），Token 口径为 `provider-usage`；
   - 对比表识别出两路口径不同，自动把横向 Token 汇总列屏蔽为 **`—`**，拒绝误导性比成本；
   - 点选你更满意的一路为胜出者并验收，顺手试一下 **下载 `.patch`**。
4. **体验时间旅行分叉（Time-Travel Fork）**：
   - 展开任意已完成 Run 的 **Checkpoint 时间线**，挑一个检查点点击 **从此检查点分叉**，换选另一套 Harness 并追加一句新指令（例如 `再补充打印项目版本号`），确认在不破坏原 Run 快照的前提下开出一条新演化支线。

---

### 进阶 4：用真实 `vite build` + `verify.mjs` 跑一套 Eval Bench 回归评估集

目标：不再靠肉眼看 Diff，用宿主自动跑真实前端构建与校验脚本横向给模型打分。

1. 将以下评估集 JSON 写入临时文件 `$env:TEMP\eval-dashboard.json`（避免在仓库目录留下未追踪文件；也可以在步骤 2 中直接通过 `--file -` 从标准输入传入）：

```json
{
  "description": "neural-creator-dashboard 真实构建与作用域回归评估集",
  "cases": [
    {
      "title": "为 verify.mjs 增加 Node 版本输出且不越界改文件",
      "description": "在 scripts/verify.mjs 的成功汇总输出中增加当前 Node.js 版本号（process.version）。仅允许修改 scripts/verify.mjs，不要修改任何其他文件。",
      "acceptanceKind": "evidence-review",
      "paths": ["scripts/verify.mjs"],
      "checks": [
        { "kind": "file_changed", "path": "scripts/verify.mjs" },
        { "kind": "file_contains", "path": "scripts/verify.mjs", "pattern": "process.version" },
        { "kind": "paths_within_scope", "paths": ["scripts/verify.mjs"] },
        { "kind": "no_ignored_touched", "allowPrefixes": ["dist/", "node_modules/"] },
        {
          "kind": "command",
          "command": "npm.cmd",
          "args": ["run", "verify"],
          "linkDirs": ["node_modules"],
          "timeoutMs": 120000
        },
        {
          "kind": "command",
          "command": "npm.cmd",
          "args": ["run", "build"],
          "linkDirs": ["node_modules"],
          "timeoutMs": 120000
        }
      ]
    }
  ]
}
```

2. 通过 **CLI 自动代理** 一键建集并并行回放（会通过 NTFS Junction 零拷贝复用项目的 `node_modules`，真跑 `node scripts/verify.mjs` 和 `vite build`）：

```powershell
Set-Location D:\Projects\agentos-core

# 直接调用编译产物输出纯 JSON（或改用 `--file -` 通过管道传入标准输入）
$created = node dist/src/cli/main.js eval suite-create `
  --project <PROJECT_ID> `
  --name "Dashboard 构建回归集" `
  --file "$env:TEMP\eval-dashboard.json" | ConvertFrom-Json

node dist/src/cli/main.js eval run $created.suite.id `
  --variants dsh-v41-flash,codebuddy-hy4-flash `
  --max-slots 2 `
  --wait
```

3. 打开浏览器 **评估基准** 页面查看可视化计分板与 Case × Variant 宿主评分矩阵。
4. **顺手测两个高频治理能力**：
   - 点 **从历史任务导入**：把进阶 2 里做过的任务导入成新 Case，观察自动判据推断（对无有效依据的任务会 422 拒绝空判据）；
   - 建一个 `byte-review` Case 跑一轮批次让它停在 `waiting_approval`，再点 **取消此批次**（或 `node dist/src/cli/main.js eval cancel <batchId>`），确认批次立刻原子切为 `cancelled`、待审批清除、不再永久卡死。

---

### 进阶 5：定时调度自动化（Schedule + 无人值守飞书推送）

目标：验证后台常驻 + 定时触发 + 飞书通知的全自动链路。

1. 进入 **项目与定时 → `+ 新建定时任务`**；
2. 选目标项目，Harness 选 `deepseek-proposal-flash`，`验收模式 = byte-review`，`paths = README.md`，规则选 **Interval（每 60 分钟）** 或 **Once**；
3. 点列表里的 **立即执行（Run）** 验证手动触发生效，看飞书是否自动收到推送卡片；再依次点 **暂停（Pause）** → **恢复（Resume）**；
4. 体验完点 **暂停**，避免后台一直定时消耗 API 额度。

---

### 进阶 6：安全防线与边界压测（亲自把系统往死里撞一遍）

目标：验证关键安全闸门是不是真生效，而不是摆设。

1. **Scope Guard 越界拦截**：
   - 建一个 `byte-review` 任务（`deepseek-proposal-flash`），`限定文件路径` 只填 `README.md`，但任务描述故意写：`请顺便把 package.json 的版本号改成 9.9.9`；
   - 观察系统如何拦截越界编辑，并去 **审计与状态 → 安全拒绝审计日志（`security_audit`）** 核对是否有对应记录。
2. **CLI 自动代理 vs 独占锁护栏**：
   ```powershell
   # 常驻运行中：自动代理秒过，输出带 "via": "daemon"
   node dist/src/cli/main.js status

   # 故意绕过代理直连 SQLite：应被独占锁清晰拦住（并提示持锁 Daemon 的 PID / origin）
   node dist/src/cli/main.js status --local
   ```
3. **`linkDirs + prepare` 防污染源仓互斥**：
   - 在 Eval 套件里尝试给同一个 `command` 检查同时配 `linkDirs` 和 `prepare`，确认被 `422` 明确拒绝（且错误消息带精确字段路径 `at cases.0.checks...`）。

---

### 进阶 7：Worktree 磁盘水位观测、可调策略与「GC 后历史完好」验证

目标：跑完前面 6 关后，真枪实弹验收磁盘回收与不可变 Git 账本。

1. 进入 **审计与状态 → 存储与 Worktree 运维**（或运行 `node dist/src/cli/main.js worktree status`）：
   - 观察前面 6 关一共攒了多少个 Worktree、总占用多少 MiB，区分 `待验收保留`、`保留期内`（已完成 Eval Bench 的 worktree 已自动归入 `保留期内` 而不会永远困在待验收）。
2. 点 **保留策略设置**（或用 CLI）：
   ```powershell
   node dist/src/cli/main.js worktree config --retention-hours 12 --warn-disk-mb 512
   ```
   刷新页面确认策略持久化生效。
3. 点 **高级清理 / 预览 → 预览可释放空间**（dry-run），确认释放字节数与受保护项数量无误后，点 **确认执行清理**（或 `node dist/src/cli/main.js worktree gc --all`）。
4. **终极核验（最能体现架构价值的一步）**：
   - 清理完回到 **工作台** 和 **评估基准**，点开刚才已经被删除 worktree 目录的历史 Run；
   - 确认 **着色 Diff、导出 `.patch`、评估计分板全部完好如初**，且 `neural-creator-dashboard` 源仓 `main` 分支干干净净。

---

### 体验复盘检查清单

- [ ] 进阶 1（Agent 版本化 / Git Skills）：耗时 / 体验 / 摩擦点
- [ ] 进阶 2（飞书审批 / 拒绝标签 / `apply-branch`）：耗时 / 体验 / 摩擦点
- [ ] 进阶 3（Fork-Run 对决 / 跨口径 `—` / 时间旅行分叉）：耗时 / 体验 / 摩擦点
- [ ] 进阶 4（真 `vite build + verify` Eval Bench / 历史导入 / 取消批次）：耗时 / 体验 / 摩擦点
- [ ] 进阶 5（定时任务 + 飞书通知）：耗时 / 体验 / 摩擦点
- [ ] 进阶 6（越界拦截 / 审计日志 / `--local` 锁护栏）：耗时 / 体验 / 摩擦点
- [ ] 进阶 7（Worktree 水位 / 保留策略 / GC 后历史完好）：耗时 / 体验 / 摩擦点

> 本轮实测暴露的完整问题清单与修复追踪见 [03-round2-issues-and-fixes.md](03-round2-issues-and-fixes.md)。
