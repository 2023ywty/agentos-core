import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { startServer } from '../src/api/server.js';
import { ControlPlane } from '../src/core/control-plane.js';
import { buildGoalStopHandoff } from '../src/core/goals/handoff.js';
import { buildPlannerPrompt } from '../src/core/goals/planner.js';
import { buildNodeInstruction } from '../src/core/goals/summary.js';
import { reconcileOnBoot } from '../src/core/recovery.js';
import { computeRunCostMicroUsd } from '../src/core/run-accounting.js';
import { BlobIntegrityError } from '../src/domain/errors.js';
import { currentEnvPlatform, type GoalNodeRow, type GoalRow, type HarnessRevision } from '../src/domain/types.js';
import { createTimeoutError, RuntimeAdapterRegistry, type RuntimeAdapter, type RuntimeRunInput } from '../src/runtime/adapter.js';
import { callHttpLlm, extractUsage, sanitizeHttpErrorSummary } from '../src/runtime/http-llm.js';
import { sanitizeErrorForAgent } from '../src/runtime/log-rotator.js';
import { ProposalAdapter } from '../src/runtime/proposal-adapter.js';
import { FileBlobStore } from '../src/storage/blob-store.js';
import { openMemoryStorage, openStorage } from '../src/storage/database.js';
import { runGit } from '../src/workspace/safe-git.js';

async function initTempRepo(root: string): Promise<string> {
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  await runGit(repo, ['init']);
  await runGit(repo, ['config', 'user.name', 'Test User']);
  await runGit(repo, ['config', 'user.email', 'test@local']);
  writeFileSync(join(repo, 'README.md'), '# Demo\ninitial\n', 'utf8');
  writeFileSync(join(repo, 'app.ts'), 'export const answer = 1;\n', 'utf8');
  await runGit(repo, ['add', '.']);
  await runGit(repo, ['commit', '-m', 'init']);
  return repo;
}

describe('v2.0-a Foundation Hardening', () => {
  it('coalesces 2,000 SSE message deltas (>90% reduction), offloads 64 KiB tool_result to .blobs/ with tamper re-hash, supports backup v2 restore & orphan GC', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-v2a-blobs-'));
    const dataDir = join(root, 'data');
    const repo = await initTempRepo(root);

    const bigOutput = `START-64K\n${'A'.repeat(65_536)}\nEND-64K`;
    let currentTime = 1_700_000_000_000;
    const streamAdapter: RuntimeAdapter = {
      kind: 'fake',
      async probeBinaryVersion() {
        return 'fake-stream-2.0';
      },
      async run(input: RuntimeRunInput) {
        input.onEvent({ kind: 'started', nativeSessionId: 'sess-1' });
        for (let i = 0; i < 2000; i += 1) {
          input.onEvent({ kind: 'message', textDelta: `tok-${i} `, evidenceSource: 'agent-claimed' });
        }
        input.onEvent({
          kind: 'tool_call',
          callId: 'c1',
          toolName: 'read_log',
          args: { path: 'big.log' },
          effectClass: 'in-worktree',
          evidenceSource: 'client-executed',
        });
        input.onEvent({
          kind: 'tool_result',
          callId: 'c1',
          exitCode: 0,
          outputSummary: bigOutput,
          evidenceSource: 'client-executed',
        });
        // Emit duplicate 64 KiB payload to verify content-addressed dedup
        input.onEvent({
          kind: 'tool_result',
          callId: 'c2',
          exitCode: 0,
          outputSummary: bigOutput,
          evidenceSource: 'client-executed',
        });
        input.onEvent({ kind: 'usage', tokenIn: 500, tokenOut: 100, source: 'provider-usage' });
        return { summary: 'done-streaming', nativeSessionId: 'sess-1' };
      },
    };

    const storage = openStorage(dataDir);
    const adapters = new RuntimeAdapterRegistry();
    adapters.register(streamAdapter);
    const core = new ControlPlane(storage, adapters, {
      allowedRoots: [root],
      now: () => currentTime,
      eventWriter: {
        coalesceWindowMs: 500,
        coalesceMaxBytes: 32 * 1024,
        archiveThresholdBytes: 4096,
      },
    });
    const apiSrv = await startServer(core, { port: 0 });
    const headers = { Authorization: `Bearer ${apiSrv.token}` };

    try {
      const proj = await core.registerProject(repo, 'Blob Demo');
      core.harnesses.create({ id: 'h-stream', adapterKind: 'fake', name: 'Stream', binOrUrl: 'fake', policy: { pricingTier: 'free' } });
      core.harnesses.recordCapabilities({
        harnessId: 'h-stream',
        versionId: 'fake-stream-2.0',
        env: currentEnvPlatform(),
        fsDelegate: true,
        directDiskWriteBypass: false,
        terminalDelegate: true,
        sessionLoad: true,
        sessionResume: true,
        evidenceRef: 'test',
      });

      const sub = await core.submitTask({
        projectId: proj.id,
        title: 'Stream 2000 deltas',
        description: 'test sse coalescing',
        acceptanceKind: 'evidence-review',
        harnessId: 'h-stream',
      }, 'k-stream-1');
      await core.waitForIdle();

      const events = core.listRunEvents(sub.runId);
      const msgEvents = events.filter((e) => e.kind === 'message');
      // 2,000 deltas -> <= 5 coalesced rows (> 99.5% compression, well above > 90% bar)
      assert.ok(msgEvents.length >= 1 && msgEvents.length <= 5, `Expected <=5 coalesced message rows, got ${msgEvents.length}`);
      assert.ok(events.length < 200, `Total rows should compress >90% from 2005, got ${events.length}`);

      const toolResults = events.filter((e) => e.kind === 'tool_result');
      assert.equal(toolResults.length, 2);
      const trPayload = JSON.parse(toolResults[0]!.payload_json!) as {
        archived: boolean;
        blobSha: string;
        bytes: number;
        preview: string;
        callId: string;
      };
      assert.equal(trPayload.archived, true);
      assert.equal(trPayload.callId, 'c1');
      assert.equal(trPayload.blobSha, toolResults[0]!.blob_sha);
      assert.equal(toolResults[0]!.blob_sha, toolResults[1]!.blob_sha, 'Identical 64 KiB payloads must deduplicate to same SHA-256');
      assert.equal(trPayload.bytes, Buffer.byteLength(bigOutput, 'utf8'));
      assert.ok(trPayload.preview.startsWith('START-64K'));
      assert.ok(trPayload.preview.length <= 320);

      // Verify blob file path layout `<dataDir>/blobs/<aa>/<sha256>.txt` & HTTP GET /api/v1/blobs/:sha256
      const blobPath = join(dataDir, 'blobs', trPayload.blobSha.slice(0, 2), `${trPayload.blobSha}.txt`);
      assert.equal(existsSync(blobPath), true);
      const getRes = await fetch(`${apiSrv.origin}/api/v1/blobs/${trPayload.blobSha}`, { headers });
      assert.equal(getRes.status, 200);
      const getJson = (await getRes.json()) as { sha256: string; bytes: number; content: string };
      assert.equal(getJson.content, bigOutput);

      // Known free usage (reported provider-usage with $0 rate) => cost 0, NOT unknownUsage!
      const runRow = core.getRun(sub.runId);
      assert.equal(runRow.cost_micro_usd, 0);
      assert.equal(core.buildAttentionDigest().counts.unknownUsageCount, 0);

      // Backup formatVersion: 2 -> verify -> isolate restore (including referenced blobs!)
      const backup = core.backups.create(core.storage.db);
      assert.equal(backup.manifest.formatVersion, 2);
      assert.ok(backup.manifest.blobCount >= 2);
      const verifyOk = core.backups.verify(backup.manifest.id);
      assert.equal(verifyOk.ok, true);
      assert.equal(verifyOk.verifiedBlobs, backup.manifest.blobCount);

      const restoreDir = join(root, 'restored');
      const restored = core.backups.restore(backup.manifest.id, restoreDir);
      assert.equal(restored.restoredBlobs, backup.manifest.blobCount);
      const restoredBlobs = new FileBlobStore(restoreDir);
      assert.equal(restoredBlobs.getText(trPayload.blobSha), bigOutput);

      // Reject legacy formatVersion: 1 backup manifests fail-closed
      const v1Dir = join(dataDir, 'backups', '1700000000001-11111111-1111-4111-8111-111111111111');
      mkdirSync(v1Dir, { recursive: true });
      writeFileSync(join(v1Dir, 'manifest.json'), JSON.stringify({
        formatVersion: 1,
        id: '1700000000001-11111111-1111-4111-8111-111111111111',
        createdAt: currentTime,
        schemaVersion: 6,
        applicationId: backup.manifest.applicationId,
        dbFilename: 'agentos.sqlite',
        sizeBytes: 100,
        sha256: 'a'.repeat(64),
      }), 'utf8');
      const v1Verify = core.backups.verify('1700000000001-11111111-1111-4111-8111-111111111111');
      assert.equal(v1Verify.ok, false);
      assert.match(v1Verify.error ?? '', /formatVersion 1/i);

      // Tamper 1 byte inside backup snapshot blob -> verify must fail
      const snapBlobPath = join(backup.path, 'blobs', trPayload.blobSha.slice(0, 2), `${trPayload.blobSha}.txt`);
      const snapBuf = Buffer.from(readFileSync(snapBlobPath));
      snapBuf[0] = (snapBuf[0]! ^ 0x01) & 0xff;
      writeFileSync(snapBlobPath, snapBuf);
      const verifyBadBlob = core.backups.verify(backup.manifest.id);
      assert.equal(verifyBadBlob.ok, false);
      assert.match(verifyBadBlob.error ?? '', /Blob SHA-256 checksum mismatch/i);

      // Orphan blob GC: young orphan kept, old orphan removed, referenced blob preserved
      const orphanPut = core.blobs.putText('orphan-unreferenced-payload-'.repeat(300));
      const orphanPath = core.blobs.pathFor(orphanPut.sha256)!;
      const oldSec = Math.floor((currentTime - 48 * 3_600_000) / 1000);
      const freshSec = Math.floor((currentTime - 60_000) / 1000);
      utimesSync(orphanPath, freshSec, freshSec);
      const gcSkip = await core.worktrees.gc({ trigger: 'manual' });
      assert.equal(gcSkip.blobsRemovedCount, 0);
      assert.equal(existsSync(orphanPath), true);

      utimesSync(orphanPath, oldSec, oldSec);
      const gcClean = await core.worktrees.gc({ trigger: 'manual' });
      assert.equal(gcClean.blobsRemovedCount, 1);
      assert.equal(existsSync(orphanPath), false);
      assert.equal(existsSync(blobPath), true, 'Referenced blob must NEVER be removed by GC');

      // Tamper 1 byte in live blob -> both BlobStore & HTTP API throw `blob_integrity_error`
      const liveBuf = Buffer.from(readFileSync(blobPath));
      liveBuf[10] = (liveBuf[10]! ^ 0xff) & 0xff;
      writeFileSync(blobPath, liveBuf);
      assert.throws(() => core.blobs.getText(trPayload.blobSha), (err: unknown) =>
        err instanceof BlobIntegrityError && /blob_integrity_error/i.test(err.message),
      );
      const tamperedRes = await fetch(`${apiSrv.origin}/api/v1/blobs/${trPayload.blobSha}`, { headers });
      assert.equal(tamperedRes.status, 500);
      const tamperedJson = (await tamperedRes.json()) as { code?: string; error: string };
      assert.equal(tamperedJson.code, 'blob_integrity_error');
    } finally {
      await apiSrv.close();
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('tracks unknownUsageCount honestly (never coerces missing to 0), keeps permanent interrupted=1 with NULL duration on boot reconcile, and excludes approval wait from duration_ms', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-v2a-acct-'));
    const repo = await initTempRepo(root);
    let clock = 1_700_000_000_000;

    // 1. Unit check: computeRunCostMicroUsd returns null when tokenSource is null
    assert.equal(computeRunCostMicroUsd({ tokenIn: null, tokenOut: null, tokenSource: null }, { inputUsdPer1M: 1, outputUsdPer1M: 2 }, null), null);
    assert.equal(computeRunCostMicroUsd({ tokenIn: 100, tokenOut: 50, tokenSource: 'provider-usage' }, { inputUsdPer1M: 0, outputUsdPer1M: 0 }, null), 0);

    let mode: 'fail-no-usage' | 'ok-no-usage' | 'approval-wait' = 'fail-no-usage';
    const testAdapter: RuntimeAdapter = {
      kind: 'fake',
      async probeBinaryVersion() {
        return 'acct-1.0';
      },
      async run(input: RuntimeRunInput) {
        input.onEvent({ kind: 'started' });
        if (mode === 'fail-no-usage') {
          clock += 1200;
          throw new Error('Upstream 503 with Bearer sk-topsecret123456789');
        }
        if (mode === 'ok-no-usage') {
          clock += 800;
          return { summary: 'finished without usage', nativeSessionId: null };
        }
        // approval-wait: 200ms work -> 10,000ms human review wait -> 300ms work => duration_ms = 500ms!
        clock += 200;
        const decision = await input.permissions.requestToolApproval({
          seq: 1,
          toolName: 'web_search',
          canonicalArgs: { q: 'docs' },
          effectClass: 'external-effect',
        });
        assert.equal(decision, 'allow');
        clock += 300;
        input.onEvent({ kind: 'usage', tokenIn: 100, tokenOut: 50, source: 'provider-usage' });
        return { summary: 'approved and done', nativeSessionId: null };
      },
    };

    const storage = openMemoryStorage();
    const adapters = new RuntimeAdapterRegistry();
    adapters.register(testAdapter);
    const core = new ControlPlane(storage, adapters, {
      allowedRoots: [root],
      now: () => clock,
    });

    try {
      const proj = await core.registerProject(repo, 'Acct Demo');
      core.harnesses.create({ id: 'h-acct', adapterKind: 'fake', name: 'Acct', binOrUrl: 'fake', policy: { inputUsdPer1M: 1, outputUsdPer1M: 2 } });
      core.harnesses.recordCapabilities({
        harnessId: 'h-acct',
        versionId: 'acct-1.0',
        env: currentEnvPlatform(),
        fsDelegate: true,
        directDiskWriteBypass: false,
        terminalDelegate: true,
        sessionLoad: false,
        sessionResume: false,
        evidenceRef: 'test',
      });

      // Failed run with no usage -> NULL tokens & NULL cost, unknownUsageCount = 1, secret redacted in DB
      mode = 'fail-no-usage';
      const f = await core.submitTask({ projectId: proj.id, title: 'Fail no usage', description: 'x', acceptanceKind: 'evidence-review', harnessId: 'h-acct' }, 'k-f1');
      await core.waitForIdle();
      const fRun = core.getRun(f.runId);
      assert.equal(fRun.state, 'failed');
      assert.equal(fRun.token_in, null);
      assert.equal(fRun.token_out, null);
      assert.equal(fRun.cost_micro_usd, null);
      assert.doesNotMatch(fRun.error ?? '', /sk-topsecret/);
      assert.equal(core.buildAttentionDigest().counts.unknownUsageCount, 1);

      // Succeeded run without usage -> STILL NULL (never coerced to 0!), unknownUsageCount = 2
      mode = 'ok-no-usage';
      const s = await core.submitTask({ projectId: proj.id, title: 'Ok no usage', description: 'x', acceptanceKind: 'evidence-review', harnessId: 'h-acct' }, 'k-s1');
      await core.waitForIdle();
      const sRun = core.getRun(s.runId);
      assert.equal(sRun.state, 'succeeded');
      assert.equal(sRun.token_in, null);
      assert.equal(sRun.cost_micro_usd, null);
      assert.equal(core.buildAttentionDigest().counts.unknownUsageCount, 2);

      // Tool approval wait time (10_000ms) excluded from task_runs.duration_ms
      mode = 'approval-wait';
      const aw = await core.submitTask({ projectId: proj.id, title: 'Approval wait', description: 'x', acceptanceKind: 'evidence-review', harnessId: 'h-acct' }, 'k-aw1');
      for (let i = 0; i < 100; i += 1) {
        if (core.listPendingTodos().length > 0) break;
        await new Promise((r) => setTimeout(r, 15));
      }
      const todos = core.listPendingTodos() as Array<{ id: string; subject_digest: string }>;
      assert.equal(todos.length, 1);
      clock += 10_000; // Simulate 10s human approval delay
      core.decideApproval(todos[0]!.id, todos[0]!.subject_digest, 'approve', 'owner');
      await core.waitForIdle();
      const awRun = core.getRun(aw.runId);
      assert.equal(awRun.state, 'succeeded');
      assert.equal(awRun.duration_ms, 500, 'Human review wait (10s) must be excluded from duration_ms');

      // Simulate unclean crash + 3-hour downtime -> reconcileOnBoot sets interrupted=1 and duration_ms=NULL
      const headSha = await core.ledger.headSha(repo);
      const startedAt = clock;
      core.storage.db.prepare(
        "INSERT INTO sessions VALUES ('sess-orphan', ?, 'h-acct', NULL, NULL, ?, NULL, 'open', ?)",
      ).run(proj.id, join(root, 'wt-orphan'), startedAt);
      core.storage.db.prepare(
        "INSERT INTO tasks VALUES ('task-orphan', ?, 'sess-orphan', 'Orphan', 'd', 'a', 'evidence-review', ?, 'running', 1, ?)",
      ).run(proj.id, headSha, startedAt);
      core.storage.db.prepare(`
        INSERT INTO task_runs (
          id, project_id, task_id, session_id, attempt_no, run_base,
          harness_id, harness_version, harness_bin_version, state, instruction, created_at, started_at
        ) VALUES ('run-orphan', ?, 'task-orphan', 'sess-orphan', 1, ?, 'h-acct', 1, 'acct-1.0', 'running', 'x', ?, ?)
      `).run(proj.id, headSha, startedAt, startedAt);
      core.storage.db.prepare(`
        INSERT INTO goals (id, project_id, title, objective, base_sha, state, budget_json, version, dispatch_paused, created_at, started_at)
        VALUES ('goal-orphan', ?, 'G', 'obj', ?, 'reducing', '{}', 1, 0, ?, ?)
      `).run(proj.id, headSha, startedAt, startedAt);
      core.storage.db.prepare(`
        INSERT INTO goal_merge_attempts (id, goal_id, round, strategy, conflict_files_json, state, created_at)
        VALUES ('att-orphan', 'goal-orphan', 1, 'ai_resolve', '[]', 'running', ?)
      `).run(startedAt);

      clock += 3 * 3_600_000; // 3 hours downtime!
      const recovered = reconcileOnBoot(core.storage, core.locks, core.events, () => clock);
      assert.deepEqual(recovered, ['run-orphan']);
      const orphanRun = core.getRun('run-orphan');
      assert.equal(orphanRun.state, 'interrupted');
      assert.equal(orphanRun.interrupted, 1);
      assert.equal(orphanRun.duration_ms, null, 'Downtime (3h) must NEVER be written into duration_ms');

      const orphanAtt = core.storage.db
        .prepare('SELECT state, interrupted, duration_ms, ended_at FROM goal_merge_attempts WHERE id = ?')
        .get('att-orphan') as { state: string; interrupted: number; duration_ms: number | null; ended_at: number | null };
      assert.equal(orphanAtt.state, 'failed');
      assert.equal(orphanAtt.interrupted, 1);
      assert.equal(orphanAtt.duration_ms, null);
      assert.equal(orphanAtt.ended_at, clock);
    } finally {
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('parses prefix cache tokens strictly (null when omitted, never equates miss to write), stabilizes prompt prefix order, and redacts HTTP error bodies', async () => {
    // 1. DeepSeek format: hit + miss reported, write omitted -> cacheWriteTokens MUST stay null!
    const ds = extractUsage({
      prompt_tokens: 2000,
      completion_tokens: 150,
      prompt_cache_hit_tokens: 1408,
      prompt_cache_miss_tokens: 592,
    });
    assert.deepEqual(ds, {
      tokenIn: 2000,
      tokenOut: 150,
      promptCacheHitTokens: 1408,
      promptCacheMissTokens: 592,
      cacheWriteTokens: null,
    });

    // 2. OpenAI format: prompt_tokens_details.cached_tokens only
    const oai = extractUsage({
      prompt_tokens: 1000,
      completion_tokens: 50,
      prompt_tokens_details: { cached_tokens: 768 },
    });
    assert.deepEqual(oai, {
      tokenIn: 1000,
      tokenOut: 50,
      promptCacheHitTokens: 768,
      promptCacheMissTokens: null,
      cacheWriteTokens: null,
    });

    // 3. Explicit cache write tokens
    const explicitWrite = extractUsage({
      input_tokens: 900,
      output_tokens: 40,
      cache_read_input_tokens: 300,
      cache_creation_input_tokens: 600,
    });
    assert.deepEqual(explicitWrite, {
      tokenIn: 900,
      tokenOut: 40,
      promptCacheHitTokens: 300,
      promptCacheMissTokens: null,
      cacheWriteTokens: 600,
    });

    // 4. Plain response without cache fields -> all three null (never 0!)
    const plain = extractUsage({ prompt_tokens: 100, completion_tokens: 20 });
    assert.deepEqual(plain, {
      tokenIn: 100,
      tokenOut: 20,
      promptCacheHitTokens: null,
      promptCacheMissTokens: null,
      cacheWriteTokens: null,
    });

    // 5. HTTP error body redaction (non-JSON discarded, JSON headers/secrets stripped)
    const rawHtml = '<html>Authorization: Bearer sk-leak-99999999999\nCookie: sid=secretval</html>';
    const htmlSummary = sanitizeHttpErrorSummary('Proposal API', 502, rawHtml);
    assert.match(htmlSummary, /non-JSON error body \(\d+ bytes redacted\)/);
    assert.doesNotMatch(htmlSummary, /sk-leak|secretval|Authorization/i);

    const rawJsonErr = JSON.stringify({
      error: { type: 'auth_error', code: 'invalid_key', message: 'Bad key Bearer sk-abc1234567890' },
      headers: { Authorization: 'Bearer sk-should-never-appear' },
    });
    const jsonSummary = sanitizeHttpErrorSummary('Proposal API', 401, rawJsonErr);
    assert.match(jsonSummary, /auth_error/);
    assert.doesNotMatch(jsonSummary, /sk-abc1234567890|sk-should-never-appear/);

    const agentSafe = sanitizeErrorForAgent('Authorization: Bearer sk-1234567890ab\nFailed: api_key=mysecretvalue123');
    assert.doesNotMatch(agentSafe, /sk-1234567890ab|mysecretvalue123/);

    // 6. Live mock HTTP LLM server verifies end-to-end cache token propagation into `task_runs` + 500 redaction
    let serverMode: 'ok' | 'err-html' = 'ok';
    const mockSrv = createServer((_req, res) => {
      if (serverMode === 'err-html') {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('Proxy echo Authorization: Bearer sk-live-secret-abcdefg');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: '# Report\nAll good.' } }],
        usage: {
          prompt_tokens: 1600,
          completion_tokens: 80,
          prompt_cache_hit_tokens: 1200,
          prompt_cache_miss_tokens: 400,
        },
      }));
    });
    await new Promise<void>((r) => mockSrv.listen(0, '127.0.0.1', () => r()));
    const addr = mockSrv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const root = mkdtempSync(join(tmpdir(), 'agentos-v2a-http-'));
    const repo = await initTempRepo(root);
    const storage = openMemoryStorage();
    const adapters = new RuntimeAdapterRegistry();
    adapters.register(new ProposalAdapter());
    const core = new ControlPlane(storage, adapters, { allowedRoots: [root] });

    try {
      const proj = await core.registerProject(repo, 'HTTP Demo');
      core.harnesses.create({
        id: 'h-prop',
        adapterKind: 'proposal',
        name: 'Prop',
        binOrUrl: `http://127.0.0.1:${port}/v1`,
        policy: { model: 'test-model', inputUsdPer1M: 0.3, outputUsdPer1M: 1.2 },
      });
      const sub = await core.submitTask({
        projectId: proj.id,
        title: 'Read-only report',
        description: 'summarize',
        acceptanceKind: 'evidence-review',
        harnessId: 'h-prop',
      }, 'k-prop-1');
      await core.waitForIdle();
      const run = core.getRun(sub.runId);
      assert.equal(run.prompt_cache_hit_tokens, 1200);
      assert.equal(run.prompt_cache_miss_tokens, 400);
      assert.equal(run.cache_write_tokens, null);

      serverMode = 'err-html';
      await assert.rejects(
        () => callHttpLlm({
          endpoint: `http://127.0.0.1:${port}/v1`,
          apiKey: 'sk-live-secret-abcdefg',
          model: 'test-model',
          systemPrompt: 'sys',
          userPrompt: 'usr',
        }),
        (err: Error) => !err.message.includes('sk-live-secret') && /non-JSON error body/.test(err.message),
      );

      // 7. Prefix layout stability: `buildPlannerPrompt` places stable `repoContext` BEFORE dynamic `existingNodes` / `feedback`
      const fakeRev: HarnessRevision = {
        harnessId: 'h-prop',
        adapterKind: 'proposal',
        version: 1,
        enabled: true,
        name: 'Prop',
        binOrUrl: 'http://127.0.0.1/v1',
        args: [],
        envRefs: [],
        policy: { pricingTier: 'local' },
        createdAt: 1000,
      };
      const plannerPrompt = buildPlannerPrompt(
        {
          project: proj,
          baseSha: 'a'.repeat(40),
          title: 'Goal Title',
          objective: 'Goal Objective',
          plannerHarness: fakeRev,
          availableHarnesses: [fakeRev],
          availableAgents: [],
          maxNodes: 6,
          adapters,
          ledger: core.ledger,
          existingNodes: [{ nodeKey: 'n1', title: 'T1', objective: 'O1', harnessId: 'h-prop' }],
          feedback: 'Split n1 into two',
        },
        '## Repository Snapshot (STABLE_BASE_CONTEXT)',
      );
      const repoIdx = plannerPrompt.indexOf('STABLE_BASE_CONTEXT');
      const draftIdx = plannerPrompt.indexOf('## Previous Blueprint Draft');
      const fbIdx = plannerPrompt.indexOf('## User Revision Feedback');
      assert.ok(repoIdx > 0 && draftIdx > repoIdx && fbIdx > draftIdx, 'Stable repoContext must precede dynamic draft & feedback');

      // 8. `buildNodeInstruction` keeps byte-identical prefix when `extraNote` changes
      const goalRow = { id: 'g1', title: 'G', objective: 'Obj', base_sha: 'a'.repeat(40) } as GoalRow;
      const upA = { id: 'u1', node_key: 'a', ordinal: 0, title: 'A', state: 'succeeded', artifact_text: 'Report A', failure_detail: null } as GoalNodeRow;
      const upB = { id: 'u2', node_key: 'b', ordinal: 1, title: 'B', state: 'succeeded', artifact_text: 'Report B', failure_detail: null } as GoalNodeRow;
      const child = {
        id: 'c1', node_key: 'c', ordinal: 2, title: 'C', objective: 'Synth', deliverable: 'MD',
        output_mode: 'artifact', context_mode: 'upstream-summary', scope_hints_json: '[]',
      } as GoalNodeRow;
      const p1 = await buildNodeInstruction(core, goalRow, child, [upB, upA, child], [
        { goal_id: 'g1', from_node_id: 'u2', to_node_id: 'c1' },
        { goal_id: 'g1', from_node_id: 'u1', to_node_id: 'c1' },
      ], fakeRev, 'Retry note v1');
      const p2 = await buildNodeInstruction(core, goalRow, child, [upA, upB, child], [
        { goal_id: 'g1', from_node_id: 'u1', to_node_id: 'c1' },
        { goal_id: 'g1', from_node_id: 'u2', to_node_id: 'c1' },
      ], fakeRev, 'Retry note v2 (different)');
      const marker = '\n\n## Retry / Additional Guidance\n';
      assert.equal(p1.split(marker)[0], p2.split(marker)[0], 'Prefix before dynamic extraNote must be byte-identical regardless of edge order');
    } finally {
      await core.shutdown();
      storage.close();
      await new Promise<void>((r) => mockSrv.close(() => r()));
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('generates deterministic zero-LLM 4-section stop handoff covering all 4 mandatory fixtures (no files / unchecked / failed / stale snapshot)', () => {
    const baseBudget = { maxWallMs: 60_000, maxCostMicroUsd: 1000 };
    const baseStatus = {
      elapsedMs: 12_000,
      totalCostMicroUsd: 200,
      overWall: false,
      overCost: false,
      exhausted: false,
      reason: null,
      unknownUsageCount: 1,
      interruptedRunCount: 1,
    };
    const mkNode = (overrides: Partial<GoalNodeRow> = {}) => ({
      id: 'n1',
      node_key: 'n1',
      title: 'Implement Feature',
      state: 'failed' as const,
      output_mode: 'workspace' as const,
      criticality: 'critical' as const,
      failure_category: 'transient' as const,
      failure_detail: 'idle timeout',
      artifact_text: null,
      result_tree_sha: null,
      latest_run_id: 'r1',
      ...overrides,
    });

    // Fixture 1: No files / no artifact text (excludes handoff note itself)
    const f1 = buildGoalStopHandoff({
      goal: { id: 'g1', title: 'G1', state: 'partial_failed', base_sha: '0'.repeat(40), merged_tree_sha: null, error: null, dispatch_paused: 1 },
      nodeEvidence: [{ node: mkNode() }],
      mergeAttempts: [],
      budget: baseBudget,
      budgetStatus: baseStatus,
    })!;
    assert.equal(f1.artifacts.length, 0);
    assert.equal(f1.allowDirectResume, true);
    assert.match(f1.markdown, /不含本停机交接单自身/);
    assert.match(f1.markdown, /① 停机原因/);
    assert.match(f1.markdown, /② 实际保留的节点快照/);
    assert.match(f1.markdown, /③ 带 `treeSha` 绑定的真值状态/);
    assert.match(f1.markdown, /④ 明确下一步人工动作/);

    // Fixture 2: Preserved snapshot, NOT checked yet
    const treeA = 'a'.repeat(40);
    const f2 = buildGoalStopHandoff({
      goal: { id: 'g2', title: 'G2', state: 'partial_failed', base_sha: '0'.repeat(40), merged_tree_sha: null, error: null, dispatch_paused: 0 },
      nodeEvidence: [{ node: mkNode({ result_tree_sha: treeA }), latestCheckpointTrigger: 'timeout', verdict: null }],
      mergeAttempts: [],
      budget: baseBudget,
      budgetStatus: baseStatus,
    })!;
    assert.equal(f2.artifacts.length, 1);
    assert.equal(f2.artifacts[0]!.truthStatus, 'not_checked');
    assert.match(f2.markdown, /尚未检查/);

    // Fixture 3: Checked on matching treeSha and FAILED
    const f3 = buildGoalStopHandoff({
      goal: { id: 'g3', title: 'G3', state: 'partial_failed', base_sha: '0'.repeat(40), merged_tree_sha: null, error: null, dispatch_paused: 0 },
      nodeEvidence: [{
        node: mkNode({ result_tree_sha: treeA }),
        verdict: { treeSha: treeA, verdict: 'red', passedChecks: 0, totalChecks: 2, reasons: ['command_failed'] },
      }],
      mergeAttempts: [],
      budget: baseBudget,
      budgetStatus: baseStatus,
    })!;
    assert.equal(f3.artifacts[0]!.truthStatus, 'failed');
    assert.match(f3.markdown, /检查失败.*0\/2/);

    // Fixture 4: Passed earlier on treeA, but current snapshot changed to treeB -> stale_snapshot_changed
    // + budget exhausted (`halted_budget`) -> `allowDirectResume === false`!
    const treeB = 'b'.repeat(40);
    const f4 = buildGoalStopHandoff({
      goal: { id: 'g4', title: 'G4', state: 'halted_budget', base_sha: '0'.repeat(40), merged_tree_sha: treeB, error: 'Wall-clock budget exceeded', dispatch_paused: 1 },
      nodeEvidence: [{
        node: mkNode({ result_tree_sha: treeB }),
        verdict: { treeSha: treeA, verdict: 'green', passedChecks: 2, totalChecks: 2, reasons: [] },
      }],
      mergeAttempts: [],
      budget: baseBudget,
      budgetStatus: { ...baseStatus, elapsedMs: 90_000, overWall: true, exhausted: true, reason: 'Wall-clock budget exceeded' },
    })!;
    assert.equal(f4.artifacts[0]!.truthStatus, 'stale_snapshot_changed');
    assert.equal(f4.budgetExhausted, true);
    assert.equal(f4.allowDirectResume, false);
    assert.equal(f4.nextActions.find((a) => a.id === 'direct_resume')?.enabled, false);
    assert.match(f4.markdown, /快照已变更需重查/);
    assert.match(f4.markdown, /已禁用/);
  });

  it('protects valid timeout checkpoint artifacts (Table 10-1), blocks direct resume on halted_budget (409), and finalizes zero-LLM once confirmed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-v2a-t101-'));
    const repo = await initTempRepo(root);
    let clock = 1_700_000_000_000;

    const timeoutWorkAdapter: RuntimeAdapter = {
      kind: 'fake',
      async probeBinaryVersion() {
        return 't101-1.0';
      },
      async run(input: RuntimeRunInput) {
        input.onEvent({ kind: 'started' });
        // Agent completes real file edit, then hits idle timeout before final goodbye!
        writeFileSync(join(input.worktreePath, 'app.ts'), 'export const answer = 42;\n', 'utf8');
        clock += 20_000; // Exceeds maxWallMs = 15_000!
        throw createTimeoutError('idle', 'Simulated idle timeout after writing app.ts', 'Wrote answer=42');
      },
    };

    const storage = openMemoryStorage();
    const adapters = new RuntimeAdapterRegistry();
    adapters.register(timeoutWorkAdapter);
    const core = new ControlPlane(storage, adapters, {
      allowedRoots: [root],
      now: () => clock,
    });

    try {
      const proj = await core.registerProject(repo, 'T101 Demo');
      core.updateProjectTruthProfile(proj.id, proj.version, {
        checks: [{ kind: 'file_contains', path: 'app.ts', pattern: 'answer = 42' }],
        sensitivePaths: [],
        notifyMode: 'exception_only',
        allowBypassGreen: false,
      });
      core.harnesses.create({ id: 'h-to', adapterKind: 'fake', name: 'TO', binOrUrl: 'fake' });
      core.harnesses.recordCapabilities({
        harnessId: 'h-to',
        versionId: 't101-1.0',
        env: currentEnvPlatform(),
        fsDelegate: true,
        directDiskWriteBypass: false,
        terminalDelegate: true,
        sessionLoad: false,
        sessionResume: false,
        evidenceRef: 'test',
      });

      const created = await core.goals.createGoal({
        projectId: proj.id,
        title: 'Save Valid Work',
        objective: 'Update answer to 42',
        // Also covers maxTransientRetries=0: node enters terminal `failed` simultaneously with wall budget overrun -> must still halt as `halted_budget`!
        budget: { maxWallMs: 15_000, maxTransientRetries: 0 },
        nodes: [{
          nodeKey: 'n1',
          title: 'Edit app.ts',
          objective: 'Change answer to 42',
          outputMode: 'workspace',
          criticality: 'critical',
          contextMode: 'isolated',
          harnessId: 'h-to',
          acceptanceKind: 'evidence-review',
        }],
      });

      await core.goals.approveAndStart(created.goal.id, created.goal.version);
      await core.waitForIdle();
      const halted = await core.goals.waitForGoalSettled(created.goal.id);

      assert.equal(halted.goal.state, 'halted_budget');
      assert.ok(halted.stopHandoff);
      assert.equal(halted.stopHandoff.allowDirectResume, false);
      assert.equal(halted.budgetUsage.unknownUsageCount, 1);
      assert.equal(halted.budgetUsage.interruptedRunCount, 1);

      const n1 = halted.nodes[0]!;
      assert.ok(n1.result_tree_sha, 'Timeout checkpoint tree_sha must be preserved on halted node');
      assert.ok(n1.latest_run_id);
      assert.equal(halted.stopHandoff.artifacts[0]!.truthStatus, 'not_checked');

      // Direct resume / retry / fork blocked with 409 on exhausted budget
      await assert.rejects(() => core.goals.retryNode(created.goal.id, n1.id), /budget is exhausted/i);
      await assert.rejects(() => core.goals.resumeNode(created.goal.id, n1.id), /budget is exhausted/i);
      await assert.rejects(() => core.goals.forkNodeFromCheckpoint(created.goal.id, n1.id), /budget is exhausted/i);

      // Independent truth verification directly on the timed-out checkpoint run -> GREEN!
      const verdict = await core.verifyRunTruth(n1.latest_run_id);
      assert.equal(verdict.verdict, 'green');
      assert.equal(verdict.passedChecks, 1);

      const afterVerify = core.goals.getGoalDetail(created.goal.id);
      assert.equal(afterVerify.stopHandoff!.artifacts[0]!.truthStatus, 'passed');

      // Confirm captured artifact -> zero-LLM finalize directly into `review_required` (NOT re-halted!)
      const finalized = await core.goals.confirmNodeArtifact(created.goal.id, n1.id, {
        markAs: 'succeeded',
        decidedBy: 'owner',
      });
      assert.equal(finalized.goal.state, 'review_required');
      assert.equal(finalized.goal.verdict, 'green');
      assert.ok(finalized.goal.merged_tree_sha);
      assert.equal(finalized.nodes[0]!.attempt_count, 1, 'Failed/timeout attempt stays non-refundable (count = 1)');
    } finally {
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('excludes permanently interrupted runs from Eval Bench avgDurationMs/p50DurationMs and counts unknownUsageCount', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-v2a-eval-'));
    const repo = await initTempRepo(root);
    const storage = openMemoryStorage();
    const okAdapter: RuntimeAdapter = {
      kind: 'fake',
      async probeBinaryVersion() {
        return 'eval-1.0';
      },
      async run(input: RuntimeRunInput) {
        input.onEvent({ kind: 'started' });
        return { summary: 'ok', nativeSessionId: null };
      },
    };
    const adapters = new RuntimeAdapterRegistry();
    adapters.register(okAdapter);
    const core = new ControlPlane(storage, adapters, { allowedRoots: [root] });

    try {
      const proj = await core.registerProject(repo, 'Eval Demo');
      core.harnesses.create({ id: 'h-fake', adapterKind: 'fake', name: 'Fake', binOrUrl: 'fake' });
      core.harnesses.recordCapabilities({
        harnessId: 'h-fake',
        versionId: 'eval-1.0',
        env: currentEnvPlatform(),
        fsDelegate: true,
        directDiskWriteBypass: false,
        terminalDelegate: true,
        sessionLoad: false,
        sessionResume: false,
        evidenceRef: 'test',
      });
      const { suite } = core.evals.createSuite({
        projectId: proj.id,
        name: 'Latency Suite',
        cases: [
          { title: 'C1', description: 'd1', acceptanceKind: 'evidence-review', paths: [], checks: [] },
          { title: 'C2', description: 'd2', acceptanceKind: 'evidence-review', paths: [], checks: [] },
        ],
      });
      const started = await core.evals.runBatch(suite.id, {
        variants: [{ label: 'v1', harnessId: 'h-fake' }],
        createdBy: 'owner',
      });
      await core.waitForIdle();

      const items = core.storage.db
        .prepare('SELECT run_id FROM eval_batch_items WHERE batch_id = ? ORDER BY rowid ASC')
        .all(started.batch.id) as Array<{ run_id: string }>;
      // Pin run 1 = clean 200ms with usage; run 2 = interrupted 999_999ms with missing usage
      core.storage.db.prepare(
        "UPDATE task_runs SET interrupted = 0, duration_ms = 200, token_in = 10, token_out = 5, token_source = 'provider-usage', cost_micro_usd = 0 WHERE id = ?",
      ).run(items[0]!.run_id);
      core.storage.db.prepare(
        'UPDATE task_runs SET interrupted = 1, duration_ms = 999999, token_in = NULL, token_out = NULL, token_source = NULL, cost_micro_usd = NULL WHERE id = ?',
      ).run(items[1]!.run_id);

      const report = await core.evals.getBatchReport(started.batch.id);
      const row = report.scoreboard[0]!;
      assert.equal(row.avgDurationMs, 200, 'Interrupted run must be excluded from avgDurationMs');
      assert.equal(row.p50DurationMs, 200, 'Interrupted run must be excluded from p50DurationMs');
      assert.equal(row.interruptedCount, 1);
      assert.equal(row.unknownUsageCount, 1);
    } finally {
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
