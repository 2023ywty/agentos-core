import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { CoreError } from '../domain/errors.js';
import { sessionResourceKey, worktreeResourceKey } from '../domain/resource-key.js';
import type { SessionRow } from '../domain/types.js';
import type { EventLedger } from '../storage/audit.js';
import { queryReferencedBlobShas } from '../storage/backup.js';
import type { BlobStats, BlobStore } from '../storage/blob-store.js';
import type { StorageDatabase } from '../storage/database.js';
import type { ResourceLockManager } from '../storage/locks.js';
import type { ProjectRegistry } from '../storage/registries.js';
import type { SandboxManager, SandboxResourceSummary } from '../sandbox/index.js';
import { GitLedger, isPathWithin } from '../workspace/git-ledger.js';
import { runGit } from '../workspace/safe-git.js';

const CONFIG_STATE_KEY = 'worktree_gc_config';
const LAST_RESULT_STATE_KEY = 'worktree_gc_last_result';

export interface WorktreeGcConfig {
  autoEnabled: boolean;
  retentionHours: number;
  intervalMinutes: number;
  orphanCooldownMinutes: number;
  warnDiskMb: number;
}

export const DEFAULT_WORKTREE_GC_CONFIG: WorktreeGcConfig = {
  autoEnabled: true,
  retentionHours: 24,
  intervalMinutes: 30,
  orphanCooldownMinutes: 10,
  warnDiskMb: 512,
};

export type WorktreeCategory =
  | 'active'
  | 'review_required'
  | 'interrupted'
  | 'retention'
  | 'reclaimable'
  | 'orphan_cooling'
  | 'orphan';

export interface WorktreeEntryReport {
  path: string;
  dirName: string;
  sessionId: string | null;
  projectId: string | null;
  projectName: string | null;
  harnessId: string | null;
  category: WorktreeCategory;
  reason: string;
  bytes: number;
  ageMs: number;
  lastActivityAt: number;
  autoReclaimable: boolean;
  manualReclaimable: boolean;
}

export interface ProjectWorktreeSummary {
  projectId: string;
  projectName: string;
  count: number;
  bytes: number;
  reclaimableCount: number;
  reclaimableBytes: number;
}

export interface WorktreeGcResult {
  ranAt: number;
  trigger: 'auto' | 'manual';
  dryRun: boolean;
  includeRetentionWindow: boolean;
  includeReviewRequired: boolean;
  candidateCount: number;
  removedCount: number;
  reclaimedBytes: number;
  skippedCount: number;
  removedPaths: string[];
  errors: Array<{ path: string; message: string }>;
  prunedProjects: number;
  blobsRemovedCount: number;
  blobsReclaimedBytes: number;
  containersRemovedCount?: number;
  volumesRemovedCount?: number;
}

export interface StorageOverviewReport {
  measuredAt: number;
  dataDir: string;
  worktreesRoot: string;
  databaseBytes: number;
  logsBytes: number;
  blobsBytes: number;
  blobs: BlobStats;
  sandbox?: SandboxResourceSummary;
  totalManagedBytes: number;
  warning: boolean;
  config: WorktreeGcConfig;
  lastGc: WorktreeGcResult | null;
  worktrees: {
    totalCount: number;
    totalBytes: number;
    activeCount: number;
    activeBytes: number;
    reviewRequiredCount: number;
    reviewRequiredBytes: number;
    interruptedCount: number;
    interruptedBytes: number;
    retentionCount: number;
    retentionBytes: number;
    reclaimableCount: number;
    reclaimableBytes: number;
    orphanCount: number;
    orphanBytes: number;
    byProject: ProjectWorktreeSummary[];
    entries: WorktreeEntryReport[];
  };
}

export interface WorktreeGcOptions {
  dryRun?: boolean;
  includeRetentionWindow?: boolean;
  includeReviewRequired?: boolean;
  trigger?: 'auto' | 'manual';
}

export interface WorktreeGcDeps {
  storage: StorageDatabase;
  blobs?: BlobStore;
  sandbox?: SandboxManager;
  projects: ProjectRegistry;
  locks: ResourceLockManager;
  events: EventLedger;
  ledger: GitLedger;
  now: () => number;
  worktreesRoot: () => string;
  initialConfig?: Partial<WorktreeGcConfig>;
}

function normalizePathKey(p: string): string {
  const abs = resolve(p);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function measurePathBytes(targetPath: string): number {
  let total = 0;
  const stack: string[] = [targetPath];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let st;
    try {
      st = lstatSync(current);
    } catch {
      continue;
    }
    // Never follow NTFS junctions or symlinks (prevents double-counting or traversing source repo node_modules)
    if (st.isSymbolicLink()) continue;
    if (st.isFile()) {
      total += st.size;
      continue;
    }
    if (st.isDirectory()) {
      let entries;
      try {
        entries = readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const child = join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(child);
        } else if (entry.isFile()) {
          try {
            total += lstatSync(child).size;
          } catch {
            // Ignore transient unlink race
          }
        }
      }
    }
  }
  return total;
}

function validateConfig(raw: Partial<WorktreeGcConfig>, base: WorktreeGcConfig): WorktreeGcConfig {
  const next: WorktreeGcConfig = {
    autoEnabled: raw.autoEnabled !== undefined ? Boolean(raw.autoEnabled) : base.autoEnabled,
    retentionHours: raw.retentionHours !== undefined ? Number(raw.retentionHours) : base.retentionHours,
    intervalMinutes: raw.intervalMinutes !== undefined ? Number(raw.intervalMinutes) : base.intervalMinutes,
    orphanCooldownMinutes: raw.orphanCooldownMinutes !== undefined
      ? Number(raw.orphanCooldownMinutes)
      : base.orphanCooldownMinutes,
    warnDiskMb: raw.warnDiskMb !== undefined ? Number(raw.warnDiskMb) : base.warnDiskMb,
  };
  if (!Number.isFinite(next.retentionHours) || next.retentionHours < 0 || next.retentionHours > 8760) {
    throw new CoreError(422, 'retentionHours must be between 0 and 8760');
  }
  if (!Number.isFinite(next.intervalMinutes) || next.intervalMinutes < 5 || next.intervalMinutes > 1440) {
    throw new CoreError(422, 'intervalMinutes must be between 5 and 1440');
  }
  if (!Number.isFinite(next.orphanCooldownMinutes) || next.orphanCooldownMinutes < 0 || next.orphanCooldownMinutes > 1440) {
    throw new CoreError(422, 'orphanCooldownMinutes must be between 0 and 1440');
  }
  if (!Number.isFinite(next.warnDiskMb) || next.warnDiskMb < 1 || next.warnDiskMb > 1_048_576) {
    throw new CoreError(422, 'warnDiskMb must be between 1 and 1048576');
  }
  return next;
}

export class WorktreeGcService {
  private gcInFlight = false;
  private activePromise: Promise<unknown> | null = null;
  private lastAutoSweepAt = 0;

  constructor(private readonly deps: WorktreeGcDeps) {
    if (deps.initialConfig && !this.readRawConfig()) {
      const merged = validateConfig(deps.initialConfig, DEFAULT_WORKTREE_GC_CONFIG);
      this.writeStateJson(CONFIG_STATE_KEY, merged);
    }
  }

  async waitForIdle(): Promise<void> {
    if (this.activePromise) {
      await this.activePromise.catch(() => {});
    }
  }

  private readStateJson<T>(key: string): T | null {
    const row = this.deps.storage.db
      .prepare('SELECT value FROM runtime_state WHERE key = ?')
      .get(key) as { value: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.value) as T;
    } catch {
      return null;
    }
  }

  private writeStateJson(key: string, value: unknown): void {
    this.deps.storage.db
      .prepare(
        'INSERT INTO runtime_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      )
      .run(key, JSON.stringify(value), this.deps.now());
  }

  private readRawConfig(): Partial<WorktreeGcConfig> | null {
    return this.readStateJson<Partial<WorktreeGcConfig>>(CONFIG_STATE_KEY);
  }

  getConfig(): WorktreeGcConfig {
    const stored = this.readRawConfig();
    if (!stored) {
      return this.deps.initialConfig
        ? validateConfig(this.deps.initialConfig, DEFAULT_WORKTREE_GC_CONFIG)
        : { ...DEFAULT_WORKTREE_GC_CONFIG };
    }
    try {
      return validateConfig(stored, DEFAULT_WORKTREE_GC_CONFIG);
    } catch {
      return { ...DEFAULT_WORKTREE_GC_CONFIG };
    }
  }

  updateConfig(patch: Partial<WorktreeGcConfig>): WorktreeGcConfig {
    const next = validateConfig(patch, this.getConfig());
    this.writeStateJson(CONFIG_STATE_KEY, next);
    this.deps.events.emit({
      type: 'system.worktree_gc_config_updated',
      payload: { ...next },
    });
    return next;
  }

  getLastResult(): WorktreeGcResult | null {
    return this.readStateJson<WorktreeGcResult>(LAST_RESULT_STATE_KEY);
  }

  private measureDatabaseBytes(): number {
    const dir = this.deps.storage.directory;
    if (dir === ':memory:' || !existsSync(dir)) return 0;
    let total = 0;
    for (const file of [
      'agentos.sqlite',
      'agentos.sqlite-wal',
      'agentos.sqlite-shm',
      'storage-lock.sqlite',
      'storage-lock.sqlite-wal',
      'storage-lock.sqlite-shm',
    ]) {
      const full = join(dir, file);
      if (existsSync(full)) {
        try {
          total += lstatSync(full).size;
        } catch {
          // Ignore transient race
        }
      }
    }
    return total;
  }

  private measureLogsBytes(): number {
    const dir = this.deps.storage.directory;
    if (dir === ':memory:') return 0;
    const logsDir = join(dir, 'logs');
    if (!existsSync(logsDir)) return 0;
    return measurePathBytes(logsDir);
  }

  private referencedBlobShas(): Set<string> {
    return new Set(queryReferencedBlobShas(this.deps.storage.db));
  }

  private classifyEntries(config: WorktreeGcConfig, ts: number): {
    entries: WorktreeEntryReport[];
    projectMap: Map<string, { id: string; name: string; workspace_root: string }>;
  } {
    const worktreesRoot = resolve(this.deps.worktreesRoot());
    const projects = this.deps.projects.list();
    const projectMap = new Map(projects.map((p) => [p.id, p]));

    const sessions = this.deps.storage.db
      .prepare('SELECT * FROM sessions ORDER BY created_at DESC')
      .all() as unknown as SessionRow[];
    const sessionByPath = new Map<string, SessionRow>();
    const sessionById = new Map<string, SessionRow>();
    for (const s of sessions) {
      sessionByPath.set(normalizePathKey(s.worktree_path), s);
      sessionById.set(s.id, s);
    }

    // Aggregate run/task status per session (including Eval Bench batch state so completed/cancelled replays don't stay trapped in review_required)
    const runRows = this.deps.storage.db.prepare(`
      SELECT
        r.session_id,
        r.state AS run_state,
        r.created_at AS run_created_at,
        r.ended_at AS run_ended_at,
        t.state AS task_state,
        eb.state AS eval_batch_state
      FROM task_runs r
      JOIN tasks t ON t.id = r.task_id
      LEFT JOIN eval_batch_items ebi ON ebi.run_id = r.id
      LEFT JOIN eval_batches eb ON eb.id = ebi.batch_id
    `).all() as Array<{
      session_id: string;
      run_state: string;
      run_created_at: number;
      run_ended_at: number | null;
      task_state: string;
      eval_batch_state: string | null;
    }>;

    const runsBySession = new Map<string, typeof runRows>();
    for (const row of runRows) {
      const list = runsBySession.get(row.session_id) ?? [];
      list.push(row);
      runsBySession.set(row.session_id, list);
    }

    // Capture non-eval tasks pointing directly at a session via tasks.session_id
    const directTaskStates = this.deps.storage.db.prepare(`
      SELECT
        t.session_id,
        t.state,
        eb.state AS eval_batch_state
      FROM tasks t
      LEFT JOIN eval_batch_items ebi ON ebi.task_id = t.id
      LEFT JOIN eval_batches eb ON eb.id = ebi.batch_id
      WHERE t.session_id IS NOT NULL
    `).all() as Array<{ session_id: string; state: string; eval_batch_state: string | null }>;
    const directTaskBySession = new Map<string, Array<{ state: string; eval_batch_state: string | null }>>();
    for (const row of directTaskStates) {
      const list = directTaskBySession.get(row.session_id) ?? [];
      list.push({ state: row.state, eval_batch_state: row.eval_batch_state });
      directTaskBySession.set(row.session_id, list);
    }

    // Collect all live directories on disk under worktreesRoot plus any session worktree_path existing on disk
    const discoveredPaths = new Map<string, string>();
    if (existsSync(worktreesRoot)) {
      try {
        for (const dirent of readdirSync(worktreesRoot, { withFileTypes: true })) {
          if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
          const full = resolve(worktreesRoot, dirent.name);
          discoveredPaths.set(normalizePathKey(full), full);
        }
      } catch {
        // Ignore transient directory listing error
      }
    }
    for (const s of sessions) {
      const full = resolve(s.worktree_path);
      if (existsSync(full)) {
        discoveredPaths.set(normalizePathKey(full), full);
      }
    }

    const retentionMs = config.retentionHours * 3_600_000;
    const orphanCooldownMs = config.orphanCooldownMinutes * 60_000;
    const entries: WorktreeEntryReport[] = [];

    for (const [normKey, fullPath] of discoveredPaths.entries()) {
      let dirMtimeMs = ts;
      try {
        dirMtimeMs = Math.floor(lstatSync(fullPath).mtimeMs);
      } catch {
        continue;
      }
      const dirName = basename(fullPath);
      const session = sessionByPath.get(normKey) ?? sessionById.get(dirName);
      const bytes = measurePathBytes(fullPath);

      if (!session) {
        const ageMs = Math.max(0, ts - dirMtimeMs);
        const pastCooldown = ageMs >= orphanCooldownMs;
        entries.push({
          path: fullPath,
          dirName,
          sessionId: null,
          projectId: null,
          projectName: null,
          harnessId: null,
          category: pastCooldown ? 'orphan' : 'orphan_cooling',
          reason: pastCooldown
            ? 'Unreferenced worktree directory past orphan cooldown'
            : 'Unreferenced worktree directory still in safety cooldown',
          bytes,
          ageMs,
          lastActivityAt: dirMtimeMs,
          autoReclaimable: pastCooldown,
          manualReclaimable: pastCooldown,
        });
        continue;
      }

      const project = projectMap.get(session.project_id);
      const sessionRuns = runsBySession.get(session.id) ?? [];
      const directStates = directTaskBySession.get(session.id) ?? [];

      // Check active/suspended resource locks first
      const sessLock = this.deps.locks.get(sessionResourceKey(session.id));
      const wtLock = project
        ? this.deps.locks.get(worktreeResourceKey(project.workspace_root, session.worktree_path))
        : undefined;
      const hasLiveLock = Boolean(
        (sessLock && sessLock.state !== 'free' && sessLock.lease_until > ts)
        || (wtLock && wtLock.state !== 'free' && wtLock.lease_until > ts),
      );

      const isFinishedEvalBatch = (batchState: string | null): boolean =>
        batchState === 'completed' || batchState === 'cancelled';

      const hasActiveRun = sessionRuns.some((r) =>
        r.run_state === 'queued' || r.run_state === 'running' || r.run_state === 'waiting_approval',
      );
      const hasReviewRequiredTask = sessionRuns.some(
        (r) => r.task_state === 'review_required' && !isFinishedEvalBatch(r.eval_batch_state),
      ) || directStates.some(
        (d) => d.state === 'review_required' && !isFinishedEvalBatch(d.eval_batch_state),
      );
      const hasResumableInterruptedRun = sessionRuns.some(
        (r) =>
          r.run_state === 'interrupted'
          && r.task_state !== 'completed'
          && r.task_state !== 'cancelled'
          && !isFinishedEvalBatch(r.eval_batch_state),
      );

      const lastActivityAt = sessionRuns.reduce(
        (acc, r) => Math.max(acc, r.run_ended_at ?? r.run_created_at),
        session.created_at,
      );
      const ageMs = Math.max(0, ts - lastActivityAt);

      let category: WorktreeCategory;
      let reason: string;
      let autoReclaimable = false;
      let manualReclaimable = false;

      if (hasLiveLock || hasActiveRun) {
        category = 'active';
        reason = hasActiveRun
          ? 'Session has queued, running, or waiting_approval run'
          : 'Session or worktree resource lock is held';
      } else if (hasReviewRequiredTask) {
        category = 'review_required';
        reason = 'Associated task is awaiting owner delivery review (review_required)';
        manualReclaimable = true;
      } else if (hasResumableInterruptedRun) {
        category = 'interrupted';
        reason = 'Interrupted run preserved for L1 in-place session resume (manual GC degrades cleanly to L2)';
        manualReclaimable = true;
      } else if (ageMs >= retentionMs) {
        category = 'reclaimable';
        reason = `Terminal session past ${config.retentionHours}h retention window (history preserved in Git tree/ckpt)`;
        autoReclaimable = true;
        manualReclaimable = true;
      } else {
        category = 'retention';
        reason = `Terminal session within ${config.retentionHours}h retention window`;
        autoReclaimable = false;
        manualReclaimable = true;
      }

      entries.push({
        path: fullPath,
        dirName,
        sessionId: session.id,
        projectId: session.project_id,
        projectName: project?.name ?? null,
        harnessId: session.harness_id,
        category,
        reason,
        bytes,
        ageMs,
        lastActivityAt,
        autoReclaimable,
        manualReclaimable,
      });
    }

    entries.sort((a, b) => b.bytes - a.bytes || b.ageMs - a.ageMs);
    return { entries, projectMap };
  }

  inspect(): StorageOverviewReport {
    const ts = this.deps.now();
    const config = this.getConfig();
    const worktreesRoot = resolve(this.deps.worktreesRoot());
    const { entries } = this.classifyEntries(config, ts);

    let totalBytes = 0;
    let activeCount = 0;
    let activeBytes = 0;
    let reviewRequiredCount = 0;
    let reviewRequiredBytes = 0;
    let interruptedCount = 0;
    let interruptedBytes = 0;
    let retentionCount = 0;
    let retentionBytes = 0;
    let reclaimableCount = 0;
    let reclaimableBytes = 0;
    let orphanCount = 0;
    let orphanBytes = 0;

    const byProjectMap = new Map<string, ProjectWorktreeSummary>();

    for (const e of entries) {
      totalBytes += e.bytes;
      switch (e.category) {
        case 'active':
          activeCount += 1;
          activeBytes += e.bytes;
          break;
        case 'review_required':
          reviewRequiredCount += 1;
          reviewRequiredBytes += e.bytes;
          break;
        case 'interrupted':
          interruptedCount += 1;
          interruptedBytes += e.bytes;
          break;
        case 'retention':
          retentionCount += 1;
          retentionBytes += e.bytes;
          break;
        case 'reclaimable':
          reclaimableCount += 1;
          reclaimableBytes += e.bytes;
          break;
        case 'orphan':
          orphanCount += 1;
          orphanBytes += e.bytes;
          reclaimableCount += 1;
          reclaimableBytes += e.bytes;
          break;
        case 'orphan_cooling':
          orphanCount += 1;
          orphanBytes += e.bytes;
          break;
      }

      if (e.projectId) {
        const cur = byProjectMap.get(e.projectId) ?? {
          projectId: e.projectId,
          projectName: e.projectName ?? e.projectId.slice(0, 8),
          count: 0,
          bytes: 0,
          reclaimableCount: 0,
          reclaimableBytes: 0,
        };
        cur.count += 1;
        cur.bytes += e.bytes;
        if (e.autoReclaimable) {
          cur.reclaimableCount += 1;
          cur.reclaimableBytes += e.bytes;
        }
        byProjectMap.set(e.projectId, cur);
      }
    }

    const databaseBytes = this.measureDatabaseBytes();
    const logsBytes = this.measureLogsBytes();
    const blobs: BlobStats = this.deps.blobs
      ? this.deps.blobs.stats(this.referencedBlobShas())
      : { totalCount: 0, totalBytes: 0, orphanCount: 0, orphanBytes: 0 };
    const blobsBytes = blobs.totalBytes;
    const totalManagedBytes = totalBytes + databaseBytes + logsBytes + blobsBytes;
    const warning = totalBytes >= config.warnDiskMb * 1024 * 1024;

    return {
      measuredAt: ts,
      dataDir: this.deps.storage.directory,
      worktreesRoot,
      databaseBytes,
      logsBytes,
      blobsBytes,
      blobs,
      totalManagedBytes,
      warning,
      config,
      lastGc: this.getLastResult(),
      worktrees: {
        totalCount: entries.length,
        totalBytes,
        activeCount,
        activeBytes,
        reviewRequiredCount,
        reviewRequiredBytes,
        interruptedCount,
        interruptedBytes,
        retentionCount,
        retentionBytes,
        reclaimableCount,
        reclaimableBytes,
        orphanCount,
        orphanBytes,
        byProject: [...byProjectMap.values()].sort((a, b) => b.bytes - a.bytes),
        entries,
      },
    };
  }

  /**
   * Executes Worktree GC safely:
   * - Never deletes `active` worktrees or worktrees holding active/suspended locks
   * - By default (`auto` / conservative manual): removes only `reclaimable` (terminal past retention) + `orphan`
   * - With `includeRetentionWindow: true`: also removes terminal worktrees still within the retention window
   * - With `includeReviewRequired: true`: also removes `review_required` and `interrupted` worktrees (history remains in Git objects; resume falls back to L2)
   */
  async gc(options: WorktreeGcOptions = {}): Promise<WorktreeGcResult> {
    if (this.gcInFlight) {
      throw new CoreError(409, 'Worktree GC is already running');
    }
    this.gcInFlight = true;
    const ts = this.deps.now();
    const dryRun = Boolean(options.dryRun);
    const includeRetentionWindow = Boolean(options.includeRetentionWindow);
    const includeReviewRequired = Boolean(options.includeReviewRequired);
    const trigger = options.trigger ?? 'manual';

    try {
      const config = this.getConfig();
      const worktreesRoot = resolve(this.deps.worktreesRoot());
      const { entries, projectMap } = this.classifyEntries(config, ts);

      const candidates = entries.filter((e) => {
        if (e.category === 'active' || e.category === 'orphan_cooling') return false;
        if (e.category === 'reclaimable' || e.category === 'orphan') return true;
        if (e.category === 'retention') return includeRetentionWindow;
        if (e.category === 'review_required' || e.category === 'interrupted') return includeReviewRequired;
        return false;
      });

      const blobMinAgeMs = includeRetentionWindow
        ? config.orphanCooldownMinutes * 60_000
        : Math.max(config.retentionHours * 3_600_000, config.orphanCooldownMinutes * 60_000);

      const activeRunIds = this.activeRunIdSet();
      const sandboxMinAgeMs = config.orphanCooldownMinutes * 60_000;

      if (dryRun) {
        const blobPreview = this.deps.blobs
          ? this.deps.blobs.gcOrphans(this.referencedBlobShas(), { minAgeMs: blobMinAgeMs, now: ts, dryRun: true })
          : { candidateCount: 0, removedCount: 0, reclaimedBytes: 0, skippedCount: 0, errors: [] };
        const sandboxPreview = this.deps.sandbox
          ? await this.deps.sandbox.gcOrphans(activeRunIds, { dryRun: true, minAgeMs: sandboxMinAgeMs }).catch(() => null)
          : null;
        return {
          ranAt: ts,
          trigger,
          dryRun: true,
          includeRetentionWindow,
          includeReviewRequired,
          candidateCount: candidates.length,
          removedCount: 0,
          reclaimedBytes: candidates.reduce((acc, e) => acc + e.bytes, 0),
          skippedCount: entries.length - candidates.length,
          removedPaths: candidates.map((c) => c.path),
          errors: [],
          prunedProjects: 0,
          blobsRemovedCount: blobPreview.candidateCount,
          blobsReclaimedBytes: blobPreview.reclaimedBytes,
          containersRemovedCount: sandboxPreview?.candidateContainers ?? 0,
          volumesRemovedCount: sandboxPreview?.candidateVolumes ?? 0,
        };
      }

      const removedPaths: string[] = [];
      const errors: Array<{ path: string; message: string }> = [];
      const touchedProjectIds = new Set<string>();
      let removedOrphan = false;
      let reclaimedBytes = 0;
      let skippedCount = entries.length - candidates.length;

      for (const entry of candidates) {
        if (!entry.sessionId) {
          // Orphan directory: strictly enforce containment inside worktreesRoot and verify no DB row raced in
          if (!isPathWithin(worktreesRoot, entry.path) || normalizePathKey(worktreesRoot) === normalizePathKey(entry.path)) {
            skippedCount += 1;
            continue;
          }
          const racedSession = this.deps.storage.db
            .prepare('SELECT id FROM sessions WHERE id = ? OR worktree_path = ?')
            .get(entry.dirName, entry.path) as { id: string } | undefined;
          if (racedSession) {
            skippedCount += 1;
            continue;
          }
          try {
            await rm(entry.path, { recursive: true, force: true });
            removedPaths.push(entry.path);
            removedOrphan = true;
            reclaimedBytes += entry.bytes;
          } catch (err) {
            errors.push({ path: entry.path, message: err instanceof Error ? err.message : String(err) });
          }
          continue;
        }

        const project = entry.projectId ? projectMap.get(entry.projectId) : undefined;
        const sessKey = sessionResourceKey(entry.sessionId);
        const wtKey = project ? worktreeResourceKey(project.workspace_root, entry.path) : null;

        // Use the session's latest run_id as lock holder so FOREIGN KEY(run_id) REFERENCES task_runs(id) is respected
        const latestRunRow = this.deps.storage.db
          .prepare('SELECT id FROM task_runs WHERE session_id = ? ORDER BY created_at DESC LIMIT 1')
          .get(entry.sessionId) as { id: string } | undefined;
        const gcHolder = latestRunRow?.id ?? null;

        let sessToken: number | null = null;
        let wtToken: number | null = null;
        if (gcHolder) {
          const sessLock = this.deps.locks.acquire(sessKey, gcHolder, 30_000);
          if (!sessLock.acquired) {
            skippedCount += 1;
            continue;
          }
          sessToken = sessLock.token;
          if (wtKey) {
            const wtLock = this.deps.locks.acquire(wtKey, gcHolder, 30_000);
            if (!wtLock.acquired) {
              this.deps.locks.release(sessKey, gcHolder, sessToken);
              skippedCount += 1;
              continue;
            }
            wtToken = wtLock.token;
          }
        } else {
          // Session has 0 runs; verify no lock is held before removing
          const curSess = this.deps.locks.get(sessKey);
          const curWt = wtKey ? this.deps.locks.get(wtKey) : undefined;
          const nowTs = this.deps.now();
          if (
            (curSess && curSess.state !== 'free' && curSess.lease_until > nowTs)
            || (curWt && curWt.state !== 'free' && curWt.lease_until > nowTs)
          ) {
            skippedCount += 1;
            continue;
          }
        }

        try {
          // Double-check DB inside exclusive lock so we never race a concurrent resume/run start
          const liveRun = this.deps.storage.db.prepare(`
            SELECT id FROM task_runs
            WHERE session_id = ? AND state IN ('queued', 'running', 'waiting_approval')
            LIMIT 1
          `).get(entry.sessionId) as { id: string } | undefined;
          if (liveRun) {
            skippedCount += 1;
            continue;
          }

          if (project && existsSync(project.workspace_root)) {
            await this.deps.ledger.removeWorktree(project.workspace_root, entry.path);
            touchedProjectIds.add(project.id);
          } else if (isPathWithin(worktreesRoot, entry.path)) {
            await rm(entry.path, { recursive: true, force: true });
          }

          this.deps.storage.db.prepare("UPDATE sessions SET status = 'closed' WHERE id = ?").run(entry.sessionId);
          removedPaths.push(entry.path);
          reclaimedBytes += entry.bytes;
        } catch (err) {
          errors.push({ path: entry.path, message: err instanceof Error ? err.message : String(err) });
        } finally {
          if (gcHolder && wtKey && wtToken !== null) {
            this.deps.locks.release(wtKey, gcHolder, wtToken);
          }
          if (gcHolder && sessToken !== null) {
            this.deps.locks.release(sessKey, gcHolder, sessToken);
          }
        }
      }

      // Prune Git worktree admin metadata on affected (or all, if orphans were removed) projects
      const projectsToPrune = removedOrphan
        ? [...projectMap.values()]
        : [...touchedProjectIds].map((id) => projectMap.get(id)).filter((p): p is NonNullable<typeof p> => Boolean(p));

      let prunedProjects = 0;
      for (const proj of projectsToPrune) {
        if (!existsSync(proj.workspace_root)) continue;
        try {
          await runGit(proj.workspace_root, ['worktree', 'prune']);
          prunedProjects += 1;
        } catch {
          // Non-fatal prune failure
        }
      }

      const blobGc = this.deps.blobs
        ? this.deps.blobs.gcOrphans(this.referencedBlobShas(), { minAgeMs: blobMinAgeMs, now: ts, dryRun: false })
        : { candidateCount: 0, removedCount: 0, reclaimedBytes: 0, skippedCount: 0, errors: [] };
      for (const bErr of blobGc.errors) {
        errors.push({ path: `blobs/${bErr.sha256.slice(0, 2)}/${bErr.sha256}.txt`, message: bErr.message });
      }

      const sandboxGc = this.deps.sandbox
        ? await this.deps.sandbox.gcOrphans(activeRunIds, { dryRun: false, minAgeMs: sandboxMinAgeMs }).catch(() => null)
        : null;
      if (sandboxGc) {
        for (const sErr of sandboxGc.errors) {
          errors.push({ path: `sandbox/${sErr.target}`, message: sErr.message });
        }
      }

      const result: WorktreeGcResult = {
        ranAt: ts,
        trigger,
        dryRun: false,
        includeRetentionWindow,
        includeReviewRequired,
        candidateCount: candidates.length,
        removedCount: removedPaths.length,
        reclaimedBytes,
        skippedCount,
        removedPaths,
        errors,
        prunedProjects,
        blobsRemovedCount: blobGc.removedCount,
        blobsReclaimedBytes: blobGc.reclaimedBytes,
        containersRemovedCount: sandboxGc?.removedContainers.length ?? 0,
        volumesRemovedCount: sandboxGc?.removedVolumes.length ?? 0,
      };

      this.writeStateJson(LAST_RESULT_STATE_KEY, result);
      if (
        result.removedCount > 0
        || result.blobsRemovedCount > 0
        || (result.containersRemovedCount ?? 0) > 0
        || (result.volumesRemovedCount ?? 0) > 0
        || trigger === 'manual'
      ) {
        this.deps.events.emit({
          type: 'system.worktree_gc_completed',
          payload: {
            trigger,
            removedCount: result.removedCount,
            reclaimedBytes: result.reclaimedBytes,
            blobsRemovedCount: result.blobsRemovedCount,
            blobsReclaimedBytes: result.blobsReclaimedBytes,
            containersRemovedCount: result.containersRemovedCount ?? 0,
            volumesRemovedCount: result.volumesRemovedCount ?? 0,
            skippedCount: result.skippedCount,
            errorCount: result.errors.length,
          },
        });
      }
      return result;
    } finally {
      this.gcInFlight = false;
    }
  }

  private activeRunIdSet(): Set<string> {
    const rows = this.deps.storage.db
      .prepare("SELECT id FROM task_runs WHERE state IN ('starting', 'running', 'waiting_approval')")
      .all() as Array<{ id: string }>;
    return new Set(rows.map((r) => r.id));
  }

  async inspectWithSandbox(): Promise<StorageOverviewReport> {
    const base = this.inspect();
    if (!this.deps.sandbox) return base;
    const cooldownMs = base.config.orphanCooldownMinutes * 60_000;
    const sandbox = await this.deps.sandbox
      .inspectResources(this.activeRunIdSet(), cooldownMs)
      .catch(() => undefined);
    return sandbox ? { ...base, sandbox } : base;
  }

  /**
   * Periodic hook invoked from ControlPlane.tick(). Runs conservative auto-GC when interval elapses.
   */
  maybeAutoSweep(restarting = false): void {
    if (this.gcInFlight) return;
    const config = this.getConfig();
    if (!config.autoEnabled) return;
    const ts = this.deps.now();
    // On initial boot tick, establish baseline clock rather than racing startup/short-lived processes
    if (restarting || this.lastAutoSweepAt === 0) {
      this.lastAutoSweepAt = ts;
      return;
    }
    const intervalMs = config.intervalMinutes * 60_000;
    if (ts - this.lastAutoSweepAt < intervalMs) {
      return;
    }
    this.lastAutoSweepAt = ts;
    const p = this.gc({ trigger: 'auto' })
      .catch(() => {
        // Never crash background loop
      })
      .finally(() => {
        if (this.activePromise === p) this.activePromise = null;
      });
    this.activePromise = p;
  }
}
