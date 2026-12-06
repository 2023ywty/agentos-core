import type {
  GoalNodeEdgeRow,
  GoalNodeRow,
  GoalRow,
  GoalTotalTruthSummary,
  HarnessRevision,
} from '../../domain/types.js';
import type { ControlPlane } from '../control-plane.js';
import { collectGoalStopHandoff, type GoalStopHandoff } from './handoff.js';
import {
  parseBudget,
  readGoalMergeAttempts,
  readGoalNodes,
  readGoalOrThrow,
  type GoalMergeAttemptView,
} from './shared.js';

export async function buildNodeInstruction(
  core: ControlPlane,
  goal: GoalRow,
  node: GoalNodeRow,
  allNodes: readonly GoalNodeRow[],
  edges: readonly GoalNodeEdgeRow[],
  targetHarness: HarnessRevision,
  extraNote?: string,
): Promise<string> {
  const sections: string[] = [
    `# Goal: ${goal.title}`,
    goal.objective,
    '',
    `# Sub-Goal [${node.node_key}]: ${node.title}`,
    node.objective,
  ];
  if (node.deliverable) {
    sections.push('', `## Expected Deliverable\n${node.deliverable}`);
  }
  const scopeHints = JSON.parse(node.scope_hints_json) as string[];
  if (scopeHints.length > 0) {
    sections.push('', `## Suggested Focus Paths (hints)\n${scopeHints.join(', ')}`);
  }
  if (node.output_mode === 'artifact') {
    sections.push(
      '',
      '## Execution Mode: Read-Only Artifact Report',
      'Do NOT modify repository files. Return a clear, structured Markdown report in your final summary.',
    );
  }

  if (node.context_mode !== 'isolated') {
    const byId = new Map(allNodes.map((n) => [n.id, n]));
    // Deterministic ordering keeps the prompt prefix byte-identical across retries for KV prefix caching.
    const upstreamIds = edges
      .filter((e) => e.to_node_id === node.id)
      .map((e) => e.from_node_id)
      .sort((a, b) => {
        const na = byId.get(a);
        const nb = byId.get(b);
        if (!na && !nb) return a.localeCompare(b);
        if (!na) return 1;
        if (!nb) return -1;
        return na.ordinal !== nb.ordinal ? na.ordinal - nb.ordinal : na.node_key.localeCompare(nb.node_key);
      });
    const configuredMax = targetHarness.policy.maxUpstreamChars;
    const totalBudget =
      typeof configuredMax === 'number' && Number.isFinite(configuredMax) && configuredMax > 0
        ? Math.trunc(configuredMax)
        : (targetHarness.policy.pricingTier === 'local' ? 8_000 : 48_000);
    const perUpstreamLimit = Math.max(800, Math.floor(totalBudget / Math.max(1, upstreamIds.length)));

    const upstreamBlocks: string[] = [];
    for (const upId of upstreamIds) {
      const up = byId.get(upId);
      if (!up) continue;
      if (node.context_mode === 'blind-diff' && up.latest_run_id && up.result_tree_sha) {
        const diff = await core.getRunDiff(up.latest_run_id).catch(() => null);
        const verdict = core.getRunTruthVerdict(up.latest_run_id);
        const diffBody = diff
          ? diff.diff.length > perUpstreamLimit
            ? `${diff.diff.slice(0, perUpstreamLimit)}\n... [truncated at ${perUpstreamLimit} chars of ${diff.diff.length}]`
            : diff.diff
          : '';
        upstreamBlocks.push([
          `### Upstream [${up.node_key}] ${up.title} (state=${up.state}, blind-diff)`,
          verdict ? `Host truth: ${verdict.verdict} (${verdict.passedChecks}/${verdict.totalChecks})` : 'Host truth: unverified',
          diff ? `Changed files: ${diff.changedFiles.join(', ') || '(none)'}\n\`\`\`diff\n${diffBody}\n\`\`\`` : '(diff unavailable)',
        ].join('\n'));
      } else {
        const full = up.artifact_text ?? '';
        const body = full
          ? (full.length > perUpstreamLimit
              ? `${full.slice(0, perUpstreamLimit)}\n\n…[已按 Harness 上下文预算 ${perUpstreamLimit} 字截断，原文共 ${full.length} 字]`
              : full)
          : (up.failure_detail ?? '(no summary)');
        upstreamBlocks.push([
          `### Upstream [${up.node_key}] ${up.title} (state=${up.state})`,
          body,
        ].join('\n'));
      }
    }
    if (upstreamBlocks.length > 0) {
      sections.push('', '## Upstream Context', ...upstreamBlocks);
    }
  }

  if (extraNote && extraNote.trim()) {
    sections.push('', `## Retry / Additional Guidance\n${extraNote.trim()}`);
  }
  return sections.join('\n');
}

export function extractLatestTotalTruth(
  attempts: readonly GoalMergeAttemptView[],
  mergedTreeSha?: string | null,
): GoalTotalTruthSummary | null {
  if (mergedTreeSha === null) return null;
  for (let i = attempts.length - 1; i >= 0; i -= 1) {
    const tt = attempts[i]?.parsedDetail?.totalTruth;
    if (!tt) continue;
    if (mergedTreeSha && tt.treeSha !== mergedTreeSha) continue;
    return tt;
  }
  return null;
}

export function buildSummaryMarkdown(
  goal: GoalRow,
  nodes: readonly GoalNodeRow[],
  mergeAttempts: readonly GoalMergeAttemptView[] = [],
  totalTruthOverride?: GoalTotalTruthSummary | null,
  stopHandoff?: GoalStopHandoff | null,
): string {
  const succeeded = nodes.filter((n) => n.state === 'succeeded');
  const degraded = nodes.filter((n) => n.state === 'degraded');
  const failed = nodes.filter((n) => n.state === 'failed' || n.state === 'blocked_safety');
  const blocked = nodes.filter((n) => n.state === 'blocked');
  const skipped = nodes.filter((n) => n.state === 'skipped');
  const totalTruth = totalTruthOverride !== undefined
    ? totalTruthOverride
    : extractLatestTotalTruth(mergeAttempts, goal.merged_tree_sha);

  const lines: string[] = [
    `# ${goal.title} — 团队执行汇总`,
    '',
    `- 成功：**${succeeded.length}** ｜ 支线降级：**${degraded.length}** ｜ 失败/安全阻断：**${failed.length}** ｜ 受阻：**${blocked.length}** ｜ 跳过：**${skipped.length}**`,
    `- 冻结基线：\`${goal.base_sha.slice(0, 12)}\``,
  ];

  if (stopHandoff) {
    lines.push('', stopHandoff.markdown);
  }

  if (goal.merged_tree_sha || mergeAttempts.length > 0 || totalTruth) {
    const aiRounds = mergeAttempts.filter((a) => a.strategy === 'ai_resolve').length;
    lines.push('', '## 代码合并与总真值摘要');
    if (goal.merged_tree_sha) {
      lines.push(`- 整合快照：\`${goal.merged_tree_sha.slice(0, 12)}\`（累计合并轮次：**${mergeAttempts.length}**，AI 介入：**${aiRounds}** 轮）`);
    } else {
      lines.push(`- 合并状态：\`${goal.state}\`（累计尝试 **${mergeAttempts.length}** 轮，AI 介入 **${aiRounds}** 轮）`);
    }
    if (totalTruth) {
      lines.push(
        `- 项目总真值：**\`${totalTruth.verdict}\`**（通过 **${totalTruth.passedChecks}/${totalTruth.totalChecks}**，改动 **${totalTruth.changedFiles.length}** 个文件，写围栏：\`${totalTruth.writeEnforcement}\`）`,
      );
      if (totalTruth.reasons.length > 0) {
        lines.push(`- 判定说明：${totalTruth.reasons.join('、')}`);
      }
      for (const r of totalTruth.results) {
        lines.push(`  - [${r.passed ? 'PASS' : 'FAIL'}] \`${r.kind}\`：${r.detail.slice(0, 240)}`);
      }
    }
    const latest = mergeAttempts[mergeAttempts.length - 1];
    if (latest && latest.state === 'conflict' && latest.conflictFiles.length > 0) {
      lines.push(`- 待处理冲突文件（${latest.conflictFiles.length}）：${latest.conflictFiles.map((f) => `\`${f}\``).join('、')}`);
    }
  }

  lines.push('', '## 各子目标产出（完整全文）');

  for (const n of nodes) {
    const badge = `${n.state}${n.criticality === 'optional' ? ' · 支线' : ' · 主线'}`;
    lines.push('', `### [${n.node_key}] ${n.title} (\`${badge}\` · \`${n.output_mode}\`)`);
    if (n.result_tree_sha) {
      lines.push(`- 快照：\`${n.result_tree_sha.slice(0, 12)}\``);
    }
    if (n.failure_category || n.failure_detail) {
      lines.push(`- 异常说明（\`${n.failure_category ?? 'blocked'}\`）：${n.failure_detail ?? '—'}`);
    }
    if (n.artifact_text && n.artifact_text.trim()) {
      // Preserve complete un-truncated artifact report in summary_markdown
      lines.push('', n.artifact_text.trim());
    }
  }
  return lines.join('\n');
}

export function getFullSummaryMarkdown(
  core: ControlPlane,
  goalId: string,
  maxConcurrentRuns = 4,
  now: () => number = Date.now,
): { filename: string; markdown: string } {
  const goal = readGoalOrThrow(core, goalId);
  const nodes = readGoalNodes(core, goalId);
  const attempts = readGoalMergeAttempts(core, goalId);
  const budget = parseBudget(goal.budget_json, maxConcurrentRuns);
  const handoff = collectGoalStopHandoff(core, goal, nodes, attempts, budget, now());
  const rebuilt = buildSummaryMarkdown(goal, nodes, attempts, undefined, handoff);
  const saved = goal.summary_markdown ?? '';
  const markdown = handoff || rebuilt.length >= saved.length ? rebuilt : saved;
  return {
    filename: `agentos-goal-${goal.id.slice(0, 8)}.md`,
    markdown,
  };
}
