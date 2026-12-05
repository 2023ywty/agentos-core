import type {
  GoalBudgetEnvelope,
  GoalCriticality,
  GoalFailureCategory,
  GoalNodeState,
  RunState,
  TruthVerdictLevel,
} from '../../domain/types.js';
import { HARD_MAX_GOAL_NODES } from './dag.js';

export const DEFAULT_GOAL_WALL_MS = 30 * 60_000; // 30 minutes
export const MAX_GOAL_WALL_MS = 6 * 60 * 60_000; // 6 hours

export function normalizeGoalBudget(
  raw: Partial<GoalBudgetEnvelope> | null | undefined,
  maxConcurrentRuns: number,
): GoalBudgetEnvelope {
  const defaultSlots = Math.max(1, Math.min(2, maxConcurrentRuns));
  const goalMaxSlots = Math.max(
    1,
    Math.min(maxConcurrentRuns, Math.trunc(raw?.goalMaxSlots ?? defaultSlots)),
  );
  const maxNodes = Math.max(1, Math.min(HARD_MAX_GOAL_NODES, Math.trunc(raw?.maxNodes ?? 12)));
  const maxWallMs = Math.max(
    10_000,
    Math.min(MAX_GOAL_WALL_MS, Math.trunc(raw?.maxWallMs ?? DEFAULT_GOAL_WALL_MS)),
  );
  const maxCostMicroUsd =
    typeof raw?.maxCostMicroUsd === 'number' && Number.isFinite(raw.maxCostMicroUsd) && raw.maxCostMicroUsd > 0
      ? Math.trunc(raw.maxCostMicroUsd)
      : null;
  const maxTransientRetries = Math.max(0, Math.min(2, Math.trunc(raw?.maxTransientRetries ?? 1)));
  const maxReworkAttempts = Math.max(0, Math.min(2, Math.trunc(raw?.maxReworkAttempts ?? 1)));
  const maxConflictResolveRounds = Math.max(0, Math.min(3, Math.trunc(raw?.maxConflictResolveRounds ?? 2)));

  return {
    goalMaxSlots,
    maxNodes,
    maxWallMs,
    maxCostMicroUsd,
    maxTransientRetries,
    maxReworkAttempts,
    maxConflictResolveRounds,
  };
}

export interface ClassifyNodeFailureInput {
  runState: RunState;
  errorText?: string | null;
  truthVerdict?: TruthVerdictLevel | null;
  auditDenialCount: number;
  approvalRejectedOrExpired: boolean;
  isBudgetExhausted?: boolean;
  isManualStop?: boolean;
  isMergeConflict?: boolean;
}

const SAFETY_ERROR_PATTERNS = [
  /capability gate blocked/i,
  /capability_unmeasured/i,
  /outside .*allowlist/i,
  /file_scope/i,
  /external_effect_denied/i,
  /approval_scope/i,
  /harness_scope/i,
  /project_scope/i,
  /proposal write rejected/i,
  /approval expired/i,
];

/**
 * Deterministically maps a failed/cancelled/red run outcome into one of the 5 GoalFailureCategory buckets.
 * Zero LLM judgment is ever involved in failure classification.
 */
export function classifyNodeFailure(input: ClassifyNodeFailureInput): GoalFailureCategory {
  if (input.isMergeConflict) {
    return 'conflict';
  }
  if (input.isBudgetExhausted || input.isManualStop) {
    return 'budget_or_cancelled';
  }
  if (input.auditDenialCount > 0 || input.approvalRejectedOrExpired) {
    return 'safety_denied';
  }
  const err = input.errorText ?? '';
  if (SAFETY_ERROR_PATTERNS.some((rx) => rx.test(err))) {
    return 'safety_denied';
  }
  if (input.runState === 'cancelled') {
    return 'budget_or_cancelled';
  }
  if (input.runState === 'succeeded' && input.truthVerdict === 'red') {
    return 'truth_failed';
  }
  // `interrupted` or `failed` without safety denials -> transient (timeout, crash, network, 429/5xx)
  return 'transient';
}

export interface FailureDecisionInput {
  criticality: GoalCriticality;
  category: GoalFailureCategory;
  /** Number of transient retries already performed (`attempt_count - 1 - rework_count`). */
  transientRetriesUsed: number;
  /** Number of truth-failure rework attempts already performed. */
  reworkAttemptsUsed: number;
  /** Number of AI conflict-resolution rounds already performed (Reduce stage). */
  conflictRoundsUsed?: number;
  budget: GoalBudgetEnvelope;
  hasFallbackHarness: boolean;
}

export type FailureAction =
  | {
      kind: 'retry';
      nextNodeState: 'retrying';
      useFallbackHarness: boolean;
      blockDownstream: false;
      pauseGoalDispatch: false;
      haltGoal: false;
      notifyLevel: 'silent';
      reason: string;
    }
  | {
      kind: 'rework';
      nextNodeState: 'retrying';
      useFallbackHarness: boolean;
      blockDownstream: false;
      pauseGoalDispatch: false;
      haltGoal: false;
      notifyLevel: 'silent';
      reason: string;
    }
  | {
      kind: 'ai_resolve_conflict';
      nextNodeState: 'retrying';
      useFallbackHarness: false;
      blockDownstream: false;
      pauseGoalDispatch: false;
      haltGoal: false;
      notifyLevel: 'silent';
      reason: string;
    }
  | {
      kind: 'terminal';
      nextNodeState: Extract<GoalNodeState, 'failed' | 'degraded' | 'blocked_safety'>;
      useFallbackHarness: false;
      blockDownstream: boolean;
      pauseGoalDispatch: boolean;
      haltGoal: boolean;
      notifyLevel: 'silent' | 'high';
      reason: string;
    };

/**
 * Pure 2 × 5 deterministic failure policy matrix (`critical | optional` × 5 failure categories).
 *
 * Iron Laws:
 * - `safety_denied` NEVER retries (critical pauses new goal dispatches & alerts; optional isolates & alerts).
 * - `budget_or_cancelled` NEVER retries (halts goal cleanly).
 * - `optional` transient / truth_failed exhaustion degrades gracefully (`degraded`) without blocking critical path.
 * - `critical` exhaustion marks `failed`, blocks transitive downstream dependents, and raises high-priority alert.
 */
export function decideNodeFailureAction(input: FailureDecisionInput): FailureAction {
  const {
    criticality,
    category,
    transientRetriesUsed,
    reworkAttemptsUsed,
    conflictRoundsUsed = 0,
    budget,
    hasFallbackHarness,
  } = input;

  if (category === 'safety_denied') {
    return {
      kind: 'terminal',
      nextNodeState: 'blocked_safety',
      useFallbackHarness: false,
      blockDownstream: true,
      pauseGoalDispatch: criticality === 'critical',
      haltGoal: false,
      notifyLevel: 'high',
      reason: criticality === 'critical'
        ? 'critical_safety_denied_no_retry_pause_dispatch'
        : 'optional_safety_denied_no_retry_isolated',
    };
  }

  if (category === 'budget_or_cancelled') {
    return {
      kind: 'terminal',
      nextNodeState: 'failed',
      useFallbackHarness: false,
      blockDownstream: true,
      pauseGoalDispatch: true,
      haltGoal: true,
      notifyLevel: 'high',
      reason: 'budget_or_cancelled_hard_stop',
    };
  }

  if (category === 'transient') {
    if (transientRetriesUsed < budget.maxTransientRetries) {
      return {
        kind: 'retry',
        nextNodeState: 'retrying',
        useFallbackHarness: hasFallbackHarness,
        blockDownstream: false,
        pauseGoalDispatch: false,
        haltGoal: false,
        notifyLevel: 'silent',
        reason: `transient_retry_${transientRetriesUsed + 1}_of_${budget.maxTransientRetries}`,
      };
    }
    if (criticality === 'optional') {
      return {
        kind: 'terminal',
        nextNodeState: 'degraded',
        useFallbackHarness: false,
        blockDownstream: false,
        pauseGoalDispatch: false,
        haltGoal: false,
        notifyLevel: 'silent',
        reason: 'optional_transient_exhausted_degraded',
      };
    }
    return {
      kind: 'terminal',
      nextNodeState: 'failed',
      useFallbackHarness: false,
      blockDownstream: true,
      pauseGoalDispatch: false,
      haltGoal: false,
      notifyLevel: 'high',
      reason: 'critical_transient_exhausted',
    };
  }

  if (category === 'truth_failed') {
    if (criticality === 'critical' && reworkAttemptsUsed < budget.maxReworkAttempts) {
      return {
        kind: 'rework',
        nextNodeState: 'retrying',
        useFallbackHarness: hasFallbackHarness,
        blockDownstream: false,
        pauseGoalDispatch: false,
        haltGoal: false,
        notifyLevel: 'silent',
        reason: `critical_truth_rework_${reworkAttemptsUsed + 1}_of_${budget.maxReworkAttempts}`,
      };
    }
    if (criticality === 'optional') {
      return {
        kind: 'terminal',
        nextNodeState: 'degraded',
        useFallbackHarness: false,
        blockDownstream: false,
        pauseGoalDispatch: false,
        haltGoal: false,
        notifyLevel: 'silent',
        reason: 'optional_truth_failed_degraded',
      };
    }
    return {
      kind: 'terminal',
      nextNodeState: 'failed',
      useFallbackHarness: false,
      blockDownstream: true,
      pauseGoalDispatch: false,
      haltGoal: false,
      notifyLevel: 'high',
      reason: 'critical_truth_failed_exhausted',
    };
  }

  // `conflict` (Reduce merge stage, reused by v1.1-b reducer.ts)
  if (conflictRoundsUsed < budget.maxConflictResolveRounds) {
    return {
      kind: 'ai_resolve_conflict',
      nextNodeState: 'retrying',
      useFallbackHarness: false,
      blockDownstream: false,
      pauseGoalDispatch: false,
      haltGoal: false,
      notifyLevel: 'silent',
      reason: `conflict_ai_resolve_${conflictRoundsUsed + 1}_of_${budget.maxConflictResolveRounds}`,
    };
  }
  return {
    kind: 'terminal',
    nextNodeState: criticality === 'optional' ? 'degraded' : 'failed',
    useFallbackHarness: false,
    blockDownstream: criticality === 'critical',
    pauseGoalDispatch: criticality === 'critical',
    haltGoal: false,
    notifyLevel: 'high',
    reason: criticality === 'optional'
      ? 'optional_conflict_exhausted_skippable'
      : 'critical_conflict_exhausted_escalated',
  };
}
