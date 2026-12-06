import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { canonicalDigest, canonicalJson } from '../src/domain/canonical-json.js';
import { openMemoryStorage } from '../src/storage/database.js';
import { HarnessRegistry, ProjectRegistry } from '../src/storage/registries.js';
import { APPLICATION_ID, assertStorageSchema, migrateSchema, SCHEMA_VERSION } from '../src/storage/schema.js';

describe('Schema v200 single-version invariants & canonical digest', () => {
  it('fails closed with rebuild guidance when opening legacy v1.x (user_version 1..6) databases', () => {
    for (const legacyVersion of [1, 4, 5, 6]) {
      const db = new DatabaseSync(':memory:');
      try {
        db.exec(`PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${legacyVersion};`);
        assert.throws(() => migrateSchema(db), /Legacy AgentOS v1\.x.*agentos\.sqlite/i);
        assert.throws(() => assertStorageSchema(db), /Legacy AgentOS v1\.x.*agentos\.sqlite/i);
      } finally {
        db.close();
      }
    }
  });

  it('produces identical canonical JSON and SHA-256 regardless of nested key order', () => {
    const a = { z: 1, nested: { b: true, a: [3, { y: 'hi', x: 0 }] }, a: 'first' };
    const b = { a: 'first', nested: { a: [3, { x: 0, y: 'hi' }], b: true }, z: 1 };
    assert.equal(canonicalJson(a), canonicalJson(b));
    assert.equal(canonicalDigest(a), canonicalDigest(b));
  });

  it('enforces STRICT tables, partial unique indexes, lock CHECKs, composite experiment FK, and fail-closed capabilities', () => {
    const storage = openMemoryStorage();
    try {
      assert.equal(assertStorageSchema(storage.db), SCHEMA_VERSION);
      assert.equal(SCHEMA_VERSION, 201);
      const countRow = storage.db
        .prepare("SELECT COUNT(*) AS cnt FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .get() as { cnt: number };
      assert.equal(Number(countRow.cnt), 34);

      const projects = new ProjectRegistry(storage);
      const harnesses = new HarnessRegistry(storage);
      const proj = projects.register('/repo/demo', 'demo');
      const h1 = harnesses.create({ id: 'h1', adapterKind: 'fake', name: 'H1', binOrUrl: 'fake' });

      // Capabilities fail-closed when missing (directDiskWriteBypass=true!), isolated by env
      const unmeasured = harnesses.lookupCapabilities(h1.harnessId, '1.0.0', 'win32');
      assert.equal(unmeasured.measured, false);
      assert.equal(unmeasured.fsDelegate, false);
      assert.equal(unmeasured.directDiskWriteBypass, true);
      assert.equal(unmeasured.sessionLoad, false);

      harnesses.recordCapabilities({
        harnessId: h1.harnessId,
        versionId: '1.0.0',
        env: 'linux',
        fsDelegate: true,
        directDiskWriteBypass: false,
        terminalDelegate: true,
        sessionLoad: true,
        sessionResume: false,
        evidenceRef: 'probes/artifacts/linux.jsonl',
      });
      const linuxCaps = harnesses.lookupCapabilities(h1.harnessId, '1.0.0', 'linux');
      assert.equal(linuxCaps.fsDelegate, true);
      assert.equal(linuxCaps.directDiskWriteBypass, false);
      assert.equal(harnesses.lookupCapabilities(h1.harnessId, '1.0.0', 'win32').measured, false);
      assert.equal(harnesses.lookupCapabilities(h1.harnessId, '1.0.0', 'win32').directDiskWriteBypass, true);

      // Setup two runs & two experiment groups
      const ts = Date.now();
      const s1 = randomUUID();
      const s2 = randomUUID();
      const t1 = randomUUID();
      const g1 = randomUUID();
      const g2 = randomUUID();
      const r1 = randomUUID();
      const r2 = randomUUID();

      storage.db.prepare(
        "INSERT INTO sessions VALUES (?, ?, 'h1', NULL, NULL, '/wt/1', NULL, 'open', ?)",
      ).run(s1, proj.id, ts);
      storage.db.prepare(
        "INSERT INTO sessions VALUES (?, ?, 'h1', NULL, NULL, '/wt/2', NULL, 'open', ?)",
      ).run(s2, proj.id, ts);
      storage.db.prepare(
        "INSERT INTO tasks VALUES (?, ?, ?, 'T1', 'desc', '', 'evidence-review', 'base1', 'queued', 1, ?)",
      ).run(t1, proj.id, s1, ts);
      storage.db.prepare("INSERT INTO experiment_groups VALUES (?, ?, 'base1', 1, 'owner', ?, NULL, NULL)").run(g1, t1, ts);
      storage.db.prepare("INSERT INTO experiment_groups VALUES (?, ?, 'base1', 1, 'owner', ?, NULL, NULL)").run(g2, t1, ts);

      const insertRun = storage.db.prepare(`
        INSERT INTO task_runs (
          id, project_id, task_id, session_id, attempt_no, run_base, experiment_group_id,
          harness_id, harness_version, harness_bin_version, state, instruction, stop_requested, created_at
        ) VALUES (?, ?, ?, ?, ?, 'base1', ?, 'h1', 1, '1.0.0', 'succeeded', 'go', 0, ?)
      `);
      insertRun.run(r1, proj.id, t1, s1, 1, g1, ts);
      insertRun.run(r2, proj.id, t1, s2, 2, g2, ts);

      // Composite FK must reject setting g1.winning_run_id = r2 (belongs to g2)!
      assert.throws(() => {
        storage.db.prepare('UPDATE experiment_groups SET winning_run_id = ? WHERE id = ?').run(r2, g1);
      });
      // Must accept setting g1.winning_run_id = r1 (belongs to g1)!
      storage.db.prepare('UPDATE experiment_groups SET winning_run_id = ? WHERE id = ?').run(r1, g1);

      // Approvals partial unique indexes: same digest tool_call across two runs succeeds
      const digest = canonicalDigest({ cmd: 'npm test' });
      const insertApp = storage.db.prepare(`
        INSERT INTO approvals (id, run_id, kind, seq, subject_digest, approval_base, effect_class, state, expires_at)
        VALUES (?, ?, ?, ?, ?, 'base1', 'in-worktree', 'pending', ?)
      `);
      insertApp.run(randomUUID(), r1, 'tool_call', 1, digest, ts + 60_000);
      insertApp.run(randomUUID(), r2, 'tool_call', 1, digest, ts + 60_000);
      insertApp.run(randomUUID(), r1, 'tool_call', 2, digest, ts + 60_000);

      // Second proposal_write on same run must fail unique index
      insertApp.run(randomUUID(), r1, 'proposal_write', 1, digest, ts + 60_000);
      assert.throws(() => {
        insertApp.run(randomUUID(), r1, 'proposal_write', 2, digest, ts + 60_000);
      });

      // resource_locks CHECK: state='free' with non-null run_id rejected
      assert.throws(() => {
        storage.db.prepare("INSERT INTO resource_locks VALUES ('session:x', ?, 1, ?, 'free')").run(r1, ts);
      });

      // task_run_events UNIQUE(run_id, seq), evidence_source CHECK & blob_sha length CHECK
      storage.db.prepare(
        "INSERT INTO task_run_events (id, run_id, seq, kind, evidence_source, tree_sha, blob_sha, payload_json, ignored_touched_json, created_at) VALUES (?, ?, 1, 'message', 'client-executed', NULL, NULL, '{}', NULL, ?)",
      ).run(randomUUID(), r1, ts);
      assert.throws(() => {
        storage.db.prepare(
          "INSERT INTO task_run_events (id, run_id, seq, kind, evidence_source, tree_sha, blob_sha, payload_json, ignored_touched_json, created_at) VALUES (?, ?, 1, 'message', 'client-executed', NULL, NULL, '{}', NULL, ?)",
        ).run(randomUUID(), r1, ts);
      });
      assert.throws(() => {
        storage.db.prepare(
          "INSERT INTO task_run_events (id, run_id, seq, kind, evidence_source, tree_sha, blob_sha, payload_json, ignored_touched_json, created_at) VALUES (?, ?, 2, 'message', 'unknown-source', NULL, NULL, '{}', NULL, ?)",
        ).run(randomUUID(), r1, ts);
      });
      assert.throws(() => {
        storage.db.prepare(
          "INSERT INTO task_run_events (id, run_id, seq, kind, evidence_source, tree_sha, blob_sha, payload_json, ignored_touched_json, created_at) VALUES (?, ?, 2, 'message', 'client-executed', NULL, 'too-short', '{}', NULL, ?)",
        ).run(randomUUID(), r1, ts);
      });
    } finally {
      storage.close();
    }
  });
});
