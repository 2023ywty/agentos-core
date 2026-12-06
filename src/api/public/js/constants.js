// Static constants for AgentOS Core Web Workbench UI.

export const DOC_EXTS = new Set(['.docx', '.doc', '.md', '.txt', '.tex', '.pdf', '.rtf', '.xlsx', '.pptx']);

export const VIEW_META = {
  workbench: {
    title: '工作台',
    subtitle: '按任务审阅交付 Diff、宿主实证时间线、Checkpoint 分叉与多 Harness 对比实验',
  },
  goals: {
    title: '目标团队',
    subtitle: '由 Commander 按语义拆解高层目标为有向无环图（DAG），经人工微调批准后复用工作树与真值门并发协作执行',
  },
  decisions: {
    title: '决策中心',
    subtitle: '统一处理待审批写入提案与外部副作用工具调用，所有审批强制携带 acceptance_kind 与摘要校验',
  },
  harnesses: {
    title: 'Harness Studio',
    subtitle: '版本化管理本地与远程执行内核，并核验各平台实测能力矩阵（缺失即 fail-closed）',
  },
  agents: {
    title: 'Agent Studio',
    subtitle: '管理项目作用域内的版本化 Agent 角色、指令、默认 Harness 与 Git 仓库 Skills',
  },
  projects: {
    title: '项目与定时',
    subtitle: '管理授权 Git 工作区及 Cron / 周期 / 单次定时触发规则',
  },
  evals: {
    title: '评估基准（Eval Bench）',
    subtitle: '沉淀回归任务集（dev/val 防泄漏），支持 repeat=N 抗波动回放、pass-all@N / 翻转率 / 错误矩阵与同指纹 A/B 对比',
  },
  policies: {
    title: '制度编译器（PolicyCompiler）',
    subtitle: '从打回/失败原始 .blobs/ 轨迹起草 P1–P4 规则，经单变量反事实复现与分层 4-SHA 人工门禁激活，自动代谢误报与陈旧规则',
  },
  audit: {
    title: '审计与状态',
    subtitle: '查看控制面运行槽位、适配器注册表与安全拒绝审计日志',
  },
};

export const FEEDBACK_TAGS = [
  { value: '', label: '无标签' },
  { value: 'missing-test', label: 'missing-test (缺少测试)' },
  { value: 'scope-drift', label: 'scope-drift (范围漂移)' },
  { value: 'style', label: 'style (风格问题)' },
  { value: 'unsafe-command', label: 'unsafe-command (危险操作)' },
];

export const HARNESS_PRESETS = [
  {
    label: '本地 Qwen3.5 4B (Ollama · 零费用)',
    id: 'local-qwen35-4b',
    adapterKind: 'proposal',
    name: 'Local Qwen3.5 4B (Ollama · 零费用)',
    binOrUrl: 'http://127.0.0.1:11434/v1/chat/completions',
    args: [],
    envRefs: ['LOCAL_OLLAMA_API_KEY'],
    policy: {
      model: 'qwen3.5-4b-q6',
      modelFamily: 'qwen',
      sandboxMode: 'readonly',
      timeoutMs: 0,
      idleTimeoutMs: 480_000,
      stream: true,
      pricingTier: 'local',
      inputUsdPer1M: 0,
      outputUsdPer1M: 0,
      maxUpstreamChars: 8_000,
    },
  },
  {
    label: 'Tencent CodeBuddy (hy4flash-free · 免费)',
    id: 'codebuddy-hy4-flash',
    adapterKind: 'acp',
    name: 'Tencent CodeBuddy (hy4flash-free)',
    binOrUrl: '.tools/node_modules/.bin/codebuddy.cmd',
    args: ['--acp', '--model', 'hy4flash-free'],
    envRefs: [],
    policy: {
      model: 'hy4flash-free',
      modelFamily: 'hunyuan',
      timeoutMs: 1_800_000,
      idleTimeoutMs: 180_000,
      autoApproveInWorktree: true,
      externalEffectDefault: 'ask',
      checkpointEveryToolCalls: 3,
      pricingTier: 'free',
      inputUsdPer1M: 0,
      outputUsdPer1M: 0,
    },
  },
  {
    label: 'DeepSeek Harness (dsh acp · T1 容器 · 付费)',
    id: 'dsh-v41-flash',
    adapterKind: 'acp',
    name: 'DeepSeek Harness (deepseek-flash)',
    binOrUrl: '.tools/node_modules/.bin/dsh.cmd',
    args: ['acp'],
    envRefs: ['DEEPSEEK_API_KEY'],
    policy: {
      model: 'deepseek-flash',
      modelFamily: 'deepseek',
      sandboxMode: 'container',
      container: {
        image: 'agentos-t1-dsh:v1',
        command: 'dsh',
        cpus: 2,
        memoryMb: 2048,
        pidsLimit: 512,
        tmpfsMb: 256,
      },
      timeoutMs: 1_800_000,
      idleTimeoutMs: 180_000,
      autoApproveInWorktree: true,
      allowDirectDiskWrite: true,
      externalEffectDefault: 'ask',
      checkpointEveryToolCalls: 3,
      pricingTier: 'paid',
    },
  },
  {
    label: 'DeepSeek Proposal (只读提案 · 付费)',
    id: 'deepseek-proposal-flash',
    adapterKind: 'proposal',
    name: 'DeepSeek Proposal API (deepseek-flash)',
    binOrUrl: 'https://api.deepseek.com/responses',
    args: [],
    envRefs: ['DEEPSEEK_API_KEY'],
    policy: {
      model: 'deepseek-flash',
      modelFamily: 'deepseek',
      sandboxMode: 'readonly',
      timeoutMs: 180_000,
      idleTimeoutMs: 180_000,
      pricingTier: 'paid',
    },
  },
];
