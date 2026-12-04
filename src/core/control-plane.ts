import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { canonicalDigest } from '../domain/canonical-json.js';
import { CoreError, type DenialReason } from '../domain/errors.js';
import { sessionResourceKey, worktreeResourceKey } from '../domain/resource-key.js';
import {
  currentEnvPlatform,
  type AcceptanceKind,
  type AdapterKind,
  type ApprovalRow,
  type EffectClass,
  type EvalVariantSpec,
  type EvidenceSource,
  type ExperimentGroupRow,
  type HarnessPolicy,
  type MeasuredCapabilities,
  type RunEventKind,
  type SessionRow,
  type TaskRow,
  type TaskRunEventRow,
  type TaskRunRow,
  type TokenUsageSource,
  type WriteEnforcementMode,
} from '../domain/types.js';
import type { PermissionBridge, ProposedEdit, RuntimeAdapterRegistry, RuntimeStreamEvent } from '../runtime/adapter.js';
import { probeHarnessRevision, type CapabilityProbeReport } from '../runtime/capability-prober.js';
import { EventLedger, SecurityAudit } from '../storage/audit.js';
import type { StorageDatabase } from '../storage/database.js';
import { ResourceLockManager } from '../storage/locks.js';
import { AgentRegistry, HarnessRegistry, ProjectRegistry } from '../storage/registries.js';
import { authorizeRepo, GitLedger } from '../workspace/git-ledger.js';
import { checkPathScope, safeWriteTextFile, validateScopedPaths } from '../workspace/scope-guard.js';
import { EvalBenchService } from './eval-bench.js';
import { SchedulingPolicy } from './policy.js';
import { buildDeterministicRunSummary, reconcileOnBoot } from './recovery.js';
import { CronScheduler, type ScheduleTaskTemplate } from './scheduler.js';

const DOCUMENT_EXTENSIONS = new Set(['.docx', '.doc', '.md', '.txt', '.tex', '.pdf', '.rtf', '.xlsx', '.pptx']);
const DEFAULT_LOCK_LEASE_MS = 120_000;
const DEFAULT_APPROVAL_TTL_MS = 15 * 60_000;

export interface ControlPlaneOptions {
  allowedRoots: string[];
  maxConcurrentRuns?: number;
  now?: () => number;
  approvalTtlMs?: number;
  lockLeaseMs?: number;
  autoStartTimer?: boolean;
}

export interface SubmitTaskInput {
  projectId: string;
  title: string;
  description: string;
  acceptance?: string;
  acceptanceKind?: AcceptanceKind;
  paths?: string[];
  agentId?: string;
  agentVersion?: number;
  harnessId?: string;
  sessionId?: string;
}

export interface ForkVariantInput {
  harnessId: string;
  agentId?: string;
  agentVersion?: number;
  instruction?: string;
}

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

export function inferAcceptanceKind(paths: string[] | undefined): AcceptanceKind {
  if (paths && paths.length > 0 && paths.every((p) => DOCUMENT_EXTENSIONS.has(extname(p).toLowerCase()))) {
    return 'byte-review';
  }
  return 'evidence-review';
}

export type CapabilityGateResult =
  | { allowed: true; writeEnforcement: WriteEnforcementMode }
  | { allowed: false; denial: DenialReason; reason: string };

/**
 * Enforces `harness_capabilities` as a real fail-closed execution gate before spawning any external harness.
 * - `byte-review` requires structurally read-only ProposalAdapter OR a measured client-fenced harness (`fs_delegate=1 && direct_disk_write_bypass=0`).
 * - `evidence-review` with `agentRequireApproval` or `requireClientWriteFence` requires a measured client-fenced harness.
 * - Unmeasured external harnesses are blocked fail-closed unless `policy.allowUnmeasured=true` (evidence-review only).
 * - Measured bypassing harnesses (`fs_delegate=0` or `direct_disk_write_bypass=1`) are blocked fail-closed unless `policy.allowDirectDiskWrite=true`
 *   (evidence-review only, explicitly tagged `write_enforcement='worktree-only-unverified'`).
 */
export function evaluateCapabilityGate(input: {
  adapterKind: AdapterKind;
  acceptanceKind: AcceptanceKind;
  capabilities: MeasuredCapabilities;
  harnessPolicy: HarnessPolicy;
  agentRequireApproval: boolean;
}): CapabilityGateResult {
  const { adapterKind, acceptanceKind, capabilities: caps, harnessPolicy, agentRequireApproval } = input;
  if (adapterKind === 'proposal') {
    return { allowed: true, writeEnforcement: 'readonly-proposal' };
  }
  if (adapterKind === 'fake') {
    return {
      allowed: true,
      writeEnforcement: acceptanceKind === 'byte-review' ? 'readonly-proposal' : 'client-fenced',
    };
  }

  const label = `${caps.harnessId}@${caps.versionId} (${caps.env})`;
  const clientFenced = caps.measured && caps.fsDelegate && !caps.directDiskWriteBypass;

  if (acceptanceKind === 'byte-review') {
    if (!caps.measured) {
      return {
        allowed: false,
        denial: 'capability_unmeasured',
        reason: `Capability gate blocked byte-review on unmeasured harness ${label}: run Experiment A probe or use ProposalAdapter.`,
      };
    }
    if (!clientFenced) {
      return {
        allowed: false,
        denial: 'capability_gate_blocked',
        reason: `Capability gate blocked byte-review on ${label}: requires fs_delegate=1 and direct_disk_write_bypass=0 (got fs_delegate=${caps.fsDelegate ? 1 : 0}, direct_disk_write_bypass=${caps.directDiskWriteBypass ? 1 : 0}). Route to ProposalAdapter instead.`,
      };
    }
    return { allowed: true, writeEnforcement: 'readonly-proposal' };
  }

  if (agentRequireApproval || harnessPolicy.requireClientWriteFence === true) {
    if (!caps.measured) {
      return {
        allowed: false,
        denial: 'capability_unmeasured',
        reason: `Capability gate blocked fenced execution on unmeasured harness ${label}: requireApproval/requireClientWriteFence demands measured fs_delegate=1 and direct_disk_write_bypass=0.`,
      };
    }
    if (!clientFenced) {
      return {
        allowed: false,
        denial: 'capability_gate_blocked',
        reason: `Capability gate blocked fenced execution on ${label}: direct disk writes bypass client approval (fs_delegate=${caps.fsDelegate ? 1 : 0}, direct_disk_write_bypass=${caps.directDiskWriteBypass ? 1 : 0}).`,
      };
    }
    return { allowed: true, writeEnforcement: 'client-fenced' };
  }

  if (!caps.measured) {
    if (harnessPolicy.allowUnmeasured === true) {
      return { allowed: true, writeEnforcement: 'worktree-only-unverified' };
    }
    return {
      allowed: false,
      denial: 'capability_unmeasured',
      reason: `Capability gate blocked unmeasured external harness ${label}: record harness_capabilities via Experiment A first (or explicitly set policy.allowUnmeasured=true for worktree-only execution).`,
    };
  }

  if (clientFenced) {
    return { allowed: true, writeEnforcement: 'client-fenced' };
  }

  if (harnessPolicy.allowDirectDiskWrite === true) {
    return { allowed: true, writeEnforcement: 'worktree-only-unverified' };
  }

  return {
    allowed: false,
    denial: 'capability_gate_blocked',
    reason: `Capability gate blocked ${label}: harness bypasses client write fencing (fs_delegate=${caps.fsDelegate ? 1 : 0}, direct_disk_write_bypass=${caps.directDiskWriteBypass ? 1 : 0}). Explicitly set policy.allowDirectDiskWrite=true to acknowledge worktree-only isolation without per-write client fencing.`,
  };
}

/**
 * Checks whether runs in an experiment group share one uniform token accounting source.
 * Cross-source comparisons (e.g. `provider-usage` vs `context-delta` or `mixed`) are marked non-comparable.
 */
export function evaluateTokenComparison(
  runs: ReadonlyArray<{ token_source: TokenUsageSource | null }>,
): { comparable: boolean; source: 'provider-usage' | 'context-delta' | null; sources: TokenUsageSource[] } {
  const sources = [...new Set(runs.map((r) => r.token_source).filter((s): s is TokenUsageSource => s !== null))];
  if (sources.length === 1 && sources[0] !== 'mixed') {
    return { comparable: true, source: sources[0]!, sources };
  }
  return { comparable: false, source: null, sources };
}

export class ControlPlane {
  readonly projects: ProjectRegistry;
  readonly harnesses: HarnessRegistry;
  readonly agents: AgentRegistry;
  readonly locks: ResourceLockManager;
  readonly events: EventLedger;
  readonly audit: SecurityAudit;
  readonly ledger: GitLedger;
  readonly scheduler: CronScheduler;
  readonly policy: SchedulingPolicy;
  readonly evals: EvalBenchService;

  private readonly now: () => number;
  private readonly maxConcurrentRuns: number;
  private readonly approvalTtlMs: number;
  private readonly lockLeaseMs: number;
  private readonly allowedRoots: string[];
  private readonly executions = new Map<string, ActiveExecution>();
  private readonly toolGates = new Map<string, PendingToolGate>();
  private readonly resumeQueue: Array<{ resolve: () => void; groupId: string | null }> = [];
  private readonly probingHarnesses = new Set<string>();
  private stopping = false;
  private timer?: NodeJS.Timeout;

  constructor(
    readonly storage: StorageDatabase,
    readonly adapters: RuntimeAdapterRegistry,
    options: ControlPlaneOptions,
  ) {
    this.now = options.now ?? Date.now;
    this.allowedRoots = options.allowedRoots;
    this.maxConcurrentRuns = options.maxConcurrentRuns ?? 3;
    if (!Number.isInteger(this.maxConcurrentRuns) || this.maxConcurrentRuns < 1 || this.maxConcurrentRuns > 16) {
      throw new CoreError(422, 'maxConcurrentRuns must be an integer between 1 and 16');
    }
    this.approvalTtlMs = options.approvalTtlMs ?? DEFAULT_APPROVAL_TTL_MS;
    this.lockLeaseMs = options.lockLeaseMs ?? DEFAULT_LOCK_LEASE_MS;

    this.projects = new ProjectRegistry(storage, this.now);
    this.harnesses = new HarnessRegistry(storage, this.now);
    this.agents = new AgentRegistry(storage, this.now);
    this.locks = new ResourceLockManager(storage, this.now);
    this.events = new EventLedger(storage, this.now);
    this.audit = new SecurityAudit(storage, this.now);
    this.ledger = new GitLedger();
    this.policy = new SchedulingPolicy(storage);
    this.scheduler = new CronScheduler(
      storage,
      (template: ScheduleTaskTemplate, key: string) => this.enqueueTaskSync(template, key, template.projectId).taskId,
      this.now,
    );
    this.evals = new EvalBenchService(this, this.now);

    reconcileOnBoot(this.storage, this.locks, this.events, this.now);
    if (options.autoStartTimer) this.start();
  }

  start(): void {
    if (this.timer) return;
    this.tick(true);
    this.timer = setInterval(() => {
      try {
        this.tick(false);
      } catch {
        // Never crash background loop
      }
    }, 1000);
    this.timer.unref();
  }

  tick(restarting = false): void {
    if (this.stopping) return;
    this.expireApprovals();
    this.scheduler.tick(restarting);
    this.locks.gcFreeLocks();
    this.kick();
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    for (const gate of this.toolGates.values()) {
      gate.resolve('deny');
    }
    this.toolGates.clear();
    for (const exec of this.executions.values()) {
      exec.abort.abort(new Error('ControlPlane shutting down'));
    }
    await Promise.allSettled([...this.executions.values()].map((e) => e.done));
  }

  async registerProject(inputPath: string, name?: string) {
    const auth = await authorizeRepo(inputPath, this.allowedRoots, this.storage.directory);
    const project = this.projects.register(auth.root, name ?? auth.defaultName);
    this.events.emit({ type: 'project.registered', projectId: project.id, payload: { name: project.name } });
    return project;
  }

  async submitTask(input: SubmitTaskInput, idempotencyKey: string): Promise<{ taskId: string; runId: string; sessionId: string }> {
    const project = this.projects.get(input.projectId);
    const headSha = await this.ledger.headSha(project.workspace_root);
    const result = this.enqueueTaskWithBase(input, idempotencyKey, headSha);
    this.kick();
    return result;
  }

  private enqueueTaskSync(input: SubmitTaskInput, idempotencyKey: string, projectId: string): { taskId: string; runId: string; sessionId: string } {
    const project = this.projects.get(projectId);
    // For synchronous scheduler firings, use the latest recorded task approval_base or throw if uninitialized.
    const latest = this.storage.db
      .prepare('SELECT approval_base FROM tasks WHERE project_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(project.id) as { approval_base: string } | undefined;
    if (!latest) {
      throw new CoreError(409, 'Project requires an initial synced base commit before scheduled firing');
    }
    return this.enqueueTaskWithBase(input, idempotencyKey, latest.approval_base);
  }

  private enqueueTaskWithBase(
    input: SubmitTaskInput,
    idempotencyKey: string,
    baseSha: string,
  ): { taskId: string; runId: string; sessionId: string } {
    const acceptanceKind = input.acceptanceKind ?? inferAcceptanceKind(input.paths);
    const scopedPaths = validateScopedPaths(input.paths ?? [], acceptanceKind === 'evidence-review');
    const fingerprint = canonicalDigest({ ...input, acceptanceKind, paths: scopedPaths });

    return this.storage.transaction(() => {
      const existing = this.storage.db
        .prepare('SELECT fingerprint, target_id FROM idempotency_keys WHERE request_key = ?')
        .get(idempotencyKey) as { fingerprint: string; target_id: string } | undefined;
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          throw new CoreError(409, 'Idempotency-Key already used with different payload');
        }
        const run = this.storage.db
          .prepare('SELECT id, session_id FROM task_runs WHERE task_id = ? ORDER BY attempt_no ASC LIMIT 1')
          .get(existing.target_id) as { id: string; session_id: string };
        return { taskId: existing.target_id, runId: run.id, sessionId: run.session_id };
      }

      const project = this.projects.get(input.projectId);
      const agent = input.agentId
        ? input.agentVersion !== undefined
          ? this.agents.select(input.agentId, input.agentVersion, project.id)
          : this.agents.current(input.agentId)
        : undefined;
      if (agent) {
        if (agent.projectId !== project.id) throw new CoreError(422, 'Agent belongs to another project', 'agent_scope');
        if (!agent.enabled) throw new CoreError(409, 'Agent is disabled', 'agent_scope');
      }

      // Routing policy: explicit task harness override wins over Agent default binding!
      const resolvedHarnessId = input.harnessId ?? agent?.defaultHarnessId;
      if (!resolvedHarnessId) {
        throw new CoreError(422, 'Either harnessId or an agent with defaultHarnessId must be provided', 'harness_scope');
      }
      const harness = this.harnesses.current(resolvedHarnessId);
      if (!harness.enabled) {
        throw new CoreError(409, `Harness is disabled: ${harness.harnessId}`, 'harness_scope');
      }
      this.adapters.get(harness.adapterKind); // Ensure adapter kind is registered

      const ts = this.now();
      let sessionId = input.sessionId;
      if (sessionId) {
        const sess = this.storage.db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) as SessionRow | undefined;
        if (!sess || sess.project_id !== project.id || sess.status !== 'open') {
          throw new CoreError(422, 'Session invalid or belongs to another project', 'session_scope');
        }
      } else {
        sessionId = randomUUID();
        const worktreePath = this.worktreePathForSession(sessionId);
        this.storage.db.prepare(`
          INSERT INTO sessions (id, project_id, harness_id, agent_id, agent_version, worktree_path, native_session_id, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, NULL, 'open', ?)
        `).run(sessionId, project.id, harness.harnessId, agent?.id ?? null, agent?.version ?? null, worktreePath, ts);
      }

      const taskId = randomUUID();
      this.storage.db.prepare(`
        INSERT INTO tasks (id, project_id, session_id, title, description, acceptance, acceptance_kind, approval_base, state, version, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 1, ?)
      `).run(
        taskId,
        project.id,
        sessionId,
        input.title.trim(),
        input.description.trim(),
        (input.acceptance ?? '').trim(),
        acceptanceKind,
        baseSha,
        ts,
      );

      this.storage.db.prepare('INSERT INTO task_scope (task_id, paths_json) VALUES (?, ?)').run(
        taskId,
        JSON.stringify(scopedPaths),
      );

      const runId = randomUUID();
      this.storage.db.prepare(`
        INSERT INTO task_runs (
          id, project_id, task_id, session_id, attempt_no, run_base,
          parent_run_id, fork_from_tree, experiment_group_id,
          harness_id, harness_version, harness_bin_version,
          state, instruction, stop_requested, created_at
        ) VALUES (?, ?, ?, ?, 1, ?, NULL, NULL, NULL, ?, ?, 'pending-probe', 'queued', ?, 0, ?)
      `).run(
        runId,
        project.id,
        taskId,
        sessionId,
        baseSha,
        harness.harnessId,
        harness.version,
        input.description.trim(),
        ts,
      );

      this.storage.db.prepare(
        'INSERT INTO idempotency_keys (request_key, fingerprint, target_id, created_at) VALUES (?, ?, ?, ?)',
      ).run(idempotencyKey, fingerprint, taskId, ts);

      this.events.emit({
        type: 'task.created',
        projectId: project.id,
        taskId,
        runId,
        payload: { acceptanceKind, harnessId: harness.harnessId, harnessVersion: harness.version },
      });

      return { taskId, runId, sessionId };
    });
  }

  /**
   * Internal transaction helper used by EvalBenchService to enqueue one benchmark case across N variants
   * on a single frozen `baseSha`, sharing one `experiment_group` when `variants.length >= 2`.
   */
  enqueueEvalCaseRunsTx(input: {
    projectId: string;
    baseSha: string;
    title: string;
    description: string;
    acceptance: string;
    acceptanceKind: AcceptanceKind;
    paths: string[];
    variants: EvalVariantSpec[];
    maxSlots: number;
    createdBy: string;
  }): { taskId: string; experimentGroupId: string | null; runIds: string[] } {
    const ts = this.now();
    const taskId = randomUUID();
    const scopedPaths = validateScopedPaths(input.paths, input.acceptanceKind === 'evidence-review');
    const firstSessionId = randomUUID();
    const firstVariant = input.variants[0]!;
    const firstAgent = firstVariant.agentId
      ? firstVariant.agentVersion !== undefined
        ? this.agents.select(firstVariant.agentId, firstVariant.agentVersion, input.projectId)
        : this.agents.current(firstVariant.agentId)
      : undefined;

    this.storage.db.prepare(`
      INSERT INTO sessions (id, project_id, harness_id, agent_id, agent_version, worktree_path, native_session_id, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, NULL, 'open', ?)
    `).run(
      firstSessionId,
      input.projectId,
      firstVariant.harnessId,
      firstAgent?.id ?? null,
      firstAgent?.version ?? null,
      this.worktreePathForSession(firstSessionId),
      ts,
    );

    this.storage.db.prepare(`
      INSERT INTO tasks (id, project_id, session_id, title, description, acceptance, acceptance_kind, approval_base, state, version, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', 1, ?)
    `).run(
      taskId,
      input.projectId,
      firstSessionId,
      input.title.trim(),
      input.description.trim(),
      input.acceptance.trim(),
      input.acceptanceKind,
      input.baseSha,
      ts,
    );
    this.storage.db.prepare('INSERT INTO task_scope (task_id, paths_json) VALUES (?, ?)').run(
      taskId,
      JSON.stringify(scopedPaths),
    );

    let experimentGroupId: string | null = null;
    if (input.variants.length >= 2) {
      experimentGroupId = randomUUID();
      this.storage.db.prepare(`
        INSERT INTO experiment_groups (id, task_id, base_sha, max_slots, created_by, created_at, winning_run_id, decided_at)
        VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)
      `).run(experimentGroupId, taskId, input.baseSha, Math.max(1, Math.min(2, input.maxSlots)), input.createdBy, ts);
    }

    const runIds: string[] = [];
    for (let i = 0; i < input.variants.length; i += 1) {
      const variant = input.variants[i]!;
      const harness = this.harnesses.current(variant.harnessId);
      const agent = variant.agentId
        ? variant.agentVersion !== undefined
          ? this.agents.select(variant.agentId, variant.agentVersion, input.projectId)
          : this.agents.current(variant.agentId)
        : undefined;

      const sessionId = i === 0 ? firstSessionId : randomUUID();
      if (i > 0) {
        this.storage.db.prepare(`
          INSERT INTO sessions (id, project_id, harness_id, agent_id, agent_version, worktree_path, native_session_id, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, NULL, 'open', ?)
        `).run(
          sessionId,
          input.projectId,
          harness.harnessId,
          agent?.id ?? null,
          agent?.version ?? null,
          this.worktreePathForSession(sessionId),
          ts,
        );
      }

      const runId = randomUUID();
      this.storage.db.prepare(`
        INSERT INTO task_runs (
          id, project_id, task_id, session_id, attempt_no, run_base,
          parent_run_id, fork_from_tree, experiment_group_id,
          harness_id, harness_version, harness_bin_version,
          state, instruction, stop_requested, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, 'pending-probe', 'queued', ?, 0, ?)
      `).run(
        runId,
        input.projectId,
        taskId,
        sessionId,
        i + 1,
        input.baseSha,
        experimentGroupId,
        harness.harnessId,
        harness.version,
        input.description.trim(),
        ts,
      );
      runIds.push(runId);
    }

    return { taskId, experimentGroupId, runIds };
  }

  /**
   * Creates an Experiment Group (Fork-Run) launching N parallel variants sharing one base_sha
   * and bounded by `maxSlots` (default 1, max 2) so normal tasks are never starved.
   */
  async createExperimentGroup(
    taskId: string,
    variants: ForkVariantInput[],
    createdBy: string,
    maxSlots = 1,
  ): Promise<{ groupId: string; runIds: string[] }> {
    if (variants.length < 2 || variants.length > 8) {
      throw new CoreError(422, 'Experiment group requires between 2 and 8 variants');
    }
    const task = this.getTask(taskId);
    const project = this.projects.get(task.project_id);
    const baseSha = await this.ledger.headSha(project.workspace_root);
    await this.ledger.assertBaseLineage(project.workspace_root, task.acceptance_kind, task.approval_base, baseSha);

    const created = this.storage.transaction(() => {
      const ts = this.now();
      const groupId = randomUUID();
      this.storage.db.prepare(`
        INSERT INTO experiment_groups (id, task_id, base_sha, max_slots, created_by, created_at, winning_run_id, decided_at)
        VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)
      `).run(groupId, task.id, baseSha, Math.max(1, Math.min(2, maxSlots)), createdBy, ts);

      const maxAttemptRow = this.storage.db
        .prepare('SELECT COALESCE(MAX(attempt_no), 0) AS m FROM task_runs WHERE task_id = ?')
        .get(task.id) as { m: number };
      let attempt = Number(maxAttemptRow.m);
      const runIds: string[] = [];

      for (const variant of variants) {
        const harness = this.harnesses.current(variant.harnessId);
        if (!harness.enabled) throw new CoreError(409, `Harness disabled: ${variant.harnessId}`, 'harness_scope');
        const agent = variant.agentId
          ? variant.agentVersion !== undefined
            ? this.agents.select(variant.agentId, variant.agentVersion, project.id)
            : this.agents.current(variant.agentId)
          : undefined;

        const sessionId = randomUUID();
        const worktreePath = this.worktreePathForSession(sessionId);
        this.storage.db.prepare(`
          INSERT INTO sessions (id, project_id, harness_id, agent_id, agent_version, worktree_path, native_session_id, status, created_at)
          VALUES (?, ?, ?, ?, ?, ?, NULL, 'open', ?)
        `).run(sessionId, project.id, harness.harnessId, agent?.id ?? null, agent?.version ?? null, worktreePath, ts);

        attempt += 1;
        const runId = randomUUID();
        this.storage.db.prepare(`
          INSERT INTO task_runs (
            id, project_id, task_id, session_id, attempt_no, run_base,
            parent_run_id, fork_from_tree, experiment_group_id,
            harness_id, harness_version, harness_bin_version,
            state, instruction, stop_requested, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, 'pending-probe', 'queued', ?, 0, ?)
        `).run(
          runId,
          project.id,
          task.id,
          sessionId,
          attempt,
          baseSha,
          groupId,
          harness.harnessId,
          harness.version,
          (variant.instruction ?? task.description).trim(),
          ts,
        );
        runIds.push(runId);
      }

      this.storage.db.prepare("UPDATE tasks SET state = 'queued', version = version + 1 WHERE id = ?").run(task.id);
      this.events.emit({
        type: 'experiment.created',
        projectId: project.id,
        taskId: task.id,
        payload: { groupId, runIds, maxSlots },
      });

      return { groupId, runIds };
    });

    this.kick();
    return created;
  }

  /**
   * Time-Travel Fork (C4) / L2 Continuation:
   * Creates a new session worktree replayed to a prior checkpoint tree_sha, verifies ancestor lineage
   * against tasks.approval_base, sets run_base = ckptCommitSha, and queues the new Run.
   */
  async forkFromCheckpoint(
    sourceRunId: string,
    options: { harnessId?: string; instruction?: string; ckptSeq?: number } = {},
  ): Promise<{ runId: string; sessionId: string; runBase: string; treeSha: string }> {
    const sourceRun = this.getRun(sourceRunId);
    const task = this.getTask(sourceRun.task_id);
    const project = this.projects.get(task.project_id);

    const ckptRow = options.ckptSeq !== undefined
      ? (this.storage.db.prepare(
          "SELECT * FROM task_run_events WHERE run_id = ? AND kind = 'checkpoint' AND seq = ?",
        ).get(sourceRunId, options.ckptSeq) as TaskRunEventRow | undefined)
      : (this.storage.db.prepare(
          "SELECT * FROM task_run_events WHERE run_id = ? AND kind = 'checkpoint' ORDER BY seq DESC LIMIT 1",
        ).get(sourceRunId) as TaskRunEventRow | undefined);

    if (!ckptRow || !ckptRow.tree_sha || !ckptRow.payload_json) {
      throw new CoreError(404, `No checkpoint found for run ${sourceRunId}`);
    }
    const ckptPayload = JSON.parse(ckptRow.payload_json) as { ckptCommitSha?: string; refName?: string };
    const ckptCommitSha = ckptPayload.ckptCommitSha;
    if (!ckptCommitSha) {
      throw new CoreError(500, 'Checkpoint event missing ckptCommitSha');
    }

    // Verify lineage: Agentic verifies approval_base is ancestor of ckptCommitSha; Proposal rejects if drifted!
    await this.ledger.assertBaseLineage(
      project.workspace_root,
      task.acceptance_kind,
      task.approval_base,
      ckptCommitSha,
    );

    const harnessId = options.harnessId ?? sourceRun.harness_id;
    const harness = this.harnesses.current(harnessId);
    if (!harness.enabled) throw new CoreError(409, `Harness disabled: ${harnessId}`, 'harness_scope');

    const newSessionId = randomUUID();
    const newWorktreePath = this.worktreePathForSession(newSessionId);
    await this.ledger.ensureWorktree(project.workspace_root, newWorktreePath, sourceRun.run_base);
    const runBase = await this.ledger.replayTreeToWorktree(newWorktreePath, ckptCommitSha, ckptRow.tree_sha);

    const summary = buildDeterministicRunSummary(this.storage, sourceRunId);
    const instruction = options.instruction
      ? `${summary.continuationPrompt}\n\n# Additional User Direction\n${options.instruction}`
      : summary.continuationPrompt;

    const created = this.storage.transaction(() => {
      const ts = this.now();
      const sourceSession = this.storage.db
        .prepare('SELECT agent_id, agent_version FROM sessions WHERE id = ?')
        .get(sourceRun.session_id) as { agent_id: string | null; agent_version: number | null };

      this.storage.db.prepare(`
        INSERT INTO sessions (id, project_id, harness_id, agent_id, agent_version, worktree_path, native_session_id, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, NULL, 'open', ?)
      `).run(
        newSessionId,
        project.id,
        harness.harnessId,
        sourceSession.agent_id,
        sourceSession.agent_version,
        newWorktreePath,
        ts,
      );

      const attemptRow = this.storage.db
        .prepare('SELECT COALESCE(MAX(attempt_no), 0) AS m FROM task_runs WHERE task_id = ?')
        .get(task.id) as { m: number };
      const runId = randomUUID();
      this.storage.db.prepare(`
        INSERT INTO task_runs (
          id, project_id, task_id, session_id, attempt_no, run_base,
          parent_run_id, fork_from_tree, experiment_group_id,
          harness_id, harness_version, harness_bin_version,
          state, instruction, stop_requested, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, 'pending-probe', 'queued', ?, 0, ?)
      `).run(
        runId,
        project.id,
        task.id,
        newSessionId,
        Number(attemptRow.m) + 1,
        runBase,
        sourceRunId,
        ckptRow.tree_sha,
        harness.harnessId,
        harness.version,
        instruction,
        ts,
      );

      this.storage.db.prepare("UPDATE tasks SET state = 'queued', version = version + 1 WHERE id = ?").run(task.id);
      this.events.emit({
        type: 'run.forked',
        projectId: project.id,
        taskId: task.id,
        runId,
        payload: { sourceRunId, ckptCommitSha, treeSha: ckptRow.tree_sha, harnessId: harness.harnessId },
      });

      return { runId, sessionId: newSessionId, runBase, treeSha: ckptRow.tree_sha! };
    });

    this.kick();
    return created;
  }

  /**
   * Two-tier recovery for an interrupted run:
   * - L1: If harness_capabilities.session_load === 1 (for current env) and native_session_id exists, resume in-place.
   * - L2: Otherwise replay latest checkpoint tree into a fresh worktree + deterministic summary.
   */
  async resumeInterruptedRun(runId: string, extraInstruction?: string): Promise<{ level: 'L1' | 'L2'; newRunId: string }> {
    const run = this.getRun(runId);
    if (run.state !== 'interrupted') {
      throw new CoreError(409, `Run ${runId} is in state ${run.state}, not interrupted`);
    }
    const session = this.storage.db.prepare('SELECT * FROM sessions WHERE id = ?').get(run.session_id) as unknown as SessionRow;
    const caps = this.harnesses.lookupCapabilities(run.harness_id, run.harness_bin_version, currentEnvPlatform());

    if (caps.sessionLoad && session.native_session_id) {
      // L1: in-place native session/load continuation
      const newRunId = this.storage.transaction(() => {
        const ts = this.now();
        const attemptRow = this.storage.db
          .prepare('SELECT COALESCE(MAX(attempt_no), 0) AS m FROM task_runs WHERE task_id = ?')
          .get(run.task_id) as { m: number };
        const id = randomUUID();
        const harness = this.harnesses.revision(run.harness_id, run.harness_version);
        this.storage.db.prepare(`
          INSERT INTO task_runs (
            id, project_id, task_id, session_id, attempt_no, run_base,
            parent_run_id, fork_from_tree, experiment_group_id,
            harness_id, harness_version, harness_bin_version,
            state, instruction, stop_requested, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 'queued', ?, 0, ?)
        `).run(
          id,
          run.project_id,
          run.task_id,
          run.session_id,
          Number(attemptRow.m) + 1,
          run.run_base,
          run.id,
          run.experiment_group_id,
          harness.harnessId,
          harness.version,
          run.harness_bin_version,
          extraInstruction ?? 'Resume interrupted session and finish remaining work.',
          ts,
        );
        this.storage.db.prepare("UPDATE tasks SET state = 'queued', version = version + 1 WHERE id = ?").run(run.task_id);
        return id;
      });
      this.kick();
      return { level: 'L1', newRunId };
    }

    // L2: replay latest checkpoint tree + deterministic summary
    const forked = await this.forkFromCheckpoint(runId, { instruction: extraInstruction });
    return { level: 'L2', newRunId: forked.runId };
  }

  decideApproval(
    approvalId: string,
    expectedDigest: string,
    decision: 'approve' | 'reject',
    decidedBy: string,
    feedbackTag?: string,
  ): ApprovalRow {
    this.expireApprovals();
    const updated = this.storage.transaction(() => {
      const approval = this.storage.db
        .prepare('SELECT * FROM approvals WHERE id = ?')
        .get(approvalId) as ApprovalRow | undefined;
      if (!approval) throw new CoreError(404, `Approval not found: ${approvalId}`, 'approval_scope');
      const ts = this.now();
      if (approval.state !== 'pending' || approval.subject_digest !== expectedDigest || approval.expires_at <= ts) {
        this.audit.denied('cli', 'decide_approval', 'approval_scope', { runId: approval.run_id });
        throw new CoreError(409, 'Approval already decided, expired, or digest mismatch', 'approval_scope');
      }

      const nextState = approval.kind === 'tool_call'
        ? decision === 'approve' ? 'consumed' : 'rejected'
        : decision === 'approve' ? 'approved' : 'rejected';

      const res = this.storage.db.prepare(`
        UPDATE approvals
        SET state = ?, decided_at = ?, decided_by = ?, feedback_tag = ?
        WHERE id = ? AND state = 'pending' AND subject_digest = ? AND expires_at > ?
      `).run(nextState, ts, decidedBy, feedbackTag ?? null, approvalId, expectedDigest, ts);

      if (Number(res.changes) !== 1) {
        throw new CoreError(409, 'Approval could not be atomically decided', 'approval_scope');
      }

      const run = this.getRun(approval.run_id);
      this.events.emit({
        type: `approval.${decision === 'approve' ? 'approved' : 'rejected'}`,
        projectId: run.project_id,
        taskId: run.task_id,
        runId: run.id,
        payload: { approvalId, kind: approval.kind, feedbackTag: feedbackTag ?? null },
      });

      if (decision === 'reject' && approval.kind === 'proposal_write') {
        this.storage.db.prepare(
          "UPDATE task_runs SET state = 'cancelled', ended_at = ?, error = 'Proposal write rejected' WHERE id = ?",
        ).run(ts, run.id);
        this.storage.db.prepare(
          "UPDATE tasks SET state = 'cancelled', version = version + 1 WHERE id = ?",
        ).run(run.task_id);
        this.locks.releaseAllForRun(run.id);
      }

      return this.storage.db.prepare('SELECT * FROM approvals WHERE id = ?').get(approvalId) as unknown as ApprovalRow;
    });

    const gate = this.toolGates.get(approvalId);
    if (gate) {
      this.toolGates.delete(approvalId);
      gate.resolve(decision === 'approve' ? 'allow' : 'deny');
    }

    this.kick();
    return updated;
  }

  acceptDelivery(
    taskId: string,
    runId: string,
    decidedBy: string,
    feedbackTag?: string,
  ): { taskId: string; runId: string; experimentGroupId: string | null } {
    return this.storage.transaction(() => {
      const task = this.getTask(taskId);
      const run = this.getRun(runId);
      if (run.task_id !== task.id) {
        throw new CoreError(422, 'Run does not belong to specified task', 'approval_scope');
      }
      if (run.state !== 'succeeded') {
        throw new CoreError(409, `Cannot accept run in state: ${run.state}`, 'approval_scope');
      }
      const ts = this.now();
      const digest = canonicalDigest({ taskId, runId, treeSha: run.result_tree_sha, runBase: run.run_base });
      const approvalId = randomUUID();

      this.storage.db.prepare(`
        INSERT INTO approvals (
          id, run_id, kind, seq, subject_digest, approval_base, proposal_json,
          effect_class, state, expires_at, decided_at, decided_by, feedback_tag
        ) VALUES (?, ?, 'delivery_accept', 1, ?, ?, NULL, 'in-worktree', 'consumed', ?, ?, ?, ?)
      `).run(approvalId, run.id, digest, task.approval_base, ts + this.approvalTtlMs, ts, decidedBy, feedbackTag ?? null);

      if (run.experiment_group_id) {
        this.storage.db.prepare(`
          UPDATE experiment_groups
          SET winning_run_id = ?, decided_at = ?
          WHERE id = ?
            AND EXISTS (SELECT 1 FROM task_runs WHERE id = ? AND experiment_group_id = ?)
        `).run(run.id, ts, run.experiment_group_id, run.id, run.experiment_group_id);

        this.events.emit({
          type: 'experiment.decided',
          projectId: task.project_id,
          taskId: task.id,
          runId: run.id,
          payload: { experimentGroupId: run.experiment_group_id, winningRunId: run.id },
        });
      }

      this.storage.db.prepare(
        "UPDATE tasks SET state = 'completed', version = version + 1 WHERE id = ?",
      ).run(task.id);

      this.events.emit({
        type: 'task.completed',
        projectId: task.project_id,
        taskId: task.id,
        runId: run.id,
        payload: { decidedBy, feedbackTag: feedbackTag ?? null },
      });

      return { taskId: task.id, runId: run.id, experimentGroupId: run.experiment_group_id };
    });
  }

  async getRunDiff(runId: string): Promise<{
    runId: string;
    runBase: string;
    treeSha: string | null;
    diff: string;
    changedFiles: string[];
    ignoredTouched: string[];
    evidenceSummary: { clientExecuted: number; agentClaimed: number };
    writeEnforcement: WriteEnforcementMode | null;
    tokenSource: TokenUsageSource | null;
  }> {
    const run = this.getRun(runId);
    const project = this.projects.get(run.project_id);
    const diff = run.result_tree_sha
      ? await this.ledger.diffFromRunBase(project.workspace_root, run.run_base, run.result_tree_sha)
      : '';
    const changedFiles = run.result_tree_sha
      ? await this.ledger.listChangedFiles(project.workspace_root, run.run_base, run.result_tree_sha)
      : [];

    const events = this.storage.db
      .prepare('SELECT evidence_source, ignored_touched_json FROM task_run_events WHERE run_id = ?')
      .all(runId) as Array<{ evidence_source: EvidenceSource; ignored_touched_json: string | null }>;

    const ignoredSet = new Set<string>();
    let clientExecuted = 0;
    let agentClaimed = 0;
    for (const ev of events) {
      if (ev.evidence_source === 'client-executed') clientExecuted += 1;
      else agentClaimed += 1;
      if (ev.ignored_touched_json) {
        for (const p of JSON.parse(ev.ignored_touched_json) as string[]) ignoredSet.add(p);
      }
    }

    return {
      runId: run.id,
      runBase: run.run_base,
      treeSha: run.result_tree_sha,
      diff,
      changedFiles,
      ignoredTouched: [...ignoredSet].sort(),
      evidenceSummary: { clientExecuted, agentClaimed },
      writeEnforcement: run.write_enforcement,
      tokenSource: run.token_source,
    };
  }

  async exportRunPatch(runId: string): Promise<{
    filename: string;
    runBase: string;
    treeSha: string;
    patch: string;
    changedFiles: string[];
    ignoredTouched: string[];
  }> {
    const run = this.getRun(runId);
    if (run.state !== 'succeeded' || !run.result_tree_sha) {
      throw new CoreError(409, `Run ${runId} has no exportable succeeded snapshot`);
    }
    const detail = await this.getRunDiff(runId);
    if (!detail.diff) {
      throw new CoreError(404, `Run ${runId} produced no file diff`);
    }
    return {
      filename: `agentos-${run.id}.patch`,
      runBase: run.run_base,
      treeSha: run.result_tree_sha,
      patch: detail.diff,
      changedFiles: detail.changedFiles,
      ignoredTouched: detail.ignoredTouched,
    };
  }

  async applyRunToBranch(
    runId: string,
    options: { branchName?: string; autoAccept?: boolean; decidedBy?: string } = {},
  ): Promise<{
    runId: string;
    taskId: string;
    branchName: string;
    refName: string;
    commitSha: string;
    baseSha: string;
    treeSha: string;
  }> {
    const run = this.getRun(runId);
    if (run.state !== 'succeeded' || !run.result_tree_sha) {
      throw new CoreError(409, `Run ${runId} must succeed with a tree snapshot before applying to a branch`);
    }
    let task = this.getTask(run.task_id);
    if (task.state !== 'completed') {
      if (options.autoAccept && task.state === 'review_required') {
        this.acceptDelivery(task.id, run.id, options.decidedBy ?? 'owner');
        task = this.getTask(run.task_id);
      } else {
        throw new CoreError(409, 'Delivery must be accepted before applying to a source repository branch', 'approval_scope');
      }
    }

    const project = this.projects.get(task.project_id);
    const branchName = options.branchName ?? `agentos/${task.id.slice(0, 8)}-${run.id.slice(0, 8)}`;
    const commitMsg = `agentos: ${task.title}\n\nTask-Id: ${task.id}\nRun-Id: ${run.id}\nRun-Base: ${run.run_base}\nTree-Sha: ${run.result_tree_sha}`;

    const applied = await this.ledger.applyTreeToBranch(
      project.workspace_root,
      run.run_base,
      run.result_tree_sha,
      branchName,
      commitMsg,
    );

    this.storage.transaction(() => {
      const ts = this.now();
      this.storage.db.prepare(`
        INSERT INTO artifacts (id, task_id, run_id, kind, ref, title, created_at)
        VALUES (?, ?, ?, 'git-branch', ?, ?, ?)
      `).run(randomUUID(), task.id, run.id, applied.refName, `Branch ${applied.branchName}`, ts);
      this.events.emit({
        type: 'delivery.applied_to_branch',
        projectId: project.id,
        taskId: task.id,
        runId: run.id,
        payload: { branchName: applied.branchName, commitSha: applied.commitSha, treeSha: applied.treeSha },
      });
    });

    return { runId: run.id, taskId: task.id, ...applied };
  }

  listPendingTodos(projectId?: string) {
    // Iron Law: always JOIN tasks to return acceptance_kind alongside approval.kind
    return this.storage.db.prepare(`
      SELECT a.id, a.run_id, a.kind, a.seq, a.subject_digest, a.effect_class, a.expires_at, a.proposal_json,
             t.id AS task_id, t.project_id, t.title, t.acceptance_kind, t.state AS task_state,
             p.name AS project_name
      FROM approvals a
      JOIN task_runs r ON r.id = a.run_id
      JOIN tasks t ON t.id = r.task_id
      JOIN projects p ON p.id = t.project_id
      WHERE a.state = 'pending' AND a.expires_at > ?
        AND (? IS NULL OR t.project_id = ?)
      ORDER BY a.expires_at ASC, a.id ASC
    `).all(this.now(), projectId ?? null, projectId ?? null);
  }

  listTasks(projectId?: string) {
    return this.storage.db.prepare(`
      SELECT t.id, t.project_id, p.name AS project_name, t.title, t.state, t.acceptance_kind,
             t.approval_base, t.version, t.created_at,
             r.id AS latest_run_id, r.state AS latest_run_state, r.harness_id, r.harness_version,
             r.duration_ms, r.token_in, r.token_out, r.token_source, r.cost_micro_usd,
             r.write_enforcement, r.result_tree_sha,
             (SELECT COUNT(*) FROM task_runs tr WHERE tr.task_id = t.id) AS run_count,
             (SELECT COUNT(*) FROM experiment_groups eg WHERE eg.task_id = t.id) AS experiment_count
      FROM tasks t
      JOIN projects p ON p.id = t.project_id
      LEFT JOIN task_runs r ON r.id = (
        SELECT id FROM task_runs WHERE task_id = t.id ORDER BY attempt_no DESC LIMIT 1
      )
      WHERE (? IS NULL OR t.project_id = ?)
      ORDER BY
        CASE t.state
          WHEN 'waiting_approval' THEN 0
          WHEN 'review_required' THEN 0
          WHEN 'blocked' THEN 0
          WHEN 'running' THEN 1
          WHEN 'queued' THEN 1
          ELSE 2
        END,
        t.created_at DESC, t.id DESC
      LIMIT 150
    `).all(projectId ?? null, projectId ?? null);
  }

  getTaskDetail(taskId: string) {
    const task = this.getTask(taskId);
    const project = this.projects.get(task.project_id);
    const scopeRow = this.storage.db
      .prepare('SELECT paths_json FROM task_scope WHERE task_id = ?')
      .get(task.id) as { paths_json: string } | undefined;
    const scopePaths = scopeRow ? (JSON.parse(scopeRow.paths_json) as string[]) : [];
    const runs = this.storage.db
      .prepare('SELECT * FROM task_runs WHERE task_id = ? ORDER BY attempt_no DESC')
      .all(task.id) as unknown as TaskRunRow[];
    const approvals = this.storage.db.prepare(`
      SELECT a.* FROM approvals a
      JOIN task_runs r ON r.id = a.run_id
      WHERE r.task_id = ?
      ORDER BY a.expires_at DESC, a.seq DESC
    `).all(task.id) as unknown as ApprovalRow[];
    const rawExperimentGroups = this.storage.db
      .prepare('SELECT * FROM experiment_groups WHERE task_id = ? ORDER BY created_at DESC')
      .all(task.id) as unknown as ExperimentGroupRow[];
    const experimentGroups = rawExperimentGroups.map((group) => {
      const groupRuns = runs.filter((r) => r.experiment_group_id === group.id);
      return {
        ...group,
        tokenComparison: evaluateTokenComparison(groupRuns),
      };
    });
    const artifacts = this.storage.db
      .prepare('SELECT * FROM artifacts WHERE task_id = ? ORDER BY created_at DESC')
      .all(task.id);
    return { task, project, scopePaths, runs, approvals, experimentGroups, artifacts };
  }

  async listProjectSkills(projectId: string) {
    const project = this.projects.get(projectId);
    return this.ledger.listRepoSkills(project.workspace_root);
  }

  async readProjectSkill(projectId: string, ref: { name: string; source: string; blobSha: string }) {
    const project = this.projects.get(projectId);
    return this.ledger.readRepoSkill(project.workspace_root, ref);
  }

  runtimeInfo() {
    return {
      env: currentEnvPlatform(),
      allowedRoots: this.allowedRoots,
      maxConcurrentRuns: this.maxConcurrentRuns,
      activeGlobalSlots: this.activeGlobalSlotCount(),
      adapters: this.adapters.listKinds(),
      dataDir: this.storage.directory,
      probingHarnesses: [...this.probingHarnesses],
    };
  }

  /**
   * Executes a real isolated capability probe against a registered Harness and records
   * measured capabilities ONLY when the probe succeeds (`report.ok === true`).
   * Enforces single-flight per harnessId so duplicate clicks cannot race.
   */
  async probeHarnessCapabilities(
    harnessId: string,
    options: { timeoutMs?: number } = {},
  ): Promise<{ report: CapabilityProbeReport; capabilities: MeasuredCapabilities | null }> {
    const harness = this.harnesses.current(harnessId);
    if (this.probingHarnesses.has(harnessId)) {
      throw new CoreError(409, `Capability probe already running for harness: ${harnessId}`, 'harness_scope');
    }
    this.probingHarnesses.add(harnessId);
    try {
      const artifactDir = this.storage.directory === ':memory:'
        ? join(tmpdir(), 'agentos-probe-artifacts')
        : join(this.storage.directory, 'probe-artifacts');
      const report = await probeHarnessRevision(harness, this.adapters, {
        artifactDir,
        timeoutMs: options.timeoutMs,
      });

      let capabilities: MeasuredCapabilities | null = null;
      if (report.ok) {
        capabilities = this.harnesses.recordCapabilities({
          harnessId: harness.harnessId,
          versionId: report.versionId,
          env: report.env,
          fsDelegate: report.fsDelegate,
          directDiskWriteBypass: report.directDiskWriteBypass,
          terminalDelegate: report.terminalDelegate,
          sessionLoad: report.sessionLoadVerified,
          sessionResume: report.sessionResumeDeclared,
          evidenceRef: report.evidenceRef,
        });
        this.events.emit({
          type: 'harness.probed',
          payload: {
            harnessId: harness.harnessId,
            versionId: report.versionId,
            env: report.env,
            fsDelegate: report.fsDelegate,
            directDiskWriteBypass: report.directDiskWriteBypass,
            sessionLoad: report.sessionLoadVerified,
            durationMs: report.durationMs,
          },
        });
      }

      return { report, capabilities };
    } finally {
      this.probingHarnesses.delete(harnessId);
    }
  }

  getTask(id: string): TaskRow {
    const row = this.storage.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
    if (!row) throw new CoreError(404, `Task not found: ${id}`);
    return row;
  }

  getRun(id: string): TaskRunRow {
    const row = this.storage.db.prepare('SELECT * FROM task_runs WHERE id = ?').get(id) as TaskRunRow | undefined;
    if (!row) throw new CoreError(404, `Run not found: ${id}`);
    return row;
  }

  listRunEvents(runId: string): TaskRunEventRow[] {
    return this.storage.db
      .prepare('SELECT * FROM task_run_events WHERE run_id = ? ORDER BY seq ASC')
      .all(runId) as unknown as TaskRunEventRow[];
  }

  getExperimentGroup(groupId: string): { group: ExperimentGroupRow; runs: TaskRunRow[] } {
    const group = this.storage.db
      .prepare('SELECT * FROM experiment_groups WHERE id = ?')
      .get(groupId) as ExperimentGroupRow | undefined;
    if (!group) throw new CoreError(404, `Experiment group not found: ${groupId}`);
    const runs = this.storage.db
      .prepare('SELECT * FROM task_runs WHERE experiment_group_id = ? ORDER BY attempt_no ASC')
      .all(groupId) as unknown as TaskRunRow[];
    return { group, runs };
  }

  /**
   * Cancels a run inside an active SQLite transaction (caller must hold `storage.transaction`):
   * - `'cancelled'`: immediately transitioned to `cancelled` in DB (queued or parked without active exec)
   * - `'aborting'`: flagged `stop_requested = 1` and awaiting post-commit `abortActiveRunHandles`
   * - `'none'`: already terminal
   */
  cancelRunInTx(runId: string, ts: number, decidedBy = 'owner:stop'): 'none' | 'cancelled' | 'aborting' {
    const run = this.getRun(runId);
    if (!['queued', 'starting', 'running', 'waiting_approval'].includes(run.state)) {
      return 'none';
    }
    const hasActiveExec = this.executions.has(runId);
    this.storage.db.prepare('UPDATE task_runs SET stop_requested = 1 WHERE id = ?').run(runId);
    if (run.state === 'queued' || (run.state === 'waiting_approval' && !hasActiveExec)) {
      this.storage.db.prepare(`
        UPDATE approvals
        SET state = 'rejected', decided_at = ?, decided_by = ?
        WHERE run_id = ? AND state IN ('pending', 'approved')
      `).run(ts, decidedBy, runId);
      this.storage.db.prepare(
        "UPDATE task_runs SET state = 'cancelled', error = COALESCE(error, 'Stopped by owner'), ended_at = ? WHERE id = ?",
      ).run(ts, runId);
      this.storage.db.prepare("UPDATE tasks SET state = 'cancelled', version = version + 1 WHERE id = ?").run(run.task_id);
      this.locks.releaseAllForRun(runId);
      return 'cancelled';
    }
    return 'aborting';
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

  stopRun(runId: string): void {
    this.storage.transaction(() => {
      this.cancelRunInTx(runId, this.now(), 'owner:stop');
    });
    this.abortActiveRunHandles([runId]);
  }

  activeGlobalSlotCount(): number {
    let count = 0;
    for (const e of this.executions.values()) {
      if (e.holdsGlobalSlot) count += 1;
    }
    return count;
  }

  async waitForIdle(timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      this.kick();
      if (this.executions.size === 0) {
        const queued = this.storage.db.prepare("SELECT 1 FROM task_runs WHERE state = 'queued' LIMIT 1").get();
        const readyProposal = this.storage.db.prepare(
          "SELECT 1 FROM approvals WHERE kind = 'proposal_write' AND state = 'approved' AND expires_at > ? LIMIT 1",
        ).get(this.now());
        if (!queued && !readyProposal) return;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('Timed out waiting for ControlPlane idle state');
  }

  expireApprovals(): number {
    const ts = this.now();
    const expiredIds: string[] = [];
    this.storage.transaction(() => {
      const rows = this.storage.db
        .prepare("SELECT * FROM approvals WHERE state IN ('pending', 'approved') AND expires_at <= ?")
        .all(ts) as unknown as ApprovalRow[];
      for (const approval of rows) {
        this.storage.db.prepare("UPDATE approvals SET state = 'expired' WHERE id = ?").run(approval.id);
        const run = this.getRun(approval.run_id);
        if (approval.kind === 'proposal_write' && run.state === 'waiting_approval') {
          this.storage.db.prepare(
            "UPDATE task_runs SET state = 'cancelled', ended_at = ?, error = 'Approval expired' WHERE id = ?",
          ).run(ts, run.id);
          this.storage.db.prepare("UPDATE tasks SET state = 'cancelled', version = version + 1 WHERE id = ?").run(run.task_id);
          this.locks.releaseAllForRun(run.id);
        }
        this.events.emit({
          type: 'approval.expired',
          projectId: run.project_id,
          taskId: run.task_id,
          runId: run.id,
          payload: { approvalId: approval.id, kind: approval.kind },
        });
        expiredIds.push(approval.id);
      }
    });
    for (const id of expiredIds) {
      const gate = this.toolGates.get(id);
      if (gate) {
        this.toolGates.delete(id);
        gate.resolve('deny');
      }
    }
    return expiredIds.length;
  }

  kick(): void {
    if (this.stopping) return;

    // Wake any approval-resumed execution waiting for a global slot first
    while (this.resumeQueue.length > 0 && this.activeGlobalSlotCount() < this.maxConcurrentRuns) {
      const next = this.resumeQueue.shift()!;
      next.resolve();
    }

    while (this.activeGlobalSlotCount() < this.maxConcurrentRuns) {
      const activeGlobalRuns = new Map<string, { groupId: string | null }>();
      for (const [id, exec] of this.executions) {
        if (exec.holdsGlobalSlot) activeGlobalRuns.set(id, { groupId: exec.groupId });
      }

      const selected = this.storage.transaction(() => {
        const pick = this.policy.pickNext({
          activeGlobalRuns,
          maxConcurrentRuns: this.maxConcurrentRuns,
          now: this.now(),
        });
        if (!pick) return null;

        if (pick.kind === 'apply_proposal') {
          const res = this.storage.db.prepare(
            "UPDATE approvals SET state = 'consuming' WHERE id = ? AND state = 'approved' AND expires_at > ?",
          ).run(pick.approvalId, this.now());
          if (Number(res.changes) !== 1) return null;
          this.storage.db.prepare("UPDATE task_runs SET state = 'running' WHERE id = ?").run(pick.run.id);
          this.storage.db.prepare("UPDATE tasks SET state = 'running', version = version + 1 WHERE id = ?").run(pick.run.task_id);
          return pick;
        }

        const ts = this.now();
        this.storage.db.prepare(
          "UPDATE task_runs SET state = 'starting', started_at = ? WHERE id = ? AND state = 'queued'",
        ).run(ts, pick.run.id);
        this.storage.db.prepare(
          "UPDATE tasks SET state = 'running', version = version + 1 WHERE id = ?",
        ).run(pick.run.task_id);
        this.events.emit({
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
        this.kick();
      });
    }
  }

  private worktreePathForSession(sessionId: string): string {
    const baseDir = this.storage.directory === ':memory:'
      ? join(process.cwd(), '.agentos-mem-worktrees')
      : join(this.storage.directory, 'worktrees');
    return join(baseDir, sessionId);
  }

  private nextEventSeq(runId: string): number {
    const row = this.storage.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM task_run_events WHERE run_id = ?')
      .get(runId) as { m: number };
    return Number(row.m) + 1;
  }

  private appendRunEvent(
    runId: string,
    kind: RunEventKind,
    evidenceSource: EvidenceSource,
    payload: Record<string, unknown>,
    options: { treeSha?: string | null; ignoredTouched?: string[] | null } = {},
  ): number {
    const seq = this.nextEventSeq(runId);
    this.storage.db.prepare(`
      INSERT INTO task_run_events (
        id, run_id, seq, kind, evidence_source, tree_sha, payload_json, ignored_touched_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      randomUUID(),
      runId,
      seq,
      kind,
      evidenceSource,
      options.treeSha ?? null,
      JSON.stringify(payload),
      options.ignoredTouched ? JSON.stringify(options.ignoredTouched) : null,
      this.now(),
    );
    return seq;
  }

  private async executeRun(run: TaskRunRow, exec: ActiveExecution, signal: AbortSignal): Promise<void> {
    const startTs = this.now();
    const task = this.getTask(run.task_id);
    const project = this.projects.get(run.project_id);
    const session = this.storage.db.prepare('SELECT * FROM sessions WHERE id = ?').get(run.session_id) as unknown as SessionRow;
    const scopeRow = this.storage.db.prepare('SELECT paths_json FROM task_scope WHERE task_id = ?').get(task.id) as { paths_json: string } | undefined;
    const allowedPaths = scopeRow ? (JSON.parse(scopeRow.paths_json) as string[]) : [];
    const harness = this.harnesses.revision(run.harness_id, run.harness_version);
    const agent = session.agent_id && session.agent_version
      ? this.agents.revision(session.agent_id, session.agent_version)
      : undefined;

    const sessKey = sessionResourceKey(session.id);
    const wtKey = worktreeResourceKey(project.workspace_root, session.worktree_path);

    const sessLock = this.locks.acquire(sessKey, run.id, this.lockLeaseMs);
    if (!sessLock.acquired) {
      this.failRun(run, 'Session lock unavailable', startTs);
      return;
    }
    const wtLock = this.locks.acquire(wtKey, run.id, this.lockLeaseMs);
    if (!wtLock.acquired) {
      this.locks.release(sessKey, run.id, sessLock.token);
      this.failRun(run, 'Worktree lock unavailable', startTs);
      return;
    }

    let sessToken = sessLock.token;
    let wtToken = wtLock.token;
    let keepLocksSuspended = false;

    const leaseTimer = setInterval(() => {
      this.locks.renew(sessKey, run.id, sessToken, this.lockLeaseMs);
      this.locks.renew(wtKey, run.id, wtToken, this.lockLeaseMs);
    }, Math.max(1000, Math.floor(this.lockLeaseMs / 3)));
    leaseTimer.unref();

    try {
      // 1. Validate base lineage before executing
      await this.ledger.assertBaseLineage(
        project.workspace_root,
        task.acceptance_kind,
        task.approval_base,
        run.run_base,
      );

      // 2. Ensure worktree exists & capture baseline ignored files (Gap A)
      await this.ledger.ensureWorktree(project.workspace_root, session.worktree_path, run.run_base);
      const baselineIgnored = await this.ledger.listIgnoredFiles(session.worktree_path);

      // 3. Probe harness binary version, fail-closed capability lookup, and active capability gate
      const adapter = this.adapters.get(harness.adapterKind);
      const binVersion = await adapter.probeBinaryVersion(harness);
      const caps = this.harnesses.lookupCapabilities(harness.harnessId, binVersion, currentEnvPlatform());

      this.storage.db.prepare(
        'UPDATE task_runs SET harness_bin_version = ? WHERE id = ?',
      ).run(binVersion, run.id);

      const gate = evaluateCapabilityGate({
        adapterKind: harness.adapterKind,
        acceptanceKind: task.acceptance_kind,
        capabilities: caps,
        harnessPolicy: harness.policy,
        agentRequireApproval: agent?.requireApproval ?? false,
      });
      if (!gate.allowed) {
        throw new CoreError(409, gate.reason, gate.denial);
      }
      const writeEnforcement = gate.writeEnforcement;

      this.storage.db.prepare(
        "UPDATE task_runs SET state = 'running', write_enforcement = ? WHERE id = ?",
      ).run(writeEnforcement, run.id);

      let tokenIn = 0;
      let tokenOut = 0;
      let tokenSource: TokenUsageSource | null = null;
      let costMicroUsd = 0;
      let toolCallCounter = 0;
      let prevCkptCommit = run.run_base;
      const ckptEvery = harness.policy.checkpointEveryToolCalls ?? 5;

      const permissions: PermissionBridge = {
        assertWriteFence: () => {
          this.locks.assertFence(sessKey, run.id, sessToken);
          this.locks.assertFence(wtKey, run.id, wtToken);
        },
        requestToolApproval: async (req) => {
          const ts = this.now();
          const digest = canonicalDigest({ toolName: req.toolName, args: req.canonicalArgs, effectClass: req.effectClass });
          const approvalId = randomUUID();

          // Take an automatic checkpoint before suspending for human approval
          const ckpt = await this.ledger.captureSnapshot(
            project.workspace_root,
            session.worktree_path,
            run.id,
            this.nextEventSeq(run.id),
            prevCkptCommit,
            { baselineIgnored },
          );
          prevCkptCommit = ckpt.ckptCommitSha;
          this.appendRunEvent(
            run.id,
            'checkpoint',
            'client-executed',
            { ckptCommitSha: ckpt.ckptCommitSha, refName: ckpt.refName, trigger: 'pre_approval' },
            { treeSha: ckpt.treeSha, ignoredTouched: ckpt.ignoredTouched },
          );

          this.storage.transaction(() => {
            this.storage.db.prepare(`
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
              ts + this.approvalTtlMs,
            );
            this.storage.db.prepare("UPDATE task_runs SET state = 'waiting_approval' WHERE id = ?").run(run.id);
            this.storage.db.prepare("UPDATE tasks SET state = 'waiting_approval', version = version + 1 WHERE id = ?").run(task.id);
            this.locks.suspend(sessKey, run.id, sessToken, this.approvalTtlMs + 60_000);
            this.locks.suspend(wtKey, run.id, wtToken, this.approvalTtlMs + 60_000);
            this.events.emit({
              type: 'approval.requested',
              projectId: run.project_id,
              taskId: run.task_id,
              runId: run.id,
              payload: { approvalId, kind: 'tool_call', effectClass: req.effectClass, digest },
            });
          });

          // Release global concurrency slot while keeping session & worktree locks suspended!
          exec.holdsGlobalSlot = false;
          this.kick();

          const verdict = await new Promise<'allow' | 'deny'>((resolveGate) => {
            this.toolGates.set(approvalId, { approvalId, runId: run.id, resolve: resolveGate });
          });

          // Re-acquire global slot before resuming execution
          if (this.activeGlobalSlotCount() >= this.maxConcurrentRuns) {
            await new Promise<void>((resSlot) => {
              this.resumeQueue.push({ resolve: resSlot, groupId: exec.groupId });
            });
          }
          exec.holdsGlobalSlot = true;

          const resumedSess = this.locks.resume(sessKey, run.id, sessToken, this.lockLeaseMs);
          const resumedWt = this.locks.resume(wtKey, run.id, wtToken, this.lockLeaseMs);
          if (!resumedSess || !resumedWt) {
            this.audit.denied('runtime', 'resume_approval_lock', 'lock_fenced', { runId: run.id });
            throw new CoreError(409, 'Lock lost or fenced while suspended for approval', 'lock_fenced');
          }

          this.storage.db.prepare("UPDATE task_runs SET state = 'running' WHERE id = ?").run(run.id);
          this.storage.db.prepare("UPDATE tasks SET state = 'running', version = version + 1 WHERE id = ?").run(task.id);
          return verdict;
        },
      };

      let pendingCkpt = Promise.resolve();
      const onEvent = (ev: RuntimeStreamEvent): void => {
        if (ev.kind === 'started') {
          if (ev.nativeSessionId) {
            this.storage.db.prepare('UPDATE sessions SET native_session_id = ? WHERE id = ?').run(ev.nativeSessionId, session.id);
          }
          this.appendRunEvent(run.id, 'started', 'client-executed', {
            nativeSessionId: ev.nativeSessionId ?? null,
            measuredCapabilities: caps.measured,
            fsDelegate: caps.fsDelegate,
            directDiskWriteBypass: caps.directDiskWriteBypass,
            writeEnforcement,
          });
        } else if (ev.kind === 'message') {
          this.appendRunEvent(run.id, 'message', ev.evidenceSource ?? 'agent-claimed', { text: ev.textDelta });
        } else if (ev.kind === 'tool_call') {
          toolCallCounter += 1;
          this.appendRunEvent(run.id, 'tool_call', ev.evidenceSource, {
            callId: ev.callId,
            toolName: ev.toolName,
            args: ev.args,
            effectClass: ev.effectClass,
            withinScope: ev.withinScope ?? true,
          });
        } else if (ev.kind === 'tool_result') {
          this.appendRunEvent(run.id, 'tool_result', ev.evidenceSource, {
            callId: ev.callId,
            exitCode: ev.exitCode ?? null,
            outputSummary: ev.outputSummary,
          });
          if (task.acceptance_kind === 'evidence-review' && ckptEvery > 0 && toolCallCounter > 0 && toolCallCounter % ckptEvery === 0) {
            pendingCkpt = pendingCkpt.then(async () => {
              const snap = await this.ledger.captureSnapshot(
                project.workspace_root,
                session.worktree_path,
                run.id,
                this.nextEventSeq(run.id),
                prevCkptCommit,
                { baselineIgnored },
              );
              prevCkptCommit = snap.ckptCommitSha;
              this.appendRunEvent(
                run.id,
                'checkpoint',
                'client-executed',
                { ckptCommitSha: snap.ckptCommitSha, refName: snap.refName },
                { treeSha: snap.treeSha, ignoredTouched: snap.ignoredTouched },
              );
            }).catch(() => {});
          }
        } else if (ev.kind === 'verification') {
          this.appendRunEvent(run.id, 'verification', ev.evidenceSource, {
            command: ev.command,
            exitCode: ev.exitCode,
            outputSummary: ev.outputSummary,
          });
        } else if (ev.kind === 'usage') {
          tokenIn += ev.tokenIn;
          tokenOut += ev.tokenOut;
          costMicroUsd += ev.costMicroUsd ?? 0;
          if (tokenSource === null) {
            tokenSource = ev.source;
          } else if (tokenSource !== ev.source) {
            tokenSource = 'mixed';
          }
        }
      };

      const resumeMode = session.native_session_id && caps.sessionLoad
        ? 'session_load'
        : session.native_session_id && caps.sessionResume
          ? 'session_resume'
          : 'fresh';

      const output = await adapter.run({
        runId: run.id,
        worktreePath: session.worktree_path,
        acceptanceKind: task.acceptance_kind,
        instruction: run.instruction,
        agentInstructions: agent?.instructions ?? '',
        skills: agent?.skills ?? [],
        allowedPaths,
        nativeSessionId: session.native_session_id,
        resumeMode,
        harnessRevision: harness,
        capabilities: caps,
        permissions,
        onEvent,
        signal,
      });

      await pendingCkpt;
      signal.throwIfAborted();

      if (output.nativeSessionId) {
        this.storage.db.prepare('UPDATE sessions SET native_session_id = ? WHERE id = ?').run(output.nativeSessionId, session.id);
      }

      // Proposal mode (`byte-review`): pause for human exact-byte approval before mutating disk!
      if (task.acceptance_kind === 'byte-review') {
        const edits = output.proposedEdits ?? [];
        for (const edit of edits) {
          checkPathScope(edit.path, allowedPaths, 'byte-review');
        }
        const proposalPayload = {
          edits,
          summary: output.summary,
          approvalBase: task.approval_base,
          runBase: run.run_base,
        };
        const digest = canonicalDigest(proposalPayload);
        const approvalId = randomUUID();
        const ts = this.now();

        this.storage.transaction(() => {
          this.storage.db.prepare(`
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
            ts + this.approvalTtlMs,
          );
          this.storage.db.prepare(`
            UPDATE task_runs
            SET state = 'waiting_approval', summary = ?, token_in = ?, token_out = ?, token_source = ?, cost_micro_usd = ?
            WHERE id = ?
          `).run(output.summary, tokenIn, tokenOut, tokenSource, costMicroUsd, run.id);
          this.storage.db.prepare("UPDATE tasks SET state = 'waiting_approval', version = version + 1 WHERE id = ?").run(task.id);
          this.locks.suspend(sessKey, run.id, sessToken, this.approvalTtlMs + 60_000);
          this.locks.suspend(wtKey, run.id, wtToken, this.approvalTtlMs + 60_000);
          this.events.emit({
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
      this.locks.assertFence(sessKey, run.id, sessToken);
      this.locks.assertFence(wtKey, run.id, wtToken);

      const finalSnap = await this.ledger.captureSnapshot(
        project.workspace_root,
        session.worktree_path,
        run.id,
        this.nextEventSeq(run.id),
        prevCkptCommit,
        { baselineIgnored },
      );
      const endTs = this.now();

      this.storage.transaction(() => {
        this.appendRunEvent(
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
        this.storage.db.prepare(`
          UPDATE task_runs
          SET state = 'succeeded', result_tree_sha = ?, summary = ?,
              ended_at = ?, duration_ms = ?, token_in = ?, token_out = ?, token_source = ?, cost_micro_usd = ?
          WHERE id = ?
        `).run(finalSnap.treeSha, output.summary, endTs, endTs - startTs, tokenIn, tokenOut, tokenSource, costMicroUsd, run.id);
        this.storage.db.prepare(
          "UPDATE tasks SET state = 'review_required', version = version + 1 WHERE id = ?",
        ).run(task.id);
        this.storage.db.prepare(`
          INSERT INTO artifacts (id, task_id, run_id, kind, ref, title, created_at)
          VALUES (?, ?, ?, 'tree-snapshot', ?, ?, ?)
        `).run(randomUUID(), task.id, run.id, finalSnap.refName, `Snapshot ${finalSnap.treeSha.slice(0, 12)}`, endTs);
        this.events.emit({
          type: 'task.review_required',
          projectId: run.project_id,
          taskId: run.task_id,
          runId: run.id,
          payload: { treeSha: finalSnap.treeSha, ignoredTouched: finalSnap.ignoredTouched },
        });
      });
    } catch (error) {
      if (error instanceof CoreError && error.denial) {
        this.audit.denied('runtime', 'execute_run', error.denial, { runId: run.id });
      }
      const msg = error instanceof Error ? error.message.slice(0, 500) : String(error);
      if (signal.aborted) {
        this.cancelOrInterruptRun(run, this.stopping ? 'interrupted' : 'cancelled', msg, startTs);
      } else {
        this.failRun(run, msg, startTs);
      }
    } finally {
      clearInterval(leaseTimer);
      if (!keepLocksSuspended) {
        this.locks.release(sessKey, run.id, sessToken);
        this.locks.release(wtKey, run.id, wtToken);
      }
    }
  }

  private async applyApprovedProposal(run: TaskRunRow, approvalId: string, signal: AbortSignal): Promise<void> {
    const startTs = this.now();
    const task = this.getTask(run.task_id);
    const project = this.projects.get(run.project_id);
    const session = this.storage.db.prepare('SELECT * FROM sessions WHERE id = ?').get(run.session_id) as unknown as SessionRow;
    const approval = this.storage.db.prepare('SELECT * FROM approvals WHERE id = ?').get(approvalId) as unknown as ApprovalRow;
    const sessKey = sessionResourceKey(session.id);
    const wtKey = worktreeResourceKey(project.workspace_root, session.worktree_path);

    const existingSess = this.locks.get(sessKey);
    const existingWt = this.locks.get(wtKey);
    let sessToken = existingSess?.run_id === run.id ? existingSess.fencing_token : 0;
    let wtToken = existingWt?.run_id === run.id ? existingWt.fencing_token : 0;

    try {
      signal.throwIfAborted();
      if (!sessToken || !this.locks.resume(sessKey, run.id, sessToken, this.lockLeaseMs)) {
        const re = this.locks.acquire(sessKey, run.id, this.lockLeaseMs);
        if (!re.acquired) throw new CoreError(409, 'Failed to acquire session lock for proposal apply', 'lock_fenced');
        sessToken = re.token;
      }
      if (!wtToken || !this.locks.resume(wtKey, run.id, wtToken, this.lockLeaseMs)) {
        const re = this.locks.acquire(wtKey, run.id, this.lockLeaseMs);
        if (!re.acquired) throw new CoreError(409, 'Failed to acquire worktree lock for proposal apply', 'lock_fenced');
        wtToken = re.token;
      }

      // Strict Proposal base equality check (`run_base === approval_base`)
      await this.ledger.assertBaseLineage(project.workspace_root, 'byte-review', task.approval_base, run.run_base);
      const proposal = JSON.parse(approval.proposal_json ?? '{}') as { edits: ProposedEdit[]; summary: string };
      if (canonicalDigest(proposal) !== approval.subject_digest) {
        throw new CoreError(409, 'Proposal digest verification failed', 'approval_scope');
      }

      const scopeRow = this.storage.db.prepare('SELECT paths_json FROM task_scope WHERE task_id = ?').get(task.id) as { paths_json: string };
      const allowedPaths = JSON.parse(scopeRow.paths_json) as string[];
      await this.ledger.ensureWorktree(project.workspace_root, session.worktree_path, run.run_base);
      const baselineIgnored = await this.ledger.listIgnoredFiles(session.worktree_path);

      // Fence check immediately before disk mutation
      this.locks.assertFence(sessKey, run.id, sessToken);
      this.locks.assertFence(wtKey, run.id, wtToken);

      for (const edit of proposal.edits) {
        const { normalized } = checkPathScope(edit.path, allowedPaths, 'byte-review');
        await safeWriteTextFile(session.worktree_path, normalized, edit.content);
      }

      const finalSnap = await this.ledger.captureSnapshot(
        project.workspace_root,
        session.worktree_path,
        run.id,
        this.nextEventSeq(run.id),
        run.run_base,
        { baselineIgnored },
      );

      const endTs = this.now();
      this.storage.transaction(() => {
        const consumed = this.storage.db.prepare(
          "UPDATE approvals SET state = 'consumed' WHERE id = ? AND state = 'consuming' AND expires_at > ?",
        ).run(approvalId, endTs);
        if (Number(consumed.changes) !== 1) {
          throw new CoreError(409, 'Approval expired before consumption', 'approval_scope');
        }
        this.appendRunEvent(
          run.id,
          'terminal',
          'client-executed',
          { summary: proposal.summary, ckptCommitSha: finalSnap.ckptCommitSha, refName: finalSnap.refName },
          { treeSha: finalSnap.treeSha, ignoredTouched: finalSnap.ignoredTouched },
        );
        this.storage.db.prepare(`
          UPDATE task_runs
          SET state = 'succeeded', result_tree_sha = ?, summary = ?, ended_at = ?, duration_ms = ?
          WHERE id = ?
        `).run(finalSnap.treeSha, proposal.summary, endTs, endTs - startTs, run.id);
        this.storage.db.prepare("UPDATE tasks SET state = 'review_required', version = version + 1 WHERE id = ?").run(task.id);
        this.events.emit({
          type: 'task.review_required',
          projectId: run.project_id,
          taskId: run.task_id,
          runId: run.id,
          payload: { treeSha: finalSnap.treeSha, approvalId },
        });
      });
    } catch (error) {
      if (error instanceof CoreError && error.denial) {
        this.audit.denied('runtime', 'apply_proposal', error.denial, { runId: run.id });
      }
      const msg = error instanceof Error ? error.message.slice(0, 500) : String(error);
      this.storage.transaction(() => {
        this.storage.db.prepare("UPDATE approvals SET state = 'failed' WHERE id = ? AND state = 'consuming'").run(approvalId);
        this.failRun(run, msg, startTs);
      });
    } finally {
      if (sessToken) this.locks.release(sessKey, run.id, sessToken);
      if (wtToken) this.locks.release(wtKey, run.id, wtToken);
    }
  }

  private failRun(run: TaskRunRow, message: string, startTs: number): void {
    const ts = this.now();
    this.storage.transaction(() => {
      this.appendRunEvent(run.id, 'error', 'client-executed', { message });
      this.storage.db.prepare(
        "UPDATE task_runs SET state = 'failed', error = ?, ended_at = ?, duration_ms = ? WHERE id = ?",
      ).run(message, ts, ts - startTs, run.id);
      this.storage.db.prepare("UPDATE tasks SET state = 'failed', version = version + 1 WHERE id = ?").run(run.task_id);
      this.events.emit({
        type: 'run.failed',
        projectId: run.project_id,
        taskId: run.task_id,
        runId: run.id,
        payload: { message },
      });
    });
  }

  private cancelOrInterruptRun(
    run: TaskRunRow,
    state: 'cancelled' | 'interrupted',
    message: string,
    startTs: number,
  ): void {
    const ts = this.now();
    this.storage.transaction(() => {
      this.appendRunEvent(run.id, 'error', 'client-executed', { message, state });
      this.storage.db.prepare(
        'UPDATE task_runs SET state = ?, error = ?, ended_at = ?, duration_ms = ? WHERE id = ?',
      ).run(state, message, ts, ts - startTs, run.id);
      const taskState = state === 'interrupted' ? 'blocked' : 'cancelled';
      this.storage.db.prepare('UPDATE tasks SET state = ?, version = version + 1 WHERE id = ?').run(taskState, run.task_id);
      this.events.emit({
        type: `run.${state}`,
        projectId: run.project_id,
        taskId: run.task_id,
        runId: run.id,
        payload: { message },
      });
    });
  }
}
