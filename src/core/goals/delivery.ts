import { randomUUID } from 'node:crypto';
import { CoreError } from '../../domain/errors.js';
import type {
  BlindReviewRecord,
  EvalCheckResult,
  EvalCheckSpec,
  GoalMergeAttemptDetail,
  GoalNodeRow,
  GoalRow,
  GoalTotalTruthSummary,
  TaskRunRow,
  TruthNegativeScope,
  TruthVerdictLevel,
  WriteEnforcementMode,
} from '../../domain/types.js';
import { sanitizeErrorForAgent } from '../../runtime/log-rotator.js';
import { buildDefaultArtifactChecks, buildGroundedReworkNote } from '../artifact-verifier.js';
import {
  mergeBlindReviewPolicy,
  resolveModelFamily,
  runBlindReview,
  shouldTriggerBlindReview,
} from '../blind-reviewer.js';
import type { ControlPlane } from '../control-plane.js';
import {
  collectProtectedTestBaseOids,
  computeContractDigest,
  computeEvaluatorDigest,
  computeTruthVerdict,
  computeVerdictDigest,
  evaluateChecksAgainstSnapshot,
  findModifiedProtectedTests,
} from '../truth-grader.js';
import { collectExcludedNodeIds } from './queries.js';
import {
  combineWriteEnforcement,
  insertMergeAttempt,
  pickResolverHarness,
  updateMergeAttempt,
} from './resolver-runner.js';
import {
  classifyRunAudits,
  parseBudget,
  readGoalMergeAttempts,
  readGoalNodes,
  readGoalOrThrow,
  type GoalApplyBranchResult,
  type GoalDeliveryDiffView,
  type GoalDetailView,
  type GoalFixTruthOptions,
} from './shared.js';
import { buildSummaryMarkdown } from './summary.js';

function collectAuthorFamilies(
  core: ControlPlane,
  nodes: readonly GoalNodeRow[],
  resolverRunIds: readonly string[] = [],
): Array<string | null> {
  const familyById = new Map<string, string | null>(
    core.harnesses.list().map((h) => [h.harnessId, resolveModelFamily(h.policy)]),
  );
  const harnessIds = new Set<string>();
  for (const n of nodes) {
    if (n.harness_id) harnessIds.add(n.harness_id);
  }
  for (const rid of resolverRunIds) {
    const row = core.storage.db.prepare('SELECT harness_id FROM task_runs WHERE id = ?').get(rid) as { harness_id: string } | undefined;
    if (row?.harness_id) harnessIds.add(row.harness_id);
  }
  const seen = new Set<string | null>();
  for (const hid of harnessIds) {
    seen.add(familyById.get(hid) ?? null);
  }
  return [...seen];
}

export async function evaluateGoalTotalTruth(
  core: ControlPlane,
  now: () => number,
  goal: GoalRow,
  mergedTreeSha: string,
  mergedNodes: readonly GoalNodeRow[],
  resolverRunIds: readonly string[],
  writeEnforcement: WriteEnforcementMode,
  options: { runBlindReview?: boolean; reviewerHarnessId?: string | null; skipBlindReview?: boolean } = {},
): Promise<GoalTotalTruthSummary> {
  const { project, profile } = core.projects.getTruthProfile(goal.project_id);
  const budget = parseBudget(goal.budget_json, 4);
  const effectiveBlindPolicy = mergeBlindReviewPolicy(profile.blindReview, budget.blindReview);
  const effectiveProfile = {
    ...profile,
    ...(effectiveBlindPolicy ? { blindReview: effectiveBlindPolicy } : {}),
  };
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

  const baseEntries = profile.protectedTestPaths.length > 0 || profile.checks.some((c) => c.kind === 'artifact_paths_exist')
    ? await core.ledger.listTreeEntries(project.workspace_root, goal.base_sha)
    : new Map<string, string>();
  const targetEntries = profile.checks.some((c) => c.kind === 'artifact_paths_exist')
    ? (changedFiles.length === 0 ? baseEntries : await core.ledger.listTreeEntries(project.workspace_root, mergedTreeSha))
    : undefined;
  const protectedTestBaseOids = collectProtectedTestBaseOids(baseEntries, profile.protectedTestPaths);
  const changedWithStatus = profile.protectedTestPaths.length > 0 && changedFiles.length > 0
    ? await core.ledger.listChangedFilesWithStatus(project.workspace_root, goal.base_sha, mergedTreeSha)
    : [];
  const modifiedProtectedTests = findModifiedProtectedTests(changedWithStatus, profile.protectedTestPaths);

  const activeP2Rules = core.policies.listActiveTruthChecks(goal.project_id);
  const p2StartIdx = profile.checks.length;
  const mergedChecks: EvalCheckSpec[] = activeP2Rules.length > 0
    ? [...profile.checks, ...activeP2Rules.map((r) => r.spec.check)]
    : profile.checks;
  const effectiveProfileWithP2 = {
    ...effectiveProfile,
    checks: mergedChecks,
  };

  const results = mergedChecks.length > 0
    ? await evaluateChecksAgainstSnapshot({
        ledger: core.ledger,
        workspaceRoot: project.workspace_root,
        runBase: goal.base_sha,
        resultTreeSha: mergedTreeSha,
        diff: { diff: diffText, changedFiles, ignoredTouched },
        checks: mergedChecks,
        fallbackScopePaths: [],
        allowUnscopedPathsPass: true,
        treeEntries: targetEntries,
        sandbox: core.sandbox,
        verifierSandbox: profile.verifierSandbox,
      })
    : [];

  if (activeP2Rules.length > 0) {
    core.policies.recordTruthCheckOutcomes({
      projectId: goal.project_id,
      goalId: goal.id,
      treeSha: mergedTreeSha,
      outcomes: activeP2Rules.map((rule, i) => {
        const r = results[p2StartIdx + i];
        return {
          ruleId: rule.ruleId,
          ruleSha: rule.ruleSha,
          passed: Boolean(r?.passed),
          detail: r?.detail ?? 'missing result',
        };
      }),
    });
  }

  let blindReview: BlindReviewRecord | null = null;
  const autoTrigger = !options.skipBlindReview && shouldTriggerBlindReview(effectiveBlindPolicy, {
    scope: 'goal_post_merge',
    touchedSensitive: false,
    touchedProtectedTests: modifiedProtectedTests.length > 0,
  });
  if (options.runBlindReview || autoTrigger) {
    const pinned = options.reviewerHarnessId !== undefined
      ? options.reviewerHarnessId
      : (effectiveBlindPolicy?.reviewerHarnessId ?? null);
    blindReview = await runBlindReview(
      {
        harnesses: core.harnesses.list(),
        adapters: core.adapters,
        ledger: core.ledger,
        blobs: core.blobs,
        sandbox: core.sandbox,
        listCapabilities: (id) => core.harnesses.listCapabilities(id),
        now,
      },
      {
        deliveryMode: 'code',
        title: goal.title,
        contractDescription: goal.objective,
        acceptance: mergedNodes.map((n) => `[${n.node_key}] ${n.deliverable || n.title}`).join('; '),
        scopePaths: [],
        changedFiles,
        diffText,
        tier1Results: results,
        modifiedProtectedTests,
        workspaceRoot: project.workspace_root,
        baseSha: goal.base_sha,
        targetTreeSha: mergedTreeSha,
        authorFamilies: collectAuthorFamilies(core, mergedNodes, resolverRunIds),
        pinnedReviewerHarnessId: pinned,
        round: 1,
      },
    );
  }

  const computed = computeTruthVerdict({
    profile: effectiveProfileWithP2,
    results,
    changedFiles,
    ignoredTouched,
    auditDenialCount: hardDenialTotal,
    writeEnforcement,
    modifiedProtectedTests,
    protectedTestsLocked: protectedTestBaseOids.length,
    blindReview,
  });
  const passedKinds = new Set<EvalCheckSpec['kind']>(results.filter((r) => r.passed).map((r) => r.kind));
  const guardEval = await core.policies.evaluateHardGuardsForSnapshot({
    projectId: goal.project_id,
    workspaceRoot: project.workspace_root,
    baseSha: goal.base_sha,
    treeSha: mergedTreeSha,
    targetKind: 'goal',
    goalId: goal.id,
    passedCheckKinds: passedKinds,
  });
  if (!guardEval.passed) {
    computed.verdict = 'red';
    for (const b of guardEval.blockedRules) {
      const reason = `policy_guard_blocked:${b.ruleKey}`;
      if (!computed.reasons.includes(reason)) computed.reasons.push(reason);
    }
  }
  const contractDigest = computeContractDigest({
    kind: 'goal',
    title: goal.title,
    description: goal.objective,
    baseSha: goal.base_sha,
  });
  const evaluatorDigest = computeEvaluatorDigest({
    checks: mergedChecks,
    sensitivePaths: profile.sensitivePaths,
    protectedTestPaths: profile.protectedTestPaths,
    protectedTestBaseOids,
    blindReview: effectiveBlindPolicy ?? null,
    allowBypassGreen: profile.allowBypassGreen,
  });
  const verdictDigest = computeVerdictDigest({
    targetId: goal.id,
    treeSha: mergedTreeSha,
    verdict: computed.verdict,
    passedChecks: computed.passedChecks,
    totalChecks: computed.totalChecks,
    reasons: computed.reasons,
    results,
    contractDigest,
    evaluatorDigest,
    negativeScope: computed.negativeScope,
    blindReview,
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
    verdictDigest,
    contractDigest,
    evaluatorDigest,
    negativeScope: computed.negativeScope,
    blindReview,
    durationMs: Math.max(0, now() - startTs),
    evaluatedAt: now(),
  };
}

/**
 * Honest `green` gate for artifact-only and zero-change workspace Goals (Decision D4).
 * Never emits a hollow `green`: requires every non-skipped deliverable node to pass independent
 * host checks (default `artifact_min_structure` + `artifact_paths_exist` for `artifact` nodes)
 * OR a passing Tier 2 heterogeneous blind review; otherwise degrades honestly to `amber (unverified_no_checks)`.
 */
export async function evaluateNonWorkspaceGoalTruth(
  core: ControlPlane,
  now: () => number,
  goal: GoalRow,
  nodes: readonly GoalNodeRow[],
  options: { runBlindReview?: boolean; reviewerHarnessId?: string | null; skipBlindReview?: boolean } = {},
): Promise<GoalTotalTruthSummary> {
  const { project, profile } = core.projects.getTruthProfile(goal.project_id);
  const budget = parseBudget(goal.budget_json, 4);
  const effectiveBlindPolicy = mergeBlindReviewPolicy(profile.blindReview, budget.blindReview);
  const startTs = now();
  const baseTreeSha = await core.ledger.treeShaForCommit(project.workspace_root, goal.base_sha);
  const baseEntries = await core.ledger.listTreeEntries(project.workspace_root, baseTreeSha);
  const protectedTestBaseOids = collectProtectedTestBaseOids(baseEntries, profile.protectedTestPaths);

  const deliverableNodes = nodes.filter((n) => n.state === 'succeeded' || n.state === 'degraded');
  const results: EvalCheckResult[] = [];
  const redReasons: string[] = [];
  const amberReasons: string[] = [];
  const unverifiedNodeKeys: string[] = [];
  let commandsExecuted = false;
  let quoteCheckPartial = false;

  for (const n of deliverableNodes) {
    const existing = n.latest_run_id ? core.getRunTruthVerdict(n.latest_run_id) : null;
    if (existing && (existing.totalChecks > 0 || existing.blindReview?.status === 'passed')) {
      for (const r of existing.results) {
        results.push({ ...r, detail: `[${n.node_key}] ${r.detail}` });
        if (r.kind === 'command') commandsExecuted = true;
        if (r.meta?.partial) quoteCheckPartial = true;
      }
      if (existing.verdict === 'red') {
        redReasons.push(...existing.reasons.map((r) => `${n.node_key}:${r}`));
      } else if (existing.verdict === 'amber') {
        amberReasons.push(...existing.reasons.map((r) => `${n.node_key}:${r}`));
      }
      continue;
    }

    if (n.output_mode === 'artifact' && (n.artifact_text ?? '').trim().length > 0) {
      let nodeChecks: EvalCheckSpec[] = [];
      try {
        const parsed = JSON.parse(n.checks_json) as unknown;
        if (Array.isArray(parsed)) nodeChecks = parsed as EvalCheckSpec[];
      } catch { nodeChecks = []; }
      const defaultChecks = buildDefaultArtifactChecks(nodeChecks);
      const artResults = await evaluateChecksAgainstSnapshot({
        ledger: core.ledger,
        workspaceRoot: project.workspace_root,
        runBase: goal.base_sha,
        resultTreeSha: baseTreeSha,
        diff: { diff: '', changedFiles: [], ignoredTouched: [] },
        checks: defaultChecks,
        fallbackScopePaths: [],
        allowUnscopedPathsPass: true,
        artifactText: n.artifact_text ?? '',
        treeEntries: baseEntries,
      });
      for (const r of artResults) {
        results.push({ ...r, detail: `[${n.node_key}] ${r.detail}` });
        if (!r.passed) redReasons.push(`check_failed:${r.kind}`);
        if (r.meta?.partial) quoteCheckPartial = true;
      }
    } else {
      unverifiedNodeKeys.push(n.node_key);
      if (existing?.verdict === 'red') {
        redReasons.push(...existing.reasons.map((r) => `${n.node_key}:${r}`));
      }
    }
  }

  let blindReview: BlindReviewRecord | null = null;
  const autoTrigger = !options.skipBlindReview && shouldTriggerBlindReview(effectiveBlindPolicy, {
    scope: 'goal_post_merge',
    touchedSensitive: false,
    touchedProtectedTests: false,
  });
  if ((options.runBlindReview || autoTrigger) && deliverableNodes.length > 0) {
    const combinedArtifact = deliverableNodes
      .map((n) => `## [${n.node_key}] ${n.title}\n${(n.artifact_text ?? '').trim() || '(empty)'}`)
      .join('\n\n');
    const pinned = options.reviewerHarnessId !== undefined
      ? options.reviewerHarnessId
      : (effectiveBlindPolicy?.reviewerHarnessId ?? null);
    blindReview = await runBlindReview(
      {
        harnesses: core.harnesses.list(),
        adapters: core.adapters,
        ledger: core.ledger,
        blobs: core.blobs,
        sandbox: core.sandbox,
        listCapabilities: (id) => core.harnesses.listCapabilities(id),
        now,
      },
      {
        deliveryMode: 'artifact',
        title: goal.title,
        contractDescription: goal.objective,
        acceptance: deliverableNodes.map((n) => `[${n.node_key}] ${n.deliverable || n.title}`).join('; '),
        scopePaths: [],
        changedFiles: [],
        artifactText: combinedArtifact,
        tier1Results: results,
        workspaceRoot: project.workspace_root,
        baseSha: goal.base_sha,
        targetTreeSha: baseTreeSha,
        authorFamilies: collectAuthorFamilies(core, deliverableNodes),
        pinnedReviewerHarnessId: pinned,
        round: 1,
      },
    );
  }

  const blindPassed = Boolean(
    blindReview
    && blindReview.status === 'passed'
    && blindReview.approved
    && blindReview.p0Count === 0
    && blindReview.mechanicalCheckPassed,
  );
  if (blindReview) {
    if (blindReview.status === 'failed_p0') redReasons.push(`blind_review_p0:${blindReview.p0Count}`);
    else if (blindReview.status === 'failed_p1') amberReasons.push(`blind_review_p1:${blindReview.p1Count}`);
    else if (blindReview.status === 'same_model_family') amberReasons.push('same_model_family');
    else if (blindReview.status === 'rejected_invalid_verdict') amberReasons.push('blind_review_invalid_verdict');
    else if (blindReview.status === 'error') amberReasons.push('blind_review_error');
  }

  if (nodes.some((n) => n.state === 'degraded' || n.state === 'blocked_safety')) {
    amberReasons.push('node_degraded');
  }
  if (nodes.some((n) => n.state === 'skipped' && n.criticality === 'critical')) {
    amberReasons.push('critical_node_skipped');
  }
  if ((deliverableNodes.length === 0 || results.length === 0 || unverifiedNodeKeys.length > 0) && !blindPassed) {
    amberReasons.push('unverified_no_checks');
  }

  const passedChecks = results.filter((r) => r.passed).length;
  const totalChecks = results.length;
  let verdict: TruthVerdictLevel;
  let reasons: string[];
  if (redReasons.length > 0) {
    verdict = 'red';
    reasons = [...new Set([...redReasons, ...amberReasons])];
  } else if (amberReasons.length > 0) {
    verdict = 'amber';
    reasons = [...new Set(amberReasons)];
  } else {
    verdict = 'green';
    reasons = totalChecks > 0
      ? (blindPassed ? ['all_checks_passed', 'blind_review_passed'] : ['all_checks_passed'])
      : ['blind_review_passed'];
  }

  const negativeScope: TruthNegativeScope = {
    commandsExecuted,
    binaryInspected: Boolean(blindReview?.negativeScopeFlags.binaryInspected),
    fullRepoRead: Boolean(blindReview?.negativeScopeFlags.fullRepoRead),
    blindReviewRun: Boolean(blindReview && blindReview.status !== 'same_model_family'),
    quoteCheckPartial,
    protectedTestsLocked: protectedTestBaseOids.length,
    modifiedProtectedTestCount: 0,
    ...(blindReview?.negativeScopeFlags.diffTruncated ? { diffTruncated: true } : {}),
  };
  const contractDigest = computeContractDigest({
    kind: 'goal',
    title: goal.title,
    description: goal.objective,
    baseSha: goal.base_sha,
  });
  const evaluatorDigest = computeEvaluatorDigest({
    checks: profile.checks,
    sensitivePaths: profile.sensitivePaths,
    protectedTestPaths: profile.protectedTestPaths,
    protectedTestBaseOids,
    blindReview: effectiveBlindPolicy ?? null,
    allowBypassGreen: profile.allowBypassGreen,
  });
  const verdictDigest = computeVerdictDigest({
    targetId: goal.id,
    treeSha: baseTreeSha,
    verdict,
    passedChecks,
    totalChecks,
    reasons,
    results,
    contractDigest,
    evaluatorDigest,
    negativeScope,
    blindReview,
  });

  return {
    treeSha: baseTreeSha,
    verdict,
    passedChecks,
    totalChecks,
    reasons,
    results,
    changedFiles: [],
    ignoredTouched: [],
    writeEnforcement: 'readonly-proposal',
    verdictDigest,
    contractDigest,
    evaluatorDigest,
    negativeScope,
    blindReview,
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
  const groundedBlindNote = prevTruth?.blindReview && prevTruth.blindReview.findings.length > 0
    ? await buildGroundedReworkNote({
        headline: 'Tier 2 post-merge blind review findings to address:',
        failureDetail: prevTruth.blindReview.summary,
        checkResults: prevTruth.results,
        blindReview: prevTruth.blindReview,
        ledger: core.ledger,
        workspaceRoot: project.workspace_root,
        treeSha: baseMergedTree,
        maxChars: 3_000,
      })
    : '';
  const nodeLines = nodes
    .filter((n) => n.state === 'succeeded')
    .map((n) => `- [${n.node_key}] ${n.title}: ${n.deliverable || n.objective.slice(0, 160)}`);
  const instruction = [
    `# Goal Integration Truth Fix: ${goal.title}`,
    goal.objective.slice(0, 1000),
    '',
    'The Git 3-way merge succeeded cleanly, but project-level total truth or Tier 2 blind review flagged defects.',
    'Fix the integration failures directly with minimal, focused changes.',
    '',
    '## Failed Truth Checks',
    ...failedLines,
    ...(groundedBlindNote ? ['', groundedBlindNote] : []),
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
  options: { runBlindReview?: boolean; reviewerHarnessId?: string | null } = {},
): Promise<GoalDetailView> {
  const goal = readGoalOrThrow(core, goalId);
  const nodes = readGoalNodes(core, goalId);
  const attempts = readGoalMergeAttempts(core, goalId);
  const hasDeliverable = Boolean(goal.merged_tree_sha)
    || nodes.some((n) => n.state === 'succeeded' || n.state === 'degraded');
  if (!hasDeliverable) {
    throw new CoreError(409, 'Goal has no merged_tree_sha or deliverable node output to verify');
  }
  const prevWe: WriteEnforcementMode =
    [...attempts].reverse().find((a) => a.parsedDetail?.writeEnforcement)?.parsedDetail?.writeEnforcement
    ?? (goal.merged_tree_sha ? 'client-fenced' : 'readonly-proposal');
  const mergedNodes = nodes.filter((n) => n.state === 'succeeded' && n.output_mode === 'workspace' && Boolean(n.result_tree_sha));
  const resolverIds = attempts.map((a) => a.resolver_run_id).filter((id): id is string => Boolean(id));

  const totalTruth = goal.merged_tree_sha
    ? await evaluateGoalTotalTruth(core, now, goal, goal.merged_tree_sha, mergedNodes, resolverIds, prevWe, options)
    : await evaluateNonWorkspaceGoalTruth(core, now, goal, nodes, options);

  insertMergeAttempt(core, now, goalId, 'deterministic', 'succeeded', [], goal.merged_tree_sha ?? totalTruth.treeSha, {
    phase: 'total_truth',
    mergedNodeIds: mergedNodes.map((m) => m.id),
    mergedNodeKeys: mergedNodes.map((m) => m.node_key),
    excludedNodeIds: collectExcludedNodeIds(nodes),
    writeEnforcement: totalTruth.writeEnforcement,
    totalTruth,
    message: options.runBlindReview
      ? `Post-merge Tier 2 blind review: ${totalTruth.blindReview?.status ?? 'none'} -> ${totalTruth.verdict} (${totalTruth.passedChecks}/${totalTruth.totalChecks})`
      : `Manual total truth re-check: ${totalTruth.verdict} (${totalTruth.passedChecks}/${totalTruth.totalChecks})`,
  });

  const hasDegraded = nodes.some((n) => n.state === 'degraded' || n.state === 'blocked_safety');
  const hasSkippedCritical = nodes.some((n) => n.state === 'skipped' && n.criticality === 'critical');
  const verdict: TruthVerdictLevel = totalTruth.verdict === 'red'
    ? 'red'
    : totalTruth.verdict === 'amber' || hasDegraded || hasSkippedCritical
      ? 'amber'
      : 'green';
  const summaryMd = buildSummaryMarkdown({ ...goal, verdict }, nodes, readGoalMergeAttempts(core, goalId), totalTruth);
  // Post-merge Goal blind review NEVER auto-edits whole repo; stays parked in review_required (Decision D5).
  core.storage.transaction(() => {
    core.storage.db.prepare('UPDATE goals SET verdict = ?, summary_markdown = ?, version = version + 1 WHERE id = ?')
      .run(verdict, summaryMd, goalId);
    if (options.runBlindReview) {
      core.events.emit({
        type: 'goal.blind_reviewed',
        projectId: goal.project_id,
        payload: {
          goalId,
          verdict,
          verdictDigest: totalTruth.verdictDigest ?? null,
          blindReviewStatus: totalTruth.blindReview?.status ?? null,
          reviewerHarnessId: totalTruth.blindReview?.reviewerHarnessId ?? null,
          p0Count: totalTruth.blindReview?.p0Count ?? 0,
          p1Count: totalTruth.blindReview?.p1Count ?? 0,
        },
      });
    }
  });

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
  options: { decidedBy?: string; allowPolicyOverride?: boolean; overrideReason?: string } = {},
): Promise<GoalApplyBranchResult> {
  const goal = readGoalOrThrow(core, goalId);
  if (!goal.merged_tree_sha) throw new CoreError(409, `Goal ${goalId.slice(0, 8)} has no merged_tree_sha to apply`);
  const project = core.projects.get(goal.project_id);
  await core.policies.ensureHardGuardAttestations({
    projectId: goal.project_id,
    workspaceRoot: project.workspace_root,
    baseSha: goal.base_sha,
    treeSha: goal.merged_tree_sha,
    targetKind: 'branch',
    goalId: goal.id,
  });
  core.storage.transaction(() => {
    core.policies.assertDeliveryHardGuardsInTx({
      projectId: goal.project_id,
      treeSha: goal.merged_tree_sha,
      deliveredAt: Date.now(),
      targetKind: 'branch',
      goalId: goal.id,
      actor: options.decidedBy ?? 'owner',
      allowPolicyOverride: options.allowPolicyOverride,
      overrideReason: options.overrideReason,
    });
  });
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
