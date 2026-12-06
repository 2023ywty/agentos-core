import { CoreError } from '../../domain/errors.js';
import type {
  EvalCheckSpec,
  GoalConflictItem,
  GoalNodeRow,
  GoalRow,
  GoalTotalTruthSummary,
  TaskRunRow,
  TruthVerdictLevel,
  WriteEnforcementMode,
} from '../../domain/types.js';
import type { ControlPlane } from '../control-plane.js';
import { computeNodeLayers } from './dag.js';
import {
  ACTIVE_NODE_STATES,
  classifyRunAudits,
  inspectRunResumability,
  parseBudget,
  readGoalEdges,
  readGoalMergeAttempts,
  type GoalDetailView,
  type GoalListItem,
  type GoalMergeAttemptView,
  type GoalNodeCheckpointItem,
  type GoalNodeRunSummary,
} from './shared.js';

export function collectExcludedNodeIds(nodes: readonly GoalNodeRow[]): string[] {
  return nodes
    .filter((n) => n.failure_category === 'conflict' && (n.state === 'degraded' || n.state === 'skipped') && Boolean(n.result_tree_sha))
    .map((n) => n.id);
}

export function computeGoalTotalCostMicroUsd(core: ControlPlane, goalId: string): number {
  const nodeCost = core.storage.db.prepare(`
    SELECT COALESCE(SUM(r.cost_micro_usd), 0) AS c
    FROM goal_nodes n
    JOIN task_runs r ON r.task_id = n.task_id
    WHERE n.goal_id = ? AND n.task_id IS NOT NULL
  `).get(goalId) as { c: number };
  const resolverCost = core.storage.db.prepare(`
    SELECT COALESCE(SUM(r.cost_micro_usd), 0) AS c
    FROM goal_merge_attempts a
    JOIN task_runs r ON r.id = a.resolver_run_id
    WHERE a.goal_id = ? AND a.resolver_run_id IS NOT NULL
  `).get(goalId) as { c: number };
  return Number(nodeCost.c) + Number(resolverCost.c);
}

export function deriveDetailReduceFields(
  goal: GoalRow,
  nodes: readonly GoalNodeRow[],
  mergeAttempts: readonly GoalMergeAttemptView[],
): {
  totalTruth: GoalTotalTruthSummary | null;
  writeEnforcement: WriteEnforcementMode | null;
  activeConflicts: GoalDetailView['activeConflicts'];
  mergedChangedFiles: string[];
  excludedNodeIds: string[];
  hasWorkspaceChanges: boolean;
} {
  const totalTruth = goal.merged_tree_sha
    ? ([...mergeAttempts].reverse().find((a) => a.parsedDetail?.totalTruth?.treeSha === goal.merged_tree_sha)?.parsedDetail?.totalTruth ?? null)
    : null;
  const writeEnforcement = totalTruth?.writeEnforcement
    ?? [...mergeAttempts].reverse().find((a) => a.parsedDetail?.writeEnforcement)?.parsedDetail?.writeEnforcement
    ?? null;
  const excludedNodeIds = collectExcludedNodeIds(nodes);
  const hasWorkspaceChanges = Boolean(goal.merged_tree_sha)
    || nodes.some((n) => n.output_mode === 'workspace' && Boolean(n.result_tree_sha));

  let activeConflicts: GoalDetailView['activeConflicts'] = null;
  if (goal.state === 'conflict_escalated') {
    const latestConflict = [...mergeAttempts].reverse().find((a) => a.state === 'conflict');
    if (latestConflict) {
      const pd = latestConflict.parsedDetail;
      const items: GoalConflictItem[] = pd?.conflictMeta && pd.conflictMeta.length > 0
        ? pd.conflictMeta
        : latestConflict.conflictFiles.map((p) => ({
            path: p,
            kind: 'text',
            oursExists: true,
            theirsExists: true,
          }));
      activeConflicts = {
        nodeId: pd?.nodeId ?? null,
        nodeKey: pd?.nodeKey ?? null,
        round: latestConflict.round,
        items,
        oursTreeSha: pd?.oursTreeSha ?? null,
        theirsTreeSha: pd?.theirsTreeSha ?? null,
        conflictedTreeSha: pd?.conflictedTreeSha ?? latestConflict.result_tree_sha ?? null,
        message: pd?.message ?? goal.error ?? null,
      };
    } else {
      activeConflicts = {
        nodeId: null,
        nodeKey: null,
        round: mergeAttempts[mergeAttempts.length - 1]?.round ?? 0,
        items: [],
        oursTreeSha: null,
        theirsTreeSha: null,
        conflictedTreeSha: null,
        message: goal.error ?? 'Reduce interrupted; click Re-merge to retry.',
      };
    }
  }

  return {
    totalTruth,
    writeEnforcement,
    activeConflicts,
    mergedChangedFiles: totalTruth?.changedFiles ?? [],
    excludedNodeIds,
    hasWorkspaceChanges,
  };
}

export function queryGoalList(
  core: ControlPlane,
  maxConcurrentRuns: number,
  projectId?: string,
): GoalListItem[] {
  const rows = core.storage.db.prepare(`
    SELECT g.*, p.name AS project_name
    FROM goals g
    JOIN projects p ON p.id = g.project_id
    WHERE (? IS NULL OR g.project_id = ?)
    ORDER BY
      CASE g.state
        WHEN 'awaiting_approval' THEN 0
        WHEN 'conflict_escalated' THEN 0
        WHEN 'partial_failed' THEN 0
        WHEN 'review_required' THEN 0
        WHEN 'running' THEN 1
        WHEN 'reducing' THEN 1
        WHEN 'drafting' THEN 1
        ELSE 2
      END,
      g.created_at DESC
    LIMIT 100
  `).all(projectId ?? null, projectId ?? null) as unknown as Array<GoalRow & { project_name: string }>;

  const countStmt = core.storage.db.prepare(
    'SELECT state, COUNT(*) AS c FROM goal_nodes WHERE goal_id = ? GROUP BY state',
  );

  return rows.map((g) => {
    const grouped = countStmt.all(g.id) as Array<{ state: string; c: number }>;
    const counts = { total: 0, succeeded: 0, running: 0, degraded: 0, failed: 0, blocked: 0, pending: 0, skipped: 0 };
    for (const row of grouped) {
      const c = Number(row.c);
      counts.total += c;
      if (row.state === 'succeeded') counts.succeeded += c;
      else if (row.state === 'running' || row.state === 'retrying') counts.running += c;
      else if (row.state === 'degraded') counts.degraded += c;
      else if (row.state === 'failed' || row.state === 'blocked_safety') counts.failed += c;
      else if (row.state === 'blocked') counts.blocked += c;
      else if (row.state === 'skipped') counts.skipped += c;
      else counts.pending += c;
    }
    return { ...g, budget: parseBudget(g.budget_json, maxConcurrentRuns), node_counts: counts };
  });
}

export function queryGoalDetail(
  core: ControlPlane,
  maxConcurrentRuns: number,
  now: () => number,
  goalId: string,
): GoalDetailView {
  const goal = core.storage.db.prepare(`
    SELECT g.*, p.name AS project_name
    FROM goals g
    JOIN projects p ON p.id = g.project_id
    WHERE g.id = ?
  `).get(goalId) as (GoalRow & { project_name: string }) | undefined;
  if (!goal) throw new CoreError(404, `Goal not found: ${goalId}`);

  const rawNodes = core.storage.db.prepare(`
    SELECT n.*,
           r.state AS run_state, r.duration_ms, r.token_in, r.token_out, r.token_source,
           r.cost_micro_usd, r.write_enforcement,
           v.verdict AS truth_verdict, v.passed_checks AS truth_passed, v.total_checks AS truth_total
    FROM goal_nodes n
    LEFT JOIN task_runs r ON r.id = n.latest_run_id
    LEFT JOIN run_truth_verdicts v ON v.run_id = n.latest_run_id
    WHERE n.goal_id = ?
    ORDER BY n.ordinal ASC
  `).all(goalId) as unknown as Array<GoalNodeRow & {
    run_state: string | null; duration_ms: number | null; token_in: number | null; token_out: number | null;
    token_source: string | null; cost_micro_usd: number | null; write_enforcement: string | null;
    truth_verdict: TruthVerdictLevel | null; truth_passed: number | null; truth_total: number | null;
  }>;

  const edges = readGoalEdges(core, goalId);
  const mergeAttempts = readGoalMergeAttempts(core, goalId);
  const layers = computeNodeLayers(rawNodes, edges);
  const keyById = new Map(rawNodes.map((n) => [n.id, n.node_key]));
  const budget = parseBudget(goal.budget_json, maxConcurrentRuns);

  let goalTotalToolCalls = 0;
  let goalTotalTokenIn = 0;
  let goalTotalTokenOut = 0;
  let goalTotalCostMicroUsd = 0;
  let goalHasContextDelta = false;

  const nodes = rawNodes.map((n) => {
    const dependsOn = edges.filter((e) => e.to_node_id === n.id).map((e) => e.from_node_id);
    const {
      run_state, duration_ms, token_in, token_out, token_source,
      cost_micro_usd, write_enforcement, truth_verdict, truth_passed, truth_total,
      ...baseNode
    } = n;

    const taskRuns = n.task_id
      ? (core.storage.db.prepare(
          'SELECT * FROM task_runs WHERE task_id = ? ORDER BY attempt_no DESC LIMIT 12',
        ).all(n.task_id) as unknown as TaskRunRow[])
      : [];

    let nodeToolCalls = 0;
    let nodeTokenIn = 0;
    let nodeTokenOut = 0;
    let nodeCost = 0;
    let nodeHasContextDelta = false;

    const runs: GoalNodeRunSummary[] = taskRuns.map((r) => {
      const tc = Number((core.storage.db
        .prepare("SELECT COUNT(*) AS c FROM task_run_events WHERE run_id = ? AND kind = 'tool_call'")
        .get(r.id) as { c: number }).c);
      const audits = classifyRunAudits(core, r.id);
      const res = inspectRunResumability(core, r);
      nodeToolCalls += tc;
      nodeTokenIn += Number(r.token_in ?? 0);
      nodeTokenOut += Number(r.token_out ?? 0);
      nodeCost += Number(r.cost_micro_usd ?? 0);
      if (r.token_source === 'context-delta' || r.token_source === 'mixed') nodeHasContextDelta = true;
      return {
        id: r.id, attemptNo: r.attempt_no, harnessId: r.harness_id, state: r.state,
        durationMs: r.duration_ms, tokenIn: r.token_in, tokenOut: r.token_out,
        tokenSource: r.token_source, costMicroUsd: r.cost_micro_usd, toolCallCount: tc,
        hardDenialCount: audits.hardDenialCount, advisoryAuditCount: audits.advisoryAuditCount,
        hasSummary: Boolean(r.summary && r.summary.trim()), summaryLen: r.summary ? r.summary.length : 0,
        resultTreeSha: r.result_tree_sha, error: r.error, experimentGroupId: r.experiment_group_id,
        canResumeL1: res.canResumeL1, canResumeL2: res.canResumeL2, createdAt: r.created_at, endedAt: r.ended_at,
      };
    });

    const checkpoints: GoalNodeCheckpointItem[] = n.task_id
      ? (core.storage.db.prepare(`
          SELECT e.run_id, r.attempt_no, r.harness_id, e.seq, e.tree_sha, e.payload_json, e.created_at AS occurred_at
          FROM task_run_events e
          JOIN task_runs r ON r.id = e.run_id
          WHERE r.task_id = ? AND e.kind = 'checkpoint' AND e.tree_sha IS NOT NULL
          ORDER BY r.attempt_no DESC, e.seq DESC
          LIMIT 40
        `).all(n.task_id) as Array<{
          run_id: string; attempt_no: number; harness_id: string; seq: number;
          tree_sha: string; payload_json: string | null; occurred_at: number;
        }>).map((c) => {
          let trigger: string | null = null;
          if (c.payload_json) {
            try {
              const p = JSON.parse(c.payload_json) as { trigger?: string };
              trigger = typeof p.trigger === 'string' ? p.trigger : null;
            } catch { /* ignore */ }
          }
          return {
            runId: c.run_id, attemptNo: c.attempt_no, harnessId: c.harness_id,
            seq: c.seq, treeSha: c.tree_sha, trigger, occurredAt: c.occurred_at,
          };
        })
      : [];

    const latestAudit = n.latest_run_id
      ? classifyRunAudits(core, n.latest_run_id)
      : { hardDenialCount: 0, advisoryAuditCount: 0, details: [] };
    const advisoryAuditOnly =
      run_state === 'succeeded' && latestAudit.hardDenialCount === 0 && latestAudit.advisoryAuditCount > 0;
    const pendingExpRow = n.task_id
      ? (core.storage.db.prepare(
          'SELECT id FROM experiment_groups WHERE task_id = ? AND winning_run_id IS NULL ORDER BY created_at DESC LIMIT 1',
        ).get(n.task_id) as { id: string } | undefined)
      : undefined;

    goalTotalToolCalls += nodeToolCalls;
    goalTotalTokenIn += nodeTokenIn;
    goalTotalTokenOut += nodeTokenOut;
    goalTotalCostMicroUsd += nodeCost;
    if (nodeHasContextDelta) goalHasContextDelta = true;

    return {
      ...baseNode,
      layer: layers[n.id] ?? 0,
      dependsOn,
      dependsOnKeys: dependsOn.map((id) => keyById.get(id)).filter((k): k is string => Boolean(k)),
      scopeHints: JSON.parse(n.scope_hints_json) as string[],
      checks: JSON.parse(n.checks_json) as EvalCheckSpec[],
      runState: run_state, durationMs: duration_ms, tokenIn: token_in, tokenOut: token_out,
      tokenSource: token_source, costMicroUsd: cost_micro_usd, writeEnforcement: write_enforcement,
      truthVerdict: truth_verdict, truthPassed: truth_passed, truthTotal: truth_total,
      advisoryAuditOnly, auditDetails: latestAudit.details,
      pendingExperimentGroupId: pendingExpRow?.id ?? null,
      totalToolCalls: nodeToolCalls, totalTokenIn: nodeTokenIn, totalTokenOut: nodeTokenOut,
      totalCostMicroUsd: nodeCost, hasContextDeltaEstimate: nodeHasContextDelta, runs, checkpoints,
    };
  });

  for (const att of mergeAttempts) {
    if (!att.resolver_run_id) continue;
    const rr = core.storage.db
      .prepare('SELECT token_in, token_out, token_source, cost_micro_usd FROM task_runs WHERE id = ?')
      .get(att.resolver_run_id) as Pick<TaskRunRow, 'token_in' | 'token_out' | 'token_source' | 'cost_micro_usd'> | undefined;
    if (!rr) continue;
    goalTotalTokenIn += Number(rr.token_in ?? 0);
    goalTotalTokenOut += Number(rr.token_out ?? 0);
    goalTotalCostMicroUsd += Number(rr.cost_micro_usd ?? 0);
    if (rr.token_source === 'context-delta' || rr.token_source === 'mixed') goalHasContextDelta = true;
    goalTotalToolCalls += Number((core.storage.db
      .prepare("SELECT COUNT(*) AS c FROM task_run_events WHERE run_id = ? AND kind = 'tool_call'")
      .get(att.resolver_run_id) as { c: number }).c);
  }

  const elapsedMs = goal.started_at ? Math.max(0, (goal.ended_at ?? now()) - goal.started_at) : 0;
  return {
    goal: { ...goal, budget },
    nodes,
    edges,
    mergeAttempts,
    ...deriveDetailReduceFields(goal, rawNodes, mergeAttempts),
    budgetUsage: {
      elapsedMs,
      maxWallMs: budget.maxWallMs,
      activeSlots: rawNodes.filter((n) => ACTIVE_NODE_STATES.has(n.state)).length,
      totalCostMicroUsd: Math.max(computeGoalTotalCostMicroUsd(core, goalId), goalTotalCostMicroUsd),
      totalToolCalls: goalTotalToolCalls,
      totalTokenIn: goalTotalTokenIn,
      totalTokenOut: goalTotalTokenOut,
      hasContextDeltaEstimate: goalHasContextDelta,
      nodeCount: rawNodes.length,
    },
  };
}
