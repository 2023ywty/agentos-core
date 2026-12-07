import { randomUUID } from 'node:crypto';
import { CoreError } from '../../domain/errors.js';
import {
  currentEnvPlatform,
  type GoalBlueprintNodeInput,
  type GoalState,
} from '../../domain/types.js';
import { resolveHarnessContainerSpec } from '../../sandbox/index.js';
import type { ControlPlane } from '../control-plane.js';
import { evaluateCapabilityGate } from '../gates.js';
import { validateBlueprintNodes, type ValidatedBlueprintNode } from './dag.js';
import { normalizeGoalBudget } from './failure-policy.js';
import { generateGoalBlueprint } from './planner.js';
import {
  EDITABLE_GOAL_STATES,
  parseBudget,
  pickDefaultPlannerHarness,
  readGoalEdges,
  readGoalNodes,
  readGoalOrThrow,
  summarizeHarnessTiers,
  type CreateGoalInput,
  type GoalDetailView,
  type UpdateBlueprintInput,
} from './shared.js';

export interface GoalBlueprintDeps {
  core: ControlPlane;
  maxConcurrentRuns: number;
  now: () => number;
  getGoalDetail: (goalId: string) => GoalDetailView;
  advanceGoal: (goalId: string) => Promise<void>;
}

/**
 * Owns Goal creation, Commander blueprint planning, optimistic-lock DAG editing,
 * and pre-flight capability gate verification before execution starts.
 */
export class GoalBlueprintManager {
  private readonly planningGoals = new Set<string>();

  constructor(private readonly deps: GoalBlueprintDeps) {}

  private validateHarnessRefs(nodes: readonly ValidatedBlueprintNode[], projectId: string): void {
    const { core } = this.deps;
    for (const n of nodes) {
      const h = core.harnesses.current(n.harnessId);
      if (!h.enabled) {
        throw new CoreError(409, `Node "${n.nodeKey}" references disabled harness: ${n.harnessId}`, 'harness_scope');
      }
      core.adapters.get(h.adapterKind);
      if (n.fallbackHarnessId) {
        const fh = core.harnesses.current(n.fallbackHarnessId);
        if (!fh.enabled) {
          throw new CoreError(409, `Node "${n.nodeKey}" references disabled fallback harness: ${n.fallbackHarnessId}`, 'harness_scope');
        }
        core.adapters.get(fh.adapterKind);
      }
      if (n.agentId) {
        const ag = n.agentVersion !== null
          ? core.agents.select(n.agentId, n.agentVersion, projectId)
          : core.agents.current(n.agentId);
        if (ag.projectId !== projectId) {
          throw new CoreError(422, `Node "${n.nodeKey}" agent belongs to a different project`, 'agent_scope');
        }
        if (!ag.enabled) {
          throw new CoreError(409, `Node "${n.nodeKey}" references disabled agent: ${ag.name}`, 'agent_scope');
        }
      }
    }
  }

  private replaceBlueprintTx(goalId: string, validatedNodes: readonly ValidatedBlueprintNode[], ts: number): void {
    const { core } = this.deps;
    core.storage.db.prepare('DELETE FROM goal_node_edges WHERE goal_id = ?').run(goalId);
    core.storage.db.prepare('DELETE FROM goal_nodes WHERE goal_id = ?').run(goalId);

    const idByKey = new Map<string, string>();
    for (const n of validatedNodes) {
      const nodeId = randomUUID();
      idByKey.set(n.nodeKey, nodeId);
      const resolvedAgentVersion = n.agentId && n.agentVersion === null
        ? core.agents.current(n.agentId).version
        : n.agentVersion;
      core.storage.db.prepare(`
        INSERT INTO goal_nodes (
          id, goal_id, ordinal, node_key, title, objective, deliverable,
          output_mode, criticality, context_mode, harness_id, fallback_harness_id,
          agent_id, agent_version, acceptance_kind, scope_hints_json, checks_json,
          state, attempt_count, rework_count, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, 0, ?)
      `).run(
        nodeId, goalId, n.ordinal, n.nodeKey, n.title, n.objective, n.deliverable,
        n.outputMode, n.criticality, n.contextMode, n.harnessId, n.fallbackHarnessId,
        n.agentId, resolvedAgentVersion, n.acceptanceKind,
        JSON.stringify(n.scopeHints), JSON.stringify(n.checks), ts,
      );
    }

    const insertEdge = core.storage.db.prepare(
      'INSERT INTO goal_node_edges (goal_id, from_node_id, to_node_id) VALUES (?, ?, ?)',
    );
    for (const n of validatedNodes) {
      const toId = idByKey.get(n.nodeKey)!;
      for (const depKey of n.dependsOn) insertEdge.run(goalId, idByKey.get(depKey)!, toId);
    }
  }

  private emitAwaitingApproval(
    goalId: string,
    projectId: string,
    version: number,
    nodes: readonly ValidatedBlueprintNode[],
    plannerHarnessId: string | null,
  ): void {
    const criticalCount = nodes.filter((n) => n.criticality === 'critical').length;
    const workspaceCount = nodes.filter((n) => n.outputMode === 'workspace').length;
    this.deps.core.events.emit({
      type: 'goal.awaiting_approval',
      projectId,
      payload: {
        goalId,
        version,
        nodeCount: nodes.length,
        criticalCount,
        optionalCount: nodes.length - criticalCount,
        workspaceCount,
        artifactCount: nodes.length - workspaceCount,
        tiers: summarizeHarnessTiers(this.deps.core, nodes.map((n) => n.harnessId)),
        plannerHarnessId,
      },
    });
  }

  async createGoal(input: CreateGoalInput): Promise<GoalDetailView> {
    const { core, maxConcurrentRuns, now, getGoalDetail } = this.deps;
    const project = core.projects.get(input.projectId);
    const title = input.title.trim();
    const objective = input.objective.trim();
    if (!title) throw new CoreError(422, 'Goal title is required');
    if (!objective) throw new CoreError(422, 'Goal objective is required');

    const plannerHarnessId = input.plannerHarnessId?.trim() || null;
    const resolverHarnessId = input.resolverHarnessId?.trim() || null;
    if (plannerHarnessId) core.harnesses.current(plannerHarnessId);
    if (resolverHarnessId) core.harnesses.current(resolverHarnessId);

    const budget = normalizeGoalBudget(input.budget, maxConcurrentRuns);
    const validated = input.nodes && input.nodes.length > 0
      ? validateBlueprintNodes(input.nodes, budget.maxNodes)
      : null;
    if (validated) this.validateHarnessRefs(validated.nodes, project.id);

    const baseSha = await core.ledger.headSha(project.workspace_root);
    const goalId = randomUUID();
    const ts = now();
    const initialState: GoalState = validated ? 'awaiting_approval' : 'drafting';

    core.storage.transaction(() => {
      core.storage.db.prepare(`
        INSERT INTO goals (
          id, project_id, title, objective, base_sha, state,
          planner_harness_id, resolver_harness_id, budget_json, version, dispatch_paused, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?)
      `).run(
        goalId, project.id, title.slice(0, 160), objective.slice(0, 12_000),
        baseSha, initialState, plannerHarnessId, resolverHarnessId, JSON.stringify(budget), ts,
      );
      if (validated) this.replaceBlueprintTx(goalId, validated.nodes, ts);
      core.events.emit({
        type: 'goal.created',
        projectId: project.id,
        payload: { goalId, title, state: initialState, nodeCount: validated?.nodes.length ?? 0 },
      });
      if (validated) this.emitAwaitingApproval(goalId, project.id, 1, validated.nodes, plannerHarnessId);
    });

    if (!validated && input.autoPlan) {
      await this.planGoal(goalId, { plannerHarnessId: plannerHarnessId ?? undefined });
    }
    return getGoalDetail(goalId);
  }

  async planGoal(
    goalId: string,
    options: { plannerHarnessId?: string; feedback?: string } = {},
  ): Promise<{ detail: GoalDetailView; plannerSummary: string }> {
    const { core, maxConcurrentRuns, now, getGoalDetail } = this.deps;
    const goal = readGoalOrThrow(core, goalId);
    if (!EDITABLE_GOAL_STATES.has(goal.state)) {
      throw new CoreError(409, `Cannot re-plan goal in state: ${goal.state}`);
    }
    if (this.planningGoals.has(goalId)) {
      throw new CoreError(409, `Commander planner is already running for goal ${goalId.slice(0, 8)}`);
    }

    const availableHarnesses = core.harnesses.list();
    const resolvedPlannerId =
      options.plannerHarnessId?.trim()
      || goal.planner_harness_id
      || pickDefaultPlannerHarness(availableHarnesses)?.harnessId;
    if (!resolvedPlannerId) {
      throw new CoreError(422, 'No enabled Harness available to act as Commander planner');
    }
    const plannerHarness = core.harnesses.current(resolvedPlannerId);
    if (!plannerHarness.enabled) {
      throw new CoreError(409, `Planner harness is disabled: ${resolvedPlannerId}`, 'harness_scope');
    }

    const project = core.projects.get(goal.project_id);
    const budget = parseBudget(goal.budget_json, maxConcurrentRuns);
    const prevNodes = readGoalNodes(core, goalId);
    const prevEdges = readGoalEdges(core, goalId);
    const keyById = new Map(prevNodes.map((n) => [n.id, n.node_key]));
    const existingNodes: GoalBlueprintNodeInput[] = prevNodes.map((n) => ({
      nodeKey: n.node_key, title: n.title, objective: n.objective, deliverable: n.deliverable,
      outputMode: n.output_mode, criticality: n.criticality, contextMode: n.context_mode,
      dependsOn: prevEdges
        .filter((e) => e.to_node_id === n.id)
        .map((e) => keyById.get(e.from_node_id))
        .filter((k): k is string => Boolean(k)),
      harnessId: n.harness_id, fallbackHarnessId: n.fallback_harness_id,
      agentId: n.agent_id, agentVersion: n.agent_version, acceptanceKind: n.acceptance_kind,
      scopeHints: JSON.parse(n.scope_hints_json) as string[],
    }));

    this.planningGoals.add(goalId);
    try {
      const generated = await generateGoalBlueprint({
        project, baseSha: goal.base_sha, title: goal.title, objective: goal.objective,
        plannerHarness, availableHarnesses, availableAgents: core.agents.list(project.id),
        maxNodes: budget.maxNodes, feedback: options.feedback,
        existingNodes: existingNodes.length > 0 ? existingNodes : undefined,
        adapters: core.adapters, ledger: core.ledger,
      });

      this.validateHarnessRefs(generated.blueprint.nodes, project.id);
      const ts = now();

      core.storage.transaction(() => {
        const fresh = readGoalOrThrow(core, goalId);
        if (!EDITABLE_GOAL_STATES.has(fresh.state)) {
          throw new CoreError(409, `Goal transitioned to ${fresh.state} while planning`);
        }
        const nextVersion = fresh.version + 1;
        this.replaceBlueprintTx(goalId, generated.blueprint.nodes, ts);
        core.storage.db.prepare(`
          UPDATE goals
          SET state = 'awaiting_approval', planner_harness_id = ?, summary_markdown = ?, error = NULL, version = ?
          WHERE id = ?
        `).run(
          plannerHarness.harnessId,
          generated.plannerSummary ? `> Commander 拆解说明：${generated.plannerSummary}` : fresh.summary_markdown,
          nextVersion,
          goalId,
        );
        core.events.emit({
          type: 'goal.planned',
          projectId: project.id,
          payload: { goalId, plannerHarnessId: plannerHarness.harnessId, nodeCount: generated.blueprint.nodes.length },
        });
        this.emitAwaitingApproval(goalId, project.id, nextVersion, generated.blueprint.nodes, plannerHarness.harnessId);
      });

      return { detail: getGoalDetail(goalId), plannerSummary: generated.plannerSummary };
    } finally {
      this.planningGoals.delete(goalId);
    }
  }

  updateBlueprint(goalId: string, expectedVersion: number, input: UpdateBlueprintInput): GoalDetailView {
    const { core, maxConcurrentRuns, now, getGoalDetail } = this.deps;
    const goal = readGoalOrThrow(core, goalId);
    if (!EDITABLE_GOAL_STATES.has(goal.state)) {
      throw new CoreError(409, `Cannot edit blueprint when goal is in state: ${goal.state}`);
    }
    if (goal.version !== expectedVersion) {
      throw new CoreError(409, `Goal version conflict (expected v${expectedVersion}, actual v${goal.version})`);
    }
    const prevBudget = parseBudget(goal.budget_json, maxConcurrentRuns);
    const nextBudget = input.budget
      ? normalizeGoalBudget({ ...prevBudget, ...input.budget }, maxConcurrentRuns)
      : prevBudget;

    const validated = validateBlueprintNodes(input.nodes, nextBudget.maxNodes);
    this.validateHarnessRefs(validated.nodes, goal.project_id);

    const nextPlanner = input.plannerHarnessId !== undefined ? (input.plannerHarnessId?.trim() || null) : goal.planner_harness_id;
    const nextResolver = input.resolverHarnessId !== undefined ? (input.resolverHarnessId?.trim() || null) : goal.resolver_harness_id;
    if (nextPlanner) core.harnesses.current(nextPlanner);
    if (nextResolver) core.harnesses.current(nextResolver);

    const nextTitle = input.title !== undefined ? input.title.trim() : goal.title;
    const nextObjective = input.objective !== undefined ? input.objective.trim() : goal.objective;
    if (!nextTitle) throw new CoreError(422, 'Goal title cannot be empty');
    if (!nextObjective) throw new CoreError(422, 'Goal objective cannot be empty');

    const ts = now();
    core.storage.transaction(() => {
      const fresh = readGoalOrThrow(core, goalId);
      if (fresh.version !== expectedVersion) {
        throw new CoreError(409, 'Goal version conflict; refresh and retry');
      }
      this.replaceBlueprintTx(goalId, validated.nodes, ts);
      core.storage.db.prepare(`
        UPDATE goals
        SET title = ?, objective = ?, planner_harness_id = ?, resolver_harness_id = ?,
            budget_json = ?, state = 'awaiting_approval', error = NULL, version = version + 1
        WHERE id = ?
      `).run(
        nextTitle.slice(0, 160), nextObjective.slice(0, 12_000),
        nextPlanner, nextResolver, JSON.stringify(nextBudget), goalId,
      );
      core.events.emit({
        type: 'goal.blueprint_updated',
        projectId: fresh.project_id,
        payload: { goalId, version: fresh.version + 1, nodeCount: validated.nodes.length },
      });
    });

    return getGoalDetail(goalId);
  }

  async approveAndStart(
    goalId: string,
    expectedVersion: number,
    options: { asyncDispatch?: boolean } = {},
  ): Promise<GoalDetailView> {
    const { core, now, getGoalDetail, advanceGoal } = this.deps;
    const goal = readGoalOrThrow(core, goalId);
    if (goal.state !== 'awaiting_approval') {
      throw new CoreError(409, `Goal must be in awaiting_approval state to start (got ${goal.state})`);
    }
    if (goal.version !== expectedVersion) {
      throw new CoreError(409, `Goal version conflict (expected v${expectedVersion}, actual v${goal.version})`);
    }
    const nodes = readGoalNodes(core, goalId);
    if (nodes.length === 0) {
      throw new CoreError(422, 'Cannot start a goal with zero blueprint nodes');
    }

    const env = currentEnvPlatform();
    const versionCache = new Map<string, string>();
    // D9 requires the live T1 sandbox probe to be passed into the gate; without it
    // `evaluateCapabilityGate` fails closed with `sandbox_unavailable` regardless of
    // actual Docker health, which blocked every Goal containing a T1 node.
    const t1ProbeCache = new Map<string, { available: boolean; imageReady: boolean; image: string }>();
    for (const n of nodes) {
      const harness = core.harnesses.current(n.harness_id);
      if (!harness.enabled) {
        throw new CoreError(409, `Node "${n.node_key}" harness is disabled: ${n.harness_id}`, 'harness_scope');
      }
      const adapter = core.adapters.get(harness.adapterKind);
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
      const caps = core.harnesses.lookupCapabilities(harness.harnessId, binVersion, env);
      const agent = n.agent_id && n.agent_version
        ? core.agents.select(n.agent_id, n.agent_version, goal.project_id)
        : undefined;
      let t1Probe: { available: boolean; imageReady: boolean; image: string } | undefined;
      if (harness.adapterKind !== 'proposal' && harness.adapterKind !== 'fake') {
        const spec = resolveHarnessContainerSpec(harness);
        const cachedProbe = t1ProbeCache.get(spec.image);
        if (cachedProbe) {
          t1Probe = cachedProbe;
        } else {
          const health = await core.sandbox.checkT1Health([spec.image], { fresh: false });
          t1Probe = {
            available: health.available,
            imageReady: health.images[spec.image] !== false,
            image: spec.image,
          };
          t1ProbeCache.set(spec.image, t1Probe);
        }
      }
      const gate = evaluateCapabilityGate({
        adapterKind: harness.adapterKind,
        acceptanceKind: n.acceptance_kind,
        capabilities: caps,
        harnessPolicy: harness.policy,
        agentRequireApproval: Boolean(agent?.requireApproval),
        sandboxAvailable: t1Probe?.available,
        sandboxImageReady: t1Probe?.imageReady,
        requiredImage: t1Probe?.image,
      });
      if (!gate.allowed) {
        throw new CoreError(422, `Node "${n.node_key}" (${n.title}): ${gate.reason}`, gate.denial);
      }
    }

    const ts = now();
    core.storage.transaction(() => {
      const res = core.storage.db.prepare(`
        UPDATE goals
        SET state = 'running', started_at = ?, ended_at = NULL, dispatch_paused = 0, error = NULL, version = version + 1
        WHERE id = ? AND state = 'awaiting_approval' AND version = ?
      `).run(ts, goalId, expectedVersion);
      if (Number(res.changes) !== 1) {
        throw new CoreError(409, 'Goal changed concurrently while starting');
      }
      core.events.emit({
        type: 'goal.started',
        projectId: goal.project_id,
        payload: { goalId, nodeCount: nodes.length },
      });
    });

    if (options.asyncDispatch) {
      void advanceGoal(goalId).catch(() => {});
    } else {
      await advanceGoal(goalId);
    }
    return getGoalDetail(goalId);
  }
}
