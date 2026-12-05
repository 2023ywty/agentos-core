import { CoreError } from '../domain/errors.js';
import type {
  EvalCheckResult,
  EvalCheckSpec,
  ProjectTruthProfile,
  TruthVerdictLevel,
  WriteEnforcementMode,
} from '../domain/types.js';
import { buildChildEnv, killProcessTree, spawnSupervised } from '../runtime/process-supervisor.js';
import type { GitLedger } from '../workspace/git-ledger.js';
import { isPathWithinScope, normalizeObservedRepoPath, validateScopedPaths } from '../workspace/scope-guard.js';

export const MAX_COMMAND_TIMEOUT_MS = 600_000; // 10 minutes for real build/test suites

export function matchPattern(text: string, pattern: string, isRegex?: boolean): boolean {
  if (!isRegex) return text.includes(pattern);
  try {
    return new RegExp(pattern, 'm').test(text);
  } catch {
    throw new CoreError(422, `Invalid regex pattern in check: ${pattern}`);
  }
}

export function normalizeAllowPrefixes(raw?: readonly string[]): string[] {
  return (raw ?? [])
    .map((p) => p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').trim())
    .filter(Boolean);
}

export function findUnexemptedIgnoredTouched(
  ignoredTouched: readonly string[],
  allowPrefixes: readonly string[],
): string[] {
  const normalizedPrefixes = normalizeAllowPrefixes(allowPrefixes);
  return ignoredTouched.filter((entry) => {
    const norm = entry.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    return !normalizedPrefixes.some((pref) => {
      const base = pref.replace(/\/+$/, '');
      return norm === pref || norm === base || norm.startsWith(`${base}/`);
    });
  });
}

export function validateCheckSpecs(
  checks: readonly EvalCheckSpec[],
  fallbackScopedPaths: readonly string[] = [],
  options: { allowUnscopedPathsCheck?: boolean } = {},
): EvalCheckSpec[] {
  const normalized: EvalCheckSpec[] = [];
  for (const c of checks) {
    if ((c.kind === 'diff_contains' || c.kind === 'file_contains') && c.isRegex) {
      try {
        new RegExp(c.pattern, 'm');
      } catch {
        throw new CoreError(422, `Invalid regex pattern in check: ${c.pattern}`);
      }
      normalized.push(c);
    } else if (c.kind === 'paths_within_scope') {
      const explicit = c.paths ? validateScopedPaths(c.paths, true) : [];
      if (explicit.length === 0 && fallbackScopedPaths.length === 0 && !options.allowUnscopedPathsCheck) {
        throw new CoreError(
          422,
          'paths_within_scope check requires non-empty check.paths or case paths',
          'file_scope',
        );
      }
      normalized.push(
        explicit.length > 0 ? { kind: 'paths_within_scope', paths: explicit } : { kind: 'paths_within_scope' },
      );
    } else if (c.kind === 'command') {
      if (c.linkDirs && c.linkDirs.length > 0 && c.prepare) {
        throw new CoreError(
          422,
          'Command check cannot combine linkDirs and prepare: prepare commands could mutate source-repo directories through junctions. Use either linkDirs or prepare, not both.',
        );
      }
      normalized.push(c);
    } else {
      normalized.push(c);
    }
  }
  return normalized;
}

export async function runIsolatedGraderCommand(
  cwd: string,
  command: string,
  args: string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ exitCode: number; output: string }> {
  if (signal?.aborted) {
    return { exitCode: 130, output: '[aborted: grading cancelled or lease lost]' };
  }
  const child = spawnSupervised(command, args, {
    cwd,
    env: buildChildEnv([]), // Never leak secrets into host-executed grader commands
  });
  let out = '';
  const append = (chunk: Buffer) => {
    if (out.length < 4000) out += chunk.toString('utf8');
  };
  child.stdout?.on('data', append);
  child.stderr?.on('data', append);

  return new Promise<{ exitCode: number; output: string }>((resolve) => {
    let settled = false;
    const onAbort = () => {
      void killProcessTree(child, 300);
      finish(130, '\n[aborted: grading cancelled or lease lost]');
    };
    const finish = (exitCode: number, suffix = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ exitCode, output: (out + suffix).trim().slice(0, 1000) });
    };
    const timer = setTimeout(() => {
      void killProcessTree(child, 500);
      finish(124, `\n[timed out after ${timeoutMs}ms]`);
    }, Math.min(MAX_COMMAND_TIMEOUT_MS, Math.max(1000, timeoutMs)));
    timer.unref();

    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (err) => finish(127, `\n${err.message}`));
    child.on('close', (code) => finish(code ?? 1));
  });
}

export interface SnapshotDiffInput {
  diff: string;
  changedFiles: string[];
  ignoredTouched: string[];
}

export interface EvaluateChecksParams {
  ledger: GitLedger;
  workspaceRoot: string;
  runBase: string;
  resultTreeSha: string;
  diff: SnapshotDiffInput;
  checks: readonly EvalCheckSpec[];
  fallbackScopePaths: readonly string[];
  allowUnscopedPathsPass?: boolean;
  signal?: AbortSignal;
  shouldStop?: () => boolean;
  onAfterCheck?: () => void;
}

export async function evaluateChecksAgainstSnapshot(params: EvaluateChecksParams): Promise<EvalCheckResult[]> {
  const {
    ledger,
    workspaceRoot,
    runBase,
    resultTreeSha,
    diff,
    checks,
    fallbackScopePaths,
    allowUnscopedPathsPass = false,
    signal,
    shouldStop,
    onAfterCheck,
  } = params;

  const changedSet = new Set(diff.changedFiles.map(normalizeObservedRepoPath));
  const results: EvalCheckResult[] = [];

  for (const check of checks) {
    if (shouldStop?.() || signal?.aborted) break;
    try {
      if (check.kind === 'file_changed') {
        const target = normalizeObservedRepoPath(check.path);
        const passed = changedSet.has(target);
        results.push({
          kind: 'file_changed',
          passed,
          detail: passed ? `Changed: ${target}` : `Expected changed file missing: ${target}`,
          evidenceSource: 'client-executed',
        });
      } else if (check.kind === 'diff_contains') {
        const passed = matchPattern(diff.diff, check.pattern, check.isRegex);
        results.push({
          kind: 'diff_contains',
          passed,
          detail: passed ? `Diff matched ${check.pattern}` : `Diff did not match ${check.pattern}`,
          evidenceSource: 'client-executed',
        });
      } else if (check.kind === 'file_contains') {
        const target = normalizeObservedRepoPath(check.path);
        const content = await ledger.readFileFromTree(workspaceRoot, resultTreeSha, target);
        const passed = content !== null && matchPattern(content, check.pattern, check.isRegex);
        results.push({
          kind: 'file_contains',
          passed,
          detail: content === null
            ? `File missing in snapshot: ${target}`
            : passed
              ? `${target} matched ${check.pattern}`
              : `${target} did not match ${check.pattern}`,
          evidenceSource: 'client-executed',
        });
      } else if (check.kind === 'no_ignored_touched') {
        const violations = findUnexemptedIgnoredTouched(diff.ignoredTouched, check.allowPrefixes ?? []);
        const passed = violations.length === 0;
        const exempted = diff.ignoredTouched.length - violations.length;
        results.push({
          kind: 'no_ignored_touched',
          passed,
          detail: passed
            ? (exempted > 0
              ? `Zero disallowed .gitignore files touched (${exempted} build/cache path(s) exempted)`
              : 'Zero .gitignore files touched')
            : `Ignored files touched: ${violations.join(', ')}`,
          evidenceSource: 'client-executed',
        });
      } else if (check.kind === 'paths_within_scope') {
        const allowed = check.paths && check.paths.length > 0 ? check.paths : fallbackScopePaths;
        if (allowed.length === 0) {
          results.push({
            kind: 'paths_within_scope',
            passed: allowUnscopedPathsPass,
            detail: allowUnscopedPathsPass
              ? 'No task scope paths declared (unscoped evidence-review)'
              : 'No scope paths configured for paths_within_scope (fail-closed)',
            evidenceSource: 'client-executed',
          });
        } else {
          const drifted = diff.changedFiles.filter((f) => !isPathWithinScope(f, [...allowed]));
          const passed = drifted.length === 0;
          results.push({
            kind: 'paths_within_scope',
            passed,
            detail: passed
              ? `All ${diff.changedFiles.length} changed file(s) within scope (${allowed.join(', ')})`
              : `Out-of-scope file(s): ${drifted.join(', ')} (allowed: ${allowed.join(', ')})`,
            evidenceSource: 'client-executed',
          });
        }
      } else if (check.kind === 'command') {
        if (check.linkDirs && check.linkDirs.length > 0 && check.prepare) {
          results.push({
            kind: 'command',
            passed: false,
            detail: 'Invalid check: linkDirs and prepare cannot be combined (prepare could mutate source-repo junctions)',
            evidenceSource: 'client-executed',
          });
        } else {
          const cmdRes = await ledger.withEphemeralTreeCheckout(
            workspaceRoot,
            runBase,
            resultTreeSha,
            async (dir) => {
              if (check.prepare) {
                const prep = await runIsolatedGraderCommand(
                  dir,
                  check.prepare.command,
                  check.prepare.args ?? [],
                  check.prepare.timeoutMs ?? 300_000,
                  signal,
                );
                if (prep.exitCode !== 0) {
                  return {
                    exitCode: prep.exitCode,
                    output: `[prepare failed exit=${prep.exitCode}] ${prep.output}`,
                  };
                }
              }
              return runIsolatedGraderCommand(
                dir,
                check.command,
                check.args ?? [],
                check.timeoutMs ?? 60_000,
                signal,
              );
            },
            { linkDirs: check.linkDirs },
          );
          const passed = cmdRes.exitCode === 0;
          results.push({
            kind: 'command',
            passed,
            detail: `exit=${cmdRes.exitCode}${cmdRes.output ? ` · ${cmdRes.output.slice(0, 240)}` : ''}`,
            evidenceSource: 'client-executed',
          });
        }
      }
    } catch (err) {
      results.push({
        kind: check.kind,
        passed: false,
        detail: err instanceof Error ? err.message : String(err),
        evidenceSource: 'client-executed',
      });
    }
    onAfterCheck?.();
  }

  return results;
}

export interface ComputeTruthVerdictInput {
  profile: ProjectTruthProfile;
  results: readonly EvalCheckResult[];
  changedFiles: readonly string[];
  ignoredTouched: readonly string[];
  auditDenialCount: number;
  writeEnforcement: WriteEnforcementMode | null;
  aborted?: boolean;
}

export interface ComputedTruthVerdict {
  verdict: TruthVerdictLevel;
  passedChecks: number;
  totalChecks: number;
  reasons: string[];
  notifySuppressed: boolean;
}

/**
 * Pure deterministic truth-verdict classifier for everyday `evidence-review` runs.
 * Priority: red > amber > green (zero LLM judgment; fail-closed when unconfigured or bypassed).
 */
export function computeTruthVerdict(input: ComputeTruthVerdictInput): ComputedTruthVerdict {
  const {
    profile,
    results,
    changedFiles,
    ignoredTouched,
    auditDenialCount,
    writeEnforcement,
    aborted = false,
  } = input;

  const totalChecks = profile.checks.length;
  const passedChecks = results.filter((r) => r.passed).length;
  const failedResults = results.filter((r) => !r.passed);

  const redReasons: string[] = [];
  const amberReasons: string[] = [];

  for (const failed of failedResults) {
    redReasons.push(`check_failed:${failed.kind}`);
  }
  if (auditDenialCount > 0) {
    redReasons.push(`security_audit_denied:${auditDenialCount}`);
  }

  if (aborted || results.length < totalChecks) {
    amberReasons.push('grading_aborted');
  }
  if (totalChecks === 0) {
    amberReasons.push('no_truth_checks_configured');
  }

  if (profile.sensitivePaths.length > 0 && changedFiles.length > 0) {
    const touchedSensitive = changedFiles.filter((file) => isPathWithinScope(file, profile.sensitivePaths));
    for (const file of touchedSensitive.slice(0, 5)) {
      amberReasons.push(`sensitive_path_touched:${normalizeObservedRepoPath(file)}`);
    }
  }

  // Respect explicit `no_ignored_touched.allowPrefixes` exemptions when configured on the project profile.
  const configuredAllowPrefixes = profile.checks
    .filter((c): c is Extract<EvalCheckSpec, { kind: 'no_ignored_touched' }> => c.kind === 'no_ignored_touched')
    .flatMap((c) => c.allowPrefixes ?? []);
  const unexemptedIgnored = findUnexemptedIgnoredTouched(ignoredTouched, configuredAllowPrefixes);
  if (unexemptedIgnored.length > 0) {
    amberReasons.push(`ignored_touched:${unexemptedIgnored.slice(0, 3).join(',')}`);
  }

  if (writeEnforcement === 'worktree-only-unverified' && !profile.allowBypassGreen) {
    amberReasons.push('write_fence_bypassed');
  }

  let verdict: TruthVerdictLevel;
  let reasons: string[];
  if (redReasons.length > 0) {
    verdict = 'red';
    reasons = [...new Set([...redReasons, ...amberReasons])];
  } else if (amberReasons.length > 0) {
    verdict = 'amber';
    reasons = [...new Set(amberReasons)];
  } else {
    verdict = 'green';
    reasons = ['all_checks_passed'];
  }

  const notifySuppressed = verdict === 'green' && profile.notifyMode === 'exception_only';
  return {
    verdict,
    passedChecks,
    totalChecks,
    reasons,
    notifySuppressed,
  };
}
