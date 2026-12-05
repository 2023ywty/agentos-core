import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalDigest } from '../domain/canonical-json.js';
import { CoreError } from '../domain/errors.js';
import {
  currentEnvPlatform,
  type AcceptanceKind,
  type ApprovalKind,
  type ApprovalRow,
  type AttentionDigest,
  type AttentionDigestItem,
  type EffectClass,
  type EvalCheckResult,
  type EvalVariantSpec,
  type ExperimentGroupRow,
  type MeasuredCapabilities,
  type ProjectTruthProfile,
  type RunTruthVerdictRow,
  type RunTruthVerdictSummary,
  type SessionRow,
  type TaskRow,
  type TaskRunEventRow,
  type TaskRunRow,
  type TaskState,
  type TruthVerdictLevel,
} from '../domain/types.js';
import type { RuntimeAdapterRegistry } from '../runtime/adapter.js';
import { probeHarnessRevision, type CapabilityProbeReport } from '../runtime/capability-prober.js';
import { EventLedger, SecurityAudit } from '../storage/audit.js';
import { BackupManager } from '../storage/backup.js';
import type { StorageDatabase } from '../storage/database.js';
import { ResourceLockManager } from '../storage/locks.js';
import { AgentRegistry, HarnessRegistry, ProjectRegistry } from '../storage/registries.js';
import { authorizeRepo, GitLedger } from '../workspace/git-ledger.js';
import { validateScopedPaths } from '../workspace/scope-guard.js';
import { DeliveryService } from './delivery-service.js';
import { EvalBenchService } from './eval-bench.js';
import {
  evaluateCapabilityGate,
  evaluateTokenComparison,
  inferAcceptanceKind,
  type CapabilityGateResult,
} from './gates.js';
import { SchedulingPolicy } from './policy.js';
import { buildDeterministicRunSummary, reconcileOnBoot } from './recovery.js';
import { RunExecutor } from './run-executor.js';
import { CronScheduler, type ScheduleTaskTemplate } from './scheduler.js';
import { computeTruthVerdict, evaluateChecksAgainstSnapshot, validateCheckSpecs } from './truth-grader.js';
import { WorktreeGcService, type WorktreeGcConfig } from './worktree-gc.js';

export {
  evaluateCapabilityGate,
  evaluateTokenComparison,
  inferAcceptanceKind,
  type CapabilityGateResult,
};

const DEFAULT_LOCK_LEASE_MS = 120_000;
const DEFAULT_APPROVAL_TTL_MS = 15 * 60_000;

export interface ControlPlaneOptions {
  allowedRoots: string[];
  maxConcurrentRuns?: number;
  now?: () => number;
  approvalTtlMs?: number;
  lockLeaseMs?: number;
  autoStartTimer?: boolean;
  worktreeGc?: Partial<WorktreeGcConfig>;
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
  readonly worktrees: WorktreeGcService;
  readonly backups: BackupManager;

  private readonly delivery: DeliveryService;
  private readonly executor: RunExecutor;
  private readonly now: () => number;
  private readonly maxConcurrentRuns: number;
  private readonly approvalTtlMs: number;
  private readonly lockLeaseMs: number;
  private readonly allowedRoots: string[];
  private readonly probingHarnesses = new Set<string>();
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
    this.delivery = new DeliveryService({
      storage: this.storage,
      projects: this.projects,
      ledger: this.ledger,
      events: this.events,
      now: this.now,
      approvalTtlMs: this.approvalTtlMs,
      getTask: (id) => this.getTask(id),
      getRun: (id) => this.getRun(id),
    });
    this.executor = new RunExecutor({
      storage: this.storage,
      projects: this.projects,
      harnesses: this.harnesses,
      agents: this.agents,
      locks: this.locks,
      events: this.events,
      audit: this.audit,
      ledger: this.ledger,
      adapters: this.adapters,
      policy: this.policy,
      now: this.now,
      maxConcurrentRuns: this.maxConcurrentRuns,
      approvalTtlMs: this.approvalTtlMs,
      lockLeaseMs: this.lockLeaseMs,
      getTask: (id) => this.getTask(id),
    });
    this.scheduler = new CronScheduler(
      storage,
      (template: ScheduleTaskTemplate, key: string) => this.enqueueTaskSync(template, key, template.projectId).taskId,
      this.now,
    );
    this.evals = new EvalBenchService(this, this.now);
    this.worktrees = new WorktreeGcService({
      storage: this.storage,
      projects: this.projects,
      locks: this.locks,
      events: this.events,
      ledger: this.ledger,
      now: this.now,
      worktreesRoot: () => this.worktreesRootDir(),
      initialConfig: options.worktreeGc,
    });
    this.backups = new BackupManager(this.storage.directory, this.now);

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
    if (this.executor.isStopping()) return;
    this.expireApprovals();
    this.scheduler.tick(restarting);
    this.locks.gcFreeLocks();
    this.worktrees.maybeAutoSweep(restarting);
    this.kick();
  }

  async shutdown(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    await this.executor.shutdown();
    await this.worktrees.waitForIdle();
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

    if (caps.sessionLoad && session.native_session_id && existsSync(session.worktree_path)) {
      // L1: in-place native session/load continuation (falls back to L2 if worktree was manually GC'd)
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

    this.executor.resolveToolGate(approvalId, decision === 'approve' ? 'allow' : 'deny');

    this.kick();
    return updated;
  }

  acceptDelivery(
    taskId: string,
    runId: string,
    decidedBy: string,
    feedbackTag?: string,
    options?: { suppressNotify?: boolean },
  ) {
    return this.delivery.acceptDelivery(taskId, runId, decidedBy, feedbackTag, options);
  }

  getProjectTruthProfile(projectId: string) {
    return this.projects.getTruthProfile(projectId);
  }

  updateProjectTruthProfile(
    projectId: string,
    expectedVersion: number,
    patch: Partial<ProjectTruthProfile>,
  ) {
    const { profile: current } = this.projects.getTruthProfile(projectId);
    const checks = patch.checks !== undefined
      ? validateCheckSpecs(patch.checks, [], { allowUnscopedPathsCheck: true })
      : current.checks;
    const sensitivePaths = patch.sensitivePaths !== undefined
      ? validateScopedPaths(patch.sensitivePaths, true)
      : current.sensitivePaths;
    const notifyMode = patch.notifyMode ?? current.notifyMode;
    if (notifyMode !== 'exception_only' && notifyMode !== 'all') {
      throw new CoreError(422, 'notifyMode must be "exception_only" or "all"');
    }
    const allowBypassGreen = patch.allowBypassGreen ?? current.allowBypassGreen;
    return this.projects.updateTruthProfile(projectId, expectedVersion, {
      checks,
      sensitivePaths,
      notifyMode,
      allowBypassGreen,
    });
  }

  getRunTruthVerdict(runId: string): RunTruthVerdictSummary | null {
    const row = this.storage.db
      .prepare('SELECT * FROM run_truth_verdicts WHERE run_id = ?')
      .get(runId) as RunTruthVerdictRow | undefined;
    if (!row) return null;
    return {
      runId: row.run_id,
      taskId: row.task_id,
      projectId: row.project_id,
      treeSha: row.tree_sha,
      verdict: row.verdict,
      passedChecks: row.passed_checks,
      totalChecks: row.total_checks,
      reasons: JSON.parse(row.reasons_json) as string[],
      results: JSON.parse(row.results_json) as EvalCheckResult[],
      durationMs: row.duration_ms,
      notifySuppressed: row.notify_suppressed === 1,
      evaluatedAt: row.evaluated_at,
    };
  }

  async verifyRunTruth(runId: string): Promise<RunTruthVerdictSummary> {
    const run = this.getRun(runId);
    if (!run.result_tree_sha) {
      throw new CoreError(409, `Run ${runId} has no snapshot tree_sha to verify`);
    }
    const task = this.getTask(run.task_id);
    const { project, profile } = this.projects.getTruthProfile(run.project_id);
    const scopeRow = this.storage.db
      .prepare('SELECT paths_json FROM task_scope WHERE task_id = ?')
      .get(task.id) as { paths_json: string } | undefined;
    const taskScopePaths = scopeRow ? (JSON.parse(scopeRow.paths_json) as string[]) : [];

    const startTs = this.now();
    const diff = await this.getRunDiff(run.id);
    const results = profile.checks.length > 0
      ? await evaluateChecksAgainstSnapshot({
          ledger: this.ledger,
          workspaceRoot: project.workspace_root,
          runBase: run.run_base,
          resultTreeSha: run.result_tree_sha,
          diff,
          checks: profile.checks,
          fallbackScopePaths: taskScopePaths,
          allowUnscopedPathsPass: true,
        })
      : [];
    const denialRow = this.storage.db
      .prepare('SELECT COUNT(*) AS c FROM security_audit WHERE run_id = ?')
      .get(run.id) as { c: number };
    const computed = computeTruthVerdict({
      profile,
      results,
      changedFiles: diff.changedFiles,
      ignoredTouched: diff.ignoredTouched,
      auditDenialCount: Number(denialRow.c),
      writeEnforcement: run.write_enforcement,
    });
    const endTs = this.now();
    const durationMs = Math.max(0, endTs - startTs);

    this.storage.transaction(() => {
      this.storage.db.prepare(`
        INSERT INTO run_truth_verdicts (
          run_id, task_id, project_id, tree_sha, verdict, passed_checks, total_checks,
          reasons_json, results_json, duration_ms, notify_suppressed, evaluated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(run_id) DO UPDATE SET
          tree_sha = excluded.tree_sha,
          verdict = excluded.verdict,
          passed_checks = excluded.passed_checks,
          total_checks = excluded.total_checks,
          reasons_json = excluded.reasons_json,
          results_json = excluded.results_json,
          duration_ms = excluded.duration_ms,
          notify_suppressed = excluded.notify_suppressed,
          evaluated_at = excluded.evaluated_at
      `).run(
        run.id,
        task.id,
        run.project_id,
        run.result_tree_sha,
        computed.verdict,
        computed.passedChecks,
        computed.totalChecks,
        JSON.stringify(computed.reasons),
        JSON.stringify(results),
        durationMs,
        computed.notifySuppressed ? 1 : 0,
        endTs,
      );
      this.events.emit({
        type: 'run.truth_verified',
        projectId: run.project_id,
        taskId: task.id,
        runId: run.id,
        payload: {
          verdict: computed.verdict,
          passedChecks: computed.passedChecks,
          totalChecks: computed.totalChecks,
          reasons: computed.reasons,
        },
      });
    });

    return this.getRunTruthVerdict(run.id)!;
  }

  batchAcceptGreen(options: {
    taskIds?: string[];
    projectId?: string;
    decidedBy: string;
    feedbackTag?: string;
  }): {
    accepted: Array<{ taskId: string; runId: string; title: string }>;
    skipped: Array<{ taskId: string; reason: string }>;
  } {
    const candidateRows = this.storage.db.prepare(`
      SELECT t.id AS task_id, t.title, t.state AS task_state, t.project_id,
             r.id AS run_id, r.state AS run_state, v.verdict
      FROM tasks t
      LEFT JOIN task_runs r ON r.id = (
        SELECT id FROM task_runs WHERE task_id = t.id ORDER BY attempt_no DESC LIMIT 1
      )
      LEFT JOIN run_truth_verdicts v ON v.run_id = r.id
      WHERE (? IS NULL OR t.project_id = ?)
        AND NOT EXISTS (SELECT 1 FROM eval_batch_items ebi WHERE ebi.task_id = t.id)
      ORDER BY t.created_at ASC
    `).all(options.projectId ?? null, options.projectId ?? null) as Array<{
      task_id: string;
      title: string;
      task_state: string;
      project_id: string;
      run_id: string | null;
      run_state: string | null;
      verdict: TruthVerdictLevel | null;
    }>;

    const filterSet = options.taskIds && options.taskIds.length > 0 ? new Set(options.taskIds) : null;
    const selected = filterSet
      ? candidateRows.filter((row) => filterSet.has(row.task_id))
      : candidateRows.filter((row) => row.task_state === 'review_required' && row.verdict === 'green');

    const accepted: Array<{ taskId: string; runId: string; title: string }> = [];
    const skipped: Array<{ taskId: string; reason: string }> = [];

    if (filterSet) {
      const found = new Set(candidateRows.map((r) => r.task_id));
      for (const id of filterSet) {
        if (!found.has(id)) skipped.push({ taskId: id, reason: 'not_found_or_excluded' });
      }
    }

    for (const row of selected) {
      if (row.task_state !== 'review_required') {
        skipped.push({ taskId: row.task_id, reason: `state_${row.task_state}` });
        continue;
      }
      if (!row.run_id || row.run_state !== 'succeeded') {
        skipped.push({ taskId: row.task_id, reason: 'no_succeeded_run' });
        continue;
      }
      if (row.verdict !== 'green') {
        skipped.push({ taskId: row.task_id, reason: `verdict_${row.verdict ?? 'unverified'}` });
        continue;
      }
      try {
        this.acceptDelivery(row.task_id, row.run_id, options.decidedBy, options.feedbackTag, { suppressNotify: true });
        accepted.push({ taskId: row.task_id, runId: row.run_id, title: row.title });
      } catch (err) {
        skipped.push({ taskId: row.task_id, reason: err instanceof Error ? err.message : String(err) });
      }
    }

    return { accepted, skipped };
  }

  buildAttentionDigest(projectId?: string): AttentionDigest {
    const todos = this.listPendingTodos(projectId) as Array<{
      id: string;
      task_id: string;
      title: string;
      project_name: string;
      kind: ApprovalKind;
      effect_class: EffectClass;
      expires_at: number;
    }>;

    const taskRows = this.storage.db.prepare(`
      SELECT t.id, t.project_id, p.name AS project_name, t.title, t.state, t.created_at,
             r.id AS latest_run_id, r.state AS latest_run_state,
             v.verdict, v.passed_checks, v.total_checks, v.reasons_json, v.notify_suppressed
      FROM tasks t
      JOIN projects p ON p.id = t.project_id
      LEFT JOIN task_runs r ON r.id = (
        SELECT id FROM task_runs WHERE task_id = t.id ORDER BY attempt_no DESC LIMIT 1
      )
      LEFT JOIN run_truth_verdicts v ON v.run_id = r.id
      WHERE (? IS NULL OR t.project_id = ?)
        AND NOT EXISTS (SELECT 1 FROM eval_batch_items ebi WHERE ebi.task_id = t.id)
      ORDER BY t.created_at DESC
      LIMIT 300
    `).all(projectId ?? null, projectId ?? null) as Array<{
      id: string;
      project_id: string;
      project_name: string;
      title: string;
      state: TaskState;
      created_at: number;
      latest_run_id: string | null;
      latest_run_state: string | null;
      verdict: TruthVerdictLevel | null;
      passed_checks: number | null;
      total_checks: number | null;
      reasons_json: string | null;
      notify_suppressed: number | null;
    }>;

    const suppressedRow = this.storage.db.prepare(`
      SELECT COUNT(*) AS c FROM run_truth_verdicts
      WHERE notify_suppressed = 1 AND (? IS NULL OR project_id = ?)
    `).get(projectId ?? null, projectId ?? null) as { c: number };

    const toItem = (row: (typeof taskRows)[number]): AttentionDigestItem => ({
      taskId: row.id,
      runId: row.latest_run_id,
      projectId: row.project_id,
      projectName: row.project_name,
      title: row.title,
      state: row.state,
      verdict: row.verdict,
      passedChecks: row.passed_checks,
      totalChecks: row.total_checks,
      reasons: row.reasons_json ? (JSON.parse(row.reasons_json) as string[]) : [],
      createdAt: row.created_at,
    });

    const redItems: AttentionDigestItem[] = [];
    const amberItems: AttentionDigestItem[] = [];
    const greenItems: AttentionDigestItem[] = [];
    const recentIssues: AttentionDigestItem[] = [];
    let failedTasks = 0;
    let interruptedTasks = 0;

    for (const row of taskRows) {
      if (row.state === 'review_required') {
        const item = toItem(row);
        if (row.verdict === 'red') redItems.push(item);
        else if (row.verdict === 'green') greenItems.push(item);
        else amberItems.push(item);
      } else if (row.state === 'failed') {
        failedTasks += 1;
        if (recentIssues.length < 15) recentIssues.push(toItem(row));
      } else if (row.state === 'blocked' || row.latest_run_state === 'interrupted') {
        interruptedTasks += 1;
        if (recentIssues.length < 15) recentIssues.push(toItem(row));
      }
    }

    return {
      generatedAt: this.now(),
      projectId: projectId ?? null,
      counts: {
        pendingApprovals: todos.length,
        redReview: redItems.length,
        amberReview: amberItems.length,
        greenPool: greenItems.length,
        failedTasks,
        interruptedTasks,
        suppressedNotifications: Number(suppressedRow.c),
      },
      pendingApprovals: todos.slice(0, 15).map((a) => ({
        approvalId: a.id,
        taskId: a.task_id,
        taskTitle: a.title,
        projectName: a.project_name,
        kind: a.kind,
        effectClass: a.effect_class,
        expiresAt: a.expires_at,
      })),
      redItems: redItems.slice(0, 20),
      amberItems: amberItems.slice(0, 20),
      greenItems: greenItems.slice(0, 50),
      recentIssues,
    };
  }

  getRunDiff(runId: string) {
    return this.delivery.getRunDiff(runId);
  }

  exportRunPatch(runId: string) {
    return this.delivery.exportRunPatch(runId);
  }

  applyRunToBranch(
    runId: string,
    options: { branchName?: string; autoAccept?: boolean; decidedBy?: string } = {},
  ) {
    return this.delivery.applyRunToBranch(runId, options);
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
             v.verdict AS truth_verdict, v.passed_checks AS truth_passed, v.total_checks AS truth_total,
             v.reasons_json AS truth_reasons_json, v.notify_suppressed AS truth_notify_suppressed,
             (SELECT COUNT(*) FROM task_runs tr WHERE tr.task_id = t.id) AS run_count,
             (SELECT COUNT(*) FROM experiment_groups eg WHERE eg.task_id = t.id) AS experiment_count
      FROM tasks t
      JOIN projects p ON p.id = t.project_id
      LEFT JOIN task_runs r ON r.id = (
        SELECT id FROM task_runs WHERE task_id = t.id ORDER BY attempt_no DESC LIMIT 1
      )
      LEFT JOIN run_truth_verdicts v ON v.run_id = r.id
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
    const verdictRows = this.storage.db
      .prepare('SELECT * FROM run_truth_verdicts WHERE task_id = ?')
      .all(task.id) as unknown as RunTruthVerdictRow[];
    const truthVerdicts: Record<string, RunTruthVerdictSummary> = {};
    for (const row of verdictRows) {
      truthVerdicts[row.run_id] = {
        runId: row.run_id,
        taskId: row.task_id,
        projectId: row.project_id,
        treeSha: row.tree_sha,
        verdict: row.verdict,
        passedChecks: row.passed_checks,
        totalChecks: row.total_checks,
        reasons: JSON.parse(row.reasons_json) as string[],
        results: JSON.parse(row.results_json) as EvalCheckResult[],
        durationMs: row.duration_ms,
        notifySuppressed: row.notify_suppressed === 1,
        evaluatedAt: row.evaluated_at,
      };
    }
    return { task, project, scopePaths, runs, approvals, experimentGroups, artifacts, truthVerdicts };
  }

  listProjectSkills(projectId: string) {
    return this.delivery.listProjectSkills(projectId);
  }

  readProjectSkill(projectId: string, ref: { name: string; source: string; blobSha: string }) {
    return this.delivery.readProjectSkill(projectId, ref);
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
    const hasActiveExec = this.executor.hasActiveExecution(runId);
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

  abortActiveRunHandles(runIds: string[]): void {
    this.executor.abortActiveRunHandles(runIds);
  }

  stopRun(runId: string): void {
    this.storage.transaction(() => {
      this.cancelRunInTx(runId, this.now(), 'owner:stop');
    });
    this.abortActiveRunHandles([runId]);
  }

  activeGlobalSlotCount(): number {
    return this.executor.activeGlobalSlotCount();
  }

  waitForIdle(timeoutMs = 15_000): Promise<void> {
    return this.executor.waitForIdle(timeoutMs);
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
      this.executor.resolveToolGate(id, 'deny');
    }
    return expiredIds.length;
  }

  kick(): void {
    this.executor.kick();
  }

  private worktreesRootDir(): string {
    return this.storage.directory === ':memory:'
      ? join(process.cwd(), '.agentos-mem-worktrees')
      : join(this.storage.directory, 'worktrees');
  }

  private worktreePathForSession(sessionId: string): string {
    return join(this.worktreesRootDir(), sessionId);
  }
}
