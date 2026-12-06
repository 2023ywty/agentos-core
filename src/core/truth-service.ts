import { randomUUID } from 'node:crypto';
import { canonicalDigest } from '../domain/canonical-json.js';
import { CoreError } from '../domain/errors.js';
import type {
  AdjudicationAction,
  AdjudicationCategory,
  AdjudicationDisposition,
  AdjudicationInput,
  ApprovalKind,
  AttentionDigest,
  AttentionDigestItem,
  BlindReviewRecord,
  EffectClass,
  EvalCheckResult,
  EvalCheckSpec,
  GoalAttentionDigestItem,
  GoalAttentionDigestSummary,
  GoalBudgetEnvelope,
  GoalState,
  ProjectTruthProfile,
  RunAdjudicationRecord,
  RunAdjudicationRow,
  RunTruthVerdictRow,
  RunTruthVerdictSummary,
  TaskRow,
  TaskRunRow,
  TaskState,
  TruthNegativeScope,
  TruthVerdictLevel,
} from '../domain/types.js';
import type { RuntimeAdapterRegistry } from '../runtime/adapter.js';
import type { EventLedger } from '../storage/audit.js';
import type { BlobStore } from '../storage/blob-store.js';
import type { StorageDatabase } from '../storage/database.js';
import {
  normalizeBlindReviewPolicy,
  normalizeProtectedTestPaths,
  normalizeVerifierSandboxPolicy,
  type HarnessRegistry,
  type ProjectRegistry,
} from '../storage/registries.js';
import type { GitLedger } from '../workspace/git-ledger.js';
import { validateScopedPaths } from '../workspace/scope-guard.js';
import { buildDefaultArtifactChecks } from './artifact-verifier.js';
import {
  mergeBlindReviewPolicy,
  resolveModelFamily,
  runBlindReview,
} from './blind-reviewer.js';
import {
  collectProtectedTestBaseOids,
  computeContractDigest,
  computeEvaluatorDigest,
  computeTruthVerdict,
  computeVerdictDigest,
  evaluateChecksAgainstSnapshot,
  findModifiedProtectedTests,
  validateCheckSpecs,
} from './truth-grader.js';
import type { SandboxManager } from '../sandbox/index.js';

export interface TruthServiceDeps {
  storage: StorageDatabase;
  projects: ProjectRegistry;
  harnesses: HarnessRegistry;
  adapters: RuntimeAdapterRegistry;
  blobs: BlobStore;
  sandbox?: SandboxManager;
  ledger: GitLedger;
  events: EventLedger;
  now: () => number;
  getTask: (id: string) => TaskRow;
  getRun: (id: string) => TaskRunRow;
  getRunDiff: (runId: string) => Promise<{
    diff: string;
    changedFiles: string[];
    ignoredTouched: string[];
  }>;
  listPendingTodos: (projectId?: string) => unknown[];
  acceptDelivery: (
    taskId: string,
    runId: string,
    decidedBy: string,
    feedbackTag?: string,
    options?: { suppressNotify?: boolean; adjudication?: AdjudicationInput },
  ) => unknown;
  policyHooks?: {
    isEvalReplayRun: (runId: string) => boolean;
    listActiveTruthChecks: (projectId: string) => Array<{
      ruleId: string;
      ruleKey: string;
      ruleSha: string;
      title: string;
      spec: import('../domain/types.js').PolicyTruthCheckSpec;
    }>;
    recordTruthCheckOutcomes: (params: {
      projectId: string;
      runId?: string | null;
      goalId?: string | null;
      treeSha: string;
      outcomes: Array<{ ruleId: string; ruleSha: string; passed: boolean; detail: string }>;
    }) => void;
    evaluateHardGuardsForSnapshot: (params: {
      projectId: string;
      workspaceRoot: string;
      baseSha: string;
      treeSha: string;
      targetKind: 'run' | 'goal' | 'delivery' | 'branch';
      runId?: string | null;
      passedCheckKinds?: ReadonlySet<EvalCheckSpec['kind']>;
    }) => Promise<{
      evaluated: number;
      passed: boolean;
      blockedRules: Array<{ ruleId: string; ruleKey: string; ruleSha: string; title: string; detail: string }>;
    }>;
    getDigestSummary: (projectId?: string) => {
      draftCount: number;
      staleCount: number;
      staleRules: import('../domain/types.js').StalePolicyDigestItem[];
    };
  };
}

const DEFAULT_NEGATIVE_SCOPE: TruthNegativeScope = {
  commandsExecuted: false,
  binaryInspected: false,
  fullRepoRead: false,
  blindReviewRun: false,
  quoteCheckPartial: false,
  protectedTestsLocked: 0,
  modifiedProtectedTestCount: 0,
};

export function mapTruthVerdictRow(row: RunTruthVerdictRow): RunTruthVerdictSummary {
  let negativeScope: TruthNegativeScope = { ...DEFAULT_NEGATIVE_SCOPE };
  if (row.negative_scope_json) {
    try {
      const parsed = JSON.parse(row.negative_scope_json) as Partial<TruthNegativeScope>;
      negativeScope = { ...DEFAULT_NEGATIVE_SCOPE, ...parsed };
    } catch {
      negativeScope = { ...DEFAULT_NEGATIVE_SCOPE };
    }
  }
  let blindReview: BlindReviewRecord | null = null;
  if (row.blind_review_json) {
    try {
      blindReview = JSON.parse(row.blind_review_json) as BlindReviewRecord;
    } catch {
      blindReview = null;
    }
  }
  return {
    runId: row.run_id,
    taskId: row.task_id,
    projectId: row.project_id,
    treeSha: row.tree_sha,
    verdict: row.verdict,
    passedChecks: row.passed_checks,
    totalChecks: row.total_checks,
    reasons: JSON.parse(row.reasons_json) as string[],
    results: JSON.parse(row.results_json) as EvalCheckResult[],
    verdictDigest: row.verdict_digest,
    contractDigest: row.contract_digest,
    evaluatorDigest: row.evaluator_digest,
    negativeScope,
    blindReview,
    durationMs: row.duration_ms,
    notifySuppressed: row.notify_suppressed === 1,
    evaluatedAt: row.evaluated_at,
  };
}

export function mapAdjudicationRow(row: RunAdjudicationRow): RunAdjudicationRecord {
  let dispositions: AdjudicationDisposition[] = [];
  if (row.dispositions_json) {
    try {
      const parsed = JSON.parse(row.dispositions_json) as unknown;
      if (Array.isArray(parsed)) dispositions = parsed as AdjudicationDisposition[];
    } catch {
      dispositions = [];
    }
  }
  return {
    id: row.id,
    projectId: row.project_id,
    targetKind: row.target_kind,
    runId: row.run_id,
    taskId: row.task_id,
    goalId: row.goal_id,
    nodeId: row.node_id,
    targetVerdict: row.target_verdict,
    targetVerdictDigest: row.target_verdict_digest,
    action: row.action,
    category: row.category,
    dispositions,
    knownLimits: row.known_limits,
    rationale: row.rationale,
    feedbackTag: row.feedback_tag,
    decidedBy: row.decided_by,
    decidedAt: row.decided_at,
  };
}

const PROCESS_ONLY_REASONS = new Set([
  'unverified_no_checks',
  'no_truth_checks_configured',
  'write_fence_bypassed',
  'same_model_family',
  'grading_aborted',
  'blind_review_error',
  'blind_review_invalid_verdict',
]);

export function defaultAdjudicationCategory(reasons: readonly string[]): AdjudicationCategory {
  if (reasons.length === 0) return 'accepted_risk';
  const allProcess = reasons.every(
    (r) => PROCESS_ONLY_REASONS.has(r) || r.startsWith('ignored_touched:'),
  );
  return allProcess ? 'process_violation' : 'accepted_risk';
}

export function insertAdjudicationInTx(
  storage: StorageDatabase,
  events: EventLedger,
  now: () => number,
  params: {
    projectId: string;
    targetKind: 'run' | 'goal';
    runId?: string | null;
    taskId?: string | null;
    goalId?: string | null;
    nodeId?: string | null;
    targetVerdict: TruthVerdictLevel | 'unverified';
    targetVerdictDigest: string;
    action: AdjudicationAction;
    category: AdjudicationCategory;
    dispositions?: readonly AdjudicationDisposition[];
    knownLimits?: string;
    rationale?: string;
    feedbackTag?: string | null;
    decidedBy: string;
  },
): RunAdjudicationRecord {
  const id = randomUUID();
  const decidedAt = now();
  const digest = /^[a-f0-9]{64}$/i.test(params.targetVerdictDigest)
    ? params.targetVerdictDigest.toLowerCase()
    : canonicalDigest({ targetKind: params.targetKind, targetVerdict: params.targetVerdict, raw: params.targetVerdictDigest });
  const dispositions = (params.dispositions ?? []).slice(0, 50);
  const knownLimits = (params.knownLimits ?? '').trim().slice(0, 2_000);
  const rationale = (params.rationale ?? '').trim().slice(0, 2_000);
  const decidedBy = params.decidedBy.trim().slice(0, 120) || 'owner';

  storage.db.prepare(`
    INSERT INTO run_adjudications (
      id, project_id, target_kind, run_id, task_id, goal_id, node_id,
      target_verdict, target_verdict_digest, action, category,
      dispositions_json, known_limits, rationale, feedback_tag, decided_by, decided_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    params.projectId,
    params.targetKind,
    params.runId ?? null,
    params.taskId ?? null,
    params.goalId ?? null,
    params.nodeId ?? null,
    params.targetVerdict,
    digest,
    params.action,
    params.category,
    JSON.stringify(dispositions),
    knownLimits,
    rationale,
    params.feedbackTag ?? null,
    decidedBy,
    decidedAt,
  );

  events.emit({
    type: params.targetKind === 'goal' ? 'goal.adjudicated' : 'run.adjudicated',
    projectId: params.projectId,
    taskId: params.taskId ?? undefined,
    runId: params.runId ?? undefined,
    payload: {
      adjudicationId: id,
      targetKind: params.targetKind,
      goalId: params.goalId ?? null,
      nodeId: params.nodeId ?? null,
      targetVerdict: params.targetVerdict,
      targetVerdictDigest: digest,
      action: params.action,
      category: params.category,
      decidedBy,
    },
  });

  const row = storage.db
    .prepare('SELECT * FROM run_adjudications WHERE id = ?')
    .get(id) as unknown as RunAdjudicationRow;
  return mapAdjudicationRow(row);
}

export interface UpsertRunTruthVerdictParams {
  runId: string;
  taskId: string;
  projectId: string;
  treeSha: string;
  verdict: TruthVerdictLevel;
  passedChecks: number;
  totalChecks: number;
  reasons: readonly string[];
  results: readonly EvalCheckResult[];
  verdictDigest: string;
  contractDigest: string;
  evaluatorDigest: string;
  negativeScope: TruthNegativeScope;
  blindReview: BlindReviewRecord | null;
  durationMs: number;
  notifySuppressed: boolean;
  evaluatedAt: number;
}

export function upsertRunTruthVerdictInTx(
  storage: StorageDatabase,
  params: UpsertRunTruthVerdictParams,
): void {
  storage.db.prepare(`
    INSERT INTO run_truth_verdicts (
      run_id, task_id, project_id, tree_sha, verdict, passed_checks, total_checks,
      reasons_json, results_json, verdict_digest, contract_digest, evaluator_digest,
      negative_scope_json, blind_review_json, duration_ms, notify_suppressed, evaluated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id) DO UPDATE SET
      tree_sha = excluded.tree_sha,
      verdict = excluded.verdict,
      passed_checks = excluded.passed_checks,
      total_checks = excluded.total_checks,
      reasons_json = excluded.reasons_json,
      results_json = excluded.results_json,
      verdict_digest = excluded.verdict_digest,
      contract_digest = excluded.contract_digest,
      evaluator_digest = excluded.evaluator_digest,
      negative_scope_json = excluded.negative_scope_json,
      blind_review_json = excluded.blind_review_json,
      duration_ms = excluded.duration_ms,
      notify_suppressed = excluded.notify_suppressed,
      evaluated_at = excluded.evaluated_at
  `).run(
    params.runId,
    params.taskId,
    params.projectId,
    params.treeSha,
    params.verdict,
    params.passedChecks,
    params.totalChecks,
    JSON.stringify(params.reasons),
    JSON.stringify(params.results),
    params.verdictDigest,
    params.contractDigest,
    params.evaluatorDigest,
    JSON.stringify(params.negativeScope),
    params.blindReview ? JSON.stringify(params.blindReview) : null,
    params.durationMs,
    params.notifySuppressed ? 1 : 0,
    params.evaluatedAt,
  );
}

/**
 * Coordinates project truth profiles, manual re-verification, green-pool batch acceptance,
 * and attention digests so ControlPlane stays a slim facade.
 */
export class TruthGateService {
  constructor(private readonly deps: TruthServiceDeps) {}

  getProjectTruthProfile(projectId: string) {
    return this.deps.projects.getTruthProfile(projectId);
  }

  updateProjectTruthProfile(
    projectId: string,
    expectedVersion: number,
    patch: Partial<ProjectTruthProfile>,
  ) {
    const { profile: current } = this.deps.projects.getTruthProfile(projectId);
    const checks = patch.checks !== undefined
      ? validateCheckSpecs(patch.checks, [], { allowUnscopedPathsCheck: true })
      : current.checks;
    const sensitivePaths = patch.sensitivePaths !== undefined
      ? validateScopedPaths(patch.sensitivePaths, true)
      : current.sensitivePaths;
    const protectedTestPaths = patch.protectedTestPaths !== undefined
      ? normalizeProtectedTestPaths(patch.protectedTestPaths)
      : current.protectedTestPaths;
    const notifyMode = patch.notifyMode ?? current.notifyMode;
    if (notifyMode !== 'exception_only' && notifyMode !== 'all') {
      throw new CoreError(422, 'notifyMode must be "exception_only" or "all"');
    }
    const allowBypassGreen = patch.allowBypassGreen ?? current.allowBypassGreen;
    const blindReview = patch.blindReview !== undefined
      ? normalizeBlindReviewPolicy(patch.blindReview)
      : current.blindReview;
    const verifierSandbox = patch.verifierSandbox !== undefined
      ? normalizeVerifierSandboxPolicy(patch.verifierSandbox)
      : current.verifierSandbox;
    return this.deps.projects.updateTruthProfile(projectId, expectedVersion, {
      checks,
      sensitivePaths,
      protectedTestPaths,
      notifyMode,
      allowBypassGreen,
      ...(blindReview ? { blindReview } : {}),
      ...(verifierSandbox ? { verifierSandbox } : {}),
    });
  }

  getRunTruthVerdict(runId: string): RunTruthVerdictSummary | null {
    const row = this.deps.storage.db
      .prepare('SELECT * FROM run_truth_verdicts WHERE run_id = ?')
      .get(runId) as RunTruthVerdictRow | undefined;
    return row ? mapTruthVerdictRow(row) : null;
  }

  listRunAdjudications(runId: string): RunAdjudicationRecord[] {
    const rows = this.deps.storage.db
      .prepare('SELECT * FROM run_adjudications WHERE run_id = ? ORDER BY decided_at DESC, id DESC')
      .all(runId) as unknown as RunAdjudicationRow[];
    return rows.map(mapAdjudicationRow);
  }

  listTaskAdjudications(taskId: string): RunAdjudicationRecord[] {
    const rows = this.deps.storage.db
      .prepare('SELECT * FROM run_adjudications WHERE task_id = ? ORDER BY decided_at DESC, id DESC')
      .all(taskId) as unknown as RunAdjudicationRow[];
    return rows.map(mapAdjudicationRow);
  }

  listGoalAdjudications(goalId: string): RunAdjudicationRecord[] {
    const rows = this.deps.storage.db
      .prepare('SELECT * FROM run_adjudications WHERE goal_id = ? ORDER BY decided_at DESC, id DESC')
      .all(goalId) as unknown as RunAdjudicationRow[];
    return rows.map(mapAdjudicationRow);
  }

  recordRunAdjudication(
    runId: string,
    input: AdjudicationInput & {
      decidedBy?: string;
      feedbackTag?: string;
      action?: AdjudicationAction;
      goalId?: string | null;
      nodeId?: string | null;
    },
  ): RunAdjudicationRecord {
    const { storage, events, now, getRun, getTask } = this.deps;
    return storage.transaction(() => {
      const run = getRun(runId);
      const task = getTask(run.task_id);
      const existing = this.getRunTruthVerdict(run.id);
      const targetVerdict = existing ? existing.verdict : 'unverified';
      const targetVerdictDigest = existing
        ? existing.verdictDigest
        : canonicalDigest({ runId: run.id, treeSha: run.result_tree_sha, verdict: 'unverified' });
      const category = input.category ?? defaultAdjudicationCategory(existing?.reasons ?? []);
      return insertAdjudicationInTx(storage, events, now, {
        projectId: run.project_id,
        targetKind: 'run',
        runId: run.id,
        taskId: task.id,
        goalId: input.goalId ?? null,
        nodeId: input.nodeId ?? null,
        targetVerdict,
        targetVerdictDigest,
        action: input.action ?? 'manual_waiver',
        category,
        dispositions: input.dispositions ?? [],
        knownLimits: input.knownLimits ?? '',
        rationale: input.rationale ?? '',
        feedbackTag: input.feedbackTag ?? null,
        decidedBy: input.decidedBy ?? 'owner',
      });
    });
  }

  async verifyRunTruth(
    runId: string,
    options: { runBlindReview?: boolean; reviewerHarnessId?: string | null } = {},
  ): Promise<RunTruthVerdictSummary> {
    const { storage, projects, harnesses, adapters, blobs, ledger, events, now, getRun, getTask, getRunDiff } = this.deps;
    const run = getRun(runId);
    const task = getTask(run.task_id);
    const { project, profile } = projects.getTruthProfile(run.project_id);

    const goalNodeMeta = storage.db.prepare(`
      SELECT gn.output_mode, gn.checks_json, g.budget_json
      FROM goal_nodes gn
      JOIN goals g ON g.id = gn.goal_id
      WHERE gn.task_id = ?
      LIMIT 1
    `).get(task.id) as { output_mode: 'workspace' | 'artifact'; checks_json: string | null; budget_json: string } | undefined;

    const isArtifactDelivery =
      goalNodeMeta?.output_mode === 'artifact'
      || (run.write_enforcement === 'readonly-proposal' && !run.result_tree_sha && Boolean(run.summary?.trim()));

    let targetTreeSha = run.result_tree_sha;
    if (!targetTreeSha) {
      const ckptRow = storage.db.prepare(
        "SELECT tree_sha FROM task_run_events WHERE run_id = ? AND kind = 'checkpoint' AND tree_sha IS NOT NULL ORDER BY seq DESC LIMIT 1",
      ).get(runId) as { tree_sha: string } | undefined;
      targetTreeSha = ckptRow?.tree_sha ?? null;
    }
    if (!targetTreeSha && isArtifactDelivery) {
      targetTreeSha = await ledger.treeShaForCommit(project.workspace_root, run.run_base);
    }
    if (!targetTreeSha) {
      throw new CoreError(409, `Run ${runId} has no snapshot or checkpoint tree_sha to verify`);
    }

    const scopeRow = storage.db
      .prepare('SELECT paths_json FROM task_scope WHERE task_id = ?')
      .get(task.id) as { paths_json: string } | undefined;
    const taskScopePaths = scopeRow ? (JSON.parse(scopeRow.paths_json) as string[]) : [];

    const startTs = now();
    const baseDiff = await getRunDiff(run.id);
    const diff = targetTreeSha === run.result_tree_sha
      ? baseDiff
      : {
          diff: await ledger.diffFromRunBase(project.workspace_root, run.run_base, targetTreeSha),
          changedFiles: await ledger.listChangedFiles(project.workspace_root, run.run_base, targetTreeSha),
          ignoredTouched: baseDiff.ignoredTouched,
        };

    let checksToRun: EvalCheckSpec[] = [...profile.checks];
    if (isArtifactDelivery) {
      let nodeChecks: EvalCheckSpec[] = [];
      if (goalNodeMeta?.checks_json) {
        try {
          const parsed = JSON.parse(goalNodeMeta.checks_json) as unknown;
          if (Array.isArray(parsed)) nodeChecks = parsed as EvalCheckSpec[];
        } catch { nodeChecks = []; }
      }
      const lightweight = nodeChecks.some((c) => c.kind === 'no_ignored_touched')
        ? []
        : profile.checks.filter((c) => c.kind === 'no_ignored_touched');
      checksToRun = [...lightweight, ...buildDefaultArtifactChecks(nodeChecks)];
    }
    const activeP2Rules =
      !isArtifactDelivery && this.deps.policyHooks && !this.deps.policyHooks.isEvalReplayRun(run.id)
        ? this.deps.policyHooks.listActiveTruthChecks(run.project_id)
        : [];
    const p2StartIdx = checksToRun.length;
    if (activeP2Rules.length > 0) {
      checksToRun = [...checksToRun, ...activeP2Rules.map((r) => r.spec.check)];
    }

    let goalBlindOverride: Partial<NonNullable<ProjectTruthProfile['blindReview']>> | undefined;
    if (goalNodeMeta?.budget_json) {
      try {
        goalBlindOverride = (JSON.parse(goalNodeMeta.budget_json) as Partial<GoalBudgetEnvelope>).blindReview;
      } catch { goalBlindOverride = undefined; }
    }
    const effectiveBlindPolicy = mergeBlindReviewPolicy(profile.blindReview, goalBlindOverride);
    const effectiveProfile: ProjectTruthProfile = {
      ...profile,
      checks: checksToRun,
      ...(effectiveBlindPolicy ? { blindReview: effectiveBlindPolicy } : {}),
    };

    const needsTreeEntries =
      profile.protectedTestPaths.length > 0 || checksToRun.some((c) => c.kind === 'artifact_paths_exist');
    const baseEntries = needsTreeEntries
      ? await ledger.listTreeEntries(project.workspace_root, run.run_base)
      : new Map<string, string>();
    const targetEntries = checksToRun.some((c) => c.kind === 'artifact_paths_exist')
      ? (diff.changedFiles.length === 0 ? baseEntries : await ledger.listTreeEntries(project.workspace_root, targetTreeSha))
      : undefined;
    const protectedTestBaseOids = collectProtectedTestBaseOids(baseEntries, profile.protectedTestPaths);
    const changedWithStatus = profile.protectedTestPaths.length > 0 && diff.changedFiles.length > 0
      ? await ledger.listChangedFilesWithStatus(project.workspace_root, run.run_base, targetTreeSha)
      : [];
    const modifiedProtectedTests = findModifiedProtectedTests(changedWithStatus, profile.protectedTestPaths);

    const results = checksToRun.length > 0
      ? await evaluateChecksAgainstSnapshot({
          ledger,
          workspaceRoot: project.workspace_root,
          runBase: run.run_base,
          resultTreeSha: targetTreeSha,
          diff,
          checks: checksToRun,
          fallbackScopePaths: taskScopePaths,
          allowUnscopedPathsPass: true,
          artifactText: run.summary ?? '',
          treeEntries: targetEntries,
          sandbox: this.deps.sandbox,
          verifierSandbox: profile.verifierSandbox,
        })
      : [];

    if (activeP2Rules.length > 0 && this.deps.policyHooks) {
      this.deps.policyHooks.recordTruthCheckOutcomes({
        projectId: run.project_id,
        runId: run.id,
        treeSha: targetTreeSha,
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

    const prevVerdict = this.getRunTruthVerdict(run.id);
    let blindReview: BlindReviewRecord | null =
      prevVerdict && prevVerdict.treeSha === targetTreeSha ? prevVerdict.blindReview : null;

    if (options.runBlindReview) {
      const authorHarness = harnesses.list().find((h) => h.harnessId === run.harness_id);
      const authorFamily = resolveModelFamily(authorHarness?.policy);
      const pinned = options.reviewerHarnessId !== undefined
        ? options.reviewerHarnessId
        : (effectiveBlindPolicy?.reviewerHarnessId ?? null);
      const nextRound = (blindReview?.round ?? 0) + 1;
      blindReview = await runBlindReview(
        {
          harnesses: harnesses.list(),
          adapters,
          ledger,
          blobs,
          sandbox: this.deps.sandbox,
          listCapabilities: (id) => harnesses.listCapabilities(id),
          now,
        },
        {
          deliveryMode: isArtifactDelivery ? 'artifact' : 'code',
          title: task.title,
          contractDescription: task.description,
          acceptance: task.acceptance,
          scopePaths: taskScopePaths,
          changedFiles: diff.changedFiles,
          diffText: isArtifactDelivery ? undefined : diff.diff,
          artifactText: isArtifactDelivery ? (run.summary ?? '') : undefined,
          tier1Results: results,
          modifiedProtectedTests,
          workspaceRoot: project.workspace_root,
          baseSha: run.run_base,
          targetTreeSha,
          authorFamilies: [authorFamily],
          pinnedReviewerHarnessId: pinned,
          round: nextRound,
        },
      );
    }

    const denialRow = storage.db
      .prepare('SELECT COUNT(*) AS c FROM security_audit WHERE run_id = ?')
      .get(run.id) as { c: number };
    const computed = computeTruthVerdict({
      profile: effectiveProfile,
      results,
      changedFiles: diff.changedFiles,
      ignoredTouched: diff.ignoredTouched,
      auditDenialCount: Number(denialRow.c),
      writeEnforcement: run.write_enforcement,
      modifiedProtectedTests,
      protectedTestsLocked: protectedTestBaseOids.length,
      blindReview,
    });
    if (this.deps.policyHooks) {
      const passedKinds = new Set<EvalCheckSpec['kind']>(results.filter((r) => r.passed).map((r) => r.kind));
      const guardEval = await this.deps.policyHooks.evaluateHardGuardsForSnapshot({
        projectId: run.project_id,
        workspaceRoot: project.workspace_root,
        baseSha: run.run_base,
        treeSha: targetTreeSha,
        targetKind: 'run',
        runId: run.id,
        passedCheckKinds: passedKinds,
      });
      if (!guardEval.passed) {
        computed.verdict = 'red';
        for (const b of guardEval.blockedRules) {
          const reason = `policy_guard_blocked:${b.ruleKey}`;
          if (!computed.reasons.includes(reason)) computed.reasons.push(reason);
        }
      }
    }
    const contractDigest = computeContractDigest({
      kind: 'task',
      title: task.title,
      description: task.description,
      acceptance: task.acceptance,
      acceptanceKind: task.acceptance_kind,
      scopePaths: taskScopePaths,
      baseSha: run.run_base,
    });
    const evaluatorDigest = computeEvaluatorDigest({
      checks: checksToRun,
      sensitivePaths: profile.sensitivePaths,
      protectedTestPaths: profile.protectedTestPaths,
      protectedTestBaseOids,
      blindReview: effectiveBlindPolicy ?? null,
      allowBypassGreen: profile.allowBypassGreen,
    });
    const verdictDigest = computeVerdictDigest({
      targetId: run.id,
      treeSha: targetTreeSha,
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
    const endTs = now();
    const durationMs = Math.max(0, endTs - startTs);

    storage.transaction(() => {
      upsertRunTruthVerdictInTx(storage, {
        runId: run.id,
        taskId: task.id,
        projectId: run.project_id,
        treeSha: targetTreeSha,
        verdict: computed.verdict,
        passedChecks: computed.passedChecks,
        totalChecks: computed.totalChecks,
        reasons: computed.reasons,
        results,
        verdictDigest,
        contractDigest,
        evaluatorDigest,
        negativeScope: computed.negativeScope,
        blindReview,
        durationMs,
        notifySuppressed: computed.notifySuppressed,
        evaluatedAt: endTs,
      });
      events.emit({
        type: options.runBlindReview ? 'run.blind_reviewed' : 'run.truth_verified',
        projectId: run.project_id,
        taskId: task.id,
        runId: run.id,
        payload: {
          verdict: computed.verdict,
          verdictDigest,
          contractDigest,
          evaluatorDigest,
          passedChecks: computed.passedChecks,
          totalChecks: computed.totalChecks,
          reasons: computed.reasons,
          ...(blindReview
            ? {
                blindReviewStatus: blindReview.status,
                reviewerHarnessId: blindReview.reviewerHarnessId,
                reviewerModelFamily: blindReview.reviewerModelFamily,
                p0Count: blindReview.p0Count,
                p1Count: blindReview.p1Count,
                mechanicalCheckPassed: blindReview.mechanicalCheckPassed,
              }
            : {}),
        },
      });
    });

    return this.getRunTruthVerdict(run.id)!;
  }

  runManualBlindReview(runId: string, reviewerHarnessId?: string | null): Promise<RunTruthVerdictSummary> {
    return this.verifyRunTruth(runId, { runBlindReview: true, reviewerHarnessId });
  }

  batchAcceptGreen(options: {
    taskIds?: string[];
    projectId?: string;
    decidedBy: string;
    feedbackTag?: string;
  }): {
    accepted: Array<{ taskId: string; runId: string; title: string }>;
    skipped: Array<{ taskId: string; reason: string }>;
  } {
    const candidateRows = this.deps.storage.db.prepare(`
      SELECT t.id AS task_id, t.title, t.state AS task_state, t.project_id,
             r.id AS run_id, r.state AS run_state, v.verdict
      FROM tasks t
      LEFT JOIN task_runs r ON r.id = (
        SELECT id FROM task_runs WHERE task_id = t.id ORDER BY attempt_no DESC LIMIT 1
      )
      LEFT JOIN run_truth_verdicts v ON v.run_id = r.id
      WHERE (? IS NULL OR t.project_id = ?)
        AND NOT EXISTS (SELECT 1 FROM eval_batch_items ebi WHERE ebi.task_id = t.id)
      ORDER BY t.created_at ASC
    `).all(options.projectId ?? null, options.projectId ?? null) as Array<{
      task_id: string;
      title: string;
      task_state: string;
      project_id: string;
      run_id: string | null;
      run_state: string | null;
      verdict: TruthVerdictLevel | null;
    }>;

    const filterSet = options.taskIds && options.taskIds.length > 0 ? new Set(options.taskIds) : null;
    const selected = filterSet
      ? candidateRows.filter((row) => filterSet.has(row.task_id))
      : candidateRows.filter((row) => row.task_state === 'review_required' && row.verdict === 'green');

    const accepted: Array<{ taskId: string; runId: string; title: string }> = [];
    const skipped: Array<{ taskId: string; reason: string }> = [];

    if (filterSet) {
      const found = new Set(candidateRows.map((r) => r.task_id));
      for (const id of filterSet) {
        if (!found.has(id)) skipped.push({ taskId: id, reason: 'not_found_or_excluded' });
      }
    }

    for (const row of selected) {
      if (row.task_state !== 'review_required') {
        skipped.push({ taskId: row.task_id, reason: `state_${row.task_state}` });
        continue;
      }
      if (!row.run_id || row.run_state !== 'succeeded') {
        skipped.push({ taskId: row.task_id, reason: 'no_succeeded_run' });
        continue;
      }
      if (row.verdict !== 'green') {
        skipped.push({ taskId: row.task_id, reason: `verdict_${row.verdict ?? 'unverified'}` });
        continue;
      }
      try {
        this.deps.acceptDelivery(row.task_id, row.run_id, options.decidedBy, options.feedbackTag, { suppressNotify: true });
        accepted.push({ taskId: row.task_id, runId: row.run_id, title: row.title });
      } catch (err) {
        skipped.push({ taskId: row.task_id, reason: err instanceof Error ? err.message : String(err) });
      }
    }

    return { accepted, skipped };
  }

  buildAttentionDigest(projectId?: string): AttentionDigest {
    const todos = this.deps.listPendingTodos(projectId) as Array<{
      id: string;
      task_id: string;
      title: string;
      project_name: string;
      kind: ApprovalKind;
      effect_class: EffectClass;
      expires_at: number;
    }>;

    const taskRows = this.deps.storage.db.prepare(`
      SELECT t.id, t.project_id, p.name AS project_name, t.title, t.state, t.created_at,
             r.id AS latest_run_id, r.state AS latest_run_state,
             v.verdict, v.passed_checks, v.total_checks, v.reasons_json, v.notify_suppressed
      FROM tasks t
      JOIN projects p ON p.id = t.project_id
      LEFT JOIN task_runs r ON r.id = (
        SELECT id FROM task_runs WHERE task_id = t.id ORDER BY attempt_no DESC LIMIT 1
      )
      LEFT JOIN run_truth_verdicts v ON v.run_id = r.id
      WHERE (? IS NULL OR t.project_id = ?)
        AND NOT EXISTS (SELECT 1 FROM eval_batch_items ebi WHERE ebi.task_id = t.id)
      ORDER BY t.created_at DESC
      LIMIT 300
    `).all(projectId ?? null, projectId ?? null) as Array<{
      id: string;
      project_id: string;
      project_name: string;
      title: string;
      state: TaskState;
      created_at: number;
      latest_run_id: string | null;
      latest_run_state: string | null;
      verdict: TruthVerdictLevel | null;
      passed_checks: number | null;
      total_checks: number | null;
      reasons_json: string | null;
      notify_suppressed: number | null;
    }>;

    const suppressedRow = this.deps.storage.db.prepare(`
      SELECT COUNT(*) AS c FROM run_truth_verdicts
      WHERE notify_suppressed = 1 AND (? IS NULL OR project_id = ?)
    `).get(projectId ?? null, projectId ?? null) as { c: number };

    const unknownUsageRow = this.deps.storage.db.prepare(`
      SELECT COUNT(*) AS c FROM task_runs r
      WHERE r.state IN ('succeeded', 'failed', 'interrupted', 'cancelled')
        AND r.started_at IS NOT NULL
        AND r.token_source IS NULL
        AND r.cost_micro_usd IS NULL
        AND (? IS NULL OR r.project_id = ?)
        AND NOT EXISTS (SELECT 1 FROM eval_batch_items ebi WHERE ebi.run_id = r.id)
    `).get(projectId ?? null, projectId ?? null) as { c: number };

    const toItem = (row: (typeof taskRows)[number]): AttentionDigestItem => ({
      taskId: row.id,
      runId: row.latest_run_id,
      projectId: row.project_id,
      projectName: row.project_name,
      title: row.title,
      state: row.state,
      verdict: row.verdict,
      passedChecks: row.passed_checks,
      totalChecks: row.total_checks,
      reasons: row.reasons_json ? (JSON.parse(row.reasons_json) as string[]) : [],
      createdAt: row.created_at,
    });

    const redItems: AttentionDigestItem[] = [];
    const amberItems: AttentionDigestItem[] = [];
    const greenItems: AttentionDigestItem[] = [];
    const recentIssues: AttentionDigestItem[] = [];
    let failedTasks = 0;
    let interruptedTasks = 0;

    for (const row of taskRows) {
      if (row.state === 'review_required') {
        const item = toItem(row);
        if (row.verdict === 'red') redItems.push(item);
        else if (row.verdict === 'green') greenItems.push(item);
        else amberItems.push(item);
      } else if (row.state === 'failed') {
        failedTasks += 1;
        if (recentIssues.length < 15) recentIssues.push(toItem(row));
      } else if (row.state === 'blocked' || row.latest_run_state === 'interrupted') {
        interruptedTasks += 1;
        if (recentIssues.length < 15) recentIssues.push(toItem(row));
      }
    }

    const goalRows = this.deps.storage.db.prepare(`
      SELECT g.id, g.project_id, p.name AS project_name, g.title, g.state, g.verdict,
             COALESCE(g.ended_at, g.started_at, g.created_at) AS updated_at,
             (SELECT COUNT(*) FROM goal_nodes n WHERE n.goal_id = g.id) AS total_nodes,
             (SELECT COUNT(*) FROM goal_nodes n WHERE n.goal_id = g.id AND n.state = 'succeeded') AS succeeded_nodes,
             (SELECT a.conflict_files_json FROM goal_merge_attempts a
              WHERE a.goal_id = g.id AND a.state = 'conflict'
              ORDER BY a.round DESC LIMIT 1) AS latest_conflicts_json
      FROM goals g
      JOIN projects p ON p.id = g.project_id
      WHERE (? IS NULL OR g.project_id = ?)
        AND g.state NOT IN ('completed', 'cancelled')
      ORDER BY updated_at DESC
      LIMIT 50
    `).all(projectId ?? null, projectId ?? null) as Array<{
      id: string;
      project_id: string;
      project_name: string;
      title: string;
      state: GoalState;
      verdict: TruthVerdictLevel | null;
      updated_at: number;
      total_nodes: number;
      succeeded_nodes: number;
      latest_conflicts_json: string | null;
    }>;

    const goalsSummary: GoalAttentionDigestSummary = {
      awaitingApproval: 0,
      running: 0,
      conflictEscalated: 0,
      partialFailed: 0,
      reviewRedAmber: 0,
      greenPool: 0,
      items: [],
    };
    for (const gr of goalRows) {
      let conflictCount = 0;
      if (gr.state === 'conflict_escalated' && gr.latest_conflicts_json) {
        try {
          const parsed = JSON.parse(gr.latest_conflicts_json) as unknown;
          if (Array.isArray(parsed)) conflictCount = parsed.length;
        } catch {
          conflictCount = 0;
        }
      }
      if (gr.state === 'awaiting_approval') goalsSummary.awaitingApproval += 1;
      else if (gr.state === 'running' || gr.state === 'reducing' || gr.state === 'drafting') goalsSummary.running += 1;
      else if (gr.state === 'conflict_escalated') goalsSummary.conflictEscalated += 1;
      else if (gr.state === 'partial_failed' || gr.state === 'halted_budget') goalsSummary.partialFailed += 1;
      else if (gr.state === 'review_required') {
        if (gr.verdict === 'green') goalsSummary.greenPool += 1;
        else goalsSummary.reviewRedAmber += 1;
      }
      if (goalsSummary.items.length < 10) {
        const gItem: GoalAttentionDigestItem = {
          goalId: gr.id,
          projectId: gr.project_id,
          projectName: gr.project_name,
          title: gr.title,
          state: gr.state,
          verdict: gr.verdict,
          succeededNodes: Number(gr.succeeded_nodes),
          totalNodes: Number(gr.total_nodes),
          conflictCount,
          updatedAt: Number(gr.updated_at),
        };
        goalsSummary.items.push(gItem);
      }
    }

    const policyDigest = this.deps.policyHooks?.getDigestSummary(projectId) ?? {
      draftCount: 0,
      staleCount: 0,
      staleRules: [],
    };

    return {
      generatedAt: this.deps.now(),
      projectId: projectId ?? null,
      counts: {
        pendingApprovals: todos.length,
        redReview: redItems.length,
        amberReview: amberItems.length,
        greenPool: greenItems.length,
        failedTasks,
        interruptedTasks,
        suppressedNotifications: Number(suppressedRow.c),
        unknownUsageCount: Number(unknownUsageRow.c),
        stalePolicyRules: policyDigest.staleCount,
        draftPolicyRules: policyDigest.draftCount,
      },
      pendingApprovals: todos.slice(0, 15).map((a) => ({
        approvalId: a.id,
        taskId: a.task_id,
        taskTitle: a.title,
        projectName: a.project_name,
        kind: a.kind,
        effectClass: a.effect_class,
        expiresAt: a.expires_at,
      })),
      redItems: redItems.slice(0, 20),
      amberItems: amberItems.slice(0, 20),
      greenItems: greenItems.slice(0, 50),
      recentIssues,
      stalePolicyRules: policyDigest.staleRules,
      goals: goalsSummary,
    };
  }
}
