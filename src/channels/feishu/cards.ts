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
    const nonDefault = reasons.filter((r) => r !== 'no_truth_checks_configured');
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
