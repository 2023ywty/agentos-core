import { randomUUID } from 'node:crypto';
import type { ControlPlane } from './control-plane.js';
import {
  assertDevelopmentOnlySplit,
  computeBatchComparison,
  computeBatchReplaySha,
  computeEvalEvaluatorDigest,
  computeEvalInputFingerprint,
  computeSplitBreakdown,
  computeVariantMetrics,
  normalizeEvalRepeatCount,
  normalizeEvalSplit,
  normalizeEvalSplitFilter,
  type EvalBatchComparison,
  type EvalJoinedItem,
  type EvalVariantScoreboardRow,
} from './eval-metrics.js';
import { evaluateTokenComparison, inferAcceptanceKind } from './gates.js';
import { resolveRunGateAndTier } from './run-sandbox-helper.js';
import { evaluateChecksAgainstSnapshot, validateCheckSpecs } from './truth-grader.js';
import { CoreError } from '../domain/errors.js';
import type {
  AcceptanceKind,
  EvalBatchItemRow,
  EvalBatchRow,
  EvalCaseRow,
  EvalCaseSplit,
  EvalCheckResult,
  EvalCheckSpec,
  EvalGradeState,
  EvalSplitFilter,
  EvalSuiteRow,
  EvalVariantSpec,
} from '../domain/types.js';
import { validateScopedPaths } from '../workspace/scope-guard.js';

export type { EvalCheckResult } from '../domain/types.js';
export type { EvalBatchComparison, EvalVariantScoreboardRow } from './eval-metrics.js';
export { MAX_EVAL_REPEAT_COUNT, assertDevelopmentOnlySplit } from './eval-metrics.js';

const DEFAULT_GRADING_CLAIM_LEASE_MS = 120_000; // Renewed periodically by heartbeat during grading; stale claims recover in 2 min
const DEFAULT_GRADING_HEARTBEAT_MS = 15_000;

export interface EvalCaseInput {
  title: string;
  description: string;
  acceptance?: string;
  acceptanceKind?: AcceptanceKind;
  split?: EvalCaseSplit;
  paths?: string[];
  checks?: EvalCheckSpec[];
}

export interface EvalSuiteCreateInput {
  projectId: string;
  name: string;
  description?: string;
  cases: EvalCaseInput[];
}

export class EvalBenchService {
  private gradingLeaseMs = DEFAULT_GRADING_CLAIM_LEASE_MS;
  private gradingHeartbeatMs = DEFAULT_GRADING_HEARTBEAT_MS;

  constructor(
    private readonly core: ControlPlane,
    private readonly now: () => number = Date.now,
  ) {}

  /** Allows tests to exercise lease heartbeat renewal and expiry deterministically without multi-minute sleeps. */
  setGradingLeaseOptions(options: { leaseMs: number; heartbeatMs: number }): void {
    this.gradingLeaseMs = Math.max(20, options.leaseMs);
    this.gradingHeartbeatMs = Math.max(5, options.heartbeatMs);
  }

  createSuite(input: EvalSuiteCreateInput): { suite: EvalSuiteRow; cases: EvalCaseRow[] } {
    if (!input.cases || input.cases.length === 0 || input.cases.length > 50) {
      throw new CoreError(422, 'Eval suite requires between 1 and 50 cases');
    }
    const project = this.core.projects.get(input.projectId);
    const ts = this.now();
    const suiteId = randomUUID();

    return this.core.storage.transaction(() => {
      try {
        this.core.storage.db.prepare(`
          INSERT INTO eval_suites (id, project_id, name, description, version, created_at, updated_at)
          VALUES (?, ?, ?, ?, 1, ?, ?)
        `).run(suiteId, project.id, input.name.trim(), (input.description ?? '').trim(), ts, ts);
      } catch (err) {
        if (String(err).includes('UNIQUE')) {
          throw new CoreError(409, `Eval suite already exists with name: ${input.name}`);
        }
        throw err;
      }

      const cases: EvalCaseRow[] = [];
      for (let i = 0; i < input.cases.length; i += 1) {
        cases.push(this.insertCaseTx(suiteId, i, input.cases[i]!, ts));
      }

      const suite = this.getSuite(suiteId);
      this.core.events.emit({
        type: 'eval.suite_created',
        projectId: project.id,
        payload: { suiteId, name: suite.name, caseCount: cases.length },
      });
      return { suite, cases };
    });
  }

  addCase(suiteId: string, input: EvalCaseInput): EvalCaseRow {
    const suite = this.getSuite(suiteId);
    const ts = this.now();
    return this.core.storage.transaction(() => {
      const row = this.core.storage.db
        .prepare('SELECT COALESCE(MAX(ordinal), -1) AS m FROM eval_cases WHERE suite_id = ?')
        .get(suite.id) as { m: number };
      const created = this.insertCaseTx(suite.id, Number(row.m) + 1, input, ts);
      this.core.storage.db
        .prepare('UPDATE eval_suites SET version = version + 1, updated_at = ? WHERE id = ?')
        .run(ts, suite.id);
      return created;
    });
  }

  updateCaseSplit(caseId: string, split: EvalCaseSplit): EvalCaseRow {
    const normalized = normalizeEvalSplit(split);
    const existing = this.core.storage.db
      .prepare('SELECT * FROM eval_cases WHERE id = ?')
      .get(caseId) as EvalCaseRow | undefined;
    if (!existing) throw new CoreError(404, `Eval case not found: ${caseId}`);
    if (existing.split === normalized) return existing;
    const ts = this.now();
    return this.core.storage.transaction(() => {
      this.core.storage.db
        .prepare('UPDATE eval_cases SET split = ? WHERE id = ?')
        .run(normalized, caseId);
      this.core.storage.db
        .prepare('UPDATE eval_suites SET version = version + 1, updated_at = ? WHERE id = ?')
        .run(ts, existing.suite_id);
      return this.core.storage.db
        .prepare('SELECT * FROM eval_cases WHERE id = ?')
        .get(caseId) as unknown as EvalCaseRow;
    });
  }

  /** Counts all persisted eval cases across all suites belonging to `projectId` (used by PolicyCompiler D11 gate). */
  countProjectCases(projectId: string): number {
    const row = this.core.storage.db.prepare(`
      SELECT COUNT(*) AS c
      FROM eval_cases c
      JOIN eval_suites s ON s.id = c.suite_id
      WHERE s.project_id = ?
    `).get(projectId) as { c: number } | undefined;
    return Number(row?.c ?? 0);
  }

  /** Code-level holdout check: blocks reading/compiling from any run produced by a `validation` eval case. */
  assertRunNotInValidationSplit(runId: string, context: string): void {
    const row = this.core.storage.db.prepare(`
      SELECT c.split AS split, c.id AS case_id, i.batch_id AS batch_id
      FROM eval_batch_items i
      JOIN eval_cases c ON c.id = i.case_id
      WHERE i.run_id = ?
      LIMIT 1
    `).get(runId) as { split: string; case_id: string; batch_id: string } | undefined;
    if (row && row.split !== 'development') {
      this.core.audit.denied('runtime', `holdout:${context}`, 'validation_leak_blocked', { runId });
      assertDevelopmentOnlySplit(row.split, `${context} (run ${runId.slice(0, 8)} / case ${row.case_id.slice(0, 8)})`);
    }
  }

  /** Code-level holdout check: blocks reading/compiling from any task linked to a `validation` eval case. */
  assertTaskNotInValidationSplit(taskId: string, context: string): void {
    const row = this.core.storage.db.prepare(`
      SELECT c.split AS split, c.id AS case_id, i.run_id AS run_id
      FROM eval_batch_items i
      JOIN eval_cases c ON c.id = i.case_id
      WHERE i.task_id = ? AND c.split != 'development'
      LIMIT 1
    `).get(taskId) as { split: string; case_id: string; run_id: string } | undefined;
    if (row) {
      this.core.audit.denied('runtime', `holdout:${context}`, 'validation_leak_blocked', { runId: row.run_id });
      assertDevelopmentOnlySplit(row.split, `${context} (task ${taskId.slice(0, 8)} / case ${row.case_id.slice(0, 8)})`);
    }
  }

  /** Code-level holdout check for direct eval case references. */
  assertCaseNotValidationSplit(caseId: string, context: string): void {
    const row = this.core.storage.db
      .prepare('SELECT id, split FROM eval_cases WHERE id = ?')
      .get(caseId) as { id: string; split: string } | undefined;
    if (row && row.split !== 'development') {
      this.core.audit.denied('runtime', `holdout:${context}`, 'validation_leak_blocked');
      assertDevelopmentOnlySplit(row.split, `${context} (case ${row.id.slice(0, 8)})`);
    }
  }

  /** Code-level holdout check for batch failure inspection / drafting (rejects if batch contains any `validation` item). */
  assertBatchHasNoValidationLeak(batchId: string, context: string): void {
    const row = this.core.storage.db.prepare(`
      SELECT c.split AS split, c.id AS case_id, i.run_id AS run_id
      FROM eval_batch_items i
      JOIN eval_cases c ON c.id = i.case_id
      WHERE i.batch_id = ? AND c.split != 'development'
      LIMIT 1
    `).get(batchId) as { split: string; case_id: string; run_id: string } | undefined;
    if (row) {
      this.core.audit.denied('runtime', `holdout:${context}`, 'validation_leak_blocked', { runId: row.run_id });
      assertDevelopmentOnlySplit(row.split, `${context} (batch ${batchId.slice(0, 8)})`);
    }
  }

  /**
   * Turns a historical task into a regression eval case.
   * Infers substantive checks (`file_changed` / `diff_contains`) from the task's diff, `scopePaths`,
   * and `approvals.feedback_tag` when `explicitChecks` are not supplied.
   * Fail-closed: rejects with 422 if no substantive assertion can be inferred (refuses empty/trivial checks).
   */
  async importCaseFromTask(
    suiteId: string,
    taskId: string,
    explicitChecks?: EvalCheckSpec[],
    split?: EvalCaseSplit,
  ): Promise<EvalCaseRow> {
    const suite = this.getSuite(suiteId);
    const detail = this.core.getTaskDetail(taskId);
    if (detail.task.project_id !== suite.project_id) {
      throw new CoreError(422, 'Task belongs to a different project than the eval suite', 'project_scope');
    }

    const feedbackTags = [
      ...new Set(detail.approvals.map((a) => a.feedback_tag).filter((t): t is string => Boolean(t))),
    ];
    const hasScopeDriftRejection = detail.approvals.some(
      (a) => a.state === 'rejected' && a.feedback_tag === 'scope-drift',
    );
    const hasUntrustedDiffRejection = detail.approvals.some(
      (a) =>
        a.state === 'rejected'
        && (a.feedback_tag === 'scope-drift' || a.feedback_tag === 'unsafe-command' || a.feedback_tag === 'wrong-edit'),
    );
    const hasAnyRejection = detail.approvals.some((a) => a.state === 'rejected');

    let checks: EvalCheckSpec[];
    const hasSubstantiveExplicit = Boolean(explicitChecks && explicitChecks.some((c) => c.kind !== 'no_ignored_touched'));

    if (hasSubstantiveExplicit) {
      checks = explicitChecks!;
    } else {
      const inferred: EvalCheckSpec[] = [{ kind: 'no_ignored_touched' }];
      if (hasScopeDriftRejection && detail.scopePaths.length > 0) {
        // Real regression guard for `scope-drift`: assert `changedFiles ⊆ scopePaths` (fails if any extra file drifts).
        inferred.push({ kind: 'paths_within_scope', paths: detail.scopePaths });
      }
      const latestWithTree = detail.runs.find((r) => Boolean(r.result_tree_sha));
      if (latestWithTree && !hasUntrustedDiffRejection) {
        const diff = await this.core.getRunDiff(latestWithTree.id);
        for (const file of diff.changedFiles.slice(0, 5)) {
          inferred.push({ kind: 'file_changed', path: file });
        }
        // Only infer `diff_contains` from non-rejected runs so we never assert a rejected edit as passing.
        if (!hasAnyRejection) {
          const addedLine = diff.diff
            .split(/\r?\n/)
            .find((line) => line.startsWith('+') && !line.startsWith('+++') && line.slice(1).trim().length >= 4);
          if (addedLine) {
            inferred.push({ kind: 'diff_contains', pattern: addedLine.slice(1).trim().slice(0, 120) });
          }
        }
      }
      if (!inferred.some((c) => c.kind !== 'no_ignored_touched') && detail.scopePaths.length > 0) {
        inferred.push({ kind: 'paths_within_scope', paths: detail.scopePaths });
        for (const scoped of detail.scopePaths.slice(0, 5)) {
          inferred.push({ kind: 'file_changed', path: scoped });
        }
      }

      if (!inferred.some((c) => c.kind !== 'no_ignored_touched')) {
        const tagSuffix = feedbackTags.length ? ` (feedback_tag: ${feedbackTags.join(', ')})` : '';
        throw new CoreError(
          422,
          `Cannot infer substantive regression checks from historical task ${taskId.slice(0, 8)}${tagSuffix}: provide explicit checks (paths_within_scope, file_changed, diff_contains, file_contains, or command).`,
        );
      }
      checks = inferred;
    }

    const tagNote = feedbackTags.length ? ` [feedback_tag: ${feedbackTags.join(', ')}]` : '';
    const acceptance = `${detail.task.acceptance}${tagNote}`.trim();

    return this.addCase(suiteId, {
      title: detail.task.title,
      description: detail.task.description,
      acceptance,
      acceptanceKind: detail.task.acceptance_kind,
      split: normalizeEvalSplit(split),
      paths: detail.scopePaths,
      checks,
    });
  }

  private insertCaseTx(suiteId: string, ordinal: number, input: EvalCaseInput, ts: number): EvalCaseRow {
    const acceptanceKind = input.acceptanceKind ?? inferAcceptanceKind(input.paths);
    const split = normalizeEvalSplit(input.split);
    const scopedPaths = validateScopedPaths(input.paths ?? [], acceptanceKind === 'evidence-review');
    const normalizedChecks = validateCheckSpecs(input.checks ?? [], scopedPaths);
    const id = randomUUID();
    this.core.storage.db.prepare(`
      INSERT INTO eval_cases (
        id, suite_id, ordinal, title, description, acceptance, acceptance_kind, split, paths_json, checks_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      suiteId,
      ordinal,
      input.title.trim(),
      input.description.trim(),
      (input.acceptance ?? '').trim(),
      acceptanceKind,
      split,
      JSON.stringify(scopedPaths),
      JSON.stringify(normalizedChecks),
      ts,
    );
    return this.core.storage.db.prepare('SELECT * FROM eval_cases WHERE id = ?').get(id) as unknown as EvalCaseRow;
  }

  getSuite(suiteId: string): EvalSuiteRow {
    const row = this.core.storage.db.prepare('SELECT * FROM eval_suites WHERE id = ?').get(suiteId) as EvalSuiteRow | undefined;
    if (!row) throw new CoreError(404, `Eval suite not found: ${suiteId}`);
    return row;
  }

  listSuites(projectId?: string) {
    return this.core.storage.db.prepare(`
      SELECT s.*, p.name AS project_name,
             (SELECT COUNT(*) FROM eval_cases c WHERE c.suite_id = s.id) AS case_count,
             (SELECT COUNT(*) FROM eval_batches b WHERE b.suite_id = s.id) AS batch_count,
             (SELECT id FROM eval_batches b WHERE b.suite_id = s.id ORDER BY b.created_at DESC LIMIT 1) AS latest_batch_id
      FROM eval_suites s
      JOIN projects p ON p.id = s.project_id
      WHERE (? IS NULL OR s.project_id = ?)
      ORDER BY s.updated_at DESC, s.id DESC
      LIMIT 100
    `).all(projectId ?? null, projectId ?? null);
  }

  getSuiteDetail(suiteId: string) {
    const suite = this.getSuite(suiteId);
    const project = this.core.projects.get(suite.project_id);
    const cases = this.core.storage.db
      .prepare('SELECT * FROM eval_cases WHERE suite_id = ? ORDER BY ordinal ASC')
      .all(suite.id) as unknown as EvalCaseRow[];
    const batches = this.core.storage.db
      .prepare('SELECT * FROM eval_batches WHERE suite_id = ? ORDER BY created_at DESC LIMIT 30')
      .all(suite.id) as unknown as EvalBatchRow[];
    return {
      suite,
      project,
      cases: cases.map((c) => ({
        ...c,
        paths: JSON.parse(c.paths_json) as string[],
        checks: JSON.parse(c.checks_json) as EvalCheckSpec[],
      })),
      batches: batches.map((b) => ({
        ...b,
        variants: JSON.parse(b.variants_json) as EvalVariantSpec[],
      })),
    };
  }

  /**
   * Launches a multi-variant batch replay on a single frozen `base_sha`.
   * Supports `repeatCount` (`1..5`, independent task/worktree/run per repeat) and `splitFilter`.
   * Persists deterministic `evaluator_digest` & `input_fingerprint` for apples-to-apples A/B comparison.
   */
  async runBatch(
    suiteId: string,
    input: {
      variants: EvalVariantSpec[];
      maxSlots?: number;
      repeatCount?: number;
      splitFilter?: EvalSplitFilter;
      createdBy?: string;
    },
  ): Promise<{ batch: EvalBatchRow; itemCount: number; runIds: string[] }> {
    if (!input.variants || input.variants.length < 1 || input.variants.length > 8) {
      throw new CoreError(422, 'Eval batch requires between 1 and 8 variants');
    }
    const repeatCount = normalizeEvalRepeatCount(input.repeatCount);
    const splitFilter = normalizeEvalSplitFilter(input.splitFilter);
    const detail = this.getSuiteDetail(suiteId);
    const targetCases = splitFilter === 'all'
      ? detail.cases
      : detail.cases.filter((c) => c.split === splitFilter);
    if (targetCases.length === 0) {
      throw new CoreError(
        422,
        splitFilter === 'all'
          ? 'Eval suite has no cases to run'
          : `Eval suite has no '${splitFilter}' cases to run`,
      );
    }

    const project = detail.project;
    const baseSha = await this.core.ledger.headSha(project.workspace_root);
    const requestedSlots = Math.max(1, Math.min(2, input.maxSlots ?? 1));
    // Single-variant runs do not create experiment_groups, so effective slot concurrency is always 1.
    const maxSlots = input.variants.length >= 2 ? requestedSlots : 1;
    const createdBy = input.createdBy?.trim() || 'owner';
    const { profile: truthProfile } = this.core.projects.getTruthProfile(project.id);
    const evaluatorDigest = computeEvalEvaluatorDigest(targetCases, truthProfile.verifierSandbox);
    const inputFingerprint = computeEvalInputFingerprint({
      suiteId: detail.suite.id,
      baseSha,
      repeatCount,
      maxSlots,
      splitFilter,
      cases: targetCases,
      evaluatorDigest,
    });
    const normalizedVariants: EvalVariantSpec[] = input.variants.map((v, idx) => ({
      label: v.label?.trim() || `${v.harnessId}#${idx + 1}`,
      harnessId: v.harnessId,
      agentId: v.agentId,
      agentVersion: v.agentVersion,
    }));

    // Pre-flight validation + active Capability Gate & T1 Sandbox check BEFORE creating any batch/task/run rows!
    for (const v of normalizedVariants) {
      const harness = this.core.harnesses.current(v.harnessId);
      if (!harness.enabled) throw new CoreError(409, `Harness disabled: ${v.harnessId}`, 'harness_scope');
      const adapter = this.core.adapters.get(harness.adapterKind);
      let agentRequireApproval = false;
      if (v.agentId) {
        const agent = v.agentVersion !== undefined
          ? this.core.agents.select(v.agentId, v.agentVersion, project.id)
          : this.core.agents.current(v.agentId);
        if (agent.projectId !== project.id) throw new CoreError(422, 'Agent belongs to another project', 'agent_scope');
        if (!agent.enabled) throw new CoreError(409, 'Agent is disabled', 'agent_scope');
        agentRequireApproval = agent.requireApproval;
      }

      const distinctKinds = [...new Set(targetCases.map((c) => c.acceptance_kind))];
      let firstProbe = true;
      for (const acceptanceKind of distinctKinds) {
        let resolved;
        try {
          resolved = await resolveRunGateAndTier({
            harness,
            adapter,
            harnesses: this.core.harnesses,
            sandbox: this.core.sandbox,
            acceptanceKind,
            agentRequireApproval,
            freshHealth: firstProbe,
          });
          firstProbe = false;
        } catch (err) {
          this.core.audit.denied('runtime', 'eval_run_batch', 'capability_unmeasurable');
          throw new CoreError(
            422,
            `Variant "${v.label}" (${harness.harnessId}) binary version probe failed: ${err instanceof Error ? err.message : String(err)}`,
            'capability_unmeasurable',
          );
        }
        if (
          !resolved.gate.allowed
          && (resolved.gate.denial === 'sandbox_unavailable' || resolved.gate.denial === 'sandbox_image_missing')
        ) {
          this.core.audit.denied('runtime', 'eval_run_batch', resolved.gate.denial);
          throw new CoreError(
            409,
            `Variant "${v.label}" (${harness.harnessId}) blocked by T1 Sandbox Gate: ${resolved.gate.reason}`,
            resolved.gate.denial,
            resolved.gate.denial,
          );
        }
        if (harness.adapterKind === 'acp' && (!resolved.binVersion || resolved.binVersion === 'unknown')) {
          this.core.audit.denied('runtime', 'eval_run_batch', 'capability_unmeasurable');
          throw new CoreError(
            422,
            `Variant "${v.label}" (${harness.harnessId}) binary could not be measured (missing, broken, or timed out on --version)`,
            'capability_unmeasurable',
          );
        }
        if (!resolved.gate.allowed) {
          this.core.audit.denied('runtime', 'eval_run_batch', resolved.gate.denial);
          throw new CoreError(
            422,
            `Variant "${v.label}" (${harness.harnessId}) blocked by Capability Gate: ${resolved.gate.reason}`,
            resolved.gate.denial,
          );
        }
      }
    }

    const batchId = randomUUID();
    const ts = this.now();
    const allRunIds: string[] = [];

    this.core.storage.transaction(() => {
      this.core.storage.db.prepare(`
        INSERT INTO eval_batches (
          id, suite_id, project_id, base_sha, variants_json, max_slots,
          repeat_count, split_filter, evaluator_digest, input_fingerprint,
          state, created_by, created_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, NULL)
      `).run(
        batchId,
        detail.suite.id,
        project.id,
        baseSha,
        JSON.stringify(normalizedVariants),
        maxSlots,
        repeatCount,
        splitFilter,
        evaluatorDigest,
        inputFingerprint,
        createdBy,
        ts,
      );

      for (const evalCase of targetCases) {
        for (let ri = 1; ri <= repeatCount; ri += 1) {
          const repeatSuffix = repeatCount > 1 ? ` (r${ri}/${repeatCount})` : '';
          const enqueued = this.core.enqueueEvalCaseRunsTx({
            projectId: project.id,
            baseSha,
            title: `[Eval:${detail.suite.name}] ${evalCase.title}${repeatSuffix}`,
            description: evalCase.description,
            acceptance: evalCase.acceptance,
            acceptanceKind: evalCase.acceptance_kind,
            paths: evalCase.paths,
            variants: normalizedVariants,
            maxSlots,
            createdBy,
          });

          for (let vi = 0; vi < normalizedVariants.length; vi += 1) {
            const runId = enqueued.runIds[vi]!;
            allRunIds.push(runId);
            this.core.storage.db.prepare(`
              INSERT INTO eval_batch_items (
                id, batch_id, case_id, variant_index, repeat_index, variant_label, task_id, experiment_group_id,
                run_id, grade_state, passed_checks, total_checks, grade_json, graded_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, NULL)
            `).run(
              randomUUID(),
              batchId,
              evalCase.id,
              vi,
              ri,
              normalizedVariants[vi]!.label,
              enqueued.taskId,
              enqueued.experimentGroupId,
              runId,
              evalCase.checks.length,
            );
          }
        }
      }

      this.core.events.emit({
        type: 'eval.batch_started',
        projectId: project.id,
        payload: {
          batchId,
          suiteId: detail.suite.id,
          caseCount: targetCases.length,
          repeatCount,
          splitFilter,
          inputFingerprint,
          evaluatorDigest,
          variantCount: normalizedVariants.length,
          runCount: allRunIds.length,
        },
      });
    });

    this.core.kick();
    const batch = this.getBatch(batchId);
    return { batch, itemCount: allRunIds.length, runIds: allRunIds };
  }

  getBatch(batchId: string): EvalBatchRow {
    const row = this.core.storage.db.prepare('SELECT * FROM eval_batches WHERE id = ?').get(batchId) as EvalBatchRow | undefined;
    if (!row) throw new CoreError(404, `Eval batch not found: ${batchId}`);
    return row;
  }

  /**
   * Atomically cancels a running Eval Batch inside a single SQLite transaction first
   * (transitioning `eval_batches.state = 'cancelled'`, marking pending items `'error'`, cancelling
   * queued/parked runs, rejecting pending approvals, and releasing suspended locks), and only
   * then signals active in-memory abort handles & emits `eval.batch_cancelled` post-commit.
   * Distinguishes `stoppedRuns` (already cancelled in DB) from `abortingRuns` (in-flight runs
   * signalled to abort asynchronously).
   */
  cancelBatch(
    batchId: string,
    decidedBy = 'owner',
  ): { batch: EvalBatchRow; stoppedRuns: number; abortingRuns: number } {
    const existing = this.getBatch(batchId);
    if (existing.state !== 'running') {
      return { batch: existing, stoppedRuns: 0, abortingRuns: 0 };
    }

    const ts = this.now();
    const { cancelled, stoppedRuns, abortingRuns, runIdsToAbort } = this.core.storage.transaction(() => {
      const transitioned = this.core.storage.db.prepare(`
        UPDATE eval_batches
        SET state = 'cancelled', completed_at = ?
        WHERE id = ? AND state = 'running'
      `).run(ts, existing.id);
      if (Number(transitioned.changes) !== 1) {
        return { cancelled: false, stoppedRuns: 0, abortingRuns: 0, runIdsToAbort: [] as string[] };
      }

      const pendingItems = this.core.storage.db.prepare(`
        SELECT * FROM eval_batch_items
        WHERE batch_id = ? AND grade_state = 'pending'
      `).all(existing.id) as unknown as EvalBatchItemRow[];

      let stopped = 0;
      let aborting = 0;
      const toAbort: string[] = [];
      for (const item of pendingItems) {
        const outcome = this.core.cancelRunInTx(item.run_id, ts, `owner:cancel_batch:${decidedBy}`);
        if (outcome === 'cancelled') {
          stopped += 1;
        } else if (outcome === 'aborting') {
          aborting += 1;
          toAbort.push(item.run_id);
        }
        this.core.storage.db.prepare(`
          UPDATE eval_batch_items
          SET grade_state = 'error', passed_checks = 0, grade_json = ?, graded_at = ?, grading_claimed_at = NULL
          WHERE id = ? AND grade_state = 'pending'
        `).run(
          JSON.stringify({ error: `Batch cancelled by ${decidedBy}`, checks: [] }),
          ts,
          item.id,
        );
      }

      return { cancelled: true, stoppedRuns: stopped, abortingRuns: aborting, runIdsToAbort: toAbort };
    });

    if (cancelled) {
      if (runIdsToAbort.length > 0) {
        this.core.abortActiveRunHandles(runIdsToAbort);
      }
      this.core.events.emit({
        type: 'eval.batch_cancelled',
        projectId: existing.project_id,
        payload: { batchId: existing.id, suiteId: existing.suite_id, stoppedRuns, abortingRuns, decidedBy },
      });
    }

    return { batch: this.getBatch(batchId), stoppedRuns, abortingRuns };
  }

  /**
   * Deterministically grades newly finished runs in `batchId` using host-executed checks only
   * (`client-executed`), protected by:
   * - Phase 1 atomic SQLite claim (`grading_claimed_at`)
   * - Periodic + per-check heartbeat lease renewal (`WHERE id = ? AND grade_state = 'pending' AND grading_claimed_at = ?`)
   *   so multi-check / long-running suites never lose their lease while alive, yet dead workers recover within `gradingLeaseMs`
   * - Phase 2 final CAS write using the latest renewed claim token, plus AbortSignal cancellation if the batch is cancelled mid-command.
   */
  async gradeBatch(batchId: string): Promise<{ gradedNow: number; pendingRemaining: number }> {
    const batch = this.getBatch(batchId);
    if (batch.state === 'cancelled') {
      return { gradedNow: 0, pendingRemaining: 0 };
    }

    const project = this.core.projects.get(batch.project_id);
    const pendingItems = this.core.storage.db.prepare(`
      SELECT * FROM eval_batch_items
      WHERE batch_id = ? AND grade_state = 'pending'
      ORDER BY case_id ASC, variant_index ASC, repeat_index ASC
    `).all(batch.id) as unknown as EvalBatchItemRow[];

    let gradedNow = 0;
    for (const item of pendingItems) {
      const run = this.core.getRun(item.run_id);
      if (['queued', 'starting', 'running', 'waiting_approval'].includes(run.state)) {
        continue;
      }

      // Phase 1: Atomic SQLite claim before doing any git/command work
      const initialClaimTs = this.now();
      const staleBefore = initialClaimTs - this.gradingLeaseMs;
      const claimed = this.core.storage.db.prepare(`
        UPDATE eval_batch_items
        SET grading_claimed_at = ?
        WHERE id = ? AND grade_state = 'pending'
          AND (grading_claimed_at IS NULL OR grading_claimed_at <= ?)
      `).run(initialClaimTs, item.id, staleBefore);
      if (Number(claimed.changes) !== 1) {
        continue; // Already claimed or graded by another caller
      }

      let currentClaimTs = initialClaimTs;
      let leaseLost = false;
      const leaseAbort = new AbortController();
      const renewLease = (): boolean => {
        if (leaseLost) return false;
        const nextTs = Math.max(this.now(), currentClaimTs + 1);
        const res = this.core.storage.db.prepare(`
          UPDATE eval_batch_items
          SET grading_claimed_at = ?
          WHERE id = ? AND grade_state = 'pending' AND grading_claimed_at = ?
        `).run(nextTs, item.id, currentClaimTs);
        if (Number(res.changes) !== 1) {
          leaseLost = true;
          leaseAbort.abort(new Error('Grading claim lease lost or batch cancelled'));
          return false;
        }
        currentClaimTs = nextTs;
        return true;
      };

      const heartbeat = setInterval(() => {
        try {
          renewLease();
        } catch {
          // Final CAS or next check will observe exact DB state
        }
      }, this.gradingHeartbeatMs);
      heartbeat.unref();

      try {
        const evalCase = this.core.storage.db
          .prepare('SELECT * FROM eval_cases WHERE id = ?')
          .get(item.case_id) as unknown as EvalCaseRow;
        const checks = JSON.parse(evalCase.checks_json) as EvalCheckSpec[];
        const casePaths = JSON.parse(evalCase.paths_json) as string[];

        if (run.state !== 'succeeded' || !run.result_tree_sha) {
          clearInterval(heartbeat);
          if (!leaseLost) {
            const ts = this.now();
            const fin = this.core.storage.db.prepare(`
              UPDATE eval_batch_items
              SET grade_state = 'error', passed_checks = 0, total_checks = ?, grade_json = ?, graded_at = ?, grading_claimed_at = NULL
              WHERE id = ? AND grade_state = 'pending' AND grading_claimed_at = ?
            `).run(
              checks.length,
              JSON.stringify({
                error: run.error ?? `Run ended in state '${run.state}' without a tree snapshot`,
                checks: [],
              }),
              ts,
              item.id,
              currentClaimTs,
            );
            if (Number(fin.changes) === 1) gradedNow += 1;
          }
          continue;
        }

        const diff = await this.core.getRunDiff(run.id);
        const { profile: evalTruthProfile } = this.core.projects.getTruthProfile(project.id);
        const results: EvalCheckResult[] = await evaluateChecksAgainstSnapshot({
          ledger: this.core.ledger,
          workspaceRoot: project.workspace_root,
          runBase: run.run_base,
          resultTreeSha: run.result_tree_sha,
          diff,
          checks,
          fallbackScopePaths: casePaths,
          allowUnscopedPathsPass: false,
          sandbox: this.core.sandbox,
          verifierSandbox: evalTruthProfile.verifierSandbox,
          signal: leaseAbort.signal,
          shouldStop: () => leaseLost,
          onAfterCheck: () => {
            renewLease();
          },
        });

        clearInterval(heartbeat);
        if (leaseLost) continue;

        const passedChecks = results.filter((r) => r.passed).length;
        const gradeState: EvalGradeState = passedChecks === checks.length ? 'passed' : 'failed';
        const ts = this.now();
        // Phase 2: Final CAS write fenced by the latest renewed claim token
        const fin = this.core.storage.db.prepare(`
          UPDATE eval_batch_items
          SET grade_state = ?, passed_checks = ?, total_checks = ?, grade_json = ?, graded_at = ?, grading_claimed_at = NULL
          WHERE id = ? AND grade_state = 'pending' AND grading_claimed_at = ?
        `).run(gradeState, passedChecks, checks.length, JSON.stringify({ checks: results }), ts, item.id, currentClaimTs);
        if (Number(fin.changes) === 1) gradedNow += 1;
      } catch (err) {
        clearInterval(heartbeat);
        // Release claim cleanly on unexpected failure so item is not stuck for the lease window
        this.core.storage.db.prepare(`
          UPDATE eval_batch_items SET grading_claimed_at = NULL
          WHERE id = ? AND grade_state = 'pending' AND grading_claimed_at = ?
        `).run(item.id, currentClaimTs);
        throw err;
      } finally {
        clearInterval(heartbeat);
      }
    }

    const rem = this.core.storage.db
      .prepare("SELECT COUNT(*) AS c FROM eval_batch_items WHERE batch_id = ? AND grade_state = 'pending'")
      .get(batch.id) as { c: number };
    const pendingRemaining = Number(rem.c);

    if (pendingRemaining === 0) {
      const ts = this.now();
      const done = this.core.storage.db
        .prepare("UPDATE eval_batches SET state = 'completed', completed_at = ? WHERE id = ? AND state = 'running'")
        .run(ts, batch.id);
      if (Number(done.changes) === 1) {
        this.core.events.emit({
          type: 'eval.batch_completed',
          projectId: batch.project_id,
          payload: { batchId: batch.id, suiteId: batch.suite_id },
        });
      }
    }

    return { gradedNow, pendingRemaining };
  }

  /**
   * Auto-grades finished runs and builds the honest cross-variant Scoreboard + Case×Variant Matrix.
   * Respects `evaluateTokenComparison` so cross-source token totals are NEVER falsely compared!
   */
  async getBatchReport(batchId: string) {
    await this.gradeBatch(batchId);
    const batch = this.getBatch(batchId);
    const suite = this.getSuite(batch.suite_id);
    const project = this.core.projects.get(batch.project_id);
    const variants = JSON.parse(batch.variants_json) as EvalVariantSpec[];
    const cases = this.core.storage.db
      .prepare('SELECT * FROM eval_cases WHERE suite_id = ? ORDER BY ordinal ASC')
      .all(suite.id) as unknown as EvalCaseRow[];

    const items = this.core.storage.db.prepare(`
      SELECT i.*,
             c.split AS case_split,
             r.state AS run_state, r.harness_id, r.harness_version, r.harness_bin_version,
             r.interrupted, r.started_at, r.duration_ms, r.token_in, r.token_out, r.token_source,
             r.cost_micro_usd, r.write_enforcement,
             r.result_tree_sha, r.error AS run_error
      FROM eval_batch_items i
      JOIN eval_cases c ON c.id = i.case_id
      JOIN task_runs r ON r.id = i.run_id
      WHERE i.batch_id = ?
      ORDER BY i.case_id ASC, i.variant_index ASC, i.repeat_index ASC
    `).all(batch.id) as unknown as EvalJoinedItem[];

    // Gather ignoredTouched counts, feedback_tags, and human false-positive overrides per run
    const runIds = items.map((it) => it.run_id);
    const ignoredByRun = new Map<string, number>();
    const tagsByRun = new Map<string, string[]>();
    const humanOverrideRuns = new Set<string>();
    if (runIds.length > 0) {
      const placeholders = runIds.map(() => '?').join(',');
      const ignRows = this.core.storage.db.prepare(`
        SELECT run_id, ignored_touched_json FROM task_run_events
        WHERE run_id IN (${placeholders}) AND ignored_touched_json IS NOT NULL
      `).all(...runIds) as Array<{ run_id: string; ignored_touched_json: string }>;
      for (const r of ignRows) {
        const list = JSON.parse(r.ignored_touched_json) as string[];
        if (list.length > 0) ignoredByRun.set(r.run_id, (ignoredByRun.get(r.run_id) ?? 0) + list.length);
      }

      const tagRows = this.core.storage.db.prepare(`
        SELECT run_id, feedback_tag FROM approvals
        WHERE run_id IN (${placeholders}) AND feedback_tag IS NOT NULL
      `).all(...runIds) as Array<{ run_id: string; feedback_tag: string }>;
      for (const t of tagRows) {
        const arr = tagsByRun.get(t.run_id) ?? [];
        arr.push(t.feedback_tag);
        tagsByRun.set(t.run_id, arr);
      }

      const adjRows = this.core.storage.db.prepare(`
        SELECT run_id, action, dispositions_json FROM run_adjudications
        WHERE run_id IN (${placeholders})
      `).all(...runIds) as Array<{ run_id: string; action: string; dispositions_json: string }>;
      for (const a of adjRows) {
        if (a.action === 'manual_waiver' || a.dispositions_json.includes('"false_positive"')) {
          humanOverrideRuns.add(a.run_id);
        }
      }

      const ovRows = this.core.storage.db.prepare(`
        SELECT DISTINCT run_id FROM policy_rule_events
        WHERE run_id IN (${placeholders}) AND event_kind = 'human_override'
      `).all(...runIds) as Array<{ run_id: string }>;
      for (const o of ovRows) humanOverrideRuns.add(o.run_id);
    }

    const tokenComparison = evaluateTokenComparison(items.map((it) => ({ token_source: it.token_source })));
    const repeatCount = Math.max(1, batch.repeat_count ?? 1);

    const scoreboard: EvalVariantScoreboardRow[] = variants.map((v, idx) =>
      computeVariantMetrics({
        variant: v,
        variantIndex: idx,
        items: items.filter((it) => it.variant_index === idx),
        repeatCount,
        ignoredByRun,
        tagsByRun,
        humanOverrideRuns,
      }),
    );

    const splitBreakdown = computeSplitBreakdown(items, repeatCount, humanOverrideRuns);
    const caseIdsInBatch = new Set(items.map((it) => it.case_id));
    const reportCases = caseIdsInBatch.size > 0
      ? cases.filter((c) => caseIdsInBatch.has(c.id))
      : cases;

    const matrix = reportCases.map((c) => ({
      caseId: c.id,
      ordinal: c.ordinal,
      title: c.title,
      split: c.split,
      acceptanceKind: c.acceptance_kind,
      checksCount: (JSON.parse(c.checks_json) as EvalCheckSpec[]).length,
      cells: variants.map((_v, idx) => {
        const cellItems = items
          .filter((x) => x.case_id === c.id && x.variant_index === idx)
          .sort((a, b) => a.repeat_index - b.repeat_index);
        if (cellItems.length === 0) return null;
        const primary = cellItems[0]!;
        const passedRepeats = cellItems.filter((x) => x.grade_state === 'passed').length;
        const failedRepeats = cellItems.filter((x) => x.grade_state === 'failed').length;
        const errorRepeats = cellItems.filter((x) => x.grade_state === 'error').length;
        const pendingRepeats = cellItems.filter((x) => x.grade_state === 'pending').length;
        const passedAll = pendingRepeats === 0 && passedRepeats === cellItems.length && cellItems.length >= repeatCount;
        const passedAny = passedRepeats > 0;
        const flipped = repeatCount >= 2 && passedRepeats > 0 && (failedRepeats + errorRepeats) > 0;
        const aggregateGradeState: EvalGradeState = pendingRepeats > 0
          ? 'pending'
          : errorRepeats > 0
            ? 'error'
            : failedRepeats > 0
              ? 'failed'
              : 'passed';
        return {
          itemId: primary.id,
          variantIndex: idx,
          variantLabel: primary.variant_label,
          taskId: primary.task_id,
          runId: primary.run_id,
          runState: primary.run_state,
          gradeState: cellItems.length === 1 ? primary.grade_state : aggregateGradeState,
          passedChecks: primary.passed_checks,
          totalChecks: primary.total_checks,
          durationMs: primary.duration_ms,
          tokenIn: primary.token_in,
          tokenOut: primary.token_out,
          tokenSource: primary.token_source,
          costMicroUsd: primary.cost_micro_usd,
          writeEnforcement: primary.write_enforcement,
          treeSha: primary.result_tree_sha,
          grade: primary.grade_json ? JSON.parse(primary.grade_json) : null,
          split: c.split,
          repeatCount,
          totalRepeats: cellItems.length,
          passedRepeats,
          failedRepeats,
          errorRepeats,
          pendingRepeats,
          passedAll,
          passedAny,
          flipped,
          repeats: cellItems.map((it) => ({
            repeatIndex: it.repeat_index,
            itemId: it.id,
            taskId: it.task_id,
            runId: it.run_id,
            runState: it.run_state,
            gradeState: it.grade_state,
            passedChecks: it.passed_checks,
            totalChecks: it.total_checks,
            durationMs: it.duration_ms,
            tokenIn: it.token_in,
            tokenOut: it.token_out,
            tokenSource: it.token_source,
            costMicroUsd: it.cost_micro_usd,
            writeEnforcement: it.write_enforcement,
            treeSha: it.result_tree_sha,
            grade: it.grade_json ? JSON.parse(it.grade_json) : null,
          })),
        };
      }),
    }));

    const replaySha = computeBatchReplaySha(batch, items);

    return {
      replaySha,
      batch: { ...batch, variants },
      suite,
      project,
      tokenComparison,
      scoreboard,
      splitBreakdown,
      matrix,
    };
  }

  /**
   * Compares two Eval batches after enforcing exact `input_fingerprint` equality (422 on mismatch).
   * Returns aggregate split breakdown without leaking per-case `validation` failure details.
   */
  async compareBatches(baselineBatchId: string, candidateBatchId: string): Promise<EvalBatchComparison> {
    const baseline = await this.getBatchReport(baselineBatchId);
    const candidate = await this.getBatchReport(candidateBatchId);
    return computeBatchComparison(baseline, candidate);
  }
}
