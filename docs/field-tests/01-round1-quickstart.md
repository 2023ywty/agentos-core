# AgentOS Core 第一次实测：快速上手剧本

> 目标：在已配置 `.env`（如 DeepSeek API / 可选飞书长连接）和 `.tools/`（如 `dsh` / `codebuddy`）的本地 Windows 环境上，按 4 个步骤在 2 分钟内跑通核心日常闭环。
>
> 如需从零环境安装，请先参考 [完整用户指南](../USER_GUIDE.md)。

---

### 第 1 步：启动常驻后台 + 系统托盘 + 自动打开 Workbench

打开一个 **PowerShell** 窗口（将 `<path-to-agentos-core>` 和 `D:\Projects` 替换为你本机的实际路径）：

```powershell
Set-Location D:\Projects\agentos-core
& npm.cmd run daemon:start -- --allow D:\Projects --tray --open
```

- 会无窗口后台启动控制面（默认 `http://127.0.0.1:8765`），右下角托盘出现 **AgentOS 图标**，并自动用浏览器打开已登录的 Web Workbench（URL 里的 `#access=` 会自动擦除）。
- 如果你还想操作其它盘符的代码仓库，多加一个 `--allow E:\YourRepos` 即可。

---

### 第 2 步：初始化三套国产预设并跑一次在线实测探针

在同一个 PowerShell 窗口直接运行（后台常驻开启时，CLI 会**自动代理**到 Daemon，不会锁库）：

```powershell
& npm.cmd run agentos -- init-presets --probe
```

等待约 35 秒，会自动注册并实测写入 3 个可用 Harness：
- `codebuddy-hy4-flash`（强文件围栏 + L1 原地续跑）
- `dsh-v41-flash`（快，支持 `evidence-review` 编码任务）
- `deepseek-proposal-flash`（纯 HTTP 只读提案，最适合 `byte-review` 高敏审批）

> 这一步也可以直接在浏览器 **Harness Studio** 页面点击「一键初始化国产预设」再逐个点「在线实测探针」。

---

### 第 3 步（可选，10 秒）：绑定飞书接收审批与通知

1. 在浏览器切到 **审计与状态**，确认飞书面板显示 `LongConn: connected`；
2. 打开手机或电脑飞书，直接**私聊你的机器人发送 `/bind`**；
3. 机器人回复绑定成功后，后续有待审批提案或任务完成，就会直接给你推交互卡片，点按钮即可远程批准。

---

### 第 4 步：在浏览器里体验完整日常闭环

1. **注册一个试玩项目**：点左侧 **项目与定时 → `+ 注册项目`**，填入你想试的本地 Git 仓库绝对路径（建议先选一个测试仓库或克隆副本；所有改动只在隔离 worktree 中发生，**绝不直接动你的 `main` 分支**）。
2. **体验高敏审批（`byte-review`）**：点 **工作台 → `+ 新建任务`**，Harness 选 `deepseek-proposal-flash`，验收级别选 `byte-review`，文件路径填 `README.md` 提个小修改 → 到 **决策中心**（或飞书卡片）点 **批准并继续** → 回到工作台看着色 Diff，点 **验收交付**，再试 **应用到新分支**（自动推一个隔离分支，源仓 `main` 零污染）。
3. **体验双模型并行对比（Fork-Run / Eval Bench）**：
   - 在任意任务详情页点 **Fork-Run 实验对比**，同时勾选 `dsh-v41-flash` 和 `codebuddy-hy4-flash` 看两者耗时、围栏状态和 Diff 差异；
   - 或切到 **评估基准** 建一套带 `tsc` / `node --test` 的回归集反复对比。
4. **看一眼磁盘水位**：切到 **审计与状态 → 存储与 Worktree 运维**，可以看到刚才产生的所有 worktree 占用大小，并可随时调整保留时长（默认 24 小时）或一键预览清理。

---

### 平时最常用的 5 条运维命令

```powershell
& npm.cmd run daemon:open                      # 随时重新打开已登录的浏览器工作台
& npm.cmd run daemon:status                    # 查看后台存活、飞书连接与活跃任务数
& npm.cmd run daemon:logs -- --follow          # 实时看日志
& npm.cmd run daemon:autostart -- enable       # 需要开机自动常驻时开启（免管理员权限）
& npm.cmd run daemon:stop                      # 体验完想关闭后台时优雅停机
```

更多进阶用法（自定义 Harness、Eval Bench 写法、Worktree GC 策略与排错）见 [docs/USER_GUIDE.md](../USER_GUIDE.md)。完成本轮后，可继续按 [第二次实测（进阶版）](02-round2-advanced-playbook.md) 压测 7 大深度能力。
