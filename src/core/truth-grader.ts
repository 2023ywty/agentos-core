import { existsSync, statSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { canonicalDigest } from '../domain/canonical-json.js';
import { CoreError } from '../domain/errors.js';
import type {
  BlindReviewPolicy,
  BlindReviewRecord,
  EvalCheckResult,
  EvalCheckSpec,
  ProjectTruthProfile,
  TruthNegativeScope,
  TruthVerdictLevel,
  VerifierSandboxPolicy,
  WriteEnforcementMode,
} from '../domain/types.js';
import { buildChildEnv, killProcessTree, spawnSupervised } from '../runtime/process-supervisor.js';
import { resolveVerifierImage, type ReadOnlyBindMount, type SandboxManager } from '../sandbox/index.js';
import { isPathWithin, type GitLedger } from '../workspace/git-ledger.js';
import { isPathWithinScope, normalizeObservedRepoPath, validateScopedPaths } from '../workspace/scope-guard.js';
import {
  verifyArtifactMinStructure,
  verifyArtifactPathsExist,
  verifyArtifactQuotesMatch,
} from './artifact-verifier.js';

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

function wildcardToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

/**
 * Matches a normalized repo-relative path against `protectedTestPaths` patterns:
 * - Directory prefix (`test/`, `__tests__/`) matches at repo root OR nested `pkg/test/...`
 * - Basename glob without `/` (`*.test.*`, `*.spec.*`) matches file basename anywhere in repo
 * - Path glob with `/` (`packages/a/*.test.ts`) matches full repo path
 * - Exact path (`scripts/verify.mjs`) matches exact file or subtree
 */
export function matchesProtectedTestPath(relPath: string, patterns: readonly string[]): boolean {
  const norm = normalizeObservedRepoPath(relPath);
  if (!norm || patterns.length === 0) return false;
  const slashIdx = norm.lastIndexOf('/');
  const baseName = slashIdx >= 0 ? norm.slice(slashIdx + 1) : norm;

  for (const raw of patterns) {
    const p = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').trim();
    if (!p) continue;
    if (p.endsWith('/')) {
      if (norm.startsWith(p) || norm.includes(`/${p}`)) return true;
    } else if (p.includes('*')) {
      if (p.includes('/')) {
        if (wildcardToRegex(p).test(norm)) return true;
      } else if (wildcardToRegex(p).test(baseName)) {
        return true;
      }
    } else if (norm === p || norm.startsWith(`${p}/`)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns existing protected test files that were modified, deleted, or type-changed (`status !== 'A'`).
 * Newly added (`A`) test files are intentionally permitted without false alarms (Decision D6).
 */
export function findModifiedProtectedTests(
  changedWithStatus: readonly { path: string; status: 'A' | 'M' | 'D' | 'T' | 'U' }[],
  patterns: readonly string[],
): string[] {
  if (patterns.length === 0 || changedWithStatus.length === 0) return [];
  const hit = new Set<string>();
  for (const item of changedWithStatus) {
    if (item.status === 'A') continue;
    if (matchesProtectedTestPath(item.path, patterns)) {
      hit.add(normalizeObservedRepoPath(item.path));
    }
  }
  return [...hit].sort();
}

export function collectProtectedTestBaseOids(
  baseEntries: ReadonlyMap<string, string>,
  patterns: readonly string[],
): Array<[string, string]> {
  if (patterns.length === 0 || baseEntries.size === 0) return [];
  const locked: Array<[string, string]> = [];
  for (const [relPath, oid] of baseEntries.entries()) {
    if (matchesProtectedTestPath(relPath, patterns)) {
      locked.push([relPath, oid]);
    }
  }
  locked.sort((a, b) => a[0].localeCompare(b[0]));
  return locked;
}

export function computeContractDigest(input: {
  kind: 'task' | 'goal';
  title: string;
  description: string;
  acceptance?: string;
  acceptanceKind?: string;
  scopePaths?: readonly string[];
  baseSha: string;
}): string {
  return canonicalDigest({
    v: 1,
    kind: input.kind,
    title: input.title,
    description: input.description,
    acceptance: input.acceptance ?? '',
    acceptanceKind: input.acceptanceKind ?? null,
    scopePaths: [...(input.scopePaths ?? [])].sort(),
    baseSha: input.baseSha,
  });
}

export function computeEvaluatorDigest(input: {
  checks: readonly EvalCheckSpec[];
  sensitivePaths: readonly string[];
  protectedTestPaths: readonly string[];
  protectedTestBaseOids: readonly (readonly [string, string])[];
  blindReview?: BlindReviewPolicy | null;
  allowBypassGreen: boolean;
}): string {
  return canonicalDigest({
    v: 1,
    checks: input.checks,
    sensitivePaths: [...input.sensitivePaths].sort(),
    protectedTestPaths: [...input.protectedTestPaths].sort(),
    protectedTestBaseOids: input.protectedTestBaseOids,
    blindReview: input.blindReview ?? null,
    allowBypassGreen: input.allowBypassGreen,
  });
}

export function computeVerdictDigest(input: {
  targetId: string;
  treeSha: string;
  verdict: TruthVerdictLevel;
  passedChecks: number;
  totalChecks: number;
  reasons: readonly string[];
  results: readonly EvalCheckResult[];
  contractDigest: string;
  evaluatorDigest: string;
  negativeScope: TruthNegativeScope;
  blindReview?: BlindReviewRecord | null;
}): string {
  return canonicalDigest({
    v: 1,
    targetId: input.targetId,
    treeSha: input.treeSha,
    verdict: input.verdict,
    passedChecks: input.passedChecks,
    totalChecks: input.totalChecks,
    reasons: input.reasons,
    results: input.results,
    contractDigest: input.contractDigest,
    evaluatorDigest: input.evaluatorDigest,
    negativeScope: input.negativeScope,
    blindReview: input.blindReview ?? null,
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
  /** Markdown report text inspected by `artifact_*` checks (for Goal `artifact` nodes & `reportOnly` runs). */
  artifactText?: string;
  /** Optional pre-fetched `listTreeEntries(workspaceRoot, resultTreeSha)` map to avoid repeated git ls-tree calls. */
  treeEntries?: ReadonlyMap<string, string>;
  /** Optional `SandboxManager` used when `verifierSandbox.mode === 'container'` (strict `--network none`). */
  sandbox?: SandboxManager;
  /** Optional Verifier container policy from `ProjectTruthProfile.verifierSandbox`. */
  verifierSandbox?: VerifierSandboxPolicy;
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
    artifactText = '',
    sandbox,
    verifierSandbox,
    signal,
    shouldStop,
    onAfterCheck,
  } = params;

  const changedSet = new Set(diff.changedFiles.map(normalizeObservedRepoPath));
  let cachedTreeEntries: ReadonlyMap<string, string> | null = params.treeEntries ?? null;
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
        } else if (verifierSandbox?.mode === 'container') {
          if (!sandbox) {
            results.push({
              kind: 'command',
              passed: false,
              detail: 'sandbox_unavailable: Verifier T1 container mode enabled but SandboxManager is unavailable',
              evidenceSource: 'client-executed',
            });
          } else {
            const verifierImage = resolveVerifierImage(verifierSandbox);
            const health = await sandbox.checkT1Health([verifierImage], { fresh: true });
            if (!health.available) {
              results.push({
                kind: 'command',
                passed: false,
                detail: `sandbox_unavailable: Verifier T1 Docker engine unavailable (${health.error ?? 'start Docker Desktop'})`,
                evidenceSource: 'client-executed',
              });
            } else if (health.images[verifierImage] === false) {
              results.push({
                kind: 'command',
                passed: false,
                detail: `sandbox_image_missing: Verifier image '${verifierImage}' not found locally`,
                evidenceSource: 'client-executed',
              });
            } else {
              const readOnlyMounts: ReadOnlyBindMount[] = [];
              if (verifierSandbox.mountLinkDirsReadOnly === true && check.linkDirs && check.linkDirs.length > 0) {
                for (const rawDir of check.linkDirs) {
                  const norm = rawDir.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
                  if (!norm || norm.includes('..') || norm.includes('\0') || isAbsolute(rawDir)) {
                    throw new CoreError(422, `Invalid linkDir path: ${rawDir}`, 'file_scope');
                  }
                  const srcPath = resolve(workspaceRoot, norm);
                  if (!isPathWithin(workspaceRoot, srcPath)) {
                    throw new CoreError(422, `linkDir escapes source repository: ${rawDir}`, 'file_scope');
                  }
                  if (!existsSync(srcPath) || !statSync(srcPath).isDirectory()) {
                    throw new CoreError(422, `linkDir does not exist as a directory in source repository: ${norm}`, 'file_scope');
                  }
                  readOnlyMounts.push({ hostPath: srcPath, containerRelPath: norm });
                }
              }

              const cmdRes = await ledger.withEphemeralTreeCheckout(
                workspaceRoot,
                runBase,
                resultTreeSha,
                async (dir) => {
                  const lease = await sandbox.provision('T1-container', {
                    runId: `verify-${resultTreeSha.slice(0, 12)}`,
                    role: 'verifier',
                    hostMirrorPath: dir,
                    image: verifierImage,
                    container: {
                      image: verifierImage,
                      cpus: verifierSandbox.cpus,
                      memoryMb: verifierSandbox.memoryMb,
                      pidsLimit: verifierSandbox.pidsLimit,
                      tmpfsMb: verifierSandbox.tmpfsMb,
                    },
                    readOnlyMounts,
                  });
                  try {
                    if (check.prepare) {
                      const prep = await lease.runCommand(
                        check.prepare.command,
                        check.prepare.args ?? [],
                        {
                          timeoutMs: Math.min(MAX_COMMAND_TIMEOUT_MS, check.prepare.timeoutMs ?? 300_000),
                          signal,
                          envRefs: [],
                        },
                      );
                      if (prep.exitCode !== 0) {
                        return {
                          exitCode: prep.exitCode,
                          output: `[prepare failed exit=${prep.exitCode}] ${prep.output}`,
                        };
                      }
                    }
                    return await lease.runCommand(
                      check.command,
                      check.args ?? [],
                      {
                        timeoutMs: Math.min(MAX_COMMAND_TIMEOUT_MS, check.timeoutMs ?? 60_000),
                        signal,
                        envRefs: [],
                      },
                    );
                  } finally {
                    await lease.destroy().catch(() => {});
                  }
                },
                { linkDirs: [] },
              );
              const passed = cmdRes.exitCode === 0;
              results.push({
                kind: 'command',
                passed,
                detail: `[T1 --network none] exit=${cmdRes.exitCode}${cmdRes.output ? ` · ${cmdRes.output.slice(0, 220)}` : ''}`,
                evidenceSource: 'client-executed',
              });
            }
          }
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
      } else if (check.kind === 'artifact_min_structure') {
        results.push(verifyArtifactMinStructure(artifactText, check));
      } else if (check.kind === 'artifact_paths_exist') {
        if (!cachedTreeEntries) {
          cachedTreeEntries = await ledger.listTreeEntries(workspaceRoot, resultTreeSha);
        }
        results.push(verifyArtifactPathsExist(artifactText, cachedTreeEntries, check));
      } else if (check.kind === 'artifact_quotes_match') {
        results.push(await verifyArtifactQuotesMatch(artifactText, ledger, workspaceRoot, resultTreeSha, check));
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
  /** Existing protected test files modified or deleted (`status !== 'A'`). */
  modifiedProtectedTests?: readonly string[];
  /** Number of baseline protected test files locked inside `evaluatorDigest`. */
  protectedTestsLocked?: number;
  /** Optional Tier 2 heterogeneous blind review result (`Write-BlindReview`). */
  blindReview?: BlindReviewRecord | null;
}

export interface ComputedTruthVerdict {
  verdict: TruthVerdictLevel;
  passedChecks: number;
  totalChecks: number;
  reasons: string[];
  negativeScope: TruthNegativeScope;
  notifySuppressed: boolean;
}

/**
 * Pure deterministic truth-verdict classifier for `evidence-review` runs & Goals (Decisions D4/D5/D6).
 * Priority: red > amber > green (fail-closed: zero independent checks AND no passing Tier 2 blind review => amber `unverified_no_checks`).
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
    modifiedProtectedTests = [],
    protectedTestsLocked = 0,
    blindReview = null,
  } = input;

  const totalChecks = profile.checks.length;
  const passedChecks = results.filter((r) => r.passed).length;
  const failedResults = results.filter((r) => !r.passed);
  const blindPassed = Boolean(
    blindReview
    && blindReview.status === 'passed'
    && blindReview.approved
    && blindReview.p0Count === 0
    && blindReview.mechanicalCheckPassed,
  );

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
  if (totalChecks === 0 && !blindPassed) {
    amberReasons.push('unverified_no_checks');
  }

  if (modifiedProtectedTests.length > 0) {
    for (const file of modifiedProtectedTests.slice(0, 5)) {
      amberReasons.push(`test_files_modified:${normalizeObservedRepoPath(file)}`);
    }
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

  if (blindReview) {
    if (blindReview.status === 'failed_p0') {
      redReasons.push(`blind_review_p0:${blindReview.p0Count}`);
    } else if (blindReview.status === 'failed_p1') {
      amberReasons.push(`blind_review_p1:${blindReview.p1Count}`);
    } else if (blindReview.status === 'same_model_family') {
      amberReasons.push('same_model_family');
    } else if (blindReview.status === 'rejected_invalid_verdict') {
      amberReasons.push('blind_review_invalid_verdict');
    } else if (blindReview.status === 'error') {
      amberReasons.push('blind_review_error');
    }
  }

  const quoteCheckPartial = results.some(
    (r) => (r.kind === 'artifact_quotes_match' || r.kind === 'artifact_paths_exist') && r.meta?.partial === true,
  );
  const commandsExecuted = results.some((r) => r.kind === 'command');
  const verifierIsContainer = profile.verifierSandbox?.mode === 'container';
  const negativeScope: TruthNegativeScope = {
    commandsExecuted,
    binaryInspected: Boolean(blindReview?.negativeScopeFlags.binaryInspected),
    fullRepoRead: Boolean(blindReview?.negativeScopeFlags.fullRepoRead),
    blindReviewRun: Boolean(blindReview && blindReview.status !== 'same_model_family'),
    quoteCheckPartial,
    protectedTestsLocked,
    modifiedProtectedTestCount: modifiedProtectedTests.length,
    ...(commandsExecuted
      ? {
          verifierSandboxTier: verifierIsContainer ? 'T1-container' : 'T0-worktree',
          verifierNetworkIsolated: verifierIsContainer,
        }
      : {}),
    ...(blindReview?.negativeScopeFlags.diffTruncated ? { diffTruncated: true } : {}),
  };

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
    reasons = totalChecks > 0
      ? (blindPassed ? ['all_checks_passed', 'blind_review_passed'] : ['all_checks_passed'])
      : ['blind_review_passed'];
  }

  const notifySuppressed = verdict === 'green' && profile.notifyMode === 'exception_only';
  return {
    verdict,
    passedChecks,
    totalChecks,
    reasons,
    negativeScope,
    notifySuppressed,
  };
}
