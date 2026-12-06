import type { HarnessPolicy, RunState, TokenUsageSource } from '../domain/types.js';

export interface UsageSnapshot {
  tokenIn: number | null;
  tokenOut: number | null;
  tokenSource: TokenUsageSource | null;
  costMicroUsd: number | null;
  promptCacheHitTokens: number | null;
  promptCacheMissTokens: number | null;
  cacheWriteTokens: number | null;
}

const TERMINAL_RUN_STATES = new Set<string>(['succeeded', 'failed', 'interrupted', 'cancelled']);

/**
 * Returns true when an executed terminal Run never reported token usage or cost.
 * Never treats missing usage as `0`; surfaces `unknown` as a first-class metric.
 */
export function isUnknownUsageRun(run: {
  state: RunState | string;
  started_at: number | null;
  token_source: TokenUsageSource | string | null;
  cost_micro_usd: number | null;
}): boolean {
  return (
    TERMINAL_RUN_STATES.has(run.state)
    && run.started_at !== null
    && run.token_source === null
    && run.cost_micro_usd === null
  );
}

/**
 * Adds an optional non-negative integer metric without coercing `null` (unreported) into `0`.
 */
export function addNullableInt(acc: number | null, incoming: number | null | undefined): number | null {
  if (typeof incoming !== 'number' || !Number.isFinite(incoming) || incoming < 0) {
    return acc;
  }
  const n = Math.trunc(incoming);
  return acc === null ? n : acc + n;
}

/**
 * Computes micro-USD cost honestly (`null` when usage was never reported!):
 * - Uses provider-reported `reportedCostMicroUsd` verbatim when > 0.
 * - Returns `null` when `usage.tokenSource === null` (NEVER coerces missing usage to `0`!).
 * - Returns `0` ONLY when usage WAS reported (`tokenSource !== null`) and rates are `0` (local/free).
 * - Note: when `tokenSource === 'context-delta'`, this represents a single-window lower-bound estimate.
 */
export function computeRunCostMicroUsd(
  usage: { tokenIn: number | null; tokenOut: number | null; tokenSource: TokenUsageSource | null },
  policy: HarnessPolicy,
  reportedCostMicroUsd: number | null,
): number | null {
  if (typeof reportedCostMicroUsd === 'number' && Number.isFinite(reportedCostMicroUsd) && reportedCostMicroUsd > 0) {
    return Math.round(reportedCostMicroUsd);
  }
  if (usage.tokenSource === null) return null;
  const inRate = typeof policy.inputUsdPer1M === 'number' && Number.isFinite(policy.inputUsdPer1M) && policy.inputUsdPer1M >= 0
    ? policy.inputUsdPer1M
    : 0;
  const outRate = typeof policy.outputUsdPer1M === 'number' && Number.isFinite(policy.outputUsdPer1M) && policy.outputUsdPer1M >= 0
    ? policy.outputUsdPer1M
    : 0;
  if (inRate === 0 && outRate === 0) return 0;
  return Math.max(0, Math.round((usage.tokenIn ?? 0) * inRate + (usage.tokenOut ?? 0) * outRate));
}

/**
 * Per-run usage accumulator preserving:
 * - Authoritative `provider-usage` precedence over estimated `context-delta` deltas (avoids double-counting).
 * - Strict `null` distinction for unreported usage and unreported prefix-cache metrics.
 */
export class UsageAccumulator {
  private providerTokenIn = 0;
  private providerTokenOut = 0;
  private hasProviderUsage = false;
  private contextDeltaTokenIn = 0;
  private contextDeltaTokenOut = 0;
  private hasContextDeltaUsage = false;
  private otherTokenIn = 0;
  private otherTokenOut = 0;
  private hasOtherUsage = false;
  private reportedCostMicroUsd: number | null = null;
  private promptCacheHitTokens: number | null = null;
  private promptCacheMissTokens: number | null = null;
  private cacheWriteTokens: number | null = null;

  record(ev: {
    tokenIn: number;
    tokenOut: number;
    costMicroUsd?: number;
    source: 'provider-usage' | 'context-delta' | string;
    promptCacheHitTokens?: number | null;
    promptCacheMissTokens?: number | null;
    cacheWriteTokens?: number | null;
  }): void {
    if (typeof ev.costMicroUsd === 'number' && Number.isFinite(ev.costMicroUsd) && ev.costMicroUsd >= 0) {
      this.reportedCostMicroUsd = (this.reportedCostMicroUsd ?? 0) + ev.costMicroUsd;
    }
    if (ev.source === 'provider-usage') {
      this.hasProviderUsage = true;
      this.providerTokenIn += ev.tokenIn;
      this.providerTokenOut += ev.tokenOut;
    } else if (ev.source === 'context-delta') {
      this.hasContextDeltaUsage = true;
      this.contextDeltaTokenIn += ev.tokenIn;
      this.contextDeltaTokenOut += ev.tokenOut;
    } else {
      this.hasOtherUsage = true;
      this.otherTokenIn += ev.tokenIn;
      this.otherTokenOut += ev.tokenOut;
    }
    this.promptCacheHitTokens = addNullableInt(this.promptCacheHitTokens, ev.promptCacheHitTokens);
    this.promptCacheMissTokens = addNullableInt(this.promptCacheMissTokens, ev.promptCacheMissTokens);
    this.cacheWriteTokens = addNullableInt(this.cacheWriteTokens, ev.cacheWriteTokens);
  }

  snapshot(policy: HarnessPolicy): UsageSnapshot {
    let tokenIn: number | null;
    let tokenOut: number | null;
    let tokenSource: TokenUsageSource | null;

    if (this.hasProviderUsage) {
      tokenIn = this.providerTokenIn;
      tokenOut = this.providerTokenOut;
      tokenSource = 'provider-usage';
    } else if (this.hasContextDeltaUsage && !this.hasOtherUsage) {
      tokenIn = this.contextDeltaTokenIn;
      tokenOut = this.contextDeltaTokenOut;
      tokenSource = 'context-delta';
    } else if (this.hasOtherUsage && !this.hasContextDeltaUsage) {
      tokenIn = this.otherTokenIn;
      tokenOut = this.otherTokenOut;
      tokenSource = 'mixed';
    } else if (this.hasContextDeltaUsage && this.hasOtherUsage) {
      tokenIn = this.contextDeltaTokenIn + this.otherTokenIn;
      tokenOut = this.contextDeltaTokenOut + this.otherTokenOut;
      tokenSource = 'mixed';
    } else {
      tokenIn = null;
      tokenOut = null;
      tokenSource = null;
    }

    return {
      tokenIn,
      tokenOut,
      tokenSource,
      costMicroUsd: computeRunCostMicroUsd({ tokenIn, tokenOut, tokenSource }, policy, this.reportedCostMicroUsd),
      promptCacheHitTokens: this.promptCacheHitTokens,
      promptCacheMissTokens: this.promptCacheMissTokens,
      cacheWriteTokens: this.cacheWriteTokens,
    };
  }
}
