import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoreError } from '../../domain/errors.js';
import {
  currentEnvPlatform,
  type GoalConflictItem,
  type GoalMergeAttemptDetail,
  type GoalNodeRow,
  type GoalRow,
  type HarnessRevision,
  type TaskRunRow,
  type WriteEnforcementMode,
} from '../../domain/types.js';
import type { ProposedEdit } from '../../runtime/adapter.js';
import { redactLogSecrets, sanitizeErrorForAgent } from '../../runtime/log-rotator.js';
import type { ControlPlane } from '../control-plane.js';
import { evaluateCapabilityGate } from '../gates.js';
import { addNullableInt, computeRunCostMicroUsd } from '../run-accounting.js';
import { pickDefaultResolverHarness } from './shared.js';

const CONFLICT_MARKER_RE = /^(?:<{7}(?: .*)?|={7}|>{7}(?: .*)?|\|{7}(?: .*)?)\r?$/m;

export interface ConflictResolveOutcome {
  runId: string;
  ok: boolean;
  resolvedTreeSha: string | null;
  writeEnforcement: WriteEnforcementMode;
  outOfScopeFiles: string[];
  residualMarkerFiles: string[];
  error: string | null;
}

export function combineWriteEnforcement(
  current: WriteEnforcementMode,
  incoming: WriteEnforcementMode | string | null | undefined,
): WriteEnforcementMode {
  return incoming === 'worktree-only-unverified' || current === 'worktree-only-unverified'
    ? 'worktree-only-unverified'
    : current;
}

export function collectAllowedIgnoredPrefixes(
  checks: ReadonlyArray<{ kind: string; allowPrefixes?: string[] }>,
): string[] {
  const out: string[] = [];
  for (const c of checks) {
    if (c.kind === 'no_ignored_touched' && Array.isArray(c.allowPrefixes)) {
      out.push(...c.allowPrefixes);
    }
  }
  return out;
}

export function filterDisallowedIgnored(paths: readonly string[], allowPrefixes: readonly string[]): string[] {
  if (paths.length === 0) return [];
  const norm = allowPrefixes.map((p) => (p.endsWith('/') ? p : `${p}/`).toLowerCase());
  return paths.filter((raw) => {
    const low = raw.replace(/\\/g, '/').toLowerCase();
    return !norm.some((prefix) => low === prefix.slice(0, -1) || low.startsWith(prefix));
  });
}

export function insertMergeAttempt(
  core: ControlPlane,
  now: () => number,
  goalId: string,
  strategy: 'deterministic' | 'ai_resolve',
  state: 'running' | 'succeeded' | 'conflict' | 'failed',
  conflictFiles: readonly string[],
  resultTreeSha: string | null,
  detail: GoalMergeAttemptDetail,
  resolverRunId: string | null = null,
): { id: string; round: number } {
  const row = core.storage.db
    .prepare('SELECT COALESCE(MAX(round), 0) AS m FROM goal_merge_attempts WHERE goal_id = ?')
    .get(goalId) as { m: number };
  const id = randomUUID();
  const round = Number(row.m) + 1;
  core.storage.db.prepare(`
    INSERT INTO goal_merge_attempts (
      id, goal_id, round, strategy, conflict_files_json, resolver_run_id, result_tree_sha, state, detail, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, goalId, round, strategy, JSON.stringify([...conflictFiles]), resolverRunId, resultTreeSha, state, JSON.stringify(detail), now());
  return { id, round };
}

export function updateMergeAttempt(
  core: ControlPlane,
  attemptId: string,
  state: 'succeeded' | 'conflict' | 'failed',
  resultTreeSha: string | null,
  detail: GoalMergeAttemptDetail,
  options: { endedAt?: number; interrupted?: boolean } = {},
): void {
  const existing = core.storage.db
    .prepare('SELECT created_at, interrupted FROM goal_merge_attempts WHERE id = ?')
    .get(attemptId) as { created_at: number; interrupted: number } | undefined;
  const interrupted = options.interrupted || existing?.interrupted === 1 ? 1 : 0;
  const endedAt = options.endedAt ?? null;
  const durationMs = interrupted === 1 || endedAt === null || !existing
    ? null
    : Math.max(0, endedAt - Number(existing.created_at));
  core.storage.db.prepare(`
    UPDATE goal_merge_attempts
    SET state = ?,
        result_tree_sha = ?,
        detail = ?,
        interrupted = ?,
        ended_at = COALESCE(?, ended_at),
        duration_ms = CASE WHEN ? = 1 THEN NULL ELSE COALESCE(?, duration_ms) END
    WHERE id = ?
  `).run(state, resultTreeSha, JSON.stringify(detail), interrupted, endedAt, interrupted, durationMs, attemptId);
}

export function pickResolverHarness(core: ControlPlane, goal: GoalRow, explicitId?: string): HarnessRevision | null {
  const targetId = explicitId?.trim() || goal.resolver_harness_id?.trim() || '';
  if (targetId) {
    const h = core.harnesses.current(targetId);
    if (!h.enabled) throw new CoreError(409, `Resolver harness is disabled: ${targetId}`, 'harness_scope');
    core.adapters.get(h.adapterKind);
    return h;
  }
  return pickDefaultResolverHarness(core) ?? null;
}

export function buildConflictInstruction(
  goal: GoalRow,
  conflictingNode: GoalNodeRow,
  priorNodes: readonly GoalNodeRow[],
  conflicts: readonly GoalConflictItem[],
  roundNo: number,
  prevFailure: string | null,
  userInstruction?: string,
): string {
  const files = conflicts.map((c) => c.path);
  const priorSummary = priorNodes
    .map((p) => `- [${p.node_key}] ${p.title}: ${p.deliverable || p.objective.slice(0, 180)}`)
    .join('\n');
  const lines = [
    `# Goal Merge Conflict Resolution (Round ${roundNo})`,
    `Goal: ${goal.title}`,
    goal.objective.slice(0, 1200),
    '',
    '## Strict Rules (Deterministically Enforced)',
    `- You MUST ONLY modify these conflicted files: ${files.join(', ')}`,
    '- Do NOT touch, create, or delete any other file in the repository (out-of-scope edits are rejected).',
    '- Remove ALL Git conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`, `|||||||`).',
    '- Preserve the intended behavior of BOTH sides coherently.',
    '',
    '## Side A — Already Merged Nodes (`ours`)',
    priorSummary || '(base branch + earlier merged sub-goals)',
    '',
    `## Side B — Incoming Node [\`${conflictingNode.node_key}\`] ${conflictingNode.title} (\`theirs\`)`,
    `Objective: ${conflictingNode.objective.slice(0, 1500)}`,
    conflictingNode.deliverable ? `Expected deliverable: ${conflictingNode.deliverable.slice(0, 600)}` : '',
  ];
  if (prevFailure) lines.push('', '## Previous Resolution Attempt Rejected', sanitizeErrorForAgent(prevFailure, 400));
  if (userInstruction?.trim()) lines.push('', '## Additional Owner Guidance', userInstruction.trim());
  return lines.filter(Boolean).join('\n');
}

function finishSyntheticRun(
  core: ControlPlane,
  now: () => number,
  taskId: string,
  runId: string,
  state: 'succeeded' | 'failed' | 'cancelled',
  treeSha: string | null,
  summary: string | null,
  error: string | null,
  durationMs: number,
  tokenIn: number,
  tokenOut: number,
  tokenSource: 'provider-usage' | 'context-delta' | null,
  costMicroUsd: number | null,
  cache: { hit: number | null; miss: number | null; write: number | null },
): void {
  const ts = now();
  const safeError = error ? redactLogSecrets(error).slice(0, 500) : null;
  core.storage.transaction(() => {
    core.storage.db.prepare(`
      UPDATE task_runs
      SET state = ?, result_tree_sha = ?, summary = ?, error = ?, duration_ms = ?,
          token_in = ?, token_out = ?, token_source = ?,
          prompt_cache_hit_tokens = ?, prompt_cache_miss_tokens = ?, cache_write_tokens = ?,
          cost_micro_usd = ?, ended_at = ?
      WHERE id = ?
    `).run(
      state, treeSha, summary, safeError, Math.max(0, Math.round(durationMs)),
      tokenSource ? tokenIn : null, tokenSource ? tokenOut : null, tokenSource,
      cache.hit, cache.miss, cache.write,
      costMicroUsd, ts, runId,
    );
    const taskState = state === 'succeeded' ? 'completed' : state === 'cancelled' ? 'cancelled' : 'failed';
    core.storage.db.prepare('UPDATE tasks SET state = ?, version = version + 1 WHERE id = ?').run(taskState, taskId);
  });
}

export async function runProposalConflictResolver(params: {
  core: ControlPlane;
  now: () => number;
  proposalAborts: Map<string, AbortController>;
  goal: GoalRow;
  workspaceRoot: string;
  resolver: HarnessRevision;
  conflictedTreeSha: string;
  conflictPaths: readonly string[];
  instruction: string;
  attemptId: string;
}): Promise<ConflictResolveOutcome> {
  const { core, now, proposalAborts, goal, workspaceRoot, resolver, conflictedTreeSha, conflictPaths, instruction, attemptId } = params;
  const adapter = core.adapters.get('proposal');
  const binVersion = await adapter.probeBinaryVersion(resolver);
  const caps = core.harnesses.lookupCapabilities(resolver.harnessId, binVersion, currentEnvPlatform());
  const gate = evaluateCapabilityGate({
    adapterKind: 'proposal',
    acceptanceKind: 'byte-review',
    capabilities: caps,
    harnessPolicy: resolver.policy,
    agentRequireApproval: false,
  });
  if (!gate.allowed) throw new CoreError(409, gate.reason, gate.denial);

  const baseCommit = await core.ledger.createSyntheticCommit(
    workspaceRoot, conflictedTreeSha, goal.base_sha, `agentos: proposal conflict base ${goal.id.slice(0, 8)}`,
  );
  const tmpWt = mkdtempSync(join(tmpdir(), 'agentos-goal-prop-'));
  const sessionId = randomUUID();
  const taskId = randomUUID();
  const runId = randomUUID();
  const ts = now();

  core.storage.transaction(() => {
    core.storage.db.prepare(`
      INSERT INTO sessions (id, project_id, harness_id, agent_id, agent_version, worktree_path, native_session_id, status, created_at)
      VALUES (?, ?, ?, NULL, NULL, ?, NULL, 'closed', ?)
    `).run(sessionId, goal.project_id, resolver.harnessId, tmpWt, ts);
    core.storage.db.prepare(`
      INSERT INTO tasks (id, project_id, session_id, title, description, acceptance, acceptance_kind, approval_base, state, version, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'byte-review', ?, 'running', 1, ?)
    `).run(
      taskId, goal.project_id, sessionId,
      `[${goal.title.slice(0, 32)} · resolve] ${conflictPaths.slice(0, 2).join(', ')}`,
      instruction, 'Resolve conflict markers strictly inside listed files', goal.base_sha, ts,
    );
    core.storage.db.prepare('INSERT INTO task_scope (task_id, paths_json) VALUES (?, ?)').run(taskId, JSON.stringify([...conflictPaths]));
    core.storage.db.prepare(`
      INSERT INTO task_runs (
        id, project_id, task_id, session_id, attempt_no, run_base,
        harness_id, harness_version, harness_bin_version, write_enforcement,
        state, instruction, stop_requested, created_at, started_at
      ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, 'running', ?, 0, ?, ?)
    `).run(runId, goal.project_id, taskId, sessionId, baseCommit, resolver.harnessId, resolver.version, binVersion, gate.writeEnforcement, instruction, ts, ts);
    core.storage.db.prepare('UPDATE goal_merge_attempts SET resolver_run_id = ? WHERE id = ?').run(runId, attemptId);
  });

  const ac = new AbortController();
  proposalAborts.set(goal.id, ac);
  let tokenIn = 0;
  let tokenOut = 0;
  let tokenSource: 'provider-usage' | 'context-delta' | null = null;
  let reportedCost: number | null = null;
  let cacheHit: number | null = null;
  let cacheMiss: number | null = null;
  let cacheWrite: number | null = null;
  let capturedEdits: ProposedEdit[] = [];
  const startMs = now();

  try {
    await rm(tmpWt, { recursive: true, force: true });
    await core.ledger.ensureWorktree(workspaceRoot, tmpWt, baseCommit);

    const out = await adapter.run({
      runId, worktreePath: tmpWt, acceptanceKind: 'byte-review', reportOnly: false,
      instruction,
      agentInstructions: 'You are a deterministic Git merge conflict resolver. Return complete clean file content for every conflicted file with zero conflict markers.',
      skills: [], allowedPaths: [...conflictPaths], nativeSessionId: null, resumeMode: 'fresh',
      harnessRevision: resolver, capabilities: caps,
      permissions: { assertWriteFence: () => undefined, requestToolApproval: async () => 'deny' },
      onEvent: (ev) => {
        if (ev.kind === 'usage') {
          tokenIn += ev.tokenIn; tokenOut += ev.tokenOut; tokenSource = ev.source;
          if (typeof ev.costMicroUsd === 'number') reportedCost = (reportedCost ?? 0) + ev.costMicroUsd;
          cacheHit = addNullableInt(cacheHit, ev.promptCacheHitTokens);
          cacheMiss = addNullableInt(cacheMiss, ev.promptCacheMissTokens);
          cacheWrite = addNullableInt(cacheWrite, ev.cacheWriteTokens);
        } else if (ev.kind === 'proposal') {
          capturedEdits = ev.edits;
        }
      },
      signal: ac.signal,
    });

    const cache = { hit: cacheHit, miss: cacheMiss, write: cacheWrite };
    const edits = out.proposedEdits && out.proposedEdits.length > 0 ? out.proposedEdits : capturedEdits;
    const costMicroUsd = computeRunCostMicroUsd({ tokenIn, tokenOut, tokenSource }, resolver.policy, reportedCost);
    const allowedSet = new Set(conflictPaths);
    const outOfScopeFiles = edits.map((e) => e.path).filter((p) => !allowedSet.has(p));

    if (outOfScopeFiles.length > 0) {
      const msg = `Proposal resolver edited out-of-scope files: ${outOfScopeFiles.join(', ')}`;
      finishSyntheticRun(core, now, taskId, runId, 'failed', null, out.summary, msg, now() - startMs, tokenIn, tokenOut, tokenSource, costMicroUsd, cache);
      return { runId, ok: false, resolvedTreeSha: null, writeEnforcement: gate.writeEnforcement, outOfScopeFiles, residualMarkerFiles: [], error: msg };
    }
    if (edits.length === 0) {
      const msg = 'Proposal resolver returned zero file edits';
      finishSyntheticRun(core, now, taskId, runId, 'failed', null, out.summary, msg, now() - startMs, tokenIn, tokenOut, tokenSource, costMicroUsd, cache);
      return { runId, ok: false, resolvedTreeSha: null, writeEnforcement: gate.writeEnforcement, outOfScopeFiles: [], residualMarkerFiles: [...conflictPaths], error: msg };
    }
    const inlineResiduals = edits.filter((e) => CONFLICT_MARKER_RE.test(e.content)).map((e) => e.path);
    if (inlineResiduals.length > 0) {
      const msg = `Residual conflict markers in proposed edits: ${inlineResiduals.join(', ')}`;
      finishSyntheticRun(core, now, taskId, runId, 'failed', null, out.summary, msg, now() - startMs, tokenIn, tokenOut, tokenSource, costMicroUsd, cache);
      return { runId, ok: false, resolvedTreeSha: null, writeEnforcement: gate.writeEnforcement, outOfScopeFiles: [], residualMarkerFiles: inlineResiduals, error: msg };
    }

    const resolvedTreeSha = await core.ledger.applyTextEditsToTree(
      workspaceRoot, conflictedTreeSha, edits.map((e) => ({ path: e.path, content: e.content })),
    );
    const residualMarkerFiles = await core.ledger.hasConflictMarkersInTree(workspaceRoot, resolvedTreeSha, conflictPaths);
    if (residualMarkerFiles.length > 0) {
      const msg = `Unresolved conflict markers remain in: ${residualMarkerFiles.join(', ')}`;
      finishSyntheticRun(core, now, taskId, runId, 'failed', resolvedTreeSha, out.summary, msg, now() - startMs, tokenIn, tokenOut, tokenSource, costMicroUsd, cache);
      return { runId, ok: false, resolvedTreeSha: null, writeEnforcement: gate.writeEnforcement, outOfScopeFiles: [], residualMarkerFiles, error: msg };
    }

    finishSyntheticRun(core, now, taskId, runId, 'succeeded', resolvedTreeSha, out.summary, null, now() - startMs, tokenIn, tokenOut, tokenSource, costMicroUsd, cache);
    return { runId, ok: true, resolvedTreeSha, writeEnforcement: gate.writeEnforcement, outOfScopeFiles: [], residualMarkerFiles: [], error: null };
  } catch (err) {
    const msg = redactLogSecrets(err instanceof Error ? err.message : String(err));
    const costMicroUsd = computeRunCostMicroUsd({ tokenIn, tokenOut, tokenSource }, resolver.policy, reportedCost);
    finishSyntheticRun(core, now, taskId, runId, ac.signal.aborted ? 'cancelled' : 'failed', null, null, msg, now() - startMs, tokenIn, tokenOut, tokenSource, costMicroUsd, { hit: cacheHit, miss: cacheMiss, write: cacheWrite });
    return { runId, ok: false, resolvedTreeSha: null, writeEnforcement: gate.writeEnforcement, outOfScopeFiles: [], residualMarkerFiles: [], error: msg };
  } finally {
    if (proposalAborts.get(goal.id) === ac) proposalAborts.delete(goal.id);
    await core.ledger.removeWorktree(workspaceRoot, tmpWt).catch(() => undefined);
    await rm(tmpWt, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
  }
}

export async function runAgenticConflictResolver(params: {
  core: ControlPlane;
  waitForRunSettled: (goalId: string, runId: string, timeoutMs: number) => Promise<TaskRunRow>;
  goal: GoalRow;
  workspaceRoot: string;
  resolver: HarnessRevision;
  conflictedTreeSha: string;
  conflictPaths: readonly string[];
  instruction: string;
  allowPrefixes: readonly string[];
  attemptId: string;
  roundNo: number;
  timeoutMs: number;
}): Promise<ConflictResolveOutcome> {
  const { core, waitForRunSettled, goal, workspaceRoot, resolver, conflictedTreeSha, conflictPaths, instruction, allowPrefixes, attemptId, roundNo, timeoutMs } = params;
  const conflictBaseCommit = await core.ledger.createSyntheticCommit(
    workspaceRoot, conflictedTreeSha, goal.base_sha, `agentos: conflict base ${goal.id.slice(0, 8)} r${roundNo}`,
  );
  await core.ledger.pinRef(workspaceRoot, `refs/agentos/goals/${goal.id}/r${roundNo}-base`, conflictBaseCommit);

  const submitted = await core.submitTask(
    {
      projectId: goal.project_id,
      title: `[${goal.title.slice(0, 32)} · resolve r${roundNo}] ${conflictPaths.slice(0, 2).join(', ')}`,
      description: instruction,
      acceptance: `Resolve conflicts in: ${conflictPaths.join(', ')}`,
      acceptanceKind: 'evidence-review',
      paths: [...conflictPaths],
      harnessId: resolver.harnessId,
      approvalBaseOverride: goal.base_sha,
      runBaseOverride: conflictBaseCommit,
    },
    `goal-resolve-${goal.id.slice(0, 8)}-r${roundNo}-${randomUUID().slice(0, 6)}`,
  );
  core.storage.db.prepare('UPDATE goal_merge_attempts SET resolver_run_id = ? WHERE id = ?').run(submitted.runId, attemptId);

  const settled = await waitForRunSettled(goal.id, submitted.runId, timeoutMs);
  const we: WriteEnforcementMode = settled.write_enforcement ?? 'client-fenced';

  if (settled.state !== 'succeeded' || !settled.result_tree_sha) {
    return {
      runId: settled.id, ok: false, resolvedTreeSha: null, writeEnforcement: we,
      outOfScopeFiles: [], residualMarkerFiles: [],
      error: settled.error ?? `Resolver run ended in state=${settled.state}`,
    };
  }

  core.storage.db.prepare(
    "UPDATE tasks SET state = 'completed', version = version + 1 WHERE id = ? AND state = 'review_required'",
  ).run(settled.task_id);

  const changed = await core.ledger.listChangedFiles(workspaceRoot, conflictBaseCommit, settled.result_tree_sha);
  const allowedSet = new Set(conflictPaths);
  const outOfScopeFiles = changed.filter((p) => !allowedSet.has(p));
  if (outOfScopeFiles.length > 0) {
    return {
      runId: settled.id, ok: false, resolvedTreeSha: null, writeEnforcement: we,
      outOfScopeFiles, residualMarkerFiles: [],
      error: `Resolver modified out-of-scope file(s): ${outOfScopeFiles.join(', ')}`,
    };
  }

  const diffDetail = await core.getRunDiff(settled.id);
  const badIgnored = filterDisallowedIgnored(diffDetail.ignoredTouched, allowPrefixes);
  if (badIgnored.length > 0) {
    return {
      runId: settled.id, ok: false, resolvedTreeSha: null, writeEnforcement: we,
      outOfScopeFiles: badIgnored, residualMarkerFiles: [],
      error: `Resolver touched ignored file(s): ${badIgnored.join(', ')}`,
    };
  }

  const residualMarkerFiles = await core.ledger.hasConflictMarkersInTree(
    workspaceRoot, settled.result_tree_sha, conflictPaths,
  );
  if (residualMarkerFiles.length > 0) {
    return {
      runId: settled.id, ok: false, resolvedTreeSha: null, writeEnforcement: we,
      outOfScopeFiles: [], residualMarkerFiles,
      error: `Conflict markers remain in: ${residualMarkerFiles.join(', ')}`,
    };
  }

  return {
    runId: settled.id, ok: true, resolvedTreeSha: settled.result_tree_sha, writeEnforcement: we,
    outOfScopeFiles: [], residualMarkerFiles: [], error: null,
  };
}
