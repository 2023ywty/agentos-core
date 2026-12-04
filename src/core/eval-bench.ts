import { randomUUID } from 'node:crypto';
import type { ControlPlane } from './control-plane.js';
import { evaluateCapabilityGate, evaluateTokenComparison, inferAcceptanceKind } from './gates.js';
import { CoreError } from '../domain/errors.js';
import {
  currentEnvPlatform,
  type AcceptanceKind,
  type EvalBatchItemRow,
  type EvalBatchRow,
  type EvalCaseRow,
  type EvalCheckSpec,
  type EvalGradeState,
  type EvalSuiteRow,
  type EvalVariantSpec,
  type TaskRunRow,
  type TokenUsageSource,
  type WriteEnforcementMode,
} from '../domain/types.js';
import { buildChildEnv, killProcessTree, spawnSupervised } from '../runtime/process-supervisor.js';
import { isPathWithinScope, normalizeObservedRepoPath, validateScopedPaths } from '../workspace/scope-guard.js';

const MAX_COMMAND_TIMEOUT_MS = 600_000; // 10 minutes for real build/test suites
const DEFAULT_GRADING_CLAIM_LEASE_MS = 120_000; // Renewed periodically by heartbeat during grading; stale claims recover in 2 min
const DEFAULT_GRADING_HEARTBEAT_MS = 15_000;

export interface EvalCaseInput {
  title: string;
  description: string;
  acceptance?: string;
  acceptanceKind?: AcceptanceKind;
  paths?: string[];
  checks?: EvalCheckSpec[];
}

export interface EvalSuiteCreateInput {
  projectId: string;
  name: string;
  description?: string;
  cases: EvalCaseInput[];
}

export interface EvalCheckResult {
  kind: EvalCheckSpec['kind'];
  passed: boolean;
  detail: string;
  evidenceSource: 'client-executed';
}

export interface EvalVariantScoreboardRow {
  variantIndex: number;
  label: string;
  harnessId: string;
  agentId: string | null;
  agentVersion: number | null;
  totalCases: number;
  passedCases: number;
  failedCases: number;
  errorCases: number;
  pendingCases: number;
  passRate: number | null;
  avgDurationMs: number | null;
  p50DurationMs: number | null;
  totalTokenIn: number | null;
  totalTokenOut: number | null;
  tokenSource: TokenUsageSource | null;
  bypassCount: number;
  ignoredTouchedCount: number;
  feedbackTags: Record<string, number>;
}

function matchPattern(text: string, pattern: string, isRegex?: boolean): boolean {
  if (!isRegex) return text.includes(pattern);
  try {
    return new RegExp(pattern, 'm').test(text);
  } catch {
    throw new CoreError(422, `Invalid regex pattern in eval check: ${pattern}`);
  }
}

async function runIsolatedGraderCommand(
  cwd: string,
  command: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ exitCode: number; output: string }> {
  if (signal?.aborted) {
    return { exitCode: 130, output: '[aborted: grading claim lease lost or batch cancelled]' };
  }
  const child = spawnSupervised(command, args, {
    cwd,
    env: buildChildEnv([]), // Never leak secrets into grader commands
  });
  let out = '';
  const append = (chunk: Buffer) => {
    if (out.length < 4000) out += chunk.toString('utf8');
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);

  return new Promise<{ exitCode: number; output: string }>((resolve) => {
    let settled = false;
    const onAbort = () => {
      void killProcessTree(child, 300);
      finish(130, '\n[aborted: grading claim lease lost or batch cancelled]');
    };
    const finish = (exitCode: number, suffix = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ exitCode, output: (out + suffix).trim().slice(0, 1000) });
    };
    const timer = setTimeout(() => {
      void killProcessTree(child, 500);
      finish(124, `\n[timed out after ${timeoutMs}ms]`);
    }, Math.min(MAX_COMMAND_TIMEOUT_MS, Math.max(1000, timeoutMs)));
    timer.unref();

    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (err) => finish(127, `\n${err.message}`));
    child.on('close', (code) => finish(code ?? 1));
  });
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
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

  /**
   * Turns a historical task into a regression eval case.
   * Infers substantive checks (`file_changed` / `diff_contains`) from the task's diff, `scopePaths`,
   * and `approvals.feedback_tag` when `explicitChecks` are not supplied.
   * Fail-closed: rejects with 422 if no substantive assertion can be inferred (refuses empty/trivial checks).
   */
  async importCaseFromTask(suiteId: string, taskId: string, explicitChecks?: EvalCheckSpec[]): Promise<EvalCaseRow> {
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
      paths: detail.scopePaths,
      checks,
    });
  }

  private insertCaseTx(suiteId: string, ordinal: number, input: EvalCaseInput, ts: number): EvalCaseRow {
    const acceptanceKind = input.acceptanceKind ?? inferAcceptanceKind(input.paths);
    const scopedPaths = validateScopedPaths(input.paths ?? [], acceptanceKind === 'evidence-review');
    const normalizedChecks: EvalCheckSpec[] = [];
    for (const c of input.checks ?? []) {
      if ((c.kind === 'diff_contains' || c.kind === 'file_contains') && c.isRegex) {
        try {
          new RegExp(c.pattern, 'm');
        } catch {
          throw new CoreError(422, `Invalid regex pattern in eval check: ${c.pattern}`);
        }
        normalizedChecks.push(c);
      } else if (c.kind === 'paths_within_scope') {
        const explicit = c.paths ? validateScopedPaths(c.paths, true) : [];
        if (explicit.length === 0 && scopedPaths.length === 0) {
          throw new CoreError(
            422,
            'paths_within_scope check requires non-empty check.paths or case paths',
            'file_scope',
          );
        }
        normalizedChecks.push(
          explicit.length > 0 ? { kind: 'paths_within_scope', paths: explicit } : { kind: 'paths_within_scope' },
        );
      } else if (c.kind === 'command') {
        if (c.linkDirs && c.linkDirs.length > 0 && c.prepare) {
          throw new CoreError(
            422,
            'Eval command check cannot combine linkDirs and prepare: prepare commands could mutate source-repo directories through junctions. Use either linkDirs or prepare, not both.',
          );
        }
        normalizedChecks.push(c);
      } else {
        normalizedChecks.push(c);
      }
    }
    const id = randomUUID();
    this.core.storage.db.prepare(`
      INSERT INTO eval_cases (
        id, suite_id, ordinal, title, description, acceptance, acceptance_kind, paths_json, checks_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      suiteId,
      ordinal,
      input.title.trim(),
      input.description.trim(),
      (input.acceptance ?? '').trim(),
      acceptanceKind,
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
   * Every variant run passes through the real `SchedulingPolicy`, locks, and `evaluateCapabilityGate`.
   */
  async runBatch(
    suiteId: string,
    input: {
      variants: EvalVariantSpec[];
      maxSlots?: number;
      createdBy?: string;
    },
  ): Promise<{ batch: EvalBatchRow; itemCount: number; runIds: string[] }> {
    if (!input.variants || input.variants.length < 1 || input.variants.length > 8) {
      throw new CoreError(422, 'Eval batch requires between 1 and 8 variants');
    }
    const detail = this.getSuiteDetail(suiteId);
    if (detail.cases.length === 0) {
      throw new CoreError(422, 'Eval suite has no cases to run');
    }

    const project = detail.project;
    const baseSha = await this.core.ledger.headSha(project.workspace_root);
    const maxSlots = Math.max(1, Math.min(2, input.maxSlots ?? 1));
    const createdBy = input.createdBy?.trim() || 'owner';
    const normalizedVariants: EvalVariantSpec[] = input.variants.map((v, idx) => ({
      label: v.label?.trim() || `${v.harnessId}#${idx + 1}`,
      harnessId: v.harnessId,
      agentId: v.agentId,
      agentVersion: v.agentVersion,
    }));

    // Pre-flight validation + active Capability Gate check BEFORE creating any batch/task/run rows!
    const binVersionCache = new Map<string, string>();
    const envPlatform = currentEnvPlatform();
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

      let binVersion = binVersionCache.get(harness.harnessId);
      if (!binVersion) {
        try {
          binVersion = await adapter.probeBinaryVersion(harness);
        } catch (err) {
          this.core.audit.denied('runtime', 'eval_run_batch', 'capability_unmeasurable');
          throw new CoreError(
            422,
            `Variant "${v.label}" (${harness.harnessId}) binary version probe failed: ${err instanceof Error ? err.message : String(err)}`,
            'capability_unmeasurable',
          );
        }
        if (harness.adapterKind === 'acp' && (!binVersion || binVersion === 'unknown')) {
          this.core.audit.denied('runtime', 'eval_run_batch', 'capability_unmeasurable');
          throw new CoreError(
            422,
            `Variant "${v.label}" (${harness.harnessId}) binary could not be measured (missing, broken, or timed out on --version)`,
            'capability_unmeasurable',
          );
        }
        binVersionCache.set(harness.harnessId, binVersion);
      }
      const caps = this.core.harnesses.lookupCapabilities(harness.harnessId, binVersion, envPlatform);

      for (const evalCase of detail.cases) {
        const gate = evaluateCapabilityGate({
          adapterKind: harness.adapterKind,
          acceptanceKind: evalCase.acceptance_kind,
          capabilities: caps,
          harnessPolicy: harness.policy,
          agentRequireApproval,
        });
        if (!gate.allowed) {
          this.core.audit.denied('runtime', 'eval_run_batch', gate.denial);
          throw new CoreError(422, `Variant "${v.label}" (${harness.harnessId}) blocked by Capability Gate: ${gate.reason}`, gate.denial);
        }
      }
    }

    const batchId = randomUUID();
    const ts = this.now();
    const allRunIds: string[] = [];

    this.core.storage.transaction(() => {
      this.core.storage.db.prepare(`
        INSERT INTO eval_batches (
          id, suite_id, project_id, base_sha, variants_json, max_slots, state, created_by, created_at, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'running', ?, ?, NULL)
      `).run(
        batchId,
        detail.suite.id,
        project.id,
        baseSha,
        JSON.stringify(normalizedVariants),
        maxSlots,
        createdBy,
        ts,
      );

      for (const evalCase of detail.cases) {
        const enqueued = this.core.enqueueEvalCaseRunsTx({
          projectId: project.id,
          baseSha,
          title: `[Eval:${detail.suite.name}] ${evalCase.title}`,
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
              id, batch_id, case_id, variant_index, variant_label, task_id, experiment_group_id,
              run_id, grade_state, passed_checks, total_checks, grade_json, graded_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, NULL)
          `).run(
            randomUUID(),
            batchId,
            evalCase.id,
            vi,
            normalizedVariants[vi]!.label,
            enqueued.taskId,
            enqueued.experimentGroupId,
            runId,
            evalCase.checks.length,
          );
        }
      }

      this.core.events.emit({
        type: 'eval.batch_started',
        projectId: project.id,
        payload: {
          batchId,
          suiteId: detail.suite.id,
          caseCount: detail.cases.length,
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
      ORDER BY case_id ASC, variant_index ASC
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
        const changedSet = new Set(diff.changedFiles.map(normalizeObservedRepoPath));
        const results: EvalCheckResult[] = [];

        for (const check of checks) {
          if (leaseLost) break;
          try {
            if (check.kind === 'file_changed') {
              const target = normalizeObservedRepoPath(check.path);
              const passed = changedSet.has(target);
              results.push({
                kind: 'file_changed',
                passed,
                detail: passed ? `Changed: ${target}` : `Expected changed file missing: ${target}`,
                evidenceSource: 'client-executed',
              });
            } else if (check.kind === 'diff_contains') {
              const passed = matchPattern(diff.diff, check.pattern, check.isRegex);
              results.push({
                kind: 'diff_contains',
                passed,
                detail: passed ? `Diff matched ${check.pattern}` : `Diff did not match ${check.pattern}`,
                evidenceSource: 'client-executed',
              });
            } else if (check.kind === 'file_contains') {
              const target = normalizeObservedRepoPath(check.path);
              const content = await this.core.ledger.readFileFromTree(project.workspace_root, run.result_tree_sha, target);
              const passed = content !== null && matchPattern(content, check.pattern, check.isRegex);
              results.push({
                kind: 'file_contains',
                passed,
                detail: content === null
                  ? `File missing in snapshot: ${target}`
                  : passed
                    ? `${target} matched ${check.pattern}`
                    : `${target} did not match ${check.pattern}`,
                evidenceSource: 'client-executed',
              });
            } else if (check.kind === 'no_ignored_touched') {
              const allowPrefixes = (check.allowPrefixes ?? [])
                .map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').trim())
                .filter(Boolean);
              const violations = diff.ignoredTouched.filter((entry) => {
                const norm = entry.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
                return !allowPrefixes.some((pref) => {
                  const base = pref.replace(/\/+$/, '');
                  return norm === pref || norm === base || norm.startsWith(`${base}/`);
                });
              });
              const passed = violations.length === 0;
              const exempted = diff.ignoredTouched.length - violations.length;
              results.push({
                kind: 'no_ignored_touched',
                passed,
                detail: passed
                  ? (exempted > 0
                    ? `Zero disallowed .gitignore files touched (${exempted} build/cache path(s) exempted)`
                    : 'Zero .gitignore files touched')
                  : `Ignored files touched: ${violations.join(', ')}`,
                evidenceSource: 'client-executed',
              });
            } else if (check.kind === 'paths_within_scope') {
              const allowed = check.paths && check.paths.length > 0 ? check.paths : casePaths;
              if (allowed.length === 0) {
                results.push({
                  kind: 'paths_within_scope',
                  passed: false,
                  detail: 'No scope paths configured for paths_within_scope (fail-closed)',
                  evidenceSource: 'client-executed',
                });
              } else {
                const drifted = diff.changedFiles.filter((f) => !isPathWithinScope(f, allowed));
                const passed = drifted.length === 0;
                results.push({
                  kind: 'paths_within_scope',
                  passed,
                  detail: passed
                    ? `All ${diff.changedFiles.length} changed file(s) within scope (${allowed.join(', ')})`
                    : `Out-of-scope file(s): ${drifted.join(', ')} (allowed: ${allowed.join(', ')})`,
                  evidenceSource: 'client-executed',
                });
              }
            } else if (check.kind === 'command') {
              if (check.linkDirs && check.linkDirs.length > 0 && check.prepare) {
                results.push({
                  kind: 'command',
                  passed: false,
                  detail: 'Invalid check: linkDirs and prepare cannot be combined (prepare could mutate source-repo junctions)',
                  evidenceSource: 'client-executed',
                });
              } else {
                const cmdRes = await this.core.ledger.withEphemeralTreeCheckout(
                  project.workspace_root,
                  run.run_base,
                  run.result_tree_sha,
                  async (dir) => {
                    if (check.prepare) {
                      const prep = await runIsolatedGraderCommand(
                        dir,
                        check.prepare.command,
                        check.prepare.args ?? [],
                        check.prepare.timeoutMs ?? 300_000,
                        leaseAbort.signal,
                      );
                      if (prep.exitCode !== 0) {
                        return {
                          exitCode: prep.exitCode,
                          output: `[prepare failed exit=${prep.exitCode}] ${prep.output}`,
                        };
                      }
                    }
                    return runIsolatedGraderCommand(
                      dir,
                      check.command,
                      check.args ?? [],
                      check.timeoutMs ?? 60_000,
                      leaseAbort.signal,
                    );
                  },
                  { linkDirs: check.linkDirs },
                );
                const passed = cmdRes.exitCode === 0;
                results.push({
                  kind: 'command',
                  passed,
                  detail: `exit=${cmdRes.exitCode}${cmdRes.output ? ` · ${cmdRes.output.slice(0, 240)}` : ''}`,
                  evidenceSource: 'client-executed',
                });
              }
            }
          } catch (err) {
            results.push({
              kind: check.kind,
              passed: false,
              detail: err instanceof Error ? err.message : String(err),
              evidenceSource: 'client-executed',
            });
          }
          // Renew lease after every completed check regardless of total suite length
          if (!renewLease()) break;
        }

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
             r.state AS run_state, r.harness_id, r.harness_version, r.harness_bin_version,
             r.duration_ms, r.token_in, r.token_out, r.token_source, r.write_enforcement,
             r.result_tree_sha, r.error AS run_error
      FROM eval_batch_items i
      JOIN task_runs r ON r.id = i.run_id
      WHERE i.batch_id = ?
      ORDER BY i.case_id ASC, i.variant_index ASC
    `).all(batch.id) as unknown as Array<
      EvalBatchItemRow & {
        run_state: TaskRunRow['state'];
        harness_id: string;
        harness_version: number;
        harness_bin_version: string;
        duration_ms: number | null;
        token_in: number | null;
        token_out: number | null;
        token_source: TokenUsageSource | null;
        write_enforcement: WriteEnforcementMode | null;
        result_tree_sha: string | null;
        run_error: string | null;
      }
    >;

    // Gather ignoredTouched counts and feedback_tags per run
    const runIds = items.map((it) => it.run_id);
    const ignoredByRun = new Map<string, number>();
    const tagsByRun = new Map<string, string[]>();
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
    }

    const tokenComparison = evaluateTokenComparison(items.map((it) => ({ token_source: it.token_source })));

    const scoreboard: EvalVariantScoreboardRow[] = variants.map((v, idx) => {
      const vItems = items.filter((it) => it.variant_index === idx);
      const passedCases = vItems.filter((it) => it.grade_state === 'passed').length;
      const failedCases = vItems.filter((it) => it.grade_state === 'failed').length;
      const errorCases = vItems.filter((it) => it.grade_state === 'error').length;
      const pendingCases = vItems.filter((it) => it.grade_state === 'pending').length;
      const gradedTotal = passedCases + failedCases + errorCases;
      const durations = vItems.map((it) => it.duration_ms).filter((d): d is number => typeof d === 'number');
      const avgDurationMs = durations.length > 0
        ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
        : null;

      const vTokCmp = evaluateTokenComparison(vItems.map((it) => ({ token_source: it.token_source })));
      let totalTokenIn: number | null = null;
      let totalTokenOut: number | null = null;
      if (vTokCmp.comparable) {
        totalTokenIn = vItems.reduce((acc, it) => acc + (it.token_in ?? 0), 0);
        totalTokenOut = vItems.reduce((acc, it) => acc + (it.token_out ?? 0), 0);
      }

      const feedbackTags: Record<string, number> = {};
      let bypassCount = 0;
      let ignoredTouchedCount = 0;
      for (const it of vItems) {
        if (it.write_enforcement === 'worktree-only-unverified') bypassCount += 1;
        if ((ignoredByRun.get(it.run_id) ?? 0) > 0) ignoredTouchedCount += 1;
        for (const tag of tagsByRun.get(it.run_id) ?? []) {
          feedbackTags[tag] = (feedbackTags[tag] ?? 0) + 1;
        }
      }

      return {
        variantIndex: idx,
        label: v.label,
        harnessId: v.harnessId,
        agentId: v.agentId ?? null,
        agentVersion: v.agentVersion ?? null,
        totalCases: vItems.length,
        passedCases,
        failedCases,
        errorCases,
        pendingCases,
        passRate: gradedTotal > 0 ? Number((passedCases / gradedTotal).toFixed(4)) : null,
        avgDurationMs,
        p50DurationMs: median(durations),
        totalTokenIn,
        totalTokenOut,
        tokenSource: vTokCmp.source ?? (vTokCmp.sources.length > 1 ? 'mixed' : null),
        bypassCount,
        ignoredTouchedCount,
        feedbackTags,
      };
    });

    const matrix = cases.map((c) => ({
      caseId: c.id,
      ordinal: c.ordinal,
      title: c.title,
      acceptanceKind: c.acceptance_kind,
      checksCount: (JSON.parse(c.checks_json) as EvalCheckSpec[]).length,
      cells: variants.map((_v, idx) => {
        const it = items.find((x) => x.case_id === c.id && x.variant_index === idx);
        if (!it) return null;
        return {
          itemId: it.id,
          variantIndex: idx,
          variantLabel: it.variant_label,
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
          writeEnforcement: it.write_enforcement,
          treeSha: it.result_tree_sha,
          grade: it.grade_json ? JSON.parse(it.grade_json) : null,
        };
      }),
    }));

    return {
      batch: { ...batch, variants },
      suite,
      project,
      tokenComparison,
      scoreboard,
      matrix,
    };
  }
}
