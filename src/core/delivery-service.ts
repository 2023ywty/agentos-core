import { randomUUID } from 'node:crypto';
import { canonicalDigest } from '../domain/canonical-json.js';
import { CoreError } from '../domain/errors.js';
import type {
  AdjudicationInput,
  EvidenceSource,
  RunAdjudicationRecord,
  RunTruthVerdictRow,
  SandboxTier,
  TaskRow,
  TaskRunRow,
  TokenUsageSource,
  WriteEnforcementMode,
} from '../domain/types.js';
import type { EventLedger } from '../storage/audit.js';
import type { StorageDatabase } from '../storage/database.js';
import type { ProjectRegistry } from '../storage/registries.js';
import type { GitLedger } from '../workspace/git-ledger.js';
import { defaultAdjudicationCategory, insertAdjudicationInTx } from './truth-service.js';

export interface DeliveryServiceDeps {
  storage: StorageDatabase;
  projects: ProjectRegistry;
  ledger: GitLedger;
  events: EventLedger;
  now: () => number;
  approvalTtlMs: number;
  getTask: (id: string) => TaskRow;
  getRun: (id: string) => TaskRunRow;
  assertDeliveryHardGuardsInTx?: (params: {
    projectId: string;
    treeSha: string | null;
    deliveredAt: number;
    targetKind: 'delivery' | 'branch' | 'goal';
    runId?: string | null;
    goalId?: string | null;
    actor: string;
    allowPolicyOverride?: boolean;
    overrideReason?: string;
  }) => { checkedCount: number; overriddenRuleIds: string[] };
  ensureHardGuardAttestations?: (params: {
    projectId: string;
    workspaceRoot: string;
    baseSha: string;
    treeSha: string;
    targetKind: 'run' | 'goal' | 'delivery' | 'branch';
    runId?: string | null;
    goalId?: string | null;
  }) => Promise<unknown>;
}

/**
 * Owns delivery acceptance, diff inspection, `.patch` export, atomic branch creation,
 * and Git HEAD Skill discovery without depending on live in-memory run execution handles.
 */
export class DeliveryService {
  constructor(private readonly deps: DeliveryServiceDeps) {}

  acceptDelivery(
    taskId: string,
    runId: string,
    decidedBy: string,
    feedbackTag?: string,
    options: {
      suppressNotify?: boolean;
      adjudication?: AdjudicationInput;
      skipAdjudication?: boolean;
      skipPolicyGate?: boolean;
      allowPolicyOverride?: boolean;
      overrideReason?: string;
      goalId?: string | null;
      nodeId?: string | null;
    } = {},
  ): { taskId: string; runId: string; experimentGroupId: string | null; adjudication: RunAdjudicationRecord | null } {
    const { storage, events, now, approvalTtlMs, getTask, getRun } = this.deps;
    return storage.transaction(() => {
      const task = getTask(taskId);
      const run = getRun(runId);
      if (run.task_id !== task.id) {
        throw new CoreError(422, 'Run does not belong to specified task', 'approval_scope');
      }
      if (run.state !== 'succeeded') {
        throw new CoreError(409, `Cannot accept run in state: ${run.state}`, 'approval_scope');
      }
      const ts = now();
      const gateResult = !options.skipPolicyGate && this.deps.assertDeliveryHardGuardsInTx
        ? this.deps.assertDeliveryHardGuardsInTx({
            projectId: task.project_id,
            treeSha: run.result_tree_sha,
            deliveredAt: ts,
            targetKind: 'delivery',
            runId: run.id,
            goalId: options.goalId ?? null,
            actor: decidedBy,
            allowPolicyOverride: options.allowPolicyOverride,
            overrideReason: options.overrideReason,
          })
        : { checkedCount: 0, overriddenRuleIds: [] as string[] };
      const digest = canonicalDigest({ taskId, runId, treeSha: run.result_tree_sha, runBase: run.run_base });
      const approvalId = randomUUID();

      storage.db.prepare(`
        INSERT INTO approvals (
          id, run_id, kind, seq, subject_digest, approval_base, proposal_json,
          effect_class, state, expires_at, decided_at, decided_by, feedback_tag
        ) VALUES (?, ?, 'delivery_accept', 1, ?, ?, NULL, 'in-worktree', 'consumed', ?, ?, ?, ?)
      `).run(approvalId, run.id, digest, task.approval_base, ts + approvalTtlMs, ts, decidedBy, feedbackTag ?? null);

      // Non-destructive human adjudication (v2.0-b): NEVER mutate `run_truth_verdicts.verdict` in-place.
      let adjudication: RunAdjudicationRecord | null = null;
      if (!options.skipAdjudication) {
        const verdictRow = storage.db
          .prepare('SELECT verdict, verdict_digest, reasons_json FROM run_truth_verdicts WHERE run_id = ?')
          .get(run.id) as Pick<RunTruthVerdictRow, 'verdict' | 'verdict_digest' | 'reasons_json'> | undefined;
        const hasPolicyOverride = gateResult.overriddenRuleIds.length > 0;
        const needsAutoReceipt = verdictRow && (verdictRow.verdict === 'amber' || verdictRow.verdict === 'red');
        if (needsAutoReceipt || options.adjudication || hasPolicyOverride) {
          let reasons: string[] = [];
          if (verdictRow?.reasons_json) {
            try { reasons = JSON.parse(verdictRow.reasons_json) as string[]; } catch { reasons = []; }
          }
          const targetVerdict = verdictRow ? verdictRow.verdict : 'unverified';
          const targetDigest = verdictRow
            ? verdictRow.verdict_digest
            : canonicalDigest({ runId: run.id, treeSha: run.result_tree_sha, verdict: 'unverified' });
          const overrideSuffix = hasPolicyOverride
            ? `[policy_override: ${gateResult.overriddenRuleIds.length} P1 rule(s)] ${(options.overrideReason ?? '').trim()}`
            : '';
          const combinedRationale = [options.adjudication?.rationale ?? '', overrideSuffix].filter(Boolean).join(' ').trim();
          adjudication = insertAdjudicationInTx(storage, events, now, {
            projectId: task.project_id,
            targetKind: 'run',
            runId: run.id,
            taskId: task.id,
            goalId: options.goalId ?? null,
            nodeId: options.nodeId ?? null,
            targetVerdict,
            targetVerdictDigest: targetDigest,
            action: 'accept_delivery',
            category: options.adjudication?.category ?? defaultAdjudicationCategory(reasons),
            dispositions: options.adjudication?.dispositions ?? [],
            knownLimits: options.adjudication?.knownLimits ?? '',
            rationale: combinedRationale,
            feedbackTag: feedbackTag ?? null,
            decidedBy,
          });
        }
      }

      if (run.experiment_group_id) {
        storage.db.prepare(`
          UPDATE experiment_groups
          SET winning_run_id = ?, decided_at = ?
          WHERE id = ?
            AND EXISTS (SELECT 1 FROM task_runs WHERE id = ? AND experiment_group_id = ?)
        `).run(run.id, ts, run.experiment_group_id, run.id, run.experiment_group_id);

        events.emit({
          type: 'experiment.decided',
          projectId: task.project_id,
          taskId: task.id,
          runId: run.id,
          payload: { experimentGroupId: run.experiment_group_id, winningRunId: run.id },
        });
      }

      storage.db.prepare(
        "UPDATE tasks SET state = 'completed', version = version + 1 WHERE id = ?",
      ).run(task.id);

      events.emit({
        type: 'task.completed',
        projectId: task.project_id,
        taskId: task.id,
        runId: run.id,
        payload: {
          decidedBy,
          feedbackTag: feedbackTag ?? null,
          ...(adjudication ? { adjudicationId: adjudication.id, adjudicationCategory: adjudication.category } : {}),
          ...(options.suppressNotify ? { suppressNotify: true } : {}),
        },
      });

      return { taskId: task.id, runId: run.id, experimentGroupId: run.experiment_group_id, adjudication };
    });
  }

  async getRunDiff(runId: string): Promise<{
    runId: string;
    runBase: string;
    treeSha: string | null;
    diff: string;
    changedFiles: string[];
    ignoredTouched: string[];
    evidenceSummary: { clientExecuted: number; agentClaimed: number };
    writeEnforcement: WriteEnforcementMode | null;
    sandboxTier: SandboxTier;
    tokenSource: TokenUsageSource | null;
  }> {
    const { storage, projects, ledger, getRun } = this.deps;
    const run = getRun(runId);
    const project = projects.get(run.project_id);
    const diff = run.result_tree_sha
      ? await ledger.diffFromRunBase(project.workspace_root, run.run_base, run.result_tree_sha)
      : '';
    const changedFiles = run.result_tree_sha
      ? await ledger.listChangedFiles(project.workspace_root, run.run_base, run.result_tree_sha)
      : [];

    const events = storage.db
      .prepare('SELECT evidence_source, ignored_touched_json FROM task_run_events WHERE run_id = ?')
      .all(runId) as Array<{ evidence_source: EvidenceSource; ignored_touched_json: string | null }>;

    const ignoredSet = new Set<string>();
    let clientExecuted = 0;
    let agentClaimed = 0;
    for (const ev of events) {
      if (ev.evidence_source === 'client-executed') clientExecuted += 1;
      else agentClaimed += 1;
      if (ev.ignored_touched_json) {
        for (const p of JSON.parse(ev.ignored_touched_json) as string[]) ignoredSet.add(p);
      }
    }

    return {
      runId: run.id,
      runBase: run.run_base,
      treeSha: run.result_tree_sha,
      diff,
      changedFiles,
      ignoredTouched: [...ignoredSet].sort(),
      evidenceSummary: { clientExecuted, agentClaimed },
      writeEnforcement: run.write_enforcement,
      sandboxTier: run.sandbox_tier ?? 'T0-worktree',
      tokenSource: run.token_source,
    };
  }

  async exportRunPatch(runId: string): Promise<{
    filename: string;
    runBase: string;
    treeSha: string;
    patch: string;
    changedFiles: string[];
    ignoredTouched: string[];
  }> {
    const run = this.deps.getRun(runId);
    if (run.state !== 'succeeded' || !run.result_tree_sha) {
      throw new CoreError(409, `Run ${runId} has no exportable succeeded snapshot`);
    }
    const detail = await this.getRunDiff(runId);
    if (!detail.diff) {
      throw new CoreError(404, `Run ${runId} produced no file diff`);
    }
    return {
      filename: `agentos-${run.id}.patch`,
      runBase: run.run_base,
      treeSha: run.result_tree_sha,
      patch: detail.diff,
      changedFiles: detail.changedFiles,
      ignoredTouched: detail.ignoredTouched,
    };
  }

  async applyRunToBranch(
    runId: string,
    options: {
      branchName?: string;
      autoAccept?: boolean;
      decidedBy?: string;
      allowPolicyOverride?: boolean;
      overrideReason?: string;
    } = {},
  ): Promise<{
    runId: string;
    taskId: string;
    branchName: string;
    refName: string;
    commitSha: string;
    baseSha: string;
    treeSha: string;
  }> {
    const { storage, projects, ledger, events, now, getTask, getRun } = this.deps;
    const run = getRun(runId);
    if (run.state !== 'succeeded' || !run.result_tree_sha) {
      throw new CoreError(409, `Run ${runId} must succeed with a tree snapshot before applying to a branch`);
    }
    let task = getTask(run.task_id);
    const project = projects.get(task.project_id);
    if (this.deps.ensureHardGuardAttestations) {
      await this.deps.ensureHardGuardAttestations({
        projectId: project.id,
        workspaceRoot: project.workspace_root,
        baseSha: run.run_base,
        treeSha: run.result_tree_sha,
        targetKind: 'branch',
        runId: run.id,
      });
    }
    if (task.state !== 'completed') {
      if (options.autoAccept && task.state === 'review_required') {
        this.acceptDelivery(task.id, run.id, options.decidedBy ?? 'owner', undefined, {
          allowPolicyOverride: options.allowPolicyOverride,
          overrideReason: options.overrideReason,
        });
        task = getTask(run.task_id);
      } else {
        throw new CoreError(409, 'Delivery must be accepted before applying to a source repository branch', 'approval_scope');
      }
    }
    if (this.deps.assertDeliveryHardGuardsInTx) {
      storage.transaction(() => {
        this.deps.assertDeliveryHardGuardsInTx!({
          projectId: project.id,
          treeSha: run.result_tree_sha,
          deliveredAt: now(),
          targetKind: 'branch',
          runId: run.id,
          actor: options.decidedBy ?? 'owner',
          allowPolicyOverride: options.allowPolicyOverride,
          overrideReason: options.overrideReason,
        });
      });
    }

    const changedFiles = await ledger.listChangedFiles(project.workspace_root, run.run_base, run.result_tree_sha);
    if (changedFiles.length === 0) {
      throw new CoreError(422, `Run ${runId} produced zero file changes; refusing to create an empty commit/branch`);
    }
    const branchName = options.branchName ?? `agentos/${task.id.slice(0, 8)}-${run.id.slice(0, 8)}`;
    const commitMsg = `agentos: ${task.title}\n\nTask-Id: ${task.id}\nRun-Id: ${run.id}\nRun-Base: ${run.run_base}\nTree-Sha: ${run.result_tree_sha}`;

    const applied = await ledger.applyTreeToBranch(
      project.workspace_root,
      run.run_base,
      run.result_tree_sha,
      branchName,
      commitMsg,
    );

    storage.transaction(() => {
      const ts = now();
      storage.db.prepare(`
        INSERT INTO artifacts (id, task_id, run_id, kind, ref, title, created_at)
        VALUES (?, ?, ?, 'git-branch', ?, ?, ?)
      `).run(randomUUID(), task.id, run.id, applied.refName, `Branch ${applied.branchName}`, ts);
      events.emit({
        type: 'delivery.applied_to_branch',
        projectId: project.id,
        taskId: task.id,
        runId: run.id,
        payload: { branchName: applied.branchName, commitSha: applied.commitSha, treeSha: applied.treeSha },
      });
    });

    return { runId: run.id, taskId: task.id, ...applied };
  }

  async listProjectSkills(projectId: string) {
    const project = this.deps.projects.get(projectId);
    return this.deps.ledger.listRepoSkills(project.workspace_root);
  }

  async readProjectSkill(projectId: string, ref: { name: string; source: string; blobSha: string }) {
    const project = this.deps.projects.get(projectId);
    return this.deps.ledger.readRepoSkill(project.workspace_root, ref);
  }
}
