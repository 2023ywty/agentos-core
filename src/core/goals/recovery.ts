import { randomUUID } from 'node:crypto';
import { canonicalDigest } from '../../domain/canonical-json.js';
import { CoreError } from '../../domain/errors.js';
import type { AdjudicationInput, GoalNodeRow, GoalRow, TaskRunRow } from '../../domain/types.js';
import type { ControlPlane, ForkVariantInput } from '../control-plane.js';
import { defaultAdjudicationCategory, insertAdjudicationInTx } from '../truth-service.js';
import { isNodeTerminal } from './dag.js';
import { collectGoalStopHandoff, computeGoalBudgetStatus } from './handoff.js';
import {
  ACTIVE_NODE_STATES,
  RECOVERABLE_GOAL_STATES,
  parseBudget,
  readGoalEdges,
  readGoalMergeAttempts,
  readGoalNodes,
  readGoalOrThrow,
  type GoalDetailView,
} from './shared.js';
import { buildNodeInstruction, buildSummaryMarkdown } from './summary.js';

export interface GoalRecoveryDeps {
  core: ControlPlane;
  maxConcurrentRuns: number;
  now: () => number;
  getGoalDetail: (goalId: string) => GoalDetailView;
  advanceGoal: (goalId: string) => Promise<void>;
  dispatchNodeExecution: (
    goal: GoalRow,
    nodeId: string,
    options?: { harnessIdOverride?: string; extraNote?: string; isRework?: boolean },
  ) => Promise<void>;
}

/**
 * Unblocks `blocked` nodes ONLY when no transitive `critical` upstream ancestor remains failed / blocked_safety.
 */
export function reconcileBlockedDownstreamInTx(core: ControlPlane, goalId: string): void {
  const nodes = readGoalNodes(core, goalId);
  const edges = readGoalEdges(core, goalId);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const incoming = new Map<string, string[]>();
  for (const e of edges) {
    const arr = incoming.get(e.to_node_id) ?? [];
    arr.push(e.from_node_id);
    incoming.set(e.to_node_id, arr);
  }
  const hasHardFailedCriticalAncestor = (startId: string): boolean => {
    const visited = new Set<string>();
    const stack = [...(incoming.get(startId) ?? [])];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      const up = byId.get(cur);
      if (!up) continue;
      if (up.criticality === 'critical' && (up.state === 'failed' || up.state === 'blocked_safety')) {
        return true;
      }
      for (const p of incoming.get(cur) ?? []) {
        if (!visited.has(p)) stack.push(p);
      }
    }
    return false;
  };

  for (const n of nodes) {
    if (n.state !== 'blocked') continue;
    // Do not erase explicit Fork-Run winner-wait state
    if ((n.failure_detail ?? '').includes('Fork-Run')) continue;
    if (!hasHardFailedCriticalAncestor(n.id)) {
      core.storage.db.prepare(`
        UPDATE goal_nodes
        SET state = 'pending', failure_detail = NULL, ended_at = NULL
        WHERE id = ? AND state = 'blocked'
      `).run(n.id);
    }
  }
}

export function hasActiveCriticalSafetyBlock(core: ControlPlane, goalId: string): boolean {
  const row = core.storage.db.prepare(`
    SELECT 1 FROM goal_nodes
    WHERE goal_id = ? AND criticality = 'critical' AND state = 'blocked_safety'
    LIMIT 1
  `).get(goalId);
  return Boolean(row);
}

/**
 * Owns the 6-in-1 node recovery toolbox (`retry`, `confirm`, `resume`, `fork`, `experiment`, `skip`)
 * and bidirectional Workbench live sync hooks (`onTaskRunQueued`, `onTaskAccepted`).
 * Extracted from `service.ts` to keep `src/core/goals/` modular and acyclic.
 */
export class GoalRecoveryCoordinator {
  constructor(private readonly deps: GoalRecoveryDeps) {}

  private assertBudgetAllowsDispatch(goal: GoalRow, actionLabel: string): void {
    const budget = parseBudget(goal.budget_json, this.deps.maxConcurrentRuns);
    const status = computeGoalBudgetStatus(this.deps.core, goal, budget, this.deps.now());
    if (goal.state === 'halted_budget' || status.exhausted) {
      throw new CoreError(
        409,
        `Goal budget is exhausted; cannot ${actionLabel} directly (${status.reason ?? goal.error ?? 'budget limit reached'}). Verify/confirm preserved checkpoints, export summary, or create a new Goal with a higher budget.`,
      );
    }
  }

  private latestCheckpointTreeForRun(runId: string): string | null {
    const row = this.deps.core.storage.db.prepare(
      "SELECT tree_sha FROM task_run_events WHERE run_id = ? AND kind = 'checkpoint' AND tree_sha IS NOT NULL ORDER BY seq DESC LIMIT 1",
    ).get(runId) as { tree_sha: string } | undefined;
    return row?.tree_sha ?? null;
  }

  private assertRecoverableNode(goalId: string, nodeId: string): { goal: GoalRow; node: GoalNodeRow } {
    const goal = readGoalOrThrow(this.deps.core, goalId);
    if (!RECOVERABLE_GOAL_STATES.has(goal.state)) {
      throw new CoreError(409, `Cannot perform node recovery when goal is in state: ${goal.state}`);
    }
    const node = readGoalNodes(this.deps.core, goalId).find((n) => n.id === nodeId);
    if (!node) throw new CoreError(404, `Goal node not found: ${nodeId}`);
    if (ACTIVE_NODE_STATES.has(node.state)) {
      throw new CoreError(409, `Node "${node.node_key}" is already active`);
    }
    return { goal, node };
  }

  /**
   * Called by ControlPlane whenever a new Run is queued under a Task (from Workbench or GoalTeamService):
   * keeps `goal_nodes` bound to the new run and automatically wakes parked goals.
   */
  onTaskRunQueued(
    taskId: string,
    runId: string,
    meta: { kind: 'fork' | 'resume' | 'experiment' | 'retry'; groupId?: string },
  ): void {
    const { core, now } = this.deps;
    const node = core.storage.db
      .prepare('SELECT * FROM goal_nodes WHERE task_id = ? LIMIT 1')
      .get(taskId) as GoalNodeRow | undefined;
    if (!node) return;
    const goal = core.storage.db
      .prepare('SELECT * FROM goals WHERE id = ?')
      .get(node.goal_id) as GoalRow | undefined;
    if (!goal || ['completed', 'cancelled', 'drafting', 'awaiting_approval', 'reducing'].includes(goal.state)) return;
    const budget = parseBudget(goal.budget_json, this.deps.maxConcurrentRuns);
    const budgetStatus = computeGoalBudgetStatus(core, goal, budget, now());
    const run = core.storage.db
      .prepare('SELECT attempt_no, harness_id FROM task_runs WHERE id = ?')
      .get(runId) as { attempt_no: number; harness_id: string } | undefined;
    if (!run) return;

    const ts = now();
    core.storage.transaction(() => {
      const actualRuns = Number((core.storage.db
        .prepare('SELECT COUNT(*) AS c FROM task_runs WHERE task_id = ?')
        .get(taskId) as { c: number }).c);
      // Non-refundable attempt accounting: failed/crashed attempts always stay counted.
      const nextAttempt = Math.max(node.attempt_count, Number(run.attempt_no), actualRuns);
      core.storage.db.prepare(`
        UPDATE goal_nodes
        SET latest_run_id = ?,
            harness_id = ?,
            state = 'running',
            attempt_count = ?,
            failure_category = NULL,
            failure_detail = NULL,
            started_at = COALESCE(started_at, ?),
            ended_at = NULL
        WHERE id = ?
      `).run(runId, run.harness_id, nextAttempt, ts, node.id);

      if (goal.state === 'halted_budget' && budgetStatus.exhausted) {
        return;
      }

      reconcileBlockedDownstreamInTx(core, goal.id);

      const keepPaused = hasActiveCriticalSafetyBlock(core, goal.id) ? 1 : 0;
      core.storage.db.prepare(`
        UPDATE goals
        SET state = 'running',
            dispatch_paused = ?,
            merged_tree_sha = NULL,
            ended_at = NULL,
            error = NULL,
            version = version + 1
        WHERE id = ?
      `).run(keepPaused, goal.id);

      core.events.emit({
        type: 'goal.node_dispatched',
        projectId: goal.project_id,
        taskId,
        runId,
        payload: {
          goalId: goal.id,
          nodeId: node.id,
          nodeKey: node.node_key,
          attempt: nextAttempt,
          harnessId: run.harness_id,
          trigger: meta.kind,
          ...(meta.groupId ? { experimentGroupId: meta.groupId } : {}),
        },
      });
    });
  }

  /**
   * Called by ControlPlane whenever a human accepts a delivery in Workbench (including choosing a Fork-Run winner):
   * syncs the winning/accepted run into `goal_nodes`, unblocks downstream, and resumes DAG progression.
   */
  onTaskAccepted(taskId: string, runId: string): void {
    const { core, now, advanceGoal } = this.deps;
    const node = core.storage.db
      .prepare('SELECT * FROM goal_nodes WHERE task_id = ? LIMIT 1')
      .get(taskId) as GoalNodeRow | undefined;
    if (!node) return;
    const goal = core.storage.db
      .prepare('SELECT * FROM goals WHERE id = ?')
      .get(node.goal_id) as GoalRow | undefined;
    if (!goal || ['completed', 'cancelled', 'drafting', 'awaiting_approval', 'reducing'].includes(goal.state)) return;
    const run = core.storage.db
      .prepare('SELECT * FROM task_runs WHERE id = ?')
      .get(runId) as TaskRunRow | undefined;
    if (!run) return;

    const ts = now();
    core.storage.transaction(() => {
      core.storage.db.prepare(`
        UPDATE goal_nodes
        SET latest_run_id = ?,
            state = 'succeeded',
            failure_category = NULL,
            failure_detail = NULL,
            artifact_text = COALESCE(?, artifact_text, ''),
            result_tree_sha = COALESCE(?, result_tree_sha),
            ended_at = ?
        WHERE id = ?
      `).run(run.id, run.summary, run.result_tree_sha, ts, node.id);

      reconcileBlockedDownstreamInTx(core, goal.id);

      const keepPaused = hasActiveCriticalSafetyBlock(core, goal.id) ? 1 : 0;
      core.storage.db.prepare(`
        UPDATE goals
        SET state = 'running',
            dispatch_paused = ?,
            merged_tree_sha = NULL,
            ended_at = NULL,
            error = NULL,
            version = version + 1
        WHERE id = ?
      `).run(keepPaused, goal.id);

      core.events.emit({
        type: 'goal.node_succeeded',
        projectId: goal.project_id,
        taskId,
        runId: run.id,
        payload: {
          goalId: goal.id,
          nodeId: node.id,
          nodeKey: node.node_key,
          outputMode: node.output_mode,
          acceptedViaWorkbench: true,
        },
      });
    });

    void advanceGoal(goal.id).catch(() => {});
  }

  /**
   * Recovery 1 — Clean retry from baseline under the SAME persistent `task_id`.
   * Iron Law: `options.instruction` is APPENDED as additional guidance — NEVER overwrites `goal_nodes.objective`!
   */
  async retryNode(
    goalId: string,
    nodeId: string,
    options: { harnessId?: string; instruction?: string } = {},
  ): Promise<GoalDetailView> {
    const { core, getGoalDetail, advanceGoal, dispatchNodeExecution } = this.deps;
    const { goal, node } = this.assertRecoverableNode(goalId, nodeId);
    this.assertBudgetAllowsDispatch(goal, 'retry node');
    const nextHarnessId = options.harnessId?.trim() || node.harness_id;
    const h = core.harnesses.current(nextHarnessId);
    if (!h.enabled) throw new CoreError(409, `Harness disabled: ${nextHarnessId}`, 'harness_scope');

    core.storage.transaction(() => {
      core.storage.db.prepare(`
        UPDATE goal_nodes
        SET harness_id = ?,
            state = 'pending',
            failure_category = NULL,
            failure_detail = NULL,
            ended_at = NULL
        WHERE id = ?
      `).run(nextHarnessId, node.id);

      reconcileBlockedDownstreamInTx(core, goalId);
      const keepPaused = hasActiveCriticalSafetyBlock(core, goalId) ? 1 : 0;
      core.storage.db.prepare(`
        UPDATE goals
        SET state = 'running',
            dispatch_paused = ?,
            merged_tree_sha = NULL,
            ended_at = NULL,
            error = NULL,
            version = version + 1
        WHERE id = ?
      `).run(keepPaused, goalId);
    });

    const extraNote = options.instruction?.trim();
    if (extraNote) {
      await dispatchNodeExecution(readGoalOrThrow(core, goalId), node.id, {
        harnessIdOverride: nextHarnessId,
        extraNote,
      });
    }
    await advanceGoal(goalId);
    return getGoalDetail(goalId);
  }

  /**
   * Recovery 2 — Confirm existing artifact / partial output and continue DAG progression.
   * Also records `acceptDelivery` when target run is `succeeded` and task is `review_required`.
   */
  async confirmNodeArtifact(
    goalId: string,
    nodeId: string,
    options: {
      runId?: string;
      artifactText?: string;
      markAs?: 'succeeded' | 'degraded';
      decidedBy?: string;
      feedbackTag?: string;
      adjudication?: AdjudicationInput;
    } = {},
  ): Promise<GoalDetailView> {
    const { core, now, getGoalDetail, advanceGoal } = this.deps;
    const { goal, node } = this.assertRecoverableNode(goalId, nodeId);
    const targetRunId = options.runId?.trim() || node.latest_run_id;
    const targetRun = targetRunId
      ? (core.storage.db.prepare('SELECT * FROM task_runs WHERE id = ?').get(targetRunId) as TaskRunRow | undefined)
      : undefined;
    if (options.runId && (!targetRun || (node.task_id && targetRun.task_id !== node.task_id))) {
      throw new CoreError(422, `Run ${options.runId} does not belong to node "${node.node_key}"`);
    }

    const resolvedText = options.artifactText !== undefined
      ? options.artifactText.trim()
      : (targetRun?.summary ?? node.artifact_text ?? '').trim();
    const resolvedTree =
      targetRun?.result_tree_sha
      ?? node.result_tree_sha
      ?? (targetRun ? this.latestCheckpointTreeForRun(targetRun.id) : null);

    if (!resolvedText && !resolvedTree) {
      throw new CoreError(
        422,
        `Node "${node.node_key}" has no artifact text or tree snapshot to confirm; provide artifactText or use skip/retry`,
      );
    }

    const markAs = options.markAs === 'degraded' ? 'degraded' : 'succeeded';
    const decidedBy = options.decidedBy?.trim() || 'owner';

    const existingVerdict = targetRun ? core.getRunTruthVerdict(targetRun.id) : null;
    const shouldRecordAdjudication = Boolean(
      options.adjudication
      || markAs === 'degraded'
      || !existingVerdict
      || existingVerdict.verdict === 'amber'
      || existingVerdict.verdict === 'red',
    );

    if (targetRun && targetRun.state === 'succeeded') {
      const taskRow = core.storage.db
        .prepare('SELECT id, state FROM tasks WHERE id = ?')
        .get(targetRun.task_id) as { id: string; state: string } | undefined;
      if (taskRow && taskRow.state === 'review_required') {
        core.acceptDelivery(taskRow.id, targetRun.id, decidedBy, options.feedbackTag, {
          suppressNotify: true,
          skipGoalSync: true,
          skipAdjudication: shouldRecordAdjudication,
        });
      }
    }

    const ts = now();
    const budget = parseBudget(goal.budget_json, this.deps.maxConcurrentRuns);
    const wasHaltedBudget = goal.state === 'halted_budget';
    let shouldAdvance = true;

    core.storage.transaction(() => {
      if (shouldRecordAdjudication) {
        const targetVerdict = existingVerdict ? existingVerdict.verdict : 'unverified';
        const targetVerdictDigest = existingVerdict
          ? existingVerdict.verdictDigest
          : canonicalDigest({
              goalId: goal.id,
              nodeId: node.id,
              runId: targetRun?.id ?? null,
              treeSha: resolvedTree,
              verdict: 'unverified',
            });
        insertAdjudicationInTx(core.storage, core.events, now, {
          projectId: goal.project_id,
          targetKind: targetRun ? 'run' : 'goal',
          runId: targetRun?.id ?? null,
          taskId: targetRun?.task_id ?? node.task_id ?? null,
          goalId: goal.id,
          nodeId: node.id,
          targetVerdict,
          targetVerdictDigest,
          action: 'confirm_node_artifact',
          category: options.adjudication?.category ?? defaultAdjudicationCategory(existingVerdict?.reasons ?? ['unverified_no_checks']),
          dispositions: options.adjudication?.dispositions ?? [],
          knownLimits: options.adjudication?.knownLimits ?? (markAs === 'degraded' ? 'Confirmed partial/degraded node output' : ''),
          rationale: options.adjudication?.rationale ?? '',
          feedbackTag: options.feedbackTag ?? null,
          decidedBy,
        });
      }
      core.storage.db.prepare(`
        UPDATE goal_nodes
        SET latest_run_id = COALESCE(?, latest_run_id),
            state = ?,
            failure_category = NULL,
            failure_detail = ?,
            artifact_text = ?,
            result_tree_sha = ?,
            ended_at = ?
        WHERE id = ?
      `).run(
        targetRun?.id ?? null,
        markAs,
        markAs === 'degraded' ? `Confirmed partial output by ${decidedBy}` : null,
        resolvedText,
        resolvedTree,
        ts,
        node.id,
      );

      if (wasHaltedBudget) {
        const afterNodes = readGoalNodes(core, goalId);
        const allReadyToFinalize = afterNodes.every((n) =>
          n.state === 'succeeded' || n.state === 'degraded' || n.state === 'skipped',
        );
        if (allReadyToFinalize) {
          // Table 10-1 protection: zero LLM calls left — allow direct zero-AI finalize/reduce!
          core.storage.db.prepare(`
            UPDATE goals
            SET state = 'running',
                dispatch_paused = 1,
                merged_tree_sha = NULL,
                error = NULL,
                version = version + 1
            WHERE id = ?
          `).run(goalId);
          shouldAdvance = true;
        } else {
          // Keep goal parked in `halted_budget` so confirming one node never spawns new LLM runs over budget.
          const attempts = readGoalMergeAttempts(core, goalId);
          const handoff = collectGoalStopHandoff(core, goal, afterNodes, attempts, budget, ts);
          const summaryMd = buildSummaryMarkdown(goal, afterNodes, attempts, undefined, handoff);
          core.storage.db.prepare(`
            UPDATE goals
            SET merged_tree_sha = NULL,
                summary_markdown = ?,
                version = version + 1
            WHERE id = ?
          `).run(summaryMd, goalId);
          shouldAdvance = false;
        }
      } else {
        reconcileBlockedDownstreamInTx(core, goalId);
        const keepPaused = hasActiveCriticalSafetyBlock(core, goalId) ? 1 : 0;
        core.storage.db.prepare(`
          UPDATE goals
          SET state = 'running',
              dispatch_paused = ?,
              merged_tree_sha = NULL,
              ended_at = NULL,
              error = NULL,
              version = version + 1
          WHERE id = ?
        `).run(keepPaused, goalId);
      }

      core.events.emit({
        type: markAs === 'degraded' ? 'goal.node_degraded' : 'goal.node_succeeded',
        projectId: goal.project_id,
        taskId: node.task_id ?? undefined,
        runId: targetRun?.id,
        payload: {
          goalId,
          nodeId: node.id,
          nodeKey: node.node_key,
          confirmedBy: decidedBy,
          markAs,
          ...(resolvedTree ? { treeSha: resolvedTree } : {}),
        },
      });
    });

    if (shouldAdvance) {
      await advanceGoal(goalId);
    }
    return getGoalDetail(goalId);
  }

  /** Recovery 3 — Two-tier L1 (`session/load`) / L2 (latest checkpoint replay) continuation. */
  async resumeNode(
    goalId: string,
    nodeId: string,
    options: { runId?: string; instruction?: string } = {},
  ): Promise<{ detail: GoalDetailView; level: 'L1' | 'L2'; newRunId: string }> {
    const { core, getGoalDetail } = this.deps;
    const { goal, node } = this.assertRecoverableNode(goalId, nodeId);
    this.assertBudgetAllowsDispatch(goal, 'resume node');
    const targetRunId = options.runId?.trim() || node.latest_run_id;
    if (!targetRunId) {
      throw new CoreError(409, `Node "${node.node_key}" has no previous run to resume`);
    }
    const targetRun = core.getRun(targetRunId);
    if (node.task_id && targetRun.task_id !== node.task_id) {
      throw new CoreError(422, `Run ${targetRunId} does not belong to node "${node.node_key}"`);
    }
    const resumed = await core.resumeInterruptedRun(
      targetRunId,
      options.instruction?.trim() || undefined,
      { allowFailedWithProgress: true },
    );
    return { detail: getGoalDetail(goalId), ...resumed };
  }

  /** Recovery 4 — Time-Travel Fork from any captured checkpoint. */
  async forkNodeFromCheckpoint(
    goalId: string,
    nodeId: string,
    options: { runId?: string; ckptSeq?: number; harnessId?: string; instruction?: string } = {},
  ): Promise<{ detail: GoalDetailView; runId: string; treeSha: string }> {
    const { core, getGoalDetail } = this.deps;
    const { goal, node } = this.assertRecoverableNode(goalId, nodeId);
    this.assertBudgetAllowsDispatch(goal, 'fork node from checkpoint');
    const targetRunId = options.runId?.trim() || node.latest_run_id;
    if (!targetRunId) {
      throw new CoreError(409, `Node "${node.node_key}" has no previous run with checkpoints`);
    }
    const targetRun = core.getRun(targetRunId);
    if (node.task_id && targetRun.task_id !== node.task_id) {
      throw new CoreError(422, `Run ${targetRunId} does not belong to node "${node.node_key}"`);
    }
    const forked = await core.forkFromCheckpoint(targetRunId, {
      ckptSeq: options.ckptSeq,
      harnessId: options.harnessId?.trim() || undefined,
      instruction: options.instruction?.trim() || undefined,
    });
    return { detail: getGoalDetail(goalId), runId: forked.runId, treeSha: forked.treeSha };
  }

  /** Recovery 5 — Launch a multi-Harness Fork-Run comparison experiment on the node's persistent Task. */
  async startNodeExperiment(
    goalId: string,
    nodeId: string,
    options: { variants: ForkVariantInput[]; maxSlots?: number; createdBy?: string },
  ): Promise<{ detail: GoalDetailView; groupId: string; runIds: string[] }> {
    const { core, now, getGoalDetail } = this.deps;
    const { goal, node } = this.assertRecoverableNode(goalId, nodeId);
    this.assertBudgetAllowsDispatch(goal, 'start node experiment');
    let taskId = node.task_id;
    if (!taskId) {
      const firstHarness = core.harnesses.current(options.variants[0]!.harnessId);
      const allNodes = readGoalNodes(core, goalId);
      const edges = readGoalEdges(core, goalId);
      const instruction = await buildNodeInstruction(core, goal, node, allNodes, edges, firstHarness);
      const scopeHints = JSON.parse(node.scope_hints_json) as string[];
      const taskRowId = randomUUID();
      const sessId = randomUUID();
      const ts = now();
      const isProposalArtifact = firstHarness.adapterKind === 'proposal' && node.output_mode === 'artifact';
      const acc = isProposalArtifact ? 'evidence-review' : node.acceptance_kind;
      core.storage.transaction(() => {
        core.storage.db.prepare(`
          INSERT INTO sessions (id, project_id, harness_id, agent_id, agent_version, worktree_path, native_session_id, status, created_at)
          VALUES (?, ?, ?, NULL, NULL, ?, NULL, 'open', ?)
        `).run(sessId, goal.project_id, firstHarness.harnessId, `pending-${sessId}`, ts);
        core.storage.db.prepare(`
          INSERT INTO tasks (id, project_id, session_id, title, description, acceptance, acceptance_kind, approval_base, state, version, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 1, ?)
        `).run(
          taskRowId,
          goal.project_id,
          sessId,
          `[${goal.title.slice(0, 40)} · ${node.node_key}] ${node.title}`,
          instruction,
          node.deliverable || node.title,
          acc,
          goal.base_sha,
          ts,
        );
        core.storage.db.prepare('INSERT INTO task_scope (task_id, paths_json) VALUES (?, ?)').run(
          taskRowId,
          JSON.stringify(scopeHints),
        );
        core.storage.db.prepare('UPDATE goal_nodes SET task_id = ? WHERE id = ?').run(taskRowId, node.id);
      });
      taskId = taskRowId;
    }

    const created = await core.createExperimentGroup(
      taskId,
      options.variants,
      options.createdBy?.trim() || 'owner',
      options.maxSlots ?? 1,
    );
    return { detail: getGoalDetail(goalId), ...created };
  }

  /** Recovery 6 — Skip node (critical skips downgrade Goal verdict to `amber`, never fake `green`). */
  async skipNode(goalId: string, nodeId: string): Promise<GoalDetailView> {
    const { core, now, getGoalDetail, advanceGoal } = this.deps;
    const { goal, node } = this.assertRecoverableNode(goalId, nodeId);
    const ts = now();
    const wasHaltedBudget = goal.state === 'halted_budget';
    const budget = parseBudget(goal.budget_json, this.deps.maxConcurrentRuns);
    let shouldAdvance = true;

    core.storage.transaction(() => {
      core.storage.db.prepare(`
        UPDATE goal_nodes
        SET state = 'skipped', ended_at = ?
        WHERE id = ?
      `).run(ts, node.id);

      if (wasHaltedBudget) {
        const afterNodes = readGoalNodes(core, goalId);
        const allDone = afterNodes.every((n) => isNodeTerminal(n.state) && n.state !== 'failed' && n.state !== 'blocked' && n.state !== 'blocked_safety');
        if (allDone) {
          core.storage.db.prepare(`
            UPDATE goals
            SET state = 'running',
                dispatch_paused = 1,
                merged_tree_sha = NULL,
                error = NULL,
                version = version + 1
            WHERE id = ?
          `).run(goalId);
          shouldAdvance = true;
        } else {
          const attempts = readGoalMergeAttempts(core, goalId);
          const handoff = collectGoalStopHandoff(core, goal, afterNodes, attempts, budget, ts);
          const summaryMd = buildSummaryMarkdown(goal, afterNodes, attempts, undefined, handoff);
          core.storage.db.prepare(`
            UPDATE goals
            SET merged_tree_sha = NULL,
                summary_markdown = ?,
                version = version + 1
            WHERE id = ?
          `).run(summaryMd, goalId);
          shouldAdvance = false;
        }
      } else {
        reconcileBlockedDownstreamInTx(core, goalId);
        const keepPaused = hasActiveCriticalSafetyBlock(core, goalId) ? 1 : 0;
        core.storage.db.prepare(`
          UPDATE goals
          SET state = 'running',
              dispatch_paused = ?,
              merged_tree_sha = NULL,
              ended_at = NULL,
              version = version + 1
          WHERE id = ?
        `).run(keepPaused, goalId);
      }
    });

    if (shouldAdvance) {
      await advanceGoal(goalId);
    }
    return getGoalDetail(goalId);
  }
}
