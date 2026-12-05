import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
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
  type HarnessRevision,
  type SessionRow,
  type TaskRunRow,
  type TruthVerdictLevel,
} from '../../domain/types.js';
import type { ControlPlane, ForkVariantInput } from '../control-plane.js';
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

export interface GoalNodeAuditDetail {
  seq: number;
  operation: string;
  reason: string;
  severity: 'hard' | 'advisory';
  toolName: string | null;
  message: string | null;
  occurredAt: number;
}

export interface GoalNodeRunSummary {
  id: string;
  attemptNo: number;
  harnessId: string;
  state: string;
  durationMs: number | null;
  tokenIn: number | null;
  tokenOut: number | null;
  tokenSource: string | null;
  costMicroUsd: number | null;
  toolCallCount: number;
  hardDenialCount: number;
  advisoryAuditCount: number;
  hasSummary: boolean;
  summaryLen: number;
  resultTreeSha: string | null;
  error: string | null;
  experimentGroupId: string | null;
  canResumeL1: boolean;
  canResumeL2: boolean;
  createdAt: number;
  endedAt: number | null;
}

export interface GoalNodeCheckpointItem {
  runId: string;
  attemptNo: number;
  harnessId: string;
  seq: number;
  treeSha: string;
  trigger: string | null;
  occurredAt: number;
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
    advisoryAuditOnly: boolean;
    auditDetails: GoalNodeAuditDetail[];
    pendingExperimentGroupId: string | null;
    totalToolCalls: number;
    totalTokenIn: number;
    totalTokenOut: number;
    totalCostMicroUsd: number;
    hasContextDeltaEstimate: boolean;
    runs: GoalNodeRunSummary[];
    checkpoints: GoalNodeCheckpointItem[];
  }>;
  edges: GoalNodeEdgeRow[];
  mergeAttempts: GoalMergeAttemptRow[];
  budgetUsage: {
    elapsedMs: number;
    maxWallMs: number;
    activeSlots: number;
    totalCostMicroUsd: number;
    totalToolCalls: number;
    totalTokenIn: number;
    totalTokenOut: number;
    hasContextDeltaEstimate: boolean;
    nodeCount: number;
  };
}

const ACTIVE_NODE_STATES = new Set(['running', 'retrying']);
const EDITABLE_GOAL_STATES = new Set<GoalState>(['drafting', 'awaiting_approval']);
const RECOVERABLE_GOAL_STATES = new Set<GoalState>([
  'running',
  'partial_failed',
  'conflict_escalated',
  'review_required',
  'halted_budget',
]);
const HARD_DENIAL_REASONS = new Set([
  'capability_unmeasured',
  'capability_unmeasurable',
  'capability_gate_blocked',
  'file_scope',
  'project_scope',
  'session_scope',
  'approval_scope',
  'agent_scope',
  'harness_scope',
  'skill_scope',
  'lock_fenced',
]);
const HARD_DENIAL_OPS = new Set([
  'execute_run',
  'apply_proposal',
  'resume_approval_lock',
  'request_permission',
]);

function tierSortRank(h: HarnessRevision): number {
  const t = h.policy.pricingTier;
  if (t === 'local') return 0;
  if (t === 'free') return 1;
  if (h.adapterKind === 'fake') return 0;
  return 2;
}

function pickDefaultPlannerHarness(harnesses: readonly HarnessRevision[]): HarnessRevision | undefined {
  const enabled = harnesses.filter((h) => h.enabled);
  if (enabled.length === 0) return undefined;
  return [...enabled].sort((a, b) => {
    const tierDiff = tierSortRank(a) - tierSortRank(b);
    if (tierDiff !== 0) return tierDiff;
    const kindA = a.adapterKind === 'proposal' ? 0 : 1;
    const kindB = b.adapterKind === 'proposal' ? 0 : 1;
    return kindA - kindB;
  })[0];
}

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
      || pickDefaultPlannerHarness(availableHarnesses)?.harnessId;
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

  private classifyRunAudits(runId: string): {
    hardDenialCount: number;
    advisoryAuditCount: number;
    totalCount: number;
    details: GoalNodeAuditDetail[];
  } {
    const rows = this.core.storage.db.prepare(`
      SELECT seq, operation, reason, occurred_at
      FROM security_audit
      WHERE run_id = ?
      ORDER BY seq ASC
    `).all(runId) as Array<{ seq: number; operation: string; reason: string; occurred_at: number }>;

    if (rows.length === 0) {
      return { hardDenialCount: 0, advisoryAuditCount: 0, totalCount: 0, details: [] };
    }

    const errEvents = this.core.storage.db.prepare(`
      SELECT seq, payload_json
      FROM task_run_events
      WHERE run_id = ? AND kind = 'error'
      ORDER BY seq ASC
    `).all(runId) as Array<{ seq: number; payload_json: string | null }>;
    const parsedErrs = errEvents.map((e) => {
      try {
        return JSON.parse(e.payload_json ?? '{}') as { denial?: string; toolName?: string; message?: string };
      } catch {
        return {};
      }
    });

    let hardDenialCount = 0;
    let advisoryAuditCount = 0;
    const details: GoalNodeAuditDetail[] = [];
    let errCursor = 0;
    for (const r of rows) {
      const isHard = HARD_DENIAL_OPS.has(r.operation) || HARD_DENIAL_REASONS.has(r.reason);
      if (isHard) hardDenialCount += 1;
      else advisoryAuditCount += 1;
      let matched: { toolName?: string; message?: string } | undefined;
      for (let i = errCursor; i < parsedErrs.length; i += 1) {
        if (parsedErrs[i]?.denial === r.reason) {
          matched = parsedErrs[i];
          errCursor = i + 1;
          break;
        }
      }
      if (details.length < 12) {
        details.push({
          seq: r.seq,
          operation: r.operation,
          reason: r.reason,
          severity: isHard ? 'hard' : 'advisory',
          toolName: typeof matched?.toolName === 'string' ? matched.toolName : null,
          message: typeof matched?.message === 'string' ? matched.message.slice(0, 260) : null,
          occurredAt: r.occurred_at,
        });
      }
    }
    return { hardDenialCount, advisoryAuditCount, totalCount: rows.length, details };
  }

  private isRunTimedOut(run: TaskRunRow): boolean {
    const row = this.core.storage.db.prepare(`
      SELECT payload_json FROM task_run_events
      WHERE run_id = ? AND kind = 'error'
      ORDER BY seq DESC LIMIT 3
    `).all(run.id) as Array<{ payload_json: string | null }>;
    for (const r of row) {
      if (!r.payload_json) continue;
      try {
        const parsed = JSON.parse(r.payload_json) as { isTimeout?: boolean };
        if (parsed.isTimeout === true) return true;
      } catch {
        // ignore
      }
    }
    return (run.state === 'interrupted' || run.state === 'failed')
      && /\b(idle timed out|timed out after \d+ms)\b/i.test(run.error ?? '');
  }

  private inspectRunResumability(run: TaskRunRow): { canResumeL1: boolean; canResumeL2: boolean } {
    if (run.state !== 'interrupted' && run.state !== 'failed') {
      return { canResumeL1: false, canResumeL2: false };
    }
    const session = this.core.storage.db
      .prepare('SELECT native_session_id, worktree_path FROM sessions WHERE id = ?')
      .get(run.session_id) as Pick<SessionRow, 'native_session_id' | 'worktree_path'> | undefined;
    const caps = this.core.harnesses.lookupCapabilities(run.harness_id, run.harness_bin_version, currentEnvPlatform());
    const canResumeL1 = Boolean(
      session
      && caps.sessionLoad
      && session.native_session_id
      && existsSync(session.worktree_path),
    );
    const canResumeL2 = Boolean(
      this.core.storage.db
        .prepare("SELECT 1 FROM task_run_events WHERE run_id = ? AND kind = 'checkpoint' AND tree_sha IS NOT NULL LIMIT 1")
        .get(run.id),
    );
    return { canResumeL1, canResumeL2 };
  }

  /**
   * Unblocks `blocked` nodes ONLY when no transitive `critical` upstream ancestor remains failed / blocked_safety.
   */
  private reconcileBlockedDownstreamInTx(goalId: string): void {
    const nodes = this.getNodes(goalId);
    const edges = this.getEdges(goalId);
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
        this.core.storage.db.prepare(`
          UPDATE goal_nodes
          SET state = 'pending', failure_detail = NULL, ended_at = NULL
          WHERE id = ? AND state = 'blocked'
        `).run(n.id);
      }
    }
  }

  private hasActiveCriticalSafetyBlock(goalId: string): boolean {
    const row = this.core.storage.db.prepare(`
      SELECT 1 FROM goal_nodes
      WHERE goal_id = ? AND criticality = 'critical' AND state = 'blocked_safety'
      LIMIT 1
    `).get(goalId);
    return Boolean(row);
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
    const node = this.core.storage.db
      .prepare('SELECT * FROM goal_nodes WHERE task_id = ? LIMIT 1')
      .get(taskId) as GoalNodeRow | undefined;
    if (!node) return;
    const goal = this.core.storage.db
      .prepare('SELECT * FROM goals WHERE id = ?')
      .get(node.goal_id) as GoalRow | undefined;
    if (!goal || ['completed', 'cancelled', 'drafting', 'awaiting_approval'].includes(goal.state)) return;
    const run = this.core.storage.db
      .prepare('SELECT attempt_no, harness_id FROM task_runs WHERE id = ?')
      .get(runId) as { attempt_no: number; harness_id: string } | undefined;
    if (!run) return;

    const ts = this.now();
    this.core.storage.transaction(() => {
      const nextAttempt = Math.max(node.attempt_count, Number(run.attempt_no));
      this.core.storage.db.prepare(`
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

      this.reconcileBlockedDownstreamInTx(goal.id);

      const keepPaused = this.hasActiveCriticalSafetyBlock(goal.id) ? 1 : 0;
      this.core.storage.db.prepare(`
        UPDATE goals
        SET state = 'running', dispatch_paused = ?, ended_at = NULL, error = NULL, version = version + 1
        WHERE id = ?
      `).run(keepPaused, goal.id);

      this.core.events.emit({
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
   * syncs the winning/accepted run into `goal_nodes`, unblocks downstream, and resumes DAG progression!
   */
  onTaskAccepted(taskId: string, runId: string): void {
    const node = this.core.storage.db
      .prepare('SELECT * FROM goal_nodes WHERE task_id = ? LIMIT 1')
      .get(taskId) as GoalNodeRow | undefined;
    if (!node) return;
    const goal = this.core.storage.db
      .prepare('SELECT * FROM goals WHERE id = ?')
      .get(node.goal_id) as GoalRow | undefined;
    if (!goal || ['completed', 'cancelled', 'drafting', 'awaiting_approval'].includes(goal.state)) return;
    const run = this.core.storage.db
      .prepare('SELECT * FROM task_runs WHERE id = ?')
      .get(runId) as TaskRunRow | undefined;
    if (!run) return;

    const ts = this.now();
    this.core.storage.transaction(() => {
      this.core.storage.db.prepare(`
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

      this.reconcileBlockedDownstreamInTx(goal.id);

      const keepPaused = this.hasActiveCriticalSafetyBlock(goal.id) ? 1 : 0;
      this.core.storage.db.prepare(`
        UPDATE goals
        SET state = 'running', dispatch_paused = ?, ended_at = NULL, error = NULL, version = version + 1
        WHERE id = ?
      `).run(keepPaused, goal.id);

      this.core.events.emit({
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

    void this.advanceGoal(goal.id).catch(() => {});
  }

  onRunSettled(runId: string): void {
    // Lookup by `task_id` (not only `latest_run_id`) so Workbench Fork / Resume / Experiment runs ALWAYS wake the Goal!
    const row = this.core.storage.db.prepare(`
      SELECT n.goal_id
      FROM task_runs r
      JOIN goal_nodes n ON n.task_id = r.task_id
      WHERE r.id = ?
      LIMIT 1
    `).get(runId) as { goal_id: string } | undefined;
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
    const overWall = budget.maxWallMs > 0 && elapsedMs > budget.maxWallMs;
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
    const retryQueue: Array<{
      nodeId: string;
      harnessId: string;
      reworkNote?: string;
      isRework: boolean;
      preferResumeRunId?: string;
    }> = [];

    // 2. Sync any active node whose latest TaskRun (or experiment group) has reached a terminal state
    for (const node of nodes) {
      if (!ACTIVE_NODE_STATES.has(node.state) || !node.latest_run_id) continue;
      let run = this.core.storage.db
        .prepare('SELECT * FROM task_runs WHERE id = ?')
        .get(node.latest_run_id) as TaskRunRow | undefined;
      if (!run) continue;

      // Guard undecided Fork-Run experiment groups: wait for all variants + human winner pick (acceptDelivery)
      if (run.experiment_group_id) {
        const exp = this.core.storage.db
          .prepare('SELECT winning_run_id FROM experiment_groups WHERE id = ?')
          .get(run.experiment_group_id) as { winning_run_id: string | null } | undefined;
        if (exp?.winning_run_id) {
          const winner = this.core.storage.db
            .prepare('SELECT * FROM task_runs WHERE id = ?')
            .get(exp.winning_run_id) as TaskRunRow | undefined;
          if (winner) {
            run = winner;
            this.core.storage.db.prepare('UPDATE goal_nodes SET latest_run_id = ? WHERE id = ?').run(winner.id, node.id);
          }
        } else {
          const activeVariant = this.core.storage.db.prepare(`
            SELECT 1 FROM task_runs
            WHERE experiment_group_id = ? AND state IN ('queued','starting','running','waiting_approval')
            LIMIT 1
          `).get(run.experiment_group_id);
          if (activeVariant) continue;
          // All variants settled without winner yet -> park cleanly waiting for owner selection
          const summaryVariant = this.core.storage.db.prepare(`
            SELECT id, summary, result_tree_sha FROM task_runs
            WHERE experiment_group_id = ? AND state = 'succeeded'
            ORDER BY attempt_no DESC LIMIT 1
          `).get(run.experiment_group_id) as { id: string; summary: string | null; result_tree_sha: string | null } | undefined;
          this.core.storage.db.prepare(`
            UPDATE goal_nodes
            SET state = 'blocked',
                failure_category = NULL,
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

      const auditInfo = this.classifyRunAudits(run.id);
      const isTimeout = this.isRunTimedOut(run);
      const rejectedApproval = Boolean(
        this.core.storage.db
          .prepare("SELECT 1 FROM approvals WHERE run_id = ? AND state IN ('rejected','expired') LIMIT 1")
          .get(run.id),
      );
      const advisoryAuditOnly =
        run.state === 'succeeded'
        && auditInfo.hardDenialCount === 0
        && auditInfo.advisoryAuditCount > 0
        && !rejectedApproval;

      // Success path: run succeeded, no red truth verdict, no hard or advisory audits
      if (
        run.state === 'succeeded'
        && truthVerdict !== 'red'
        && auditInfo.hardDenialCount === 0
        && auditInfo.advisoryAuditCount === 0
      ) {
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

      // Failure / advisory path: deterministic tiered 2 × 5 policy matrix
      const category = classifyNodeFailure({
        runState: run.state,
        errorText: run.error,
        truthVerdict,
        hardDenialCount: auditInfo.hardDenialCount,
        advisoryAuditCount: auditInfo.advisoryAuditCount,
        isTimeout,
        approvalRejectedOrExpired: rejectedApproval,
      });
      const advisoryPreview = advisoryAuditOnly
        ? `Run 已完整产出，但记录了 ${auditInfo.advisoryAuditCount} 条 ask 旁路审计告警（${auditInfo.details.slice(0, 3).map((d) => d.toolName ?? d.reason).join(', ')}）；确认无风险可点击「确认产物继续」`
        : null;
      const detail = (advisoryPreview ?? truthFailureDetail ?? run.error ?? `run ended in state=${run.state}`).slice(0, 600);
      const transientRetriesUsed = Math.max(0, node.attempt_count - 1 - node.rework_count);
      const decision = decideNodeFailureAction({
        criticality: node.criticality,
        category,
        advisoryAuditOnly,
        transientRetriesUsed,
        reworkAttemptsUsed: node.rework_count,
        budget,
        hasFallbackHarness: Boolean(node.fallback_harness_id),
      });

      if (decision.kind === 'retry' || decision.kind === 'rework') {
        const nextHarness = decision.useFallbackHarness && node.fallback_harness_id
          ? node.fallback_harness_id
          : node.harness_id;
        const resumability = isTimeout && nextHarness === node.harness_id
          ? this.inspectRunResumability(run)
          : { canResumeL1: false, canResumeL2: false };
        const preferResumeRunId = resumability.canResumeL1 || resumability.canResumeL2 ? run.id : undefined;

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
            payload: {
              goalId,
              nodeId: node.id,
              nodeKey: node.node_key,
              category,
              action: preferResumeRunId ? 'resume' : decision.kind,
              harnessId: nextHarness,
              reason: decision.reason,
            },
          });
        });
        retryQueue.push({
          nodeId: node.id,
          harnessId: nextHarness,
          isRework: decision.kind === 'rework',
          preferResumeRunId,
          reworkNote: decision.kind === 'rework'
            ? `Previous attempt failed deterministic truth checks (${detail}). Fix the issues directly.`
            : preferResumeRunId
              ? `Previous attempt timed out (${detail}). Resume from captured progress and finish the remaining work without repeating completed steps.`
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

    // Execute queued retries/reworks synchronously (prefer L1/L2 continuation on timeout; append to same Task otherwise)
    for (const item of retryQueue) {
      const freshGoal = this.getGoal(goalId);
      if (freshGoal.state !== 'running' || freshGoal.dispatch_paused === 1) break;
      if (item.preferResumeRunId) {
        try {
          await this.core.resumeInterruptedRun(item.preferResumeRunId, item.reworkNote, {
            allowFailedWithProgress: true,
          });
          continue;
        } catch {
          // Fall back to fresh baseline run under the SAME persistent task_id
        }
      }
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
    targetHarness: HarnessRevision,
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
      const configuredMax = targetHarness.policy.maxUpstreamChars;
      const totalBudget =
        typeof configuredMax === 'number' && Number.isFinite(configuredMax) && configuredMax > 0
          ? Math.trunc(configuredMax)
          : (targetHarness.policy.pricingTier === 'local' ? 8_000 : 48_000);
      const perUpstreamLimit = Math.max(800, Math.floor(totalBudget / Math.max(1, upstreamIds.length)));

      const upstreamBlocks: string[] = [];
      for (const upId of upstreamIds) {
        const up = byId.get(upId);
        if (!up) continue;
        if (node.context_mode === 'blind-diff' && up.latest_run_id && up.result_tree_sha) {
          const diff = await this.core.getRunDiff(up.latest_run_id).catch(() => null);
          const verdict = this.core.getRunTruthVerdict(up.latest_run_id);
          const diffBody = diff
            ? diff.diff.length > perUpstreamLimit
              ? `${diff.diff.slice(0, perUpstreamLimit)}\n... [truncated at ${perUpstreamLimit} chars of ${diff.diff.length}]`
              : diff.diff
            : '';
          upstreamBlocks.push([
            `### Upstream [${up.node_key}] ${up.title} (state=${up.state}, blind-diff)`,
            verdict ? `Host truth: ${verdict.verdict} (${verdict.passedChecks}/${verdict.totalChecks})` : 'Host truth: unverified',
            diff ? `Changed files: ${diff.changedFiles.join(', ') || '(none)'}\n\`\`\`diff\n${diffBody}\n\`\`\`` : '(diff unavailable)',
          ].join('\n'));
        } else {
          const full = up.artifact_text ?? '';
          const body = full
            ? (full.length > perUpstreamLimit
                ? `${full.slice(0, perUpstreamLimit)}\n\n…[已按 Harness 上下文预算 ${perUpstreamLimit} 字截断，原文共 ${full.length} 字]`
                : full)
            : (up.failure_detail ?? '(no summary)');
          upstreamBlocks.push([
            `### Upstream [${up.node_key}] ${up.title} (state=${up.state})`,
            body,
          ].join('\n'));
        }
      }
      if (upstreamBlocks.length > 0) {
        sections.push('', '## Upstream Context', ...upstreamBlocks);
      }
    }

    if (extraNote && extraNote.trim()) {
      sections.push('', `## Retry / Additional Guidance\n${extraNote.trim()}`);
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
    const instruction = await this.buildNodeInstruction(goal, node, allNodes, edges, harness, options.extraNote);
    const scopeHints = JSON.parse(node.scope_hints_json) as string[];
    const isProposalArtifact = harness.adapterKind === 'proposal' && node.output_mode === 'artifact';
    const acceptanceKind = isProposalArtifact
      ? 'evidence-review'
      : harness.adapterKind === 'proposal'
        ? 'byte-review'
        : node.acceptance_kind;
    const needsFiles = !isProposalArtifact && (harness.adapterKind === 'proposal' || acceptanceKind === 'byte-review');
    const paths = scopeHints.length > 0 ? scopeHints : (needsFiles ? ['README.md'] : []);

    const nextAttempt = node.attempt_count + 1;
    const nextRework = node.rework_count + (options.isRework ? 1 : 0);

    // Decision #1: 1 Goal Node = 1 persistent Task (first dispatch creates task; retries append runs to the SAME task_id!)
    const submitted = node.task_id
      ? await this.core.appendRunToTask(node.task_id, {
          harnessId,
          instruction,
          agentId: node.agent_id ?? undefined,
          agentVersion: node.agent_version ?? undefined,
          parentRunId: node.latest_run_id,
          acceptanceKind,
          paths,
        })
      : await this.core.submitTask(
          {
            projectId: goal.project_id,
            title: `[${goal.title.slice(0, 40)} · ${node.node_key}] ${node.title}`,
            description: instruction,
            acceptance: node.deliverable || node.title,
            acceptanceKind,
            paths,
            harnessId,
            agentId: node.agent_id ?? undefined,
            agentVersion: node.agent_version ?? undefined,
          },
          `goal-${goal.id.slice(0, 8)}-${node.node_key}-a${nextAttempt}-${randomUUID().slice(0, 6)}`,
        );

    const ts = this.now();
    this.core.storage.transaction(() => {
      this.core.storage.db.prepare(`
        UPDATE goal_nodes
        SET task_id = ?,
            latest_run_id = ?,
            harness_id = ?,
            state = 'running',
            attempt_count = ?,
            rework_count = ?,
            failure_category = NULL,
            failure_detail = NULL,
            started_at = COALESCE(started_at, ?),
            ended_at = NULL
        WHERE id = ?
      `).run(submitted.taskId, submitted.runId, harnessId, nextAttempt, nextRework, ts, node.id);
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
      '## 各子目标产出（完整全文）',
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
        // Decision #7: preserve complete un-truncated artifact report in summary_markdown!
        lines.push('', n.artifact_text.trim());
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
    // Decision #4: skipping a critical node MUST NEVER yield a fake `green` verdict!
    const hasSkippedCritical = nodes.some((n) => n.state === 'skipped' && n.criticality === 'critical');
    const nextState: GoalState = hasCriticalFailure || hasSafetyPause ? 'partial_failed' : 'review_required';
    const nextVerdict: TruthVerdictLevel = hasCriticalFailure || hasSafetyPause
      ? 'red'
      : hasDegraded || hasSkippedCritical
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

  private assertRecoverableNode(goalId: string, nodeId: string): { goal: GoalRow; node: GoalNodeRow } {
    const goal = this.getGoal(goalId);
    if (!RECOVERABLE_GOAL_STATES.has(goal.state)) {
      throw new CoreError(409, `Cannot perform node recovery when goal is in state: ${goal.state}`);
    }
    const node = this.getNodes(goalId).find((n) => n.id === nodeId);
    if (!node) throw new CoreError(404, `Goal node not found: ${nodeId}`);
    if (ACTIVE_NODE_STATES.has(node.state)) {
      throw new CoreError(409, `Node "${node.node_key}" is already active`);
    }
    return { goal, node };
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
    const { goal, node } = this.assertRecoverableNode(goalId, nodeId);
    const nextHarnessId = options.harnessId?.trim() || node.harness_id;
    const h = this.core.harnesses.current(nextHarnessId);
    if (!h.enabled) throw new CoreError(409, `Harness disabled: ${nextHarnessId}`, 'harness_scope');

    this.core.storage.transaction(() => {
      this.core.storage.db.prepare(`
        UPDATE goal_nodes
        SET harness_id = ?,
            state = 'pending',
            failure_category = NULL,
            failure_detail = NULL,
            ended_at = NULL
        WHERE id = ?
      `).run(nextHarnessId, node.id);

      this.reconcileBlockedDownstreamInTx(goalId);
      const keepPaused = this.hasActiveCriticalSafetyBlock(goalId) ? 1 : 0;
      this.core.storage.db.prepare(`
        UPDATE goals
        SET state = 'running', dispatch_paused = ?, ended_at = NULL, error = NULL, version = version + 1
        WHERE id = ?
      `).run(keepPaused, goalId);
    });

    const extraNote = options.instruction?.trim();
    if (extraNote) {
      // Dispatch immediately with appended guidance so `goal_nodes.objective` stays untouched!
      await this.dispatchNodeExecution(this.getGoal(goalId), node.id, {
        harnessIdOverride: nextHarnessId,
        extraNote,
      });
    }
    await this.advanceGoal(goalId);
    return this.getGoalDetail(goalId);
  }

  /**
   * Recovery 2 — Confirm existing artifact / partial output and continue DAG progression.
   * Also records `acceptDelivery` when target run is `succeeded` and task is `review_required` (keeps Workbench consistent).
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
    } = {},
  ): Promise<GoalDetailView> {
    const { goal, node } = this.assertRecoverableNode(goalId, nodeId);
    const targetRunId = options.runId?.trim() || node.latest_run_id;
    const targetRun = targetRunId
      ? (this.core.storage.db.prepare('SELECT * FROM task_runs WHERE id = ?').get(targetRunId) as TaskRunRow | undefined)
      : undefined;
    if (options.runId && (!targetRun || (node.task_id && targetRun.task_id !== node.task_id))) {
      throw new CoreError(422, `Run ${options.runId} does not belong to node "${node.node_key}"`);
    }

    const resolvedText = options.artifactText !== undefined
      ? options.artifactText.trim()
      : (targetRun?.summary ?? node.artifact_text ?? '').trim();
    const resolvedTree = targetRun?.result_tree_sha ?? node.result_tree_sha ?? null;

    if (!resolvedText && !resolvedTree) {
      throw new CoreError(422, `Node "${node.node_key}" has no artifact text or tree snapshot to confirm; provide artifactText or use skip/retry`);
    }

    const markAs = options.markAs === 'degraded' ? 'degraded' : 'succeeded';
    const decidedBy = options.decidedBy?.trim() || 'owner';

    // Sync Workbench delivery acceptance when confirming a succeeded run under `review_required`
    if (targetRun && targetRun.state === 'succeeded') {
      const taskRow = this.core.storage.db
        .prepare('SELECT id, state FROM tasks WHERE id = ?')
        .get(targetRun.task_id) as { id: string; state: string } | undefined;
      if (taskRow && taskRow.state === 'review_required') {
        this.core.acceptDelivery(taskRow.id, targetRun.id, decidedBy, options.feedbackTag, {
          suppressNotify: true,
          skipGoalSync: true,
        });
      }
    }

    const ts = this.now();
    this.core.storage.transaction(() => {
      this.core.storage.db.prepare(`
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

      this.reconcileBlockedDownstreamInTx(goalId);
      const keepPaused = this.hasActiveCriticalSafetyBlock(goalId) ? 1 : 0;
      this.core.storage.db.prepare(`
        UPDATE goals
        SET state = 'running', dispatch_paused = ?, ended_at = NULL, error = NULL, version = version + 1
        WHERE id = ?
      `).run(keepPaused, goalId);

      this.core.events.emit({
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
        },
      });
    });

    await this.advanceGoal(goalId);
    return this.getGoalDetail(goalId);
  }

  /**
   * Recovery 3 — Two-tier L1 (`session/load`) / L2 (latest checkpoint replay) continuation.
   */
  async resumeNode(
    goalId: string,
    nodeId: string,
    options: { runId?: string; instruction?: string } = {},
  ): Promise<{ detail: GoalDetailView; level: 'L1' | 'L2'; newRunId: string }> {
    const { node } = this.assertRecoverableNode(goalId, nodeId);
    const targetRunId = options.runId?.trim() || node.latest_run_id;
    if (!targetRunId) {
      throw new CoreError(409, `Node "${node.node_key}" has no previous run to resume`);
    }
    const targetRun = this.core.getRun(targetRunId);
    if (node.task_id && targetRun.task_id !== node.task_id) {
      throw new CoreError(422, `Run ${targetRunId} does not belong to node "${node.node_key}"`);
    }
    const resumed = await this.core.resumeInterruptedRun(
      targetRunId,
      options.instruction?.trim() || undefined,
      { allowFailedWithProgress: true },
    );
    return { detail: this.getGoalDetail(goalId), ...resumed };
  }

  /**
   * Recovery 4 — Time-Travel Fork from any captured checkpoint (supports switching Harness + appending guidance).
   */
  async forkNodeFromCheckpoint(
    goalId: string,
    nodeId: string,
    options: { runId?: string; ckptSeq?: number; harnessId?: string; instruction?: string } = {},
  ): Promise<{ detail: GoalDetailView; runId: string; treeSha: string }> {
    const { node } = this.assertRecoverableNode(goalId, nodeId);
    const targetRunId = options.runId?.trim() || node.latest_run_id;
    if (!targetRunId) {
      throw new CoreError(409, `Node "${node.node_key}" has no previous run with checkpoints`);
    }
    const targetRun = this.core.getRun(targetRunId);
    if (node.task_id && targetRun.task_id !== node.task_id) {
      throw new CoreError(422, `Run ${targetRunId} does not belong to node "${node.node_key}"`);
    }
    const forked = await this.core.forkFromCheckpoint(targetRunId, {
      ckptSeq: options.ckptSeq,
      harnessId: options.harnessId?.trim() || undefined,
      instruction: options.instruction?.trim() || undefined,
    });
    return { detail: this.getGoalDetail(goalId), runId: forked.runId, treeSha: forked.treeSha };
  }

  /**
   * Recovery 5 — Launch a multi-Harness Fork-Run comparison experiment on the node's persistent Task.
   * When the owner selects a winner in Workbench (`acceptDelivery`), `onTaskAccepted` automatically advances the Goal!
   */
  async startNodeExperiment(
    goalId: string,
    nodeId: string,
    options: { variants: ForkVariantInput[]; maxSlots?: number; createdBy?: string },
  ): Promise<{ detail: GoalDetailView; groupId: string; runIds: string[] }> {
    const { goal, node } = this.assertRecoverableNode(goalId, nodeId);
    let taskId = node.task_id;
    if (!taskId) {
      // Ensure a persistent task exists before attaching an experiment group
      const firstHarness = this.core.harnesses.current(options.variants[0]!.harnessId);
      const allNodes = this.getNodes(goalId);
      const edges = this.getEdges(goalId);
      const instruction = await this.buildNodeInstruction(goal, node, allNodes, edges, firstHarness);
      const scopeHints = JSON.parse(node.scope_hints_json) as string[];
      const taskRowId = randomUUID();
      const sessId = randomUUID();
      const ts = this.now();
      const isProposalArtifact = firstHarness.adapterKind === 'proposal' && node.output_mode === 'artifact';
      const acc = isProposalArtifact ? 'evidence-review' : node.acceptance_kind;
      this.core.storage.transaction(() => {
        this.core.storage.db.prepare(`
          INSERT INTO sessions (id, project_id, harness_id, agent_id, agent_version, worktree_path, native_session_id, status, created_at)
          VALUES (?, ?, ?, NULL, NULL, ?, NULL, 'open', ?)
        `).run(sessId, goal.project_id, firstHarness.harnessId, `pending-${sessId}`, ts);
        this.core.storage.db.prepare(`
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
        this.core.storage.db.prepare('INSERT INTO task_scope (task_id, paths_json) VALUES (?, ?)').run(
          taskRowId,
          JSON.stringify(scopeHints),
        );
        this.core.storage.db.prepare('UPDATE goal_nodes SET task_id = ? WHERE id = ?').run(taskRowId, node.id);
      });
      taskId = taskRowId;
    }

    const created = await this.core.createExperimentGroup(
      taskId,
      options.variants,
      options.createdBy?.trim() || 'owner',
      options.maxSlots ?? 1,
    );
    return { detail: this.getGoalDetail(goalId), ...created };
  }

  /** Recovery 6 — Skip node (critical skips downgrade Goal verdict to `amber`, never fake `green`). */
  async skipNode(goalId: string, nodeId: string): Promise<GoalDetailView> {
    const { node } = this.assertRecoverableNode(goalId, nodeId);
    const ts = this.now();

    this.core.storage.transaction(() => {
      this.core.storage.db.prepare(`
        UPDATE goal_nodes
        SET state = 'skipped', ended_at = ?
        WHERE id = ?
      `).run(ts, node.id);

      this.reconcileBlockedDownstreamInTx(goalId);
      const keepPaused = this.hasActiveCriticalSafetyBlock(goalId) ? 1 : 0;
      this.core.storage.db.prepare(`
        UPDATE goals
        SET state = 'running', dispatch_paused = ?, ended_at = NULL, version = version + 1
        WHERE id = ?
      `).run(keepPaused, goalId);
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
    let goalTotalToolCalls = 0;
    let goalTotalTokenIn = 0;
    let goalTotalTokenOut = 0;
    let goalTotalCostMicroUsd = 0;
    let goalHasContextDelta = false;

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

      const taskRuns = n.task_id
        ? (this.core.storage.db.prepare(`
            SELECT * FROM task_runs
            WHERE task_id = ?
            ORDER BY attempt_no DESC
            LIMIT 12
          `).all(n.task_id) as unknown as TaskRunRow[])
        : [];

      let nodeToolCalls = 0;
      let nodeTokenIn = 0;
      let nodeTokenOut = 0;
      let nodeCost = 0;
      let nodeHasContextDelta = false;

      const runs: GoalNodeRunSummary[] = taskRuns.map((r) => {
        const tcRow = this.core.storage.db
          .prepare("SELECT COUNT(*) AS c FROM task_run_events WHERE run_id = ? AND kind = 'tool_call'")
          .get(r.id) as { c: number };
        const tc = Number(tcRow.c);
        const audits = this.classifyRunAudits(r.id);
        const res = this.inspectRunResumability(r);
        nodeToolCalls += tc;
        nodeTokenIn += Number(r.token_in ?? 0);
        nodeTokenOut += Number(r.token_out ?? 0);
        nodeCost += Number(r.cost_micro_usd ?? 0);
        if (r.token_source === 'context-delta' || r.token_source === 'mixed') {
          nodeHasContextDelta = true;
        }
        return {
          id: r.id,
          attemptNo: r.attempt_no,
          harnessId: r.harness_id,
          state: r.state,
          durationMs: r.duration_ms,
          tokenIn: r.token_in,
          tokenOut: r.token_out,
          tokenSource: r.token_source,
          costMicroUsd: r.cost_micro_usd,
          toolCallCount: tc,
          hardDenialCount: audits.hardDenialCount,
          advisoryAuditCount: audits.advisoryAuditCount,
          hasSummary: Boolean(r.summary && r.summary.trim()),
          summaryLen: r.summary ? r.summary.length : 0,
          resultTreeSha: r.result_tree_sha,
          error: r.error,
          experimentGroupId: r.experiment_group_id,
          canResumeL1: res.canResumeL1,
          canResumeL2: res.canResumeL2,
          createdAt: r.created_at,
          endedAt: r.ended_at,
        };
      });

      const checkpoints: GoalNodeCheckpointItem[] = n.task_id
        ? (this.core.storage.db.prepare(`
            SELECT e.run_id, r.attempt_no, r.harness_id, e.seq, e.tree_sha, e.payload_json, e.created_at AS occurred_at
            FROM task_run_events e
            JOIN task_runs r ON r.id = e.run_id
            WHERE r.task_id = ? AND e.kind = 'checkpoint' AND e.tree_sha IS NOT NULL
            ORDER BY r.attempt_no DESC, e.seq DESC
            LIMIT 40
          `).all(n.task_id) as Array<{
            run_id: string;
            attempt_no: number;
            harness_id: string;
            seq: number;
            tree_sha: string;
            payload_json: string | null;
            occurred_at: number;
          }>).map((c) => {
            let trigger: string | null = null;
            if (c.payload_json) {
              try {
                const p = JSON.parse(c.payload_json) as { trigger?: string };
                trigger = typeof p.trigger === 'string' ? p.trigger : null;
              } catch {
                // ignore
              }
            }
            return {
              runId: c.run_id,
              attemptNo: c.attempt_no,
              harnessId: c.harness_id,
              seq: c.seq,
              treeSha: c.tree_sha,
              trigger,
              occurredAt: c.occurred_at,
            };
          })
        : [];

      const latestAudit = n.latest_run_id ? this.classifyRunAudits(n.latest_run_id) : { hardDenialCount: 0, advisoryAuditCount: 0, details: [] };
      const advisoryAuditOnly =
        run_state === 'succeeded'
        && latestAudit.hardDenialCount === 0
        && latestAudit.advisoryAuditCount > 0;

      const pendingExpRow = n.task_id
        ? (this.core.storage.db.prepare(`
            SELECT id FROM experiment_groups
            WHERE task_id = ? AND winning_run_id IS NULL
            ORDER BY created_at DESC LIMIT 1
          `).get(n.task_id) as { id: string } | undefined)
        : undefined;

      goalTotalToolCalls += nodeToolCalls;
      goalTotalTokenIn += nodeTokenIn;
      goalTotalTokenOut += nodeTokenOut;
      goalTotalCostMicroUsd += nodeCost;
      if (nodeHasContextDelta) goalHasContextDelta = true;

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
        advisoryAuditOnly,
        auditDetails: latestAudit.details,
        pendingExperimentGroupId: pendingExpRow?.id ?? null,
        totalToolCalls: nodeToolCalls,
        totalTokenIn: nodeTokenIn,
        totalTokenOut: nodeTokenOut,
        totalCostMicroUsd: nodeCost,
        hasContextDeltaEstimate: nodeHasContextDelta,
        runs,
        checkpoints,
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
        maxWallMs: budget.maxWallMs,
        activeSlots: rawNodes.filter((n) => ACTIVE_NODE_STATES.has(n.state)).length,
        totalCostMicroUsd: Math.max(Number(costRow.c), goalTotalCostMicroUsd),
        totalToolCalls: goalTotalToolCalls,
        totalTokenIn: goalTotalTokenIn,
        totalTokenOut: goalTotalTokenOut,
        hasContextDeltaEstimate: goalHasContextDelta,
        nodeCount: rawNodes.length,
      },
    };
  }

  /** Returns full un-truncated Markdown report (dynamically rebuilt so legacy goals also export full text). */
  getFullSummaryMarkdown(goalId: string): { filename: string; markdown: string } {
    const goal = this.getGoal(goalId);
    const nodes = this.getNodes(goalId);
    const rebuilt = this.buildSummaryMarkdown(goal, nodes);
    const saved = goal.summary_markdown ?? '';
    const markdown = rebuilt.length >= saved.length ? rebuilt : saved;
    return {
      filename: `agentos-goal-${goal.id.slice(0, 8)}.md`,
      markdown,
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
