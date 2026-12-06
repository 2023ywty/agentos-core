import { existsSync } from 'node:fs';
import { CoreError } from '../../domain/errors.js';
import {
  currentEnvPlatform,
  type BlindReviewStatus,
  type BlueprintWarning,
  type EvalCheckSpec,
  type GoalBlueprintNodeInput,
  type GoalBudgetEnvelope,
  type GoalConflictItem,
  type GoalMergeAttemptDetail,
  type GoalMergeAttemptRow,
  type GoalNodeEdgeRow,
  type GoalNodeRow,
  type GoalRow,
  type GoalState,
  type GoalTotalTruthSummary,
  type HarnessRevision,
  type RunAdjudicationRecord,
  type SessionRow,
  type TaskRunRow,
  type TruthVerdictLevel,
  type WriteEnforcementMode,
} from '../../domain/types.js';
import type { ControlPlane } from '../control-plane.js';
import { normalizeGoalBudget } from './failure-policy.js';
import type { GoalStopHandoff } from './handoff.js';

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
  interrupted: boolean;
  durationMs: number | null;
  tokenIn: number | null;
  tokenOut: number | null;
  tokenSource: string | null;
  promptCacheHitTokens: number | null;
  promptCacheMissTokens: number | null;
  cacheWriteTokens: number | null;
  costMicroUsd: number | null;
  usageUnknown: boolean;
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

export interface GoalMergeAttemptView extends GoalMergeAttemptRow {
  conflictFiles: string[];
  parsedDetail: GoalMergeAttemptDetail | null;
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
    truthTreeSha: string | null;
    truthPassed: number | null;
    truthTotal: number | null;
    truthReasons: string[];
    truthBlindReviewStatus: BlindReviewStatus | null;
    advisoryAuditOnly: boolean;
    auditDetails: GoalNodeAuditDetail[];
    pendingExperimentGroupId: string | null;
    totalToolCalls: number;
    totalTokenIn: number;
    totalTokenOut: number;
    totalCostMicroUsd: number;
    unknownUsageCount: number;
    interruptedRunCount: number;
    hasContextDeltaEstimate: boolean;
    runs: GoalNodeRunSummary[];
    checkpoints: GoalNodeCheckpointItem[];
  }>;
  edges: GoalNodeEdgeRow[];
  mergeAttempts: GoalMergeAttemptView[];
  totalTruth: GoalTotalTruthSummary | null;
  stopHandoff: GoalStopHandoff | null;
  blueprintWarnings: BlueprintWarning[];
  adjudications: RunAdjudicationRecord[];
  writeEnforcement: WriteEnforcementMode | null;
  activeConflicts: {
    nodeId: string | null;
    nodeKey: string | null;
    round: number;
    items: GoalConflictItem[];
    oursTreeSha: string | null;
    theirsTreeSha: string | null;
    conflictedTreeSha: string | null;
    message: string | null;
  } | null;
  mergedChangedFiles: string[];
  excludedNodeIds: string[];
  hasWorkspaceChanges: boolean;
  budgetUsage: {
    elapsedMs: number;
    maxWallMs: number;
    activeSlots: number;
    totalCostMicroUsd: number;
    totalToolCalls: number;
    totalTokenIn: number;
    totalTokenOut: number;
    promptCacheHitTokens: number | null;
    promptCacheMissTokens: number | null;
    cacheWriteTokens: number | null;
    unknownUsageCount: number;
    interruptedRunCount: number;
    budgetExhausted: boolean;
    budgetExhaustedReason: string | null;
    hasContextDeltaEstimate: boolean;
    nodeCount: number;
  };
}

export interface GoalReduceOptions {
  resolverHarnessId?: string;
  instruction?: string;
  excludeNodeIds?: string[];
  includeNodeIds?: string[];
  resolutions?: Array<{ path: string; choice: 'ours' | 'theirs' }>;
  manual?: boolean;
  /** Internal flag: skip AI conflict resolution when Goal budget is already exhausted (zero-LLM merge only). */
  skipAiResolve?: boolean;
}

export interface GoalFixTruthOptions {
  harnessId?: string;
  instruction?: string;
}

export interface GoalDeliveryDiffView {
  goalId: string;
  baseSha: string;
  mergedTreeSha: string | null;
  diff: string;
  changedFiles: string[];
  writeEnforcement: WriteEnforcementMode | null;
  totalTruth: GoalTotalTruthSummary | null;
  mergeAttempts: GoalMergeAttemptView[];
}

export interface GoalApplyBranchResult {
  goalId: string;
  branchName: string;
  refName: string;
  commitSha: string;
  baseSha: string;
  treeSha: string;
  changedFiles: string[];
}

export const ACTIVE_NODE_STATES = new Set(['running', 'retrying']);
export const EDITABLE_GOAL_STATES = new Set<GoalState>(['drafting', 'awaiting_approval']);
export const RECOVERABLE_GOAL_STATES = new Set<GoalState>([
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

export function tierSortRank(h: HarnessRevision): number {
  const t = h.policy.pricingTier;
  if (t === 'local') return 0;
  if (t === 'free') return 1;
  if (h.adapterKind === 'fake') return 0;
  return 2;
}

export function resolverTierRank(h: HarnessRevision): number {
  const t = h.policy.pricingTier;
  if (t === 'free') return 0;
  if (h.adapterKind === 'fake') return 0;
  if (t === 'local') return 1;
  return 2;
}

export function pickDefaultPlannerHarness(harnesses: readonly HarnessRevision[]): HarnessRevision | undefined {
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

/**
 * Decision #2 (v1.2-a): default conflict resolver prefers `acp` (or `fake` in tests)
 * with client `fs/*` fence (`directDiskWriteBypass === false`) and `free` tier first,
 * falling back to other ACP harnesses sorted by tier (`free` -> `local` -> `paid`).
 */
export function pickDefaultResolverHarness(core: ControlPlane): HarnessRevision | undefined {
  const enabled = core.harnesses.list().filter((h) => h.enabled);
  if (enabled.length === 0) return undefined;
  const env = currentEnvPlatform();

  const latestBypass = (harnessId: string): number => {
    const row = core.storage.db.prepare(`
      SELECT direct_disk_write_bypass
      FROM harness_capabilities
      WHERE harness_id = ? AND env = ?
      ORDER BY measured_at DESC
      LIMIT 1
    `).get(harnessId, env) as { direct_disk_write_bypass: number } | undefined;
    if (!row) return 1; // Unmeasured ranks behind measured fenced harnesses
    return row.direct_disk_write_bypass === 0 ? 0 : 2;
  };

  const agentic = enabled.filter((h) => h.adapterKind === 'acp' || h.adapterKind === 'fake');
  const pool = agentic.length > 0 ? agentic : enabled;
  return [...pool].sort((a, b) => {
    const kindA = a.adapterKind === 'acp' ? 0 : a.adapterKind === 'fake' ? 1 : 2;
    const kindB = b.adapterKind === 'acp' ? 0 : b.adapterKind === 'fake' ? 1 : 2;
    if (kindA !== kindB) return kindA - kindB;
    const bypassDiff = latestBypass(a.harnessId) - latestBypass(b.harnessId);
    if (bypassDiff !== 0) return bypassDiff;
    const tierDiff = resolverTierRank(a) - resolverTierRank(b);
    if (tierDiff !== 0) return tierDiff;
    return a.harnessId.localeCompare(b.harnessId);
  })[0];
}

export function parseBudget(raw: string, maxConcurrentRuns: number): GoalBudgetEnvelope {
  try {
    return normalizeGoalBudget(JSON.parse(raw) as Partial<GoalBudgetEnvelope>, maxConcurrentRuns);
  } catch {
    return normalizeGoalBudget(undefined, maxConcurrentRuns);
  }
}

export function parseMergeAttemptDetail(raw: string | null): GoalMergeAttemptDetail | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as GoalMergeAttemptDetail;
    }
    return { message: raw };
  } catch {
    return { message: raw };
  }
}

export function toMergeAttemptView(row: GoalMergeAttemptRow): GoalMergeAttemptView {
  let conflictFiles: string[] = [];
  try {
    const arr = JSON.parse(row.conflict_files_json) as unknown;
    if (Array.isArray(arr)) conflictFiles = arr.map(String);
  } catch {
    conflictFiles = [];
  }
  return {
    ...row,
    conflictFiles,
    parsedDetail: parseMergeAttemptDetail(row.detail),
  };
}

export function readGoalOrThrow(core: ControlPlane, goalId: string): GoalRow {
  const row = core.storage.db
    .prepare('SELECT * FROM goals WHERE id = ?')
    .get(goalId) as GoalRow | undefined;
  if (!row) throw new CoreError(404, `Goal not found: ${goalId}`);
  return row;
}

export function readGoalNodes(core: ControlPlane, goalId: string): GoalNodeRow[] {
  return core.storage.db
    .prepare('SELECT * FROM goal_nodes WHERE goal_id = ? ORDER BY ordinal ASC')
    .all(goalId) as unknown as GoalNodeRow[];
}

export function readGoalEdges(core: ControlPlane, goalId: string): GoalNodeEdgeRow[] {
  return core.storage.db
    .prepare('SELECT * FROM goal_node_edges WHERE goal_id = ?')
    .all(goalId) as unknown as GoalNodeEdgeRow[];
}

export function readGoalMergeAttempts(core: ControlPlane, goalId: string): GoalMergeAttemptView[] {
  const rows = core.storage.db
    .prepare('SELECT * FROM goal_merge_attempts WHERE goal_id = ? ORDER BY round ASC')
    .all(goalId) as unknown as GoalMergeAttemptRow[];
  return rows.map(toMergeAttemptView);
}

export function classifyRunAudits(
  core: ControlPlane,
  runId: string,
): {
  hardDenialCount: number;
  advisoryAuditCount: number;
  totalCount: number;
  details: GoalNodeAuditDetail[];
} {
  const rows = core.storage.db.prepare(`
    SELECT seq, operation, reason, occurred_at
    FROM security_audit
    WHERE run_id = ?
    ORDER BY seq ASC
  `).all(runId) as Array<{ seq: number; operation: string; reason: string; occurred_at: number }>;

  if (rows.length === 0) {
    return { hardDenialCount: 0, advisoryAuditCount: 0, totalCount: 0, details: [] };
  }

  const errEvents = core.storage.db.prepare(`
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

export function isRunTimedOut(core: ControlPlane, run: TaskRunRow): boolean {
  const row = core.storage.db.prepare(`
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

export function inspectRunResumability(
  core: ControlPlane,
  run: TaskRunRow,
): { canResumeL1: boolean; canResumeL2: boolean } {
  if (run.state !== 'interrupted' && run.state !== 'failed') {
    return { canResumeL1: false, canResumeL2: false };
  }
  const session = core.storage.db
    .prepare('SELECT native_session_id, worktree_path FROM sessions WHERE id = ?')
    .get(run.session_id) as Pick<SessionRow, 'native_session_id' | 'worktree_path'> | undefined;
  const caps = core.harnesses.lookupCapabilities(run.harness_id, run.harness_bin_version, currentEnvPlatform());
  const canResumeL1 = Boolean(
    session
    && caps.sessionLoad
    && session.native_session_id
    && existsSync(session.worktree_path),
  );
  const canResumeL2 = Boolean(
    core.storage.db
      .prepare("SELECT 1 FROM task_run_events WHERE run_id = ? AND kind = 'checkpoint' AND tree_sha IS NOT NULL LIMIT 1")
      .get(run.id),
  );
  return { canResumeL1, canResumeL2 };
}

export function summarizeHarnessTiers(
  core: ControlPlane,
  harnessIds: readonly string[],
): { local: number; free: number; paid: number } {
  const out = { local: 0, free: 0, paid: 0 };
  for (const id of harnessIds) {
    try {
      const h = core.harnesses.current(id);
      const t = h.policy.pricingTier;
      if (t === 'local' || h.adapterKind === 'fake') out.local += 1;
      else if (t === 'free') out.free += 1;
      else out.paid += 1;
    } catch {
      out.paid += 1;
    }
  }
  return out;
}
