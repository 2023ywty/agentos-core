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
    subtitle: '沉淀回归任务集，跨多 Harness / Agent 版本批量回放并以宿主实证检查统计通过率、耗时与同口径 Token 成本',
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
    label: 'DeepSeek Harness (dsh acp)',
    id: 'dsh-v41-flash',
    adapterKind: 'acp',
    name: 'DeepSeek Harness (deepseek-flash)',
    binOrUrl: '.tools/node_modules/.bin/dsh.cmd',
    args: ['acp'],
    envRefs: ['DEEPSEEK_API_KEY'],
    policy: {
      model: 'deepseek-flash',
      autoApproveInWorktree: true,
      allowDirectDiskWrite: true,
      externalEffectDefault: 'ask',
      checkpointEveryToolCalls: 3,
    },
  },
  {
    label: 'Tencent CodeBuddy (hy4flash-free)',
    id: 'codebuddy-hy4-flash',
    adapterKind: 'acp',
    name: 'Tencent CodeBuddy (hy4flash-free)',
    binOrUrl: '.tools/node_modules/.bin/codebuddy.cmd',
    args: ['--acp'],
    envRefs: [],
    policy: { model: 'hy4flash-free', autoApproveInWorktree: true, externalEffectDefault: 'ask', checkpointEveryToolCalls: 3 },
  },
  {
    label: 'DeepSeek Proposal (只读字节提案)',
    id: 'deepseek-proposal-flash',
    adapterKind: 'proposal',
    name: 'DeepSeek Proposal API (deepseek-flash)',
    binOrUrl: 'https://api.deepseek.com/responses',
    args: [],
    envRefs: ['DEEPSEEK_API_KEY'],
    policy: { model: 'deepseek-flash', sandboxMode: 'readonly' },
  },
];
