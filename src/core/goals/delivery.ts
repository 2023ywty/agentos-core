import { randomUUID } from 'node:crypto';
import { CoreError } from '../../domain/errors.js';
import type {
  GoalMergeAttemptDetail,
  GoalNodeRow,
  GoalRow,
  GoalTotalTruthSummary,
  TaskRunRow,
  TruthVerdictLevel,
  WriteEnforcementMode,
} from '../../domain/types.js';
import { sanitizeErrorForAgent } from '../../runtime/log-rotator.js';
import type { ControlPlane } from '../control-plane.js';
import { computeTruthVerdict, evaluateChecksAgainstSnapshot } from '../truth-grader.js';
import { collectExcludedNodeIds } from './queries.js';
import {
  combineWriteEnforcement,
  insertMergeAttempt,
  pickResolverHarness,
  updateMergeAttempt,
} from './resolver-runner.js';
import {
  classifyRunAudits,
  readGoalMergeAttempts,
  readGoalNodes,
  readGoalOrThrow,
  type GoalApplyBranchResult,
  type GoalDeliveryDiffView,
  type GoalDetailView,
  type GoalFixTruthOptions,
} from './shared.js';
import { buildSummaryMarkdown } from './summary.js';

export async function evaluateGoalTotalTruth(
  core: ControlPlane,
  now: () => number,
  goal: GoalRow,
  mergedTreeSha: string,
  mergedNodes: readonly GoalNodeRow[],
  resolverRunIds: readonly string[],
  writeEnforcement: WriteEnforcementMode,
): Promise<GoalTotalTruthSummary> {
  const { project, profile } = core.projects.getTruthProfile(goal.project_id);
  const startTs = now();

  const diffText = await core.ledger.diffFromRunBase(project.workspace_root, goal.base_sha, mergedTreeSha);
  const changedFiles = await core.ledger.listChangedFiles(project.workspace_root, goal.base_sha, mergedTreeSha);

  const ignoredSet = new Set<string>();
  let hardDenialTotal = 0;
  const runIdsToInspect = [
    ...mergedNodes.map((n) => n.latest_run_id).filter((id): id is string => Boolean(id)),
    ...resolverRunIds,
  ];
  for (const rid of runIdsToInspect) {
    const evRows = core.storage.db
      .prepare('SELECT ignored_touched_json FROM task_run_events WHERE run_id = ? AND ignored_touched_json IS NOT NULL')
      .all(rid) as Array<{ ignored_touched_json: string }>;
    for (const er of evRows) {
      try {
        for (const p of JSON.parse(er.ignored_touched_json) as string[]) ignoredSet.add(p);
      } catch { /* ignore */ }
    }
    hardDenialTotal += classifyRunAudits(core, rid).hardDenialCount;
  }
  const ignoredTouched = [...ignoredSet].sort();

  const results = profile.checks.length > 0
    ? await evaluateChecksAgainstSnapshot({
        ledger: core.ledger,
        workspaceRoot: project.workspace_root,
        runBase: goal.base_sha,
        resultTreeSha: mergedTreeSha,
        diff: { diff: diffText, changedFiles, ignoredTouched },
        checks: profile.checks,
        fallbackScopePaths: [],
        allowUnscopedPathsPass: true,
      })
    : [];

  const computed = computeTruthVerdict({
    profile,
    results,
    changedFiles,
    ignoredTouched,
    auditDenialCount: hardDenialTotal,
    writeEnforcement,
  });

  return {
    treeSha: mergedTreeSha,
    verdict: computed.verdict,
    passedChecks: results.filter((r) => r.passed).length,
    totalChecks: results.length,
    reasons: computed.reasons,
    results,
    changedFiles,
    ignoredTouched,
    writeEnforcement,
    durationMs: Math.max(0, now() - startTs),
    evaluatedAt: now(),
  };
}

/**
 * Decision #4 (v1.2-a): Manual integration-fix Agent run when total truth returns `red`
 * after a clean/resolved merge. Preserves previous `merged_tree_sha` on failure and
 * NEVER mutates individual child nodes' original `result_tree_sha`.
 */
export async function runGoalTruthFix(params: {
  core: ControlPlane;
  now: () => number;
  reducingGoals: Set<string>;
  waitForRunSettled: (goalId: string, runId: string, timeoutMs: number) => Promise<TaskRunRow>;
  getGoalDetail: (goalId: string) => GoalDetailView;
  goalId: string;
  options?: GoalFixTruthOptions;
}): Promise<GoalDetailView> {
  const { core, now, reducingGoals, waitForRunSettled, getGoalDetail, goalId, options = {} } = params;
  if (reducingGoals.has(goalId)) {
    throw new CoreError(409, `Goal ${goalId.slice(0, 8)} is currently reducing`);
  }
  const goal = readGoalOrThrow(core, goalId);
  if (goal.state !== 'review_required' || !goal.merged_tree_sha) {
    throw new CoreError(409, 'Manual truth-fix requires a goal in review_required with an existing merged_tree_sha');
  }

  const fixer = pickResolverHarness(core, goal, options.harnessId);
  if (!fixer || fixer.adapterKind === 'proposal') {
    throw new CoreError(422, 'Manual truth-fix requires an enabled ACP (or fake) harness');
  }

  const { project, profile } = core.projects.getTruthProfile(goal.project_id);
  const nodes = readGoalNodes(core, goalId);
  const prevAttempts = readGoalMergeAttempts(core, goalId);
  const prevTruth = [...prevAttempts].reverse().find((a) => a.parsedDetail?.totalTruth)?.parsedDetail?.totalTruth ?? null;
  const prevWe: WriteEnforcementMode = prevTruth?.writeEnforcement ?? 'client-fenced';
  const baseMergedTree = goal.merged_tree_sha;

  const failedLines = prevTruth
    ? prevTruth.results.filter((r) => !r.passed).map((r) => `- [${r.kind}] ${sanitizeErrorForAgent(r.detail, 400)}`)
    : ['(no prior truth results recorded)'];
  const nodeLines = nodes
    .filter((n) => n.state === 'succeeded')
    .map((n) => `- [${n.node_key}] ${n.title}: ${n.deliverable || n.objective.slice(0, 160)}`);
  const instruction = [
    `# Goal Integration Truth Fix: ${goal.title}`,
    goal.objective.slice(0, 1000),
    '',
    'The Git 3-way merge succeeded cleanly, but project-level total truth checks failed (semantic integration issue).',
    'Fix the integration failures directly with minimal, focused changes.',
    '',
    '## Failed Truth Checks',
    ...failedLines,
    '',
    '## Merged Sub-Goals',
    ...nodeLines,
    ...(options.instruction?.trim() ? ['', '## Additional Owner Guidance', options.instruction.trim()] : []),
  ].join('\n');

  const entered = core.storage.db.prepare(
    "UPDATE goals SET state = 'reducing', error = NULL, version = version + 1 WHERE id = ? AND state = 'review_required'",
  ).run(goalId);
  if (Number(entered.changes) !== 1) {
    throw new CoreError(409, `Goal ${goalId.slice(0, 8)} changed state concurrently`);
  }

  reducingGoals.add(goalId);
  let activeRecId: string | null = null;
  const initDetail: GoalMergeAttemptDetail = {
    phase: 'semantic_fix',
    resolverHarnessId: fixer.harnessId,
    writeEnforcement: prevWe,
    message: `Manual semantic truth-fix dispatched via ${fixer.harnessId}`,
  };
  try {
    const rec = insertMergeAttempt(core, now, goalId, 'ai_resolve', 'running', [], null, initDetail);
    activeRecId = rec.id;
    const fixBaseCommit = await core.ledger.createSyntheticCommit(
      project.workspace_root, baseMergedTree, goal.base_sha, `agentos: truth-fix base r${rec.round}`,
    );
    await core.ledger.pinRef(project.workspace_root, `refs/agentos/goals/${goalId}/r${rec.round}-base`, fixBaseCommit);

    const submitted = await core.submitTask(
      {
        projectId: goal.project_id,
        title: `[${goal.title.slice(0, 32)} · fix-truth r${rec.round}]`,
        description: instruction,
        acceptance: 'Pass all project total truth checks',
        acceptanceKind: 'evidence-review',
        paths: [],
        harnessId: fixer.harnessId,
        approvalBaseOverride: goal.base_sha,
        runBaseOverride: fixBaseCommit,
      },
      `goal-fix-${goal.id.slice(0, 8)}-r${rec.round}-${randomUUID().slice(0, 6)}`,
    );
    core.storage.db.prepare('UPDATE goal_merge_attempts SET resolver_run_id = ? WHERE id = ?').run(submitted.runId, rec.id);

    const timeoutMs = fixer.policy.timeoutMs && fixer.policy.timeoutMs > 0
      ? fixer.policy.timeoutMs + 30_000
      : 30 * 60_000;
    const settled = await waitForRunSettled(goalId, submitted.runId, timeoutMs);

    const curGoal = readGoalOrThrow(core, goalId);
    if (curGoal.state !== 'reducing') {
      updateMergeAttempt(core, rec.id, 'failed', null, { ...initDetail, message: 'Goal stopped during semantic truth-fix' }, { endedAt: now(), interrupted: true });
      activeRecId = null;
      return getGoalDetail(goalId);
    }
    if (settled.state !== 'succeeded' || !settled.result_tree_sha) {
      const errMsg = settled.error ?? `Truth-fix run ended in state=${settled.state}`;
      updateMergeAttempt(core, rec.id, 'failed', baseMergedTree, { ...initDetail, message: errMsg }, { endedAt: now() });
      activeRecId = null;
      core.storage.db.prepare(
        "UPDATE goals SET state = 'review_required', error = ?, version = version + 1 WHERE id = ? AND state = 'reducing'",
      ).run(errMsg.slice(0, 500), goalId);
      return getGoalDetail(goalId);
    }

    core.storage.db.prepare(
      "UPDATE tasks SET state = 'completed', version = version + 1 WHERE id = ? AND state = 'review_required'",
    ).run(settled.task_id);

    const nextTree = settled.result_tree_sha;
    const nextWe = combineWriteEnforcement(prevWe, settled.write_enforcement);
    const mergedCommit = await core.ledger.createSyntheticCommit(project.workspace_root, nextTree, goal.base_sha, `agentos: truth-fix merged r${rec.round}`);
    await core.ledger.pinRef(project.workspace_root, `refs/agentos/goals/${goalId}/merged`, mergedCommit);

    const mergedNodes = nodes.filter((n) => n.state === 'succeeded' && n.output_mode === 'workspace' && Boolean(n.result_tree_sha));
    const allResolverRuns = [...prevAttempts.map((a) => a.resolver_run_id).filter((id): id is string => Boolean(id)), settled.id];
    const totalTruth = await evaluateGoalTotalTruth(core, now, goal, nextTree, mergedNodes, allResolverRuns, nextWe);

    updateMergeAttempt(core, rec.id, 'succeeded', nextTree, {
      ...initDetail,
      writeEnforcement: nextWe,
      totalTruth,
      message: `Semantic truth-fix via ${fixer.harnessId}: ${totalTruth.verdict} (${totalTruth.passedChecks}/${totalTruth.totalChecks})`,
    }, { endedAt: now() });
    activeRecId = null;

    const hasDegraded = nodes.some((n) => n.state === 'degraded' || n.state === 'blocked_safety');
    const hasSkippedCritical = nodes.some((n) => n.state === 'skipped' && n.criticality === 'critical');
    const finalVerdict: TruthVerdictLevel = totalTruth.verdict === 'red'
      ? 'red'
      : totalTruth.verdict === 'amber' || hasDegraded || hasSkippedCritical
        ? 'amber'
        : 'green';
    const allAttempts = readGoalMergeAttempts(core, goalId);
    const summaryMd = buildSummaryMarkdown({ ...goal, state: 'review_required', merged_tree_sha: nextTree, verdict: finalVerdict }, nodes, allAttempts, totalTruth);

    core.storage.transaction(() => {
      core.storage.db.prepare(`
        UPDATE goals
        SET state = 'review_required', merged_tree_sha = ?, verdict = ?, error = NULL,
            summary_markdown = ?, ended_at = ?, version = version + 1
        WHERE id = ? AND state = 'reducing'
      `).run(nextTree, finalVerdict, summaryMd, now(), goalId);
      core.events.emit({
        type: 'goal.review_required',
        projectId: goal.project_id,
        payload: {
          goalId,
          state: 'review_required',
          verdict: finalVerdict,
          notifySuppressed: finalVerdict === 'green' && profile.notifyMode === 'exception_only',
          mergedTreeSha: nextTree,
          changedFilesCount: totalTruth.changedFiles.length,
          aiRounds: allAttempts.filter((a) => a.strategy === 'ai_resolve').length,
          truthPassed: totalTruth.passedChecks,
          truthTotal: totalTruth.totalChecks,
          truthReasons: totalTruth.reasons,
          writeEnforcement: nextWe,
          succeeded: nodes.filter((n) => n.state === 'succeeded').length,
          total: nodes.length,
        },
      });
    });

    return getGoalDetail(goalId);
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (activeRecId) {
      updateMergeAttempt(core, activeRecId, 'failed', baseMergedTree, {
        ...initDetail,
        message: `Truth-fix aborted: ${errMsg}`.slice(0, 500),
      }, { endedAt: now() });
    }
    core.storage.db.prepare(
      "UPDATE goals SET state = 'review_required', error = ?, version = version + 1 WHERE id = ? AND state = 'reducing'",
    ).run(`Truth-fix failed: ${errMsg}`.slice(0, 500), goalId);
    throw err;
  } finally {
    reducingGoals.delete(goalId);
  }
}

export async function reverifyGoalTotalTruth(
  core: ControlPlane,
  now: () => number,
  getGoalDetail: (goalId: string) => GoalDetailView,
  goalId: string,
): Promise<GoalDetailView> {
  const goal = readGoalOrThrow(core, goalId);
  if (!goal.merged_tree_sha) throw new CoreError(409, 'Goal has no merged_tree_sha to verify');
  const nodes = readGoalNodes(core, goalId);
  const attempts = readGoalMergeAttempts(core, goalId);
  const prevWe: WriteEnforcementMode =
    [...attempts].reverse().find((a) => a.parsedDetail?.writeEnforcement)?.parsedDetail?.writeEnforcement ?? 'client-fenced';
  const mergedNodes = nodes.filter((n) => n.state === 'succeeded' && n.output_mode === 'workspace' && Boolean(n.result_tree_sha));
  const resolverIds = attempts.map((a) => a.resolver_run_id).filter((id): id is string => Boolean(id));
  const totalTruth = await evaluateGoalTotalTruth(core, now, goal, goal.merged_tree_sha, mergedNodes, resolverIds, prevWe);

  insertMergeAttempt(core, now, goalId, 'deterministic', 'succeeded', [], goal.merged_tree_sha, {
    phase: 'total_truth',
    mergedNodeIds: mergedNodes.map((m) => m.id),
    mergedNodeKeys: mergedNodes.map((m) => m.node_key),
    excludedNodeIds: collectExcludedNodeIds(nodes),
    writeEnforcement: prevWe,
    totalTruth,
    message: `Manual total truth re-check: ${totalTruth.verdict} (${totalTruth.passedChecks}/${totalTruth.totalChecks})`,
  });

  const hasDegraded = nodes.some((n) => n.state === 'degraded' || n.state === 'blocked_safety');
  const hasSkippedCritical = nodes.some((n) => n.state === 'skipped' && n.criticality === 'critical');
  const verdict: TruthVerdictLevel = totalTruth.verdict === 'red'
    ? 'red'
    : totalTruth.verdict === 'amber' || hasDegraded || hasSkippedCritical
      ? 'amber'
      : 'green';
  const summaryMd = buildSummaryMarkdown({ ...goal, verdict }, nodes, readGoalMergeAttempts(core, goalId), totalTruth);
  core.storage.db.prepare('UPDATE goals SET verdict = ?, summary_markdown = ?, version = version + 1 WHERE id = ?')
    .run(verdict, summaryMd, goalId);

  return getGoalDetail(goalId);
}

export async function readGoalDiff(core: ControlPlane, goalId: string): Promise<GoalDeliveryDiffView> {
  const goal = readGoalOrThrow(core, goalId);
  const project = core.projects.get(goal.project_id);
  const mergeAttempts = readGoalMergeAttempts(core, goalId);
  const totalTruth = goal.merged_tree_sha
    ? ([...mergeAttempts].reverse().find((a) => a.parsedDetail?.totalTruth?.treeSha === goal.merged_tree_sha)?.parsedDetail?.totalTruth ?? null)
    : null;
  const writeEnforcement = totalTruth?.writeEnforcement
    ?? [...mergeAttempts].reverse().find((a) => a.parsedDetail?.writeEnforcement)?.parsedDetail?.writeEnforcement
    ?? null;
  if (!goal.merged_tree_sha) {
    return { goalId: goal.id, baseSha: goal.base_sha, mergedTreeSha: null, diff: '', changedFiles: [], writeEnforcement, totalTruth, mergeAttempts };
  }
  const diff = await core.ledger.diffFromRunBase(project.workspace_root, goal.base_sha, goal.merged_tree_sha);
  const changedFiles = await core.ledger.listChangedFiles(project.workspace_root, goal.base_sha, goal.merged_tree_sha);
  return { goalId: goal.id, baseSha: goal.base_sha, mergedTreeSha: goal.merged_tree_sha, diff, changedFiles, writeEnforcement, totalTruth, mergeAttempts };
}

export async function exportGoalMergedPatch(core: ControlPlane, goalId: string) {
  const view = await readGoalDiff(core, goalId);
  if (!view.mergedTreeSha) throw new CoreError(409, `Goal ${goalId.slice(0, 8)} has no merged snapshot to export`);
  if (!view.diff) throw new CoreError(404, `Goal ${goalId.slice(0, 8)} merged snapshot has zero file diff`);
  return {
    filename: `agentos-goal-${goalId.slice(0, 8)}.patch`,
    baseSha: view.baseSha,
    mergedTreeSha: view.mergedTreeSha,
    patch: view.diff,
    changedFiles: view.changedFiles,
  };
}

/**
 * Decision #6 (v1.2-a): Decoupled from `acceptGoal` — creates isolated branch
 * `agentos/goal-<shortId>` (customizable), rejects zero-change / protected / existing branches,
 * and leaves `goals.state` unchanged.
 */
export async function applyGoalMergedBranch(
  core: ControlPlane,
  goalId: string,
  branchName?: string,
): Promise<GoalApplyBranchResult> {
  const goal = readGoalOrThrow(core, goalId);
  if (!goal.merged_tree_sha) throw new CoreError(409, `Goal ${goalId.slice(0, 8)} has no merged_tree_sha to apply`);
  const project = core.projects.get(goal.project_id);
  const changedFiles = await core.ledger.listChangedFiles(project.workspace_root, goal.base_sha, goal.merged_tree_sha);
  if (changedFiles.length === 0) {
    throw new CoreError(409, `Goal ${goalId.slice(0, 8)} produced zero file changes; refusing empty branch commit`);
  }
  const resolvedBranch = branchName?.trim() || `agentos/goal-${goal.id.slice(0, 8)}`;
  const commitMessage = `agentos(goal): ${goal.title}\n\nGoal-Id: ${goal.id}\nBase-Sha: ${goal.base_sha}\nMerged-Tree: ${goal.merged_tree_sha}`;
  const applied = await core.ledger.applyTreeToBranch(
    project.workspace_root, goal.base_sha, goal.merged_tree_sha, resolvedBranch, commitMessage,
  );
  core.storage.transaction(() => {
    core.events.emit({
      type: 'goal.branch_applied',
      projectId: goal.project_id,
      payload: {
        goalId: goal.id, branchName: applied.branchName, commitSha: applied.commitSha,
        treeSha: applied.treeSha, changedFilesCount: changedFiles.length,
      },
    });
  });
  return { goalId: goal.id, ...applied, changedFiles };
}
