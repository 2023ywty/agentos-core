import type {
  GoalBudgetEnvelope,
  GoalCriticality,
  GoalFailureCategory,
  GoalNodeState,
  RunState,
  TruthVerdictLevel,
} from '../../domain/types.js';
import { HARD_MAX_GOAL_NODES } from './dag.js';

export const DEFAULT_GOAL_WALL_MS = 2 * 60 * 60_000; // 2 hours
export const MAX_GOAL_WALL_MS = 24 * 60 * 60_000; // 24 hours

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
  const rawWall = raw?.maxWallMs;
  const maxWallMs = rawWall === 0
    ? 0
    : Math.max(
        10_000,
        Math.min(MAX_GOAL_WALL_MS, Math.trunc(rawWall ?? DEFAULT_GOAL_WALL_MS)),
      );
  const maxCostMicroUsd =
    typeof raw?.maxCostMicroUsd === 'number' && Number.isFinite(raw.maxCostMicroUsd) && raw.maxCostMicroUsd > 0
      ? Math.trunc(raw.maxCostMicroUsd)
      : null;
  const maxTransientRetries = Math.max(0, Math.min(2, Math.trunc(raw?.maxTransientRetries ?? 1)));
  const maxReworkAttempts = Math.max(0, Math.min(2, Math.trunc(raw?.maxReworkAttempts ?? 1)));
  const maxConflictResolveRounds = Math.max(0, Math.min(3, Math.trunc(raw?.maxConflictResolveRounds ?? 2)));
  const rawBlind = raw?.blindReview;
  let blindReview: GoalBudgetEnvelope['blindReview'];
  if (rawBlind && typeof rawBlind === 'object') {
    const out: NonNullable<GoalBudgetEnvelope['blindReview']> = {};
    if (typeof rawBlind.enabled === 'boolean') out.enabled = rawBlind.enabled;
    if (rawBlind.trigger === 'always' || rawBlind.trigger === 'goal_only' || rawBlind.trigger === 'sensitive_or_goal') {
      out.trigger = rawBlind.trigger;
    }
    if (rawBlind.reviewerHarnessId === null) {
      out.reviewerHarnessId = null;
    } else if (typeof rawBlind.reviewerHarnessId === 'string' && rawBlind.reviewerHarnessId.trim()) {
      out.reviewerHarnessId = rawBlind.reviewerHarnessId.trim();
    }
    if (typeof rawBlind.maxReviewRounds === 'number' && Number.isFinite(rawBlind.maxReviewRounds)) {
      out.maxReviewRounds = Math.max(0, Math.min(2, Math.trunc(rawBlind.maxReviewRounds)));
    }
    if (Object.keys(out).length > 0) blindReview = out;
  }

  return {
    goalMaxSlots,
    maxNodes,
    maxWallMs,
    maxCostMicroUsd,
    maxTransientRetries,
    maxReworkAttempts,
    maxConflictResolveRounds,
    ...(blindReview ? { blindReview } : {}),
  };
}

export interface ClassifyNodeFailureInput {
  runState: RunState;
  errorText?: string | null;
  truthVerdict?: TruthVerdictLevel | null;
  /** Legacy total count; treated as `hardDenialCount` when `hardDenialCount` is omitted. */
  auditDenialCount?: number;
  /** Hard execution-blocking security denials (capability gate, file scope, deny-mode kill, lock fence). */
  hardDenialCount?: number;
  /** Post-hoc advisory audit alerts logged under `externalEffectDefault='ask'` while the run kept running. */
  advisoryAuditCount?: number;
  /** True when the run stopped due to wall-clock or idle timeout (never masked by earlier advisory audits). */
  isTimeout?: boolean;
  approvalRejectedOrExpired: boolean;
  isBudgetExhausted?: boolean;
  isManualStop?: boolean;
  isMergeConflict?: boolean;
}

const TIMEOUT_ERROR_RE = /\b(idle timed out|timed out after \d+ms)\b/i;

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
 * Deterministically maps a failed/interrupted/cancelled/red/advisory run outcome into one of the 5 GoalFailureCategory buckets.
 * Iron Law:
 * - Timeouts (`isTimeout` or timeout message on `interrupted`/`failed`) classify as `transient` BEFORE advisory audits
 *   so an earlier `ask`-mode audit alert never masks a real timeout as `safety_denied`!
 */
export function classifyNodeFailure(input: ClassifyNodeFailureInput): GoalFailureCategory {
  if (input.isMergeConflict) {
    return 'conflict';
  }
  if (input.isBudgetExhausted || input.isManualStop) {
    return 'budget_or_cancelled';
  }
  const err = input.errorText ?? '';
  const hardDenials = input.hardDenialCount ?? input.auditDenialCount ?? 0;
  const advisoryAudits = input.advisoryAuditCount ?? 0;
  const timedOut = input.isTimeout === true || ((input.runState === 'interrupted' || input.runState === 'failed') && TIMEOUT_ERROR_RE.test(err));

  if (timedOut && hardDenials === 0 && !input.approvalRejectedOrExpired) {
    return 'transient';
  }
  if (hardDenials > 0 || input.approvalRejectedOrExpired) {
    return 'safety_denied';
  }
  if (SAFETY_ERROR_PATTERNS.some((rx) => rx.test(err))) {
    return 'safety_denied';
  }
  if (input.runState === 'cancelled') {
    return 'budget_or_cancelled';
  }
  if (input.runState === 'succeeded' && advisoryAudits > 0) {
    return 'safety_denied';
  }
  if (input.runState === 'succeeded' && input.truthVerdict === 'red') {
    return 'truth_failed';
  }
  // `interrupted` or `failed` without hard safety denials -> transient (timeout, crash, network, 429/5xx)
  return 'transient';
}

export interface FailureDecisionInput {
  criticality: GoalCriticality;
  category: GoalFailureCategory;
  /** True when the run actually succeeded and only post-hoc `ask`-mode advisory audit warnings were logged. */
  advisoryAuditOnly?: boolean;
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
    advisoryAuditOnly = false,
    transientRetriesUsed,
    reworkAttemptsUsed,
    conflictRoundsUsed = 0,
    budget,
    hasFallbackHarness,
  } = input;

  if (category === 'safety_denied') {
    // Optional branches with post-hoc `ask`-mode advisory audits degrade cleanly with amber warning (never deadlock critical path).
    if (advisoryAuditOnly && criticality === 'optional') {
      return {
        kind: 'terminal',
        nextNodeState: 'degraded',
        useFallbackHarness: false,
        blockDownstream: false,
        pauseGoalDispatch: false,
        haltGoal: false,
        notifyLevel: 'silent',
        reason: 'optional_advisory_audit_degraded',
      };
    }
    return {
      kind: 'terminal',
      nextNodeState: 'blocked_safety',
      useFallbackHarness: false,
      // Iron Law (Decision #4): optional branch failures NEVER block critical downstream nodes!
      blockDownstream: criticality === 'critical',
      pauseGoalDispatch: criticality === 'critical',
      haltGoal: false,
      notifyLevel: 'high',
      reason: advisoryAuditOnly
        ? 'critical_advisory_audit_awaiting_confirm'
        : criticality === 'critical'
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
