import { randomUUID } from 'node:crypto';
import { CoreError } from '../../domain/errors.js';
import type {
  EvalBatchItemRow,
  EvalBatchRow,
  EvalCheckResult,
  EvalCheckSpec,
  PolicyCounterfactualReceipt,
  PolicyHardGuardSpec,
  PolicyOriginKind,
  PolicyPromotionReceipt,
  PolicyRuleEventKind,
  PolicyRuleEventRecord,
  PolicyRuleEventRow,
  PolicyRulePriority,
  PolicyRuleRecord,
  PolicyRuleRow,
  PolicyRuleSpec,
  PolicyRuleState,
  PolicySoftInstructionSpec,
  PolicyTruthCheckSpec,
  PolicyVerificationState,
  StalePolicyDigestItem,
} from '../../domain/types.js';
import type { ControlPlane } from '../control-plane.js';
import { computeBatchReplaySha } from '../eval-metrics.js';
import { collectFailureEvidence, PolicyDraftValidationError, runAiPolicyDraft } from './drafter.js';
import {
  assertNoHardGuardDowngrade,
  buildSoftInstructionDiffPreview,
  computePaybackSummary,
  detectStaleReason,
  evaluateHardGuard,
  runSingleVariableCounterfactual,
} from './evaluator.js';
import {
  assertHumanActor,
  computeRuleSha,
  normalizeRuleKey,
  PRIORITY_TO_KIND,
  RULE_SHA_RE,
  validatePolicyRuleSpec,
  type ActivatePolicyRuleInput,
  type DraftPolicyRuleInput,
  type EditPolicyDraftInput,
  type PolicyDigestSummary,
  type RetirePolicyRuleInput,
  type RollbackPolicyRuleInput,
} from './types.js';

export type {
  ActivatePolicyRuleInput,
  DraftPolicyRuleInput,
  EditPolicyDraftInput,
  PolicyDigestSummary,
  RetirePolicyRuleInput,
  RollbackPolicyRuleInput,
} from './types.js';
export {
  assertHumanActor,
  computeRuleSha,
  PolicyRuleSpecSchema,
  PRIORITY_TO_KIND,
  STALE_OVERRIDE_MIN_HITS,
  STALE_OVERRIDE_RATE,
  STALE_ZERO_HIT_MS,
} from './types.js';

export interface HardGuardBatchEvaluation {
  evaluated: number;
  passed: boolean;
  blockedRules: Array<{ ruleId: string; ruleKey: string; ruleSha: string; title: string; detail: string }>;
  results: Array<{ ruleId: string; ruleKey: string; ruleSha: string; passed: boolean; detail: string; eventId: string }>;
}

function rowToRecord(row: PolicyRuleRow, diffPreview?: string | null): PolicyRuleRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    ruleKey: row.rule_key,
    version: row.version,
    priority: row.priority,
    kind: row.kind,
    title: row.title,
    rationale: row.rationale,
    state: row.state,
    verificationState: row.verification_state,
    spec: JSON.parse(row.spec_json) as PolicyRuleSpec,
    ruleSha: row.rule_sha,
    originKind: row.origin_kind,
    originRunId: row.origin_run_id,
    originTaskId: row.origin_task_id,
    originApprovalId: row.origin_approval_id,
    originGoalId: row.origin_goal_id,
    originNodeId: row.origin_node_id,
    feedbackTag: row.feedback_tag,
    sourceBlobShas: JSON.parse(row.source_blob_shas_json) as string[],
    draftMode: row.draft_mode,
    draftHarnessId: row.draft_harness_id,
    draftPromptBlobSha: row.draft_prompt_blob_sha,
    draftResponseBlobSha: row.draft_response_blob_sha,
    compileCostMicroUsd: row.compile_cost_micro_usd,
    estSavePerHitMicroUsd: row.est_save_per_hit_micro_usd,
    counterfactual: row.counterfactual_json ? (JSON.parse(row.counterfactual_json) as PolicyCounterfactualReceipt) : null,
    promotionReceipt: row.promotion_receipt_json ? (JSON.parse(row.promotion_receipt_json) as PolicyPromotionReceipt) : null,
    materializedCaseId: row.materialized_case_id,
    previousRuleId: row.previous_rule_id,
    receivedOn: row.received_on,
    validFrom: row.valid_from,
    releasedAt: row.released_at,
    releaseTombstone: row.release_tombstone,
    staleReason: row.stale_reason,
    hitCount: row.hit_count,
    blockedCount: row.blocked_count,
    humanOverrideCount: row.human_override_count,
    lastHitAt: row.last_hit_at,
    createdBy: row.created_by,
    approvedBy: row.approved_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    payback: computePaybackSummary(row),
    ...(diffPreview !== undefined ? { diffPreview } : {}),
  };
}

function eventRowToRecord(row: PolicyRuleEventRow): PolicyRuleEventRecord {
  return {
    id: row.id,
    ruleId: row.rule_id,
    projectId: row.project_id,
    ruleSha: row.rule_sha,
    eventKind: row.event_kind,
    targetKind: row.target_kind,
    runId: row.run_id,
    goalId: row.goal_id,
    treeSha: row.tree_sha,
    accepted: row.accepted === null ? null : row.accepted === 1,
    checkedAt: row.checked_at,
    actor: row.actor,
    detail: JSON.parse(row.detail_json) as Record<string, unknown>,
  };
}

export class PolicyCompilerService {
  constructor(
    private readonly core: ControlPlane,
    private readonly now: () => number = Date.now,
  ) {}

  private getRow(ruleId: string): PolicyRuleRow {
    const row = this.core.storage.db
      .prepare('SELECT * FROM policy_rules WHERE id = ?')
      .get(ruleId) as PolicyRuleRow | undefined;
    if (!row) throw new CoreError(404, `Policy rule not found: ${ruleId}`);
    return row;
  }

  private getActiveByKey(projectId: string, ruleKey: string): PolicyRuleRow | null {
    const row = this.core.storage.db.prepare(`
      SELECT * FROM policy_rules
      WHERE project_id = ? AND rule_key = ? AND state IN ('active', 'stale_review')
      LIMIT 1
    `).get(projectId, ruleKey) as PolicyRuleRow | undefined;
    return row ?? null;
  }

  private appendEventTx(params: {
    ruleId: string;
    projectId: string;
    ruleSha: string;
    eventKind: PolicyRuleEventKind;
    targetKind?: 'run' | 'goal' | 'delivery' | 'branch' | 'rule' | null;
    runId?: string | null;
    goalId?: string | null;
    treeSha?: string | null;
    accepted?: boolean | null;
    checkedAt?: number;
    actor: string;
    detail?: Record<string, unknown>;
  }): string {
    const id = randomUUID();
    const ts = params.checkedAt ?? this.now();
    this.core.storage.db.prepare(`
      INSERT INTO policy_rule_events (
        id, rule_id, project_id, rule_sha, event_kind, target_kind,
        run_id, goal_id, tree_sha, accepted, checked_at, actor, detail_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      params.ruleId,
      params.projectId,
      params.ruleSha,
      params.eventKind,
      params.targetKind ?? 'rule',
      params.runId ?? null,
      params.goalId ?? null,
      params.treeSha ?? null,
      params.accepted === undefined || params.accepted === null ? null : (params.accepted ? 1 : 0),
      ts,
      params.actor,
      JSON.stringify(params.detail ?? {}),
    );
    return id;
  }

  private assertOriginHoldoutSafe(input: {
    evalCaseId?: string;
    evalBatchId?: string;
    originRunId?: string;
    originTaskId?: string;
    originApprovalId?: string;
    originGoalId?: string;
    originNodeId?: string;
  }, context: string): void {
    if (input.evalCaseId) {
      this.core.evals.assertCaseNotValidationSplit(input.evalCaseId, context);
    }
    if (input.evalBatchId) {
      this.core.evals.assertBatchHasNoValidationLeak(input.evalBatchId, context);
    }
    if (input.originRunId) {
      this.core.evals.assertRunNotInValidationSplit(input.originRunId, context);
    }
    if (input.originTaskId) {
      this.core.evals.assertTaskNotInValidationSplit(input.originTaskId, context);
    }
    if (input.originApprovalId) {
      const app = this.core.storage.db
        .prepare('SELECT run_id FROM approvals WHERE id = ?')
        .get(input.originApprovalId) as { run_id: string } | undefined;
      if (app) {
        this.core.evals.assertRunNotInValidationSplit(app.run_id, context);
      }
    }
    if (input.originGoalId && input.originNodeId) {
      const node = this.core.storage.db
        .prepare('SELECT task_id, latest_run_id FROM goal_nodes WHERE goal_id = ? AND (id = ? OR node_key = ?)')
        .get(input.originGoalId, input.originNodeId, input.originNodeId) as {
          task_id: string | null;
          latest_run_id: string | null;
        } | undefined;
      if (node?.latest_run_id) this.core.evals.assertRunNotInValidationSplit(node.latest_run_id, context);
      if (node?.task_id) this.core.evals.assertTaskNotInValidationSplit(node.task_id, context);
    }
  }

  private collectRunPassedCheckKinds(runId: string): Set<EvalCheckSpec['kind']> {
    const set = new Set<EvalCheckSpec['kind']>();
    const v = this.core.storage.db
      .prepare('SELECT results_json FROM run_truth_verdicts WHERE run_id = ?')
      .get(runId) as { results_json: string } | undefined;
    if (!v) return set;
    try {
      const list = JSON.parse(v.results_json) as EvalCheckResult[];
      for (const r of list) {
        if (r.passed) set.add(r.kind);
      }
    } catch { /* ignore */ }
    return set;
  }

  private collectRunIgnoredTouched(runId: string): string[] {
    const rows = this.core.storage.db.prepare(`
      SELECT ignored_touched_json FROM task_run_events
      WHERE run_id = ? AND ignored_touched_json IS NOT NULL
    `).all(runId) as Array<{ ignored_touched_json: string }>;
    const set = new Set<string>();
    for (const r of rows) {
      try {
        for (const p of JSON.parse(r.ignored_touched_json) as string[]) set.add(p);
      } catch { /* ignore */ }
    }
    return [...set];
  }

  private computeDiffPreviewIfSoft(projectId: string, ruleKey: string, spec: PolicyRuleSpec): string | null {
    if (spec.kind !== 'soft_instruction_pr') return null;
    const active = this.listActiveSoftInstructions(projectId).map((r) => ({
      ruleKey: r.ruleKey,
      heading: r.spec.heading,
      instruction: r.spec.instruction,
    }));
    return buildSoftInstructionDiffPreview(active, ruleKey, spec);
  }

  /**
   * Drafts a `P1..P4` policy rule (`mode` defaults to `'ai'` per Decision D10).
   * Always enforces the `validation` holdout firewall (422 `validation_leak_blocked`),
   * re-hashes `.blobs/<sha256>` raw trajectories, marks unverified drafts `unverified_suggestion`,
   * and auto-runs single-variable counterfactual replay for `P1/P2/P3` when an origin snapshot exists.
   */
  async draftRule(input: DraftPolicyRuleInput): Promise<PolicyRuleRecord> {
    const project = this.core.projects.get(input.projectId);
    const mode = input.mode ?? 'ai';
    const createdBy = input.createdBy?.trim() || 'owner';

    // Code-level holdout firewall BEFORE touching any trajectory blob or LLM prompt!
    this.assertOriginHoldoutSafe(input, 'policy.draft');

    // Cross-project scope checks on linked entities
    if (input.originRunId) {
      const r = this.core.getRun(input.originRunId);
      if (r.project_id !== project.id) {
        throw new CoreError(422, 'originRunId belongs to a different project', 'project_scope');
      }
    }
    if (input.originTaskId) {
      const td = this.core.getTaskDetail(input.originTaskId);
      if (td.task.project_id !== project.id) {
        throw new CoreError(422, 'originTaskId belongs to a different project', 'project_scope');
      }
    }
    if (input.originGoalId) {
      const g = this.core.storage.db.prepare('SELECT project_id FROM goals WHERE id = ?')
        .get(input.originGoalId) as { project_id: string } | undefined;
      if (!g) throw new CoreError(404, `Goal not found: ${input.originGoalId}`);
      if (g.project_id !== project.id) {
        throw new CoreError(422, 'originGoalId belongs to a different project', 'project_scope');
      }
    }

    const evidence = await collectFailureEvidence({
      db: this.core.storage.db,
      blobs: this.core.blobs,
      ledger: this.core.ledger,
      workspaceRoot: project.workspace_root,
      originRunId: input.originRunId,
      originTaskId: input.originTaskId,
      originApprovalId: input.originApprovalId,
      originGoalId: input.originGoalId,
      originNodeId: input.originNodeId,
      feedbackTag: input.feedbackTag,
    });

    // Re-check resolved runId/taskId against validation holdout (covers indirect approval/task/goal resolution!)
    if (evidence.runId) {
      this.core.evals.assertRunNotInValidationSplit(evidence.runId, 'policy.draft');
    }
    if (evidence.taskId) {
      this.core.evals.assertTaskNotInValidationSplit(evidence.taskId, 'policy.draft');
    }

    let ruleKey: string;
    let priority: PolicyRulePriority;
    let title: string;
    let rationale: string;
    let spec: PolicyRuleSpec;
    let estSavePerHitMicroUsd: number | null = input.estSavePerHitMicroUsd ?? null;
    let compileCostMicroUsd: number | null = input.compileCostMicroUsd ?? null;
    let draftHarnessId: string | null = null;
    let draftPromptBlobSha: string | null = null;
    let draftResponseBlobSha: string | null = null;

    if (mode === 'ai') {
      let ai;
      try {
        ai = await runAiPolicyDraft({
          deps: {
            db: this.core.storage.db,
            blobs: this.core.blobs,
            ledger: this.core.ledger,
            adapters: this.core.adapters,
            listEnabledHarnesses: () => this.core.harnesses.list().filter((h) => h.enabled),
            getHarness: (id) => this.core.harnesses.current(id),
            listCapabilities: (id) => this.core.harnesses.listCapabilities(id),
            sandbox: this.core.sandbox,
          },
          projectName: project.name,
          workspaceRoot: project.workspace_root,
          evidence,
          draftHarnessId: input.draftHarnessId,
          preferredPriority: input.preferredPriority,
          userNote: input.userNote,
        });
      } catch (err) {
        if (err instanceof PolicyDraftValidationError) {
          this.core.events.emit({
            type: 'policy.draft_failed',
            projectId: project.id,
            taskId: evidence.taskId ?? undefined,
            runId: evidence.runId ?? undefined,
            payload: {
              harnessId: err.harnessId,
              promptBlobSha: err.promptBlobSha,
              responseBlobSha: err.responseBlobSha,
              error: err.message,
            },
          });
        }
        throw err;
      }
      ruleKey = input.ruleKey ? normalizeRuleKey(input.ruleKey) : ai.ruleKey;
      priority = ai.priority;
      title = ai.title;
      rationale = ai.rationale;
      spec = ai.spec;
      estSavePerHitMicroUsd = input.estSavePerHitMicroUsd ?? ai.estSavePerHitMicroUsd;
      compileCostMicroUsd = ai.compileCostMicroUsd;
      draftHarnessId = ai.draftHarnessId;
      draftPromptBlobSha = ai.draftPromptBlobSha;
      draftResponseBlobSha = ai.draftResponseBlobSha;
    } else {
      if (!input.ruleKey || !input.priority || !input.title?.trim() || !input.spec) {
        throw new CoreError(422, 'Manual policy draft requires ruleKey, priority, title, and spec');
      }
      ruleKey = normalizeRuleKey(input.ruleKey);
      priority = input.priority;
      title = input.title.trim();
      rationale = (input.rationale ?? '').trim();
      spec = validatePolicyRuleSpec(priority, input.spec);
    }

    const kind = PRIORITY_TO_KIND[priority];
    const ruleSha = computeRuleSha({ ruleKey, priority, kind, title, rationale, spec });
    const originKind: PolicyOriginKind = input.originKind
      ?? (input.originGoalId
        ? 'goal_node_failure'
        : input.originApprovalId
          ? 'approval_reject'
          : evidence.runId
            ? 'run_failure'
            : 'manual');

    const ts = this.now();
    const id = randomUUID();
    const existingActive = this.getActiveByKey(project.id, ruleKey);

    this.core.storage.transaction(() => {
      const maxRow = this.core.storage.db
        .prepare('SELECT COALESCE(MAX(version), 0) AS m FROM policy_rules WHERE project_id = ? AND rule_key = ?')
        .get(project.id, ruleKey) as { m: number };
      const version = Number(maxRow.m) + 1;

      this.core.storage.db.prepare(`
        INSERT INTO policy_rules (
          id, project_id, rule_key, version, priority, kind, title, rationale,
          state, verification_state, spec_json, rule_sha,
          origin_kind, origin_run_id, origin_task_id, origin_approval_id, origin_goal_id, origin_node_id,
          feedback_tag, source_blob_shas_json, draft_mode, draft_harness_id,
          draft_prompt_blob_sha, draft_response_blob_sha,
          compile_cost_micro_usd, est_save_per_hit_micro_usd,
          counterfactual_json, promotion_receipt_json, materialized_case_id, previous_rule_id,
          received_on, valid_from, released_at, release_tombstone, stale_reason,
          hit_count, blocked_count, human_override_count, last_hit_at,
          created_by, approved_by, created_at, updated_at
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?,
          'draft', 'unverified_suggestion', ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?,
          ?, ?,
          NULL, NULL, NULL, ?,
          ?, NULL, NULL, NULL, NULL,
          0, 0, 0, NULL,
          ?, NULL, ?, ?
        )
      `).run(
        id, project.id, ruleKey, version, priority, kind, title, rationale,
        JSON.stringify(spec), ruleSha,
        originKind, evidence.runId, evidence.taskId, input.originApprovalId ?? null, input.originGoalId ?? null, input.originNodeId ?? null,
        evidence.feedbackTag, JSON.stringify(evidence.sourceBlobShas), mode, draftHarnessId,
        draftPromptBlobSha, draftResponseBlobSha,
        compileCostMicroUsd, estSavePerHitMicroUsd,
        existingActive?.id ?? null,
        ts,
        createdBy, ts, ts,
      );

      this.appendEventTx({
        ruleId: id,
        projectId: project.id,
        ruleSha,
        eventKind: 'drafted',
        runId: evidence.runId,
        goalId: input.originGoalId ?? null,
        treeSha: evidence.treeSha,
        checkedAt: ts,
        actor: createdBy,
        detail: {
          mode,
          priority,
          kind,
          originKind,
          draftHarnessId,
          sourceBlobCount: evidence.sourceBlobShas.length,
          compileCostMicroUsd,
        },
      });

      this.core.events.emit({
        type: 'policy.drafted',
        projectId: project.id,
        runId: evidence.runId ?? undefined,
        taskId: evidence.taskId ?? undefined,
        payload: { ruleId: id, ruleKey, version, priority, kind, mode, ruleSha },
      });
    });

    if (
      !input.skipAutoCounterfactual
      && evidence.runId
      && evidence.treeSha
      && (priority === 'P1' || priority === 'P2' || priority === 'P3')
    ) {
      try {
        await this.runCounterfactual(id, { runId: evidence.runId, actor: createdBy });
      } catch {
        // Keep draft as `unverified_suggestion` if automatic replay fails unexpectedly.
      }
    }

    const created = this.getRow(id);
    return rowToRecord(created, this.computeDiffPreviewIfSoft(project.id, ruleKey, spec));
  }

  editDraft(ruleId: string, patch: EditPolicyDraftInput): PolicyRuleRecord {
    const actor = this.guardHumanActor(patch.actor ?? 'owner', 'edit policy draft', 'policy_edit');
    const row = this.getRow(ruleId);
    if (row.state !== 'draft') {
      throw new CoreError(409, `Only draft policy rules can be edited (current state: '${row.state}')`);
    }
    const priority = patch.priority ?? row.priority;
    const title = patch.title !== undefined ? patch.title.trim() : row.title;
    if (!title) throw new CoreError(422, 'Policy rule title cannot be empty');
    const rationale = patch.rationale !== undefined ? patch.rationale.trim() : row.rationale;
    const rawSpec = patch.spec !== undefined ? patch.spec : JSON.parse(row.spec_json);
    const spec = validatePolicyRuleSpec(priority, rawSpec);
    const kind = PRIORITY_TO_KIND[priority];
    const ruleSha = computeRuleSha({ ruleKey: row.rule_key, priority, kind, title, rationale, spec });
    const estSave = patch.estSavePerHitMicroUsd !== undefined
      ? patch.estSavePerHitMicroUsd
      : row.est_save_per_hit_micro_usd;
    const ts = this.now();

    this.core.storage.transaction(() => {
      this.core.storage.db.prepare(`
        UPDATE policy_rules
        SET priority = ?, kind = ?, title = ?, rationale = ?, spec_json = ?, rule_sha = ?,
            est_save_per_hit_micro_usd = ?,
            verification_state = 'unverified_suggestion',
            counterfactual_json = NULL,
            updated_at = ?
        WHERE id = ? AND state = 'draft'
      `).run(priority, kind, title, rationale, JSON.stringify(spec), ruleSha, estSave, ts, row.id);

      this.appendEventTx({
        ruleId: row.id,
        projectId: row.project_id,
        ruleSha,
        eventKind: 'edited',
        checkedAt: ts,
        actor,
        detail: { previousRuleSha: row.rule_sha, priority, kind },
      });
    });

    const updated = this.getRow(row.id);
    return rowToRecord(updated, this.computeDiffPreviewIfSoft(row.project_id, row.rule_key, spec));
  }

  async runCounterfactual(
    ruleId: string,
    opts?: { runId?: string; actor?: string },
  ): Promise<{ rule: PolicyRuleRecord; receipt: PolicyCounterfactualReceipt }> {
    const row = this.getRow(ruleId);
    const targetRunId = opts?.runId?.trim() || row.origin_run_id;
    if (!targetRunId) {
      throw new CoreError(422, 'Counterfactual replay requires a target runId (or rule origin_run_id)');
    }
    // Holdout firewall: NEVER replay a `validation` split run inside counterfactual analysis!
    this.core.evals.assertRunNotInValidationSplit(targetRunId, 'policy.counterfactual');

    const run = this.core.getRun(targetRunId);
    if (run.project_id !== row.project_id) {
      throw new CoreError(422, 'Counterfactual target run belongs to a different project', 'project_scope');
    }
    if (!run.result_tree_sha) {
      throw new CoreError(422, `Target run ${targetRunId.slice(0, 8)} has no frozen Git tree snapshot (result_tree_sha)`);
    }

    const project = this.core.projects.get(row.project_id);
    const { profile } = this.core.projects.getTruthProfile(project.id);
    const spec = JSON.parse(row.spec_json) as PolicyRuleSpec;
    const taskDetail = this.core.getTaskDetail(run.task_id);
    const ts = this.now();

    const receipt = await runSingleVariableCounterfactual({
      ledger: this.core.ledger,
      workspaceRoot: project.workspace_root,
      targetRunId: run.id,
      baseSha: run.run_base,
      treeSha: run.result_tree_sha,
      ruleSha: row.rule_sha,
      spec,
      protectedTestPaths: profile.protectedTestPaths,
      passedCheckKinds: this.collectRunPassedCheckKinds(run.id),
      ignoredTouched: this.collectRunIgnoredTouched(run.id),
      fallbackScopePaths: taskDetail.scopePaths,
      sandbox: this.core.sandbox,
      verifierSandbox: profile.verifierSandbox,
      now: ts,
    });

    const nextVerification: PolicyVerificationState =
      row.state === 'draft'
        ? (receipt.wouldHaveCaught ? 'counterfactual_verified' : 'unverified_suggestion')
        : row.verification_state;

    this.core.storage.transaction(() => {
      this.core.storage.db.prepare(`
        UPDATE policy_rules
        SET counterfactual_json = ?, verification_state = ?, updated_at = ?
        WHERE id = ?
      `).run(JSON.stringify(receipt), nextVerification, ts, row.id);

      this.appendEventTx({
        ruleId: row.id,
        projectId: row.project_id,
        ruleSha: row.rule_sha,
        eventKind: 'counterfactual',
        targetKind: 'run',
        runId: run.id,
        treeSha: run.result_tree_sha,
        accepted: receipt.wouldHaveCaught,
        checkedAt: ts,
        actor: opts?.actor?.trim() || 'owner',
        detail: {
          wouldHaveCaught: receipt.wouldHaveCaught,
          detail: receipt.detail,
          causalNote: receipt.causalNote,
        },
      });
    });

    const updated = this.getRow(row.id);
    return {
      rule: rowToRecord(updated, this.computeDiffPreviewIfSoft(row.project_id, row.rule_key, spec)),
      receipt,
    };
  }

  private guardHumanActor(actor: string | null | undefined, action: string, op: string, runId?: string): string {
    try {
      return assertHumanActor(actor, action);
    } catch (err) {
      this.core.audit.denied('runtime', op, 'policy_guard_blocked', runId ? { runId } : undefined);
      throw err;
    }
  }

  /**
   * Decision D11 tiered human byte-review promotion gate (`draft -> active`):
   * - Agents/harnesses/auto actors are ALWAYS blocked (`403 policy_guard_blocked`).
   * - Requires exact 64-char `expectedRuleSha` CAS matching recomputed canonical digest.
   * - Blocks downgrading or relaxing an existing active `P1 hard_guard` (`422 policy_downgrade_blocked`).
   * - Projects with `>= 1` Eval case: MUST provide verified 4-SHA replay receipt; bare `passed: true`
   *   and `bootstrapWaiver` are rejected (`422`); server re-reads raw `eval_batch_items` rows from SQLite.
   * - Projects with `0` Eval cases: requires explicit human `bootstrapWaiver: { enabled: true, reason }`.
   * - For `P3 eval_case`, materializes the case directly into the target Eval Suite atomically.
   */
  activateRule(ruleId: string, input: ActivatePolicyRuleInput): PolicyRuleRecord {
    const actor = this.guardHumanActor(input.actor ?? 'owner', 'activate policy rule', 'policy_activate');
    const row = this.getRow(ruleId);
    if (row.state !== 'draft') {
      throw new CoreError(409, `Only draft policy rules can be activated (current state: '${row.state}')`);
    }

    const spec = JSON.parse(row.spec_json) as PolicyRuleSpec;
    const recomputedSha = computeRuleSha({
      ruleKey: row.rule_key,
      priority: row.priority,
      kind: row.kind,
      title: row.title,
      rationale: row.rationale,
      spec,
    });
    if (recomputedSha !== row.rule_sha) {
      throw new CoreError(409, `Stored rule_sha mismatch for ${row.rule_key}; please re-edit or re-draft.`);
    }
    const expectedSha = (input.expectedRuleSha ?? '').trim().toLowerCase();
    if (!RULE_SHA_RE.test(expectedSha) || expectedSha !== row.rule_sha) {
      throw new CoreError(
        409,
        `expectedRuleSha CAS mismatch: expected ${row.rule_sha}, got '${input.expectedRuleSha ?? ''}'. Review the exact rule bytes before activating.`,
      );
    }

    // Iron Law: block downgrading or weakening an active P1 hard_guard!
    const existingActive = this.getActiveByKey(row.project_id, row.rule_key);
    if (existingActive) {
      try {
        assertNoHardGuardDowngrade(
          {
            ruleKey: existingActive.rule_key,
            version: existingActive.version,
            priority: existingActive.priority,
            spec: JSON.parse(existingActive.spec_json) as PolicyRuleSpec,
          },
          { priority: row.priority, spec },
        );
      } catch (err) {
        this.core.audit.denied('runtime', 'policy_activate', 'policy_downgrade_blocked');
        throw err;
      }
    }

    const ts = this.now();
    const evalCasesCount = this.core.evals.countProjectCases(row.project_id);
    let promotionReceipt: PolicyPromotionReceipt;
    let verificationState: PolicyVerificationState;

    if (evalCasesCount > 0) {
      if (input.bootstrapWaiver?.enabled) {
        throw new CoreError(
          422,
          `bootstrap_waiver is forbidden because project already has ${evalCasesCount} Eval case(s). Provide a verified 4-SHA Eval replayReceipt instead.`,
        );
      }
      const receipt = input.replayReceipt;
      if (!receipt) {
        throw new CoreError(
          422,
          `Project has ${evalCasesCount} Eval case(s): activation refuses bare boolean claims and requires a full 4-SHA replayReceipt (baselineBatchId, candidateBatchId, baselineSha, candidateSha, ruleSha, evaluatorSha).`,
        );
      }
      if (receipt.ruleSha.toLowerCase() !== row.rule_sha) {
        throw new CoreError(
          422,
          `replayReceipt.ruleSha mismatch: expected ${row.rule_sha}, got ${receipt.ruleSha}`,
        );
      }

      const baselineBatch = this.core.storage.db
        .prepare('SELECT * FROM eval_batches WHERE id = ?')
        .get(receipt.baselineBatchId) as EvalBatchRow | undefined;
      const candidateBatch = this.core.storage.db
        .prepare('SELECT * FROM eval_batches WHERE id = ?')
        .get(receipt.candidateBatchId) as EvalBatchRow | undefined;
      if (!baselineBatch || !candidateBatch) {
        throw new CoreError(422, 'replayReceipt references unknown baselineBatchId or candidateBatchId');
      }
      if (baselineBatch.project_id !== row.project_id || candidateBatch.project_id !== row.project_id) {
        throw new CoreError(422, 'replayReceipt eval batches must belong to the same project as the rule', 'project_scope');
      }
      if (baselineBatch.state !== 'completed' || candidateBatch.state !== 'completed') {
        throw new CoreError(
          422,
          `Both baseline (${baselineBatch.state}) and candidate (${candidateBatch.state}) Eval batches must be completed before promotion.`,
        );
      }
      if (baselineBatch.input_fingerprint !== candidateBatch.input_fingerprint) {
        throw new CoreError(
          422,
          `replayReceipt input_fingerprint mismatch between baseline (${baselineBatch.input_fingerprint.slice(0, 12)}) and candidate (${candidateBatch.input_fingerprint.slice(0, 12)}).`,
        );
      }
      const evSha = receipt.evaluatorSha.toLowerCase();
      if (evSha !== baselineBatch.evaluator_digest || evSha !== candidateBatch.evaluator_digest) {
        throw new CoreError(
          422,
          `replayReceipt.evaluatorSha mismatch: expected ${baselineBatch.evaluator_digest}, got ${receipt.evaluatorSha}`,
        );
      }

      // Server-side re-read of raw `eval_batch_items` rows — NEVER trusts client boolean `passed: true`!
      const baseItems = this.core.storage.db.prepare(`
        SELECT id, case_id, variant_index, repeat_index, run_id, grade_state, passed_checks, total_checks
        FROM eval_batch_items WHERE batch_id = ?
        ORDER BY case_id ASC, variant_index ASC, repeat_index ASC
      `).all(baselineBatch.id) as unknown as Array<
        Pick<EvalBatchItemRow, 'id' | 'case_id' | 'variant_index' | 'repeat_index' | 'run_id' | 'grade_state' | 'passed_checks' | 'total_checks'>
      >;
      const candItems = this.core.storage.db.prepare(`
        SELECT id, case_id, variant_index, repeat_index, run_id, grade_state, passed_checks, total_checks
        FROM eval_batch_items WHERE batch_id = ?
        ORDER BY case_id ASC, variant_index ASC, repeat_index ASC
      `).all(candidateBatch.id) as unknown as Array<
        Pick<EvalBatchItemRow, 'id' | 'case_id' | 'variant_index' | 'repeat_index' | 'run_id' | 'grade_state' | 'passed_checks' | 'total_checks'>
      >;

      if (baseItems.length === 0 || candItems.length === 0) {
        throw new CoreError(422, 'replayReceipt eval batches must contain at least 1 graded item');
      }
      if (baseItems.length !== candItems.length) {
        throw new CoreError(422, `replayReceipt item count mismatch (baseline=${baseItems.length}, candidate=${candItems.length})`);
      }

      const actualBaselineSha = computeBatchReplaySha(baselineBatch, baseItems);
      const actualCandidateSha = computeBatchReplaySha(candidateBatch, candItems);
      if (receipt.baselineSha.toLowerCase() !== actualBaselineSha) {
        throw new CoreError(
          422,
          `replayReceipt.baselineSha mismatch: expected ${actualBaselineSha}, got ${receipt.baselineSha}`,
        );
      }
      if (receipt.candidateSha.toLowerCase() !== actualCandidateSha) {
        throw new CoreError(
          422,
          `replayReceipt.candidateSha mismatch: expected ${actualCandidateSha}, got ${receipt.candidateSha}`,
        );
      }

      const basePending = baseItems.filter((i) => i.grade_state === 'pending').length;
      const candPending = candItems.filter((i) => i.grade_state === 'pending').length;
      const candErrors = candItems.filter((i) => i.grade_state === 'error').length;
      if (basePending > 0 || candPending > 0) {
        throw new CoreError(422, `replayReceipt batches still contain pending items (baseline=${basePending}, candidate=${candPending})`);
      }
      if (candErrors > 0) {
        throw new CoreError(
          422,
          `Candidate batch contains ${candErrors} execution error item(s); execution failures cannot pass the promotion gate.`,
        );
      }
      for (const it of candItems) {
        if (it.grade_state === 'passed' && it.passed_checks !== it.total_checks) {
          throw new CoreError(422, `Corrupted candidate eval_batch_items row ${it.id}: marked passed with ${it.passed_checks}/${it.total_checks}`);
        }
      }

      const baselinePassed = baseItems.filter((i) => i.grade_state === 'passed').length;
      const candidatePassed = candItems.filter((i) => i.grade_state === 'passed').length;
      if (candidatePassed < baselinePassed) {
        throw new CoreError(
          422,
          `Candidate batch regressed vs baseline (${candidatePassed}/${candItems.length} passed < ${baselinePassed}/${baseItems.length} baseline). Promotion blocked.`,
        );
      }

      verificationState = 'eval_verified';
      promotionReceipt = {
        mode: 'eval_replay',
        verifiedAt: ts,
        verifiedBy: actor,
        evalCasesCountAtActivation: evalCasesCount,
        ruleSha: row.rule_sha,
        baselineBatchId: baselineBatch.id,
        candidateBatchId: candidateBatch.id,
        baselineSha: actualBaselineSha,
        candidateSha: actualCandidateSha,
        evaluatorSha: candidateBatch.evaluator_digest,
        inputFingerprint: candidateBatch.input_fingerprint,
        baselinePassedItems: baselinePassed,
        candidatePassedItems: candidatePassed,
        totalItems: candItems.length,
      };
    } else {
      const waiver = input.bootstrapWaiver;
      const reason = waiver?.reason?.trim() ?? '';
      if (!waiver?.enabled || reason.length < 5) {
        throw new CoreError(
          422,
          'Project has 0 Eval cases: activation requires explicit human bootstrapWaiver { enabled: true, reason (>= 5 chars) } or adding an Eval suite first.',
        );
      }
      verificationState = 'bootstrap_waived';
      promotionReceipt = {
        mode: 'bootstrap_waiver',
        verifiedAt: ts,
        verifiedBy: actor,
        evalCasesCountAtActivation: 0,
        ruleSha: row.rule_sha,
        waiverReason: reason,
      };
    }

    this.core.storage.transaction(() => {
      if (existingActive) {
        const tombstone = JSON.stringify({
          reason: 'superseded_by_new_version',
          supersededByRuleId: row.id,
          supersededByVersion: row.version,
          actor,
          at: ts,
        });
        this.core.storage.db.prepare(`
          UPDATE policy_rules
          SET state = 'retired', released_at = ?, release_tombstone = ?, updated_at = ?
          WHERE id = ?
        `).run(ts, tombstone, ts, existingActive.id);
        this.appendEventTx({
          ruleId: existingActive.id,
          projectId: row.project_id,
          ruleSha: existingActive.rule_sha,
          eventKind: 'retired',
          checkedAt: ts,
          actor,
          detail: { reason: 'superseded_by_new_version', nextRuleId: row.id, nextVersion: row.version },
        });
      }

      let materializedCaseId: string | null = row.materialized_case_id;
      if (spec.kind === 'eval_case' && !materializedCaseId) {
        let targetSuiteId = spec.suiteId ?? null;
        if (targetSuiteId) {
          const suite = this.core.evals.getSuite(targetSuiteId);
          if (suite.project_id !== row.project_id) {
            throw new CoreError(422, 'Target eval suite belongs to a different project', 'project_scope');
          }
        } else {
          const suiteName = (spec.suiteName?.trim() || 'Policy Regression Suite').slice(0, 100);
          const found = this.core.storage.db
            .prepare('SELECT id FROM eval_suites WHERE project_id = ? AND name = ?')
            .get(row.project_id, suiteName) as { id: string } | undefined;
          if (found) {
            targetSuiteId = found.id;
          } else {
            const newSuiteId = randomUUID();
            this.core.storage.db.prepare(`
              INSERT INTO eval_suites (id, project_id, name, description, version, created_at, updated_at)
              VALUES (?, ?, ?, 'Auto-created by PolicyCompiler for P3 regression cases', 1, ?, ?)
            `).run(newSuiteId, row.project_id, suiteName, ts, ts);
            targetSuiteId = newSuiteId;
          }
        }
        const maxOrd = this.core.storage.db
          .prepare('SELECT COALESCE(MAX(ordinal), -1) AS m FROM eval_cases WHERE suite_id = ?')
          .get(targetSuiteId) as { m: number };
        const caseId = randomUUID();
        this.core.storage.db.prepare(`
          INSERT INTO eval_cases (
            id, suite_id, ordinal, title, description, acceptance, acceptance_kind, split, paths_json, checks_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          caseId,
          targetSuiteId,
          Number(maxOrd.m) + 1,
          spec.caseTitle.trim(),
          spec.description.trim(),
          (spec.acceptance ?? '').trim(),
          spec.acceptanceKind ?? 'evidence-review',
          spec.split ?? 'development',
          JSON.stringify(spec.paths ?? []),
          JSON.stringify(spec.checks),
          ts,
        );
        this.core.storage.db
          .prepare('UPDATE eval_suites SET version = version + 1, updated_at = ? WHERE id = ?')
          .run(ts, targetSuiteId);
        materializedCaseId = caseId;
        this.appendEventTx({
          ruleId: row.id,
          projectId: row.project_id,
          ruleSha: row.rule_sha,
          eventKind: 'eval_case_materialized',
          checkedAt: ts,
          actor,
          detail: { suiteId: targetSuiteId, caseId, split: spec.split ?? 'development' },
        });
      }

      this.core.storage.db.prepare(`
        UPDATE policy_rules
        SET state = 'active',
            verification_state = ?,
            promotion_receipt_json = ?,
            materialized_case_id = ?,
            previous_rule_id = ?,
            valid_from = ?,
            approved_by = ?,
            stale_reason = NULL,
            released_at = NULL,
            release_tombstone = NULL,
            updated_at = ?
        WHERE id = ? AND state = 'draft'
      `).run(
        verificationState,
        JSON.stringify(promotionReceipt),
        materializedCaseId,
        existingActive?.id ?? row.previous_rule_id,
        ts,
        actor,
        ts,
        row.id,
      );

      this.appendEventTx({
        ruleId: row.id,
        projectId: row.project_id,
        ruleSha: row.rule_sha,
        eventKind: 'activated',
        checkedAt: ts,
        actor,
        detail: {
          verificationState,
          mode: promotionReceipt.mode,
          evalCasesCountAtActivation: evalCasesCount,
          supersededRuleId: existingActive?.id ?? null,
          materializedCaseId,
        },
      });

      this.core.events.emit({
        type: 'policy.activated',
        projectId: row.project_id,
        payload: {
          ruleId: row.id,
          ruleKey: row.rule_key,
          version: row.version,
          priority: row.priority,
          kind: row.kind,
          ruleSha: row.rule_sha,
          verificationState,
          actor,
        },
      });
    });

    const activated = this.getRow(row.id);
    return rowToRecord(activated, this.computeDiffPreviewIfSoft(row.project_id, row.rule_key, spec));
  }

  /**
   * Non-destructive rollback: switches only the active version pointer and writes a `released_at`
   * tombstone; NEVER mutates historical approvals, adjudications, truth verdicts, or deliveries.
   */
  rollbackRule(
    ruleId: string,
    input: RollbackPolicyRuleInput,
  ): { rule: PolicyRuleRecord; restoredRule: PolicyRuleRecord | null } {
    const actor = this.guardHumanActor(input.actor ?? 'owner', 'rollback policy rule', 'policy_rollback');
    const reason = (input.reason ?? '').trim();
    if (!reason) throw new CoreError(422, 'Rollback requires a non-empty reason');
    const row = this.getRow(ruleId);
    if (row.state !== 'active' && row.state !== 'stale_review') {
      throw new CoreError(409, `Only active or stale_review rules can be rolled back (current state: '${row.state}')`);
    }

    const ts = this.now();
    let restoredId: string | null = null;
    const tombstone = JSON.stringify({
      action: 'rolled_back',
      reason,
      actor,
      at: ts,
      restorePrevious: Boolean(input.restorePrevious && row.previous_rule_id),
      previousRuleId: row.previous_rule_id,
    });

    this.core.storage.transaction(() => {
      this.core.storage.db.prepare(`
        UPDATE policy_rules
        SET state = 'rolled_back', released_at = ?, release_tombstone = ?, updated_at = ?
        WHERE id = ? AND state IN ('active', 'stale_review')
      `).run(ts, tombstone, ts, row.id);

      this.appendEventTx({
        ruleId: row.id,
        projectId: row.project_id,
        ruleSha: row.rule_sha,
        eventKind: 'rolled_back',
        checkedAt: ts,
        actor,
        detail: { reason, previousRuleId: row.previous_rule_id, restorePrevious: Boolean(input.restorePrevious) },
      });

      if (input.restorePrevious && row.previous_rule_id) {
        const prev = this.core.storage.db
          .prepare('SELECT * FROM policy_rules WHERE id = ? AND project_id = ?')
          .get(row.previous_rule_id, row.project_id) as PolicyRuleRow | undefined;
        if (prev && (prev.state === 'retired' || prev.state === 'rolled_back')) {
          this.core.storage.db.prepare(`
            UPDATE policy_rules
            SET state = 'active', valid_from = COALESCE(valid_from, ?),
                released_at = NULL, release_tombstone = NULL, stale_reason = NULL, updated_at = ?
            WHERE id = ?
          `).run(ts, ts, prev.id);
          this.appendEventTx({
            ruleId: prev.id,
            projectId: prev.project_id,
            ruleSha: prev.rule_sha,
            eventKind: 'activated',
            checkedAt: ts,
            actor,
            detail: { restoredFromRollbackOf: row.id, reason },
          });
          restoredId = prev.id;
        }
      }

      this.core.events.emit({
        type: 'policy.rolled_back',
        projectId: row.project_id,
        payload: { ruleId: row.id, ruleKey: row.rule_key, version: row.version, restoredRuleId: restoredId, reason, actor },
      });
    });

    return {
      rule: rowToRecord(this.getRow(row.id)),
      restoredRule: restoredId ? rowToRecord(this.getRow(restoredId)) : null,
    };
  }

  retireRule(ruleId: string, input: RetirePolicyRuleInput): PolicyRuleRecord {
    const actor = this.guardHumanActor(input.actor ?? 'owner', 'retire policy rule', 'policy_retire');
    const reason = (input.reason ?? '').trim();
    if (!reason) throw new CoreError(422, 'Retire requires a non-empty reason');
    const row = this.getRow(ruleId);
    if (row.state === 'retired' || row.state === 'rolled_back') {
      return rowToRecord(row);
    }
    const ts = this.now();
    const tombstone = JSON.stringify({ action: 'retired', reason, actor, at: ts, previousState: row.state });

    this.core.storage.transaction(() => {
      this.core.storage.db.prepare(`
        UPDATE policy_rules
        SET state = 'retired', released_at = ?, release_tombstone = ?, updated_at = ?
        WHERE id = ?
      `).run(ts, tombstone, ts, row.id);

      this.appendEventTx({
        ruleId: row.id,
        projectId: row.project_id,
        ruleSha: row.rule_sha,
        eventKind: 'retired',
        checkedAt: ts,
        actor,
        detail: { reason, previousState: row.state },
      });

      this.core.events.emit({
        type: 'policy.retired',
        projectId: row.project_id,
        payload: { ruleId: row.id, ruleKey: row.rule_key, version: row.version, reason, actor },
      });
    });

    return rowToRecord(this.getRow(row.id));
  }

  /**
   * Metabolism sweeper: marks active rules as `stale_review` when either
   * `human_override_count / hit_count > 0.35` (`hit_count >= 5`) OR `>= 90 days` zero hits.
   */
  sweepStaleRules(projectId?: string): PolicyRuleRecord[] {
    const ts = this.now();
    const activeRows = this.core.storage.db.prepare(`
      SELECT * FROM policy_rules
      WHERE state = 'active' AND (? IS NULL OR project_id = ?)
    `).all(projectId ?? null, projectId ?? null) as unknown as PolicyRuleRow[];

    const flaggedIds: string[] = [];
    for (const row of activeRows) {
      const reason = detectStaleReason(row, ts);
      if (!reason) continue;
      this.core.storage.transaction(() => {
        const res = this.core.storage.db.prepare(`
          UPDATE policy_rules
          SET state = 'stale_review', stale_reason = ?, updated_at = ?
          WHERE id = ? AND state = 'active'
        `).run(reason, ts, row.id);
        if (Number(res.changes) === 1) {
          this.appendEventTx({
            ruleId: row.id,
            projectId: row.project_id,
            ruleSha: row.rule_sha,
            eventKind: 'stale_flagged',
            checkedAt: ts,
            actor: 'system:metabolism',
            detail: {
              staleReason: reason,
              hitCount: row.hit_count,
              humanOverrideCount: row.human_override_count,
              lastHitAt: row.last_hit_at,
            },
          });
          this.core.events.emit({
            type: 'policy.stale_flagged',
            projectId: row.project_id,
            payload: { ruleId: row.id, ruleKey: row.rule_key, version: row.version, staleReason: reason },
          });
          flaggedIds.push(row.id);
        }
      });
    }
    return flaggedIds.map((id) => rowToRecord(this.getRow(id)));
  }

  listActiveHardGuardRows(projectId: string): PolicyRuleRow[] {
    return this.core.storage.db.prepare(`
      SELECT * FROM policy_rules
      WHERE project_id = ? AND priority = 'P1' AND kind = 'hard_guard'
        AND state IN ('active', 'stale_review')
      ORDER BY rule_key ASC
    `).all(projectId) as unknown as PolicyRuleRow[];
  }

  /**
   * Evaluates all active `P1 hard_guard` rules against a frozen snapshot (`treeSha`)
   * and records immutable `(tree_sha, rule_sha, accepted, checked_at)` attestations in `policy_rule_events`.
   * Zero overhead when the project has no active `P1` rules.
   */
  async evaluateHardGuardsForSnapshot(params: {
    projectId: string;
    workspaceRoot: string;
    baseSha: string;
    treeSha: string;
    targetKind: 'run' | 'goal' | 'delivery' | 'branch';
    runId?: string | null;
    goalId?: string | null;
    passedCheckKinds?: ReadonlySet<EvalCheckSpec['kind']>;
    precomputed?: {
      changedFiles: string[];
      changedWithStatus: Array<{ path: string; status: 'A' | 'M' | 'D' | 'T' | 'U' }>;
      diffText: string;
    };
    onlyMissing?: boolean;
    actor?: string;
  }): Promise<HardGuardBatchEvaluation> {
    const activeRows = this.listActiveHardGuardRows(params.projectId);
    if (activeRows.length === 0) {
      return { evaluated: 0, passed: true, blockedRules: [], results: [] };
    }

    const toEvaluate = params.onlyMissing
      ? activeRows.filter((r) => {
          const existing = this.core.storage.db.prepare(`
            SELECT id FROM policy_rule_events
            WHERE project_id = ? AND tree_sha = ? AND rule_id = ? AND rule_sha = ?
              AND event_kind IN ('guard_checked', 'guard_blocked', 'human_override')
              AND accepted IS NOT NULL
            LIMIT 1
          `).get(params.projectId, params.treeSha, r.id, r.rule_sha);
          return !existing;
        })
      : activeRows;

    if (toEvaluate.length === 0) {
      return { evaluated: 0, passed: true, blockedRules: [], results: [] };
    }

    const { profile } = this.core.projects.getTruthProfile(params.projectId);
    const snap = params.precomputed ?? {
      diffText: await this.core.ledger.diffFromRunBase(params.workspaceRoot, params.baseSha, params.treeSha),
      changedFiles: await this.core.ledger.listChangedFiles(params.workspaceRoot, params.baseSha, params.treeSha),
      changedWithStatus: await this.core.ledger.listChangedFilesWithStatus(params.workspaceRoot, params.baseSha, params.treeSha),
    };
    const passedCheckKinds = params.passedCheckKinds
      ?? (params.runId ? this.collectRunPassedCheckKinds(params.runId) : new Set<EvalCheckSpec['kind']>());

    const ts = this.now();
    const actor = params.actor ?? 'runtime:policy_guard';
    const blockedRules: HardGuardBatchEvaluation['blockedRules'] = [];
    const results: HardGuardBatchEvaluation['results'] = [];

    this.core.storage.transaction(() => {
      for (const row of toEvaluate) {
        const spec = JSON.parse(row.spec_json) as PolicyHardGuardSpec;
        const evalRes = evaluateHardGuard(spec, {
          changedFiles: snap.changedFiles,
          changedWithStatus: snap.changedWithStatus,
          diffText: snap.diffText,
          protectedTestPaths: profile.protectedTestPaths,
          passedCheckKinds,
        });
        const eventId = this.appendEventTx({
          ruleId: row.id,
          projectId: params.projectId,
          ruleSha: row.rule_sha,
          eventKind: evalRes.passed ? 'guard_checked' : 'guard_blocked',
          targetKind: params.targetKind,
          runId: params.runId ?? null,
          goalId: params.goalId ?? null,
          treeSha: params.treeSha,
          accepted: evalRes.passed,
          checkedAt: ts,
          actor,
          detail: {
            guardType: spec.guardType,
            detail: evalRes.detail,
            matchedItems: evalRes.matchedItems,
          },
        });
        if (!evalRes.passed) {
          this.core.storage.db.prepare(`
            UPDATE policy_rules
            SET hit_count = hit_count + 1,
                blocked_count = blocked_count + 1,
                last_hit_at = ?,
                updated_at = ?
            WHERE id = ?
          `).run(ts, ts, row.id);
          blockedRules.push({
            ruleId: row.id,
            ruleKey: row.rule_key,
            ruleSha: row.rule_sha,
            title: row.title,
            detail: evalRes.detail,
          });
        }
        results.push({
          ruleId: row.id,
          ruleKey: row.rule_key,
          ruleSha: row.rule_sha,
          passed: evalRes.passed,
          detail: evalRes.detail,
          eventId,
        });
      }
    });

    return {
      evaluated: results.length,
      passed: blockedRules.length === 0,
      blockedRules,
      results,
    };
  }

  /** Lazily evaluates any active `P1 hard_guard` missing an attestation for `(treeSha, ruleSha)` before delivery. */
  async ensureHardGuardAttestations(params: {
    projectId: string;
    workspaceRoot: string;
    baseSha: string;
    treeSha: string;
    targetKind: 'run' | 'goal' | 'delivery' | 'branch';
    runId?: string | null;
    goalId?: string | null;
    passedCheckKinds?: ReadonlySet<EvalCheckSpec['kind']>;
  }): Promise<HardGuardBatchEvaluation> {
    return this.evaluateHardGuardsForSnapshot({ ...params, onlyMissing: true });
  }

  /**
   * Synchronous delivery gate executed INSIDE the SQLite transaction of `acceptDelivery` / `acceptGoal`
   * (and before `applyRunToBranch` / `applyGoalToBranch`).
   * Enforces immutable `(tree_sha, rule_sha, accepted=true, checked_at <= delivered_at)` attestations.
   * When `allowPolicyOverride` is true, verifies a HUMAN actor (403 for agents!), requires non-empty
   * rationale, writes immutable `human_override` events, increments `human_override_count`, and
   * immediately flags `stale_review` when `overrideRate > 0.35 && hitCount >= 5`.
   */
  assertDeliveryHardGuardsInTx(params: {
    projectId: string;
    treeSha: string | null;
    deliveredAt: number;
    targetKind: 'delivery' | 'branch' | 'goal';
    runId?: string | null;
    goalId?: string | null;
    actor: string;
    allowPolicyOverride?: boolean;
    overrideReason?: string;
  }): { checkedCount: number; overriddenRuleIds: string[] } {
    const activeRows = this.listActiveHardGuardRows(params.projectId);
    if (activeRows.length === 0) {
      return { checkedCount: 0, overriddenRuleIds: [] };
    }
    if (!params.treeSha) {
      this.core.audit.denied('runtime', `policy_gate:${params.targetKind}`, 'policy_guard_blocked', params.runId ? { runId: params.runId } : undefined);
      throw new CoreError(
        409,
        `Active P1 hard_guard rule(s) (${activeRows.length}) require a frozen tree_sha before delivery.`,
        'policy_guard_blocked',
        'policy_guard_blocked',
      );
    }

    const failing: Array<{ row: PolicyRuleRow; status: 'missing' | 'blocked'; detail: string; priorEventId?: string }> = [];
    for (const row of activeRows) {
      const att = this.core.storage.db.prepare(`
        SELECT id, accepted, checked_at, detail_json
        FROM policy_rule_events
        WHERE project_id = ? AND tree_sha = ? AND rule_id = ? AND rule_sha = ?
          AND event_kind IN ('guard_checked', 'guard_blocked', 'human_override')
          AND accepted IS NOT NULL AND checked_at <= ?
        ORDER BY checked_at DESC, rowid DESC
        LIMIT 1
      `).get(params.projectId, params.treeSha, row.id, row.rule_sha, params.deliveredAt) as {
        id: string;
        accepted: number;
        checked_at: number;
        detail_json: string;
      } | undefined;

      if (!att) {
        failing.push({
          row,
          status: 'missing',
          detail: `missing attestation (tree_sha=${params.treeSha.slice(0, 10)}, rule_sha=${row.rule_sha.slice(0, 10)}, checked_at <= delivered_at)`,
        });
      } else if (att.accepted !== 1) {
        let msg = 'blocked by P1 hard_guard';
        try {
          const d = JSON.parse(att.detail_json) as { detail?: string };
          if (d.detail) msg = d.detail;
        } catch { /* ignore */ }
        failing.push({ row, status: 'blocked', detail: msg, priorEventId: att.id });
      }
    }

    if (failing.length === 0) {
      return { checkedCount: activeRows.length, overriddenRuleIds: [] };
    }

    if (params.allowPolicyOverride) {
      const humanActor = this.guardHumanActor(
        params.actor,
        'override active P1 hard_guard rule(s)',
        `policy_override:${params.targetKind}`,
        params.runId ?? undefined,
      );
      const reason = (params.overrideReason ?? '').trim();
      if (reason.length < 3) {
        throw new CoreError(422, 'allowPolicyOverride requires a non-empty overrideReason (>= 3 chars)');
      }
      const missingOnly = failing.filter((f) => f.status === 'missing');
      if (missingOnly.length > 0) {
        this.core.audit.denied('runtime', `policy_gate:${params.targetKind}`, 'policy_guard_blocked', params.runId ? { runId: params.runId } : undefined);
        throw new CoreError(
          409,
          `Cannot override unchecked P1 hard_guard rule(s) [${missingOnly.map((m) => m.row.rule_key).join(', ')}]; evaluate attestations for tree ${params.treeSha.slice(0, 10)} first.`,
          'policy_guard_blocked',
          'policy_guard_blocked',
        );
      }

      const overriddenRuleIds: string[] = [];
      for (const item of failing) {
        this.appendEventTx({
          ruleId: item.row.id,
          projectId: params.projectId,
          ruleSha: item.row.rule_sha,
          eventKind: 'human_override',
          targetKind: params.targetKind,
          runId: params.runId ?? null,
          goalId: params.goalId ?? null,
          treeSha: params.treeSha,
          accepted: true,
          checkedAt: params.deliveredAt,
          actor: humanActor,
          detail: { overridden: true, reason, priorEventId: item.priorEventId ?? null, priorDetail: item.detail },
        });
        this.core.storage.db.prepare(`
          UPDATE policy_rules
          SET human_override_count = human_override_count + 1, updated_at = ?
          WHERE id = ?
        `).run(params.deliveredAt, item.row.id);

        const refreshed = this.getRow(item.row.id);
        const staleReason = detectStaleReason(refreshed, params.deliveredAt);
        if (staleReason) {
          this.core.storage.db.prepare(`
            UPDATE policy_rules
            SET state = 'stale_review', stale_reason = ?, updated_at = ?
            WHERE id = ? AND state = 'active'
          `).run(staleReason, params.deliveredAt, item.row.id);
          this.appendEventTx({
            ruleId: item.row.id,
            projectId: params.projectId,
            ruleSha: item.row.rule_sha,
            eventKind: 'stale_flagged',
            checkedAt: params.deliveredAt,
            actor: 'system:metabolism',
            detail: {
              staleReason,
              hitCount: refreshed.hit_count,
              humanOverrideCount: refreshed.human_override_count,
            },
          });
        }
        overriddenRuleIds.push(item.row.id);
      }
      return { checkedCount: activeRows.length, overriddenRuleIds };
    }

    this.core.audit.denied('runtime', `policy_gate:${params.targetKind}`, 'policy_guard_blocked', params.runId ? { runId: params.runId } : undefined);
    const summary = failing.map((f) => `${f.row.rule_key}: ${f.detail}`).join('; ');
    throw new CoreError(
      409,
      `Blocked by active P1 hard_guard (${failing.length}): ${summary}`,
      'policy_guard_blocked',
      'policy_guard_blocked',
    );
  }

  listActiveTruthChecks(projectId: string): Array<{
    ruleId: string;
    ruleKey: string;
    ruleSha: string;
    title: string;
    spec: PolicyTruthCheckSpec;
  }> {
    const rows = this.core.storage.db.prepare(`
      SELECT * FROM policy_rules
      WHERE project_id = ? AND priority = 'P2' AND kind = 'truth_check'
        AND state IN ('active', 'stale_review')
      ORDER BY rule_key ASC
    `).all(projectId) as unknown as PolicyRuleRow[];
    return rows.map((r) => ({
      ruleId: r.id,
      ruleKey: r.rule_key,
      ruleSha: r.rule_sha,
      title: r.title,
      spec: JSON.parse(r.spec_json) as PolicyTruthCheckSpec,
    }));
  }

  recordTruthCheckOutcomes(params: {
    projectId: string;
    runId?: string | null;
    goalId?: string | null;
    treeSha: string;
    outcomes: Array<{ ruleId: string; ruleSha: string; passed: boolean; detail: string }>;
  }): void {
    if (params.outcomes.length === 0) return;
    const ts = this.now();
    this.core.storage.transaction(() => {
      for (const o of params.outcomes) {
        this.appendEventTx({
          ruleId: o.ruleId,
          projectId: params.projectId,
          ruleSha: o.ruleSha,
          eventKind: o.passed ? 'truth_checked' : 'truth_failed',
          targetKind: params.goalId ? 'goal' : 'run',
          runId: params.runId ?? null,
          goalId: params.goalId ?? null,
          treeSha: params.treeSha,
          accepted: o.passed,
          checkedAt: ts,
          actor: 'runtime:truth_check',
          detail: { detail: o.detail },
        });
        if (!o.passed) {
          this.core.storage.db.prepare(`
            UPDATE policy_rules
            SET hit_count = hit_count + 1, blocked_count = blocked_count + 1, last_hit_at = ?, updated_at = ?
            WHERE id = ?
          `).run(ts, ts, o.ruleId);
        }
      }
    });
  }

  listActiveSoftInstructions(projectId: string, agentId?: string | null): Array<{
    ruleId: string;
    ruleKey: string;
    ruleSha: string;
    title: string;
    spec: PolicySoftInstructionSpec;
  }> {
    const rows = this.core.storage.db.prepare(`
      SELECT * FROM policy_rules
      WHERE project_id = ? AND priority = 'P4' AND kind = 'soft_instruction_pr'
        AND state IN ('active', 'stale_review')
      ORDER BY rule_key ASC
    `).all(projectId) as unknown as PolicyRuleRow[];
    const out: Array<{
      ruleId: string;
      ruleKey: string;
      ruleSha: string;
      title: string;
      spec: PolicySoftInstructionSpec;
    }> = [];
    for (const r of rows) {
      const spec = JSON.parse(r.spec_json) as PolicySoftInstructionSpec;
      if (agentId && spec.targetAgentIds && spec.targetAgentIds.length > 0 && !spec.targetAgentIds.includes(agentId)) {
        continue;
      }
      out.push({ ruleId: r.id, ruleKey: r.rule_key, ruleSha: r.rule_sha, title: r.title, spec });
    }
    return out;
  }

  /** Appends active P4 policy instructions read-only at the tail of `agentInstructions` (preserves prefix cache). */
  formatActiveSoftInstructionsBlock(projectId: string, agentId?: string | null, runId?: string | null): string {
    const list = this.listActiveSoftInstructions(projectId, agentId);
    if (list.length === 0) return '';
    if (runId) {
      const ts = this.now();
      for (const item of list) {
        try {
          this.appendEventTx({
            ruleId: item.ruleId,
            projectId,
            ruleSha: item.ruleSha,
            eventKind: 'instruction_applied',
            targetKind: 'run',
            runId,
            checkedAt: ts,
            actor: 'runtime:policy_p4',
            detail: { agentId: agentId ?? null },
          });
        } catch { /* non-fatal audit append */ }
      }
    }
    const sections = list.map((item) => `## [${item.ruleKey}] ${item.spec.heading || item.title}\n${item.spec.instruction}`);
    return `\n\n# Active Policy Instructions (P4)\n${sections.join('\n\n')}`;
  }

  isEvalReplayRun(runId: string): boolean {
    const row = this.core.storage.db
      .prepare('SELECT 1 AS x FROM eval_batch_items WHERE run_id = ? LIMIT 1')
      .get(runId);
    return Boolean(row);
  }

  listRules(filter?: {
    projectId?: string;
    state?: PolicyRuleState | 'all';
    priority?: PolicyRulePriority;
    limit?: number;
  }): PolicyRuleRecord[] {
    const limit = Math.max(1, Math.min(200, filter?.limit ?? 100));
    const state = filter?.state && filter.state !== 'all' ? filter.state : null;
    const rows = this.core.storage.db.prepare(`
      SELECT * FROM policy_rules
      WHERE (? IS NULL OR project_id = ?)
        AND (? IS NULL OR state = ?)
        AND (? IS NULL OR priority = ?)
      ORDER BY
        CASE state
          WHEN 'stale_review' THEN 0
          WHEN 'draft' THEN 1
          WHEN 'active' THEN 2
          ELSE 3
        END ASC,
        priority ASC,
        updated_at DESC
      LIMIT ?
    `).all(
      filter?.projectId ?? null,
      filter?.projectId ?? null,
      state,
      state,
      filter?.priority ?? null,
      filter?.priority ?? null,
      limit,
    ) as unknown as PolicyRuleRow[];
    return rows.map((r) => rowToRecord(r));
  }

  getRuleDetail(ruleId: string): {
    rule: PolicyRuleRecord;
    evalCasesCount: number;
    events: PolicyRuleEventRecord[];
    versions: Array<{ id: string; version: number; state: PolicyRuleState; priority: PolicyRulePriority; ruleSha: string; validFrom: number | null; releasedAt: number | null; createdAt: number }>;
  } {
    const row = this.getRow(ruleId);
    const spec = JSON.parse(row.spec_json) as PolicyRuleSpec;
    const evalCasesCount = this.core.evals.countProjectCases(row.project_id);
    const eventRows = this.core.storage.db.prepare(`
      SELECT * FROM policy_rule_events
      WHERE rule_id = ?
      ORDER BY checked_at DESC, rowid DESC
      LIMIT 100
    `).all(row.id) as unknown as PolicyRuleEventRow[];
    const versionRows = this.core.storage.db.prepare(`
      SELECT id, version, state, priority, rule_sha, valid_from, released_at, created_at
      FROM policy_rules
      WHERE project_id = ? AND rule_key = ?
      ORDER BY version DESC
    `).all(row.project_id, row.rule_key) as Array<{
      id: string;
      version: number;
      state: PolicyRuleState;
      priority: PolicyRulePriority;
      rule_sha: string;
      valid_from: number | null;
      released_at: number | null;
      created_at: number;
    }>;

    return {
      rule: rowToRecord(row, this.computeDiffPreviewIfSoft(row.project_id, row.rule_key, spec)),
      evalCasesCount,
      events: eventRows.map(eventRowToRecord),
      versions: versionRows.map((v) => ({
        id: v.id,
        version: v.version,
        state: v.state,
        priority: v.priority,
        ruleSha: v.rule_sha,
        validFrom: v.valid_from,
        releasedAt: v.released_at,
        createdAt: v.created_at,
      })),
    };
  }

  getDigestSummary(projectId?: string): PolicyDigestSummary {
    const countsRows = this.core.storage.db.prepare(`
      SELECT state, COUNT(*) AS c
      FROM policy_rules
      WHERE (? IS NULL OR project_id = ?)
      GROUP BY state
    `).all(projectId ?? null, projectId ?? null) as Array<{ state: PolicyRuleState; c: number }>;
    const countMap = new Map(countsRows.map((r) => [r.state, Number(r.c)]));

    const staleRows = this.core.storage.db.prepare(`
      SELECT r.*, p.name AS project_name
      FROM policy_rules r
      JOIN projects p ON p.id = r.project_id
      WHERE r.state = 'stale_review' AND (? IS NULL OR r.project_id = ?)
      ORDER BY r.updated_at DESC
      LIMIT 30
    `).all(projectId ?? null, projectId ?? null) as unknown as Array<PolicyRuleRow & { project_name: string }>;

    const staleRules: StalePolicyDigestItem[] = staleRows.map((r) => ({
      ruleId: r.id,
      projectId: r.project_id,
      projectName: r.project_name,
      ruleKey: r.rule_key,
      version: r.version,
      priority: r.priority,
      kind: r.kind,
      title: r.title,
      staleReason: r.stale_reason ?? 'stale_review',
      hitCount: r.hit_count,
      humanOverrideCount: r.human_override_count,
      overrideRate: r.hit_count > 0 ? Number((r.human_override_count / r.hit_count).toFixed(4)) : null,
      lastHitAt: r.last_hit_at,
      validFrom: r.valid_from,
    }));

    return {
      activeCount: countMap.get('active') ?? 0,
      draftCount: countMap.get('draft') ?? 0,
      staleCount: countMap.get('stale_review') ?? 0,
      retiredCount: countMap.get('retired') ?? 0,
      rolledBackCount: countMap.get('rolled_back') ?? 0,
      staleRules,
    };
  }
}
