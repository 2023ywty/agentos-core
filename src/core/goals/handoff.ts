import type {
  GoalBudgetEnvelope,
  GoalCriticality,
  GoalMergeAttemptDetail,
  GoalNodeRow,
  GoalNodeState,
  GoalOutputMode,
  GoalRow,
  GoalTotalTruthSummary,
  RunState,
  TruthVerdictLevel,
} from '../../domain/types.js';
import type { ControlPlane } from '../control-plane.js';
import { isUnknownUsageRun } from '../run-accounting.js';

export type HandoffGoalState = 'halted_budget' | 'partial_failed' | 'conflict_escalated';

export type HandoffStopCategory =
  | 'budget_wall'
  | 'budget_cost'
  | 'node_failure'
  | 'safety_blocked'
  | 'merge_conflict'
  | 'reduce_interrupted';

export type HandoffTruthStatus =
  | 'not_checked'
  | 'stale_snapshot_changed'
  | 'passed'
  | 'amber'
  | 'failed';

export interface GoalBudgetStatus {
  elapsedMs: number;
  maxWallMs: number;
  totalCostMicroUsd: number;
  maxCostMicroUsd: number | null;
  overWall: boolean;
  overCost: boolean;
  exhausted: boolean;
  reason: string | null;
  unknownUsageCount: number;
  interruptedRunCount: number;
}

export interface GoalStopHandoffArtifact {
  nodeId: string;
  nodeKey: string;
  title: string;
  state: GoalNodeState;
  outputMode: GoalOutputMode;
  criticality: GoalCriticality;
  treeSha: string | null;
  checkpointTrigger: string | null;
  hasArtifactText: boolean;
  artifactChars: number;
  truthStatus: HandoffTruthStatus;
  truthTreeSha: string | null;
  truthVerdict: TruthVerdictLevel | null;
  truthPassedChecks: number | null;
  truthTotalChecks: number | null;
  truthReasons: string[];
  runId: string | null;
  runState: RunState | null;
}

export interface GoalStopHandoffAction {
  id: string;
  label: string;
  enabled: boolean;
  disabledReason?: string;
}

export interface GoalStopHandoff {
  goalId: string;
  goalState: HandoffGoalState;
  stopCategory: HandoffStopCategory;
  reason: string;
  budgetExhausted: boolean;
  allowDirectResume: boolean;
  unknownUsageCount: number;
  interruptedRunCount: number;
  /** Explicitly excludes this handoff note itself. */
  artifacts: GoalStopHandoffArtifact[];
  mergedTruth: {
    mergedTreeSha: string | null;
    status: HandoffTruthStatus;
    checkedTreeSha: string | null;
    verdict: TruthVerdictLevel | null;
    passedChecks: number | null;
    totalChecks: number | null;
    reasons: string[];
  };
  nextActions: GoalStopHandoffAction[];
  markdown: string;
}

export interface HandoffNodeEvidenceInput {
  node: Pick<
    GoalNodeRow,
    'id' | 'node_key' | 'title' | 'state' | 'output_mode' | 'criticality' | 'failure_category' | 'failure_detail' | 'artifact_text' | 'result_tree_sha' | 'latest_run_id'
  >;
  latestRunState?: RunState | null;
  latestRunTreeSha?: string | null;
  latestCheckpointTreeSha?: string | null;
  latestCheckpointTrigger?: string | null;
  latestRunSummary?: string | null;
  verdict?: {
    treeSha: string;
    verdict: TruthVerdictLevel;
    passedChecks: number;
    totalChecks: number;
    reasons: string[];
  } | null;
}

export interface HandoffMergeAttemptLike {
  round: number;
  strategy: string;
  state: string;
  interrupted?: number;
  conflictFiles: string[];
  parsedDetail: GoalMergeAttemptDetail | null;
  result_tree_sha: string | null;
}

export interface BuildGoalStopHandoffInput {
  goal: Pick<GoalRow, 'id' | 'title' | 'state' | 'base_sha' | 'merged_tree_sha' | 'error' | 'dispatch_paused'>;
  nodeEvidence: readonly HandoffNodeEvidenceInput[];
  mergeAttempts: readonly HandoffMergeAttemptLike[];
  budget: Pick<GoalBudgetEnvelope, 'maxWallMs' | 'maxCostMicroUsd'>;
  budgetStatus: Pick<
    GoalBudgetStatus,
    'elapsedMs' | 'totalCostMicroUsd' | 'overWall' | 'overCost' | 'exhausted' | 'reason' | 'unknownUsageCount' | 'interruptedRunCount'
  >;
}

export function isStopHandoffState(state: string): state is HandoffGoalState {
  return state === 'halted_budget' || state === 'partial_failed' || state === 'conflict_escalated';
}

function shortSha(sha: string | null): string {
  return sha ? sha.slice(0, 12) : '—';
}

export function resolveBoundTruthStatus(
  currentTreeSha: string | null,
  verdict: { treeSha: string; verdict: TruthVerdictLevel } | null | undefined,
): HandoffTruthStatus {
  if (!verdict) return 'not_checked';
  if (currentTreeSha && verdict.treeSha !== currentTreeSha) {
    return 'stale_snapshot_changed';
  }
  if (verdict.verdict === 'red') return 'failed';
  if (verdict.verdict === 'amber') return 'amber';
  return 'passed';
}

function formatTruthStatusLabel(
  status: HandoffTruthStatus,
  currentTreeSha: string | null,
  checkedTreeSha: string | null,
  verdict: TruthVerdictLevel | null,
  passed: number | null,
  total: number | null,
  reasons: readonly string[],
): string {
  if (status === 'not_checked') {
    return currentTreeSha
      ? `尚未检查（当前 tree \`${shortSha(currentTreeSha)}\`）`
      : '尚未检查（无文件快照）';
  }
  if (status === 'stale_snapshot_changed') {
    return `快照已变更需重查（已检 tree \`${shortSha(checkedTreeSha)}\` [${verdict ?? '?'}] ≠ 当前 tree \`${shortSha(currentTreeSha)}\`）`;
  }
  const counts = passed !== null && total !== null ? ` ${passed}/${total}` : '';
  const suffix = reasons.length > 0 ? ` — ${reasons.join('、')}` : '';
  if (status === 'failed') {
    return `检查失败（\`red\`${counts} · tree \`${shortSha(checkedTreeSha)}\`）${suffix}`;
  }
  if (status === 'amber') {
    return `琥珀待审（\`amber\`${counts} · tree \`${shortSha(checkedTreeSha)}\`）${suffix}`;
  }
  return `已通过（\`green\`${counts} · tree \`${shortSha(checkedTreeSha)}\`）${suffix}`;
}

const STOP_CATEGORY_LABEL: Record<HandoffStopCategory, string> = {
  budget_wall: '预算触顶（墙钟时长上限）',
  budget_cost: '预算触顶（费用上限）',
  node_failure: '主线节点执行故障',
  safety_blocked: '安全门禁阻断 / 派发暂停',
  merge_conflict: 'Git 三方合并冲突待人工裁决',
  reduce_interrupted: 'Reduce 合并中断待重试',
};

/**
 * Pure, deterministic, zero-LLM 4-section stop handoff generator (inspired by `how-agentic` Ch10 §10.6).
 * Generates structured data + Markdown for `halted_budget` / `partial_failed` / `conflict_escalated` goals:
 * 1. Stop reason (distinguishing budget / failure / safety / conflict)
 * 2. Preserved node snapshots & artifact texts (explicitly excluding this handoff note itself)
 * 3. `treeSha`-bound truth verification status (`not_checked` / `stale_snapshot_changed` /实测结果)
 * 4. Explicit next human actions (NEVER offers direct resume when budget is exhausted)
 */
export function buildGoalStopHandoff(input: BuildGoalStopHandoffInput): GoalStopHandoff | null {
  if (!isStopHandoffState(input.goal.state)) return null;
  const goalState = input.goal.state;
  const { budgetStatus } = input;
  const budgetExhausted = goalState === 'halted_budget' || budgetStatus.exhausted;

  let stopCategory: HandoffStopCategory;
  let reason: string;

  if (goalState === 'halted_budget') {
    stopCategory = budgetStatus.overCost && !budgetStatus.overWall ? 'budget_cost' : 'budget_wall';
    reason = input.goal.error?.trim()
      || budgetStatus.reason
      || (stopCategory === 'budget_cost'
        ? `累计费用 ${budgetStatus.totalCostMicroUsd} micro-USD 超出预算上限 ${input.budget.maxCostMicroUsd ?? 0}`
        : `累计耗时 ${budgetStatus.elapsedMs}ms 超出墙钟上限 ${input.budget.maxWallMs}ms`);
  } else if (goalState === 'conflict_escalated') {
    const latestConflict = [...input.mergeAttempts].reverse().find((a) => a.state === 'conflict');
    const latestInterrupted = [...input.mergeAttempts].reverse().find((a) => a.interrupted === 1 || a.parsedDetail?.phase === 'boot_reconcile');
    if (latestConflict) {
      stopCategory = 'merge_conflict';
      const files = latestConflict.conflictFiles;
      reason = latestConflict.parsedDetail?.message
        || input.goal.error
        || `第 #${latestConflict.round} 轮合并存在 ${files.length} 个未解冲突文件：${files.join(', ')}`;
    } else if (latestInterrupted) {
      stopCategory = 'reduce_interrupted';
      reason = latestInterrupted.parsedDetail?.message || input.goal.error || 'Reduce 过程因重启或中止中断，可重新触发合并。';
    } else {
      stopCategory = 'merge_conflict';
      reason = input.goal.error || '合并升级为人工处理。';
    }
  } else {
    const safetyNodes = input.nodeEvidence.filter((e) => e.node.state === 'blocked_safety');
    const failedNodes = input.nodeEvidence.filter((e) => e.node.state === 'failed');
    if (safetyNodes.length > 0 && failedNodes.length === 0) {
      stopCategory = 'safety_blocked';
      reason = `安全门禁暂停派发：${safetyNodes.map((e) => `[${e.node.node_key}] ${e.node.failure_detail ?? 'blocked_safety'}`).join('；')}`;
    } else if (failedNodes.length > 0) {
      stopCategory = 'node_failure';
      reason = `主线节点失败：${failedNodes.map((e) => `[${e.node.node_key}] (${e.node.failure_category ?? e.node.state}) ${e.node.failure_detail ?? ''}`.trim()).join('；')}`;
    } else if (input.goal.dispatch_paused === 1) {
      stopCategory = 'safety_blocked';
      reason = input.goal.error || '派发器已暂停新节点调度，等待人工恢复。';
    } else {
      stopCategory = 'node_failure';
      reason = input.goal.error || '部分子目标未完成。';
    }
  }

  const artifacts: GoalStopHandoffArtifact[] = [];
  for (const item of input.nodeEvidence) {
    const n = item.node;
    const treeSha = n.result_tree_sha ?? item.latestRunTreeSha ?? item.latestCheckpointTreeSha ?? null;
    const textCandidate = (n.artifact_text ?? item.latestRunSummary ?? '').trim();
    const hasArtifactText = textCandidate.length > 0;
    if (!treeSha && !hasArtifactText) continue;

    const v = item.verdict ?? null;
    const truthStatus = resolveBoundTruthStatus(treeSha, v);
    artifacts.push({
      nodeId: n.id,
      nodeKey: n.node_key,
      title: n.title,
      state: n.state,
      outputMode: n.output_mode,
      criticality: n.criticality,
      treeSha,
      checkpointTrigger: item.latestCheckpointTrigger ?? null,
      hasArtifactText,
      artifactChars: textCandidate.length,
      truthStatus,
      truthTreeSha: v?.treeSha ?? null,
      truthVerdict: v?.verdict ?? null,
      truthPassedChecks: v?.passedChecks ?? null,
      truthTotalChecks: v?.totalChecks ?? null,
      truthReasons: v?.reasons ?? [],
      runId: n.latest_run_id,
      runState: item.latestRunState ?? null,
    });
  }

  const latestAnyTotalTruth: GoalTotalTruthSummary | null =
    [...input.mergeAttempts].reverse().find((a) => a.parsedDetail?.totalTruth)?.parsedDetail?.totalTruth ?? null;
  const mergedTreeSha = input.goal.merged_tree_sha;
  const mergedStatus: HandoffTruthStatus = mergedTreeSha
    ? resolveBoundTruthStatus(mergedTreeSha, latestAnyTotalTruth)
    : (latestAnyTotalTruth ? 'stale_snapshot_changed' : 'not_checked');

  const mergedTruth = {
    mergedTreeSha,
    status: mergedStatus,
    checkedTreeSha: latestAnyTotalTruth?.treeSha ?? null,
    verdict: latestAnyTotalTruth?.verdict ?? null,
    passedChecks: latestAnyTotalTruth?.passedChecks ?? null,
    totalChecks: latestAnyTotalTruth?.totalChecks ?? null,
    reasons: latestAnyTotalTruth?.reasons ?? [],
  };

  const allowDirectResume = !budgetExhausted;
  const hasPreservedTree = artifacts.some((a) => Boolean(a.treeSha));
  const hasConfirmable = artifacts.some((a) => a.state !== 'succeeded');
  const nextActions: GoalStopHandoffAction[] = [];

  if (budgetExhausted) {
    nextActions.push({
      id: 'direct_resume',
      label: '直接续跑 / 干净重跑 / 分叉 / 对比实验',
      enabled: false,
      disabledReason: '预算已耗尽（非退还语义），已禁用一切自动/直接新增 LLM 调度的动作',
    });
    if (hasPreservedTree) {
      nextActions.push({
        id: 'verify_checkpoints',
        label: '对已保留检查点快照执行宿主独立验真（零 LLM 费用）',
        enabled: true,
      });
    }
    if (hasConfirmable) {
      nextActions.push({
        id: 'confirm_artifacts',
        label: '确认有效节点产物并跳过未完成节点以触发零 AI 收口',
        enabled: true,
      });
    }
    nextActions.push({
      id: 'export_or_recreate',
      label: '导出完整 .md 报告 / .patch，或以更高预算新建 Goal',
      enabled: true,
    });
  } else if (goalState === 'conflict_escalated') {
    nextActions.push(
      { id: 'resolve_ours_theirs', label: '在冲突面板为每个文件选择 ours / theirs 后重新合并', enabled: true },
      { id: 'retry_ai_reduce', label: '指定执行器重试有界 AI 解冲突（仅限纯文本冲突）', enabled: true },
      { id: 'exclude_node_reduce', label: '排除冲突节点并重新合并（原始 tree_sha 永久保留）', enabled: true },
    );
  } else {
    if (hasPreservedTree) {
      nextActions.push({
        id: 'verify_checkpoints',
        label: '对失败/超时节点已保留快照执行独立验真',
        enabled: true,
      });
    }
    if (hasConfirmable) {
      nextActions.push({
        id: 'confirm_artifacts',
        label: '若已有产出足够完整，点击「确认产物继续」推进下游',
        enabled: true,
      });
    }
    nextActions.push(
      { id: 'resume_or_retry', label: '对异常节点执行 L1/L2 续跑、检查点分叉或干净重跑', enabled: true },
      { id: 'skip_node', label: '跳过非必需节点（跳过主线将诚实降级为 amber）', enabled: true },
    );
  }

  const mdLines: string[] = [
    '## 停机交接单（纯确定性 · 零 LLM 生成）',
    '',
    '### ① 停机原因',
    `- 状态：\`${goalState}\` · 分类：**${STOP_CATEGORY_LABEL[stopCategory]}**`,
    `- 说明：${reason}`,
    `- 会计透明度：缺失用量（\`unknown\`）Run **${budgetStatus.unknownUsageCount}** 次 ｜ 永久中断（\`interrupted\`）Run **${budgetStatus.interruptedRunCount}** 次`,
    '',
    '### ② 实际保留的节点快照与产物清单（不含本交接单自身）',
  ];

  if (artifacts.length === 0) {
    mdLines.push('- （无保留的节点快照或产物文本；不含本停机交接单自身）');
  } else {
    for (const a of artifacts) {
      const ckptTag = a.checkpointTrigger ? ` [${a.checkpointTrigger}]` : '';
      const snapPart = a.treeSha ? `tree \`${shortSha(a.treeSha)}\`${ckptTag}` : '无文件快照';
      const textPart = a.hasArtifactText ? `文本产物 ${a.artifactChars} 字` : '无文本产物';
      mdLines.push(`- \`[${a.nodeKey}]\` ${a.title}（\`${a.state}\` · \`${a.outputMode}\` · ${a.criticality === 'optional' ? '支线' : '主线'}）：${snapPart} ｜ ${textPart}`);
    }
  }

  mdLines.push('', '### ③ 带 `treeSha` 绑定的真值状态');
  if (mergedTreeSha || latestAnyTotalTruth) {
    mdLines.push(
      `- 整合快照总真值：${formatTruthStatusLabel(
        mergedTruth.status,
        mergedTruth.mergedTreeSha,
        mergedTruth.checkedTreeSha,
        mergedTruth.verdict,
        mergedTruth.passedChecks,
        mergedTruth.totalChecks,
        mergedTruth.reasons,
      )}`,
    );
  }
  if (artifacts.length === 0) {
    mdLines.push('- 节点真值：无待检查快照（`not_checked`）');
  } else {
    for (const a of artifacts) {
      mdLines.push(
        `- \`[${a.nodeKey}]\`：${formatTruthStatusLabel(
          a.truthStatus,
          a.treeSha,
          a.truthTreeSha,
          a.truthVerdict,
          a.truthPassedChecks,
          a.truthTotalChecks,
          a.truthReasons,
        )}`,
      );
    }
  }

  mdLines.push('', '### ④ 明确下一步人工动作');
  for (const act of nextActions) {
    if (act.enabled) {
      mdLines.push(`- [可用] ${act.label}`);
    } else {
      mdLines.push(`- [已禁用] ~~${act.label}~~（${act.disabledReason ?? '当前状态不可用'}）`);
    }
  }

  return {
    goalId: input.goal.id,
    goalState,
    stopCategory,
    reason,
    budgetExhausted,
    allowDirectResume,
    unknownUsageCount: budgetStatus.unknownUsageCount,
    interruptedRunCount: budgetStatus.interruptedRunCount,
    artifacts,
    mergedTruth,
    nextActions,
    markdown: mdLines.join('\n'),
  };
}

/**
 * Single source of truth for non-refundable Goal wall-clock & cost budget status plus `unknown`/`interrupted` counts.
 */
export function computeGoalBudgetStatus(
  core: ControlPlane,
  goal: Pick<GoalRow, 'id' | 'started_at' | 'ended_at'>,
  budget: Pick<GoalBudgetEnvelope, 'maxWallMs' | 'maxCostMicroUsd'>,
  nowTs: number,
): GoalBudgetStatus {
  const nodeRuns = core.storage.db.prepare(`
    SELECT r.state, r.started_at, r.token_source, r.cost_micro_usd, r.interrupted
    FROM goal_nodes n
    JOIN task_runs r ON r.task_id = n.task_id
    WHERE n.goal_id = ? AND n.task_id IS NOT NULL
  `).all(goal.id) as Array<{
    state: string;
    started_at: number | null;
    token_source: string | null;
    cost_micro_usd: number | null;
    interrupted: number;
  }>;

  const resolverRuns = core.storage.db.prepare(`
    SELECT r.state, r.started_at, r.token_source, r.cost_micro_usd, r.interrupted
    FROM goal_merge_attempts a
    JOIN task_runs r ON r.id = a.resolver_run_id
    WHERE a.goal_id = ? AND a.resolver_run_id IS NOT NULL
  `).all(goal.id) as Array<{
    state: string;
    started_at: number | null;
    token_source: string | null;
    cost_micro_usd: number | null;
    interrupted: number;
  }>;

  let totalCostMicroUsd = 0;
  let unknownUsageCount = 0;
  let interruptedRunCount = 0;
  for (const r of [...nodeRuns, ...resolverRuns]) {
    if (typeof r.cost_micro_usd === 'number' && Number.isFinite(r.cost_micro_usd)) {
      totalCostMicroUsd += r.cost_micro_usd;
    }
    if (isUnknownUsageRun(r)) unknownUsageCount += 1;
    if (r.interrupted === 1) interruptedRunCount += 1;
  }

  const elapsedMs = goal.started_at ? Math.max(0, (goal.ended_at ?? nowTs) - goal.started_at) : 0;
  const maxCostMicroUsd = budget.maxCostMicroUsd ?? null;
  const overWall = budget.maxWallMs > 0 && elapsedMs > budget.maxWallMs;
  const overCost = maxCostMicroUsd !== null && totalCostMicroUsd > maxCostMicroUsd;
  const exhausted = overWall || overCost;
  const reason = overWall
    ? `Goal wall-clock budget exceeded (${elapsedMs}ms > ${budget.maxWallMs}ms)`
    : overCost
      ? `Goal cost budget exceeded (${totalCostMicroUsd} > ${maxCostMicroUsd} micro-USD)`
      : null;

  return {
    elapsedMs,
    maxWallMs: budget.maxWallMs,
    totalCostMicroUsd,
    maxCostMicroUsd,
    overWall,
    overCost,
    exhausted,
    reason,
    unknownUsageCount,
    interruptedRunCount,
  };
}

/**
 * Thin DB collector feeding `buildGoalStopHandoff()` so every call site (detail API, summary export,
 * `haltGoalForBudget`, `finalizeGoalPass`, `escalateConflict`) produces the exact same 4-section block.
 */
export function collectGoalStopHandoff(
  core: ControlPlane,
  goal: Pick<GoalRow, 'id' | 'title' | 'state' | 'base_sha' | 'merged_tree_sha' | 'error' | 'dispatch_paused' | 'started_at' | 'ended_at'>,
  nodes: readonly GoalNodeRow[],
  mergeAttempts: readonly HandoffMergeAttemptLike[],
  budget: Pick<GoalBudgetEnvelope, 'maxWallMs' | 'maxCostMicroUsd'>,
  nowTs: number,
  precomputedBudgetStatus?: GoalBudgetStatus,
): GoalStopHandoff | null {
  if (!isStopHandoffState(goal.state)) return null;
  const budgetStatus = precomputedBudgetStatus ?? computeGoalBudgetStatus(core, goal, budget, nowTs);

  const nodeEvidence: HandoffNodeEvidenceInput[] = nodes.map((node) => {
    const runRow = node.latest_run_id
      ? (core.storage.db.prepare(
          'SELECT id, state, result_tree_sha, summary FROM task_runs WHERE id = ?',
        ).get(node.latest_run_id) as { id: string; state: RunState; result_tree_sha: string | null; summary: string | null } | undefined)
      : undefined;

    const ckptRow = node.latest_run_id
      ? (core.storage.db.prepare(
          "SELECT tree_sha, payload_json FROM task_run_events WHERE run_id = ? AND kind = 'checkpoint' AND tree_sha IS NOT NULL ORDER BY seq DESC LIMIT 1",
        ).get(node.latest_run_id) as { tree_sha: string; payload_json: string | null } | undefined)
      : undefined;

    let latestCheckpointTrigger: string | null = null;
    if (ckptRow?.payload_json) {
      try {
        const parsed = JSON.parse(ckptRow.payload_json) as { trigger?: unknown };
        if (typeof parsed.trigger === 'string') latestCheckpointTrigger = parsed.trigger;
      } catch {
        // ignore
      }
    }

    const vRow = node.latest_run_id
      ? (core.storage.db.prepare(
          'SELECT tree_sha, verdict, passed_checks, total_checks, reasons_json FROM run_truth_verdicts WHERE run_id = ?',
        ).get(node.latest_run_id) as {
          tree_sha: string;
          verdict: TruthVerdictLevel;
          passed_checks: number;
          total_checks: number;
          reasons_json: string;
        } | undefined)
      : undefined;

    return {
      node,
      latestRunState: runRow?.state ?? null,
      latestRunTreeSha: runRow?.result_tree_sha ?? null,
      latestCheckpointTreeSha: ckptRow?.tree_sha ?? null,
      latestCheckpointTrigger,
      latestRunSummary: runRow?.summary ?? null,
      verdict: vRow
        ? {
            treeSha: vRow.tree_sha,
            verdict: vRow.verdict,
            passedChecks: Number(vRow.passed_checks),
            totalChecks: Number(vRow.total_checks),
            reasons: JSON.parse(vRow.reasons_json) as string[],
          }
        : null,
    };
  });

  return buildGoalStopHandoff({
    goal,
    nodeEvidence,
    mergeAttempts,
    budget,
    budgetStatus,
  });
}
