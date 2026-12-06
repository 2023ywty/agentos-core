import { canonicalDigest } from '../domain/canonical-json.js';
import { CoreError } from '../domain/errors.js';
import type {
  EvalBatchItemRow,
  EvalCaseRow,
  EvalCaseSplit,
  EvalCheckSpec,
  EvalErrorMatrix,
  EvalSplitFilter,
  EvalVariantSpec,
  TaskRunRow,
  TokenUsageSource,
  VerifierSandboxPolicy,
  WriteEnforcementMode,
} from '../domain/types.js';
import { evaluateTokenComparison } from './gates.js';

export const MAX_EVAL_REPEAT_COUNT = 5;

export interface EvalJoinedItem extends EvalBatchItemRow {
  case_split: EvalCaseSplit;
  run_state: TaskRunRow['state'];
  harness_id: string;
  harness_version: number;
  harness_bin_version: string;
  interrupted: number;
  started_at: number | null;
  duration_ms: number | null;
  token_in: number | null;
  token_out: number | null;
  token_source: TokenUsageSource | null;
  cost_micro_usd: number | null;
  write_enforcement: WriteEnforcementMode | null;
  result_tree_sha: string | null;
  run_error: string | null;
}

export interface EvalVariantScoreboardRow {
  variantIndex: number;
  label: string;
  harnessId: string;
  agentId: string | null;
  agentVersion: number | null;
  repeatCount: number;
  uniqueCases: number;
  passedAllCases: number;
  passedAnyCases: number;
  flippedCases: number;
  totalCases: number;
  passedCases: number;
  failedCases: number;
  errorCases: number;
  pendingCases: number;
  /** Backwards-compatible alias for `singlePassRate`. */
  passRate: number | null;
  singlePassRate: number | null;
  passAllAtN: number | null;
  passAnyAtN: number | null;
  flipRate: number | null;
  avgDurationMs: number | null;
  p50DurationMs: number | null;
  totalTokenIn: number | null;
  totalTokenOut: number | null;
  tokenSource: TokenUsageSource | null;
  totalCostMicroUsd: number | null;
  costPerSolvedMicroUsd: number | null;
  errorMatrix: EvalErrorMatrix;
  bypassCount: number;
  ignoredTouchedCount: number;
  unknownUsageCount: number;
  interruptedCount: number;
  feedbackTags: Record<string, number>;
}

export interface EvalSplitAggregate {
  split: EvalCaseSplit;
  uniqueCases: number;
  itemCount: number;
  passedItems: number;
  failedItems: number;
  errorItems: number;
  pendingItems: number;
  singlePassRate: number | null;
  passAllAtN: number | null;
  flipRate: number | null;
  errorMatrix: EvalErrorMatrix;
}

export interface EvalBatchComparableReport {
  replaySha: string;
  batch: {
    id: string;
    suite_id: string;
    project_id: string;
    base_sha: string;
    max_slots: number;
    repeat_count: number;
    split_filter: EvalSplitFilter;
    evaluator_digest: string;
    input_fingerprint: string;
    state: string;
    created_at: number;
    completed_at: number | null;
    variants: EvalVariantSpec[];
  };
  scoreboard: EvalVariantScoreboardRow[];
  matrix: Array<{ caseId: string; split: EvalCaseSplit }>;
  splitBreakdown: Record<EvalCaseSplit, EvalSplitAggregate>;
}

export interface EvalVariantDelta {
  variantIndex: number;
  label: string;
  baselineLabel: string | null;
  candidateLabel: string | null;
  singlePassRateDelta: number | null;
  passAllAtNDelta: number | null;
  flipRateDelta: number | null;
  costPerSolvedDeltaMicroUsd: number | null;
  avgDurationDeltaMs: number | null;
  errorMatrixDelta: EvalErrorMatrix;
  baseline: Pick<
    EvalVariantScoreboardRow,
    'singlePassRate' | 'passAllAtN' | 'flipRate' | 'costPerSolvedMicroUsd' | 'totalCostMicroUsd' | 'errorMatrix' | 'passedCases' | 'totalCases' | 'passedAllCases' | 'uniqueCases'
  > | null;
  candidate: Pick<
    EvalVariantScoreboardRow,
    'singlePassRate' | 'passAllAtN' | 'flipRate' | 'costPerSolvedMicroUsd' | 'totalCostMicroUsd' | 'errorMatrix' | 'passedCases' | 'totalCases' | 'passedAllCases' | 'uniqueCases'
  > | null;
}

export interface EvalBatchComparison {
  comparable: true;
  inputFingerprint: string;
  evaluatorDigest: string;
  baseSha: string;
  baselineSha: string;
  candidateSha: string;
  repeatCount: number;
  splitFilter: EvalSplitFilter;
  maxSlots: number;
  baselineBatchId: string;
  candidateBatchId: string;
  variantDeltas: EvalVariantDelta[];
  /** Aggregate-only split breakdown (never exposes per-case `validation` failure details). */
  splitBreakdown: {
    development: {
      baseline: EvalSplitAggregate;
      candidate: EvalSplitAggregate;
      singlePassRateDelta: number | null;
      passAllAtNDelta: number | null;
      flipRateDelta: number | null;
    };
    validation: {
      baseline: EvalSplitAggregate;
      candidate: EvalSplitAggregate;
      singlePassRateDelta: number | null;
      passAllAtNDelta: number | null;
      flipRateDelta: number | null;
    };
  };
}

export function normalizeEvalSplit(raw?: string | null): EvalCaseSplit {
  if (raw === undefined || raw === null || raw === '') return 'development';
  if (raw === 'development' || raw === 'validation') return raw;
  throw new CoreError(422, `Invalid eval case split: ${raw} (expected 'development' or 'validation')`);
}

export function normalizeEvalSplitFilter(raw?: string | null): EvalSplitFilter {
  if (raw === undefined || raw === null || raw === '') return 'all';
  if (raw === 'all' || raw === 'development' || raw === 'validation') return raw;
  throw new CoreError(422, `Invalid eval splitFilter: ${raw} (expected 'all', 'development', or 'validation')`);
}

export function normalizeEvalRepeatCount(raw?: number | null): number {
  if (raw === undefined || raw === null) return 1;
  if (!Number.isInteger(raw) || raw < 1 || raw > MAX_EVAL_REPEAT_COUNT) {
    throw new CoreError(422, `Eval repeatCount must be an integer between 1 and ${MAX_EVAL_REPEAT_COUNT}`);
  }
  return raw;
}

/**
 * Code-level holdout firewall (`development` vs `validation`).
 * Rejects any attempt to feed `validation` split failure details back into policy drafting,
 * editing, or counterfactual analysis.
 */
export function assertDevelopmentOnlySplit(split: string, context: string): void {
  if (split !== 'development') {
    throw new CoreError(
      422,
      `Holdout isolation blocked: cannot feed '${split}' split details into ${context} (only 'development' split is permitted).`,
      'validation_leak_blocked',
      'validation_leak_blocked',
    );
  }
}

export function computeEvalEvaluatorDigest(
  cases: Array<Pick<EvalCaseRow, 'id' | 'checks_json'>>,
  verifierSandbox?: VerifierSandboxPolicy,
): string {
  const normalizedCases = [...cases]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((c) => ({
      id: c.id,
      checks: JSON.parse(c.checks_json) as EvalCheckSpec[],
    }));
  return canonicalDigest({
    version: 'agentos-eval-evaluator-v1',
    verifierSandbox: verifierSandbox
      ? {
          mode: verifierSandbox.mode,
          image: verifierSandbox.image ?? null,
          memoryMb: verifierSandbox.memoryMb ?? null,
          cpus: verifierSandbox.cpus ?? null,
          pidsLimit: verifierSandbox.pidsLimit ?? null,
          tmpfsMb: verifierSandbox.tmpfsMb ?? null,
          mountLinkDirsReadOnly: verifierSandbox.mountLinkDirsReadOnly ?? true,
        }
      : { mode: 'host' },
    cases: normalizedCases,
  });
}

export function computeEvalInputFingerprint(input: {
  suiteId: string;
  baseSha: string;
  repeatCount: number;
  maxSlots: number;
  splitFilter: EvalSplitFilter;
  cases: Array<
    Pick<
      EvalCaseRow,
      'id' | 'ordinal' | 'title' | 'description' | 'acceptance' | 'acceptance_kind' | 'split' | 'paths_json' | 'checks_json'
    >
  >;
  evaluatorDigest: string;
}): string {
  const canonicalCases = [...input.cases]
    .sort((a, b) => a.ordinal - b.ordinal || a.id.localeCompare(b.id))
    .map((c) => ({
      id: c.id,
      ordinal: c.ordinal,
      split: c.split,
      title: c.title,
      description: c.description,
      acceptance: c.acceptance,
      acceptanceKind: c.acceptance_kind,
      paths: JSON.parse(c.paths_json) as string[],
      checks: JSON.parse(c.checks_json) as EvalCheckSpec[],
    }));
  return canonicalDigest({
    version: 'agentos-eval-input-v1',
    suiteId: input.suiteId,
    baseSha: input.baseSha,
    repeatCount: input.repeatCount,
    maxSlots: input.maxSlots,
    splitFilter: input.splitFilter,
    evaluatorDigest: input.evaluatorDigest,
    cases: canonicalCases,
  });
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function round4(val: number): number {
  return Number(val.toFixed(4));
}

function deltaOrNull(cand: number | null, base: number | null, round = true): number | null {
  if (cand === null || base === null) return null;
  const d = cand - base;
  return round ? round4(d) : d;
}

export function accumulateErrorMatrix(
  items: ReadonlyArray<Pick<EvalJoinedItem, 'run_id' | 'grade_state' | 'run_state' | 'result_tree_sha'>>,
  humanOverrideRuns: ReadonlySet<string>,
): EvalErrorMatrix {
  let falseRejections = 0;
  let missedViolations = 0;
  let executionFailures = 0;
  for (const it of items) {
    if (it.grade_state === 'pending' || it.grade_state === 'passed') continue;
    // Crashes, timeouts, cancellations, interruptions, or missing snapshots NEVER count as valid rejections.
    if (it.grade_state === 'error') {
      executionFailures += 1;
      continue;
    }
    if (humanOverrideRuns.has(it.run_id)) {
      falseRejections += 1;
    } else if (it.run_state === 'succeeded' && Boolean(it.result_tree_sha)) {
      missedViolations += 1;
    } else {
      executionFailures += 1;
    }
  }
  return { falseRejections, missedViolations, executionFailures };
}

function computeCaseStability(
  items: ReadonlyArray<Pick<EvalJoinedItem, 'case_id' | 'variant_index' | 'grade_state'>>,
  repeatCount: number,
  groupByVariant: boolean,
): {
  uniqueGroups: number;
  gradedGroups: number;
  passedAllGroups: number;
  passedAnyGroups: number;
  flippedGroups: number;
} {
  const byKey = new Map<string, Array<Pick<EvalJoinedItem, 'grade_state'>>>();
  for (const it of items) {
    const key = groupByVariant ? `${it.case_id}::${it.variant_index}` : it.case_id;
    const arr = byKey.get(key) ?? [];
    arr.push(it);
    byKey.set(key, arr);
  }
  let gradedGroups = 0;
  let passedAllGroups = 0;
  let passedAnyGroups = 0;
  let flippedGroups = 0;
  for (const group of byKey.values()) {
    if (group.some((g) => g.grade_state === 'pending')) continue;
    gradedGroups += 1;
    const passed = group.filter((g) => g.grade_state === 'passed').length;
    const nonPassed = group.length - passed;
    if (passed === group.length && group.length >= repeatCount) passedAllGroups += 1;
    if (passed > 0) passedAnyGroups += 1;
    if (repeatCount >= 2 && passed > 0 && nonPassed > 0) flippedGroups += 1;
  }
  return {
    uniqueGroups: byKey.size,
    gradedGroups,
    passedAllGroups,
    passedAnyGroups,
    flippedGroups,
  };
}

export function computeVariantMetrics(params: {
  variant: EvalVariantSpec;
  variantIndex: number;
  items: EvalJoinedItem[];
  repeatCount: number;
  ignoredByRun: ReadonlyMap<string, number>;
  tagsByRun: ReadonlyMap<string, string[]>;
  humanOverrideRuns: ReadonlySet<string>;
}): EvalVariantScoreboardRow {
  const { variant, variantIndex, items, repeatCount, ignoredByRun, tagsByRun, humanOverrideRuns } = params;
  const passedCases = items.filter((it) => it.grade_state === 'passed').length;
  const failedCases = items.filter((it) => it.grade_state === 'failed').length;
  const errorCases = items.filter((it) => it.grade_state === 'error').length;
  const pendingCases = items.filter((it) => it.grade_state === 'pending').length;
  const gradedTotal = passedCases + failedCases + errorCases;

  const stability = computeCaseStability(items, repeatCount, false);
  const singlePassRate = gradedTotal > 0 ? round4(passedCases / gradedTotal) : null;
  const passAllAtN = stability.gradedGroups > 0 ? round4(stability.passedAllGroups / stability.gradedGroups) : null;
  const passAnyAtN = stability.gradedGroups > 0 ? round4(stability.passedAnyGroups / stability.gradedGroups) : null;
  const flipRate = stability.gradedGroups > 0 ? round4(stability.flippedGroups / stability.gradedGroups) : null;

  // Exclude permanently interrupted runs from latency averages/medians so crash/timeout gaps never pollute timing.
  const durations = items
    .filter((it) => it.interrupted === 0)
    .map((it) => it.duration_ms)
    .filter((d): d is number => typeof d === 'number');
  const avgDurationMs = durations.length > 0
    ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length)
    : null;

  const vTokCmp = evaluateTokenComparison(items.map((it) => ({ token_source: it.token_source })));
  let totalTokenIn: number | null = null;
  let totalTokenOut: number | null = null;
  if (vTokCmp.comparable) {
    totalTokenIn = items.reduce((acc, it) => acc + (it.token_in ?? 0), 0);
    totalTokenOut = items.reduce((acc, it) => acc + (it.token_out ?? 0), 0);
  }

  // Honest nullable cost accounting: NEVER fabricate 0 when any graded run lacks reported cost.
  const gradedItems = items.filter((it) => it.grade_state !== 'pending');
  const hasCompleteCost = gradedItems.length > 0 && gradedItems.every((it) => typeof it.cost_micro_usd === 'number');
  const totalCostMicroUsd = hasCompleteCost
    ? gradedItems.reduce((acc, it) => acc + (it.cost_micro_usd ?? 0), 0)
    : null;
  const costPerSolvedMicroUsd =
    totalCostMicroUsd !== null && stability.passedAllGroups > 0
      ? Math.round(totalCostMicroUsd / stability.passedAllGroups)
      : null;

  const feedbackTags: Record<string, number> = {};
  let bypassCount = 0;
  let ignoredTouchedCount = 0;
  let unknownUsageCount = 0;
  let interruptedCount = 0;
  for (const it of items) {
    if (it.write_enforcement === 'worktree-only-unverified') bypassCount += 1;
    if ((ignoredByRun.get(it.run_id) ?? 0) > 0) ignoredTouchedCount += 1;
    if (it.interrupted === 1) interruptedCount += 1;
    if (
      ['succeeded', 'failed', 'interrupted', 'cancelled'].includes(it.run_state)
      && it.started_at !== null
      && it.token_source === null
      && it.cost_micro_usd === null
    ) {
      unknownUsageCount += 1;
    }
    for (const tag of tagsByRun.get(it.run_id) ?? []) {
      feedbackTags[tag] = (feedbackTags[tag] ?? 0) + 1;
    }
  }

  return {
    variantIndex,
    label: variant.label,
    harnessId: variant.harnessId,
    agentId: variant.agentId ?? null,
    agentVersion: variant.agentVersion ?? null,
    repeatCount,
    uniqueCases: stability.uniqueGroups,
    passedAllCases: stability.passedAllGroups,
    passedAnyCases: stability.passedAnyGroups,
    flippedCases: stability.flippedGroups,
    totalCases: items.length,
    passedCases,
    failedCases,
    errorCases,
    pendingCases,
    passRate: singlePassRate,
    singlePassRate,
    passAllAtN,
    passAnyAtN,
    flipRate,
    avgDurationMs,
    p50DurationMs: median(durations),
    totalTokenIn,
    totalTokenOut,
    tokenSource: vTokCmp.source ?? (vTokCmp.sources.length > 1 ? 'mixed' : null),
    totalCostMicroUsd,
    costPerSolvedMicroUsd,
    errorMatrix: accumulateErrorMatrix(items, humanOverrideRuns),
    bypassCount,
    ignoredTouchedCount,
    unknownUsageCount,
    interruptedCount,
    feedbackTags,
  };
}

export function computeSplitBreakdown(
  items: EvalJoinedItem[],
  repeatCount: number,
  humanOverrideRuns: ReadonlySet<string>,
): Record<EvalCaseSplit, EvalSplitAggregate> {
  const build = (split: EvalCaseSplit): EvalSplitAggregate => {
    const sub = items.filter((it) => it.case_split === split);
    const uniqueCaseIds = new Set(sub.map((it) => it.case_id));
    const passedItems = sub.filter((it) => it.grade_state === 'passed').length;
    const failedItems = sub.filter((it) => it.grade_state === 'failed').length;
    const errorItems = sub.filter((it) => it.grade_state === 'error').length;
    const pendingItems = sub.filter((it) => it.grade_state === 'pending').length;
    const graded = passedItems + failedItems + errorItems;
    const stab = computeCaseStability(sub, repeatCount, true);
    return {
      split,
      uniqueCases: uniqueCaseIds.size,
      itemCount: sub.length,
      passedItems,
      failedItems,
      errorItems,
      pendingItems,
      singlePassRate: graded > 0 ? round4(passedItems / graded) : null,
      passAllAtN: stab.gradedGroups > 0 ? round4(stab.passedAllGroups / stab.gradedGroups) : null,
      flipRate: stab.gradedGroups > 0 ? round4(stab.flippedGroups / stab.gradedGroups) : null,
      errorMatrix: accumulateErrorMatrix(sub, humanOverrideRuns),
    };
  };
  return {
    development: build('development'),
    validation: build('validation'),
  };
}

export function computeBatchReplaySha(
  batch: {
    id: string;
    suite_id: string;
    base_sha: string;
    input_fingerprint: string;
    evaluator_digest: string;
    repeat_count: number;
    split_filter: string;
  },
  rawItems: ReadonlyArray<{
    case_id: string;
    variant_index: number;
    repeat_index: number;
    run_id: string;
    grade_state: string;
    passed_checks: number;
    total_checks: number;
  }>,
): string {
  const ordered = [...rawItems]
    .sort((a, b) =>
      a.case_id.localeCompare(b.case_id)
      || a.variant_index - b.variant_index
      || a.repeat_index - b.repeat_index,
    )
    .map((i) => [
      i.case_id,
      i.variant_index,
      i.repeat_index,
      i.run_id,
      i.grade_state,
      i.passed_checks,
      i.total_checks,
    ]);
  return canonicalDigest({
    version: 'agentos-eval-replay-v1',
    batchId: batch.id,
    suiteId: batch.suite_id,
    baseSha: batch.base_sha,
    inputFingerprint: batch.input_fingerprint,
    evaluatorDigest: batch.evaluator_digest,
    repeatCount: batch.repeat_count,
    splitFilter: batch.split_filter,
    items: ordered,
  });
}

export function computeBatchComparison(
  baseline: EvalBatchComparableReport,
  candidate: EvalBatchComparableReport,
): EvalBatchComparison {
  const b = baseline.batch;
  const c = candidate.batch;
  if (b.input_fingerprint !== c.input_fingerprint) {
    const diffs: string[] = [];
    if (b.suite_id !== c.suite_id) diffs.push(`suite_id (${b.suite_id.slice(0, 8)} != ${c.suite_id.slice(0, 8)})`);
    if (b.base_sha !== c.base_sha) diffs.push(`base_sha (${b.base_sha.slice(0, 8)} != ${c.base_sha.slice(0, 8)})`);
    if (b.repeat_count !== c.repeat_count) diffs.push(`repeat_count (${b.repeat_count} != ${c.repeat_count})`);
    if (b.split_filter !== c.split_filter) diffs.push(`split_filter (${b.split_filter} != ${c.split_filter})`);
    if (b.max_slots !== c.max_slots) diffs.push(`max_slots (${b.max_slots} != ${c.max_slots})`);
    if (b.evaluator_digest !== c.evaluator_digest) {
      diffs.push(`evaluator_digest (${b.evaluator_digest.slice(0, 10)} != ${c.evaluator_digest.slice(0, 10)})`);
    }
    const bCases = baseline.matrix.map((m) => `${m.caseId}:${m.split}`).sort().join(',');
    const cCases = candidate.matrix.map((m) => `${m.caseId}:${m.split}`).sort().join(',');
    if (bCases !== cCases) diffs.push('cases/splits set changed');
    if (diffs.length === 0) diffs.push('case definition or scope paths changed');
    throw new CoreError(
      422,
      `Eval input_fingerprint mismatch — refusing apples-to-oranges comparison (${b.input_fingerprint.slice(0, 12)} vs ${c.input_fingerprint.slice(0, 12)}): ${diffs.join('; ')}`,
      undefined,
      'eval_fingerprint_mismatch',
    );
  }

  const maxVariants = Math.max(baseline.scoreboard.length, candidate.scoreboard.length);
  const variantDeltas: EvalVariantDelta[] = [];
  for (let i = 0; i < maxVariants; i += 1) {
    const bv = baseline.scoreboard[i] ?? null;
    const cv = candidate.scoreboard[i] ?? null;
    const pick = (row: EvalVariantScoreboardRow | null) =>
      row
        ? {
            singlePassRate: row.singlePassRate,
            passAllAtN: row.passAllAtN,
            flipRate: row.flipRate,
            costPerSolvedMicroUsd: row.costPerSolvedMicroUsd,
            totalCostMicroUsd: row.totalCostMicroUsd,
            errorMatrix: row.errorMatrix,
            passedCases: row.passedCases,
            totalCases: row.totalCases,
            passedAllCases: row.passedAllCases,
            uniqueCases: row.uniqueCases,
          }
        : null;
    variantDeltas.push({
      variantIndex: i,
      label: cv?.label ?? bv?.label ?? `variant#${i + 1}`,
      baselineLabel: bv?.label ?? null,
      candidateLabel: cv?.label ?? null,
      singlePassRateDelta: deltaOrNull(cv?.singlePassRate ?? null, bv?.singlePassRate ?? null),
      passAllAtNDelta: deltaOrNull(cv?.passAllAtN ?? null, bv?.passAllAtN ?? null),
      flipRateDelta: deltaOrNull(cv?.flipRate ?? null, bv?.flipRate ?? null),
      costPerSolvedDeltaMicroUsd: deltaOrNull(cv?.costPerSolvedMicroUsd ?? null, bv?.costPerSolvedMicroUsd ?? null, false),
      avgDurationDeltaMs: deltaOrNull(cv?.avgDurationMs ?? null, bv?.avgDurationMs ?? null, false),
      errorMatrixDelta: {
        falseRejections: (cv?.errorMatrix.falseRejections ?? 0) - (bv?.errorMatrix.falseRejections ?? 0),
        missedViolations: (cv?.errorMatrix.missedViolations ?? 0) - (bv?.errorMatrix.missedViolations ?? 0),
        executionFailures: (cv?.errorMatrix.executionFailures ?? 0) - (bv?.errorMatrix.executionFailures ?? 0),
      },
      baseline: pick(bv),
      candidate: pick(cv),
    });
  }

  const splitPair = (split: EvalCaseSplit) => {
    const bs = baseline.splitBreakdown[split];
    const cs = candidate.splitBreakdown[split];
    return {
      baseline: bs,
      candidate: cs,
      singlePassRateDelta: deltaOrNull(cs.singlePassRate, bs.singlePassRate),
      passAllAtNDelta: deltaOrNull(cs.passAllAtN, bs.passAllAtN),
      flipRateDelta: deltaOrNull(cs.flipRate, bs.flipRate),
    };
  };

  return {
    comparable: true,
    inputFingerprint: b.input_fingerprint,
    evaluatorDigest: b.evaluator_digest,
    baseSha: b.base_sha,
    baselineSha: baseline.replaySha,
    candidateSha: candidate.replaySha,
    repeatCount: b.repeat_count,
    splitFilter: b.split_filter,
    maxSlots: b.max_slots,
    baselineBatchId: b.id,
    candidateBatchId: c.id,
    variantDeltas,
    splitBreakdown: {
      development: splitPair('development'),
      validation: splitPair('validation'),
    },
  };
}
