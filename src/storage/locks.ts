import { CoreError } from '../domain/errors.js';
import type { ResourceLockRow } from '../domain/types.js';
import type { StorageDatabase } from './database.js';

export type AcquireLockResult =
  | { acquired: true; token: number; leaseUntil: number }
  | { acquired: false; holderRunId: string | null; state: ResourceLockRow['state']; leaseUntil: number };

const DEFAULT_GC_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export class ResourceLockManager {
  constructor(
    private readonly storage: StorageDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  acquire(resourceKey: string, runId: string, leaseMs: number): AcquireLockResult {
    if (!Number.isFinite(leaseMs) || leaseMs <= 0) {
      throw new CoreError(422, 'Lock lease duration must be positive');
    }
    return this.storage.transaction(() => {
      const ts = this.now();
      const existing = this.storage.db
        .prepare('SELECT * FROM resource_locks WHERE resource_key = ?')
        .get(resourceKey) as ResourceLockRow | undefined;

      if (existing && existing.state !== 'free' && existing.lease_until > ts) {
        return {
          acquired: false,
          holderRunId: existing.run_id,
          state: existing.state,
          leaseUntil: existing.lease_until,
        };
      }

      const epochRow = this.storage.db.prepare(`
        INSERT INTO resource_epochs (resource_key, last_token) VALUES (?, 1)
        ON CONFLICT(resource_key) DO UPDATE SET last_token = last_token + 1
        RETURNING last_token
      `).get(resourceKey) as { last_token: number };
      const token = Number(epochRow.last_token);
      const leaseUntil = ts + leaseMs;

      this.storage.db.prepare(`
        INSERT INTO resource_locks (resource_key, run_id, fencing_token, lease_until, state)
        VALUES (?, ?, ?, ?, 'held')
        ON CONFLICT(resource_key) DO UPDATE SET
          run_id = excluded.run_id,
          fencing_token = excluded.fencing_token,
          lease_until = excluded.lease_until,
          state = 'held'
      `).run(resourceKey, runId, token, leaseUntil);

      return { acquired: true, token, leaseUntil };
    });
  }

  renew(resourceKey: string, runId: string, token: number, leaseMs: number): boolean {
    const ts = this.now();
    const res = this.storage.db.prepare(`
      UPDATE resource_locks
      SET lease_until = ?
      WHERE resource_key = ? AND run_id = ? AND fencing_token = ?
        AND state IN ('held', 'suspended') AND lease_until > ?
    `).run(ts + leaseMs, resourceKey, runId, token, ts);
    return Number(res.changes) === 1;
  }

  /**
   * Transitions a held lock to suspended during human approval wait.
   * Global concurrency slot is released by scheduler, while session/worktree lock remains held.
   */
  suspend(resourceKey: string, runId: string, token: number, suspendLeaseMs: number): boolean {
    const ts = this.now();
    const res = this.storage.db.prepare(`
      UPDATE resource_locks
      SET state = 'suspended', lease_until = ?
      WHERE resource_key = ? AND run_id = ? AND fencing_token = ?
        AND state = 'held' AND lease_until > ?
    `).run(ts + suspendLeaseMs, resourceKey, runId, token, ts);
    return Number(res.changes) === 1;
  }

  resume(resourceKey: string, runId: string, token: number, leaseMs: number): boolean {
    const ts = this.now();
    const res = this.storage.db.prepare(`
      UPDATE resource_locks
      SET state = 'held', lease_until = ?
      WHERE resource_key = ? AND run_id = ? AND fencing_token = ?
        AND state = 'suspended' AND lease_until > ?
    `).run(ts + leaseMs, resourceKey, runId, token, ts);
    return Number(res.changes) === 1;
  }

  /**
   * Mandatory write-fence check before mutating disk/worktree state.
   * Throws CoreError(409, ..., 'lock_fenced') if ownership or token no longer matches.
   */
  assertFence(resourceKey: string, runId: string, token: number): void {
    const ts = this.now();
    const res = this.storage.db.prepare(`
      UPDATE resource_locks
      SET lease_until = lease_until
      WHERE resource_key = ? AND run_id = ? AND fencing_token = ?
        AND state = 'held' AND lease_until > ?
    `).run(resourceKey, runId, token, ts);
    if (Number(res.changes) !== 1) {
      throw new CoreError(409, `Fencing check failed for ${resourceKey} (fenced)`, 'lock_fenced');
    }
  }

  /**
   * Releases lock into 'free' state with run_id = NULL.
   * Never resets resource_epochs.
   */
  release(resourceKey: string, runId: string, token: number): boolean {
    const res = this.storage.db.prepare(`
      UPDATE resource_locks
      SET state = 'free', run_id = NULL, lease_until = ?
      WHERE resource_key = ? AND run_id = ? AND fencing_token = ?
        AND state IN ('held', 'suspended')
    `).run(this.now(), resourceKey, runId, token);
    return Number(res.changes) === 1;
  }

  /**
   * Forces release of locks held by a specific run (e.g., on crash recovery).
   */
  releaseAllForRun(runId: string): number {
    const res = this.storage.db.prepare(`
      UPDATE resource_locks
      SET state = 'free', run_id = NULL, lease_until = ?
      WHERE run_id = ? AND state IN ('held', 'suspended')
    `).run(this.now(), runId);
    return Number(res.changes);
  }

  get(resourceKey: string): ResourceLockRow | undefined {
    return this.storage.db
      .prepare('SELECT * FROM resource_locks WHERE resource_key = ?')
      .get(resourceKey) as ResourceLockRow | undefined;
  }

  currentEpoch(resourceKey: string): number {
    const row = this.storage.db
      .prepare('SELECT last_token FROM resource_epochs WHERE resource_key = ?')
      .get(resourceKey) as { last_token: number } | undefined;
    return Number(row?.last_token ?? 0);
  }

  /**
   * GC only removes old free lock rows; resource_epochs is NEVER deleted.
   */
  gcFreeLocks(olderThanMs: number = DEFAULT_GC_AGE_MS): number {
    const cutoff = this.now() - olderThanMs;
    const res = this.storage.db.prepare(
      "DELETE FROM resource_locks WHERE state = 'free' AND lease_until < ?",
    ).run(cutoff);
    return Number(res.changes);
  }
}
