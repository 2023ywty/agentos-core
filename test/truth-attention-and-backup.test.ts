import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { startServer } from '../src/api/server.js';
import { FeishuChannelService } from '../src/channels/feishu/service.js';
import { ControlPlane } from '../src/core/control-plane.js';
import { computeTruthVerdict } from '../src/core/truth-grader.js';
import { currentEnvPlatform, type ProjectTruthProfile } from '../src/domain/types.js';
import { RuntimeAdapterRegistry } from '../src/runtime/adapter.js';
import { FakeDeterministicAdapter } from '../src/runtime/fake-adapter.js';
import { BackupManager } from '../src/storage/backup.js';
import { openStorage } from '../src/storage/database.js';
import { APPLICATION_ID, assertStorageSchema, migrateSchema, SCHEMA_VERSION } from '../src/storage/schema.js';
import { runGit } from '../src/workspace/safe-git.js';

async function initTempGitRepo(root: string): Promise<string> {
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  await runGit(repo, ['init', '-b', 'main']);
  await runGit(repo, ['config', 'user.name', 'Test User']);
  await runGit(repo, ['config', 'user.email', 'test@local']);
  writeFileSync(join(repo, 'README.md'), '# Demo\nhello\n', 'utf8');
  writeFileSync(join(repo, 'package.json'), '{"name":"demo","version":"1.0.0"}\n', 'utf8');
  writeFileSync(join(repo, '.gitignore'), 'dist/\ndebug.log\n', 'utf8');
  await runGit(repo, ['add', '.']);
  await runGit(repo, ['commit', '-m', 'init']);
  return repo;
}

describe('Slice 1: Pre-delivery Truth Gate, Attention Firewall, /digest & Cross-Platform Backup', () => {
  it('initializes clean v203 schema with default truth_profile_json and rejects legacy v4 DBs', () => {
    assert.equal(SCHEMA_VERSION, 203);
    const legacy = new DatabaseSync(':memory:');
    try {
      legacy.exec(`PRAGMA user_version = 4; PRAGMA application_id = ${APPLICATION_ID};`);
      assert.throws(() => migrateSchema(legacy), /Legacy AgentOS v1\.x/i);
    } finally {
      legacy.close();
    }

    const db = new DatabaseSync(':memory:');
    try {
      migrateSchema(db);
      assert.equal(assertStorageSchema(db), SCHEMA_VERSION);
      db.prepare(`
        INSERT INTO projects (id, slug, name, workspace_root, status, version, created_at, updated_at)
        VALUES ('p1', 'p1', 'Fresh Project', '/tmp/fresh', 'active', 2, 1000, 1000)
      `).run();
      const row = db.prepare('SELECT name, version, truth_profile_json FROM projects WHERE id = ?').get('p1') as {
        name: string;
        version: number;
        truth_profile_json: string;
      };
      assert.equal(row.name, 'Fresh Project');
      assert.equal(row.version, 2);
      assert.equal(row.truth_profile_json, '{}');
    } finally {
      db.close();
    }
  });

  it('classifies every computeTruthVerdict matrix branch deterministically', () => {
    const baseProfile: ProjectTruthProfile = {
      checks: [{ kind: 'no_ignored_touched', allowPrefixes: ['dist/'] }],
      sensitivePaths: ['package.json'],
      protectedTestPaths: ['test/', '*.test.*'],
      notifyMode: 'exception_only',
      allowBypassGreen: false,
    };

    // 1. All green + client-fenced + exempted dist/ -> green & suppressed
    const green = computeTruthVerdict({
      profile: baseProfile,
      results: [{ kind: 'no_ignored_touched', passed: true, detail: 'ok', evidenceSource: 'client-executed' }],
      changedFiles: ['README.md'],
      ignoredTouched: ['dist/bundle.js'],
      auditDenialCount: 0,
      writeEnforcement: 'client-fenced',
    });
    assert.equal(green.verdict, 'green');
    assert.equal(green.notifySuppressed, true);
    assert.deepEqual(green.reasons, ['all_checks_passed']);

    // 2. notifyMode = 'all' -> still green, NOT suppressed
    const greenNotifyAll = computeTruthVerdict({
      profile: { ...baseProfile, notifyMode: 'all' },
      results: [{ kind: 'no_ignored_touched', passed: true, detail: 'ok', evidenceSource: 'client-executed' }],
      changedFiles: ['README.md'],
      ignoredTouched: [],
      auditDenialCount: 0,
      writeEnforcement: 'client-fenced',
    });
    assert.equal(greenNotifyAll.verdict, 'green');
    assert.equal(greenNotifyAll.notifySuppressed, false);

    // 3. No checks configured -> amber `unverified_no_checks` (Decision D4)
    const unconfigured = computeTruthVerdict({
      profile: { checks: [], sensitivePaths: [], protectedTestPaths: [], notifyMode: 'exception_only', allowBypassGreen: false },
      results: [],
      changedFiles: ['README.md'],
      ignoredTouched: [],
      auditDenialCount: 0,
      writeEnforcement: 'client-fenced',
    });
    assert.equal(unconfigured.verdict, 'amber');
    assert.equal(unconfigured.notifySuppressed, false);
    assert.ok(unconfigured.reasons.includes('unverified_no_checks'));

    // 4. Sensitive path touched -> amber even when checks passed
    const sensitive = computeTruthVerdict({
      profile: baseProfile,
      results: [{ kind: 'no_ignored_touched', passed: true, detail: 'ok', evidenceSource: 'client-executed' }],
      changedFiles: ['package.json'],
      ignoredTouched: [],
      auditDenialCount: 0,
      writeEnforcement: 'client-fenced',
    });
    assert.equal(sensitive.verdict, 'amber');
    assert.ok(sensitive.reasons.includes('sensitive_path_touched:package.json'));

    // 5. Bypass write fence -> amber when allowBypassGreen=false, green when true
    const bypassBlocked = computeTruthVerdict({
      profile: baseProfile,
      results: [{ kind: 'no_ignored_touched', passed: true, detail: 'ok', evidenceSource: 'client-executed' }],
      changedFiles: ['README.md'],
      ignoredTouched: [],
      auditDenialCount: 0,
      writeEnforcement: 'worktree-only-unverified',
    });
    assert.equal(bypassBlocked.verdict, 'amber');
    assert.ok(bypassBlocked.reasons.includes('write_fence_bypassed'));

    const bypassAllowed = computeTruthVerdict({
      profile: { ...baseProfile, allowBypassGreen: true },
      results: [{ kind: 'no_ignored_touched', passed: true, detail: 'ok', evidenceSource: 'client-executed' }],
      changedFiles: ['README.md'],
      ignoredTouched: [],
      auditDenialCount: 0,
      writeEnforcement: 'worktree-only-unverified',
    });
    assert.equal(bypassAllowed.verdict, 'green');
    assert.equal(bypassAllowed.notifySuppressed, true);

    // 6. Unexempted ignored file -> amber (even if check list didn't fail it)
    const ignored = computeTruthVerdict({
      profile: { ...baseProfile, checks: [{ kind: 'file_changed', path: 'README.md' }] },
      results: [{ kind: 'file_changed', passed: true, detail: 'ok', evidenceSource: 'client-executed' }],
      changedFiles: ['README.md'],
      ignoredTouched: ['debug.log'],
      auditDenialCount: 0,
      writeEnforcement: 'client-fenced',
    });
    assert.equal(ignored.verdict, 'amber');
    assert.ok(ignored.reasons.some((r) => r.startsWith('ignored_touched:')));

    // 7. Grading aborted -> amber
    const aborted = computeTruthVerdict({
      profile: baseProfile,
      results: [],
      changedFiles: ['README.md'],
      ignoredTouched: [],
      auditDenialCount: 0,
      writeEnforcement: 'client-fenced',
      aborted: true,
    });
    assert.equal(aborted.verdict, 'amber');
    assert.ok(aborted.reasons.includes('grading_aborted'));

    // 8. Check failed OR security_audit denial -> red (overrides amber)
    const redFail = computeTruthVerdict({
      profile: baseProfile,
      results: [{ kind: 'no_ignored_touched', passed: false, detail: 'fail', evidenceSource: 'client-executed' }],
      changedFiles: ['package.json'],
      ignoredTouched: [],
      auditDenialCount: 0,
      writeEnforcement: 'client-fenced',
    });
    assert.equal(redFail.verdict, 'red');
    assert.ok(redFail.reasons.includes('check_failed:no_ignored_touched'));

    const redAudit = computeTruthVerdict({
      profile: baseProfile,
      results: [{ kind: 'no_ignored_touched', passed: true, detail: 'ok', evidenceSource: 'client-executed' }],
      changedFiles: ['README.md'],
      ignoredTouched: [],
      auditDenialCount: 2,
      writeEnforcement: 'client-fenced',
    });
    assert.equal(redAudit.verdict, 'red');
    assert.ok(redAudit.reasons.includes('security_audit_denied:2'));
  });

  it('auto-grades everyday runs, suppresses green Feishu cards, serves /digest, batch-accepts green only, and runs SQLite backup lifecycle', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-slice1-'));
    const dataDir = join(root, 'data');
    const sentCards: Array<{ uuid: string; card: Record<string, unknown> }> = [];
    const repliedTexts: string[] = [];

    const mockFeishuServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : {};
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url?.includes('/auth/v3/tenant_access_token/internal')) {
        res.end(JSON.stringify({ code: 0, tenant_access_token: 'tok-test', expire: 7200 }));
        return;
      }
      if (req.url?.includes('/reply')) {
        const parsedContent = JSON.parse(String(body.content ?? '{}')) as { text?: string };
        repliedTexts.push(parsedContent.text ?? '');
        res.end(JSON.stringify({ code: 0, data: { message_id: `reply-${repliedTexts.length}` } }));
        return;
      }
      if (req.url?.includes('/im/v1/messages')) {
        const card = JSON.parse(String(body.content ?? '{}')) as Record<string, unknown>;
        sentCards.push({ uuid: String(body.uuid ?? ''), card });
        res.end(JSON.stringify({ code: 0, data: { message_id: `msg-${sentCards.length}` } }));
        return;
      }
      res.end(JSON.stringify({ code: 0, data: {} }));
    });
    await new Promise<void>((r) => mockFeishuServer.listen(0, '127.0.0.1', () => r()));
    const mockFeishuAddr = mockFeishuServer.address() as { port: number };

    const repo = await initTempGitRepo(root);
    const storage = openStorage(dataDir);
    const adapters = new RuntimeAdapterRegistry();
    const fakeAdapter = new FakeDeterministicAdapter();
    fakeAdapter.setHarnessScript('fake-fenced', (input) => {
      if (input.instruction.includes('CASE:GREEN')) {
        return {
          summary: 'wrote ok marker',
          steps: [{ op: 'write_file', path: 'README.md', content: '# Demo\nOK_MARKER\n' }],
        };
      }
      if (input.instruction.includes('CASE:RED')) {
        return {
          summary: 'wrote broken marker',
          steps: [{ op: 'write_file', path: 'README.md', content: '# Demo\nBROKEN\n' }],
        };
      }
      if (input.instruction.includes('CASE:AMBER')) {
        return {
          summary: 'touched sensitive package.json',
          steps: [
            { op: 'write_file', path: 'README.md', content: '# Demo\nOK_MARKER\n' },
            { op: 'write_file', path: 'package.json', content: '{"name":"demo","version":"1.0.1"}\n' },
          ],
        };
      }
      return {
        summary: 'wrote eval marker',
        steps: [{ op: 'write_file', path: 'README.md', content: '# Demo\nEVAL_ONLY\n' }],
      };
    });
    adapters.register(fakeAdapter);
    const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 2 });
    const feishu = new FeishuChannelService(core, {
      appId: 'cli_test_app',
      appSecret: 'secret_test',
      baseUrl: `http://127.0.0.1:${mockFeishuAddr.port}`,
      verificationToken: 'verify-tok-123',
      allowedOpenIds: ['ou_owner'],
      enableLongConn: false,
    });
    feishu.setTarget({ receiveId: 'ou_owner', receiveIdType: 'open_id', ownerOpenId: 'ou_owner' });

    const apiSrv = await startServer(core, { port: 0, token: 'test-token-slice1', feishu });
    const headers = { Authorization: 'Bearer test-token-slice1', 'Content-Type': 'application/json' };

    try {
      const project = await core.registerProject(repo, 'Slice1 Repo');
      core.harnesses.create({
        id: 'fake-fenced',
        adapterKind: 'fake',
        name: 'Fake Fenced',
        binOrUrl: 'fake://local',
        args: [],
        envRefs: [],
        policy: {},
      });
      core.harnesses.recordCapabilities({
        harnessId: 'fake-fenced',
        versionId: 'fake-1.0.0',
        env: currentEnvPlatform(),
        fsDelegate: true,
        directDiskWriteBypass: false,
        terminalDelegate: false,
        sessionLoad: true,
        sessionResume: false,
        evidenceRef: 'unit-test',
      });

      // Configure truth profile via REST API (optimistic lock + linkDirs/prepare check)
      const profRes = await fetch(`${apiSrv.origin}/api/v1/projects/${project.id}/truth-profile`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          version: project.version,
          notifyMode: 'exception_only',
          allowBypassGreen: false,
          sensitivePaths: ['package.json'],
          checks: [
            { kind: 'no_ignored_touched', allowPrefixes: ['dist/'] },
            { kind: 'file_contains', path: 'README.md', pattern: 'OK_MARKER' },
          ],
        }),
      });
      assert.equal(profRes.status, 200);
      const profBody = (await profRes.json()) as { project: { version: number }; profile: ProjectTruthProfile };
      assert.equal(profBody.project.version, 2);
      assert.equal(profBody.profile.checks.length, 2);

      // Task 1: GREEN (contains OK_MARKER, touches README.md only) -> Feishu card MUST be suppressed
      const tGreen = await core.submitTask(
        {
          projectId: project.id,
          title: 'Green Task',
          description: 'CASE:GREEN',
          acceptanceKind: 'evidence-review',
          harnessId: 'fake-fenced',
        },
        'k-green-1',
      );
      await core.waitForIdle();
      const vGreen = core.getRunTruthVerdict(tGreen.runId);
      assert.ok(vGreen);
      assert.equal(vGreen.verdict, 'green');
      assert.equal(vGreen.passedChecks, 2);
      assert.equal(vGreen.totalChecks, 2);
      assert.equal(vGreen.notifySuppressed, true);

      // Task 2: RED (missing OK_MARKER) -> Feishu RED card MUST be sent without 1-click accept button
      const tRed = await core.submitTask(
        {
          projectId: project.id,
          title: 'Red Task',
          description: 'CASE:RED',
          acceptanceKind: 'evidence-review',
          harnessId: 'fake-fenced',
        },
        'k-red-1',
      );
      await core.waitForIdle();
      const vRed = core.getRunTruthVerdict(tRed.runId);
      assert.ok(vRed);
      assert.equal(vRed.verdict, 'red');
      assert.equal(vRed.notifySuppressed, false);

      // Task 3: AMBER (passes checks, but touches sensitive package.json) -> Feishu ORANGE card MUST be sent
      const tAmber = await core.submitTask(
        {
          projectId: project.id,
          title: 'Amber Sensitive Task',
          description: 'CASE:AMBER',
          acceptanceKind: 'evidence-review',
          harnessId: 'fake-fenced',
        },
        'k-amber-1',
      );
      await core.waitForIdle();
      const vAmber = core.getRunTruthVerdict(tAmber.runId);
      assert.ok(vAmber);
      assert.equal(vAmber.verdict, 'amber');
      assert.ok(vAmber.reasons.includes('sensitive_path_touched:package.json'));

      // Flush Feishu outbox: ONLY Red and Amber cards should be sent (Green suppressed!)
      const flushed = await feishu.flushOutbox();
      assert.equal(flushed.delivered, 2);
      assert.equal(sentCards.length, 2);
      const templates = sentCards.map((c) => (c.card.header as { template: string }).template);
      assert.deepEqual(templates, ['red', 'orange']);

      // Verify Eval Bench replay runs skip auto project truth grading & Feishu noise
      const suite = core.evals.createSuite({
        projectId: project.id,
        name: 'No Double Grade Suite',
        cases: [
          {
            title: 'Eval case',
            description: 'WRITE:README.md=# Demo\nEVAL_ONLY\n',
            acceptanceKind: 'evidence-review',
            checks: [{ kind: 'file_contains', path: 'README.md', pattern: 'EVAL_ONLY' }],
          },
        ],
      });
      const batch = await core.evals.runBatch(suite.suite.id, {
        variants: [{ label: 'fake', harnessId: 'fake-fenced' }],
        maxSlots: 1,
        createdBy: 'test',
      });
      await core.waitForIdle();
      const evalReport = await core.evals.getBatchReport(batch.batch.id);
      const cell = evalReport.matrix[0]?.cells[0];
      assert.ok(cell);
      assert.equal(cell.gradeState, 'passed');
      assert.equal(core.getRunTruthVerdict(cell.runId), null);
      const afterEvalFlush = await feishu.flushOutbox();
      assert.equal(afterEvalFlush.delivered, 0);

      // GET /api/v1/digest matches exact counts
      const digestRes = await fetch(`${apiSrv.origin}/api/v1/digest`, { headers });
      assert.equal(digestRes.status, 200);
      const { digest } = (await digestRes.json()) as {
        digest: { counts: { greenPool: number; redReview: number; amberReview: number; suppressedNotifications: number } };
      };
      assert.equal(digest.counts.greenPool, 1);
      assert.equal(digest.counts.redReview, 1);
      assert.equal(digest.counts.amberReview, 1);
      assert.equal(digest.counts.suppressedNotifications, 1);

      // Feishu /digest command: authorized gets summary, unauthorized is denied & audited
      await feishu.handleHttpWebhook(
        JSON.stringify({
          header: { token: 'verify-tok-123', event_type: 'im.message.receive_v1' },
          event: {
            sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner' } },
            message: { message_id: 'm-digest-1', chat_id: 'oc_1', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '/digest' }) },
          },
        }),
        {},
      );
      assert.ok(repliedTexts.at(-1)?.includes('注意力简报'));
      assert.ok(repliedTexts.at(-1)?.includes('绿灯静默池（可批量验收）：1'));

      await feishu.handleHttpWebhook(
        JSON.stringify({
          header: { token: 'verify-tok-123', event_type: 'im.message.receive_v1' },
          event: {
            sender: { sender_type: 'user', sender_id: { open_id: 'ou_stranger' } },
            message: { message_id: 'm-digest-2', chat_id: 'oc_2', chat_type: 'p2p', message_type: 'text', content: JSON.stringify({ text: '/digest' }) },
          },
        }),
        {},
      );
      assert.ok(repliedTexts.at(-1)?.includes('无权限'));

      // Batch accept green: accepts ONLY tGreen, refuses tRed & tAmber, suppresses completion card spam
      const batchRes = await fetch(`${apiSrv.origin}/api/v1/tasks/batch-accept-green`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          taskIds: [tGreen.taskId, tRed.taskId, tAmber.taskId],
          decidedBy: 'owner',
        }),
      });
      assert.equal(batchRes.status, 200);
      const batchJson = (await batchRes.json()) as {
        accepted: Array<{ taskId: string }>;
        skipped: Array<{ taskId: string; reason: string }>;
      };
      assert.deepEqual(batchJson.accepted.map((a) => a.taskId), [tGreen.taskId]);
      assert.equal(batchJson.skipped.length, 2);
      const postAcceptFlush = await feishu.flushOutbox();
      assert.equal(postAcceptFlush.delivered, 0);

      // Manual re-verify via POST /api/v1/runs/:id/verify
      const reverifyRes = await fetch(`${apiSrv.origin}/api/v1/runs/${tRed.runId}/verify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      assert.equal(reverifyRes.status, 200);
      const reverifyJson = (await reverifyRes.json()) as { verdict: { verdict: string } };
      assert.equal(reverifyJson.verdict.verdict, 'red');

      // Cross-platform SQLite Snapshot Backup & Isolated Restore lifecycle
      const createRes = await fetch(`${apiSrv.origin}/api/v1/system/backups`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as {
        manifest: { formatVersion: number; id: string; schemaVersion: number; sha256: string; blobCount: number };
        path: string;
      };
      assert.equal(created.manifest.formatVersion, 2);
      assert.equal(created.manifest.schemaVersion, SCHEMA_VERSION);

      const listRes = await fetch(`${apiSrv.origin}/api/v1/system/backups`, { headers });
      const listed = (await listRes.json()) as { snapshots: Array<{ id: string; damaged: boolean }> };
      assert.equal(listed.snapshots.length, 1);
      assert.equal(listed.snapshots[0]!.damaged, false);

      const verifyRes = await fetch(`${apiSrv.origin}/api/v1/system/backups/${created.manifest.id}/verify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      assert.equal(verifyRes.status, 200);
      const verified = (await verifyRes.json()) as { ok: boolean; foreignKeyViolations: number };
      assert.equal(verified.ok, true);
      assert.equal(verified.foreignKeyViolations, 0);

      // Restore to isolated directory and confirm rows survived
      const restoreRes = await fetch(`${apiSrv.origin}/api/v1/system/backups/${created.manifest.id}/restore`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      assert.equal(restoreRes.status, 200);
      const restored = (await restoreRes.json()) as { restoredPath: string; dbPath: string };
      const restoredDb = new DatabaseSync(restored.dbPath, { readOnly: true });
      try {
        const countRow = restoredDb.prepare('SELECT COUNT(*) AS c FROM projects').get() as { c: number };
        assert.equal(Number(countRow.c), 1);
      } finally {
        restoredDb.close();
      }

      // Refuse restoring over active dataDir or non-empty target directory
      const mgr = new BackupManager(dataDir);
      assert.throws(() => mgr.restore(created.manifest.id, dataDir), /active data directory/i);
      assert.throws(() => mgr.restore(created.manifest.id, restored.restoredPath), /non-empty/i);

      // Tamper 1 byte in backup snapshot -> verify fails with SHA-256 mismatch (422)
      const snapDbPath = join(created.path, 'agentos.sqlite');
      const rawBytes = Buffer.from(readFileSync(snapDbPath));
      rawBytes[rawBytes.length - 1] = (rawBytes[rawBytes.length - 1]! ^ 0xff) & 0xff;
      writeFileSync(snapDbPath, rawBytes);
      const badVerifyRes = await fetch(`${apiSrv.origin}/api/v1/system/backups/${created.manifest.id}/verify`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      assert.equal(badVerifyRes.status, 422);
      const badVerify = (await badVerifyRes.json()) as { ok: boolean; error: string };
      assert.equal(badVerify.ok, false);
      assert.match(badVerify.error, /SHA-256/i);
    } finally {
      await apiSrv.close();
      feishu.stop();
      await core.shutdown();
      storage.close();
      await new Promise<void>((r) => mockFeishuServer.close(() => r()));
      rmSync(root, { recursive: true, force: true });
    }
  });
});
