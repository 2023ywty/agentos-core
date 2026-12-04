import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { CoreError } from '../src/domain/errors.js';
import { worktreeResourceKey } from '../src/domain/resource-key.js';
import { openMemoryStorage } from '../src/storage/database.js';
import { ResourceLockManager } from '../src/storage/locks.js';
import { HarnessRegistry, ProjectRegistry } from '../src/storage/registries.js';

describe('ResourceLockManager fencing invariants', () => {
  function seedTwoRuns() {
    let clock = 1_000_000;
    const now = () => clock;
    const advance = (ms: number) => { clock += ms; };
    const storage = openMemoryStorage();
    const proj = new ProjectRegistry(storage, now).register('/repo/locks', 'locks');
    new HarnessRegistry(storage, now).create({ id: 'h1', adapterKind: 'fake', name: 'H1', binOrUrl: 'fake' });
    const s1 = randomUUID();
    const s2 = randomUUID();
    const t1 = randomUUID();
    const r1 = randomUUID();
    const r2 = randomUUID();
    storage.db.prepare("INSERT INTO sessions VALUES (?, ?, 'h1', NULL, NULL, '/wt/1', NULL, 'open', ?)").run(s1, proj.id, now());
    storage.db.prepare("INSERT INTO sessions VALUES (?, ?, 'h1', NULL, NULL, '/wt/2', NULL, 'open', ?)").run(s2, proj.id, now());
    storage.db.prepare("INSERT INTO tasks VALUES (?, ?, ?, 'T', 'd', '', 'evidence-review', 'b', 'queued', 1, ?)").run(t1, proj.id, s1, now());
    const ins = storage.db.prepare(`
      INSERT INTO task_runs (id, project_id, task_id, session_id, attempt_no, run_base, harness_id, harness_version, harness_bin_version, state, instruction, stop_requested, created_at)
      VALUES (?, ?, ?, ?, ?, 'b', 'h1', 1, '1', 'running', 'go', 0, ?)
    `);
    ins.run(r1, proj.id, t1, s1, 1, now());
    ins.run(r2, proj.id, t1, s2, 2, now());
    return { storage, locks: new ResourceLockManager(storage, now), now, advance, r1, r2 };
  }

  it('maintains monotonic fencing tokens even after release and GC of old free lock rows', () => {
    const { storage, locks, advance, r1, r2 } = seedTwoRuns();
    try {
      const key = 'worktree:/repo/locks/wt1';
      const a1 = locks.acquire(key, r1, 10_000);
      assert.equal(a1.acquired, true);
      assert.equal(a1.token, 1);

      // Competing acquire blocked while held
      const blocked = locks.acquire(key, r2, 10_000);
      assert.equal(blocked.acquired, false);

      // Release transitions to 'free' with run_id=NULL
      assert.equal(locks.release(key, r1, a1.token), true);
      const freed = locks.get(key);
      assert.equal(freed?.state, 'free');
      assert.equal(freed?.run_id, null);

      // Advance 8 days and GC the free lock row — epoch must NOT reset!
      advance(8 * 24 * 60 * 60 * 1000);
      assert.equal(locks.gcFreeLocks(), 1);
      assert.equal(locks.get(key), undefined);
      assert.equal(locks.currentEpoch(key), 1);

      // Next acquire gets token 2 (never resets to 1!)
      const a2 = locks.acquire(key, r2, 10_000);
      assert.equal(a2.acquired, true);
      assert.equal(a2.token, 2);
      assert.throws(() => locks.assertFence(key, r1, 1), (err: unknown) => err instanceof CoreError && err.denial === 'lock_fenced');
      locks.assertFence(key, r2, 2);
    } finally {
      storage.close();
    }
  });

  it('keeps suspended lock exclusive until lease expiry, then fences stale holder on takeover', () => {
    const { storage, locks, advance, r1, r2 } = seedTwoRuns();
    try {
      const key = 'session:s1';
      const a1 = locks.acquire(key, r1, 5_000);
      assert.equal(a1.acquired, true);
      assert.equal(locks.suspend(key, r1, a1.token, 10_000), true);

      // Suspended lock still blocks r2 and rejects writes from r1 while suspended
      assert.equal(locks.acquire(key, r2, 5_000).acquired, false);
      assert.throws(() => locks.assertFence(key, r1, a1.token), (err: unknown) => err instanceof CoreError && err.denial === 'lock_fenced');

      // Lease expires -> r2 takes over with token 2; r1 resume fails & fence rejects
      advance(11_000);
      const a2 = locks.acquire(key, r2, 5_000);
      assert.equal(a2.acquired, true);
      assert.equal(a2.token, 2);
      assert.equal(locks.resume(key, r1, a1.token, 5_000), false);
      assert.throws(() => locks.assertFence(key, r1, a1.token), (err: unknown) => err instanceof CoreError && err.denial === 'lock_fenced');
      locks.assertFence(key, r2, a2.token);
    } finally {
      storage.close();
    }
  });

  it('folds Windows drive and path casing into identical worktree resource keys', () => {
    const k1 = worktreeResourceKey('C:\\AiSpace\\Repo\\', 'Sub\\Dir', 'win32');
    const k2 = worktreeResourceKey('c:/aispace/repo', 'sub/dir/', 'win32');
    assert.equal(k1, k2);
  });
});
