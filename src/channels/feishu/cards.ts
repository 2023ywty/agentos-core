import type { AcceptanceKind, ApprovalKind, EffectClass, TruthVerdictLevel, WriteEnforcementMode } from '../../domain/types.js';

function clip(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen - 1)}…`;
}

function formatExpiry(expiresAt: number): string {
  return new Date(expiresAt).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' });
}

export interface ApprovalCardInput {
  approvalId: string;
  kind: ApprovalKind;
  acceptanceKind: AcceptanceKind;
  effectClass: EffectClass;
  subjectDigest: string;
  expiresAt: number;
  projectName: string;
  taskTitle: string;
  runId: string;
  proposalJson: string | null;
}

export function buildApprovalCard(input: ApprovalCardInput): Record<string, unknown> {
  const isExternal = input.effectClass === 'external-effect';
  const headerTemplate = isExternal ? 'red' : 'orange';
  const titleText = isExternal
    ? `⚠️ 高危外部副作用审批 · ${input.kind}`
    : `🔔 待审批操作 · ${input.kind}`;

  let detailMarkdown = '';
  if (input.proposalJson) {
    try {
      const parsed = JSON.parse(input.proposalJson) as {
        summary?: string;
        edits?: Array<{ path: string; content: string }>;
        toolName?: string;
        args?: unknown;
      };
      if (Array.isArray(parsed.edits)) {
        const fileList = parsed.edits
          .slice(0, 6)
          .map((e) => `- \`${e.path}\` (${e.content.length} chars)`)
          .join('\n');
        const firstPreview = parsed.edits[0]
          ? `\n\`\`\`\n${clip(parsed.edits[0].content, 500)}\n\`\`\``
          : '';
        detailMarkdown = [
          parsed.summary ? `**提案摘要**：${clip(parsed.summary, 300)}` : '',
          fileList ? `**涉及文件**：\n${fileList}` : '',
          firstPreview,
        ].filter(Boolean).join('\n');
      } else if (parsed.toolName) {
        detailMarkdown = `**工具调用**：\`${parsed.toolName}\`\n\`\`\`json\n${clip(JSON.stringify(parsed.args ?? {}, null, 2), 600)}\n\`\`\``;
      }
    } catch {
      detailMarkdown = `\`\`\`\n${clip(input.proposalJson, 400)}\n\`\`\``;
    }
  }

  const elements: Array<Record<string, unknown>> = [
    {
      tag: 'markdown',
      content: [
        `**项目**：${input.projectName}`,
        `**任务**：${clip(input.taskTitle, 120)}`,
        `**验收模式**：\`${input.acceptanceKind}\`  |  **审批类型**：\`${input.kind}\`  |  **副作用**：\`${input.effectClass}\``,
        `**摘要校验**：\`${input.subjectDigest.slice(0, 20)}…\`  |  **过期时间**：${formatExpiry(input.expiresAt)}`,
        detailMarkdown,
      ].filter(Boolean).join('\n'),
    },
    {
      tag: 'column_set',
      flex_mode: 'none',
      columns: [
        {
          tag: 'column',
          width: 'auto',
          elements: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '批准并继续' },
              type: 'primary',
              behaviors: [
                {
                  type: 'callback',
                  value: {
                    action: 'decide_approval',
                    approvalId: input.approvalId,
                    digest: input.subjectDigest,
                    decision: 'approve',
                  },
                },
              ],
            },
          ],
        },
        {
          tag: 'column',
          width: 'auto',
          elements: [
            {
              tag: 'button',
              text: { tag: 'plain_text', content: '拒绝' },
              type: 'danger',
              behaviors: [
                {
                  type: 'callback',
                  value: {
                    action: 'decide_approval',
                    approvalId: input.approvalId,
                    digest: input.subjectDigest,
                    decision: 'reject',
                  },
                },
              ],
            },
          ],
        },
      ],
    },
    {
      tag: 'markdown',
      content: `<font color="grey">审批 ID: \`${input.approvalId.slice(0, 8)}\` · Run: \`${input.runId.slice(0, 8)}\` · 也可回复 \`/approve ${input.approvalId.slice(0, 8)}\` 或 \`/reject ${input.approvalId.slice(0, 8)}\`</font>`,
    },
  ];

  return {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      template: headerTemplate,
      title: { tag: 'plain_text', content: titleText },
    },
    body: { elements },
  };
}

export function buildApprovalDecidedCard(input: {
  approvalId: string;
  taskTitle: string;
  kind: ApprovalKind;
  decision: 'approve' | 'reject';
  decidedBy: string;
  note?: string;
}): Record<string, unknown> {
  const approved = input.decision === 'approve';
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      template: approved ? 'green' : 'grey',
      title: {
        tag: 'plain_text',
        content: approved ? `✅ 已批准 · ${input.kind}` : `❌ 已拒绝 · ${input.kind}`,
      },
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: [
            `**任务**：${clip(input.taskTitle, 120)}`,
            `**决策人**：\`${input.decidedBy}\``,
            `**审批 ID**：\`${input.approvalId.slice(0, 8)}\``,
            input.note ? `**说明**：${input.note}` : '',
          ].filter(Boolean).join('\n'),
        },
      ],
    },
  };
}

export function buildReviewRequiredCard(input: {
  projectName: string;
  taskId: string;
  taskTitle: string;
  runId: string;
  harnessId: string;
  acceptanceKind: AcceptanceKind;
  treeSha: string | null;
  writeEnforcement: WriteEnforcementMode | null;
  ignoredTouched: string[];
  summary: string | null;
  truthVerdict?: TruthVerdictLevel | null;
  passedChecks?: number | null;
  totalChecks?: number | null;
  truthReasons?: string[];
}): Record<string, unknown> {
  const reasons = input.truthReasons ?? [];
  const hasTruthFailure = input.truthVerdict === 'red';
  const hasSensitiveTouch = reasons.some((r) => r.startsWith('sensitive_path_touched:'));
  const hasGradingAborted = reasons.includes('grading_aborted');
  const hasRisk =
    hasTruthFailure
    || hasSensitiveTouch
    || hasGradingAborted
    || input.ignoredTouched.length > 0
    || input.writeEnforcement === 'worktree-only-unverified';

  const warnings: string[] = [];
  if (input.truthVerdict === 'red') {
    const score = typeof input.passedChecks === 'number' && typeof input.totalChecks === 'number'
      ? ` (${input.passedChecks}/${input.totalChecks})`
      : '';
    warnings.push(`🔴 **自动真值未通过${score}**：${reasons.map((r) => `\`${r}\``).join(', ') || 'check_failed'}`);
  } else if (input.truthVerdict === 'green') {
    const score = typeof input.passedChecks === 'number' && typeof input.totalChecks === 'number'
      ? ` (${input.passedChecks}/${input.totalChecks})`
      : '';
    warnings.push(`🟢 **自动真值全绿${score}**：全部项目检查已通过。`);
  } else if (input.truthVerdict === 'amber' && reasons.length > 0) {
    const nonDefault = reasons.filter((r) => r !== 'unverified_no_checks' && r !== 'no_truth_checks_configured');
    if (nonDefault.length > 0) {
      warnings.push(`🟡 **真值待复核**：${nonDefault.map((r) => `\`${r}\``).join(', ')}`);
    } else if (typeof input.totalChecks === 'number' && input.totalChecks === 0) {
      warnings.push('ℹ️ **未配置项目真值检查**：可在项目设置中添加默认构建/测试检查以启用绿灯静默池。');
    }
  }
  if (input.writeEnforcement === 'worktree-only-unverified') {
    warnings.push('⚠️ **绕过写围栏**：该 Harness 以 `worktree-only-unverified` 运行，请在 Web 工作台审阅完整 Diff 后验收。');
  }
  if (input.ignoredTouched.length > 0) {
    warnings.push(`🚨 **触碰忽略文件**：${input.ignoredTouched.map((f) => `\`${f}\``).join(', ')}`);
  }

  const elements: Array<Record<string, unknown>> = [
    {
      tag: 'markdown',
      content: [
        `**项目**：${input.projectName}`,
        `**任务**：${clip(input.taskTitle, 120)}`,
        `**Harness**：\`${input.harnessId}\`  |  **模式**：\`${input.acceptanceKind}\`  |  **快照**：\`${(input.treeSha ?? '—').slice(0, 10)}\``,
        input.summary ? `**执行摘要**：${clip(input.summary, 400)}` : '',
        ...warnings,
      ].filter(Boolean).join('\n'),
    },
  ];

  // Only allow direct 1-click acceptance from mobile Feishu when there are no bypass/ignored/truth risks
  if (!hasRisk) {
    elements.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '确认验收该快照' },
      type: 'primary',
      behaviors: [
        {
          type: 'callback',
          value: {
            action: 'accept_delivery',
            taskId: input.taskId,
            runId: input.runId,
          },
        },
      ],
    });
  }

  const headerTemplate = hasTruthFailure
    ? 'red'
    : hasRisk
      ? 'orange'
      : input.truthVerdict === 'green'
        ? 'green'
        : 'blue';
  const headerTitle = hasTruthFailure
    ? '🔴 真值未通过 · 待处理'
    : hasRisk
      ? '🔍 待验收（含风险提示）'
      : input.truthVerdict === 'green'
        ? '🟢 交付全绿 · 待验收'
        : '📦 交付完成 · 待验收';

  return {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      template: headerTemplate,
      title: {
        tag: 'plain_text',
        content: headerTitle,
      },
    },
    body: { elements },
  };
}

export function buildNotificationCard(input: {
  template: 'red' | 'orange' | 'green' | 'blue' | 'grey';
  title: string;
  lines: string[];
}): Record<string, unknown> {
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      template: input.template,
      title: { tag: 'plain_text', content: input.title },
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: input.lines.filter(Boolean).join('\n'),
        },
      ],
    },
  };
}

const CONFLICT_KIND_LABELS: Record<string, string> = {
  text: '文本',
  binary: '二进制',
  modify_delete: '删改',
  file_directory: '文件/目录',
  mode_or_symlink: '权限/软链',
  other: '其他',
};

export function buildGoalAwaitingApprovalCard(input: {
  goalId: string;
  version: number;
  projectName: string;
  title: string;
  objective: string;
  nodeCount: number;
  criticalCount: number;
  optionalCount: number;
  workspaceCount: number;
  artifactCount: number;
  tiers?: { local: number; free: number; paid: number } | null;
  plannerHarnessId?: string | null;
}): Record<string, unknown> {
  const tierLine = input.tiers
    ? `**执行档位**：本机 \`${input.tiers.local}\` ｜ 免费 \`${input.tiers.free}\` ｜ 付费 \`${input.tiers.paid}\``
    : '';
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      template: 'blue',
      title: { tag: 'plain_text', content: '🗺️ 目标蓝图待确认 · 可启动' },
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: [
            `**项目**：${input.projectName}`,
            `**目标**：${clip(input.title, 120)}（\`${input.goalId.slice(0, 8)}\` · v${input.version}）`,
            `**说明**：${clip(input.objective, 280)}`,
            `**子目标**：共 **${input.nodeCount}** 个（主线 \`${input.criticalCount}\` / 支线 \`${input.optionalCount}\` · 代码 \`${input.workspaceCount}\` / 报告 \`${input.artifactCount}\`）`,
            input.plannerHarnessId ? `**规划器**：\`${input.plannerHarnessId}\`` : '',
            tierLine,
            'ℹ️ 如需微调 DAG 依赖或更换执行器，请打开本地 Web 治理台「目标团队」视图。',
          ].filter(Boolean).join('\n'),
        },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '批准并启动团队' },
          type: 'primary',
          behaviors: [
            {
              type: 'callback',
              value: {
                action: 'approve_goal',
                goalId: input.goalId,
                version: input.version,
              },
            },
          ],
        },
      ],
    },
  };
}

export function buildGoalConflictCard(input: {
  goalId: string;
  projectName: string;
  title: string;
  round: number;
  nodeKey?: string | null;
  nodeCriticality?: string | null;
  conflicts: ReadonlyArray<{ path: string; kind?: string }>;
  excludedCount?: number;
  message?: string | null;
}): Record<string, unknown> {
  const shown = input.conflicts.slice(0, 12);
  const fileLines = shown.map((c) => {
    const label = c.kind ? (CONFLICT_KIND_LABELS[c.kind] ?? c.kind) : '文本';
    return `  • \`${c.path}\`（${label}）`;
  });
  if (input.conflicts.length > shown.length) {
    fileLines.push(`  • …等其余 ${input.conflicts.length - shown.length} 个文件`);
  }
  return buildNotificationCard({
    template: 'red',
    title: '⚠️ 目标合并冲突 · 需人工处理',
    lines: [
      `**项目**：${input.projectName}`,
      `**目标**：${clip(input.title, 120)}（\`${input.goalId.slice(0, 8)}\`）`,
      `**轮次**：第 \`#${input.round}\` 轮${input.nodeKey ? `  |  **冲突节点**：\`${input.nodeKey}\`${input.nodeCriticality ? ` (${input.nodeCriticality})` : ''}` : ''}`,
      input.excludedCount ? `**已排除节点**：\`${input.excludedCount}\` 个（原始快照均保留）` : '',
      input.message ? `**原因**：${clip(input.message, 320)}` : '',
      fileLines.length > 0 ? `**冲突文件（${input.conflicts.length}）**：\n${fileLines.join('\n')}` : '',
      '🔒 为防误操作，冲突解决与节点排除请在本地 Web 治理台「目标团队」完成。',
    ],
  });
}

export function buildGoalAlertCard(input: {
  goalId: string;
  projectName: string;
  title: string;
  kind: 'partial_failed' | 'halted_budget' | 'review_red' | 'review_amber';
  succeeded: number;
  total: number;
  detailLines?: string[];
  writeEnforcement?: WriteEnforcementMode | null;
}): Record<string, unknown> {
  const isAmber = input.kind === 'review_amber';
  const titleMap: Record<typeof input.kind, string> = {
    partial_failed: '🔴 目标团队部分失败 · 已暂停',
    halted_budget: '🛑 目标团队触发预算硬止损',
    review_red: '🔴 目标总真值未通过 · 待处理',
    review_amber: '🟡 目标待复核（含降级/告警）',
  };
  return buildNotificationCard({
    template: isAmber ? 'orange' : 'red',
    title: titleMap[input.kind],
    lines: [
      `**项目**：${input.projectName}`,
      `**目标**：${clip(input.title, 120)}（\`${input.goalId.slice(0, 8)}\`）`,
      `**节点进度**：\`${input.succeeded}/${input.total}\` 成功`,
      ...(input.detailLines ?? []),
      input.writeEnforcement === 'worktree-only-unverified'
        ? '⚠️ **绕过写围栏**：合并链路包含 `worktree-only-unverified` 节点，请在 Web 治理台审阅总 Diff。'
        : '',
      '🔒 非绿灯目标禁用手机一键验收，请打开本地 Web 治理台「目标团队」查看详情或恢复。',
    ],
  });
}

export function buildGoalGreenReviewCard(input: {
  goalId: string;
  projectName: string;
  title: string;
  succeeded: number;
  total: number;
  changedFilesCount: number;
  aiRounds: number;
  truthPassed?: number | null;
  truthTotal?: number | null;
  mergedTreeSha?: string | null;
}): Record<string, unknown> {
  const truthLine = typeof input.truthPassed === 'number' && typeof input.truthTotal === 'number' && input.truthTotal > 0
    ? `**项目总真值**：🟢 \`${input.truthPassed}/${input.truthTotal}\` 全部通过`
    : '**项目总真值**：🟢 全节点通过';
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      template: 'green',
      title: { tag: 'plain_text', content: '🟢 目标团队全绿 · 待验收' },
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: [
            `**项目**：${input.projectName}`,
            `**目标**：${clip(input.title, 120)}（\`${input.goalId.slice(0, 8)}\`）`,
            `**节点进度**：\`${input.succeeded}/${input.total}\` 成功`,
            input.mergedTreeSha
              ? `**整合快照**：\`${input.mergedTreeSha.slice(0, 10)}\`（改动 **${input.changedFilesCount}** 个文件，AI 解冲突 \`${input.aiRounds}\` 轮）`
              : '**交付类型**：只读报告汇总',
            truthLine,
          ].filter(Boolean).join('\n'),
        },
        {
          tag: 'button',
          text: { tag: 'plain_text', content: '一键验收目标（级联子任务）' },
          type: 'primary',
          behaviors: [
            {
              type: 'callback',
              value: {
                action: 'accept_goal',
                goalId: input.goalId,
              },
            },
          ],
        },
      ],
    },
  };
}
