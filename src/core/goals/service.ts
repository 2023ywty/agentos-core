import { randomUUID } from 'node:crypto';
import { canonicalDigest } from '../../domain/canonical-json.js';
import { CoreError } from '../../domain/errors.js';
import type {
  AdjudicationInput,
  EvalCheckResult,
  EvalCheckSpec,
  GoalNodeRow,
  GoalRow,
  RunAdjudicationRecord,
  TaskRunRow,
  TruthVerdictLevel,
} from '../../domain/types.js';
import { sanitizeErrorForAgent } from '../../runtime/log-rotator.js';
import { buildDefaultArtifactChecks, buildGroundedReworkNote } from '../artifact-verifier.js';
import { mergeBlindReviewPolicy } from '../blind-reviewer.js';
import type { ControlPlane, ForkVariantInput } from '../control-plane.js';
import { evaluateChecksAgainstSnapshot } from '../truth-grader.js';
import { defaultAdjudicationCategory, insertAdjudicationInTx } from '../truth-service.js';
import { evaluateNonWorkspaceGoalTruth } from './delivery.js';
import { insertMergeAttempt } from './resolver-runner.js';
import { GoalBlueprintManager } from './blueprint.js';
import { collectDownstreamIds, computeReadyNodeIds, isNodeTerminal } from './dag.js';
import { classifyNodeFailure, decideNodeFailureAction } from './failure-policy.js';
import { collectGoalStopHandoff, computeGoalBudgetStatus } from './handoff.js';
import { queryGoalDetail, queryGoalList } from './queries.js';
import { GoalRecoveryCoordinator } from './recovery.js';
import { GoalReducer } from './reducer.js';
import {
  ACTIVE_NODE_STATES,
  classifyRunAudits,
  inspectRunResumability,
  isRunTimedOut,
  parseBudget,
  readGoalEdges,
  readGoalMergeAttempts,
  readGoalNodes,
  readGoalOrThrow,
  type CreateGoalInput,
  type GoalApplyBranchResult,
  type GoalDeliveryDiffView,
  type GoalDetailView,
  type GoalFixTruthOptions,
  type GoalListItem,
  type GoalMergeAttemptView,
  type GoalNodeAuditDetail,
  type GoalNodeCheckpointItem,
  type GoalNodeRunSummary,
  type GoalReduceOptions,
  type UpdateBlueprintInput,
} from './shared.js';
import {
  buildNodeInstruction,
  buildSummaryMarkdown,
  getFullSummaryMarkdown as buildFullSummaryExport,
} from './summary.js';

export type {
  CreateGoalInput,
  GoalApplyBranchResult,
  GoalDeliveryDiffView,
  GoalDetailView,
  GoalFixTruthOptions,
  GoalListItem,
  GoalMergeAttemptView,
  GoalNodeAuditDetail,
  GoalNodeCheckpointItem,
  GoalNodeRunSummary,
  GoalReduceOptions,
  UpdateBlueprintInput,
};

/**
 * Slim public facade for multi-agent Goal Teams (`v1.1` + `v1.2-a`):
 * delegates blueprint editing (`blueprint.ts`), recovery/sync (`recovery.ts`),
 * Git 3-way Reduce & delivery (`reducer.ts` / `resolver-runner.ts` / `delivery.ts`),
 * read-model queries (`queries.ts`), and Markdown synthesis (`summary.ts`).
 */
export class GoalTeamService {
  private readonly advancingGoals = new Map<string, Promise<void>>();
  private readonly pendingReAdvance = new Set<string>();
  private readonly blueprints: GoalBlueprintManager;
  private readonly recovery: GoalRecoveryCoordinator;
  private readonly reducer: GoalReducer;

  constructor(
    private readonly core: ControlPlane,
    private readonly maxConcurrentRuns: number,
    private readonly now: () => number = Date.now,
  ) {
    this.blueprints = new GoalBlueprintManager({
      core,
      maxConcurrentRuns,
      now,
      getGoalDetail: (id) => this.getGoalDetail(id),
      advanceGoal: (id) => this.advanceGoal(id),
    });
    this.recovery = new GoalRecoveryCoordinator({
      core,
      maxConcurrentRuns,
      now,
      getGoalDetail: (id) => this.getGoalDetail(id),
      advanceGoal: (id) => this.advanceGoal(id),
      dispatchNodeExecution: (goal, nodeId, opts) => this.dispatchNodeExecution(goal, nodeId, opts),
    });
    this.reducer = new GoalReducer({
      core,
      maxConcurrentRuns,
      now,
      getGoalDetail: (id) => this.getGoalDetail(id),
    });
  }

  getGoal(goalId: string): GoalRow {
    return readGoalOrThrow(this.core, goalId);
  }

  // ---- Blueprint lifecycle delegates ----
  createGoal(input: CreateGoalInput): Promise<GoalDetailView> {
    return this.blueprints.createGoal(input);
  }

  planGoal(goalId: string, options: { plannerHarnessId?: string; feedback?: string } = {}) {
    return this.blueprints.planGoal(goalId, options);
  }

  updateBlueprint(goalId: string, expectedVersion: number, input: UpdateBlueprintInput): GoalDetailView {
    return this.blueprints.updateBlueprint(goalId, expectedVersion, input);
  }

  approveAndStart(goalId: string, expectedVersion: number, options: { asyncDispatch?: boolean } = {}): Promise<GoalDetailView> {
    return this.blueprints.approveAndStart(goalId, expectedVersion, options);
  }

  // ---- Bidirectional Workbench & Scheduler hooks ----
  onTaskRunQueued(taskId: string, runId: string, meta: { kind: 'fork' | 'resume' | 'experiment' | 'retry'; groupId?: string }): void {
    this.recovery.onTaskRunQueued(taskId, runId, meta);
  }

  onTaskAccepted(taskId: string, runId: string): void {
    this.recovery.onTaskAccepted(taskId, runId);
  }

  onRunSettled(runId: string): void {
    this.reducer.notifyRunSettled(runId);
    const row = this.core.storage.db.prepare(`
      SELECT n.id AS node_id, n.goal_id, g.state AS goal_state
      FROM task_runs r
      JOIN goal_nodes n ON n.task_id = r.task_id
      JOIN goals g ON g.id = n.goal_id
      WHERE r.id = ?
      LIMIT 1
    `).get(runId) as { node_id: string; goal_id: string; goal_state: string } | undefined;
    if (!row) return;
    if (row.goal_state === 'halted_budget') {
      // Preserve abort/timeout checkpoint tree_sha & partial summary captured asynchronously after budget halt.
      const settled = this.core.storage.db
        .prepare('SELECT result_tree_sha, summary FROM task_runs WHERE id = ?')
        .get(runId) as { result_tree_sha: string | null; summary: string | null } | undefined;
      if (settled && (settled.result_tree_sha || settled.summary)) {
        const goal = this.getGoal(row.goal_id);
        this.core.storage.transaction(() => {
          this.core.storage.db.prepare(`
            UPDATE goal_nodes
            SET result_tree_sha = COALESCE(result_tree_sha, ?),
                artifact_text = COALESCE(NULLIF(artifact_text, ''), ?)
            WHERE id = ?
          `).run(settled.result_tree_sha, settled.summary, row.node_id);
          const refreshedNodes = readGoalNodes(this.core, row.goal_id);
          const attempts = readGoalMergeAttempts(this.core, row.goal_id);
          const budget = parseBudget(goal.budget_json, this.maxConcurrentRuns);
          const handoff = collectGoalStopHandoff(this.core, goal, refreshedNodes, attempts, budget, this.now());
          const summaryMd = buildSummaryMarkdown(goal, refreshedNodes, attempts, undefined, handoff);
          this.core.storage.db.prepare('UPDATE goals SET summary_markdown = ? WHERE id = ?').run(summaryMd, row.goal_id);
        });
      }
      return;
    }
    void this.advanceGoal(row.goal_id).catch(() => {});
  }

  advanceActiveGoals(): void {
    const rows = this.core.storage.db
      .prepare("SELECT id FROM goals WHERE state = 'running' ORDER BY created_at ASC")
      .all() as Array<{ id: string }>;
    for (const r of rows) void this.advanceGoal(r.id).catch(() => {});
  }

  async advanceGoal(goalId: string): Promise<void> {
    const existing = this.advancingGoals.get(goalId);
    if (existing) {
      this.pendingReAdvance.add(goalId);
      return existing;
    }
    const runner = (async () => {
      try {
        do {
          this.pendingReAdvance.delete(goalId);
          await this.advanceGoalPass(goalId);
        } while (this.pendingReAdvance.has(goalId));
      } finally {
        this.advancingGoals.delete(goalId);
      }
    })();
    this.advancingGoals.set(goalId, runner);
    return runner;
  }

  private async advanceGoalPass(goalId: string): Promise<void> {
    const goal = this.getGoal(goalId);
    if (goal.state !== 'running') return;
    const budget = parseBudget(goal.budget_json, this.maxConcurrentRuns);
    const nowTs = this.now();

    const project = this.core.projects.get(goal.project_id);
    const nodes = readGoalNodes(this.core, goalId);
    const edges = readGoalEdges(this.core, goalId);
    const retryQueue: Array<{
      nodeId: string; harnessId: string; reworkNote?: string; isRework: boolean; preferResumeRunId?: string;
    }> = [];

    for (const node of nodes) {
      if (!ACTIVE_NODE_STATES.has(node.state) || !node.latest_run_id) continue;
      let run = this.core.storage.db.prepare('SELECT * FROM task_runs WHERE id = ?').get(node.latest_run_id) as TaskRunRow | undefined;
      if (!run) continue;

      if (run.experiment_group_id) {
        const exp = this.core.storage.db
          .prepare('SELECT winning_run_id FROM experiment_groups WHERE id = ?')
          .get(run.experiment_group_id) as { winning_run_id: string | null } | undefined;
        if (exp?.winning_run_id) {
          const winner = this.core.storage.db.prepare('SELECT * FROM task_runs WHERE id = ?').get(exp.winning_run_id) as TaskRunRow | undefined;
          if (winner) {
            run = winner;
            this.core.storage.db.prepare('UPDATE goal_nodes SET latest_run_id = ? WHERE id = ?').run(winner.id, node.id);
          }
        } else {
          const activeVariant = this.core.storage.db.prepare(
            "SELECT 1 FROM task_runs WHERE experiment_group_id = ? AND state IN ('queued','starting','running','waiting_approval') LIMIT 1",
          ).get(run.experiment_group_id);
          if (activeVariant) continue;
          const summaryVariant = this.core.storage.db.prepare(
            "SELECT id, summary, result_tree_sha FROM task_runs WHERE experiment_group_id = ? AND state = 'succeeded' ORDER BY attempt_no DESC LIMIT 1",
          ).get(run.experiment_group_id) as { id: string; summary: string | null; result_tree_sha: string | null } | undefined;
          this.core.storage.db.prepare(`
            UPDATE goal_nodes
            SET state = 'blocked', failure_category = NULL,
                failure_detail = 'Fork-Run 对比实验已完成，请在工作台选择胜出 Run 或点击「确认产物继续」',
                artifact_text = COALESCE(?, artifact_text),
                result_tree_sha = COALESCE(?, result_tree_sha),
                ended_at = ?
            WHERE id = ?
          `).run(summaryVariant?.summary ?? null, summaryVariant?.result_tree_sha ?? null, nowTs, node.id);
          continue;
        }
      }

      if (['queued', 'starting', 'running', 'waiting_approval'].includes(run.state)) continue;

      const nodeChecks = JSON.parse(node.checks_json) as EvalCheckSpec[];
      let truthVerdict: TruthVerdictLevel | null = null;
      let truthFailureDetail: string | null = null;
      let checkResultsForRework: EvalCheckResult[] = [];
      let blindReviewForRework: NonNullable<ReturnType<ControlPlane['getRunTruthVerdict']>>['blindReview'] = null;
      let blindP1NeedsRework = false;

      if (run.state === 'succeeded') {
        const existingVerdict = this.core.getRunTruthVerdict(run.id);
        const targetChecks = node.output_mode === 'artifact' ? buildDefaultArtifactChecks(nodeChecks) : nodeChecks;
        if (targetChecks.length > 0 && (!existingVerdict || existingVerdict.totalChecks === 0)) {
          const checkTree = run.result_tree_sha ?? await this.core.ledger.treeShaForCommit(project.workspace_root, run.run_base);
          const diff = await this.core.getRunDiff(run.id);
          const scopeHints = JSON.parse(node.scope_hints_json) as string[];
          const results = await evaluateChecksAgainstSnapshot({
            ledger: this.core.ledger, workspaceRoot: project.workspace_root,
            runBase: run.run_base, resultTreeSha: checkTree,
            diff, checks: targetChecks, fallbackScopePaths: scopeHints, allowUnscopedPathsPass: true,
            artifactText: run.summary ?? '',
          });
          checkResultsForRework = results;
          const failed = results.filter((r) => !r.passed);
          if (failed.length > 0) {
            truthVerdict = 'red';
            truthFailureDetail = failed.map((f) => `${f.kind}: ${f.detail}`).join('; ').slice(0, 600);
          } else {
            truthVerdict = 'green';
          }
        } else if (existingVerdict) {
          truthVerdict = existingVerdict.verdict;
          checkResultsForRework = existingVerdict.results;
          blindReviewForRework = existingVerdict.blindReview;
          if (existingVerdict.verdict === 'red') {
            const failedText = existingVerdict.results.filter((r) => !r.passed).map((r) => `${r.kind}: ${r.detail}`).join('; ');
            const blindText = existingVerdict.blindReview?.status === 'failed_p0'
              ? `blind_review P0(${existingVerdict.blindReview.p0Count}): ${existingVerdict.blindReview.summary}`
              : '';
            truthFailureDetail = ([failedText, blindText].filter(Boolean).join('; ') || existingVerdict.reasons.join(', ')).slice(0, 600);
          } else if (existingVerdict.blindReview?.status === 'failed_p1') {
            const { profile } = this.core.projects.getTruthProfile(goal.project_id);
            const effBlind = mergeBlindReviewPolicy(profile.blindReview, budget.blindReview);
            const maxBlindRounds = Math.min(effBlind?.maxReviewRounds ?? 1, budget.maxReworkAttempts, 2);
            if (node.rework_count < maxBlindRounds) {
              blindP1NeedsRework = true;
              truthVerdict = 'red';
              truthFailureDetail = `blind_review P1(${existingVerdict.blindReview.p1Count}): ${existingVerdict.blindReview.summary}`.slice(0, 600);
            }
          }
        }
      }

      const auditInfo = classifyRunAudits(this.core, run.id);
      const isTimeout = isRunTimedOut(this.core, run);
      const rejectedApproval = Boolean(
        this.core.storage.db.prepare("SELECT 1 FROM approvals WHERE run_id = ? AND state IN ('rejected','expired') LIMIT 1").get(run.id),
      );
      const advisoryAuditOnly =
        run.state === 'succeeded' && auditInfo.hardDenialCount === 0 && auditInfo.advisoryAuditCount > 0 && !rejectedApproval;

      if (run.state === 'succeeded' && truthVerdict !== 'red' && auditInfo.hardDenialCount === 0 && auditInfo.advisoryAuditCount === 0) {
        this.core.storage.transaction(() => {
          this.core.storage.db.prepare(`
            UPDATE goal_nodes
            SET state = 'succeeded', failure_category = NULL, failure_detail = NULL,
                artifact_text = ?, result_tree_sha = ?, ended_at = ?
            WHERE id = ?
          `).run(run.summary ?? '', run.result_tree_sha, nowTs, node.id);
          this.core.events.emit({
            type: 'goal.node_succeeded', projectId: goal.project_id,
            taskId: node.task_id ?? undefined, runId: run.id,
            payload: { goalId, nodeId: node.id, nodeKey: node.node_key, outputMode: node.output_mode },
          });
        });
        continue;
      }

      const category = classifyNodeFailure({
        runState: run.state, errorText: run.error, truthVerdict,
        hardDenialCount: auditInfo.hardDenialCount, advisoryAuditCount: auditInfo.advisoryAuditCount,
        isTimeout, approvalRejectedOrExpired: rejectedApproval,
      });
      const advisoryPreview = advisoryAuditOnly
        ? `Run 已完整产出，但记录了 ${auditInfo.advisoryAuditCount} 条 ask 旁路审计告警（${auditInfo.details.slice(0, 3).map((d) => d.toolName ?? d.reason).join(', ')}）；确认无风险可点击「确认产物继续」`
        : null;
      const detail = (advisoryPreview ?? truthFailureDetail ?? run.error ?? `run ended in state=${run.state}`).slice(0, 600);
      const transientRetriesUsed = Math.max(0, node.attempt_count - 1 - node.rework_count);
      const decision = decideNodeFailureAction({
        criticality: node.criticality, category, advisoryAuditOnly,
        transientRetriesUsed, reworkAttemptsUsed: node.rework_count,
        budget, hasFallbackHarness: Boolean(node.fallback_harness_id),
      });

      if (decision.kind === 'retry' || decision.kind === 'rework') {
        const nextHarness = decision.useFallbackHarness && node.fallback_harness_id ? node.fallback_harness_id : node.harness_id;
        const resumability = isTimeout && nextHarness === node.harness_id
          ? inspectRunResumability(this.core, run)
          : { canResumeL1: false, canResumeL2: false };
        const preferResumeRunId = resumability.canResumeL1 || resumability.canResumeL2 ? run.id : undefined;

        this.core.storage.transaction(() => {
          this.core.storage.db.prepare(`
            UPDATE goal_nodes
            SET state = 'retrying', failure_category = ?, failure_detail = ?,
                artifact_text = COALESCE(?, artifact_text), result_tree_sha = COALESCE(?, result_tree_sha)
            WHERE id = ?
          `).run(category, detail, run.summary, run.result_tree_sha, node.id);
          this.core.events.emit({
            type: 'goal.node_retrying', projectId: goal.project_id, runId: run.id,
            payload: {
              goalId, nodeId: node.id, nodeKey: node.node_key, category,
              action: preferResumeRunId ? 'resume' : decision.kind, harnessId: nextHarness, reason: decision.reason,
            },
          });
        });
        const safeDetail = sanitizeErrorForAgent(detail, 360);
        const reworkNote = decision.kind === 'rework'
          ? await buildGroundedReworkNote({
              headline: blindP1NeedsRework
                ? 'Previous attempt hit Tier 2 blind review P1 finding(s). Address findings directly.'
                : 'Previous attempt failed independent truth checks or blind review. Fix defects directly.',
              failureDetail: safeDetail,
              checkResults: checkResultsForRework,
              blindReview: blindReviewForRework,
              ledger: this.core.ledger,
              workspaceRoot: project.workspace_root,
              treeSha: run.result_tree_sha ?? goal.base_sha,
              priorDraft: node.output_mode === 'artifact' ? run.summary : null,
            })
          : preferResumeRunId
            ? `Previous attempt timed out (${safeDetail}). Resume from captured progress and finish the remaining work without repeating completed steps.`
            : `Previous attempt failed with transient error (${safeDetail}). Complete the sub-goal cleanly.`;
        retryQueue.push({
          nodeId: node.id, harnessId: nextHarness, isRework: decision.kind === 'rework', preferResumeRunId,
          reworkNote,
        });
        continue;
      }

      if (decision.kind === 'terminal') {
        this.core.storage.transaction(() => {
          this.core.storage.db.prepare(`
            UPDATE goal_nodes
            SET state = ?, failure_category = ?, failure_detail = ?,
                artifact_text = COALESCE(?, artifact_text), result_tree_sha = COALESCE(?, result_tree_sha), ended_at = ?
            WHERE id = ?
          `).run(decision.nextNodeState, category, detail, run.summary, run.result_tree_sha, nowTs, node.id);

          if (decision.blockDownstream) {
            for (const dsId of collectDownstreamIds(node.id, edges)) {
              this.core.storage.db.prepare(`
                UPDATE goal_nodes SET state = 'blocked', failure_detail = COALESCE(failure_detail, ?), ended_at = ?
                WHERE id = ? AND state IN ('pending', 'ready')
              `).run(`Blocked by upstream node "${node.node_key}" (${decision.nextNodeState})`, nowTs, dsId);
            }
          }
          if (decision.pauseGoalDispatch) {
            this.core.storage.db.prepare('UPDATE goals SET dispatch_paused = 1 WHERE id = ?').run(goalId);
          }
          this.core.events.emit({
            type: decision.nextNodeState === 'degraded' ? 'goal.node_degraded' : 'goal.node_failed',
            projectId: goal.project_id, taskId: node.task_id ?? undefined, runId: run.id,
            payload: {
              goalId, nodeId: node.id, nodeKey: node.node_key, criticality: node.criticality,
              category, state: decision.nextNodeState, reason: decision.reason, detail, notifyLevel: decision.notifyLevel,
            },
          });
        });

        if (decision.haltGoal) {
          this.haltGoalForBudget(goalId, `Halted by ${node.node_key}: ${detail}`);
          return;
        }
      }
    }

    // Table 10-1 protection: if all nodes are already deliverable (`succeeded`/`degraded`/`skipped`),
    // finalize immediately with zero extra LLM calls BEFORE checking budget exhaustion!
    // Conversely, if any node failed/blocked while budget is exhausted (e.g. `maxTransientRetries: 0`),
    // report `halted_budget` instead of masking it as `partial_failed`.
    const postSyncGoal = this.getGoal(goalId);
    if (postSyncGoal.state !== 'running') return;
    const postSyncNodes = readGoalNodes(this.core, goalId);
    const budgetStatus = computeGoalBudgetStatus(this.core, postSyncGoal, budget, nowTs);
    const allDeliverable = postSyncNodes.every(
      (n) => n.state === 'succeeded' || n.state === 'degraded' || n.state === 'skipped',
    );
    if (allDeliverable) {
      await this.finalizeGoalPass(goalId, postSyncNodes, { budgetExhausted: budgetStatus.exhausted });
      return;
    }
    if (budgetStatus.exhausted) {
      this.haltGoalForBudget(goalId, budgetStatus.reason ?? 'Goal budget exhausted');
      return;
    }

    for (const item of retryQueue) {
      const freshGoal = this.getGoal(goalId);
      if (freshGoal.state !== 'running' || freshGoal.dispatch_paused === 1) break;
      if (item.preferResumeRunId) {
        try {
          await this.core.resumeInterruptedRun(item.preferResumeRunId, item.reworkNote, { allowFailedWithProgress: true });
          continue;
        } catch {
          // Fall back to fresh baseline run under the SAME persistent task_id
        }
      }
      await this.dispatchNodeExecution(freshGoal, item.nodeId, {
        harnessIdOverride: item.harnessId, extraNote: item.reworkNote, isRework: item.isRework,
      });
    }

    const freshGoal = this.getGoal(goalId);
    if (freshGoal.state !== 'running') return;
    const latestNodes = readGoalNodes(this.core, goalId);
    const activeCount = latestNodes.filter((n) => ACTIVE_NODE_STATES.has(n.state)).length;
    if (freshGoal.dispatch_paused === 0 && activeCount < budget.goalMaxSlots) {
      const readyIds = computeReadyNodeIds(latestNodes, edges);
      for (const nodeId of readyIds.slice(0, budget.goalMaxSlots - activeCount)) {
        await this.dispatchNodeExecution(freshGoal, nodeId);
      }
    }

    const finalNodes = readGoalNodes(this.core, goalId);
    const stillActive = finalNodes.some((n) => ACTIVE_NODE_STATES.has(n.state));
    if (finalNodes.every((n) => isNodeTerminal(n.state)) || (freshGoal.dispatch_paused === 1 && !stillActive)) {
      await this.finalizeGoalPass(goalId, finalNodes);
    }
  }

  private async dispatchNodeExecution(
    goal: GoalRow,
    nodeId: string,
    options: { harnessIdOverride?: string; extraNote?: string; isRework?: boolean } = {},
  ): Promise<void> {
    const allNodes = readGoalNodes(this.core, goal.id);
    const edges = readGoalEdges(this.core, goal.id);
    const node = allNodes.find((n) => n.id === nodeId);
    if (!node) return;

    const harnessId = options.harnessIdOverride ?? node.harness_id;
    const harness = this.core.harnesses.current(harnessId);
    const instruction = await buildNodeInstruction(this.core, goal, node, allNodes, edges, harness, options.extraNote);
    const scopeHints = JSON.parse(node.scope_hints_json) as string[];
    const isProposalArtifact = harness.adapterKind === 'proposal' && node.output_mode === 'artifact';
    const acceptanceKind = isProposalArtifact
      ? 'evidence-review'
      : harness.adapterKind === 'proposal'
        ? 'byte-review'
        : node.acceptance_kind;
    const needsFiles = !isProposalArtifact && (harness.adapterKind === 'proposal' || acceptanceKind === 'byte-review');
    const paths = scopeHints.length > 0 ? scopeHints : (needsFiles ? ['README.md'] : []);

    const existingRunCount = node.task_id
      ? Number((this.core.storage.db.prepare('SELECT COUNT(*) AS c FROM task_runs WHERE task_id = ?').get(node.task_id) as { c: number }).c)
      : 0;
    // Non-refundable attempt accounting: failed/interrupted/crashed attempts always consume quota.
    const nextAttempt = Math.max(node.attempt_count, existingRunCount) + 1;
    const nextRework = node.rework_count + (options.isRework ? 1 : 0);

    const submitted = node.task_id
      ? await this.core.appendRunToTask(node.task_id, {
          harnessId, instruction,
          agentId: node.agent_id ?? undefined, agentVersion: node.agent_version ?? undefined,
          parentRunId: node.latest_run_id, acceptanceKind, paths, baseSha: goal.base_sha,
        })
      : await this.core.submitTask(
          {
            projectId: goal.project_id,
            title: `[${goal.title.slice(0, 40)} · ${node.node_key}] ${node.title}`,
            description: instruction, acceptance: node.deliverable || node.title,
            acceptanceKind, paths, harnessId,
            agentId: node.agent_id ?? undefined, agentVersion: node.agent_version ?? undefined,
            approvalBaseOverride: goal.base_sha, runBaseOverride: goal.base_sha,
          },
          `goal-${goal.id.slice(0, 8)}-${node.node_key}-a${nextAttempt}-${randomUUID().slice(0, 6)}`,
        );

    const ts = this.now();
    this.core.storage.transaction(() => {
      this.core.storage.db.prepare(`
        UPDATE goal_nodes
        SET task_id = ?, latest_run_id = ?, harness_id = ?, state = 'running',
            attempt_count = ?, rework_count = ?, failure_category = NULL, failure_detail = NULL,
            started_at = COALESCE(started_at, ?), ended_at = NULL
        WHERE id = ?
      `).run(submitted.taskId, submitted.runId, harnessId, nextAttempt, nextRework, ts, node.id);
      this.core.events.emit({
        type: 'goal.node_dispatched', projectId: goal.project_id,
        taskId: submitted.taskId, runId: submitted.runId,
        payload: { goalId: goal.id, nodeId: node.id, nodeKey: node.node_key, attempt: nextAttempt, harnessId },
      });
    });
  }

  private async finalizeGoalPass(
    goalId: string,
    nodes: readonly GoalNodeRow[],
    options: { budgetExhausted?: boolean } = {},
  ): Promise<void> {
    const goal = this.getGoal(goalId);
    if (goal.state !== 'running') return;
    const hasCriticalFailure = nodes.some(
      (n) => (n.state === 'failed' || n.state === 'blocked_safety' || n.state === 'blocked') && n.criticality === 'critical',
    );
    const allCompletedOrSkipped = nodes.every(
      (n) => n.state === 'succeeded' || n.state === 'degraded' || n.state === 'skipped',
    );
    if (hasCriticalFailure || (goal.dispatch_paused === 1 && !allCompletedOrSkipped)) {
      const attempts = readGoalMergeAttempts(this.core, goalId);
      const budget = parseBudget(goal.budget_json, this.maxConcurrentRuns);
      const parkedGoal: GoalRow = { ...goal, state: 'partial_failed', verdict: 'red' };
      const handoff = collectGoalStopHandoff(this.core, parkedGoal, nodes, attempts, budget, this.now());
      const summaryMd = buildSummaryMarkdown(parkedGoal, nodes, attempts, undefined, handoff);
      const failedKeys = nodes
        .filter((n) => n.state === 'failed' || n.state === 'blocked_safety' || n.state === 'blocked')
        .map((n) => `${n.node_key}(${n.failure_category ?? n.state})`);
      this.core.storage.transaction(() => {
        this.core.storage.db.prepare(
          "UPDATE goals SET state = 'partial_failed', summary_markdown = ?, verdict = 'red', ended_at = ?, version = version + 1 WHERE id = ? AND state = 'running'",
        ).run(summaryMd, this.now(), goalId);
        this.core.events.emit({
          type: 'goal.partial_failed', projectId: goal.project_id,
          payload: {
            goalId, state: 'partial_failed', verdict: 'red', failedNodes: failedKeys,
            succeeded: nodes.filter((n) => n.state === 'succeeded').length, total: nodes.length,
          },
        });
      });
      return;
    }

    if (nodes.some((n) => n.state === 'succeeded' && n.output_mode === 'workspace' && Boolean(n.result_tree_sha))) {
      await this.reducer.runReducePass(goalId, {
        ...(options.budgetExhausted ? { skipAiResolve: true } : {}),
      });
      return;
    }

    const { profile } = this.core.projects.getTruthProfile(goal.project_id);
    const hasDegraded = nodes.some((n) => n.state === 'degraded' || n.state === 'blocked_safety');
    const hasSkippedCritical = nodes.some((n) => n.state === 'skipped' && n.criticality === 'critical');
    const totalTruth = await evaluateNonWorkspaceGoalTruth(this.core, this.now, goal, nodes, {
      skipBlindReview: Boolean(options.budgetExhausted),
    });
    const nextVerdict: TruthVerdictLevel = totalTruth.verdict === 'red'
      ? 'red'
      : totalTruth.verdict === 'amber' || hasDegraded || hasSkippedCritical
        ? 'amber'
        : 'green';
    insertMergeAttempt(this.core, this.now, goalId, 'deterministic', 'succeeded', [], totalTruth.treeSha, {
      phase: 'total_truth', mergedNodeIds: [], mergedNodeKeys: [], excludedNodeIds: [],
      writeEnforcement: totalTruth.writeEnforcement, totalTruth,
      message: `Artifact/non-workspace Goal truth gate: ${nextVerdict} (${totalTruth.passedChecks}/${totalTruth.totalChecks}) · ${totalTruth.reasons.join(', ')}`,
    });
    const summaryMd = buildSummaryMarkdown({ ...goal, state: 'review_required', verdict: nextVerdict }, nodes, readGoalMergeAttempts(this.core, goalId), totalTruth);

    this.core.storage.transaction(() => {
      this.core.storage.db.prepare(
        "UPDATE goals SET state = 'review_required', summary_markdown = ?, verdict = ?, ended_at = ?, version = version + 1 WHERE id = ? AND state = 'running'",
      ).run(summaryMd, nextVerdict, this.now(), goalId);
      this.core.events.emit({
        type: 'goal.review_required', projectId: goal.project_id,
        payload: {
          goalId, state: 'review_required', verdict: nextVerdict,
          verdictDigest: totalTruth.verdictDigest ?? null,
          truthPassed: totalTruth.passedChecks, truthTotal: totalTruth.totalChecks,
          truthReasons: totalTruth.reasons,
          notifySuppressed: nextVerdict === 'green' && profile.notifyMode === 'exception_only',
          succeeded: nodes.filter((n) => n.state === 'succeeded').length, total: nodes.length,
          changedFilesCount: 0, aiRounds: 0,
        },
      });
    });
  }

  private haltGoalForBudget(goalId: string, reason: string): void {
    const goal = this.getGoal(goalId);
    const nodes = readGoalNodes(this.core, goalId);
    const ts = this.now();
    const toAbort: string[] = [];

    this.core.storage.transaction(() => {
      for (const n of nodes) {
        if (ACTIVE_NODE_STATES.has(n.state) && n.latest_run_id) {
          if (this.core.cancelRunInTx(n.latest_run_id, ts, 'goal:budget_halt') === 'aborting') toAbort.push(n.latest_run_id);
          const runSnap = this.core.storage.db
            .prepare('SELECT result_tree_sha, summary FROM task_runs WHERE id = ?')
            .get(n.latest_run_id) as { result_tree_sha: string | null; summary: string | null } | undefined;
          const ckptSnap = this.core.storage.db
            .prepare("SELECT tree_sha FROM task_run_events WHERE run_id = ? AND kind = 'checkpoint' AND tree_sha IS NOT NULL ORDER BY seq DESC LIMIT 1")
            .get(n.latest_run_id) as { tree_sha: string } | undefined;
          const preservedTree = n.result_tree_sha ?? runSnap?.result_tree_sha ?? ckptSnap?.tree_sha ?? null;
          this.core.storage.db.prepare(`
            UPDATE goal_nodes
            SET state = 'failed',
                failure_category = 'budget_or_cancelled',
                failure_detail = ?,
                result_tree_sha = COALESCE(result_tree_sha, ?),
                artifact_text = COALESCE(NULLIF(artifact_text, ''), ?),
                ended_at = ?
            WHERE id = ?
          `).run(reason, preservedTree, runSnap?.summary ?? null, ts, n.id);
        } else if (n.state === 'pending' || n.state === 'ready') {
          this.core.storage.db.prepare(
            "UPDATE goal_nodes SET state = 'blocked', failure_category = 'budget_or_cancelled', failure_detail = ?, ended_at = ? WHERE id = ?",
          ).run(reason, ts, n.id);
        }
      }
      const haltedNodes = readGoalNodes(this.core, goalId);
      const attempts = readGoalMergeAttempts(this.core, goalId);
      const budget = parseBudget(goal.budget_json, this.maxConcurrentRuns);
      const haltedGoal: GoalRow = { ...goal, state: 'halted_budget', error: reason, verdict: 'red', dispatch_paused: 1, ended_at: ts };
      const handoff = collectGoalStopHandoff(this.core, haltedGoal, haltedNodes, attempts, budget, ts);
      const summaryMd = buildSummaryMarkdown(haltedGoal, haltedNodes, attempts, undefined, handoff);
      this.core.storage.db.prepare(
        "UPDATE goals SET state = 'halted_budget', error = ?, summary_markdown = ?, verdict = 'red', dispatch_paused = 1, ended_at = ?, version = version + 1 WHERE id = ?",
      ).run(reason, summaryMd, ts, goalId);
      this.core.events.emit({ type: 'goal.halted_budget', projectId: goal.project_id, payload: { goalId, reason } });
    });
    if (toAbort.length > 0) this.core.abortActiveRunHandles(toAbort);
  }

  // ---- 6-in-1 Node Recovery delegates ----
  retryNode(goalId: string, nodeId: string, options: { harnessId?: string; instruction?: string } = {}) {
    return this.recovery.retryNode(goalId, nodeId, options);
  }
  confirmNodeArtifact(goalId: string, nodeId: string, options: { runId?: string; artifactText?: string; markAs?: 'succeeded' | 'degraded'; decidedBy?: string; feedbackTag?: string; adjudication?: AdjudicationInput } = {}) {
    return this.recovery.confirmNodeArtifact(goalId, nodeId, options);
  }
  resumeNode(goalId: string, nodeId: string, options: { runId?: string; instruction?: string } = {}) {
    return this.recovery.resumeNode(goalId, nodeId, options);
  }
  forkNodeFromCheckpoint(goalId: string, nodeId: string, options: { runId?: string; ckptSeq?: number; harnessId?: string; instruction?: string } = {}) {
    return this.recovery.forkNodeFromCheckpoint(goalId, nodeId, options);
  }
  startNodeExperiment(goalId: string, nodeId: string, options: { variants: ForkVariantInput[]; maxSlots?: number; createdBy?: string }) {
    return this.recovery.startNodeExperiment(goalId, nodeId, options);
  }
  skipNode(goalId: string, nodeId: string) {
    return this.recovery.skipNode(goalId, nodeId);
  }

  // ---- v1.2-a Reduce & Delivery delegates ----
  reduceGoal(goalId: string, options: GoalReduceOptions = {}) {
    return this.reducer.runReducePass(goalId, { ...options, manual: true });
  }
  fixGoalTruth(goalId: string, options: GoalFixTruthOptions = {}) {
    return this.reducer.fixGoalTruthWithAgent(goalId, options);
  }
  verifyGoalTruth(goalId: string) {
    return this.reducer.verifyGoalTruth(goalId);
  }
  getGoalDiff(goalId: string) {
    return this.reducer.getGoalDiff(goalId);
  }
  exportGoalPatch(goalId: string) {
    return this.reducer.exportGoalPatch(goalId);
  }
  applyGoalToBranch(
    goalId: string,
    branchName?: string,
    options?: { decidedBy?: string; allowPolicyOverride?: boolean; overrideReason?: string },
  ) {
    return this.reducer.applyGoalToBranch(goalId, branchName, options);
  }

  stopGoal(goalId: string): GoalDetailView {
    const goal = this.getGoal(goalId);
    if (['completed', 'cancelled'].includes(goal.state)) return this.getGoalDetail(goalId);
    const nodes = readGoalNodes(this.core, goalId);
    const activeAttempts = this.core.storage.db
      .prepare("SELECT id, resolver_run_id FROM goal_merge_attempts WHERE goal_id = ? AND state = 'running'")
      .all(goalId) as Array<{ id: string; resolver_run_id: string | null }>;
    const ts = this.now();
    const toAbort: string[] = [];

    this.reducer.abortActiveProposal(goalId);

    this.core.storage.transaction(() => {
      for (const n of nodes) {
        if (ACTIVE_NODE_STATES.has(n.state) && n.latest_run_id) {
          if (this.core.cancelRunInTx(n.latest_run_id, ts, 'goal:stop') === 'aborting') toAbort.push(n.latest_run_id);
          this.core.storage.db.prepare(
            "UPDATE goal_nodes SET state = 'failed', failure_category = 'budget_or_cancelled', failure_detail = 'Stopped by owner', ended_at = ? WHERE id = ?",
          ).run(ts, n.id);
        } else if (n.state === 'pending' || n.state === 'ready') {
          this.core.storage.db.prepare(
            "UPDATE goal_nodes SET state = 'skipped', failure_detail = 'Goal cancelled', ended_at = ? WHERE id = ?",
          ).run(ts, n.id);
        }
      }
      for (const att of activeAttempts) {
        if (att.resolver_run_id && this.core.cancelRunInTx(att.resolver_run_id, ts, 'goal:stop') === 'aborting') {
          toAbort.push(att.resolver_run_id);
        }
        this.core.storage.db.prepare(
          "UPDATE goal_merge_attempts SET state = 'failed', interrupted = 1, ended_at = ?, duration_ms = NULL WHERE id = ? AND state = 'running'",
        ).run(ts, att.id);
      }
      this.core.storage.db.prepare(
        "UPDATE goals SET state = 'cancelled', dispatch_paused = 1, ended_at = ?, version = version + 1 WHERE id = ?",
      ).run(ts, goalId);
      this.core.events.emit({ type: 'goal.cancelled', projectId: goal.project_id, payload: { goalId } });
    });

    if (toAbort.length > 0) this.core.abortActiveRunHandles(toAbort);
    return this.getGoalDetail(goalId);
  }

  runGoalBlindReview(goalId: string, reviewerHarnessId?: string | null) {
    return this.reducer.runGoalBlindReview(goalId, reviewerHarnessId);
  }

  recordGoalAdjudication(
    goalId: string,
    input: AdjudicationInput & { decidedBy?: string; feedbackTag?: string; action?: 'accept_goal' | 'manual_waiver' },
  ): RunAdjudicationRecord {
    const goal = this.getGoal(goalId);
    const tt = this.getGoalDetail(goalId).totalTruth;
    const targetVerdict = goal.verdict ?? tt?.verdict ?? 'unverified';
    const targetVerdictDigest = tt?.verdictDigest
      ?? canonicalDigest({ goalId: goal.id, treeSha: goal.merged_tree_sha, verdict: targetVerdict });
    return this.core.storage.transaction(() => insertAdjudicationInTx(this.core.storage, this.core.events, this.now, {
      projectId: goal.project_id, targetKind: 'goal', goalId: goal.id,
      targetVerdict, targetVerdictDigest, action: input.action ?? 'manual_waiver',
      category: input.category ?? defaultAdjudicationCategory(tt?.reasons ?? []),
      dispositions: input.dispositions ?? [], knownLimits: input.knownLimits ?? '',
      rationale: input.rationale ?? '', feedbackTag: input.feedbackTag ?? null, decidedBy: input.decidedBy ?? 'owner',
    }));
  }

  /**
   * Decision #6 (v1.2-a) + v2.0-b Non-Destructive Adjudication: cascades child completion and
   * appends an immutable `run_adjudications` receipt for `amber`/`red` Goals without mutating verdicts.
   */
  acceptGoal(
    goalId: string,
    decidedBy = 'owner',
    options: {
      adjudication?: AdjudicationInput;
      feedbackTag?: string;
      allowPolicyOverride?: boolean;
      overrideReason?: string;
    } = {},
  ): GoalDetailView {
    const goal = this.getGoal(goalId);
    if (!['review_required', 'partial_failed'].includes(goal.state)) {
      throw new CoreError(409, `Cannot accept goal in state: ${goal.state}`);
    }
    const latestTruth = this.getGoalDetail(goalId).totalTruth;
    const childTargets: Array<{ taskId: string; runId: string }> = [];
    for (const n of readGoalNodes(this.core, goalId)) {
      if (n.state !== 'succeeded' || !n.task_id || !n.latest_run_id) continue;
      const taskRow = this.core.storage.db.prepare('SELECT id, state FROM tasks WHERE id = ?').get(n.task_id) as { id: string; state: string } | undefined;
      const runRow = this.core.storage.db.prepare('SELECT id, state FROM task_runs WHERE id = ?').get(n.latest_run_id) as { id: string; state: string } | undefined;
      if (taskRow?.state === 'review_required' && runRow?.state === 'succeeded') {
        childTargets.push({ taskId: taskRow.id, runId: runRow.id });
      }
    }
    const cascadedChildTasks = childTargets.length;
    this.core.storage.transaction(() => {
      const ts = this.now();
      const gateResult = goal.merged_tree_sha
        ? this.core.policies.assertDeliveryHardGuardsInTx({
            projectId: goal.project_id,
            treeSha: goal.merged_tree_sha,
            deliveredAt: ts,
            targetKind: 'goal',
            goalId: goal.id,
            actor: decidedBy,
            allowPolicyOverride: options.allowPolicyOverride,
            overrideReason: options.overrideReason,
          })
        : { checkedCount: 0, overriddenRuleIds: [] as string[] };
      const hasPolicyOverride = gateResult.overriddenRuleIds.length > 0;
      if (goal.verdict === 'amber' || goal.verdict === 'red' || options.adjudication || hasPolicyOverride) {
        const targetVerdict = goal.verdict ?? latestTruth?.verdict ?? 'unverified';
        const targetVerdictDigest = latestTruth?.verdictDigest
          ?? canonicalDigest({ goalId: goal.id, treeSha: goal.merged_tree_sha, verdict: targetVerdict });
        const overrideSuffix = hasPolicyOverride
          ? `[policy_override: ${gateResult.overriddenRuleIds.length} P1 rule(s)] ${(options.overrideReason ?? '').trim()}`
          : '';
        const combinedRationale = [options.adjudication?.rationale ?? '', overrideSuffix].filter(Boolean).join(' ').trim();
        insertAdjudicationInTx(this.core.storage, this.core.events, this.now, {
          projectId: goal.project_id, targetKind: 'goal', goalId: goal.id,
          targetVerdict, targetVerdictDigest, action: 'accept_goal',
          category: options.adjudication?.category ?? defaultAdjudicationCategory(latestTruth?.reasons ?? []),
          dispositions: options.adjudication?.dispositions ?? [],
          knownLimits: options.adjudication?.knownLimits ?? '',
          rationale: combinedRationale,
          feedbackTag: options.feedbackTag ?? null, decidedBy,
        });
      }
      this.core.storage.db.prepare(
        "UPDATE goals SET state = 'completed', ended_at = COALESCE(ended_at, ?), version = version + 1 WHERE id = ?",
      ).run(ts, goalId);
      this.core.events.emit({
        type: 'goal.completed', projectId: goal.project_id,
        payload: { goalId, decidedBy, verdict: goal.verdict, cascadedChildTasks },
      });
    });
    for (const ct of childTargets) {
      this.core.acceptDelivery(ct.taskId, ct.runId, decidedBy, undefined, {
        suppressNotify: true,
        skipGoalSync: true,
        skipAdjudication: true,
        skipPolicyGate: true,
      });
    }
    return this.getGoalDetail(goalId);
  }

  listGoals(projectId?: string): GoalListItem[] {
    return queryGoalList(this.core, this.maxConcurrentRuns, projectId);
  }

  getGoalDetail(goalId: string): GoalDetailView {
    return queryGoalDetail(this.core, this.maxConcurrentRuns, this.now, goalId);
  }

  getFullSummaryMarkdown(goalId: string): { filename: string; markdown: string } {
    return buildFullSummaryExport(this.core, goalId, this.maxConcurrentRuns, this.now);
  }

  async waitForGoalSettled(goalId: string, timeoutMs = 30_000): Promise<GoalDetailView> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.getGoal(goalId).state === 'running') await this.advanceGoal(goalId);
      const g = this.getGoal(goalId);
      if (g.state !== 'running' && g.state !== 'reducing') return this.getGoalDetail(goalId);
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for goal ${goalId} to settle`);
  }
}
