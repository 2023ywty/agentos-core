import { randomUUID } from 'node:crypto';
import { CoreError } from '../../domain/errors.js';
import {
  currentEnvPlatform,
  type EvalCheckSpec,
  type GoalBlueprintNodeInput,
  type GoalBudgetEnvelope,
  type GoalMergeAttemptRow,
  type GoalNodeEdgeRow,
  type GoalNodeRow,
  type GoalRow,
  type GoalState,
  type TaskRunRow,
  type TruthVerdictLevel,
} from '../../domain/types.js';
import type { ControlPlane } from '../control-plane.js';
import { evaluateCapabilityGate } from '../gates.js';
import { evaluateChecksAgainstSnapshot } from '../truth-grader.js';
import {
  collectDownstreamIds,
  computeNodeLayers,
  computeReadyNodeIds,
  isNodeTerminal,
  validateBlueprintNodes,
  type ValidatedBlueprintNode,
} from './dag.js';
import {
  classifyNodeFailure,
  decideNodeFailureAction,
  normalizeGoalBudget,
} from './failure-policy.js';
import { generateGoalBlueprint } from './planner.js';

export interface CreateGoalInput {
  projectId: string;
  title: string;
  objective: string;
  plannerHarnessId?: string | null;
  resolverHarnessId?: string | null;
  budget?: Partial<GoalBudgetEnvelope>;
  nodes?: GoalBlueprintNodeInput[];
  autoPlan?: boolean;
}

export interface UpdateBlueprintInput {
  title?: string;
  objective?: string;
  plannerHarnessId?: string | null;
  resolverHarnessId?: string | null;
  budget?: Partial<GoalBudgetEnvelope>;
  nodes: GoalBlueprintNodeInput[];
}

export interface GoalListItem extends GoalRow {
  project_name: string;
  budget: GoalBudgetEnvelope;
  node_counts: {
    total: number;
    succeeded: number;
    running: number;
    degraded: number;
    failed: number;
    blocked: number;
    pending: number;
    skipped: number;
  };
}

export interface GoalDetailView {
  goal: GoalRow & { project_name: string; budget: GoalBudgetEnvelope };
  nodes: Array<GoalNodeRow & {
    layer: number;
    dependsOn: string[];
    dependsOnKeys: string[];
    scopeHints: string[];
    checks: EvalCheckSpec[];
    runState: string | null;
    durationMs: number | null;
    tokenIn: number | null;
    tokenOut: number | null;
    tokenSource: string | null;
    costMicroUsd: number | null;
    writeEnforcement: string | null;
    truthVerdict: TruthVerdictLevel | null;
    truthPassed: number | null;
    truthTotal: number | null;
  }>;
  edges: GoalNodeEdgeRow[];
  mergeAttempts: GoalMergeAttemptRow[];
  budgetUsage: {
    elapsedMs: number;
    activeSlots: number;
    totalCostMicroUsd: number;
    nodeCount: number;
  };
}

const ACTIVE_NODE_STATES = new Set(['running', 'retrying']);
const EDITABLE_GOAL_STATES = new Set<GoalState>(['drafting', 'awaiting_approval']);

function parseBudget(raw: string, maxConcurrentRuns: number): GoalBudgetEnvelope {
  try {
    return normalizeGoalBudget(JSON.parse(raw) as Partial<GoalBudgetEnvelope>, maxConcurrentRuns);
  } catch {
    return normalizeGoalBudget(undefined, maxConcurrentRuns);
  }
}

/**
 * Coordinates multi-agent goal teams (v1.1-a):
 * - Goal-driven semantic blueprint decomposition via Commander harness (`proposal` / read-only `acp` / `fake`)
 * - Human review & lightweight DAG editing with optimistic locking
 * - Bounded parallel DAG execution reusing `tasks` / `task_runs` / worktrees / locks / Slice 1 truth gate
 * - Pure deterministic 2 × 5 failure policy (`critical | optional` × 5 failure categories)
 * - Read-only artifact report synthesis & individual node retry/skip recovery
 */
export class GoalTeamService {
  private readonly planningGoals = new Set<string>();
  private readonly advancingGoals = new Map<string, Promise<void>>();
  private readonly pendingReAdvance = new Set<string>();

  constructor(
    private readonly core: ControlPlane,
    private readonly maxConcurrentRuns: number,
    private readonly now: () => number = Date.now,
  ) {}

  getGoal(goalId: string): GoalRow {
    const row = this.core.storage.db
      .prepare('SELECT * FROM goals WHERE id = ?')
      .get(goalId) as GoalRow | undefined;
    if (!row) throw new CoreError(404, `Goal not found: ${goalId}`);
    return row;
  }

  private getNodes(goalId: string): GoalNodeRow[] {
    return this.core.storage.db
      .prepare('SELECT * FROM goal_nodes WHERE goal_id = ? ORDER BY ordinal ASC')
      .all(goalId) as unknown as GoalNodeRow[];
  }

  private getEdges(goalId: string): GoalNodeEdgeRow[] {
    return this.core.storage.db
      .prepare('SELECT * FROM goal_node_edges WHERE goal_id = ?')
      .all(goalId) as unknown as GoalNodeEdgeRow[];
  }

  private validateHarnessRefs(nodes: readonly ValidatedBlueprintNode[], projectId: string): void {
    for (const n of nodes) {
      const h = this.core.harnesses.current(n.harnessId);
      if (!h.enabled) {
        throw new CoreError(409, `Node "${n.nodeKey}" references disabled harness: ${n.harnessId}`, 'harness_scope');
      }
      this.core.adapters.get(h.adapterKind);
      if (n.fallbackHarnessId) {
        const fh = this.core.harnesses.current(n.fallbackHarnessId);
        if (!fh.enabled) {
          throw new CoreError(409, `Node "${n.nodeKey}" references disabled fallback harness: ${n.fallbackHarnessId}`, 'harness_scope');
        }
        this.core.adapters.get(fh.adapterKind);
      }
      if (n.agentId) {
        const ag = n.agentVersion !== null
          ? this.core.agents.select(n.agentId, n.agentVersion, projectId)
          : this.core.agents.current(n.agentId);
        if (ag.projectId !== projectId) {
          throw new CoreError(422, `Node "${n.nodeKey}" agent belongs to a different project`, 'agent_scope');
        }
        if (!ag.enabled) {
          throw new CoreError(409, `Node "${n.nodeKey}" references disabled agent: ${ag.name}`, 'agent_scope');
        }
      }
    }
  }

  private replaceBlueprintTx(
    goalId: string,
    projectId: string,
    validatedNodes: readonly ValidatedBlueprintNode[],
    ts: number,
  ): void {
    this.core.storage.db.prepare('DELETE FROM goal_node_edges WHERE goal_id = ?').run(goalId);
    this.core.storage.db.prepare('DELETE FROM goal_nodes WHERE goal_id = ?').run(goalId);

    const idByKey = new Map<string, string>();
    for (const n of validatedNodes) {
      const nodeId = randomUUID();
      idByKey.set(n.nodeKey, nodeId);
      let resolvedAgentVersion: number | null = n.agentVersion;
      if (n.agentId && resolvedAgentVersion === null) {
        resolvedAgentVersion = this.core.agents.current(n.agentId).version;
      }
      this.core.storage.db.prepare(`
        INSERT INTO goal_nodes (
          id, goal_id, ordinal, node_key, title, objective, deliverable,
          output_mode, criticality, context_mode, harness_id, fallback_harness_id,
          agent_id, agent_version, acceptance_kind, scope_hints_json, checks_json,
          state, attempt_count, rework_count, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, 0, ?)
      `).run(
        nodeId,
        goalId,
        n.ordinal,
        n.nodeKey,
        n.title,
        n.objective,
        n.deliverable,
        n.outputMode,
        n.criticality,
        n.contextMode,
        n.harnessId,
        n.fallbackHarnessId,
        n.agentId,
        resolvedAgentVersion,
        n.acceptanceKind,
        JSON.stringify(n.scopeHints),
        JSON.stringify(n.checks),
        ts,
      );
    }

    // Double-check referenced agents match project
    void projectId;
    const insertEdge = this.core.storage.db.prepare(`
      INSERT INTO goal_node_edges (goal_id, from_node_id, to_node_id) VALUES (?, ?, ?)
    `);
    for (const n of validatedNodes) {
      const toId = idByKey.get(n.nodeKey)!;
      for (const depKey of n.dependsOn) {
        const fromId = idByKey.get(depKey)!;
        insertEdge.run(goalId, fromId, toId);
      }
    }
  }

  async createGoal(input: CreateGoalInput): Promise<GoalDetailView> {
    const project = this.core.projects.get(input.projectId);
    const title = input.title.trim();
    const objective = input.objective.trim();
    if (!title) throw new CoreError(422, 'Goal title is required');
    if (!objective) throw new CoreError(422, 'Goal objective is required');

    const plannerHarnessId = input.plannerHarnessId?.trim() || null;
    const resolverHarnessId = input.resolverHarnessId?.trim() || null;
    if (plannerHarnessId) this.core.harnesses.current(plannerHarnessId);
    if (resolverHarnessId) this.core.harnesses.current(resolverHarnessId);

    const budget = normalizeGoalBudget(input.budget, this.maxConcurrentRuns);
    const validated = input.nodes && input.nodes.length > 0
      ? validateBlueprintNodes(input.nodes, budget.maxNodes)
      : null;
    if (validated) {
      this.validateHarnessRefs(validated.nodes, project.id);
    }

    const baseSha = await this.core.ledger.headSha(project.workspace_root);
    const goalId = randomUUID();
    const ts = this.now();
    const initialState: GoalState = validated ? 'awaiting_approval' : 'drafting';

    this.core.storage.transaction(() => {
      this.core.storage.db.prepare(`
        INSERT INTO goals (
          id, project_id, title, objective, base_sha, state,
          planner_harness_id, resolver_harness_id, budget_json, version, dispatch_paused, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?)
      `).run(
        goalId,
        project.id,
        title.slice(0, 160),
        objective.slice(0, 12_000),
        baseSha,
        initialState,
        plannerHarnessId,
        resolverHarnessId,
        JSON.stringify(budget),
        ts,
      );
      if (validated) {
        this.replaceBlueprintTx(goalId, project.id, validated.nodes, ts);
      }
      this.core.events.emit({
        type: 'goal.created',
        projectId: project.id,
        payload: { goalId, title, state: initialState, nodeCount: validated?.nodes.length ?? 0 },
      });
    });

    if (!validated && input.autoPlan) {
      await this.planGoal(goalId, { plannerHarnessId: plannerHarnessId ?? undefined });
    }
    return this.getGoalDetail(goalId);
  }

  async planGoal(
    goalId: string,
    options: { plannerHarnessId?: string; feedback?: string } = {},
  ): Promise<{ detail: GoalDetailView; plannerSummary: string }> {
    const goal = this.getGoal(goalId);
    if (!EDITABLE_GOAL_STATES.has(goal.state)) {
      throw new CoreError(409, `Cannot re-plan goal in state: ${goal.state}`);
    }
    if (this.planningGoals.has(goalId)) {
      throw new CoreError(409, `Commander planner is already running for goal ${goalId.slice(0, 8)}`);
    }

    const availableHarnesses = this.core.harnesses.list();
    const resolvedPlannerId =
      options.plannerHarnessId?.trim()
      || goal.planner_harness_id
      || availableHarnesses.find((h) => h.enabled && h.adapterKind === 'proposal')?.harnessId
      || availableHarnesses.find((h) => h.enabled)?.harnessId;
    if (!resolvedPlannerId) {
      throw new CoreError(422, 'No enabled Harness available to act as Commander planner');
    }
    const plannerHarness = this.core.harnesses.current(resolvedPlannerId);
    if (!plannerHarness.enabled) {
      throw new CoreError(409, `Planner harness is disabled: ${resolvedPlannerId}`, 'harness_scope');
    }

    const project = this.core.projects.get(goal.project_id);
    const budget = parseBudget(goal.budget_json, this.maxConcurrentRuns);
    const prevNodes = this.getNodes(goalId);
    const prevEdges = this.getEdges(goalId);
    const keyById = new Map(prevNodes.map((n) => [n.id, n.node_key]));
    const existingNodes: GoalBlueprintNodeInput[] = prevNodes.map((n) => ({
      nodeKey: n.node_key,
      title: n.title,
      objective: n.objective,
      deliverable: n.deliverable,
      outputMode: n.output_mode,
      criticality: n.criticality,
      contextMode: n.context_mode,
      dependsOn: prevEdges
        .filter((e) => e.to_node_id === n.id)
        .map((e) => keyById.get(e.from_node_id))
        .filter((k): k is string => Boolean(k)),
      harnessId: n.harness_id,
      fallbackHarnessId: n.fallback_harness_id,
      agentId: n.agent_id,
      agentVersion: n.agent_version,
      acceptanceKind: n.acceptance_kind,
      scopeHints: JSON.parse(n.scope_hints_json) as string[],
    }));

    this.planningGoals.add(goalId);
    try {
      const generated = await generateGoalBlueprint({
        project,
        baseSha: goal.base_sha,
        title: goal.title,
        objective: goal.objective,
        plannerHarness,
        availableHarnesses,
        availableAgents: this.core.agents.list(project.id),
        maxNodes: budget.maxNodes,
        feedback: options.feedback,
        existingNodes: existingNodes.length > 0 ? existingNodes : undefined,
        adapters: this.core.adapters,
        ledger: this.core.ledger,
      });

      this.validateHarnessRefs(generated.blueprint.nodes, project.id);
      const ts = this.now();

      this.core.storage.transaction(() => {
        const fresh = this.getGoal(goalId);
        if (!EDITABLE_GOAL_STATES.has(fresh.state)) {
          throw new CoreError(409, `Goal transitioned to ${fresh.state} while planning`);
        }
        this.replaceBlueprintTx(goalId, project.id, generated.blueprint.nodes, ts);
        this.core.storage.db.prepare(`
          UPDATE goals
          SET state = 'awaiting_approval',
              planner_harness_id = ?,
              summary_markdown = ?,
              error = NULL,
              version = version + 1
          WHERE id = ?
        `).run(
          plannerHarness.harnessId,
          generated.plannerSummary ? `> Commander 拆解说明：${generated.plannerSummary}` : fresh.summary_markdown,
          goalId,
        );
        this.core.events.emit({
          type: 'goal.planned',
          projectId: project.id,
          payload: {
            goalId,
            plannerHarnessId: plannerHarness.harnessId,
            nodeCount: generated.blueprint.nodes.length,
          },
        });
      });

      return { detail: this.getGoalDetail(goalId), plannerSummary: generated.plannerSummary };
    } finally {
      this.planningGoals.delete(goalId);
    }
  }

  updateBlueprint(goalId: string, expectedVersion: number, input: UpdateBlueprintInput): GoalDetailView {
    const goal = this.getGoal(goalId);
    if (!EDITABLE_GOAL_STATES.has(goal.state)) {
      throw new CoreError(409, `Cannot edit blueprint when goal is in state: ${goal.state}`);
    }
    if (goal.version !== expectedVersion) {
      throw new CoreError(409, `Goal version conflict (expected v${expectedVersion}, actual v${goal.version})`);
    }
    const prevBudget = parseBudget(goal.budget_json, this.maxConcurrentRuns);
    const nextBudget = input.budget
      ? normalizeGoalBudget({ ...prevBudget, ...input.budget }, this.maxConcurrentRuns)
      : prevBudget;

    const validated = validateBlueprintNodes(input.nodes, nextBudget.maxNodes);
    this.validateHarnessRefs(validated.nodes, goal.project_id);

    const nextPlanner = input.plannerHarnessId !== undefined ? (input.plannerHarnessId?.trim() || null) : goal.planner_harness_id;
    const nextResolver = input.resolverHarnessId !== undefined ? (input.resolverHarnessId?.trim() || null) : goal.resolver_harness_id;
    if (nextPlanner) this.core.harnesses.current(nextPlanner);
    if (nextResolver) this.core.harnesses.current(nextResolver);

    const nextTitle = input.title !== undefined ? input.title.trim() : goal.title;
    const nextObjective = input.objective !== undefined ? input.objective.trim() : goal.objective;
    if (!nextTitle) throw new CoreError(422, 'Goal title cannot be empty');
    if (!nextObjective) throw new CoreError(422, 'Goal objective cannot be empty');

    const ts = this.now();
    this.core.storage.transaction(() => {
      const fresh = this.getGoal(goalId);
      if (fresh.version !== expectedVersion) {
        throw new CoreError(409, 'Goal version conflict; refresh and retry');
      }
      this.replaceBlueprintTx(goalId, fresh.project_id, validated.nodes, ts);
      this.core.storage.db.prepare(`
        UPDATE goals
        SET title = ?, objective = ?, planner_harness_id = ?, resolver_harness_id = ?,
            budget_json = ?, state = 'awaiting_approval', error = NULL, version = version + 1
        WHERE id = ?
      `).run(
        nextTitle.slice(0, 160),
        nextObjective.slice(0, 12_000),
        nextPlanner,
        nextResolver,
        JSON.stringify(nextBudget),
        goalId,
      );
      this.core.events.emit({
        type: 'goal.blueprint_updated',
        projectId: fresh.project_id,
        payload: { goalId, version: fresh.version + 1, nodeCount: validated.nodes.length },
      });
    });

    return this.getGoalDetail(goalId);
  }

  async approveAndStart(goalId: string, expectedVersion: number): Promise<GoalDetailView> {
    const goal = this.getGoal(goalId);
    if (goal.state !== 'awaiting_approval') {
      throw new CoreError(409, `Goal must be in awaiting_approval state to start (got ${goal.state})`);
    }
    if (goal.version !== expectedVersion) {
      throw new CoreError(409, `Goal version conflict (expected v${expectedVersion}, actual v${goal.version})`);
    }
    const nodes = this.getNodes(goalId);
    if (nodes.length === 0) {
      throw new CoreError(422, 'Cannot start a goal with zero blueprint nodes');
    }

    // Up-front fail-closed Capability Gate pre-flight for every node before spawning anything
    const env = currentEnvPlatform();
    const versionCache = new Map<string, string>();
    for (const n of nodes) {
      const harness = this.core.harnesses.current(n.harness_id);
      if (!harness.enabled) {
        throw new CoreError(409, `Node "${n.node_key}" harness is disabled: ${n.harness_id}`, 'harness_scope');
      }
      const adapter = this.core.adapters.get(harness.adapterKind);
      let binVersion = versionCache.get(harness.harnessId);
      if (!binVersion) {
        try {
          binVersion = await adapter.probeBinaryVersion(harness);
        } catch (err) {
          throw new CoreError(
            422,
            `Node "${n.node_key}" failed binary probe for harness "${harness.harnessId}": ${err instanceof Error ? err.message : String(err)}`,
            'capability_unmeasurable',
          );
        }
        versionCache.set(harness.harnessId, binVersion);
      }
      const caps = this.core.harnesses.lookupCapabilities(harness.harnessId, binVersion, env);
      const agent = n.agent_id && n.agent_version
        ? this.core.agents.select(n.agent_id, n.agent_version, goal.project_id)
        : undefined;
      const gate = evaluateCapabilityGate({
        adapterKind: harness.adapterKind,
        acceptanceKind: n.acceptance_kind,
        capabilities: caps,
        harnessPolicy: harness.policy,
        agentRequireApproval: Boolean(agent?.requireApproval),
      });
      if (!gate.allowed) {
        throw new CoreError(422, `Node "${n.node_key}" (${n.title}): ${gate.reason}`, gate.denial);
      }
    }

    const ts = this.now();
    this.core.storage.transaction(() => {
      const res = this.core.storage.db.prepare(`
        UPDATE goals
        SET state = 'running', started_at = ?, ended_at = NULL, dispatch_paused = 0, error = NULL, version = version + 1
        WHERE id = ? AND state = 'awaiting_approval' AND version = ?
      `).run(ts, goalId, expectedVersion);
      if (Number(res.changes) !== 1) {
        throw new CoreError(409, 'Goal changed concurrently while starting');
      }
      this.core.events.emit({
        type: 'goal.started',
        projectId: goal.project_id,
        payload: { goalId, nodeCount: nodes.length },
      });
    });

    await this.advanceGoal(goalId);
    return this.getGoalDetail(goalId);
  }

  onRunSettled(runId: string): void {
    const row = this.core.storage.db
      .prepare('SELECT goal_id FROM goal_nodes WHERE latest_run_id = ? LIMIT 1')
      .get(runId) as { goal_id: string } | undefined;
    if (!row) return;
    void this.advanceGoal(row.goal_id).catch(() => {});
  }

  advanceActiveGoals(): void {
    const rows = this.core.storage.db
      .prepare("SELECT id FROM goals WHERE state = 'running' ORDER BY created_at ASC")
      .all() as Array<{ id: string }>;
    for (const r of rows) {
      void this.advanceGoal(r.id).catch(() => {});
    }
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

    // 1. Check hard wall-clock & cost budget envelopes
    const elapsedMs = goal.started_at ? Math.max(0, nowTs - goal.started_at) : 0;
    const costRow = this.core.storage.db.prepare(`
      SELECT COALESCE(SUM(r.cost_micro_usd), 0) AS c
      FROM goal_nodes n
      JOIN task_runs r ON r.task_id = n.task_id
      WHERE n.goal_id = ? AND n.task_id IS NOT NULL
    `).get(goalId) as { c: number };
    const totalCost = Number(costRow.c);
    const overWall = elapsedMs > budget.maxWallMs;
    const overCost = budget.maxCostMicroUsd !== null && budget.maxCostMicroUsd !== undefined && totalCost > budget.maxCostMicroUsd;
    if (overWall || overCost) {
      const reason = overWall
        ? `Goal wall-clock budget exceeded (${elapsedMs}ms > ${budget.maxWallMs}ms)`
        : `Goal cost budget exceeded (${totalCost} > ${budget.maxCostMicroUsd} micro-USD)`;
      this.haltGoalForBudget(goalId, reason);
      return;
    }

    const project = this.core.projects.get(goal.project_id);
    const nodes = this.getNodes(goalId);
    const edges = this.getEdges(goalId);
    const retryQueue: Array<{ nodeId: string; harnessId: string; reworkNote?: string; isRework: boolean }> = [];

    // 2. Sync any active node whose latest TaskRun has reached a terminal state
    for (const node of nodes) {
      if (!ACTIVE_NODE_STATES.has(node.state) || !node.latest_run_id) continue;
      const run = this.core.storage.db
        .prepare('SELECT * FROM task_runs WHERE id = ?')
        .get(node.latest_run_id) as TaskRunRow | undefined;
      if (!run) continue;
      if (['queued', 'starting', 'running', 'waiting_approval'].includes(run.state)) continue;

      // Determine node-level truth checks if configured (otherwise fall back to Slice 1 verdict)
      const nodeChecks = JSON.parse(node.checks_json) as EvalCheckSpec[];
      let truthVerdict: TruthVerdictLevel | null = null;
      let truthFailureDetail: string | null = null;

      if (run.state === 'succeeded') {
        if (nodeChecks.length > 0 && run.result_tree_sha) {
          const diff = await this.core.getRunDiff(run.id);
          const scopeHints = JSON.parse(node.scope_hints_json) as string[];
          const results = await evaluateChecksAgainstSnapshot({
            ledger: this.core.ledger,
            workspaceRoot: project.workspace_root,
            runBase: run.run_base,
            resultTreeSha: run.result_tree_sha,
            diff,
            checks: nodeChecks,
            fallbackScopePaths: scopeHints,
            allowUnscopedPathsPass: true,
          });
          const failed = results.filter((r) => !r.passed);
          if (failed.length > 0) {
            truthVerdict = 'red';
            truthFailureDetail = failed.map((f) => `${f.kind}: ${f.detail}`).join('; ').slice(0, 600);
          } else {
            truthVerdict = 'green';
          }
        } else {
          const existingVerdict = this.core.getRunTruthVerdict(run.id);
          truthVerdict = existingVerdict?.verdict ?? null;
          if (existingVerdict?.verdict === 'red') {
            truthFailureDetail = existingVerdict.reasons.join(', ').slice(0, 600);
          }
        }
      }

      const denialRow = this.core.storage.db
        .prepare('SELECT COUNT(*) AS c FROM security_audit WHERE run_id = ?')
        .get(run.id) as { c: number };
      const auditDenials = Number(denialRow.c);
      const rejectedApproval = Boolean(
        this.core.storage.db
          .prepare("SELECT 1 FROM approvals WHERE run_id = ? AND state IN ('rejected','expired') LIMIT 1")
          .get(run.id),
      );

      // Success path: run succeeded, no red truth verdict, no security_audit denials
      if (run.state === 'succeeded' && truthVerdict !== 'red' && auditDenials === 0) {
        this.core.storage.transaction(() => {
          this.core.storage.db.prepare(`
            UPDATE goal_nodes
            SET state = 'succeeded',
                failure_category = NULL,
                failure_detail = NULL,
                artifact_text = ?,
                result_tree_sha = ?,
                ended_at = ?
            WHERE id = ?
          `).run(run.summary ?? '', run.result_tree_sha, nowTs, node.id);
          this.core.events.emit({
            type: 'goal.node_succeeded',
            projectId: goal.project_id,
            taskId: node.task_id ?? undefined,
            runId: run.id,
            payload: { goalId, nodeId: node.id, nodeKey: node.node_key, outputMode: node.output_mode },
          });
        });
        continue;
      }

      // Failure path: deterministic 2 × 5 policy matrix
      const category = classifyNodeFailure({
        runState: run.state,
        errorText: run.error,
        truthVerdict,
        auditDenialCount: auditDenials,
        approvalRejectedOrExpired: rejectedApproval,
      });
      const detail = (truthFailureDetail ?? run.error ?? `run ended in state=${run.state}`).slice(0, 600);
      const transientRetriesUsed = Math.max(0, node.attempt_count - 1 - node.rework_count);
      const decision = decideNodeFailureAction({
        criticality: node.criticality,
        category,
        transientRetriesUsed,
        reworkAttemptsUsed: node.rework_count,
        budget,
        hasFallbackHarness: Boolean(node.fallback_harness_id),
      });

      if (decision.kind === 'retry' || decision.kind === 'rework') {
        const nextHarness = decision.useFallbackHarness && node.fallback_harness_id
          ? node.fallback_harness_id
          : node.harness_id;
        this.core.storage.transaction(() => {
          this.core.storage.db.prepare(`
            UPDATE goal_nodes
            SET state = 'retrying',
                failure_category = ?,
                failure_detail = ?,
                artifact_text = COALESCE(?, artifact_text),
                result_tree_sha = COALESCE(?, result_tree_sha)
            WHERE id = ?
          `).run(category, detail, run.summary, run.result_tree_sha, node.id);
          this.core.events.emit({
            type: 'goal.node_retrying',
            projectId: goal.project_id,
            runId: run.id,
            payload: { goalId, nodeId: node.id, nodeKey: node.node_key, category, action: decision.kind, harnessId: nextHarness, reason: decision.reason },
          });
        });
        retryQueue.push({
          nodeId: node.id,
          harnessId: nextHarness,
          isRework: decision.kind === 'rework',
          reworkNote: decision.kind === 'rework'
            ? `Previous attempt failed deterministic truth checks (${detail}). Fix the issues directly.`
            : `Previous attempt failed with transient error (${detail}). Complete the sub-goal cleanly.`,
        });
        continue;
      }

      if (decision.kind === 'terminal') {
        this.core.storage.transaction(() => {
          this.core.storage.db.prepare(`
            UPDATE goal_nodes
            SET state = ?,
                failure_category = ?,
                failure_detail = ?,
                artifact_text = COALESCE(?, artifact_text),
                result_tree_sha = COALESCE(?, result_tree_sha),
                ended_at = ?
            WHERE id = ?
          `).run(decision.nextNodeState, category, detail, run.summary, run.result_tree_sha, nowTs, node.id);

          if (decision.blockDownstream) {
            const downstream = collectDownstreamIds(node.id, edges);
            for (const dsId of downstream) {
              this.core.storage.db.prepare(`
                UPDATE goal_nodes
                SET state = 'blocked',
                    failure_detail = COALESCE(failure_detail, ?),
                    ended_at = ?
                WHERE id = ? AND state IN ('pending', 'ready')
              `).run(`Blocked by upstream node "${node.node_key}" (${decision.nextNodeState})`, nowTs, dsId);
            }
          }

          if (decision.pauseGoalDispatch) {
            this.core.storage.db.prepare('UPDATE goals SET dispatch_paused = 1 WHERE id = ?').run(goalId);
          }

          this.core.events.emit({
            type: decision.nextNodeState === 'degraded' ? 'goal.node_degraded' : 'goal.node_failed',
            projectId: goal.project_id,
            taskId: node.task_id ?? undefined,
            runId: run.id,
            payload: {
              goalId,
              nodeId: node.id,
              nodeKey: node.node_key,
              criticality: node.criticality,
              category,
              state: decision.nextNodeState,
              reason: decision.reason,
              detail,
              notifyLevel: decision.notifyLevel,
            },
          });
        });

        if (decision.haltGoal) {
          this.haltGoalForBudget(goalId, `Halted by ${node.node_key}: ${detail}`);
          return;
        }
      }
    }

    // Execute queued retries/reworks synchronously against ControlPlane submit/re-run (respecting goalMaxSlots)
    for (const item of retryQueue) {
      const freshGoal = this.getGoal(goalId);
      if (freshGoal.state !== 'running' || freshGoal.dispatch_paused === 1) break;
      await this.dispatchNodeExecution(freshGoal, item.nodeId, {
        harnessIdOverride: item.harnessId,
        extraNote: item.reworkNote,
        isRework: item.isRework,
      });
    }

    // 3. Dispatch newly ready nodes up to `goalMaxSlots` (unless paused by critical safety denial)
    const freshGoal = this.getGoal(goalId);
    if (freshGoal.state !== 'running') return;
    const latestNodes = this.getNodes(goalId);
    const activeCount = latestNodes.filter((n) => ACTIVE_NODE_STATES.has(n.state)).length;

    if (freshGoal.dispatch_paused === 0 && activeCount < budget.goalMaxSlots) {
      const readyIds = computeReadyNodeIds(latestNodes, edges);
      const available = budget.goalMaxSlots - activeCount;
      for (const nodeId of readyIds.slice(0, available)) {
        await this.dispatchNodeExecution(freshGoal, nodeId);
      }
    }

    // 4. Check completion: all nodes terminal, OR dispatch paused with 0 active nodes
    const finalNodes = this.getNodes(goalId);
    const stillActive = finalNodes.some((n) => ACTIVE_NODE_STATES.has(n.state));
    const allTerminal = finalNodes.every((n) => isNodeTerminal(n.state));
    const pausedAndDrained = freshGoal.dispatch_paused === 1 && !stillActive;

    if (allTerminal || pausedAndDrained) {
      this.finalizeGoalPass(goalId, finalNodes);
    }
  }

  private async buildNodeInstruction(
    goal: GoalRow,
    node: GoalNodeRow,
    allNodes: readonly GoalNodeRow[],
    edges: readonly GoalNodeEdgeRow[],
    extraNote?: string,
  ): Promise<string> {
    const sections: string[] = [
      `# Goal: ${goal.title}`,
      goal.objective,
      '',
      `# Sub-Goal [${node.node_key}]: ${node.title}`,
      node.objective,
    ];
    if (node.deliverable) {
      sections.push('', `## Expected Deliverable\n${node.deliverable}`);
    }
    const scopeHints = JSON.parse(node.scope_hints_json) as string[];
    if (scopeHints.length > 0) {
      sections.push('', `## Suggested Focus Paths (hints)\n${scopeHints.join(', ')}`);
    }
    if (node.output_mode === 'artifact') {
      sections.push(
        '',
        '## Execution Mode: Read-Only Artifact Report',
        'Do NOT modify repository files. Return a clear, structured Markdown report in your final summary.',
      );
    }

    if (node.context_mode !== 'isolated') {
      const upstreamIds = edges.filter((e) => e.to_node_id === node.id).map((e) => e.from_node_id);
      const byId = new Map(allNodes.map((n) => [n.id, n]));
      const upstreamBlocks: string[] = [];
      for (const upId of upstreamIds) {
        const up = byId.get(upId);
        if (!up) continue;
        if (node.context_mode === 'blind-diff' && up.latest_run_id && up.result_tree_sha) {
          const diff = await this.core.getRunDiff(up.latest_run_id).catch(() => null);
          const verdict = this.core.getRunTruthVerdict(up.latest_run_id);
          upstreamBlocks.push([
            `### Upstream [${up.node_key}] ${up.title} (state=${up.state}, blind-diff)`,
            verdict ? `Host truth: ${verdict.verdict} (${verdict.passedChecks}/${verdict.totalChecks})` : 'Host truth: unverified',
            diff ? `Changed files: ${diff.changedFiles.join(', ') || '(none)'}\n\`\`\`diff\n${diff.diff.slice(0, 6_000)}\n\`\`\`` : '(diff unavailable)',
          ].join('\n'));
        } else {
          upstreamBlocks.push([
            `### Upstream [${up.node_key}] ${up.title} (state=${up.state})`,
            up.artifact_text ? up.artifact_text.slice(0, 3_000) : (up.failure_detail ?? '(no summary)'),
          ].join('\n'));
        }
      }
      if (upstreamBlocks.length > 0) {
        sections.push('', '## Upstream Context', ...upstreamBlocks);
      }
    }

    if (extraNote) {
      sections.push('', `## Retry / Rework Note\n${extraNote}`);
    }
    return sections.join('\n');
  }

  private async dispatchNodeExecution(
    goal: GoalRow,
    nodeId: string,
    options: { harnessIdOverride?: string; extraNote?: string; isRework?: boolean } = {},
  ): Promise<void> {
    const allNodes = this.getNodes(goal.id);
    const edges = this.getEdges(goal.id);
    const node = allNodes.find((n) => n.id === nodeId);
    if (!node) return;

    const harnessId = options.harnessIdOverride ?? node.harness_id;
    const harness = this.core.harnesses.current(harnessId);
    const instruction = await this.buildNodeInstruction(goal, node, allNodes, edges, options.extraNote);
    const scopeHints = JSON.parse(node.scope_hints_json) as string[];
    const needsPaths = harness.adapterKind === 'proposal' || node.acceptance_kind === 'byte-review';
    const paths = scopeHints.length > 0 ? scopeHints : (needsPaths ? ['README.md'] : []);

    const nextAttempt = node.attempt_count + 1;
    const nextRework = node.rework_count + (options.isRework ? 1 : 0);
    const idempotencyKey = `goal-${goal.id.slice(0, 8)}-${node.node_key}-a${nextAttempt}-${randomUUID().slice(0, 6)}`;
    const submitted = await this.core.submitTask(
      {
        projectId: goal.project_id,
        title: `[${goal.title.slice(0, 40)} · ${node.node_key}] ${node.title}`,
        description: instruction,
        acceptance: node.deliverable || node.title,
        acceptanceKind: harness.adapterKind === 'proposal' ? 'byte-review' : node.acceptance_kind,
        paths,
        harnessId,
        agentId: node.agent_id ?? undefined,
        agentVersion: node.agent_version ?? undefined,
      },
      idempotencyKey,
    );

    const ts = this.now();
    this.core.storage.transaction(() => {
      this.core.storage.db.prepare(`
        UPDATE goal_nodes
        SET task_id = ?,
            latest_run_id = ?,
            state = 'running',
            attempt_count = ?,
            rework_count = ?,
            started_at = COALESCE(started_at, ?),
            ended_at = NULL
        WHERE id = ?
      `).run(submitted.taskId, submitted.runId, nextAttempt, nextRework, ts, node.id);
      this.core.events.emit({
        type: 'goal.node_dispatched',
        projectId: goal.project_id,
        taskId: submitted.taskId,
        runId: submitted.runId,
        payload: { goalId: goal.id, nodeId: node.id, nodeKey: node.node_key, attempt: nextAttempt, harnessId },
      });
    });
  }

  private buildSummaryMarkdown(goal: GoalRow, nodes: readonly GoalNodeRow[]): string {
    const succeeded = nodes.filter((n) => n.state === 'succeeded');
    const degraded = nodes.filter((n) => n.state === 'degraded');
    const failed = nodes.filter((n) => n.state === 'failed' || n.state === 'blocked_safety');
    const blocked = nodes.filter((n) => n.state === 'blocked');
    const skipped = nodes.filter((n) => n.state === 'skipped');

    const lines: string[] = [
      `# ${goal.title} — 团队执行汇总`,
      '',
      `- 成功：**${succeeded.length}** ｜ 支线降级：**${degraded.length}** ｜ 失败/安全阻断：**${failed.length}** ｜ 受阻：**${blocked.length}** ｜ 跳过：**${skipped.length}**`,
      `- 冻结基线：\`${goal.base_sha.slice(0, 12)}\``,
      '',
      '## 各子目标产出',
    ];

    for (const n of nodes) {
      const badge = `${n.state}${n.criticality === 'optional' ? ' · 支线' : ' · 主线'}`;
      lines.push('', `### [${n.node_key}] ${n.title} (\`${badge}\` · \`${n.output_mode}\`)`);
      if (n.result_tree_sha) {
        lines.push(`- 快照：\`${n.result_tree_sha.slice(0, 12)}\``);
      }
      if (n.failure_category || n.failure_detail) {
        lines.push(`- 异常说明（\`${n.failure_category ?? 'blocked'}\`）：${n.failure_detail ?? '—'}`);
      }
      if (n.artifact_text && n.artifact_text.trim()) {
        lines.push('', n.artifact_text.trim().slice(0, 4_000));
      }
    }
    return lines.join('\n');
  }

  private finalizeGoalPass(goalId: string, nodes: readonly GoalNodeRow[]): void {
    const goal = this.getGoal(goalId);
    const hasCriticalFailure = nodes.some(
      (n) =>
        (n.state === 'failed' || n.state === 'blocked_safety' || n.state === 'blocked')
        && n.criticality === 'critical',
    );
    const hasSafetyPause = goal.dispatch_paused === 1;
    const hasDegraded = nodes.some((n) => n.state === 'degraded' || n.state === 'blocked_safety');
    const nextState: GoalState = hasCriticalFailure || hasSafetyPause ? 'partial_failed' : 'review_required';
    const nextVerdict: TruthVerdictLevel = hasCriticalFailure || hasSafetyPause
      ? 'red'
      : hasDegraded
        ? 'amber'
        : 'green';
    const summaryMd = this.buildSummaryMarkdown(goal, nodes);
    const ts = this.now();

    this.core.storage.transaction(() => {
      this.core.storage.db.prepare(`
        UPDATE goals
        SET state = ?, summary_markdown = ?, verdict = ?, ended_at = ?, version = version + 1
        WHERE id = ? AND state = 'running'
      `).run(nextState, summaryMd, nextVerdict, ts, goalId);
      this.core.events.emit({
        type: nextState === 'partial_failed' ? 'goal.partial_failed' : 'goal.review_required',
        projectId: goal.project_id,
        payload: {
          goalId,
          state: nextState,
          verdict: nextVerdict,
          succeeded: nodes.filter((n) => n.state === 'succeeded').length,
          total: nodes.length,
        },
      });
    });
  }

  private haltGoalForBudget(goalId: string, reason: string): void {
    const goal = this.getGoal(goalId);
    const nodes = this.getNodes(goalId);
    const ts = this.now();
    const toAbort: string[] = [];

    this.core.storage.transaction(() => {
      for (const n of nodes) {
        if (ACTIVE_NODE_STATES.has(n.state) && n.latest_run_id) {
          const outcome = this.core.cancelRunInTx(n.latest_run_id, ts, 'goal:budget_halt');
          if (outcome === 'aborting') toAbort.push(n.latest_run_id);
          this.core.storage.db.prepare(`
            UPDATE goal_nodes
            SET state = 'failed', failure_category = 'budget_or_cancelled', failure_detail = ?, ended_at = ?
            WHERE id = ?
          `).run(reason, ts, n.id);
        } else if (n.state === 'pending' || n.state === 'ready') {
          this.core.storage.db.prepare(`
            UPDATE goal_nodes
            SET state = 'blocked', failure_category = 'budget_or_cancelled', failure_detail = ?, ended_at = ?
            WHERE id = ?
          `).run(reason, ts, n.id);
        }
      }
      const updatedNodes = this.getNodes(goalId);
      const summaryMd = this.buildSummaryMarkdown(goal, updatedNodes);
      this.core.storage.db.prepare(`
        UPDATE goals
        SET state = 'halted_budget', error = ?, summary_markdown = ?, verdict = 'red',
            dispatch_paused = 1, ended_at = ?, version = version + 1
        WHERE id = ?
      `).run(reason, summaryMd, ts, goalId);
      this.core.events.emit({
        type: 'goal.halted_budget',
        projectId: goal.project_id,
        payload: { goalId, reason },
      });
    });
    if (toAbort.length > 0) this.core.abortActiveRunHandles(toAbort);
  }

  async retryNode(
    goalId: string,
    nodeId: string,
    options: { harnessId?: string; instruction?: string } = {},
  ): Promise<GoalDetailView> {
    const goal = this.getGoal(goalId);
    if (!['running', 'partial_failed', 'conflict_escalated', 'review_required'].includes(goal.state)) {
      throw new CoreError(409, `Cannot retry node when goal is in state: ${goal.state}`);
    }
    const nodes = this.getNodes(goalId);
    const edges = this.getEdges(goalId);
    const node = nodes.find((n) => n.id === nodeId);
    if (!node) throw new CoreError(404, `Goal node not found: ${nodeId}`);
    if (ACTIVE_NODE_STATES.has(node.state)) {
      throw new CoreError(409, `Node "${node.node_key}" is already active`);
    }

    const nextHarnessId = options.harnessId?.trim() || node.harness_id;
    const h = this.core.harnesses.current(nextHarnessId);
    if (!h.enabled) throw new CoreError(409, `Harness disabled: ${nextHarnessId}`, 'harness_scope');

    this.core.storage.transaction(() => {
      this.core.storage.db.prepare(`
        UPDATE goal_nodes
        SET harness_id = ?,
            objective = COALESCE(?, objective),
            state = 'pending',
            failure_category = NULL,
            failure_detail = NULL,
            ended_at = NULL
        WHERE id = ?
      `).run(nextHarnessId, options.instruction?.trim() || null, node.id);

      // Unblock downstream nodes that were only blocked due to upstream failure
      for (const dsId of collectDownstreamIds(node.id, edges)) {
        this.core.storage.db.prepare(`
          UPDATE goal_nodes
          SET state = 'pending', failure_detail = NULL, ended_at = NULL
          WHERE id = ? AND state = 'blocked'
        `).run(dsId);
      }

      this.core.storage.db.prepare(`
        UPDATE goals
        SET state = 'running', dispatch_paused = 0, ended_at = NULL, error = NULL, version = version + 1
        WHERE id = ?
      `).run(goalId);
    });

    await this.advanceGoal(goalId);
    return this.getGoalDetail(goalId);
  }

  async skipNode(goalId: string, nodeId: string): Promise<GoalDetailView> {
    const goal = this.getGoal(goalId);
    if (!['running', 'partial_failed', 'conflict_escalated', 'review_required'].includes(goal.state)) {
      throw new CoreError(409, `Cannot skip node when goal is in state: ${goal.state}`);
    }
    const nodes = this.getNodes(goalId);
    const edges = this.getEdges(goalId);
    const node = nodes.find((n) => n.id === nodeId);
    if (!node) throw new CoreError(404, `Goal node not found: ${nodeId}`);
    if (ACTIVE_NODE_STATES.has(node.state)) {
      throw new CoreError(409, `Stop active node "${node.node_key}" before skipping`);
    }
    const ts = this.now();

    this.core.storage.transaction(() => {
      this.core.storage.db.prepare(`
        UPDATE goal_nodes
        SET state = 'skipped', ended_at = ?
        WHERE id = ?
      `).run(ts, node.id);

      for (const dsId of collectDownstreamIds(node.id, edges)) {
        this.core.storage.db.prepare(`
          UPDATE goal_nodes
          SET state = 'pending', failure_detail = NULL, ended_at = NULL
          WHERE id = ? AND state = 'blocked'
        `).run(dsId);
      }

      this.core.storage.db.prepare(`
        UPDATE goals
        SET state = 'running', dispatch_paused = 0, ended_at = NULL, version = version + 1
        WHERE id = ?
      `).run(goalId);
    });

    await this.advanceGoal(goalId);
    return this.getGoalDetail(goalId);
  }

  stopGoal(goalId: string): GoalDetailView {
    const goal = this.getGoal(goalId);
    if (['completed', 'cancelled'].includes(goal.state)) {
      return this.getGoalDetail(goalId);
    }
    const nodes = this.getNodes(goalId);
    const ts = this.now();
    const toAbort: string[] = [];

    this.core.storage.transaction(() => {
      for (const n of nodes) {
        if (ACTIVE_NODE_STATES.has(n.state) && n.latest_run_id) {
          const outcome = this.core.cancelRunInTx(n.latest_run_id, ts, 'goal:stop');
          if (outcome === 'aborting') toAbort.push(n.latest_run_id);
          this.core.storage.db.prepare(`
            UPDATE goal_nodes
            SET state = 'failed', failure_category = 'budget_or_cancelled', failure_detail = 'Stopped by owner', ended_at = ?
            WHERE id = ?
          `).run(ts, n.id);
        } else if (n.state === 'pending' || n.state === 'ready') {
          this.core.storage.db.prepare(`
            UPDATE goal_nodes
            SET state = 'skipped', failure_detail = 'Goal cancelled', ended_at = ?
            WHERE id = ?
          `).run(ts, n.id);
        }
      }
      this.core.storage.db.prepare(`
        UPDATE goals
        SET state = 'cancelled', dispatch_paused = 1, ended_at = ?, version = version + 1
        WHERE id = ?
      `).run(ts, goalId);
      this.core.events.emit({
        type: 'goal.cancelled',
        projectId: goal.project_id,
        payload: { goalId },
      });
    });

    if (toAbort.length > 0) this.core.abortActiveRunHandles(toAbort);
    return this.getGoalDetail(goalId);
  }

  acceptGoal(goalId: string, decidedBy = 'owner'): GoalDetailView {
    const goal = this.getGoal(goalId);
    if (!['review_required', 'partial_failed'].includes(goal.state)) {
      throw new CoreError(409, `Cannot accept goal in state: ${goal.state}`);
    }
    const ts = this.now();
    this.core.storage.transaction(() => {
      this.core.storage.db.prepare(`
        UPDATE goals SET state = 'completed', ended_at = COALESCE(ended_at, ?), version = version + 1 WHERE id = ?
      `).run(ts, goalId);
      this.core.events.emit({
        type: 'goal.completed',
        projectId: goal.project_id,
        payload: { goalId, decidedBy, verdict: goal.verdict },
      });
    });
    return this.getGoalDetail(goalId);
  }

  listGoals(projectId?: string): GoalListItem[] {
    const rows = this.core.storage.db.prepare(`
      SELECT g.*, p.name AS project_name
      FROM goals g
      JOIN projects p ON p.id = g.project_id
      WHERE (? IS NULL OR g.project_id = ?)
      ORDER BY
        CASE g.state
          WHEN 'awaiting_approval' THEN 0
          WHEN 'conflict_escalated' THEN 0
          WHEN 'partial_failed' THEN 0
          WHEN 'review_required' THEN 0
          WHEN 'running' THEN 1
          WHEN 'reducing' THEN 1
          WHEN 'drafting' THEN 1
          ELSE 2
        END,
        g.created_at DESC
      LIMIT 100
    `).all(projectId ?? null, projectId ?? null) as unknown as Array<GoalRow & { project_name: string }>;

    const countStmt = this.core.storage.db.prepare(
      'SELECT state, COUNT(*) AS c FROM goal_nodes WHERE goal_id = ? GROUP BY state',
    );

    return rows.map((g) => {
      const grouped = countStmt.all(g.id) as Array<{ state: string; c: number }>;
      const counts = { total: 0, succeeded: 0, running: 0, degraded: 0, failed: 0, blocked: 0, pending: 0, skipped: 0 };
      for (const row of grouped) {
        const c = Number(row.c);
        counts.total += c;
        if (row.state === 'succeeded') counts.succeeded += c;
        else if (row.state === 'running' || row.state === 'retrying') counts.running += c;
        else if (row.state === 'degraded') counts.degraded += c;
        else if (row.state === 'failed' || row.state === 'blocked_safety') counts.failed += c;
        else if (row.state === 'blocked') counts.blocked += c;
        else if (row.state === 'skipped') counts.skipped += c;
        else counts.pending += c;
      }
      return {
        ...g,
        budget: parseBudget(g.budget_json, this.maxConcurrentRuns),
        node_counts: counts,
      };
    });
  }

  getGoalDetail(goalId: string): GoalDetailView {
    const goal = this.core.storage.db.prepare(`
      SELECT g.*, p.name AS project_name
      FROM goals g
      JOIN projects p ON p.id = g.project_id
      WHERE g.id = ?
    `).get(goalId) as (GoalRow & { project_name: string }) | undefined;
    if (!goal) throw new CoreError(404, `Goal not found: ${goalId}`);

    const rawNodes = this.core.storage.db.prepare(`
      SELECT n.*,
             r.state AS run_state,
             r.duration_ms,
             r.token_in,
             r.token_out,
             r.token_source,
             r.cost_micro_usd,
             r.write_enforcement,
             v.verdict AS truth_verdict,
             v.passed_checks AS truth_passed,
             v.total_checks AS truth_total
      FROM goal_nodes n
      LEFT JOIN task_runs r ON r.id = n.latest_run_id
      LEFT JOIN run_truth_verdicts v ON v.run_id = n.latest_run_id
      WHERE n.goal_id = ?
      ORDER BY n.ordinal ASC
    `).all(goalId) as unknown as Array<GoalNodeRow & {
      run_state: string | null;
      duration_ms: number | null;
      token_in: number | null;
      token_out: number | null;
      token_source: string | null;
      cost_micro_usd: number | null;
      write_enforcement: string | null;
      truth_verdict: TruthVerdictLevel | null;
      truth_passed: number | null;
      truth_total: number | null;
    }>;

    const edges = this.getEdges(goalId);
    const mergeAttempts = this.core.storage.db
      .prepare('SELECT * FROM goal_merge_attempts WHERE goal_id = ? ORDER BY round ASC')
      .all(goalId) as unknown as GoalMergeAttemptRow[];

    const layers = computeNodeLayers(rawNodes, edges);
    const keyById = new Map(rawNodes.map((n) => [n.id, n.node_key]));
    const costRow = this.core.storage.db.prepare(`
      SELECT COALESCE(SUM(r.cost_micro_usd), 0) AS c
      FROM goal_nodes n
      JOIN task_runs r ON r.task_id = n.task_id
      WHERE n.goal_id = ? AND n.task_id IS NOT NULL
    `).get(goalId) as { c: number };

    const budget = parseBudget(goal.budget_json, this.maxConcurrentRuns);
    const nodes = rawNodes.map((n) => {
      const dependsOn = edges.filter((e) => e.to_node_id === n.id).map((e) => e.from_node_id);
      const {
        run_state,
        duration_ms,
        token_in,
        token_out,
        token_source,
        cost_micro_usd,
        write_enforcement,
        truth_verdict,
        truth_passed,
        truth_total,
        ...baseNode
      } = n;
      return {
        ...baseNode,
        layer: layers[n.id] ?? 0,
        dependsOn,
        dependsOnKeys: dependsOn.map((id) => keyById.get(id)).filter((k): k is string => Boolean(k)),
        scopeHints: JSON.parse(n.scope_hints_json) as string[],
        checks: JSON.parse(n.checks_json) as EvalCheckSpec[],
        runState: run_state,
        durationMs: duration_ms,
        tokenIn: token_in,
        tokenOut: token_out,
        tokenSource: token_source,
        costMicroUsd: cost_micro_usd,
        writeEnforcement: write_enforcement,
        truthVerdict: truth_verdict,
        truthPassed: truth_passed,
        truthTotal: truth_total,
      };
    });

    const elapsedMs = goal.started_at
      ? Math.max(0, (goal.ended_at ?? this.now()) - goal.started_at)
      : 0;

    return {
      goal: { ...goal, budget },
      nodes,
      edges,
      mergeAttempts,
      budgetUsage: {
        elapsedMs,
        activeSlots: rawNodes.filter((n) => ACTIVE_NODE_STATES.has(n.state)).length,
        totalCostMicroUsd: Number(costRow.c),
        nodeCount: rawNodes.length,
      },
    };
  }

  /** Helper for tests & CLI `--wait`: waits until the goal leaves `'running'` state. */
  async waitForGoalSettled(goalId: string, timeoutMs = 30_000): Promise<GoalDetailView> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await this.advanceGoal(goalId);
      const g = this.getGoal(goalId);
      if (g.state !== 'running' && g.state !== 'reducing') {
        return this.getGoalDetail(goalId);
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for goal ${goalId} to settle`);
  }
}
