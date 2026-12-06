import { CoreError } from '../domain/errors.js';
import type {
  ApprovalKind,
  AttentionDigest,
  AttentionDigestItem,
  EffectClass,
  EvalCheckResult,
  GoalAttentionDigestItem,
  GoalAttentionDigestSummary,
  GoalState,
  ProjectTruthProfile,
  RunTruthVerdictRow,
  RunTruthVerdictSummary,
  TaskRow,
  TaskRunRow,
  TaskState,
  TruthVerdictLevel,
} from '../domain/types.js';
import type { EventLedger } from '../storage/audit.js';
import type { StorageDatabase } from '../storage/database.js';
import type { ProjectRegistry } from '../storage/registries.js';
import type { GitLedger } from '../workspace/git-ledger.js';
import { validateScopedPaths } from '../workspace/scope-guard.js';
import { computeTruthVerdict, evaluateChecksAgainstSnapshot, validateCheckSpecs } from './truth-grader.js';

export interface TruthServiceDeps {
  storage: StorageDatabase;
  projects: ProjectRegistry;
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
    options?: { suppressNotify?: boolean },
  ) => unknown;
}

export function mapTruthVerdictRow(row: RunTruthVerdictRow): RunTruthVerdictSummary {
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
    durationMs: row.duration_ms,
    notifySuppressed: row.notify_suppressed === 1,
    evaluatedAt: row.evaluated_at,
  };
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
    const notifyMode = patch.notifyMode ?? current.notifyMode;
    if (notifyMode !== 'exception_only' && notifyMode !== 'all') {
      throw new CoreError(422, 'notifyMode must be "exception_only" or "all"');
    }
    const allowBypassGreen = patch.allowBypassGreen ?? current.allowBypassGreen;
    return this.deps.projects.updateTruthProfile(projectId, expectedVersion, {
      checks,
      sensitivePaths,
      notifyMode,
      allowBypassGreen,
    });
  }

  getRunTruthVerdict(runId: string): RunTruthVerdictSummary | null {
    const row = this.deps.storage.db
      .prepare('SELECT * FROM run_truth_verdicts WHERE run_id = ?')
      .get(runId) as RunTruthVerdictRow | undefined;
    return row ? mapTruthVerdictRow(row) : null;
  }

  async verifyRunTruth(runId: string): Promise<RunTruthVerdictSummary> {
    const { storage, projects, ledger, events, now, getRun, getTask, getRunDiff } = this.deps;
    const run = getRun(runId);
    let targetTreeSha = run.result_tree_sha;
    if (!targetTreeSha) {
      const ckptRow = storage.db.prepare(
        "SELECT tree_sha FROM task_run_events WHERE run_id = ? AND kind = 'checkpoint' AND tree_sha IS NOT NULL ORDER BY seq DESC LIMIT 1",
      ).get(runId) as { tree_sha: string } | undefined;
      targetTreeSha = ckptRow?.tree_sha ?? null;
    }
    if (!targetTreeSha) {
      throw new CoreError(409, `Run ${runId} has no snapshot or checkpoint tree_sha to verify`);
    }
    const task = getTask(run.task_id);
    const { project, profile } = projects.getTruthProfile(run.project_id);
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
    const results = profile.checks.length > 0
      ? await evaluateChecksAgainstSnapshot({
          ledger,
          workspaceRoot: project.workspace_root,
          runBase: run.run_base,
          resultTreeSha: targetTreeSha,
          diff,
          checks: profile.checks,
          fallbackScopePaths: taskScopePaths,
          allowUnscopedPathsPass: true,
        })
      : [];
    const denialRow = storage.db
      .prepare('SELECT COUNT(*) AS c FROM security_audit WHERE run_id = ?')
      .get(run.id) as { c: number };
    const computed = computeTruthVerdict({
      profile,
      results,
      changedFiles: diff.changedFiles,
      ignoredTouched: diff.ignoredTouched,
      auditDenialCount: Number(denialRow.c),
      writeEnforcement: run.write_enforcement,
    });
    const endTs = now();
    const durationMs = Math.max(0, endTs - startTs);

    storage.transaction(() => {
      storage.db.prepare(`
        INSERT INTO run_truth_verdicts (
          run_id, task_id, project_id, tree_sha, verdict, passed_checks, total_checks,
          reasons_json, results_json, duration_ms, notify_suppressed, evaluated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id) DO UPDATE SET
          tree_sha = excluded.tree_sha,
          verdict = excluded.verdict,
          passed_checks = excluded.passed_checks,
          total_checks = excluded.total_checks,
          reasons_json = excluded.reasons_json,
          results_json = excluded.results_json,
          duration_ms = excluded.duration_ms,
          notify_suppressed = excluded.notify_suppressed,
          evaluated_at = excluded.evaluated_at
      `).run(
        run.id,
        task.id,
        run.project_id,
        targetTreeSha,
        computed.verdict,
        computed.passedChecks,
        computed.totalChecks,
        JSON.stringify(computed.reasons),
        JSON.stringify(results),
        durationMs,
        computed.notifySuppressed ? 1 : 0,
        endTs,
      );
      events.emit({
        type: 'run.truth_verified',
        projectId: run.project_id,
        taskId: task.id,
        runId: run.id,
        payload: {
          verdict: computed.verdict,
          passedChecks: computed.passedChecks,
          totalChecks: computed.totalChecks,
          reasons: computed.reasons,
        },
      });
    });

    return this.getRunTruthVerdict(run.id)!;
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
      goals: goalsSummary,
    };
  }
}
