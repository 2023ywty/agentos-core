import { randomUUID } from 'node:crypto';
import { canonicalDigest } from '../domain/canonical-json.js';
import { CoreError } from '../domain/errors.js';
import { sessionResourceKey, worktreeResourceKey } from '../domain/resource-key.js';
import {
  type ApprovalRow,
  type SandboxTier,
  type SessionRow,
  type TaskRow,
  type TaskRunRow,
  type WriteEnforcementMode,
} from '../domain/types.js';
import {
  isRuntimeTimeoutError,
  type PermissionBridge,
  type ProposedEdit,
  type RuntimeAdapterRegistry,
  type RuntimeStreamEvent,
} from '../runtime/adapter.js';
import { redactLogSecrets } from '../runtime/log-rotator.js';
import type { EventLedger, SecurityAudit } from '../storage/audit.js';
import type { BlobStore } from '../storage/blob-store.js';
import type { StorageDatabase } from '../storage/database.js';
import type { ResourceLockManager } from '../storage/locks.js';
import { parseProjectTruthProfile, type AgentRegistry, type HarnessRegistry, type ProjectRegistry } from '../storage/registries.js';
import type { GitLedger } from '../workspace/git-ledger.js';
import { checkPathScope, safeWriteTextFile } from '../workspace/scope-guard.js';
import { RunEventWriter, type RunEventWriterOptions } from './event-writer.js';
import { isPathWithinScope } from '../workspace/scope-guard.js';
import { resolveHarnessContainerSpec, type SandboxLease, type SandboxManager } from '../sandbox/index.js';
import { assertAllowedRunGate, captureRunSnapshot, resolveRunGateAndTier } from './run-sandbox-helper.js';
import { buildDefaultArtifactChecks, buildGroundedReworkNote } from './artifact-verifier.js';
import {
  mergeBlindReviewPolicy,
  resolveModelFamily,
  runBlindReview,
  shouldTriggerBlindReview,
} from './blind-reviewer.js';
import type { SchedulingPolicy } from './policy.js';
import { computeRunCostMicroUsd, UsageAccumulator, type UsageSnapshot } from './run-accounting.js';
import {
  collectProtectedTestBaseOids,
  computeContractDigest,
  computeEvaluatorDigest,
  computeTruthVerdict,
  computeVerdictDigest,
  evaluateChecksAgainstSnapshot,
  findModifiedProtectedTests,
} from './truth-grader.js';
import { upsertRunTruthVerdictInTx, type UpsertRunTruthVerdictParams } from './truth-service.js';

export { computeRunCostMicroUsd, type UsageSnapshot };

const MAX_PARTIAL_SUMMARY_CHARS = 32_000;

interface PendingToolGate {
  approvalId: string;
  runId: string;
  resolve: (decision: 'allow' | 'deny') => void;
}

interface ActiveExecution {
  runId: string;
  groupId: string | null;
  abort: AbortController;
  done: Promise<void>;
  holdsGlobalSlot: boolean;
}

export interface RunExecutorDeps {
  storage: StorageDatabase;
  blobs: BlobStore;
  sandbox: SandboxManager;
  projects: ProjectRegistry;
  harnesses: HarnessRegistry;
  agents: AgentRegistry;
  locks: ResourceLockManager;
  events: EventLedger;
  audit: SecurityAudit;
  ledger: GitLedger;
  adapters: RuntimeAdapterRegistry;
  policy: SchedulingPolicy;
  now: () => number;
  maxConcurrentRuns: number;
  approvalTtlMs: number;
  lockLeaseMs: number;
  getTask: (id: string) => TaskRow;
  onRunSettled?: (runId: string) => void;
  scheduleBlindReviewRework?: (params: {
    taskId: string;
    parentRunId: string;
    harnessId: string;
    agentId?: string;
    agentVersion?: number;
    acceptanceKind: 'byte-review' | 'evidence-review';
    paths: string[];
    baseSha: string;
    instruction: string;
    round: number;
  }) => Promise<void>;
  eventWriterOptions?: RunEventWriterOptions;
  policyHooks?: {
    formatSoftInstructions: (projectId: string, agentId: string | null, runId: string) => string;
    isEvalReplayRun: (runId: string) => boolean;
    listActiveTruthChecks: (projectId: string) => Array<{
      ruleId: string;
      ruleKey: string;
      ruleSha: string;
      title: string;
      spec: import('../domain/types.js').PolicyTruthCheckSpec;
    }>;
    recordTruthCheckOutcomes: (params: {
      projectId: string;
      runId?: string | null;
      treeSha: string;
      outcomes: Array<{ ruleId: string; ruleSha: string; passed: boolean; detail: string }>;
    }) => void;
    evaluateHardGuardsForSnapshot: (params: {
      projectId: string;
      workspaceRoot: string;
      baseSha: string;
      treeSha: string;
      targetKind: 'run' | 'goal' | 'delivery' | 'branch';
      runId?: string | null;
      passedCheckKinds?: ReadonlySet<import('../domain/types.js').EvalCheckSpec['kind']>;
    }) => Promise<{
      evaluated: number;
      passed: boolean;
      blockedRules: Array<{ ruleId: string; ruleKey: string; ruleSha: string; title: string; detail: string }>;
    }>;
  };
}

/**
 * Owns all live in-memory execution state: global concurrency slots, active run abort controllers,
 * suspended tool-approval gates, lock leasing, adapter execution, checkpointing, and proposal writes.
 */
export class RunExecutor {
  private readonly executions = new Map<string, ActiveExecution>();
  private readonly toolGates = new Map<string, PendingToolGate>();
  private readonly resumeQueue: Array<{ resolve: () => void; groupId: string | null }> = [];
  private readonly eventWriter: RunEventWriter;
  private stopping = false;

  constructor(private readonly deps: RunExecutorDeps) {
    this.eventWriter = new RunEventWriter(deps.storage, deps.blobs, deps.now, deps.eventWriterOptions);
  }

  isStopping(): boolean {
    return this.stopping;
  }

  hasActiveExecution(runId: string): boolean {
    return this.executions.has(runId);
  }

  activeGlobalSlotCount(): number {
    let count = 0;
    for (const e of this.executions.values()) {
      if (e.holdsGlobalSlot) count += 1;
    }
    return count;
  }

  resolveToolGate(approvalId: string, decision: 'allow' | 'deny'): void {
    const gate = this.toolGates.get(approvalId);
    if (gate) {
      this.toolGates.delete(approvalId);
      gate.resolve(decision);
    }
  }

  /**
   * Post-commit in-memory signal helper: denies waiting tool gates and aborts active run controllers
   * with per-run try/catch isolation so one listener error never prevents cancelling remaining runs.
   */
  abortActiveRunHandles(runIds: string[]): void {
    const idSet = new Set(runIds);
    for (const [approvalId, gate] of this.toolGates) {
      if (idSet.has(gate.runId)) {
        this.toolGates.delete(approvalId);
        try {
          gate.resolve('deny');
        } catch {
          // Ignore listener errors during cancellation
        }
      }
    }
    for (const runId of idSet) {
      const exec = this.executions.get(runId);
      if (exec) {
        try {
          exec.abort.abort(new Error('Stop requested by owner'));
        } catch {
          // Ignore listener errors during cancellation
        }
      }
    }
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    for (const gate of this.toolGates.values()) {
      gate.resolve('deny');
    }
    this.toolGates.clear();
    for (const exec of this.executions.values()) {
      exec.abort.abort(new Error('ControlPlane shutting down'));
    }
    await Promise.allSettled([...this.executions.values()].map((e) => e.done));
    this.eventWriter.flushAll();
    this.eventWriter.dispose();
  }

  async waitForIdle(timeoutMs = 15_000): Promise<void> {
    const { storage, now } = this.deps;
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      this.kick();
      if (this.executions.size === 0) {
        const queued = storage.db.prepare("SELECT 1 FROM task_runs WHERE state = 'queued' LIMIT 1").get();
        const readyProposal = storage.db.prepare(
          "SELECT 1 FROM approvals WHERE kind = 'proposal_write' AND state = 'approved' AND expires_at > ? LIMIT 1",
        ).get(now());
        if (!queued && !readyProposal) return;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('Timed out waiting for ControlPlane idle state');
  }

  kick(): void {
    if (this.stopping) return;
    const { storage, policy, events, now, maxConcurrentRuns } = this.deps;

    // Wake any approval-resumed execution waiting for a global slot first
    while (this.resumeQueue.length > 0 && this.activeGlobalSlotCount() < maxConcurrentRuns) {
      const next = this.resumeQueue.shift()!;
      next.resolve();
    }

    while (this.activeGlobalSlotCount() < maxConcurrentRuns) {
      const activeGlobalRuns = new Map<string, { groupId: string | null }>();
      for (const [id, exec] of this.executions) {
        if (exec.holdsGlobalSlot) activeGlobalRuns.set(id, { groupId: exec.groupId });
      }

      const selected = storage.transaction(() => {
        const pick = policy.pickNext({
          activeGlobalRuns,
          maxConcurrentRuns,
          now: now(),
        });
        if (!pick) return null;

        if (pick.kind === 'apply_proposal') {
          const res = storage.db.prepare(
            "UPDATE approvals SET state = 'consuming' WHERE id = ? AND state = 'approved' AND expires_at > ?",
          ).run(pick.approvalId, now());
          if (Number(res.changes) !== 1) return null;
          storage.db.prepare("UPDATE task_runs SET state = 'running' WHERE id = ?").run(pick.run.id);
          storage.db.prepare("UPDATE tasks SET state = 'running', version = version + 1 WHERE id = ?").run(pick.run.task_id);
          return pick;
        }

        const ts = now();
        storage.db.prepare(
          "UPDATE task_runs SET state = 'starting', started_at = ? WHERE id = ? AND state = 'queued'",
        ).run(ts, pick.run.id);
        storage.db.prepare(
          "UPDATE tasks SET state = 'running', version = version + 1 WHERE id = ?",
        ).run(pick.run.task_id);
        events.emit({
          type: 'run.started',
          projectId: pick.run.project_id,
          taskId: pick.run.task_id,
          runId: pick.run.id,
          payload: { harnessId: pick.run.harness_id, harnessVersion: pick.run.harness_version },
        });
        return pick;
      });

      if (!selected) break;

      const abort = new AbortController();
      const exec: ActiveExecution = {
        runId: selected.run.id,
        groupId: selected.run.experiment_group_id,
        abort,
        done: Promise.resolve(),
        holdsGlobalSlot: true,
      };
      this.executions.set(selected.run.id, exec);

      exec.done = (
        selected.kind === 'apply_proposal'
          ? this.applyApprovedProposal(selected.run, selected.approvalId, abort.signal)
          : this.executeRun(selected.run, exec, abort.signal)
      ).finally(() => {
        this.executions.delete(selected.run.id);
        this.deps.onRunSettled?.(selected.run.id);
        this.kick();
      });
    }
  }

  private latestCheckpointTreeSha(runId: string): string | null {
    const row = this.deps.storage.db.prepare(
      "SELECT tree_sha FROM task_run_events WHERE run_id = ? AND kind = 'checkpoint' AND tree_sha IS NOT NULL ORDER BY seq DESC LIMIT 1",
    ).get(runId) as { tree_sha: string } | undefined;
    return row?.tree_sha ?? null;
  }

  private async executeRun(run: TaskRunRow, exec: ActiveExecution, signal: AbortSignal): Promise<void> {
    const {
      storage,
      projects,
      harnesses,
      agents,
      locks,
      events,
      audit,
      ledger,
      adapters,
      now,
      maxConcurrentRuns,
      approvalTtlMs,
      lockLeaseMs,
      getTask,
    } = this.deps;

    const startTs = now();
    const task = getTask(run.task_id);
    const project = projects.get(run.project_id);
    const session = storage.db.prepare('SELECT * FROM sessions WHERE id = ?').get(run.session_id) as unknown as SessionRow;
    const scopeRow = storage.db.prepare('SELECT paths_json FROM task_scope WHERE task_id = ?').get(task.id) as { paths_json: string } | undefined;
    const allowedPaths = scopeRow ? (JSON.parse(scopeRow.paths_json) as string[]) : [];
    const harness = harnesses.revision(run.harness_id, run.harness_version);
    const agent = session.agent_id && session.agent_version
      ? agents.revision(session.agent_id, session.agent_version)
      : undefined;

    const sessKey = sessionResourceKey(session.id);
    const wtKey = worktreeResourceKey(project.workspace_root, session.worktree_path);

    const sessLock = locks.acquire(sessKey, run.id, lockLeaseMs);
    if (!sessLock.acquired) {
      this.failRun(run, 'Session lock unavailable', startTs);
      return;
    }
    const wtLock = locks.acquire(wtKey, run.id, lockLeaseMs);
    if (!wtLock.acquired) {
      locks.release(sessKey, run.id, sessLock.token);
      this.failRun(run, 'Worktree lock unavailable', startTs);
      return;
    }

    let sessToken = sessLock.token;
    let wtToken = wtLock.token;
    let keepLocksSuspended = false;

    // Hoisted so `catch` (timeout / failure / cancel) persists accumulated tokens, cache metrics, cost, and checkpoints.
    const usageAcc = new UsageAccumulator();
    let suspendedApprovalMs = 0;
    let toolCallCounter = 0;
    let prevCkptCommit = run.run_base;
    let baselineIgnored = new Set<string>();
    let worktreeReady = false;
    let writeEnforcement: WriteEnforcementMode | null = null;
    let sandboxTier: SandboxTier = 'T0-worktree';
    let sandboxLease: SandboxLease | null = null;
    let pendingCkpt: Promise<void> = Promise.resolve();

    const activeElapsedMs = (endTs: number): number =>
      Math.max(0, endTs - startTs - suspendedApprovalMs);

    const leaseTimer = setInterval(() => {
      locks.renew(sessKey, run.id, sessToken, lockLeaseMs);
      locks.renew(wtKey, run.id, wtToken, lockLeaseMs);
    }, Math.max(1000, Math.floor(lockLeaseMs / 3)));
    leaseTimer.unref();

    try {
      // 1. Validate base lineage before executing
      await ledger.assertBaseLineage(
        project.workspace_root,
        task.acceptance_kind,
        task.approval_base,
        run.run_base,
      );

      // 2. Probe harness binary version, fail-closed capability lookup, and active capability + T1 sandbox gate (D9)
      //    Run BEFORE ensureWorktree so gate-blocked runs leave zero orphan worktree directories.
      const adapter = adapters.get(harness.adapterKind);
      const resolvedGate = await resolveRunGateAndTier({
        harness,
        adapter,
        harnesses,
        sandbox: this.deps.sandbox,
        acceptanceKind: task.acceptance_kind,
        agentRequireApproval: agent?.requireApproval ?? false,
        freshHealth: true,
      });
      const binVersion = resolvedGate.binVersion;
      const caps = resolvedGate.capabilities;

      const gatedTier = resolvedGate.gate.allowed
        ? resolvedGate.gate.sandboxTier
        : (resolvedGate.gate.requiredTier ?? (harness.policy.sandboxMode === 'container' ? 'T1-container' : 'T0-worktree'));
      storage.db.prepare(
        'UPDATE task_runs SET harness_bin_version = ?, sandbox_tier = ? WHERE id = ?',
      ).run(binVersion, gatedTier, run.id);

      const allowed = assertAllowedRunGate(resolvedGate.gate, 409);
      writeEnforcement = allowed.writeEnforcement;
      sandboxTier = allowed.sandboxTier;

      // 3. Ensure worktree exists & capture baseline ignored files (Gap A)
      await ledger.ensureWorktree(project.workspace_root, session.worktree_path, run.run_base);
      worktreeReady = true;
      baselineIgnored = await ledger.listIgnoredFiles(session.worktree_path);

      if (sandboxTier === 'T1-container') {
        const spec = resolveHarnessContainerSpec(harness);
        sandboxLease = await this.deps.sandbox.provision('T1-container', {
          runId: run.id,
          role: 'agent',
          hostMirrorPath: session.worktree_path,
          image: spec.image,
          container: harness.policy.container,
        });
      }

      storage.db.prepare(
        "UPDATE task_runs SET state = 'running', write_enforcement = ?, sandbox_tier = ? WHERE id = ?",
      ).run(writeEnforcement, sandboxTier, run.id);

      const ckptEvery = harness.policy.checkpointEveryToolCalls ?? 5;

      const permissions: PermissionBridge = {
        assertWriteFence: () => {
          locks.assertFence(sessKey, run.id, sessToken);
          locks.assertFence(wtKey, run.id, wtToken);
        },
        requestToolApproval: async (req) => {
          const ts = now();
          const digest = canonicalDigest({ toolName: req.toolName, args: req.canonicalArgs, effectClass: req.effectClass });
          const approvalId = randomUUID();

          // Take an automatic checkpoint before suspending for human approval
          const ckpt = await captureRunSnapshot({
            ledger,
            sandboxLease,
            repoRoot: project.workspace_root,
            worktreePath: session.worktree_path,
            runId: run.id,
            seq: this.eventWriter.nextSeq(run.id),
            prevCommitSha: prevCkptCommit,
            baselineIgnored,
          });
          prevCkptCommit = ckpt.ckptCommitSha;
          this.eventWriter.append(
            run.id,
            'checkpoint',
            'client-executed',
            { ckptCommitSha: ckpt.ckptCommitSha, refName: ckpt.refName, trigger: 'pre_approval' },
            { treeSha: ckpt.treeSha, ignoredTouched: ckpt.ignoredTouched },
          );

          storage.transaction(() => {
            storage.db.prepare(`
              INSERT INTO approvals (
                id, run_id, kind, seq, subject_digest, approval_base, proposal_json,
                effect_class, state, expires_at
              ) VALUES (?, ?, 'tool_call', ?, ?, ?, ?, ?, 'pending', ?)
            `).run(
              approvalId,
              run.id,
              req.seq,
              digest,
              task.approval_base,
              JSON.stringify({ toolName: req.toolName, args: req.canonicalArgs }),
              req.effectClass,
              ts + approvalTtlMs,
            );
            storage.db.prepare("UPDATE task_runs SET state = 'waiting_approval' WHERE id = ?").run(run.id);
            storage.db.prepare("UPDATE tasks SET state = 'waiting_approval', version = version + 1 WHERE id = ?").run(task.id);
            locks.suspend(sessKey, run.id, sessToken, approvalTtlMs + 60_000);
            locks.suspend(wtKey, run.id, wtToken, approvalTtlMs + 60_000);
            events.emit({
              type: 'approval.requested',
              projectId: run.project_id,
              taskId: run.task_id,
              runId: run.id,
              payload: { approvalId, kind: 'tool_call', effectClass: req.effectClass, digest },
            });
          });

          // Release global concurrency slot while keeping session & worktree locks suspended!
          // Exclude human review & slot re-acquisition wait time from execution `duration_ms`.
          const waitStartTs = now();
          exec.holdsGlobalSlot = false;
          this.kick();

          const verdict = await new Promise<'allow' | 'deny'>((resolveGate) => {
            this.toolGates.set(approvalId, { approvalId, runId: run.id, resolve: resolveGate });
          });

          // Re-acquire global slot before resuming execution
          if (this.activeGlobalSlotCount() >= maxConcurrentRuns) {
            await new Promise<void>((resSlot) => {
              this.resumeQueue.push({ resolve: resSlot, groupId: exec.groupId });
            });
          }
          suspendedApprovalMs += Math.max(0, now() - waitStartTs);
          exec.holdsGlobalSlot = true;

          const resumedSess = locks.resume(sessKey, run.id, sessToken, lockLeaseMs);
          const resumedWt = locks.resume(wtKey, run.id, wtToken, lockLeaseMs);
          if (!resumedSess || !resumedWt) {
            audit.denied('runtime', 'resume_approval_lock', 'lock_fenced', { runId: run.id });
            throw new CoreError(409, 'Lock lost or fenced while suspended for approval', 'lock_fenced');
          }

          storage.db.prepare("UPDATE task_runs SET state = 'running' WHERE id = ?").run(run.id);
          storage.db.prepare("UPDATE tasks SET state = 'running', version = version + 1 WHERE id = ?").run(task.id);
          return verdict;
        },
      };

      const onEvent = (ev: RuntimeStreamEvent): void => {
        if (ev.kind === 'started') {
          if (ev.nativeSessionId) {
            storage.db.prepare('UPDATE sessions SET native_session_id = ? WHERE id = ?').run(ev.nativeSessionId, session.id);
          }
          this.eventWriter.append(run.id, 'started', 'client-executed', {
            nativeSessionId: ev.nativeSessionId ?? null,
            measuredCapabilities: caps.measured,
            fsDelegate: caps.fsDelegate,
            directDiskWriteBypass: caps.directDiskWriteBypass,
            writeEnforcement,
            sandboxTier,
            ...(sandboxLease?.image ? { containerImage: sandboxLease.image } : {}),
          });
        } else if (ev.kind === 'message') {
          this.eventWriter.appendMessageDelta(run.id, ev.evidenceSource ?? 'agent-claimed', ev.textDelta);
        } else if (ev.kind === 'tool_call') {
          toolCallCounter += 1;
          this.eventWriter.append(run.id, 'tool_call', ev.evidenceSource, {
            callId: ev.callId,
            toolName: ev.toolName,
            args: ev.args,
            effectClass: ev.effectClass,
            withinScope: ev.withinScope ?? true,
          });
        } else if (ev.kind === 'tool_result') {
          this.eventWriter.append(run.id, 'tool_result', ev.evidenceSource, {
            callId: ev.callId,
            exitCode: ev.exitCode ?? null,
            outputSummary: ev.outputSummary,
          });
          if (task.acceptance_kind === 'evidence-review' && ckptEvery > 0 && toolCallCounter > 0 && toolCallCounter % ckptEvery === 0) {
            pendingCkpt = pendingCkpt.then(async () => {
              const snap = await captureRunSnapshot({
                ledger,
                sandboxLease,
                repoRoot: project.workspace_root,
                worktreePath: session.worktree_path,
                runId: run.id,
                seq: this.eventWriter.nextSeq(run.id),
                prevCommitSha: prevCkptCommit,
                baselineIgnored,
              });
              prevCkptCommit = snap.ckptCommitSha;
              this.eventWriter.append(
                run.id,
                'checkpoint',
                'client-executed',
                { ckptCommitSha: snap.ckptCommitSha, refName: snap.refName },
                { treeSha: snap.treeSha, ignoredTouched: snap.ignoredTouched },
              );
            }).catch(() => {});
          }
        } else if (ev.kind === 'verification') {
          this.eventWriter.append(run.id, 'verification', ev.evidenceSource, {
            command: ev.command,
            exitCode: ev.exitCode,
            outputSummary: ev.outputSummary,
          });
        } else if (ev.kind === 'policy_violation') {
          audit.denied('runtime', ev.operation, ev.denial, { runId: run.id });
          this.eventWriter.append(run.id, 'error', 'client-executed', {
            message: redactLogSecrets(ev.message),
            denial: ev.denial,
            toolName: ev.toolName,
            callId: ev.callId ?? null,
          });
        } else if (ev.kind === 'usage') {
          usageAcc.record(ev);
        }
      };

      const resumeMode = session.native_session_id && caps.sessionLoad
        ? 'session_load'
        : session.native_session_id && caps.sessionResume
          ? 'session_resume'
          : 'fresh';

      const goalNodeMeta = harness.adapterKind === 'proposal'
        ? (storage.db.prepare('SELECT output_mode FROM goal_nodes WHERE task_id = ? LIMIT 1').get(task.id) as { output_mode: string } | undefined)
        : undefined;
      const isReportOnly =
        harness.adapterKind === 'proposal'
        && (task.acceptance_kind === 'evidence-review' || goalNodeMeta?.output_mode === 'artifact');

      const p4Suffix = this.deps.policyHooks?.formatSoftInstructions(run.project_id, agent?.id ?? null, run.id) ?? '';
      const combinedAgentInstructions = `${agent?.instructions ?? ''}${p4Suffix}`;

      const output = await adapter.run({
        runId: run.id,
        worktreePath: session.worktree_path,
        acceptanceKind: task.acceptance_kind,
        reportOnly: isReportOnly,
        instruction: run.instruction,
        agentInstructions: combinedAgentInstructions,
        skills: agent?.skills ?? [],
        allowedPaths,
        nativeSessionId: session.native_session_id,
        resumeMode,
        harnessRevision: harness,
        capabilities: caps,
        permissions,
        sandboxLease: sandboxLease ?? undefined,
        onEvent,
        signal,
      });

      await pendingCkpt;
      signal.throwIfAborted();

      if (output.nativeSessionId) {
        storage.db.prepare('UPDATE sessions SET native_session_id = ? WHERE id = ?').run(output.nativeSessionId, session.id);
      }

      // Proposal mode (`byte-review`) OR read-only `reportOnly` Proposal synthesis
      if (task.acceptance_kind === 'byte-review' || isReportOnly) {
        const edits = isReportOnly ? [] : (output.proposedEdits ?? []);
        for (const edit of edits) {
          checkPathScope(edit.path, allowedPaths, 'byte-review');
        }
        const usageSummary = usageAcc.snapshot(harness.policy);
        // Zero-change proposal or read-only artifact report: run default artifact checks when report-only, then enter review_required.
        if (edits.length === 0) {
          const isEvalReplayRO = Boolean(
            storage.db.prepare('SELECT 1 FROM eval_batch_items WHERE run_id = ? LIMIT 1').get(run.id),
          );
          const goalNodeRO = storage.db.prepare(`
            SELECT gn.output_mode, gn.checks_json, gn.rework_count, g.budget_json
            FROM goal_nodes gn
            JOIN goals g ON g.id = gn.goal_id
            WHERE gn.task_id = ?
            LIMIT 1
          `).get(task.id) as {
            output_mode: 'workspace' | 'artifact';
            checks_json: string | null;
            rework_count: number;
            budget_json: string;
          } | undefined;
          let roTruthEval: UpsertRunTruthVerdictParams | null = null;
          let roBlindPolicy: ReturnType<typeof mergeBlindReviewPolicy>;
          let roPriorReworks = 0;

          if (!isEvalReplayRO && (isReportOnly || goalNodeRO?.output_mode === 'artifact')) {
            const truthStart = now();
            const profile = parseProjectTruthProfile(project.truth_profile_json);
            const baseTreeSha = await ledger.treeShaForCommit(project.workspace_root, run.run_base);
            let nodeChecks: typeof profile.checks = [];
            if (goalNodeRO?.checks_json) {
              try {
                const parsed = JSON.parse(goalNodeRO.checks_json) as unknown;
                if (Array.isArray(parsed)) nodeChecks = parsed as typeof profile.checks;
              } catch { nodeChecks = []; }
            }
            const checksToRun = buildDefaultArtifactChecks(nodeChecks);
            let goalBlindOverride: Partial<NonNullable<typeof profile.blindReview>> | undefined;
            if (goalNodeRO?.budget_json) {
              try {
                goalBlindOverride = (JSON.parse(goalNodeRO.budget_json) as { blindReview?: Partial<NonNullable<typeof profile.blindReview>> }).blindReview;
              } catch { goalBlindOverride = undefined; }
            }
            roBlindPolicy = mergeBlindReviewPolicy(profile.blindReview, goalBlindOverride);
            const effectiveProfile = {
              ...profile,
              checks: checksToRun,
              ...(roBlindPolicy ? { blindReview: roBlindPolicy } : {}),
            };
            const baseEntries = await ledger.listTreeEntries(project.workspace_root, baseTreeSha);
            const protectedTestBaseOids = collectProtectedTestBaseOids(baseEntries, profile.protectedTestPaths);
            const results = await evaluateChecksAgainstSnapshot({
              ledger,
              workspaceRoot: project.workspace_root,
              runBase: run.run_base,
              resultTreeSha: baseTreeSha,
              diff: { diff: '', changedFiles: [], ignoredTouched: [] },
              checks: checksToRun,
              fallbackScopePaths: allowedPaths,
              allowUnscopedPathsPass: true,
              artifactText: output.summary,
              treeEntries: baseEntries,
              sandbox: this.deps.sandbox,
              verifierSandbox: profile.verifierSandbox,
              signal,
            });
            let blindReview: UpsertRunTruthVerdictParams['blindReview'] = null;
            if (
              !signal.aborted
              && shouldTriggerBlindReview(roBlindPolicy, {
                scope: goalNodeRO ? 'goal_node' : 'solo_run',
                touchedSensitive: false,
                touchedProtectedTests: false,
              })
            ) {
              roPriorReworks = goalNodeRO
                ? goalNodeRO.rework_count
                : Number(
                    (storage.db
                      .prepare("SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = 'run.blind_review_rework'")
                      .get(task.id) as { c: number }).c,
                  );
              blindReview = await runBlindReview(
                {
              harnesses: this.deps.harnesses.list(),
              adapters: this.deps.adapters,
              ledger,
              blobs: this.deps.blobs,
              sandbox: this.deps.sandbox,
              listCapabilities: (id) => this.deps.harnesses.listCapabilities(id),
              now,
            },
                {
                  deliveryMode: 'artifact',
                  title: task.title,
                  contractDescription: task.description,
                  acceptance: task.acceptance,
                  scopePaths: allowedPaths,
                  changedFiles: [],
                  artifactText: output.summary,
                  tier1Results: results,
                  workspaceRoot: project.workspace_root,
                  baseSha: run.run_base,
                  targetTreeSha: baseTreeSha,
                  authorFamilies: [resolveModelFamily(harness.policy)],
                  pinnedReviewerHarnessId: roBlindPolicy?.reviewerHarnessId ?? null,
                  round: roPriorReworks + 1,
                  signal,
                },
              );
            }
            const denialRow = storage.db
              .prepare('SELECT COUNT(*) AS c FROM security_audit WHERE run_id = ?')
              .get(run.id) as { c: number };
            const computed = computeTruthVerdict({
              profile: effectiveProfile,
              results,
              changedFiles: [],
              ignoredTouched: [],
              auditDenialCount: Number(denialRow.c),
              writeEnforcement,
              aborted: signal.aborted,
              modifiedProtectedTests: [],
              protectedTestsLocked: protectedTestBaseOids.length,
              blindReview,
            });
            const contractDigest = computeContractDigest({
              kind: 'task',
              title: task.title,
              description: task.description,
              acceptance: task.acceptance,
              acceptanceKind: task.acceptance_kind,
              scopePaths: allowedPaths,
              baseSha: run.run_base,
            });
            const evaluatorDigest = computeEvaluatorDigest({
              checks: checksToRun,
              sensitivePaths: profile.sensitivePaths,
              protectedTestPaths: profile.protectedTestPaths,
              protectedTestBaseOids,
              blindReview: roBlindPolicy ?? null,
              allowBypassGreen: profile.allowBypassGreen,
            });
            const verdictDigest = computeVerdictDigest({
              targetId: run.id,
              treeSha: baseTreeSha,
              verdict: computed.verdict,
              passedChecks: computed.passedChecks,
              totalChecks: computed.totalChecks,
              reasons: computed.reasons,
              results,
              contractDigest,
              evaluatorDigest,
              negativeScope: computed.negativeScope,
              blindReview,
            });
            roTruthEval = {
              runId: run.id,
              taskId: task.id,
              projectId: run.project_id,
              treeSha: baseTreeSha,
              verdict: computed.verdict,
              passedChecks: computed.passedChecks,
              totalChecks: computed.totalChecks,
              reasons: computed.reasons,
              results,
              verdictDigest,
              contractDigest,
              evaluatorDigest,
              negativeScope: computed.negativeScope,
              blindReview,
              durationMs: Math.max(0, now() - truthStart),
              notifySuppressed: computed.notifySuppressed,
              evaluatedAt: now(),
            };
          }

          const endTs = now();
          storage.transaction(() => {
            this.eventWriter.append(
              run.id,
              'terminal',
              'client-executed',
              { summary: output.summary, noChanges: true, ...(isReportOnly ? { reportOnly: true } : {}) },
              { treeSha: undefined, ignoredTouched: [] },
            );
            storage.db.prepare(`
              UPDATE task_runs
              SET state = 'succeeded', result_tree_sha = NULL, summary = ?,
                  ended_at = ?, duration_ms = ?,
                  token_in = ?, token_out = ?, token_source = ?,
                  prompt_cache_hit_tokens = ?, prompt_cache_miss_tokens = ?, cache_write_tokens = ?,
                  cost_micro_usd = ?
              WHERE id = ?
            `).run(
              output.summary,
              endTs,
              activeElapsedMs(endTs),
              usageSummary.tokenIn,
              usageSummary.tokenOut,
              usageSummary.tokenSource,
              usageSummary.promptCacheHitTokens,
              usageSummary.promptCacheMissTokens,
              usageSummary.cacheWriteTokens,
              usageSummary.costMicroUsd,
              run.id,
            );
            storage.db.prepare("UPDATE tasks SET state = 'review_required', version = version + 1 WHERE id = ?").run(task.id);
            if (roTruthEval) {
              upsertRunTruthVerdictInTx(storage, { ...roTruthEval, evaluatedAt: endTs });
            }
            events.emit({
              type: 'task.review_required',
              projectId: run.project_id,
              taskId: run.task_id,
              runId: run.id,
              payload: {
                treeSha: null,
                noChanges: true,
                ignoredTouched: [],
                ...(isReportOnly ? { reportOnly: true } : {}),
                ...(roTruthEval
                  ? {
                      truthVerdict: roTruthEval.verdict,
                      passedChecks: roTruthEval.passedChecks,
                      totalChecks: roTruthEval.totalChecks,
                      reasons: roTruthEval.reasons,
                      notifySuppressed: roTruthEval.notifySuppressed,
                    }
                  : {}),
              },
            });
          });
          if (
            !goalNodeRO
            && !isEvalReplayRO
            && !run.experiment_group_id
            && roTruthEval?.blindReview
            && (roTruthEval.blindReview.status === 'failed_p0' || roTruthEval.blindReview.status === 'failed_p1')
            && roBlindPolicy
            && roPriorReworks < roBlindPolicy.maxReviewRounds
            && this.deps.scheduleBlindReviewRework
          ) {
            const note = await buildGroundedReworkNote({
              headline: `Tier 2 blind review round ${roTruthEval.blindReview.round} reported ${roTruthEval.blindReview.p0Count} P0 / ${roTruthEval.blindReview.p1Count} P1 finding(s).`,
              failureDetail: roTruthEval.blindReview.summary,
              checkResults: roTruthEval.results,
              blindReview: roTruthEval.blindReview,
              ledger,
              workspaceRoot: project.workspace_root,
              treeSha: roTruthEval.treeSha,
              priorDraft: output.summary,
            });
            await this.deps.scheduleBlindReviewRework({
              taskId: task.id,
              parentRunId: run.id,
              harnessId: run.harness_id,
              agentId: session.agent_id ?? undefined,
              agentVersion: session.agent_version ?? undefined,
              acceptanceKind: task.acceptance_kind,
              paths: allowedPaths,
              baseSha: run.run_base,
              instruction: `${task.description}\n\n${note}`,
              round: roPriorReworks + 1,
            });
          }
          return;
        }
        const proposalPayload = {
          edits,
          summary: output.summary,
          approvalBase: task.approval_base,
          runBase: run.run_base,
        };
        const digest = canonicalDigest(proposalPayload);
        const approvalId = randomUUID();
        const ts = now();

        storage.transaction(() => {
          storage.db.prepare(`
            INSERT INTO approvals (
              id, run_id, kind, seq, subject_digest, approval_base, proposal_json,
              effect_class, state, expires_at
            ) VALUES (?, ?, 'proposal_write', 1, ?, ?, ?, 'in-worktree', 'pending', ?)
          `).run(
            approvalId,
            run.id,
            digest,
            task.approval_base,
            JSON.stringify(proposalPayload),
            ts + approvalTtlMs,
          );
          this.eventWriter.flush(run.id);
          storage.db.prepare(`
            UPDATE task_runs
            SET state = 'waiting_approval', summary = ?,
                token_in = ?, token_out = ?, token_source = ?,
                prompt_cache_hit_tokens = ?, prompt_cache_miss_tokens = ?, cache_write_tokens = ?,
                cost_micro_usd = ?
            WHERE id = ?
          `).run(
            output.summary,
            usageSummary.tokenIn,
            usageSummary.tokenOut,
            usageSummary.tokenSource,
            usageSummary.promptCacheHitTokens,
            usageSummary.promptCacheMissTokens,
            usageSummary.cacheWriteTokens,
            usageSummary.costMicroUsd,
            run.id,
          );
          storage.db.prepare("UPDATE tasks SET state = 'waiting_approval', version = version + 1 WHERE id = ?").run(task.id);
          locks.suspend(sessKey, run.id, sessToken, approvalTtlMs + 60_000);
          locks.suspend(wtKey, run.id, wtToken, approvalTtlMs + 60_000);
          events.emit({
            type: 'approval.requested',
            projectId: run.project_id,
            taskId: run.task_id,
            runId: run.id,
            payload: { approvalId, kind: 'proposal_write', digest, editCount: edits.length },
          });
        });

        keepLocksSuspended = true;
        return;
      }

      // Agentic mode (`evidence-review`): verify fence & capture immutable terminal tree snapshot
      locks.assertFence(sessKey, run.id, sessToken);
      locks.assertFence(wtKey, run.id, wtToken);

      const finalSnap = await captureRunSnapshot({
        ledger,
        sandboxLease,
        repoRoot: project.workspace_root,
        worktreePath: session.worktree_path,
        runId: run.id,
        seq: this.eventWriter.nextSeq(run.id),
        prevCommitSha: prevCkptCommit,
        baselineIgnored,
      });

      // Slice 1 + v1.2-a Decision #5: Pre-delivery automatic truth gate for `evidence-review` runs.
      // - Eval Bench replay runs & Goal merge/truth-fix resolver runs skip auto-truth (graded by their owners).
      // - Goal `artifact`/zero-change child nodes skip heavy project `command` checks (lightweight `no_ignored_touched` + explicit `nodeChecks` only).
      // - Goal `workspace` child nodes run explicit `nodeChecks` if configured; otherwise defer full project `truth_profile_json` to the single post-Reduce total truth check.
      // - Ordinary standalone tasks are 100% unchanged.
      const isEvalReplay = Boolean(
        storage.db.prepare('SELECT 1 FROM eval_batch_items WHERE run_id = ? LIMIT 1').get(run.id),
      );
      const isGoalResolverRun = Boolean(
        storage.db.prepare('SELECT 1 FROM goal_merge_attempts WHERE resolver_run_id = ? LIMIT 1').get(run.id),
      );
      const goalNodeTruthMeta = storage.db.prepare(`
        SELECT gn.output_mode, gn.checks_json, gn.rework_count, g.budget_json
        FROM goal_nodes gn
        JOIN goals g ON g.id = gn.goal_id
        WHERE gn.task_id = ?
        LIMIT 1
      `).get(task.id) as {
        output_mode: 'workspace' | 'artifact';
        checks_json: string | null;
        rework_count: number;
        budget_json: string;
      } | undefined;
      let truthEval: UpsertRunTruthVerdictParams | null = null;
      let effectiveBlindPolicy: ReturnType<typeof mergeBlindReviewPolicy>;
      let priorBlindReworks = 0;
      let soloScopePaths: string[] = [];

      if (!isEvalReplay && !isGoalResolverRun) {
        const truthStart = now();
        const profile = parseProjectTruthProfile(project.truth_profile_json);
        const scopeRow = storage.db
          .prepare('SELECT paths_json FROM task_scope WHERE task_id = ?')
          .get(task.id) as { paths_json: string } | undefined;
        const taskScopePaths = scopeRow ? (JSON.parse(scopeRow.paths_json) as string[]) : [];
        soloScopePaths = taskScopePaths;
        const diffText = await ledger.diffFromRunBase(project.workspace_root, run.run_base, finalSnap.treeSha);
        const changedFiles = await ledger.listChangedFiles(project.workspace_root, run.run_base, finalSnap.treeSha);
        const priorIgnoredRows = storage.db
          .prepare('SELECT ignored_touched_json FROM task_run_events WHERE run_id = ? AND ignored_touched_json IS NOT NULL')
          .all(run.id) as Array<{ ignored_touched_json: string }>;
        const ignoredSet = new Set<string>(finalSnap.ignoredTouched);
        for (const row of priorIgnoredRows) {
          for (const p of JSON.parse(row.ignored_touched_json) as string[]) ignoredSet.add(p);
        }
        const allIgnored = [...ignoredSet];

        let checksToRun = profile.checks;
        let goalBlindOverride: Partial<NonNullable<typeof profile.blindReview>> | undefined;
        if (goalNodeTruthMeta) {
          let nodeChecks: typeof profile.checks = [];
          try {
            const parsed = goalNodeTruthMeta.checks_json ? (JSON.parse(goalNodeTruthMeta.checks_json) as unknown) : [];
            if (Array.isArray(parsed)) nodeChecks = parsed as typeof profile.checks;
          } catch {
            nodeChecks = [];
          }
          if (goalNodeTruthMeta.budget_json) {
            try {
              goalBlindOverride = (JSON.parse(goalNodeTruthMeta.budget_json) as { blindReview?: Partial<NonNullable<typeof profile.blindReview>> }).blindReview;
            } catch { goalBlindOverride = undefined; }
          }
          const hasNodeIgnored = nodeChecks.some((c) => c.kind === 'no_ignored_touched');
          const lightweight = hasNodeIgnored
            ? []
            : profile.checks.filter((c) => c.kind === 'no_ignored_touched');
          if (goalNodeTruthMeta.output_mode === 'artifact') {
            checksToRun = [...lightweight, ...buildDefaultArtifactChecks(nodeChecks)];
          } else if (changedFiles.length === 0) {
            checksToRun = [...lightweight, ...nodeChecks];
          } else {
            checksToRun = nodeChecks.length > 0 ? [...lightweight, ...nodeChecks] : lightweight;
          }
        }

        const activeP2Rules =
          !goalNodeTruthMeta && this.deps.policyHooks && !this.deps.policyHooks.isEvalReplayRun(run.id)
            ? this.deps.policyHooks.listActiveTruthChecks(run.project_id)
            : [];
        const p2StartIdx = checksToRun.length;
        if (activeP2Rules.length > 0) {
          checksToRun = [...checksToRun, ...activeP2Rules.map((r) => r.spec.check)];
        }

        effectiveBlindPolicy = mergeBlindReviewPolicy(profile.blindReview, goalBlindOverride);
        const effectiveProfile = {
          ...profile,
          checks: checksToRun,
          ...(effectiveBlindPolicy ? { blindReview: effectiveBlindPolicy } : {}),
        };

        const needsTreeEntries =
          profile.protectedTestPaths.length > 0 || checksToRun.some((c) => c.kind === 'artifact_paths_exist');
        const baseEntries = needsTreeEntries
          ? await ledger.listTreeEntries(project.workspace_root, run.run_base)
          : new Map<string, string>();
        const targetEntries = checksToRun.some((c) => c.kind === 'artifact_paths_exist')
          ? (changedFiles.length === 0 ? baseEntries : await ledger.listTreeEntries(project.workspace_root, finalSnap.treeSha))
          : undefined;
        const protectedTestBaseOids = collectProtectedTestBaseOids(baseEntries, profile.protectedTestPaths);
        const changedWithStatus = profile.protectedTestPaths.length > 0 && changedFiles.length > 0
          ? await ledger.listChangedFilesWithStatus(project.workspace_root, run.run_base, finalSnap.treeSha)
          : [];
        const modifiedProtectedTests = findModifiedProtectedTests(changedWithStatus, profile.protectedTestPaths);

        const results = checksToRun.length > 0
          ? await evaluateChecksAgainstSnapshot({
              ledger,
              workspaceRoot: project.workspace_root,
              runBase: run.run_base,
              resultTreeSha: finalSnap.treeSha,
              diff: { diff: diffText, changedFiles, ignoredTouched: allIgnored },
              checks: checksToRun,
              fallbackScopePaths: taskScopePaths,
              allowUnscopedPathsPass: true,
              artifactText: output.summary,
              treeEntries: targetEntries,
              sandbox: this.deps.sandbox,
              verifierSandbox: profile.verifierSandbox,
              signal,
            })
          : [];

        if (activeP2Rules.length > 0 && this.deps.policyHooks) {
          this.deps.policyHooks.recordTruthCheckOutcomes({
            projectId: run.project_id,
            runId: run.id,
            treeSha: finalSnap.treeSha,
            outcomes: activeP2Rules.map((rule, i) => {
              const r = results[p2StartIdx + i];
              return {
                ruleId: rule.ruleId,
                ruleSha: rule.ruleSha,
                passed: Boolean(r?.passed),
                detail: r?.detail ?? 'missing result',
              };
            }),
          });
        }

        const touchedSensitive = profile.sensitivePaths.length > 0
          && changedFiles.some((file) => isPathWithinScope(file, profile.sensitivePaths));
        let blindReview: UpsertRunTruthVerdictParams['blindReview'] = null;
        if (
          !signal.aborted
          && shouldTriggerBlindReview(effectiveBlindPolicy, {
            scope: goalNodeTruthMeta ? 'goal_node' : 'solo_run',
            touchedSensitive,
            touchedProtectedTests: modifiedProtectedTests.length > 0,
          })
        ) {
          priorBlindReworks = goalNodeTruthMeta
            ? goalNodeTruthMeta.rework_count
            : Number(
                (storage.db
                  .prepare("SELECT COUNT(*) AS c FROM events WHERE task_id = ? AND type = 'run.blind_review_rework'")
                  .get(task.id) as { c: number }).c,
              );
          const isArtifactMode = goalNodeTruthMeta?.output_mode === 'artifact';
          blindReview = await runBlindReview(
            {
              harnesses: this.deps.harnesses.list(),
              adapters: this.deps.adapters,
              ledger,
              blobs: this.deps.blobs,
              sandbox: this.deps.sandbox,
              listCapabilities: (id) => this.deps.harnesses.listCapabilities(id),
              now,
            },
            {
              deliveryMode: isArtifactMode ? 'artifact' : 'code',
              title: task.title,
              contractDescription: task.description,
              acceptance: task.acceptance,
              scopePaths: taskScopePaths,
              changedFiles,
              // Strict blind-diff-only: NEVER pass author `output.summary` when reviewing code changes!
              diffText: isArtifactMode ? undefined : diffText,
              artifactText: isArtifactMode ? output.summary : undefined,
              tier1Results: results,
              modifiedProtectedTests,
              workspaceRoot: project.workspace_root,
              baseSha: run.run_base,
              targetTreeSha: finalSnap.treeSha,
              authorFamilies: [resolveModelFamily(harness.policy)],
              pinnedReviewerHarnessId: effectiveBlindPolicy?.reviewerHarnessId ?? null,
              round: priorBlindReworks + 1,
              signal,
            },
          );
        }

        const denialRow = storage.db
          .prepare('SELECT COUNT(*) AS c FROM security_audit WHERE run_id = ?')
          .get(run.id) as { c: number };
        const runWeRow = storage.db
          .prepare('SELECT write_enforcement FROM task_runs WHERE id = ?')
          .get(run.id) as { write_enforcement: WriteEnforcementMode | null } | undefined;
        const computed = computeTruthVerdict({
          profile: effectiveProfile,
          results,
          changedFiles,
          ignoredTouched: allIgnored,
          auditDenialCount: Number(denialRow.c),
          writeEnforcement: runWeRow?.write_enforcement ?? null,
          aborted: signal.aborted,
          modifiedProtectedTests,
          protectedTestsLocked: protectedTestBaseOids.length,
          blindReview,
        });
        if (this.deps.policyHooks && !this.deps.policyHooks.isEvalReplayRun(run.id)) {
          const passedKinds = new Set<import('../domain/types.js').EvalCheckSpec['kind']>(
            results.filter((r) => r.passed).map((r) => r.kind),
          );
          const guardEval = await this.deps.policyHooks.evaluateHardGuardsForSnapshot({
            projectId: run.project_id,
            workspaceRoot: project.workspace_root,
            baseSha: run.run_base,
            treeSha: finalSnap.treeSha,
            targetKind: 'run',
            runId: run.id,
            passedCheckKinds: passedKinds,
          });
          if (!guardEval.passed) {
            computed.verdict = 'red';
            for (const b of guardEval.blockedRules) {
              const reason = `policy_guard_blocked:${b.ruleKey}`;
              if (!computed.reasons.includes(reason)) computed.reasons.push(reason);
            }
          }
        }
        const contractDigest = computeContractDigest({
          kind: 'task',
          title: task.title,
          description: task.description,
          acceptance: task.acceptance,
          acceptanceKind: task.acceptance_kind,
          scopePaths: taskScopePaths,
          baseSha: run.run_base,
        });
        const evaluatorDigest = computeEvaluatorDigest({
          checks: checksToRun,
          sensitivePaths: profile.sensitivePaths,
          protectedTestPaths: profile.protectedTestPaths,
          protectedTestBaseOids,
          blindReview: effectiveBlindPolicy ?? null,
          allowBypassGreen: profile.allowBypassGreen,
        });
        const verdictDigest = computeVerdictDigest({
          targetId: run.id,
          treeSha: finalSnap.treeSha,
          verdict: computed.verdict,
          passedChecks: computed.passedChecks,
          totalChecks: computed.totalChecks,
          reasons: computed.reasons,
          results,
          contractDigest,
          evaluatorDigest,
          negativeScope: computed.negativeScope,
          blindReview,
        });
        truthEval = {
          runId: run.id,
          taskId: task.id,
          projectId: run.project_id,
          treeSha: finalSnap.treeSha,
          verdict: computed.verdict,
          passedChecks: computed.passedChecks,
          totalChecks: computed.totalChecks,
          reasons: computed.reasons,
          results,
          verdictDigest,
          contractDigest,
          evaluatorDigest,
          negativeScope: computed.negativeScope,
          blindReview,
          durationMs: Math.max(0, now() - truthStart),
          notifySuppressed: computed.notifySuppressed,
          evaluatedAt: now(),
        };
      }

      const endTs = now();

      storage.transaction(() => {
        this.eventWriter.append(
          run.id,
          'terminal',
          'client-executed',
          {
            summary: output.summary,
            ckptCommitSha: finalSnap.ckptCommitSha,
            refName: finalSnap.refName,
          },
          { treeSha: finalSnap.treeSha, ignoredTouched: finalSnap.ignoredTouched },
        );
        const usageSummary = usageAcc.snapshot(harness.policy);
        storage.db.prepare(`
          UPDATE task_runs
          SET state = 'succeeded', result_tree_sha = ?, summary = ?,
              ended_at = ?, duration_ms = ?,
              token_in = ?, token_out = ?, token_source = ?,
              prompt_cache_hit_tokens = ?, prompt_cache_miss_tokens = ?, cache_write_tokens = ?,
              cost_micro_usd = ?
          WHERE id = ?
        `).run(
          finalSnap.treeSha,
          output.summary,
          endTs,
          activeElapsedMs(endTs),
          usageSummary.tokenIn,
          usageSummary.tokenOut,
          usageSummary.tokenSource,
          usageSummary.promptCacheHitTokens,
          usageSummary.promptCacheMissTokens,
          usageSummary.cacheWriteTokens,
          usageSummary.costMicroUsd,
          run.id,
        );
        storage.db.prepare(
          "UPDATE tasks SET state = 'review_required', version = version + 1 WHERE id = ?",
        ).run(task.id);
        storage.db.prepare(`
          INSERT INTO artifacts (id, task_id, run_id, kind, ref, title, created_at)
          VALUES (?, ?, ?, 'tree-snapshot', ?, ?, ?)
        `).run(randomUUID(), task.id, run.id, finalSnap.refName, `Snapshot ${finalSnap.treeSha.slice(0, 12)}`, endTs);

        if (truthEval) {
          upsertRunTruthVerdictInTx(storage, { ...truthEval, evaluatedAt: endTs });
        }

        events.emit({
          type: 'task.review_required',
          projectId: run.project_id,
          taskId: run.task_id,
          runId: run.id,
          payload: {
            treeSha: finalSnap.treeSha,
            ignoredTouched: finalSnap.ignoredTouched,
            ...(isEvalReplay ? { isEvalReplay: true } : {}),
            ...(truthEval
              ? {
                  truthVerdict: truthEval.verdict,
                  verdictDigest: truthEval.verdictDigest,
                  passedChecks: truthEval.passedChecks,
                  totalChecks: truthEval.totalChecks,
                  reasons: truthEval.reasons,
                  notifySuppressed: truthEval.notifySuppressed,
                  ...(truthEval.blindReview ? { blindReviewStatus: truthEval.blindReview.status } : {}),
                }
              : {}),
          },
        });
      });

      // Bounded Tier 2 blind-review rework for standalone solo tasks (`round < maxReviewRounds`, hard cap 2; Decision D5).
      if (
        !goalNodeTruthMeta
        && !isEvalReplay
        && !isGoalResolverRun
        && !run.experiment_group_id
        && truthEval?.blindReview
        && (truthEval.blindReview.status === 'failed_p0' || truthEval.blindReview.status === 'failed_p1')
        && effectiveBlindPolicy
        && priorBlindReworks < effectiveBlindPolicy.maxReviewRounds
        && this.deps.scheduleBlindReviewRework
      ) {
        const note = await buildGroundedReworkNote({
          headline: `Tier 2 blind review round ${truthEval.blindReview.round} reported ${truthEval.blindReview.p0Count} P0 / ${truthEval.blindReview.p1Count} P1 finding(s). Address all findings directly.`,
          failureDetail: truthEval.blindReview.summary,
          checkResults: truthEval.results,
          blindReview: truthEval.blindReview,
          ledger,
          workspaceRoot: project.workspace_root,
          treeSha: finalSnap.treeSha,
        });
        await this.deps.scheduleBlindReviewRework({
          taskId: task.id,
          parentRunId: run.id,
          harnessId: run.harness_id,
          agentId: session.agent_id ?? undefined,
          agentVersion: session.agent_version ?? undefined,
          acceptanceKind: task.acceptance_kind,
          paths: soloScopePaths,
          baseSha: run.run_base,
          instruction: `${task.description}\n\n${note}`,
          round: priorBlindReworks + 1,
        });
      }
    } catch (error) {
      if (error instanceof CoreError && error.denial) {
        audit.denied('runtime', 'execute_run', error.denial, { runId: run.id });
      }
      const rawPartial = (error as { partialSummary?: unknown } | null)?.partialSummary;
      const partialSummary = typeof rawPartial === 'string' && rawPartial.trim()
        ? rawPartial.trim().slice(0, MAX_PARTIAL_SUMMARY_CHARS)
        : null;
      const rawMsg = error instanceof Error ? error.message : String(error);
      const msg = redactLogSecrets(rawMsg).slice(0, 500);
      const usageSummary = usageAcc.snapshot(harness.policy);

      if (isRuntimeTimeoutError(error)) {
        let timeoutTreeSha: string | null = null;
        await pendingCkpt.catch(() => {});
        if (worktreeReady && writeEnforcement !== 'readonly-proposal') {
          try {
            if (sandboxLease?.tier === 'T1-container') {
              await sandboxLease.stopProcesses().catch(() => {});
            }
            const snap = await captureRunSnapshot({
              ledger,
              sandboxLease,
              repoRoot: project.workspace_root,
              worktreePath: session.worktree_path,
              runId: run.id,
              seq: this.eventWriter.nextSeq(run.id),
              prevCommitSha: prevCkptCommit,
              baselineIgnored,
            });
            prevCkptCommit = snap.ckptCommitSha;
            timeoutTreeSha = snap.treeSha;
            this.eventWriter.append(
              run.id,
              'checkpoint',
              'client-executed',
              {
                ckptCommitSha: snap.ckptCommitSha,
                refName: snap.refName,
                trigger: 'timeout',
                timeoutKind: error.timeoutKind,
              },
              { treeSha: snap.treeSha, ignoredTouched: snap.ignoredTouched },
            );
          } catch {
            timeoutTreeSha = this.latestCheckpointTreeSha(run.id);
          }
        }
        this.cancelOrInterruptRun(
          run,
          'interrupted',
          msg,
          startTs,
          suspendedApprovalMs,
          partialSummary,
          usageSummary,
          timeoutTreeSha,
          { isTimeout: true, timeoutKind: error.timeoutKind },
        );
      } else if (signal.aborted) {
        let abortTreeSha: string | null = null;
        await pendingCkpt.catch(() => {});
        if (worktreeReady && writeEnforcement !== 'readonly-proposal') {
          try {
            if (sandboxLease?.tier === 'T1-container') {
              await sandboxLease.stopProcesses().catch(() => {});
            }
            const snap = await captureRunSnapshot({
              ledger,
              sandboxLease,
              repoRoot: project.workspace_root,
              worktreePath: session.worktree_path,
              runId: run.id,
              seq: this.eventWriter.nextSeq(run.id),
              prevCommitSha: prevCkptCommit,
              baselineIgnored,
            });
            prevCkptCommit = snap.ckptCommitSha;
            abortTreeSha = snap.treeSha;
            this.eventWriter.append(
              run.id,
              'checkpoint',
              'client-executed',
              {
                ckptCommitSha: snap.ckptCommitSha,
                refName: snap.refName,
                trigger: this.stopping ? 'shutdown' : 'abort',
              },
              { treeSha: snap.treeSha, ignoredTouched: snap.ignoredTouched },
            );
          } catch {
            abortTreeSha = this.latestCheckpointTreeSha(run.id);
          }
        }
        this.cancelOrInterruptRun(
          run,
          this.stopping ? 'interrupted' : 'cancelled',
          msg,
          startTs,
          suspendedApprovalMs,
          partialSummary,
          usageSummary,
          abortTreeSha,
        );
      } else {
        this.failRun(run, msg, startTs, partialSummary, usageSummary, suspendedApprovalMs);
      }
    } finally {
      if (sandboxLease) {
        await sandboxLease.destroy().catch(() => {});
        sandboxLease = null;
      }
      this.eventWriter.flush(run.id);
      clearInterval(leaseTimer);
      if (!keepLocksSuspended) {
        locks.release(sessKey, run.id, sessToken);
        locks.release(wtKey, run.id, wtToken);
      }
    }
  }

  private async applyApprovedProposal(run: TaskRunRow, approvalId: string, signal: AbortSignal): Promise<void> {
    const { storage, projects, locks, events, audit, ledger, now, lockLeaseMs, getTask } = this.deps;
    const startTs = now();
    const task = getTask(run.task_id);
    const project = projects.get(run.project_id);
    const session = storage.db.prepare('SELECT * FROM sessions WHERE id = ?').get(run.session_id) as unknown as SessionRow;
    const approval = storage.db.prepare('SELECT * FROM approvals WHERE id = ?').get(approvalId) as unknown as ApprovalRow;
    const sessKey = sessionResourceKey(session.id);
    const wtKey = worktreeResourceKey(project.workspace_root, session.worktree_path);

    const existingSess = locks.get(sessKey);
    const existingWt = locks.get(wtKey);
    let sessToken = existingSess?.run_id === run.id ? existingSess.fencing_token : 0;
    let wtToken = existingWt?.run_id === run.id ? existingWt.fencing_token : 0;

    try {
      signal.throwIfAborted();
      if (!sessToken || !locks.resume(sessKey, run.id, sessToken, lockLeaseMs)) {
        const re = locks.acquire(sessKey, run.id, lockLeaseMs);
        if (!re.acquired) throw new CoreError(409, 'Failed to acquire session lock for proposal apply', 'lock_fenced');
        sessToken = re.token;
      }
      if (!wtToken || !locks.resume(wtKey, run.id, wtToken, lockLeaseMs)) {
        const re = locks.acquire(wtKey, run.id, lockLeaseMs);
        if (!re.acquired) throw new CoreError(409, 'Failed to acquire worktree lock for proposal apply', 'lock_fenced');
        wtToken = re.token;
      }

      // Strict Proposal base equality check (`run_base === approval_base`)
      await ledger.assertBaseLineage(project.workspace_root, 'byte-review', task.approval_base, run.run_base);
      const proposal = JSON.parse(approval.proposal_json ?? '{}') as { edits: ProposedEdit[]; summary: string };
      if (canonicalDigest(proposal) !== approval.subject_digest) {
        throw new CoreError(409, 'Proposal digest verification failed', 'approval_scope');
      }

      const scopeRow = storage.db.prepare('SELECT paths_json FROM task_scope WHERE task_id = ?').get(task.id) as { paths_json: string };
      const allowedPaths = JSON.parse(scopeRow.paths_json) as string[];
      await ledger.ensureWorktree(project.workspace_root, session.worktree_path, run.run_base);
      const baselineIgnored = await ledger.listIgnoredFiles(session.worktree_path);

      // Fence check immediately before disk mutation
      locks.assertFence(sessKey, run.id, sessToken);
      locks.assertFence(wtKey, run.id, wtToken);

      for (const edit of proposal.edits) {
        const { normalized } = checkPathScope(edit.path, allowedPaths, 'byte-review');
        await safeWriteTextFile(session.worktree_path, normalized, edit.content);
      }

      const finalSnap = await ledger.captureSnapshot(
        project.workspace_root,
        session.worktree_path,
        run.id,
        this.eventWriter.nextSeq(run.id),
        run.run_base,
        { baselineIgnored },
      );

      const endTs = now();
      storage.transaction(() => {
        const consumed = storage.db.prepare(
          "UPDATE approvals SET state = 'consumed' WHERE id = ? AND state = 'consuming' AND expires_at > ?",
        ).run(approvalId, endTs);
        if (Number(consumed.changes) !== 1) {
          throw new CoreError(409, 'Approval expired before consumption', 'approval_scope');
        }
        this.eventWriter.append(
          run.id,
          'terminal',
          'client-executed',
          { summary: proposal.summary, ckptCommitSha: finalSnap.ckptCommitSha, refName: finalSnap.refName },
          { treeSha: finalSnap.treeSha, ignoredTouched: finalSnap.ignoredTouched },
        );
        storage.db.prepare(`
          UPDATE task_runs
          SET state = 'succeeded', result_tree_sha = ?, summary = ?, ended_at = ?, duration_ms = ?
          WHERE id = ?
        `).run(finalSnap.treeSha, proposal.summary, endTs, endTs - startTs, run.id);
        storage.db.prepare("UPDATE tasks SET state = 'review_required', version = version + 1 WHERE id = ?").run(task.id);
        events.emit({
          type: 'task.review_required',
          projectId: run.project_id,
          taskId: run.task_id,
          runId: run.id,
          payload: { treeSha: finalSnap.treeSha, approvalId },
        });
      });
    } catch (error) {
      if (error instanceof CoreError && error.denial) {
        audit.denied('runtime', 'apply_proposal', error.denial, { runId: run.id });
      }
      const rawMsg = error instanceof Error ? error.message : String(error);
      const msg = redactLogSecrets(rawMsg).slice(0, 500);
      storage.transaction(() => {
        storage.db.prepare("UPDATE approvals SET state = 'failed' WHERE id = ? AND state = 'consuming'").run(approvalId);
        this.failRun(run, msg, startTs);
      });
    } finally {
      this.eventWriter.flush(run.id);
      if (sessToken) locks.release(sessKey, run.id, sessToken);
      if (wtToken) locks.release(wtKey, run.id, wtToken);
    }
  }

  private failRun(
    run: TaskRunRow,
    message: string,
    startTs: number,
    partialSummary: string | null = null,
    usage: UsageSnapshot | null = null,
    suspendedApprovalMs = 0,
  ): void {
    const { storage, events, now } = this.deps;
    const ts = now();
    const safeMsg = redactLogSecrets(message).slice(0, 500);
    const hasUsage = Boolean(usage && (usage.tokenSource !== null || usage.costMicroUsd !== null));
    const latestTree = this.latestCheckpointTreeSha(run.id);
    storage.transaction(() => {
      this.eventWriter.append(run.id, 'error', 'client-executed', {
        message: safeMsg,
        ...(partialSummary ? { partialSummary } : {}),
      });
      storage.db.prepare(`
        UPDATE task_runs
        SET state = 'failed',
            error = ?,
            summary = COALESCE(?, summary),
            result_tree_sha = COALESCE(?, result_tree_sha),
            ended_at = ?,
            duration_ms = ?,
            token_in = COALESCE(?, token_in),
            token_out = COALESCE(?, token_out),
            token_source = COALESCE(?, token_source),
            prompt_cache_hit_tokens = COALESCE(?, prompt_cache_hit_tokens),
            prompt_cache_miss_tokens = COALESCE(?, prompt_cache_miss_tokens),
            cache_write_tokens = COALESCE(?, cache_write_tokens),
            cost_micro_usd = COALESCE(?, cost_micro_usd)
        WHERE id = ?
      `).run(
        safeMsg,
        partialSummary,
        latestTree,
        ts,
        Math.max(0, ts - startTs - suspendedApprovalMs),
        hasUsage ? usage!.tokenIn : null,
        hasUsage ? usage!.tokenOut : null,
        hasUsage ? usage!.tokenSource : null,
        usage?.promptCacheHitTokens ?? null,
        usage?.promptCacheMissTokens ?? null,
        usage?.cacheWriteTokens ?? null,
        hasUsage ? usage!.costMicroUsd : null,
        run.id,
      );
      storage.db.prepare("UPDATE tasks SET state = 'failed', version = version + 1 WHERE id = ?").run(run.task_id);
      events.emit({
        type: 'run.failed',
        projectId: run.project_id,
        taskId: run.task_id,
        runId: run.id,
        payload: { message: safeMsg, hasPartialSummary: Boolean(partialSummary) },
      });
    });
  }

  private cancelOrInterruptRun(
    run: TaskRunRow,
    state: 'cancelled' | 'interrupted',
    message: string,
    startTs: number,
    suspendedApprovalMs = 0,
    partialSummary: string | null = null,
    usage: UsageSnapshot | null = null,
    resultTreeSha: string | null = null,
    extra: { isTimeout?: boolean; timeoutKind?: 'idle' | 'wall' } = {},
  ): void {
    const { storage, events, now } = this.deps;
    const ts = now();
    const safeMsg = redactLogSecrets(message).slice(0, 500);
    const hasUsage = Boolean(usage && (usage.tokenSource !== null || usage.costMicroUsd !== null));
    const isInterrupted = state === 'interrupted';
    // Shutdown/crash interrupts never backfill `duration_ms`; live timeouts record active elapsed time
    // while permanently marking `interrupted = 1` so latency averages still exclude them.
    const durationMs = isInterrupted && !extra.isTimeout
      ? null
      : Math.max(0, ts - startTs - suspendedApprovalMs);
    const preservedTree = resultTreeSha ?? this.latestCheckpointTreeSha(run.id);
    storage.transaction(() => {
      this.eventWriter.append(run.id, 'error', 'client-executed', {
        message: safeMsg,
        state,
        ...(extra.isTimeout ? { isTimeout: true, timeoutKind: extra.timeoutKind ?? 'wall' } : {}),
        ...(partialSummary ? { partialSummary } : {}),
      });
      storage.db.prepare(`
        UPDATE task_runs
        SET state = ?,
            interrupted = CASE WHEN ? = 1 THEN 1 ELSE interrupted END,
            error = ?,
            summary = COALESCE(?, summary),
            result_tree_sha = COALESCE(?, result_tree_sha),
            ended_at = ?,
            duration_ms = ?,
            token_in = COALESCE(?, token_in),
            token_out = COALESCE(?, token_out),
            token_source = COALESCE(?, token_source),
            prompt_cache_hit_tokens = COALESCE(?, prompt_cache_hit_tokens),
            prompt_cache_miss_tokens = COALESCE(?, prompt_cache_miss_tokens),
            cache_write_tokens = COALESCE(?, cache_write_tokens),
            cost_micro_usd = COALESCE(?, cost_micro_usd)
        WHERE id = ?
      `).run(
        state,
        isInterrupted ? 1 : 0,
        safeMsg,
        partialSummary,
        preservedTree,
        ts,
        durationMs,
        hasUsage ? usage!.tokenIn : null,
        hasUsage ? usage!.tokenOut : null,
        hasUsage ? usage!.tokenSource : null,
        usage?.promptCacheHitTokens ?? null,
        usage?.promptCacheMissTokens ?? null,
        usage?.cacheWriteTokens ?? null,
        hasUsage ? usage!.costMicroUsd : null,
        run.id,
      );
      const taskState = state === 'interrupted' ? 'blocked' : 'cancelled';
      storage.db.prepare('UPDATE tasks SET state = ?, version = version + 1 WHERE id = ?').run(taskState, run.task_id);
      events.emit({
        type: `run.${state}`,
        projectId: run.project_id,
        taskId: run.task_id,
        runId: run.id,
        payload: {
          message: safeMsg,
          ...(extra.isTimeout ? { isTimeout: true, timeoutKind: extra.timeoutKind ?? 'wall' } : {}),
          ...(partialSummary ? { hasPartialSummary: true } : {}),
          ...(preservedTree ? { treeSha: preservedTree } : {}),
        },
      });
    });
  }
}
