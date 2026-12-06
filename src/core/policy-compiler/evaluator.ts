import { CoreError } from '../../domain/errors.js';
import type {
  EvalCheckSpec,
  PolicyCounterfactualReceipt,
  PolicyHardGuardSpec,
  PolicyPaybackSummary,
  PolicyRulePriority,
  PolicyRuleRow,
  PolicyRuleSpec,
  PolicySoftInstructionSpec,
  VerifierSandboxPolicy,
} from '../../domain/types.js';
import type { SandboxManager } from '../../sandbox/index.js';
import type { GitLedger } from '../../workspace/git-ledger.js';
import { normalizeObservedRepoPath } from '../../workspace/scope-guard.js';
import {
  evaluateChecksAgainstSnapshot,
  findModifiedProtectedTests,
  matchesProtectedTestPath,
  matchPattern,
} from '../truth-grader.js';
import {
  STALE_OVERRIDE_MIN_HITS,
  STALE_OVERRIDE_RATE,
  STALE_ZERO_HIT_MS,
  type HardGuardEvalResult,
  type HardGuardSnapshotContext,
} from './types.js';

function normalizePattern(raw: string): string {
  return raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').trim();
}

export function extractAddedDiffLinesByFile(diffText: string): Array<{ file: string; line: string }> {
  const added: Array<{ file: string; line: string }> = [];
  let currentFile = '';
  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith('diff --git ')) {
      currentFile = '';
      continue;
    }
    if (rawLine.startsWith('+++ ')) {
      const target = rawLine.slice(4).trim();
      if (target === '/dev/null') {
        currentFile = '';
      } else {
        currentFile = normalizeObservedRepoPath(target.startsWith('b/') ? target.slice(2) : target);
      }
      continue;
    }
    if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      added.push({ file: currentFile, line: rawLine.slice(1) });
    }
  }
  return added;
}

/**
 * Deterministic `P1 hard_guard` evaluator (5 executable guard types, zero LLM calls).
 */
export function evaluateHardGuard(
  spec: PolicyHardGuardSpec,
  ctx: HardGuardSnapshotContext,
): HardGuardEvalResult {
  const customMsg = spec.message ? ` — ${spec.message}` : '';

  if (spec.guardType === 'forbid_path_pattern') {
    const matched = ctx.changedFiles
      .filter((file) => matchesProtectedTestPath(file, spec.patterns))
      .map((file) => normalizeObservedRepoPath(file));
    const unique = [...new Set(matched)].sort();
    if (unique.length > 0) {
      return {
        passed: false,
        matchedItems: unique,
        detail: `Forbidden path(s) modified (${unique.slice(0, 6).join(', ')})${customMsg}`,
      };
    }
    return {
      passed: true,
      matchedItems: [],
      detail: `None of ${ctx.changedFiles.length} changed file(s) matched forbidden patterns`,
    };
  }

  if (spec.guardType === 'forbid_diff_pattern') {
    const addedLines = extractAddedDiffLinesByFile(ctx.diffText);
    const hasPathFilter = Boolean(spec.pathPatterns && spec.pathPatterns.length > 0);
    const hits: string[] = [];
    for (const entry of addedLines) {
      if (hasPathFilter && (!entry.file || !matchesProtectedTestPath(entry.file, spec.pathPatterns!))) {
        continue;
      }
      for (const pat of spec.patterns) {
        if (matchPattern(entry.line, pat, spec.isRegex)) {
          const preview = entry.line.trim().slice(0, 100);
          hits.push(`${entry.file || '(diff)'}: ${pat} => ${preview}`);
          if (hits.length >= 10) break;
        }
      }
      if (hits.length >= 10) break;
    }
    if (hits.length > 0) {
      return {
        passed: false,
        matchedItems: hits,
        detail: `Forbidden added diff pattern matched (${hits[0]})${customMsg}`,
      };
    }
    return {
      passed: true,
      matchedItems: [],
      detail: `Checked ${addedLines.length} added diff line(s); no forbidden pattern found`,
    };
  }

  if (spec.guardType === 'require_diff_with_file') {
    const triggered = ctx.changedFiles
      .filter((f) => matchesProtectedTestPath(f, spec.triggerPatterns))
      .map((f) => normalizeObservedRepoPath(f));
    if (triggered.length === 0) {
      return {
        passed: true,
        matchedItems: [],
        detail: 'No trigger path changed; co-change requirement not invoked',
      };
    }
    const satisfied = ctx.changedFiles.some((f) => matchesProtectedTestPath(f, spec.requiredPatterns));
    if (!satisfied) {
      return {
        passed: false,
        matchedItems: [...new Set(triggered)].sort(),
        detail: `Changed [${triggered.slice(0, 4).join(', ')}] without companion change matching [${spec.requiredPatterns.join(', ')}]${customMsg}`,
      };
    }
    return {
      passed: true,
      matchedItems: [],
      detail: `Co-change requirement satisfied for [${triggered.slice(0, 4).join(', ')}]`,
    };
  }

  if (spec.guardType === 'forbid_protected_test_mutation') {
    const patterns = spec.testPatterns && spec.testPatterns.length > 0
      ? spec.testPatterns
      : ctx.protectedTestPaths;
    const mutated = findModifiedProtectedTests(ctx.changedWithStatus, patterns);
    if (mutated.length > 0) {
      return {
        passed: false,
        matchedItems: mutated,
        detail: `Protected test file(s) modified/deleted: ${mutated.slice(0, 6).join(', ')}${customMsg}`,
      };
    }
    return {
      passed: true,
      matchedItems: [],
      detail: `No existing protected test file mutated (${patterns.length} pattern(s))`,
    };
  }

  // require_check_kind
  const missing = spec.checkKinds.filter((k) => !ctx.passedCheckKinds.has(k));
  if (missing.length > 0) {
    return {
      passed: false,
      matchedItems: missing,
      detail: `Missing passing host-executed check kind(s): ${missing.join(', ')}${customMsg}`,
    };
  }
  return {
    passed: true,
    matchedItems: [],
    detail: `All required passing check kind(s) present: ${spec.checkKinds.join(', ')}`,
  };
}

/**
 * Prevents silently downgrading or weakening an active `P1 hard_guard` (Decision D11).
 * To remove or weaken a `P1 hard_guard`, a human operator must explicitly retire or rollback it first.
 */
export function assertNoHardGuardDowngrade(
  existing: { ruleKey: string; version: number; priority: PolicyRulePriority; spec: PolicyRuleSpec } | null,
  candidate: { priority: PolicyRulePriority; spec: PolicyRuleSpec },
): void {
  if (!existing || existing.priority !== 'P1' || existing.spec.kind !== 'hard_guard') {
    return;
  }
  if (candidate.priority !== 'P1' || candidate.spec.kind !== 'hard_guard') {
    throw new CoreError(
      422,
      `Hard guard downgrade blocked: active rule '${existing.ruleKey}' v${existing.version} is P1 (hard_guard) and cannot be downgraded to ${candidate.priority} (${candidate.spec.kind}). Explicitly retire or rollback the P1 rule first.`,
      'policy_downgrade_blocked',
      'policy_downgrade_blocked',
    );
  }
  const prev = existing.spec;
  const next = candidate.spec;
  if (prev.guardType !== next.guardType) {
    throw new CoreError(
      422,
      `Hard guard downgrade blocked: active P1 rule '${existing.ruleKey}' uses guardType '${prev.guardType}' and cannot be replaced in-place with '${next.guardType}'.`,
      'policy_downgrade_blocked',
      'policy_downgrade_blocked',
    );
  }

  const requireSuperset = (oldList: readonly string[], newList: readonly string[], label: string, normPath = true) => {
    const nextSet = new Set(newList.map((s) => (normPath ? normalizePattern(s) : s)));
    const dropped = oldList.filter((s) => !nextSet.has(normPath ? normalizePattern(s) : s));
    if (dropped.length > 0) {
      throw new CoreError(
        422,
        `Hard guard relaxation blocked on '${existing.ruleKey}': removed ${label} [${dropped.join(', ')}].`,
        'policy_downgrade_blocked',
        'policy_downgrade_blocked',
      );
    }
  };

  if (prev.guardType === 'forbid_path_pattern' && next.guardType === 'forbid_path_pattern') {
    requireSuperset(prev.patterns, next.patterns, 'forbidden path pattern(s)');
  } else if (prev.guardType === 'forbid_diff_pattern' && next.guardType === 'forbid_diff_pattern') {
    requireSuperset(prev.patterns, next.patterns, 'forbidden diff pattern(s)', false);
    const prevPaths = prev.pathPatterns ?? [];
    const nextPaths = next.pathPatterns ?? [];
    if (prevPaths.length === 0 && nextPaths.length > 0) {
      throw new CoreError(
        422,
        `Hard guard relaxation blocked on '${existing.ruleKey}': cannot narrow repo-wide forbid_diff_pattern to [${nextPaths.join(', ')}].`,
        'policy_downgrade_blocked',
        'policy_downgrade_blocked',
      );
    }
    if (prevPaths.length > 0 && nextPaths.length > 0) {
      requireSuperset(prevPaths, nextPaths, 'pathPatterns');
    }
  } else if (prev.guardType === 'require_diff_with_file' && next.guardType === 'require_diff_with_file') {
    requireSuperset(prev.triggerPatterns, next.triggerPatterns, 'triggerPatterns');
    requireSuperset(prev.requiredPatterns, next.requiredPatterns, 'requiredPatterns');
  } else if (prev.guardType === 'forbid_protected_test_mutation' && next.guardType === 'forbid_protected_test_mutation') {
    const prevT = prev.testPatterns ?? [];
    const nextT = next.testPatterns ?? [];
    if (prevT.length === 0 && nextT.length > 0) {
      throw new CoreError(
        422,
        `Hard guard relaxation blocked on '${existing.ruleKey}': cannot narrow project-wide protected test guard to subset [${nextT.join(', ')}].`,
        'policy_downgrade_blocked',
        'policy_downgrade_blocked',
      );
    }
    if (prevT.length > 0 && nextT.length > 0) {
      requireSuperset(prevT, nextT, 'testPatterns');
    }
  } else if (prev.guardType === 'require_check_kind' && next.guardType === 'require_check_kind') {
    requireSuperset(prev.checkKinds, next.checkKinds, 'required checkKinds', false);
  }
}

export async function runSingleVariableCounterfactual(params: {
  ledger: GitLedger;
  workspaceRoot: string;
  targetRunId: string;
  baseSha: string;
  treeSha: string;
  ruleSha: string;
  spec: PolicyRuleSpec;
  protectedTestPaths: string[];
  passedCheckKinds: ReadonlySet<EvalCheckSpec['kind']>;
  ignoredTouched: string[];
  fallbackScopePaths: string[];
  sandbox?: SandboxManager;
  verifierSandbox?: VerifierSandboxPolicy;
  now: number;
}): Promise<PolicyCounterfactualReceipt> {
  const { spec, targetRunId, baseSha, treeSha, ruleSha, now } = params;

  if (spec.kind === 'soft_instruction_pr') {
    return {
      targetRunId,
      treeSha,
      baseSha,
      ruleSha,
      wouldHaveCaught: false,
      detail: 'P4 soft_instruction_pr changes runtime prompt instructions and cannot be deterministically proven against a frozen Git tree snapshot.',
      causalNote: '待验证建议：需通过 Eval 批次重跑对比验证是否真实改善，禁止仅凭历史事件 ID 假定因果。',
      checkedAt: now,
    };
  }

  const [diffText, changedFiles, changedWithStatus] = await Promise.all([
    params.ledger.diffFromRunBase(params.workspaceRoot, baseSha, treeSha),
    params.ledger.listChangedFiles(params.workspaceRoot, baseSha, treeSha),
    params.ledger.listChangedFilesWithStatus(params.workspaceRoot, baseSha, treeSha),
  ]);

  if (spec.kind === 'hard_guard') {
    const res = evaluateHardGuard(spec, {
      changedFiles,
      changedWithStatus,
      diffText,
      protectedTestPaths: params.protectedTestPaths,
      passedCheckKinds: params.passedCheckKinds,
    });
    const wouldHaveCaught = !res.passed;
    return {
      targetRunId,
      treeSha,
      baseSha,
      ruleSha,
      wouldHaveCaught,
      detail: res.detail,
      causalNote: wouldHaveCaught
        ? '单变量反事实复现通过：该 P1 硬策略在原始失败快照上确实会拦截该次坏产出。'
        : '假因果警告：该 P1 硬策略未能拦住原始失败快照，请核查模式是否漏写或根因归因偏差（仍保持「待验证建议」）。',
      checkedAt: now,
    };
  }

  const checksToRun: EvalCheckSpec[] = spec.kind === 'truth_check' ? [spec.check] : spec.checks;
  const results = await evaluateChecksAgainstSnapshot({
    ledger: params.ledger,
    workspaceRoot: params.workspaceRoot,
    runBase: baseSha,
    resultTreeSha: treeSha,
    diff: {
      changedFiles,
      diff: diffText,
      ignoredTouched: params.ignoredTouched,
    },
    checks: checksToRun,
    fallbackScopePaths: spec.kind === 'eval_case' && spec.paths?.length ? spec.paths : params.fallbackScopePaths,
    allowUnscopedPathsPass: false,
    sandbox: params.sandbox,
    verifierSandbox: params.verifierSandbox,
  });

  const failed = results.filter((r) => !r.passed);
  const wouldHaveCaught = failed.length > 0;
  return {
    targetRunId,
    treeSha,
    baseSha,
    ruleSha,
    wouldHaveCaught,
    detail: wouldHaveCaught
      ? `Caught by ${failed.length}/${results.length} check(s): ${failed.map((f) => `${f.kind} (${f.detail})`).join('; ').slice(0, 600)}`
      : `All ${results.length} check(s) passed on the historical failure snapshot (did NOT catch the failure).`,
    causalNote: wouldHaveCaught
      ? `单变量反事实复现通过：该 ${spec.kind === 'truth_check' ? 'P2 检查' : 'P3 回归用例'} 确实能捕获原始失败快照。`
      : '假因果警告：检查在原始失败快照上竟然全部通过，说明该规则未能捕获当年故障（仍保持「待验证建议」）。',
    checkedAt: now,
  };
}

export function detectStaleReason(
  rule: Pick<PolicyRuleRow, 'state' | 'hit_count' | 'human_override_count' | 'last_hit_at' | 'valid_from' | 'created_at'>,
  nowMs: number,
): string | null {
  if (rule.state !== 'active') return null;
  if (rule.hit_count >= STALE_OVERRIDE_MIN_HITS) {
    const rate = rule.human_override_count / rule.hit_count;
    if (rate > STALE_OVERRIDE_RATE) {
      const pct = Math.round(rate * 100);
      return `high_override_rate:${pct}% (${rule.human_override_count}/${rule.hit_count} > 35%)`;
    }
  }
  const anchor = rule.last_hit_at ?? rule.valid_from ?? rule.created_at;
  const idleMs = nowMs - anchor;
  if (idleMs >= STALE_ZERO_HIT_MS) {
    const idleDays = Math.floor(idleMs / 86_400_000);
    return `zero_hits_${idleDays}d (>= 90d without trigger)`;
  }
  return null;
}

export function computePaybackSummary(
  rule: Pick<
    PolicyRuleRow,
    'compile_cost_micro_usd' | 'est_save_per_hit_micro_usd' | 'hit_count' | 'blocked_count' | 'human_override_count'
  >,
): PolicyPaybackSummary {
  const compileCostMicroUsd = rule.compile_cost_micro_usd;
  const estSavePerHitMicroUsd = rule.est_save_per_hit_micro_usd;
  const overrideRate = rule.hit_count > 0
    ? Number((rule.human_override_count / rule.hit_count).toFixed(4))
    : null;
  const effectiveBlocks = Math.max(0, rule.blocked_count - rule.human_override_count);

  let hitsToBreakEven: number | null = null;
  if (compileCostMicroUsd !== null) {
    if (compileCostMicroUsd === 0) {
      hitsToBreakEven = 0;
    } else if (estSavePerHitMicroUsd !== null && estSavePerHitMicroUsd > 0) {
      hitsToBreakEven = Math.ceil(compileCostMicroUsd / estSavePerHitMicroUsd);
    }
  }

  const netSavedMicroUsd =
    compileCostMicroUsd !== null && estSavePerHitMicroUsd !== null
      ? effectiveBlocks * estSavePerHitMicroUsd - compileCostMicroUsd
      : null;

  return {
    compileCostMicroUsd,
    estSavePerHitMicroUsd,
    hitCount: rule.hit_count,
    blockedCount: rule.blocked_count,
    humanOverrideCount: rule.human_override_count,
    overrideRate,
    effectiveBlocks,
    hitsToBreakEven,
    netSavedMicroUsd,
  };
}

export function buildSoftInstructionDiffPreview(
  existingInstructions: Array<{ ruleKey: string; heading?: string; instruction: string }>,
  candidateRuleKey: string,
  spec: PolicySoftInstructionSpec,
): string {
  const lines: string[] = [
    '--- a/policy-instructions.md (active P4)',
    '+++ b/policy-instructions.md (proposed P4)',
    '@@ Active Runtime Policy Instructions (Appended Read-Only) @@',
  ];
  for (const item of existingInstructions) {
    if (item.ruleKey === candidateRuleKey) {
      lines.push(`- ### ${item.heading || item.ruleKey}`);
      for (const l of item.instruction.split(/\r?\n/)) lines.push(`- ${l}`);
    } else {
      lines.push(`  ### ${item.heading || item.ruleKey}`);
    }
  }
  lines.push(`+ ### ${spec.heading || candidateRuleKey}`);
  if (spec.targetAgentIds && spec.targetAgentIds.length > 0) {
    lines.push(`+ (scope agents: ${spec.targetAgentIds.join(', ')})`);
  }
  for (const l of spec.instruction.split(/\r?\n/)) {
    lines.push(`+ ${l}`);
  }
  return lines.join('\n');
}
