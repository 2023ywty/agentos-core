import { CoreError } from '../../domain/errors.js';
import type {
  BlueprintWarning,
  GoalBlueprintNodeInput,
  GoalContextMode,
  GoalCriticality,
  GoalNodeEdgeRow,
  GoalNodeRow,
  GoalNodeState,
  GoalOutputMode,
} from '../../domain/types.js';
import { validateScopedPaths } from '../../workspace/scope-guard.js';
import { validateCheckSpecs } from '../truth-grader.js';

export const NODE_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/;
export const HARD_MAX_GOAL_NODES = 20;

export interface ValidatedBlueprintNode {
  ordinal: number;
  nodeKey: string;
  title: string;
  objective: string;
  deliverable: string;
  outputMode: GoalOutputMode;
  criticality: GoalCriticality;
  contextMode: GoalContextMode;
  dependsOn: string[];
  harnessId: string;
  fallbackHarnessId: string | null;
  agentId: string | null;
  agentVersion: number | null;
  acceptanceKind: 'evidence-review' | 'byte-review';
  scopeHints: string[];
  checks: NonNullable<GoalBlueprintNodeInput['checks']>;
  layer: number;
}

export interface ValidatedBlueprint {
  nodes: ValidatedBlueprintNode[];
  topoOrder: string[];
  layers: Map<string, number>;
}

/**
 * Validates semantic sub-goal blueprint nodes and enforces acyclicity via Kahn's topological sort.
 * Assigns each node a deterministic `layer` index (`0 = root`) for DAG visualization and ordered scheduling.
 */
export function validateBlueprintNodes(
  rawNodes: readonly GoalBlueprintNodeInput[],
  maxNodes = 12,
): ValidatedBlueprint {
  const cap = Math.max(1, Math.min(HARD_MAX_GOAL_NODES, maxNodes));
  if (!Array.isArray(rawNodes) || rawNodes.length === 0) {
    throw new CoreError(422, 'Goal blueprint must contain at least 1 sub-goal node');
  }
  if (rawNodes.length > cap) {
    throw new CoreError(422, `Goal blueprint has ${rawNodes.length} nodes, exceeding maxNodes limit (${cap})`);
  }

  const keySet = new Set<string>();
  const normalized: Omit<ValidatedBlueprintNode, 'layer'>[] = [];

  for (let i = 0; i < rawNodes.length; i += 1) {
    const raw = rawNodes[i]!;
    const nodeKey = String(raw.nodeKey ?? '').trim();
    if (!NODE_KEY_RE.test(nodeKey)) {
      throw new CoreError(
        422,
        `Invalid nodeKey "${nodeKey}" at nodes.${i}: must match ${NODE_KEY_RE.source}`,
      );
    }
    if (keySet.has(nodeKey)) {
      throw new CoreError(422, `Duplicate nodeKey "${nodeKey}" in goal blueprint`);
    }
    keySet.add(nodeKey);

    const title = String(raw.title ?? '').trim();
    const objective = String(raw.objective ?? '').trim();
    if (!title) throw new CoreError(422, `Node "${nodeKey}" requires a non-empty title`);
    if (!objective) throw new CoreError(422, `Node "${nodeKey}" requires a non-empty objective`);

    const harnessId = String(raw.harnessId ?? '').trim();
    if (!harnessId) throw new CoreError(422, `Node "${nodeKey}" requires a harnessId`);

    const outputMode: GoalOutputMode = raw.outputMode === 'artifact' ? 'artifact' : 'workspace';
    const criticality: GoalCriticality = raw.criticality === 'optional' ? 'optional' : 'critical';
    const rawDeps = Array.isArray(raw.dependsOn) ? raw.dependsOn : [];
    const depSet = new Set<string>();
    for (const d of rawDeps) {
      const trimmed = String(d).trim();
      if (trimmed) depSet.add(trimmed);
    }
    const dependsOn = [...depSet];
    if (dependsOn.includes(nodeKey)) {
      throw new CoreError(422, `Node "${nodeKey}" cannot depend on itself`);
    }

    // Anti-anchoring rule (v2.0-b): root exploration nodes (`dependsOn.length === 0`) always run `isolated`.
    const contextMode: GoalContextMode =
      dependsOn.length === 0
        ? 'isolated'
        : raw.contextMode === 'upstream-summary' || raw.contextMode === 'blind-diff'
          ? raw.contextMode
          : 'isolated';
    const acceptanceKind = raw.acceptanceKind === 'byte-review' ? 'byte-review' : 'evidence-review';

    const scopeHints = raw.scopeHints && raw.scopeHints.length > 0
      ? validateScopedPaths(raw.scopeHints, true)
      : [];
    const checks = raw.checks && raw.checks.length > 0
      ? validateCheckSpecs(raw.checks, scopeHints, { allowUnscopedPathsCheck: true })
      : [];

    const fallbackHarnessId = raw.fallbackHarnessId && raw.fallbackHarnessId.trim()
      ? raw.fallbackHarnessId.trim()
      : null;

    normalized.push({
      ordinal: i,
      nodeKey,
      title: title.slice(0, 160),
      objective: objective.slice(0, 8_000),
      deliverable: String(raw.deliverable ?? '').trim().slice(0, 1_000),
      outputMode,
      criticality,
      contextMode,
      dependsOn,
      harnessId,
      fallbackHarnessId,
      agentId: raw.agentId?.trim() || null,
      agentVersion: typeof raw.agentVersion === 'number' ? raw.agentVersion : null,
      acceptanceKind,
      scopeHints,
      checks,
    });
  }

  // Verify all referenced upstream nodeKeys exist
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  const ordinalMap = new Map<string, number>();
  for (const n of normalized) {
    inDegree.set(n.nodeKey, 0);
    outgoing.set(n.nodeKey, []);
    ordinalMap.set(n.nodeKey, n.ordinal);
  }
  for (const n of normalized) {
    for (const dep of n.dependsOn) {
      if (!keySet.has(dep)) {
        throw new CoreError(422, `Node "${n.nodeKey}" depends on unknown nodeKey "${dep}"`);
      }
      outgoing.get(dep)!.push(n.nodeKey);
      inDegree.set(n.nodeKey, (inDegree.get(n.nodeKey) ?? 0) + 1);
    }
  }

  // Kahn's algorithm with deterministic ordinal ordering
  const queue: string[] = [];
  const layers = new Map<string, number>();
  for (const n of normalized) {
    if ((inDegree.get(n.nodeKey) ?? 0) === 0) {
      queue.push(n.nodeKey);
      layers.set(n.nodeKey, 0);
    }
  }
  queue.sort((a, b) => (ordinalMap.get(a) ?? 0) - (ordinalMap.get(b) ?? 0));

  const topoOrder: string[] = [];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    topoOrder.push(cur);
    const curLayer = layers.get(cur) ?? 0;
    for (const nxt of outgoing.get(cur) ?? []) {
      const prevLayer = layers.get(nxt) ?? 0;
      if (curLayer + 1 > prevLayer) layers.set(nxt, curLayer + 1);
      const deg = (inDegree.get(nxt) ?? 1) - 1;
      inDegree.set(nxt, deg);
      if (deg === 0) {
        queue.push(nxt);
        queue.sort((a, b) => (ordinalMap.get(a) ?? 0) - (ordinalMap.get(b) ?? 0));
      }
    }
  }

  if (topoOrder.length !== normalized.length) {
    const cycleNodes = normalized
      .filter((n) => (inDegree.get(n.nodeKey) ?? 0) > 0)
      .map((n) => n.nodeKey);
    throw new CoreError(422, `Goal blueprint contains a dependency cycle involving: ${cycleNodes.join(', ')}`);
  }

  const nodes: ValidatedBlueprintNode[] = normalized.map((n) => ({
    ...n,
    layer: layers.get(n.nodeKey) ?? 0,
  }));

  return { nodes, topoOrder, layers };
}

/**
 * Computes topological layer index (`nodeId -> layer`) for persisted goal nodes & edges.
 */
export function computeNodeLayers(
  nodes: readonly Pick<GoalNodeRow, 'id' | 'ordinal'>[],
  edges: readonly Pick<GoalNodeEdgeRow, 'from_node_id' | 'to_node_id'>[],
): Record<string, number> {
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, string[]>();
  const ord = new Map<string, number>();
  for (const n of nodes) {
    inDegree.set(n.id, 0);
    outgoing.set(n.id, []);
    ord.set(n.id, n.ordinal);
  }
  for (const e of edges) {
    if (!outgoing.has(e.from_node_id) || !inDegree.has(e.to_node_id)) continue;
    outgoing.get(e.from_node_id)!.push(e.to_node_id);
    inDegree.set(e.to_node_id, (inDegree.get(e.to_node_id) ?? 0) + 1);
  }
  const queue = nodes
    .filter((n) => (inDegree.get(n.id) ?? 0) === 0)
    .sort((a, b) => a.ordinal - b.ordinal)
    .map((n) => n.id);
  const layers: Record<string, number> = {};
  for (const id of queue) layers[id] = 0;

  while (queue.length > 0) {
    const cur = queue.shift()!;
    const curLayer = layers[cur] ?? 0;
    for (const nxt of outgoing.get(cur) ?? []) {
      layers[nxt] = Math.max(layers[nxt] ?? 0, curLayer + 1);
      const deg = (inDegree.get(nxt) ?? 1) - 1;
      inDegree.set(nxt, deg);
      if (deg === 0) {
        queue.push(nxt);
        queue.sort((a, b) => (ord.get(a) ?? 0) - (ord.get(b) ?? 0));
      }
    }
  }
  for (const n of nodes) {
    if (layers[n.id] === undefined) layers[n.id] = 0;
  }
  return layers;
}

const SATISFIED_UPSTREAM_STATES = new Set<GoalNodeState>(['succeeded', 'degraded', 'skipped']);
const TERMINAL_NODE_STATES = new Set<GoalNodeState>([
  'succeeded',
  'degraded',
  'failed',
  'blocked',
  'blocked_safety',
  'skipped',
]);

export function isNodeTerminal(state: GoalNodeState): boolean {
  return TERMINAL_NODE_STATES.has(state);
}

/**
 * Returns `pending`/`ready` node IDs whose upstream dependencies are ALL satisfied:
 * - `succeeded | degraded | skipped` always satisfy a dependency;
 * - An `optional` upstream node in ANY terminal state also satisfies dependencies so optional failures NEVER starve critical downstream nodes.
 */
export function computeReadyNodeIds(
  nodes: readonly (Pick<GoalNodeRow, 'id' | 'ordinal' | 'state'> & { criticality?: GoalCriticality })[],
  edges: readonly Pick<GoalNodeEdgeRow, 'from_node_id' | 'to_node_id'>[],
): string[] {
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const depsById = new Map<string, string[]>();
  for (const n of nodes) depsById.set(n.id, []);
  for (const e of edges) {
    depsById.get(e.to_node_id)?.push(e.from_node_id);
  }

  return [...nodes]
    .sort((a, b) => a.ordinal - b.ordinal)
    .filter((n) => {
      if (n.state !== 'pending' && n.state !== 'ready') return false;
      const deps = depsById.get(n.id) ?? [];
      return deps.every((depId) => {
        const up = nodeById.get(depId);
        if (!up) return false;
        if (SATISFIED_UPSTREAM_STATES.has(up.state)) return true;
        return up.criticality === 'optional' && TERMINAL_NODE_STATES.has(up.state);
      });
    })
    .map((n) => n.id);
}

/**
 * Collects all transitive downstream node IDs reachable from `startNodeId` (excluding `startNodeId` itself).
 */
export function collectDownstreamIds(
  startNodeId: string,
  edges: readonly Pick<GoalNodeEdgeRow, 'from_node_id' | 'to_node_id'>[],
): string[] {
  const outgoing = new Map<string, string[]>();
  for (const e of edges) {
    const arr = outgoing.get(e.from_node_id) ?? [];
    arr.push(e.to_node_id);
    outgoing.set(e.from_node_id, arr);
  }
  const visited = new Set<string>();
  const stack = [...(outgoing.get(startNodeId) ?? [])];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === startNodeId || visited.has(cur)) continue;
    visited.add(cur);
    for (const nxt of outgoing.get(cur) ?? []) {
      if (!visited.has(nxt)) stack.push(nxt);
    }
  }
  return [...visited];
}

/**
 * Deterministic anti-anchoring & structural blueprint warnings shown as amber banners before execution:
 * 1. `critical_all_optional_upstream`: a `critical` node depends ONLY on `optional` upstream nodes.
 * 2. `blind_diff_same_model_family`: a `blind-diff` node shares `modelFamily` (or lacks explicit family) with an upstream author.
 */
export function computeBlueprintWarnings(
  nodes: readonly Pick<GoalNodeRow, 'id' | 'node_key' | 'criticality' | 'context_mode' | 'harness_id'>[],
  edges: readonly Pick<GoalNodeEdgeRow, 'from_node_id' | 'to_node_id'>[],
  harnessFamilyById: ReadonlyMap<string, string | null>,
): BlueprintWarning[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const depsById = new Map<string, string[]>();
  for (const n of nodes) depsById.set(n.id, []);
  for (const e of edges) {
    if (byId.has(e.from_node_id) && depsById.has(e.to_node_id)) {
      depsById.get(e.to_node_id)!.push(e.from_node_id);
    }
  }

  const warnings: BlueprintWarning[] = [];
  for (const node of nodes) {
    const ups = (depsById.get(node.id) ?? [])
      .map((id) => byId.get(id))
      .filter((x): x is NonNullable<typeof x> => Boolean(x));
    if (ups.length === 0) continue;

    if (node.criticality === 'critical' && ups.every((u) => u.criticality === 'optional')) {
      const keys = ups.map((u) => u.node_key);
      warnings.push({
        code: 'critical_all_optional_upstream',
        severity: 'amber',
        nodeKey: node.node_key,
        relatedNodeKeys: keys,
        message: `主线节点 [${node.node_key}] 的全部上游依赖（${keys.join(', ')}）均为 optional 支线；若支线失败，主线仍会在缺失上游产物的情况下启动。`,
      });
    }

    if (node.context_mode === 'blind-diff') {
      const reviewerFam = harnessFamilyById.get(node.harness_id) ?? null;
      const sameFamUps = ups.filter((u) => {
        const upFam = harnessFamilyById.get(u.harness_id) ?? null;
        return !reviewerFam || !upFam || reviewerFam === upFam;
      });
      if (sameFamUps.length > 0) {
        const keys = sameFamUps.map((u) => u.node_key);
        warnings.push({
          code: 'blind_diff_same_model_family',
          severity: 'amber',
          nodeKey: node.node_key,
          relatedNodeKeys: keys,
          message: `盲审节点 [${node.node_key}]（${node.harness_id}: ${reviewerFam ?? '未声明 modelFamily'}）与上游（${keys.join(', ')}）同源或缺少 modelFamily，无法保证异构盲审。`,
        });
      }
    }
  }
  return warnings;
}
