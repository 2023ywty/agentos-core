import { CoreError } from '../../domain/errors.js';
import type {
  GoalConflictItem,
  GoalMergeAttemptDetail,
  GoalNodeRow,
  GoalRow,
  HarnessRevision,
  TaskRunRow,
  TruthVerdictLevel,
  WriteEnforcementMode,
} from '../../domain/types.js';
import type { ControlPlane } from '../control-plane.js';
import { computeNodeLayers } from './dag.js';
import { collectGoalStopHandoff, computeGoalBudgetStatus } from './handoff.js';
import {
  applyGoalMergedBranch,
  evaluateGoalTotalTruth,
  evaluateNonWorkspaceGoalTruth,
  exportGoalMergedPatch,
  readGoalDiff,
  reverifyGoalTotalTruth,
  runGoalTruthFix,
} from './delivery.js';
import { collectExcludedNodeIds } from './queries.js';
import {
  buildConflictInstruction,
  collectAllowedIgnoredPrefixes,
  combineWriteEnforcement,
  insertMergeAttempt,
  pickResolverHarness,
  runAgenticConflictResolver,
  runProposalConflictResolver,
  updateMergeAttempt,
} from './resolver-runner.js';
import {
  parseBudget,
  readGoalEdges,
  readGoalMergeAttempts,
  readGoalNodes,
  readGoalOrThrow,
  type GoalApplyBranchResult,
  type GoalDeliveryDiffView,
  type GoalDetailView,
  type GoalFixTruthOptions,
  type GoalReduceOptions,
} from './shared.js';
import { buildSummaryMarkdown } from './summary.js';

export interface GoalReducerDeps {
  core: ControlPlane;
  maxConcurrentRuns: number;
  now: () => number;
  getGoalDetail: (goalId: string) => GoalDetailView;
}

/**
 * Coordinates `v1.2-a` incremental 3-way Git merge in `(layer, ordinal)` order:
 * - Zero-AI deterministic merging for clean diffs
 * - Non-text conflicts (binary / modify_delete / file_directory / mode_or_symlink) skip AI straight to `conflict_escalated`
 * - Bounded AI resolution (`resolver-runner.ts`) for pure text conflicts with strict `changedFiles ⊆ conflictFiles` & zero-marker checks
 * - Post-merge single total truth evaluation, manual semantic-fix, and branch/patch export (`delivery.ts`)
 */
export class GoalReducer {
  private readonly reducingGoals = new Set<string>();
  private readonly runWaiters = new Map<string, Set<() => void>>();
  private readonly proposalAborts = new Map<string, AbortController>();

  constructor(private readonly deps: GoalReducerDeps) {}

  notifyRunSettled(runId: string): void {
    const set = this.runWaiters.get(runId);
    if (!set) return;
    this.runWaiters.delete(runId);
    for (const wake of set) wake();
  }

  abortActiveProposal(goalId: string): void {
    const ac = this.proposalAborts.get(goalId);
    if (ac) {
      ac.abort();
      this.proposalAborts.delete(goalId);
    }
  }

  private waitForRunSettled = (goalId: string, runId: string, timeoutMs: number): Promise<TaskRunRow> => {
    const { core } = this.deps;
    return new Promise((resolvePromise, rejectPromise) => {
      const deadline = Date.now() + Math.max(10_000, timeoutMs);
      let done = false;
      const cleanup = (wake: () => void, timer: ReturnType<typeof setInterval>) => {
        done = true;
        clearInterval(timer);
        const set = this.runWaiters.get(runId);
        if (set) {
          set.delete(wake);
          if (set.size === 0) this.runWaiters.delete(runId);
        }
      };

      const check = () => {
        if (done) return;
        const g = core.storage.db.prepare('SELECT state FROM goals WHERE id = ?').get(goalId) as { state: string } | undefined;
        const r = core.storage.db.prepare('SELECT * FROM task_runs WHERE id = ?').get(runId) as TaskRunRow | undefined;
        if (!r) {
          cleanup(check, interval);
          rejectPromise(new CoreError(500, `Resolver run disappeared: ${runId}`));
          return;
        }
        if (!['queued', 'starting', 'running', 'waiting_approval'].includes(r.state) || !g || g.state === 'cancelled' || g.state === 'halted_budget') {
          cleanup(check, interval);
          resolvePromise(r);
          return;
        }
        if (Date.now() > deadline) {
          cleanup(check, interval);
          rejectPromise(new CoreError(504, `Timed out waiting for resolver run ${runId.slice(0, 8)}`));
        }
      };

      const set = this.runWaiters.get(runId) ?? new Set<() => void>();
      set.add(check);
      this.runWaiters.set(runId, set);
      const interval = setInterval(check, 50);
      interval.unref?.();
      check();
    });
  };

  private applyNodeMembershipChanges(goalId: string, options: GoalReduceOptions): void {
    const { core, now } = this.deps;
    const nodes = readGoalNodes(core, goalId);
    const resolveTarget = (token: string): GoalNodeRow => {
      const clean = token.trim();
      const found = nodes.find((n) => n.id === clean || n.node_key === clean);
      if (!found) throw new CoreError(404, `Goal node not found: ${token}`);
      return found;
    };
    const ts = now();

    for (const tok of options.excludeNodeIds ?? []) {
      const node = resolveTarget(tok);
      const nextState = node.criticality === 'optional' ? 'degraded' : 'skipped';
      core.storage.db.prepare(`
        UPDATE goal_nodes
        SET state = ?, failure_category = 'conflict',
            failure_detail = '已从合并中排除（原始快照 tree_sha 已保留，可随时恢复纳入）',
            ended_at = COALESCE(ended_at, ?)
        WHERE id = ?
      `).run(nextState, ts, node.id);
    }

    for (const tok of options.includeNodeIds ?? []) {
      const node = resolveTarget(tok);
      if (!node.result_tree_sha) {
        throw new CoreError(409, `Node "${node.node_key}" has no preserved tree snapshot to re-include`);
      }
      core.storage.db.prepare(
        "UPDATE goal_nodes SET state = 'succeeded', failure_category = NULL, failure_detail = NULL WHERE id = ?",
      ).run(node.id);
    }
  }

  private escalateConflict(
    goal: GoalRow,
    nodes: readonly GoalNodeRow[],
    node: GoalNodeRow,
    conflicts: readonly GoalConflictItem[],
    round: number,
    message: string,
  ): void {
    const { core, maxConcurrentRuns, now } = this.deps;
    const attempts = readGoalMergeAttempts(core, goal.id);
    const ts = now();
    const budget = parseBudget(goal.budget_json, maxConcurrentRuns);
    const escalatedGoal: GoalRow = { ...goal, state: 'conflict_escalated', merged_tree_sha: null, verdict: 'red', error: message.slice(0, 600), ended_at: ts };
    const handoff = collectGoalStopHandoff(core, escalatedGoal, nodes, attempts, budget, ts);
    const summaryMd = buildSummaryMarkdown(escalatedGoal, nodes, attempts, null, handoff);

    core.storage.transaction(() => {
      const res = core.storage.db.prepare(`
        UPDATE goals
        SET state = 'conflict_escalated', merged_tree_sha = NULL, verdict = 'red',
            error = ?, summary_markdown = ?, ended_at = ?, version = version + 1
        WHERE id = ? AND state = 'reducing'
      `).run(message.slice(0, 600), summaryMd, ts, goal.id);
      if (Number(res.changes) === 0) return;

      core.events.emit({
        type: 'goal.conflict_escalated',
        projectId: goal.project_id,
        payload: {
          goalId: goal.id,
          round,
          nodeId: node.id,
          nodeKey: node.node_key,
          nodeCriticality: node.criticality,
          conflictFiles: conflicts.map((c) => c.path),
          conflictKinds: conflicts.map((c) => ({ path: c.path, kind: c.kind })),
          excludedCount: collectExcludedNodeIds(nodes).length,
          message: message.slice(0, 400),
        },
      });
    });
  }

  async runReducePass(goalId: string, options: GoalReduceOptions = {}): Promise<GoalDetailView> {
    const { core, maxConcurrentRuns, now, getGoalDetail } = this.deps;
    if (this.reducingGoals.has(goalId)) {
      throw new CoreError(409, `Goal ${goalId.slice(0, 8)} is already running Reduce merge`);
    }

    const goal = readGoalOrThrow(core, goalId);
    const allowedStates = options.manual
      ? ['conflict_escalated', 'review_required', 'partial_failed', 'halted_budget']
      : ['running', 'conflict_escalated', 'review_required'];
    if (!allowedStates.includes(goal.state)) {
      throw new CoreError(409, `Cannot reduce goal in state: ${goal.state}`);
    }

    if ((options.excludeNodeIds?.length ?? 0) > 0 || (options.includeNodeIds?.length ?? 0) > 0) {
      core.storage.transaction(() => this.applyNodeMembershipChanges(goalId, options));
    }

    const { project, profile } = core.projects.getTruthProfile(goal.project_id);
    const budget = parseBudget(goal.budget_json, maxConcurrentRuns);
    const nodes = readGoalNodes(core, goalId);
    const edges = readGoalEdges(core, goalId);
    const layers = computeNodeLayers(nodes, edges);
    const baseTreeSha = await core.ledger.treeShaForCommit(project.workspace_root, goal.base_sha);

    const changedWorkspaceNodes = nodes
      .filter((n) => n.state === 'succeeded' && n.output_mode === 'workspace' && Boolean(n.result_tree_sha) && n.result_tree_sha !== baseTreeSha)
      .sort((a, b) => ((layers[a.id] ?? 0) !== (layers[b.id] ?? 0) ? (layers[a.id] ?? 0) - (layers[b.id] ?? 0) : a.ordinal - b.ordinal));

    const hasDegraded = nodes.some((n) => n.state === 'degraded' || n.state === 'blocked_safety');
    const hasSkippedCritical = nodes.some((n) => n.state === 'skipped' && n.criticality === 'critical');

    if (changedWorkspaceNodes.length === 0) {
      // Honest `green` gate (Decision D4): zero-change workspace Goals NEVER receive a hollow `green`.
      const totalTruth = await evaluateNonWorkspaceGoalTruth(core, now, goal, nodes, {
        skipBlindReview: Boolean(options.skipAiResolve),
      });
      const verdict: TruthVerdictLevel = totalTruth.verdict === 'red'
        ? 'red'
        : totalTruth.verdict === 'amber' || hasDegraded || hasSkippedCritical
          ? 'amber'
          : 'green';
      insertMergeAttempt(core, now, goalId, 'deterministic', 'succeeded', [], totalTruth.treeSha, {
        phase: 'total_truth',
        mergedNodeIds: [],
        mergedNodeKeys: [],
        excludedNodeIds: collectExcludedNodeIds(nodes),
        writeEnforcement: totalTruth.writeEnforcement,
        totalTruth,
        message: `Zero-change Goal truth gate: ${verdict} (${totalTruth.passedChecks}/${totalTruth.totalChecks}) · ${totalTruth.reasons.join(', ')}`,
      });
      const allAttempts = readGoalMergeAttempts(core, goalId);
      const summaryMd = buildSummaryMarkdown({ ...goal, merged_tree_sha: null, state: 'review_required', verdict }, nodes, allAttempts, totalTruth);
      core.storage.transaction(() => {
        core.storage.db.prepare(`
          UPDATE goals
          SET state = 'review_required', merged_tree_sha = NULL, verdict = ?, error = NULL,
              summary_markdown = ?, ended_at = ?, version = version + 1
          WHERE id = ? AND state IN ('running','conflict_escalated','review_required','partial_failed','halted_budget')
        `).run(verdict, summaryMd, now(), goalId);
        core.events.emit({
          type: 'goal.review_required',
          projectId: goal.project_id,
          payload: {
            goalId, state: 'review_required', verdict,
            verdictDigest: totalTruth.verdictDigest ?? null,
            truthPassed: totalTruth.passedChecks, truthTotal: totalTruth.totalChecks,
            truthReasons: totalTruth.reasons,
            notifySuppressed: verdict === 'green' && profile.notifyMode === 'exception_only',
            succeeded: nodes.filter((n) => n.state === 'succeeded').length, total: nodes.length,
            changedFilesCount: 0, aiRounds: 0,
          },
        });
      });
      return getGoalDetail(goalId);
    }

    const entered = core.storage.transaction(() => {
      const res = core.storage.db.prepare(`
        UPDATE goals SET state = 'reducing', error = NULL, version = version + 1
        WHERE id = ? AND state IN ('running','conflict_escalated','review_required','partial_failed','halted_budget')
      `).run(goalId);
      if (Number(res.changes) !== 1) return false;
      core.events.emit({ type: 'goal.reducing', projectId: goal.project_id, payload: { goalId, workspaceNodeCount: changedWorkspaceNodes.length } });
      return true;
    });
    if (!entered) throw new CoreError(409, `Goal ${goalId.slice(0, 8)} changed state concurrently`);

    this.reducingGoals.add(goalId);
    let activeAttempt: {
      id: string;
      round: number;
      detail: GoalMergeAttemptDetail;
      node: GoalNodeRow;
      conflicts: readonly GoalConflictItem[];
    } | null = null;
    try {
      const allowPrefixes = collectAllowedIgnoredPrefixes(profile.checks);
      const excludedNodeIds = collectExcludedNodeIds(nodes);
      const mergedNodes: GoalNodeRow[] = [];
      const resolverRunIds: string[] = [];
      let accumTreeSha = baseTreeSha;
      let writeEnforcement: WriteEnforcementMode = 'client-fenced';
      let aiRoundsThisPass = 0;
      let lastRoundId: string | null = null;
      let lastRoundTreeSha: string | null = null;
      let lastRoundDetail: GoalMergeAttemptDetail | null = null;
      let remainingResolutions = [...(options.resolutions ?? [])];

      for (const node of changedWorkspaceNodes) {
        if (readGoalOrThrow(core, goalId).state !== 'reducing') return getGoalDetail(goalId);

        const nodeRun = node.latest_run_id
          ? (core.storage.db.prepare('SELECT write_enforcement FROM task_runs WHERE id = ?').get(node.latest_run_id) as { write_enforcement: string | null } | undefined)
          : undefined;
        writeEnforcement = combineWriteEnforcement(writeEnforcement, nodeRun?.write_enforcement);

        const theirsTree = node.result_tree_sha!;
        const merged = await core.ledger.mergeTreesThreeWay(project.workspace_root, goal.base_sha, accumTreeSha, theirsTree);
        if (merged.ok) {
          accumTreeSha = merged.treeSha;
          mergedNodes.push(node);
          continue;
        }

        let workingConflictTree = merged.treeSha;
        let unresolved = [...merged.conflicts];
        if (remainingResolutions.length > 0) {
          const conflictSet = new Set(unresolved.map((c) => c.path));
          const applicable = remainingResolutions.filter((r) => conflictSet.has(r.path));
          if (applicable.length > 0) {
            workingConflictTree = await core.ledger.applyTreePathResolutions(
              project.workspace_root, workingConflictTree, accumTreeSha, theirsTree, applicable,
            );
            const resolvedSet = new Set(applicable.map((r) => r.path));
            unresolved = unresolved.filter((c) => !resolvedSet.has(c.path));
            remainingResolutions = remainingResolutions.filter((r) => !resolvedSet.has(r.path));
          }
        }

        if (unresolved.length === 0) {
          const detail: GoalMergeAttemptDetail = {
            phase: 'manual_resolution', nodeId: node.id, nodeKey: node.node_key,
            mergedNodeIds: [...mergedNodes.map((m) => m.id), node.id],
            mergedNodeKeys: [...mergedNodes.map((m) => m.node_key), node.node_key],
            excludedNodeIds, writeEnforcement,
            message: `Applied explicit ours/theirs resolutions for [${node.node_key}]`,
          };
          const rec = insertMergeAttempt(core, now, goalId, 'deterministic', 'succeeded', merged.conflicts.map((c) => c.path), workingConflictTree, detail);
          const pin = await core.ledger.createSyntheticCommit(project.workspace_root, workingConflictTree, goal.base_sha, `agentos: manual resolve r${rec.round}`);
          await core.ledger.pinRef(project.workspace_root, `refs/agentos/goals/${goalId}/r${rec.round}`, pin);
          accumTreeSha = workingConflictTree;
          mergedNodes.push(node);
          lastRoundId = rec.id;
          lastRoundTreeSha = workingConflictTree;
          lastRoundDetail = detail;
          continue;
        }

        const conflictPaths = unresolved.map((c) => c.path);
        const nonText = unresolved.filter((c) => c.kind !== 'text');
        const detDetail: GoalMergeAttemptDetail = {
          phase: 'merge', nodeId: node.id, nodeKey: node.node_key,
          mergedNodeIds: mergedNodes.map((m) => m.id),
          mergedNodeKeys: mergedNodes.map((m) => m.node_key),
          excludedNodeIds, oursTreeSha: accumTreeSha, theirsTreeSha: theirsTree,
          conflictedTreeSha: workingConflictTree, conflictMeta: unresolved, writeEnforcement,
          message: nonText.length > 0
            ? `Non-text conflict (${nonText.map((c) => `${c.path}:${c.kind}`).join(', ')}) — skipped AI; choose ours/theirs or exclude [${node.node_key}].`
            : `Text conflict merging [${node.node_key}] (${conflictPaths.length} file(s)): ${conflictPaths.join(', ')}`,
        };
        const detRec = insertMergeAttempt(core, now, goalId, 'deterministic', 'conflict', conflictPaths, workingConflictTree, detDetail);
        const cPin = await core.ledger.createSyntheticCommit(project.workspace_root, workingConflictTree, goal.base_sha, `agentos: conflict r${detRec.round}`);
        await core.ledger.pinRef(project.workspace_root, `refs/agentos/goals/${goalId}/r${detRec.round}`, cPin);

        if (nonText.length > 0) {
          this.escalateConflict(goal, nodes, node, unresolved, detRec.round, detDetail.message!);
          return getGoalDetail(goalId);
        }

        let resolver: HarnessRevision | null = null;
        try {
          resolver = pickResolverHarness(core, goal, options.resolverHarnessId);
        } catch (err) {
          this.escalateConflict(goal, nodes, node, unresolved, detRec.round, err instanceof Error ? err.message : String(err));
          return getGoalDetail(goalId);
        }
        const budgetExhausted = Boolean(options.skipAiResolve)
          || goal.state === 'halted_budget'
          || computeGoalBudgetStatus(core, goal, budget, now()).exhausted;
        const roundLimit = budgetExhausted
          ? 0
          : options.manual
            ? Math.max(1, options.resolverHarnessId ? 1 : Math.min(1, budget.maxConflictResolveRounds))
            : budget.maxConflictResolveRounds;
        if (!resolver || roundLimit <= 0) {
          const reason = budgetExhausted
            ? 'Goal budget exhausted — skipped AI conflict resolution (choose ours/theirs or exclude node for zero-LLM merge)'
            : !resolver
              ? 'No enabled Harness available to resolve merge conflicts'
              : `Auto AI conflict resolution disabled (maxConflictResolveRounds=${budget.maxConflictResolveRounds})`;
          this.escalateConflict(goal, nodes, node, unresolved, detRec.round, reason);
          return getGoalDetail(goalId);
        }

        let resolvedTree: string | null = null;
        let prevFailure: string | null = null;
        let lastFailedRound = detRec.round;
        const resolverTimeoutMs = resolver.policy.timeoutMs && resolver.policy.timeoutMs > 0
          ? resolver.policy.timeoutMs + 30_000
          : 30 * 60_000;

        for (let aiTry = 1; aiTry <= roundLimit; aiTry += 1) {
          if (readGoalOrThrow(core, goalId).state !== 'reducing') return getGoalDetail(goalId);
          aiRoundsThisPass += 1;
          const aiInitDetail: GoalMergeAttemptDetail = {
            phase: 'ai_resolve', nodeId: node.id, nodeKey: node.node_key, excludedNodeIds,
            oursTreeSha: accumTreeSha, theirsTreeSha: theirsTree, conflictedTreeSha: workingConflictTree,
            conflictMeta: unresolved, resolverHarnessId: resolver.harnessId, aiRoundsUsed: aiTry,
            writeEnforcement, message: `AI conflict resolution round ${aiTry}/${roundLimit} using ${resolver.harnessId}`,
          };
          const aiRec = insertMergeAttempt(core, now, goalId, 'ai_resolve', 'running', conflictPaths, null, aiInitDetail);
          activeAttempt = { id: aiRec.id, round: aiRec.round, detail: aiInitDetail, node, conflicts: unresolved };
          lastFailedRound = aiRec.round;

          const instruction = buildConflictInstruction(goal, node, mergedNodes, unresolved, aiRec.round, prevFailure, options.instruction);
          const outcome = resolver.adapterKind === 'proposal'
            ? await runProposalConflictResolver({
                core, now, proposalAborts: this.proposalAborts, goal, workspaceRoot: project.workspace_root,
                resolver, conflictedTreeSha: workingConflictTree, conflictPaths, instruction, attemptId: aiRec.id,
              })
            : await runAgenticConflictResolver({
                core, waitForRunSettled: this.waitForRunSettled, goal, workspaceRoot: project.workspace_root,
                resolver, conflictedTreeSha: workingConflictTree, conflictPaths, instruction,
                allowPrefixes, attemptId: aiRec.id, roundNo: aiRec.round, timeoutMs: resolverTimeoutMs,
              });

          resolverRunIds.push(outcome.runId);
          if (readGoalOrThrow(core, goalId).state !== 'reducing') {
            updateMergeAttempt(core, aiRec.id, 'failed', null, { ...aiInitDetail, message: 'Goal stopped during AI conflict resolution' }, { endedAt: now(), interrupted: true });
            activeAttempt = null;
            return getGoalDetail(goalId);
          }

          if (outcome.ok && outcome.resolvedTreeSha) {
            writeEnforcement = combineWriteEnforcement(writeEnforcement, outcome.writeEnforcement);
            const okDetail: GoalMergeAttemptDetail = {
              ...aiInitDetail,
              mergedNodeIds: [...mergedNodes.map((m) => m.id), node.id],
              mergedNodeKeys: [...mergedNodes.map((m) => m.node_key), node.node_key],
              writeEnforcement,
              message: `Resolved ${conflictPaths.length} conflict file(s) via ${resolver.harnessId} (round ${aiTry}/${roundLimit})`,
            };
            updateMergeAttempt(core, aiRec.id, 'succeeded', outcome.resolvedTreeSha, okDetail, { endedAt: now() });
            activeAttempt = null;
            const pin = await core.ledger.createSyntheticCommit(project.workspace_root, outcome.resolvedTreeSha, goal.base_sha, `agentos: ai resolve r${aiRec.round}`);
            await core.ledger.pinRef(project.workspace_root, `refs/agentos/goals/${goalId}/r${aiRec.round}`, pin);
            resolvedTree = outcome.resolvedTreeSha;
            lastRoundId = aiRec.id;
            lastRoundTreeSha = outcome.resolvedTreeSha;
            lastRoundDetail = okDetail;
            break;
          }

          prevFailure = outcome.error ?? 'Conflict resolution failed verification';
          updateMergeAttempt(core, aiRec.id, 'conflict', workingConflictTree, {
            ...aiInitDetail,
            outOfScopeFiles: outcome.outOfScopeFiles,
            residualMarkerFiles: outcome.residualMarkerFiles,
            message: prevFailure,
          }, { endedAt: now() });
          activeAttempt = null;
        }

        if (!resolvedTree) {
          this.escalateConflict(
            goal, nodes, node, unresolved, lastFailedRound,
            `AI 解冲突达上限（${roundLimit} 轮）仍未通过校验：${prevFailure ?? '存在未解决冲突'}`,
          );
          return getGoalDetail(goalId);
        }

        accumTreeSha = resolvedTree;
        mergedNodes.push(node);
      }

      const mergedCommit = await core.ledger.createSyntheticCommit(project.workspace_root, accumTreeSha, goal.base_sha, `agentos: goal ${goal.id.slice(0, 8)} merged`);
      await core.ledger.pinRef(project.workspace_root, `refs/agentos/goals/${goalId}/merged`, mergedCommit);

      const totalTruth = await evaluateGoalTotalTruth(core, now, goal, accumTreeSha, mergedNodes, resolverRunIds, writeEnforcement, {
        skipBlindReview: Boolean(options.skipAiResolve),
      });
      if (lastRoundId && aiRoundsThisPass > 0 && lastRoundTreeSha === accumTreeSha) {
        updateMergeAttempt(core, lastRoundId, 'succeeded', accumTreeSha, {
          ...(lastRoundDetail ?? {}),
          mergedNodeIds: mergedNodes.map((m) => m.id),
          mergedNodeKeys: mergedNodes.map((m) => m.node_key),
          excludedNodeIds, writeEnforcement, totalTruth,
        });
      } else {
        insertMergeAttempt(core, now, goalId, 'deterministic', 'succeeded', [], accumTreeSha, {
          phase: 'merge',
          mergedNodeIds: mergedNodes.map((m) => m.id),
          mergedNodeKeys: mergedNodes.map((m) => m.node_key),
          excludedNodeIds, writeEnforcement, totalTruth,
          message: aiRoundsThisPass > 0
            ? `Final merged tree of ${mergedNodes.length} node(s) (${totalTruth.changedFiles.length} changed file(s)) after AI resolution`
            : `Clean deterministic 3-way merge of ${mergedNodes.length} node(s) (${totalTruth.changedFiles.length} changed file(s))`,
        });
      }

      const finalVerdict: TruthVerdictLevel = totalTruth.verdict === 'red'
        ? 'red'
        : totalTruth.verdict === 'amber' || hasDegraded || hasSkippedCritical
          ? 'amber'
          : 'green';
      const allAttempts = readGoalMergeAttempts(core, goalId);
      const summaryMd = buildSummaryMarkdown(
        { ...goal, state: 'review_required', merged_tree_sha: accumTreeSha, verdict: finalVerdict },
        nodes, allAttempts, totalTruth,
      );

      core.storage.transaction(() => {
        const res = core.storage.db.prepare(`
          UPDATE goals
          SET state = 'review_required', merged_tree_sha = ?, verdict = ?, error = NULL,
              summary_markdown = ?, ended_at = ?, version = version + 1
          WHERE id = ? AND state = 'reducing'
        `).run(accumTreeSha, finalVerdict, summaryMd, now(), goalId);
        if (Number(res.changes) === 0) return;

        core.events.emit({
          type: 'goal.review_required',
          projectId: goal.project_id,
          payload: {
            goalId, state: 'review_required', verdict: finalVerdict,
            notifySuppressed: finalVerdict === 'green' && profile.notifyMode === 'exception_only',
            mergedTreeSha: accumTreeSha, changedFilesCount: totalTruth.changedFiles.length,
            aiRounds: allAttempts.filter((a) => a.strategy === 'ai_resolve').length,
            truthPassed: totalTruth.passedChecks, truthTotal: totalTruth.totalChecks,
            truthReasons: totalTruth.reasons, writeEnforcement,
            succeeded: nodes.filter((n) => n.state === 'succeeded').length, total: nodes.length,
          },
        });
      });

      return getGoalDetail(goalId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (activeAttempt) {
        updateMergeAttempt(core, activeAttempt.id, 'failed', activeAttempt.detail.conflictedTreeSha ?? null, {
          ...activeAttempt.detail,
          message: `Reduce failed: ${msg}`.slice(0, 500),
        }, { endedAt: now() });
      }
      const cur = core.storage.db.prepare('SELECT state FROM goals WHERE id = ?').get(goalId) as { state: string } | undefined;
      if (cur?.state === 'reducing') {
        if (activeAttempt) {
          this.escalateConflict(goal, nodes, activeAttempt.node, activeAttempt.conflicts, activeAttempt.round, `Reduce failed: ${msg}`);
        } else {
          const attempts = readGoalMergeAttempts(core, goalId);
          const errTs = now();
          const errGoal: GoalRow = { ...goal, state: 'conflict_escalated', merged_tree_sha: null, verdict: 'red', error: `Reduce failed: ${msg}`.slice(0, 600), ended_at: errTs };
          const handoff = collectGoalStopHandoff(core, errGoal, nodes, attempts, budget, errTs);
          const summaryMd = buildSummaryMarkdown(errGoal, nodes, attempts, null, handoff);
          core.storage.transaction(() => {
            const res = core.storage.db.prepare(`
              UPDATE goals
              SET state = 'conflict_escalated', merged_tree_sha = NULL, verdict = 'red',
                  error = ?, summary_markdown = ?, ended_at = ?, version = version + 1
              WHERE id = ? AND state = 'reducing'
            `).run(`Reduce failed: ${msg}`.slice(0, 600), summaryMd, errTs, goalId);
            if (Number(res.changes) === 0) return;
            core.events.emit({
              type: 'goal.conflict_escalated',
              projectId: goal.project_id,
              payload: { goalId, round: attempts[attempts.length - 1]?.round ?? 0, conflictFiles: [], message: `Reduce failed: ${msg}`.slice(0, 400) },
            });
          });
        }
      }
      throw err;
    } finally {
      this.reducingGoals.delete(goalId);
    }
  }

  fixGoalTruthWithAgent(goalId: string, options: GoalFixTruthOptions = {}): Promise<GoalDetailView> {
    return runGoalTruthFix({
      core: this.deps.core,
      now: this.deps.now,
      reducingGoals: this.reducingGoals,
      waitForRunSettled: this.waitForRunSettled,
      getGoalDetail: this.deps.getGoalDetail,
      goalId,
      options,
    });
  }

  verifyGoalTruth(goalId: string): Promise<GoalDetailView> {
    return reverifyGoalTotalTruth(this.deps.core, this.deps.now, this.deps.getGoalDetail, goalId);
  }

  runGoalBlindReview(goalId: string, reviewerHarnessId?: string | null): Promise<GoalDetailView> {
    return reverifyGoalTotalTruth(this.deps.core, this.deps.now, this.deps.getGoalDetail, goalId, {
      runBlindReview: true,
      reviewerHarnessId,
    });
  }

  getGoalDiff(goalId: string): Promise<GoalDeliveryDiffView> {
    return readGoalDiff(this.deps.core, goalId);
  }

  exportGoalPatch(goalId: string) {
    return exportGoalMergedPatch(this.deps.core, goalId);
  }

  applyGoalToBranch(
    goalId: string,
    branchName?: string,
    options?: { decidedBy?: string; allowPolicyOverride?: boolean; overrideReason?: string },
  ): Promise<GoalApplyBranchResult> {
    return applyGoalMergedBranch(this.deps.core, goalId, branchName, options);
  }
}
