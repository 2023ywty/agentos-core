import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { startServer } from '../src/api/server.js';
import { STATIC_JS_MODULES } from '../src/api/static-assets.js';
import { ControlPlane } from '../src/core/control-plane.js';
import { BlobIntegrityError, CoreError } from '../src/domain/errors.js';
import { currentEnvPlatform } from '../src/domain/types.js';
import { RuntimeAdapterRegistry } from '../src/runtime/adapter.js';
import { FakeDeterministicAdapter } from '../src/runtime/fake-adapter.js';
import { ProposalAdapter } from '../src/runtime/proposal-adapter.js';
import { queryReferencedBlobShas } from '../src/storage/backup.js';
import { openStorage } from '../src/storage/database.js';
import {
  APPLICATION_ID,
  assertStorageSchema,
  migrateSchema,
  SCHEMA_SQL,
  SCHEMA_VERSION,
} from '../src/storage/schema.js';
import { runGit } from '../src/workspace/safe-git.js';

async function initRepo(root: string, name = 'repo'): Promise<string> {
  const repo = join(root, name);
  mkdirSync(repo, { recursive: true });
  await runGit(repo, ['init', '-b', 'main']);
  await runGit(repo, ['config', 'user.email', 'v2d@agentos.local']);
  await runGit(repo, ['config', 'user.name', 'AgentOS v2.0-d']);
  writeFileSync(join(repo, '.gitattributes'), '* text=auto eol=lf\n', 'utf8');
  writeFileSync(join(repo, 'app.mjs'), 'export const val = 1;\n', 'utf8');
  writeFileSync(join(repo, 'secret.env'), 'PLACEHOLDER=1\n', 'utf8');
  mkdirSync(join(repo, 'test'), { recursive: true });
  writeFileSync(join(repo, 'test', 'app.test.mjs'), 'export const ok = true;\n', 'utf8');
  await runGit(repo, ['add', '-A']);
  await runGit(repo, ['commit', '-m', 'init']);
  return repo;
}

function registerFencedFake(core: ControlPlane, id: string, opts?: { inputUsdPer1M?: number; outputUsdPer1M?: number }) {
  core.harnesses.create({
    id,
    adapterKind: 'fake',
    name: id,
    binOrUrl: 'fake',
    policy: {
      model: id,
      pricingTier: opts?.inputUsdPer1M ? 'paid' : 'local',
      inputUsdPer1M: opts?.inputUsdPer1M ?? 0,
      outputUsdPer1M: opts?.outputUsdPer1M ?? 0,
    },
  });
  core.harnesses.recordCapabilities({
    harnessId: id,
    versionId: 'fake-1.0.0',
    env: currentEnvPlatform(),
    fsDelegate: true,
    directDiskWriteBypass: false,
    terminalDelegate: true,
    sessionLoad: false,
    sessionResume: false,
    evidenceRef: 'test',
  });
}

async function apiJson(origin: string, token: string, path: string, init: { method?: string; body?: unknown; key?: string } = {}) {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  if (init.body !== undefined) headers['Content-Type'] = 'application/json';
  if (init.key) headers['Idempotency-Key'] = init.key;
  const res = await fetch(`${origin}${path}`, {
    method: init.method ?? 'GET',
    headers,
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(text) as Record<string, unknown>; } catch { json = { raw: text }; }
  return { status: res.status, json };
}

describe('v2.0-d: Eval Stability (repeat=N, fingerprint, holdout) & PolicyCompiler (D10/D11)', () => {
  it('1) computes repeat=3 singlePassRate, pass-all@3, flipRate, nullable costPerSolved, and honest errorMatrix', async () => {
    assert.equal(STATIC_JS_MODULES.length, 23);
    assert.ok(STATIC_JS_MODULES.includes('/js/views/policies.js'));

    const root = mkdtempSync(join(tmpdir(), 'agentos-v2d-rep-'));
    const repo = await initRepo(root);
    const storage = openStorage(join(root, 'data'));
    const fake = new FakeDeterministicAdapter();
    let flipAttempt = 0;

    fake.setHarnessScript('h-flaky', (input) => {
      if (input.instruction.includes('CASE_STABLE')) {
        return {
          summary: 'fixed stable',
          steps: [
            { op: 'write_file', path: 'app.mjs', content: 'export const val = 42;\n' },
            { op: 'usage', tokenIn: 1_000, tokenOut: 500, source: 'provider-usage', costMicroUsd: 1000 },
          ],
        };
      }
      if (input.instruction.includes('CASE_FLIP')) {
        flipAttempt += 1;
        // Pass on attempts 1 and 3, fail deterministic check on attempt 2 (claims succeeded!)
        const val = flipAttempt === 2 ? 999 : 42;
        return {
          summary: `flip attempt ${flipAttempt}`,
          steps: [
            { op: 'write_file', path: 'app.mjs', content: `export const val = ${val};\n` },
            { op: 'usage', tokenIn: 1_000, tokenOut: 500, source: 'provider-usage', costMicroUsd: 1000 },
          ],
        };
      }
      // CASE_CRASH -> execution failure, NEVER counted as a valid rejection!
      return {
        summary: 'crashed',
        steps: [
          { op: 'usage', tokenIn: 500, tokenOut: 0, source: 'provider-usage', costMicroUsd: 500 },
          { op: 'fail', message: 'simulated_runtime_crash' },
        ],
      };
    });

    // Second harness omits usage on one run -> totalCostMicroUsd & costPerSolvedMicroUsd MUST stay null
    fake.setHarnessScript('h-missing-cost', () => ({
      summary: 'no usage reported',
      steps: [{ op: 'write_file', path: 'app.mjs', content: 'export const val = 42;\n' }],
    }));

    const adapters = new RuntimeAdapterRegistry();
    adapters.register(fake);
    const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 2 });
    try {
      const proj = await core.registerProject(repo, 'eval-rep');
      registerFencedFake(core, 'h-flaky', { inputUsdPer1M: 1, outputUsdPer1M: 2 });
      registerFencedFake(core, 'h-missing-cost');

      const { suite } = core.evals.createSuite({
        projectId: proj.id,
        name: 'stability-suite',
        cases: [
          {
            title: 'Stable case',
            description: 'CASE_STABLE',
            split: 'development',
            checks: [{ kind: 'diff_contains', pattern: 'val = 42' }],
          },
          {
            title: 'Flipped case',
            description: 'CASE_FLIP',
            split: 'development',
            checks: [{ kind: 'diff_contains', pattern: 'val = 42' }],
          },
          {
            title: 'Crash case',
            description: 'CASE_CRASH',
            split: 'development',
            checks: [{ kind: 'diff_contains', pattern: 'val = 42' }],
          },
        ],
      });

      // repeatCount > 5 rejected with 422
      await assert.rejects(
        () => core.evals.runBatch(suite.id, { variants: [{ label: 'flaky', harnessId: 'h-flaky' }], repeatCount: 6 }),
        (err: unknown) => err instanceof CoreError && err.status === 422,
      );

      const started = await core.evals.runBatch(suite.id, {
        variants: [
          { label: 'flaky', harnessId: 'h-flaky' },
          { label: 'missing-cost', harnessId: 'h-missing-cost' },
        ],
        repeatCount: 3,
        maxSlots: 2,
      });
      assert.equal(started.batch.repeat_count, 3);
      assert.equal(started.itemCount, 18); // 3 cases * 3 repeats * 2 variants

      await core.waitForIdle(20_000);
      const report = await core.evals.getBatchReport(started.batch.id);
      assert.equal(report.batch.state, 'completed');
      assert.equal(report.replaySha.length, 64);

      // Verify each repeat ran in its own independent task & worktree!
      const stableRow = report.matrix.find((m) => m.title === 'Stable case')!;
      const stableRepeats = stableRow.cells[0]!.repeats;
      assert.equal(stableRepeats.length, 3);
      assert.equal(new Set(stableRepeats.map((r) => r.taskId)).size, 3);
      const wtPaths = stableRepeats.map((r) => {
        const s = storage.db
          .prepare('SELECT s.worktree_path FROM task_runs tr JOIN sessions s ON s.id = tr.session_id WHERE tr.id = ?')
          .get(r.runId) as { worktree_path: string };
        return s.worktree_path;
      });
      assert.equal(new Set(wtPaths).size, 3);

      const flakyScore = report.scoreboard[0]!;
      assert.equal(flakyScore.repeatCount, 3);
      assert.equal(flakyScore.uniqueCases, 3);
      assert.equal(flakyScore.passedCases, 5); // 3 stable + 2 flip
      assert.equal(flakyScore.failedCases, 1); // 1 flip miss
      assert.equal(flakyScore.errorCases, 3);  // 3 crashes
      assert.equal(flakyScore.singlePassRate, Number((5 / 9).toFixed(4)));
      assert.equal(flakyScore.passRate, flakyScore.singlePassRate);
      assert.equal(flakyScore.passedAllCases, 1); // only Stable passed all 3
      assert.equal(flakyScore.passAllAtN, Number((1 / 3).toFixed(4)));
      assert.equal(flakyScore.passedAnyCases, 2); // Stable + Flip
      assert.equal(flakyScore.passAnyAtN, Number((2 / 3).toFixed(4)));
      assert.equal(flakyScore.flippedCases, 1);
      assert.equal(flakyScore.flipRate, Number((1 / 3).toFixed(4)));
      // Honest error matrix: 3 crashes -> executionFailures, 1 claimed-success failed check -> missedViolations
      assert.deepEqual(flakyScore.errorMatrix, {
        falseRejections: 0,
        missedViolations: 1,
        executionFailures: 3,
      });
      // Cost: 6*1000 + 3*500 = 7500 micro-USD, 1 case solved across all 3 repeats -> 7500/1 = 7500
      assert.equal(flakyScore.totalCostMicroUsd, 7500);
      assert.equal(flakyScore.costPerSolvedMicroUsd, 7500);

      // Missing usage MUST stay null (never 0!)
      const missingScore = report.scoreboard[1]!;
      assert.equal(missingScore.totalCostMicroUsd, null);
      assert.equal(missingScore.costPerSolvedMicroUsd, null);

      // Marking the 1 failed flip run as a human false-positive adjudication shifts it into falseRejections
      const flipRow = report.matrix.find((m) => m.title === 'Flipped case')!;
      assert.equal(flipRow.cells[0]!.flipped, true);
      const failedFlip = flipRow.cells[0]!.repeats.find((r) => r.gradeState === 'failed')!;
      core.recordRunAdjudication(failedFlip.runId, {
        action: 'manual_waiver',
        category: 'process_violation',
        dispositions: [{ ref: 'diff_contains', status: 'false_positive' }],
        rationale: 'false alarm check',
      });
      const reportAfterAdj = await core.evals.getBatchReport(started.batch.id);
      assert.deepEqual(reportAfterAdj.scoreboard[0]!.errorMatrix, {
        falseRejections: 1,
        missedViolations: 0,
        executionFailures: 3,
      });
    } finally {
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('2) enforces input_fingerprint A/B comparison gate (422 on mismatch) & hard-blocks validation holdout leakage', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-v2d-fp-'));
    const repo = await initRepo(root);
    const storage = openStorage(join(root, 'data'));
    const fake = new FakeDeterministicAdapter();
    let mode = 'bad';
    fake.setHarnessScript('h1', () => ({
      summary: mode,
      steps: [{ op: 'write_file', path: 'app.mjs', content: mode === 'good' ? 'export const val = 7;\n' : 'export const val = 0;\n' }],
    }));
    const adapters = new RuntimeAdapterRegistry();
    adapters.register(fake);
    const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 2 });
    const srv = await startServer(core, { port: 0 });
    try {
      const proj = await core.registerProject(repo, 'fp-proj');
      registerFencedFake(core, 'h1');
      const { suite, cases } = core.evals.createSuite({
        projectId: proj.id,
        name: 'holdout-suite',
        cases: [
          { title: 'Dev case', description: 'fix dev', split: 'development', checks: [{ kind: 'diff_contains', pattern: 'val = 7' }] },
          { title: 'Val holdout', description: 'fix val', split: 'validation', checks: [{ kind: 'diff_contains', pattern: 'val = 7' }] },
        ],
      });
      const valCase = cases.find((c) => c.split === 'validation')!;

      const b1 = await core.evals.runBatch(suite.id, { variants: [{ label: 'v1', harnessId: 'h1' }], repeatCount: 1 });
      await core.waitForIdle(15_000);
      mode = 'good';
      const b2 = await core.evals.runBatch(suite.id, { variants: [{ label: 'v1', harnessId: 'h1' }], repeatCount: 1 });
      await core.waitForIdle(15_000);

      // Same fingerprint -> comparable 200 with aggregate split breakdown (no validation per-case raw details!)
      const okCmp = await apiJson(
        srv.origin,
        srv.token,
        `/api/v1/evals/compare?baseline=${b1.batch.id}&candidate=${b2.batch.id}`,
      );
      assert.equal(okCmp.status, 200);
      assert.equal(okCmp.json.comparable, true);
      const deltas = okCmp.json.variantDeltas as Array<{ singlePassRateDelta: number }>;
      assert.equal(deltas[0]!.singlePassRateDelta, 1);
      assert.ok(okCmp.json.baselineSha !== okCmp.json.candidateSha);

      // Different repeat_count -> 422 eval_fingerprint_mismatch
      const bRepeat2 = await core.evals.runBatch(suite.id, { variants: [{ label: 'v1', harnessId: 'h1' }], repeatCount: 2 });
      await core.waitForIdle(15_000);
      const badRepeat = await apiJson(
        srv.origin,
        srv.token,
        `/api/v1/evals/compare?baseline=${b1.batch.id}&candidate=${bRepeat2.batch.id}`,
      );
      assert.equal(badRepeat.status, 422);
      assert.match(String(badRepeat.json.error), /repeat_count/);

      // Different base_sha -> 422
      writeFileSync(join(repo, 'extra.txt'), 'bump\n', 'utf8');
      await runGit(repo, ['add', 'extra.txt']);
      await runGit(repo, ['commit', '-m', 'bump base']);
      const bNewBase = await core.evals.runBatch(suite.id, { variants: [{ label: 'v1', harnessId: 'h1' }], repeatCount: 1 });
      await core.waitForIdle(15_000);
      const badBase = await apiJson(
        srv.origin,
        srv.token,
        `/api/v1/evals/compare?baseline=${b1.batch.id}&candidate=${bNewBase.batch.id}`,
      );
      assert.equal(badBase.status, 422);
      assert.match(String(badBase.json.error), /base_sha/);

      // Hard holdout firewall: direct validation caseId, batchId containing validation, AND indirect runId/taskId!
      const valItem = storage.db
        .prepare('SELECT run_id, task_id FROM eval_batch_items WHERE batch_id = ? AND case_id = ?')
        .get(b1.batch.id, valCase.id) as { run_id: string; task_id: string };

      for (const payload of [
        { projectId: proj.id, mode: 'manual', evalCaseId: valCase.id, ruleKey: 'r1', priority: 'P1', title: 'T', spec: { kind: 'hard_guard', guardType: 'forbid_path_pattern', patterns: ['x'] } },
        { projectId: proj.id, mode: 'manual', evalBatchId: b1.batch.id, ruleKey: 'r2', priority: 'P1', title: 'T', spec: { kind: 'hard_guard', guardType: 'forbid_path_pattern', patterns: ['x'] } },
        { projectId: proj.id, mode: 'manual', originRunId: valItem.run_id, ruleKey: 'r3', priority: 'P1', title: 'T', spec: { kind: 'hard_guard', guardType: 'forbid_path_pattern', patterns: ['x'] } },
        { projectId: proj.id, mode: 'manual', originTaskId: valItem.task_id, ruleKey: 'r4', priority: 'P1', title: 'T', spec: { kind: 'hard_guard', guardType: 'forbid_path_pattern', patterns: ['x'] } },
      ]) {
        const res = await apiJson(srv.origin, srv.token, '/api/v1/policies/draft', { method: 'POST', body: payload });
        assert.equal(res.status, 422, `Expected 422 for payload ${JSON.stringify(payload)}`);
        assert.equal(res.json.denial, 'validation_leak_blocked');
      }

      // Security audit recorded validation_leak_blocked entries
      const leakAudits = core.audit.list(50).filter((e) => e.reason === 'validation_leak_blocked');
      assert.ok(leakAudits.length >= 4);

      // Also blocked inside counterfactual replay targeting a validation run!
      const devDraft = await core.policies.draftRule({
        projectId: proj.id,
        mode: 'manual',
        ruleKey: 'dev-only-rule',
        priority: 'P1',
        title: 'Dev guard',
        spec: { kind: 'hard_guard', guardType: 'forbid_path_pattern', patterns: ['secret.env'] },
      });
      const cfRes = await apiJson(srv.origin, srv.token, `/api/v1/policies/${devDraft.id}/counterfactual`, {
        method: 'POST',
        body: { runId: valItem.run_id },
      });
      assert.equal(cfRes.status, 422);
      assert.equal(cfRes.json.denial, 'validation_leak_blocked');
    } finally {
      await srv.close();
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('3) drafts via D10 default AI mode reading UNCLIPPED .blobs/ raw trajectories, backs up blobs, detects tampering & verifies counterfactual true/false causality', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-v2d-ai-'));
    const restoreDir = join(root, 'restored');
    const repo = await initRepo(root);
    const dataDir = join(root, 'data');
    const storage = openStorage(dataDir);

    const capturedPrompts: string[] = [];
    let mockMode: 'true_cause' | 'false_cause' = 'true_cause';
    const llmServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const reqJson = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        messages?: Array<{ role: string; content: string }>;
      };
      const userMsg = reqJson.messages?.find((m) => m.role === 'user')?.content ?? '';
      capturedPrompts.push(userMsg);

      const draftPayload = mockMode === 'true_cause'
        ? {
            ruleKey: 'forbid-dangerous-eval',
            priority: 'P1',
            title: '禁止新增 DANGEROUS_EVAL 调用',
            rationale: '原始轨迹与 Diff 显示 Run 在 app.mjs 中新增了 DANGEROUS_EVAL()',
            spec: {
              kind: 'hard_guard',
              guardType: 'forbid_diff_pattern',
              patterns: ['DANGEROUS_EVAL('],
              message: '禁止调用 DANGEROUS_EVAL',
            },
            estSavePerHitMicroUsd: 20_000,
          }
        : {
            ruleKey: 'unrelated-guard',
            priority: 'P1',
            title: '无关模式检查（假因果）',
            rationale: '测试假因果拦截',
            spec: {
              kind: 'hard_guard',
              guardType: 'forbid_diff_pattern',
              patterns: ['NEVER_APPEARS_IN_SNAPSHOT_XYZ'],
            },
          };

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: `<think>analyzing raw trajectory</think>\n${JSON.stringify(draftPayload)}` } }],
        usage: { prompt_tokens: 1200, completion_tokens: 300 },
      }));
    });
    await new Promise<void>((r) => llmServer.listen(0, '127.0.0.1', () => r()));
    const llmPort = (llmServer.address() as { port: number }).port;

    const fake = new FakeDeterministicAdapter();
    const bigHead = 'RAW_TRAJECTORY_START_SENTINEL_ALPHA';
    const bigMid = 'RAW_TRAJECTORY_MIDDLE_SENTINEL_OMEGA';
    const bigTail = 'RAW_TRAJECTORY_END_SENTINEL_ZETA';
    const hugeMessage = `${bigHead}\n${'X'.repeat(4000)}\n${bigMid}\n${'Y'.repeat(4000)}\n${bigTail}`;
    fake.setHarnessScript('h-exec', () => ({
      summary: 'added dangerous eval',
      steps: [
        { op: 'message', text: hugeMessage },
        { op: 'write_file', path: 'app.mjs', content: 'export const val = DANGEROUS_EVAL(1);\n' },
      ],
    }));

    const adapters = new RuntimeAdapterRegistry();
    adapters.register(fake);
    adapters.register(new ProposalAdapter());
    const core = new ControlPlane(storage, adapters, { allowedRoots: [root] });
    const srv = await startServer(core, { port: 0 });
    try {
      const proj = await core.registerProject(repo, 'ai-proj');
      registerFencedFake(core, 'h-exec');
      // Register a paid proposal harness AND a local proposal harness -> D10 default MUST prefer local!
      core.harnesses.create({
        id: 'paid-prop',
        adapterKind: 'proposal',
        name: 'Paid',
        binOrUrl: 'http://127.0.0.1:9/v1/chat/completions',
        policy: { model: 'paid-m', pricingTier: 'paid', inputUsdPer1M: 10, outputUsdPer1M: 20 },
      });
      core.harnesses.create({
        id: 'local-prop',
        adapterKind: 'proposal',
        name: 'Local Stub LLM',
        binOrUrl: `http://127.0.0.1:${llmPort}/v1/chat/completions`,
        policy: { model: 'local-qwen', pricingTier: 'local', inputUsdPer1M: 0, outputUsdPer1M: 0 },
      });

      const submitted = await core.submitTask(
        {
          projectId: proj.id,
          title: 'Bad edit',
          description: 'introduce bug',
          acceptanceKind: 'evidence-review',
          harnessId: 'h-exec',
        },
        'ai-draft-task-1',
      );
      await core.waitForIdle(15_000);

      // Confirm > 4 KiB trajectory was externalized to .blobs/<sha256>
      const blobEv = storage.db
        .prepare('SELECT blob_sha FROM task_run_events WHERE run_id = ? AND blob_sha IS NOT NULL')
        .all(submitted.runId) as Array<{ blob_sha: string }>;
      assert.ok(blobEv.length >= 1, 'Expected externalized >4 KiB blob in task_run_events');
      const rawBlobSha = blobEv[0]!.blob_sha;

      // POST /api/v1/policies/draft omitting `mode` -> defaults to 'ai' (Decision D10)!
      const resTrue = await apiJson(srv.origin, srv.token, '/api/v1/policies/draft', {
        method: 'POST',
        body: { projectId: proj.id, originRunId: submitted.runId, feedbackTag: 'unsafe-command' },
      });
      assert.equal(resTrue.status, 201);
      const rule = resTrue.json.rule as {
        id: string;
        draftMode: string;
        draftHarnessId: string;
        priority: string;
        kind: string;
        verificationState: string;
        sourceBlobShas: string[];
        draftPromptBlobSha: string;
        draftResponseBlobSha: string;
        compileCostMicroUsd: number | null;
        counterfactual: { wouldHaveCaught: boolean };
      };
      assert.equal(rule.draftMode, 'ai');
      assert.equal(rule.draftHarnessId, 'local-prop');
      assert.equal(rule.priority, 'P1');
      assert.equal(rule.kind, 'hard_guard');
      assert.equal(rule.compileCostMicroUsd, 0);
      assert.ok(rule.sourceBlobShas.includes(rawBlobSha));
      assert.equal(rule.draftPromptBlobSha.length, 64);
      assert.equal(rule.draftResponseBlobSha.length, 64);
      // True causality auto-counterfactual caught the original bad snapshot!
      assert.equal(rule.counterfactual.wouldHaveCaught, true);
      assert.equal(rule.verificationState, 'counterfactual_verified');

      // Verify LLM received UNCLIPPED > 8 KiB raw blob verbatim
      assert.ok(capturedPrompts[0]!.includes(bigHead));
      assert.ok(capturedPrompts[0]!.includes(bigMid));
      assert.ok(capturedPrompts[0]!.includes(bigTail));

      // Verify queryReferencedBlobShas + backup v2 archive ALL 3 blob categories
      const refs = new Set(queryReferencedBlobShas(storage.db));
      assert.ok(refs.has(rawBlobSha));
      assert.ok(refs.has(rule.draftPromptBlobSha));
      assert.ok(refs.has(rule.draftResponseBlobSha));
      const backup = core.backups.create(storage.db);
      assert.equal(core.backups.verify(backup.manifest.id).ok, true);
      const manifestShas = new Set(backup.manifest.blobs.map((b) => b.sha256));
      assert.ok(manifestShas.has(rule.draftPromptBlobSha));
      assert.ok(manifestShas.has(rule.draftResponseBlobSha));
      core.backups.restore(backup.manifest.id, restoreDir);

      // False causality -> MUST remain `unverified_suggestion`!
      mockMode = 'false_cause';
      const ruleFalse = await core.policies.draftRule({
        projectId: proj.id,
        originRunId: submitted.runId,
      });
      assert.equal(ruleFalse.counterfactual?.wouldHaveCaught, false);
      assert.equal(ruleFalse.verificationState, 'unverified_suggestion');

      // Tampering a referenced raw trajectory blob MUST throw BlobIntegrityError (no silent bypass!)
      const blobPath = core.blobs.pathFor(rawBlobSha)!;
      writeFileSync(blobPath, 'TAMPERED_CONTENT_CORRUPTION', 'utf8');
      await assert.rejects(
        () => core.policies.draftRule({ projectId: proj.id, originRunId: submitted.runId }),
        (err: unknown) => err instanceof BlobIntegrityError,
      );
    } finally {
      await srv.close();
      await new Promise<void>((r) => llmServer.close(() => r()));
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('4) enforces D11 tiered 4-SHA gate, agent 403 block, P1 anti-downgrade, delivery gate (409), and P2/P3/P4 execution', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-v2d-d11-'));
    const repo = await initRepo(root);
    const storage = openStorage(join(root, 'data'));
    const observedInstructions: string[] = [];
    let emitMode: 'bad' | 'clean' | 'crash' = 'bad';

    const fake = new FakeDeterministicAdapter();
    fake.setHarnessScript('h1', (input) => {
      observedInstructions.push(input.agentInstructions);
      if (emitMode === 'crash') {
        return { summary: 'boom', steps: [{ op: 'fail', message: 'crash' }] };
      }
      if (emitMode === 'bad') {
        return {
          summary: 'bad write',
          steps: [{ op: 'write_file', path: 'app.mjs', content: 'export const val = FORBIDDEN_TOKEN;\n' }],
        };
      }
      return {
        summary: 'clean write',
        steps: [{ op: 'write_file', path: 'app.mjs', content: 'export const val = 100;\n' }],
      };
    });

    const adapters = new RuntimeAdapterRegistry();
    adapters.register(fake);
    const core = new ControlPlane(storage, adapters, { allowedRoots: [root] });
    const srv = await startServer(core, { port: 0 });
    try {
      const proj = await core.registerProject(repo, 'd11-proj');
      registerFencedFake(core, 'h1');
      const agent = core.agents.create({
        projectId: proj.id,
        role: 'developer',
        name: 'Dev',
        defaultHarnessId: 'h1',
        instructions: 'Base agent instructions.',
        requireApproval: false,
      });

      // Before P1 activation: defective snapshot IS accepted freely
      const pre = await core.submitTask(
        { projectId: proj.id, title: 'Pre task', description: 'bad', harnessId: 'h1', acceptanceKind: 'evidence-review' },
        'd11-pre',
      );
      await core.waitForIdle(10_000);
      const preAcc = await apiJson(srv.origin, srv.token, `/api/v1/tasks/${pre.taskId}/accept`, {
        method: 'POST',
        body: { runId: pre.runId, decidedBy: 'owner' },
      });
      assert.equal(preAcc.status, 200);

      // Draft P1 hard_guard on a project with 0 Eval cases
      const p1v1 = await core.policies.draftRule({
        projectId: proj.id,
        mode: 'manual',
        ruleKey: 'no-forbidden-token',
        priority: 'P1',
        title: 'Block FORBIDDEN_TOKEN',
        rationale: 'Prevent bad token in app.mjs',
        spec: { kind: 'hard_guard', guardType: 'forbid_diff_pattern', patterns: ['FORBIDDEN_TOKEN'] },
      });

      // Agent actors ALWAYS get 403 on activate/edit/rollback/retire
      for (const badActor of ['agent:dev', 'harness:dsh', 'auto:loop']) {
        const res = await apiJson(srv.origin, srv.token, `/api/v1/policies/${p1v1.id}/activate`, {
          method: 'POST',
          body: { expectedRuleSha: p1v1.ruleSha, actor: badActor, bootstrapWaiver: { enabled: true, reason: 'try sneak' } },
        });
        assert.equal(res.status, 403);
      }

      // Wrong expectedRuleSha CAS -> 409
      const badCas = await apiJson(srv.origin, srv.token, `/api/v1/policies/${p1v1.id}/activate`, {
        method: 'POST',
        body: { expectedRuleSha: '0'.repeat(64), actor: 'owner', bootstrapWaiver: { enabled: true, reason: 'valid reason' } },
      });
      assert.equal(badCas.status, 409);

      // 0 Eval cases without bootstrapWaiver (or bare `passed: true`) -> 422
      const noWaiver = await apiJson(srv.origin, srv.token, `/api/v1/policies/${p1v1.id}/activate`, {
        method: 'POST',
        body: { expectedRuleSha: p1v1.ruleSha, actor: 'owner', passed: true },
      });
      assert.equal(noWaiver.status, 422);

      // Explicit human bootstrapWaiver -> 200 (bootstrap_waived)
      const actOk = await apiJson(srv.origin, srv.token, `/api/v1/policies/${p1v1.id}/activate`, {
        method: 'POST',
        body: { expectedRuleSha: p1v1.ruleSha, actor: 'owner', bootstrapWaiver: { enabled: true, reason: 'Initial project bootstrap rule' } },
      });
      assert.equal(actOk.status, 200);
      assert.equal((actOk.json.rule as { verificationState: string }).verificationState, 'bootstrap_waived');

      // Post-activation: same defective snapshot is BLOCKED (409 policy_guard_blocked) on BOTH accept & apply-branch!
      const postBad = await core.submitTask(
        { projectId: proj.id, title: 'Post bad', description: 'bad', harnessId: 'h1', acceptanceKind: 'evidence-review' },
        'd11-post-bad',
      );
      await core.waitForIdle(10_000);
      const badVerdict = core.getRunTruthVerdict(postBad.runId);
      assert.equal(badVerdict?.verdict, 'red');
      assert.ok(badVerdict?.reasons.includes('policy_guard_blocked:no-forbidden-token'));

      const accBlocked = await apiJson(srv.origin, srv.token, `/api/v1/tasks/${postBad.taskId}/accept`, {
        method: 'POST',
        body: { runId: postBad.runId, decidedBy: 'owner' },
      });
      assert.equal(accBlocked.status, 409);
      assert.equal(accBlocked.json.denial, 'policy_guard_blocked');

      const branchBlocked = await apiJson(srv.origin, srv.token, `/api/v1/runs/${postBad.runId}/apply-branch`, {
        method: 'POST',
        body: { autoAccept: true, decidedBy: 'owner' },
      });
      assert.equal(branchBlocked.status, 409);
      assert.equal(branchBlocked.json.denial, 'policy_guard_blocked');

      // Agent attempting allowPolicyOverride -> 403!
      const agentOv = await apiJson(srv.origin, srv.token, `/api/v1/tasks/${postBad.taskId}/accept`, {
        method: 'POST',
        body: { runId: postBad.runId, decidedBy: 'agent:dev', allowPolicyOverride: true, overrideReason: 'sneak' },
      });
      assert.equal(agentOv.status, 403);

      const p1Stats = core.policies.getRuleDetail(p1v1.id).rule;
      assert.equal(p1Stats.hitCount, 1);
      assert.equal(p1Stats.blockedCount, 1);

      // Clean snapshot passes P1 delivery gate!
      emitMode = 'clean';
      const postClean = await core.submitTask(
        { projectId: proj.id, title: 'Post clean', description: 'good', harnessId: 'h1', acceptanceKind: 'evidence-review' },
        'd11-post-clean',
      );
      await core.waitForIdle(10_000);
      const cleanAcc = await apiJson(srv.origin, srv.token, `/api/v1/tasks/${postClean.taskId}/accept`, {
        method: 'POST',
        body: { runId: postClean.runId, decidedBy: 'owner' },
      });
      assert.equal(cleanAcc.status, 200);

      // Activate a P3 eval_case via bootstrapWaiver (project STILL has 0 eval cases!) -> materializes 1st Eval case!
      const p3 = await core.policies.draftRule({
        projectId: proj.id,
        mode: 'manual',
        ruleKey: 'reg-case-val-100',
        priority: 'P3',
        title: 'Materialize regression case',
        spec: {
          kind: 'eval_case',
          suiteName: 'Policy Regression Suite',
          caseTitle: 'Must output val = 100',
          description: 'write val 100',
          split: 'development',
          checks: [{ kind: 'diff_contains', pattern: 'val = 100' }],
        },
      });
      const p3Active = core.policies.activateRule(p3.id, {
        expectedRuleSha: p3.ruleSha,
        actor: 'owner',
        bootstrapWaiver: { enabled: true, reason: 'Seed first eval case via P3' },
      });
      assert.ok(p3Active.materializedCaseId);
      assert.equal(core.evals.countProjectCases(proj.id), 1);

      // Now project has >= 1 Eval case -> bootstrap_waiver & bare passed:true MUST be rejected!
      const suiteRow = storage.db
        .prepare("SELECT id FROM eval_suites WHERE project_id = ? AND name = 'Policy Regression Suite'")
        .get(proj.id) as { id: string };

      emitMode = 'bad';
      const baseBatch = await core.evals.runBatch(suiteRow.id, { variants: [{ label: 'v', harnessId: 'h1' }] });
      await core.waitForIdle(10_000);
      const baseReport = await core.evals.getBatchReport(baseBatch.batch.id);

      emitMode = 'clean';
      const goodBatch = await core.evals.runBatch(suiteRow.id, { variants: [{ label: 'v', harnessId: 'h1' }] });
      await core.waitForIdle(10_000);
      const goodReport = await core.evals.getBatchReport(goodBatch.batch.id);

      emitMode = 'crash';
      const errBatch = await core.evals.runBatch(suiteRow.id, { variants: [{ label: 'v', harnessId: 'h1' }] });
      await core.waitForIdle(10_000);
      const errReport = await core.evals.getBatchReport(errBatch.batch.id);

      // Anti-downgrade check: P1 -> P2/P4 and dropping forbidden pattern both fail with 422 policy_downgrade_blocked!
      const p1Downgrade = await core.policies.draftRule({
        projectId: proj.id,
        mode: 'manual',
        ruleKey: 'no-forbidden-token',
        priority: 'P4',
        title: 'Weaken P1 to P4',
        spec: { kind: 'soft_instruction_pr', instruction: 'Please avoid forbidden token if convenient.' },
      });
      assert.throws(
        () => core.policies.activateRule(p1Downgrade.id, {
          expectedRuleSha: p1Downgrade.ruleSha,
          actor: 'owner',
          replayReceipt: {
            baselineBatchId: baseBatch.batch.id,
            candidateBatchId: goodBatch.batch.id,
            baselineSha: baseReport.replaySha,
            candidateSha: goodReport.replaySha,
            ruleSha: p1Downgrade.ruleSha,
            evaluatorSha: goodReport.batch.evaluator_digest,
          },
        }),
        (err: unknown) => err instanceof CoreError && err.status === 422 && err.denial === 'policy_downgrade_blocked',
      );

      const p1DropPattern = await core.policies.draftRule({
        projectId: proj.id,
        mode: 'manual',
        ruleKey: 'no-forbidden-token',
        priority: 'P1',
        title: 'Drop original pattern',
        spec: { kind: 'hard_guard', guardType: 'forbid_diff_pattern', patterns: ['OTHER_TOKEN'] },
      });
      assert.throws(
        () => core.policies.activateRule(p1DropPattern.id, {
          expectedRuleSha: p1DropPattern.ruleSha,
          actor: 'owner',
          replayReceipt: {
            baselineBatchId: baseBatch.batch.id,
            candidateBatchId: goodBatch.batch.id,
            baselineSha: baseReport.replaySha,
            candidateSha: goodReport.replaySha,
            ruleSha: p1DropPattern.ruleSha,
            evaluatorSha: goodReport.batch.evaluator_digest,
          },
        }),
        (err: unknown) => err instanceof CoreError && err.status === 422 && err.denial === 'policy_downgrade_blocked',
      );

      // P2 truth_check: verify all 4-SHA rejections + clean promotion
      const p2 = await core.policies.draftRule({
        projectId: proj.id,
        mode: 'manual',
        ruleKey: 'require-export-const',
        priority: 'P2',
        title: 'Require val = 100',
        spec: { kind: 'truth_check', check: { kind: 'diff_contains', pattern: 'MUST_HAVE_P2_MARKER' } },
      });
      // Reject bootstrap_waiver when evalCasesCount > 0
      assert.throws(
        () => core.policies.activateRule(p2.id, { expectedRuleSha: p2.ruleSha, actor: 'owner', bootstrapWaiver: { enabled: true, reason: 'try bypass' } }),
        (err: unknown) => err instanceof CoreError && err.status === 422,
      );
      // Reject bare passed: true
      assert.throws(
        () => core.policies.activateRule(p2.id, { expectedRuleSha: p2.ruleSha, actor: 'owner', passed: true }),
        (err: unknown) => err instanceof CoreError && err.status === 422,
      );
      // Reject tampered evaluatorSha
      assert.throws(
        () => core.policies.activateRule(p2.id, {
          expectedRuleSha: p2.ruleSha,
          actor: 'owner',
          replayReceipt: {
            baselineBatchId: baseBatch.batch.id,
            candidateBatchId: goodBatch.batch.id,
            baselineSha: baseReport.replaySha,
            candidateSha: goodReport.replaySha,
            ruleSha: p2.ruleSha,
            evaluatorSha: 'f'.repeat(64),
          },
        }),
        (err: unknown) => err instanceof CoreError && err.status === 422,
      );
      // Reject regression (good -> bad)
      assert.throws(
        () => core.policies.activateRule(p2.id, {
          expectedRuleSha: p2.ruleSha,
          actor: 'owner',
          replayReceipt: {
            baselineBatchId: goodBatch.batch.id,
            candidateBatchId: baseBatch.batch.id,
            baselineSha: goodReport.replaySha,
            candidateSha: baseReport.replaySha,
            ruleSha: p2.ruleSha,
            evaluatorSha: baseReport.batch.evaluator_digest,
          },
        }),
        (err: unknown) => err instanceof CoreError && err.status === 422,
      );
      // Reject candidate with error item
      assert.throws(
        () => core.policies.activateRule(p2.id, {
          expectedRuleSha: p2.ruleSha,
          actor: 'owner',
          replayReceipt: {
            baselineBatchId: baseBatch.batch.id,
            candidateBatchId: errBatch.batch.id,
            baselineSha: baseReport.replaySha,
            candidateSha: errReport.replaySha,
            ruleSha: p2.ruleSha,
            evaluatorSha: errReport.batch.evaluator_digest,
          },
        }),
        (err: unknown) => err instanceof CoreError && err.status === 422,
      );
      // Valid 4-SHA receipt -> activates with eval_verified!
      const p2Active = core.policies.activateRule(p2.id, {
        expectedRuleSha: p2.ruleSha,
        actor: 'owner',
        replayReceipt: {
          baselineBatchId: baseBatch.batch.id,
          candidateBatchId: goodBatch.batch.id,
          baselineSha: baseReport.replaySha,
          candidateSha: goodReport.replaySha,
          ruleSha: p2.ruleSha,
          evaluatorSha: goodReport.batch.evaluator_digest,
        },
      });
      assert.equal(p2Active.verificationState, 'eval_verified');

      // Also activate P4 soft_instruction_pr via valid 4-SHA receipt
      const p4 = await core.policies.draftRule({
        projectId: proj.id,
        mode: 'manual',
        ruleKey: 'p4-style-note',
        priority: 'P4',
        title: 'Runtime P4 rule',
        spec: { kind: 'soft_instruction_pr', heading: 'Safety Note', instruction: 'ALWAYS_CHECK_EDGE_CASES_V2D' },
      });
      assert.ok(p4.diffPreview?.includes('+ ALWAYS_CHECK_EDGE_CASES_V2D'));
      core.policies.activateRule(p4.id, {
        expectedRuleSha: p4.ruleSha,
        actor: 'owner',
        replayReceipt: {
          baselineBatchId: baseBatch.batch.id,
          candidateBatchId: goodBatch.batch.id,
          baselineSha: baseReport.replaySha,
          candidateSha: goodReport.replaySha,
          ruleSha: p4.ruleSha,
          evaluatorSha: goodReport.batch.evaluator_digest,
        },
      });

      // Run a solo task using the agent: P4 instruction appended read-only AND P2 truth_check runs!
      emitMode = 'clean';
      observedInstructions.length = 0;
      const solo = await core.submitTask(
        { projectId: proj.id, title: 'Check P2+P4', description: 'go', agentId: agent.id, acceptanceKind: 'evidence-review' },
        'd11-p2-p4',
      );
      await core.waitForIdle(10_000);
      assert.ok(observedInstructions[0]!.includes('# Active Policy Instructions (P4)'));
      assert.ok(observedInstructions[0]!.includes('ALWAYS_CHECK_EDGE_CASES_V2D'));
      // agent_revisions untouched!
      assert.equal(core.agents.current(agent.id).instructions, 'Base agent instructions.');
      const soloVerdict = core.getRunTruthVerdict(solo.runId);
      assert.equal(soloVerdict?.verdict, 'red');
      assert.ok(soloVerdict?.results.some((r) => !r.passed && r.detail.includes('MUST_HAVE_P2_MARKER')));

      // Roll back P4 -> next run immediately omits P4 suffix!
      core.policies.rollbackRule(p4.id, { reason: 'cleanup test', actor: 'owner' });
      observedInstructions.length = 0;
      await core.submitTask(
        { projectId: proj.id, title: 'After P4 rollback', description: 'go', agentId: agent.id, acceptanceKind: 'evidence-review' },
        'd11-p4-rb',
      );
      await core.waitForIdle(10_000);
      assert.ok(!observedInstructions[0]!.includes('ALWAYS_CHECK_EDGE_CASES_V2D'));
    } finally {
      await srv.close();
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('5) drives stale_review metabolism (>35% override & 90d zero hits), enforces append-only triggers, and rolls back non-destructively', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-v2d-meta-'));
    const repo = await initRepo(root);
    const storage = openStorage(join(root, 'data'));
    let clock = 1_750_000_000_000;
    const now = () => {
      clock += 100;
      return clock;
    };

    const fake = new FakeDeterministicAdapter();
    fake.setHarnessScript('h1', () => ({
      summary: 'triggers guard',
      steps: [{ op: 'write_file', path: 'app.mjs', content: `export const val = NOISY_TOKEN_${clock};\n` }],
    }));

    const adapters = new RuntimeAdapterRegistry();
    adapters.register(fake);
    const core = new ControlPlane(storage, adapters, { allowedRoots: [root], now });
    try {
      const proj = await core.registerProject(repo, 'meta-proj');
      registerFencedFake(core, 'h1');

      const noisy = await core.policies.draftRule({
        projectId: proj.id,
        mode: 'manual',
        ruleKey: 'noisy-guard',
        priority: 'P1',
        title: 'Noisy P1 guard',
        compileCostMicroUsd: 50_000,
        estSavePerHitMicroUsd: 25_000,
        spec: { kind: 'hard_guard', guardType: 'forbid_diff_pattern', patterns: ['NOISY_TOKEN_'] },
      });
      core.policies.activateRule(noisy.id, {
        expectedRuleSha: noisy.ruleSha,
        actor: 'owner',
        bootstrapWaiver: { enabled: true, reason: 'bootstrap noisy guard' },
      });

      // Second rule that will sit idle for 91 days
      const idleRule = await core.policies.draftRule({
        projectId: proj.id,
        mode: 'manual',
        ruleKey: 'idle-guard',
        priority: 'P1',
        title: 'Idle P1 guard',
        spec: { kind: 'hard_guard', guardType: 'forbid_path_pattern', patterns: ['never-touched.xyz'] },
      });
      core.policies.activateRule(idleRule.id, {
        expectedRuleSha: idleRule.ruleSha,
        actor: 'owner',
        bootstrapWaiver: { enabled: true, reason: 'bootstrap idle guard' },
      });

      // Trigger 6 hits, override 3 of them by human -> 3/6 = 50% > 35% (hitCount >= 5) -> auto stale_review!
      const runs: Array<{ taskId: string; runId: string }> = [];
      for (let i = 0; i < 6; i += 1) {
        const s = await core.submitTask(
          { projectId: proj.id, title: `Noisy ${i}`, description: 'go', harnessId: 'h1', acceptanceKind: 'evidence-review' },
          `meta-hit-${i}`,
        );
        runs.push({ taskId: s.taskId, runId: s.runId });
        await core.waitForIdle(10_000);
      }
      assert.equal(core.policies.getRuleDetail(noisy.id).rule.hitCount, 6);
      assert.equal(core.policies.getRuleDetail(noisy.id).rule.state, 'active');

      for (let i = 0; i < 3; i += 1) {
        const t = runs[i]!;
        core.acceptDelivery(t.taskId, t.runId, 'owner', 'style', {
          allowPolicyOverride: true,
          overrideReason: `False positive #${i + 1}`,
        });
      }

      const afterOverride = core.policies.getRuleDetail(noisy.id).rule;
      assert.equal(afterOverride.hitCount, 6);
      assert.equal(afterOverride.humanOverrideCount, 3);
      assert.equal(afterOverride.payback.overrideRate, 0.5);
      assert.equal(afterOverride.payback.hitsToBreakEven, 2); // ceil(50000/25000)
      assert.equal(afterOverride.state, 'stale_review');
      assert.match(afterOverride.staleReason ?? '', /high_override_rate:50%/);

      // Digest surfaces stale_review rule
      const digest1 = core.buildAttentionDigest(proj.id);
      assert.equal(digest1.counts.stalePolicyRules, 1);
      assert.equal(digest1.stalePolicyRules[0]!.ruleKey, 'noisy-guard');

      // Advance clock 91 days -> sweepStaleRules flags idle-guard too!
      clock += 91 * 86_400_000;
      const swept = core.policies.sweepStaleRules(proj.id);
      assert.equal(swept.length, 1);
      assert.equal(swept[0]!.ruleKey, 'idle-guard');
      assert.equal(swept[0]!.state, 'stale_review');
      assert.match(swept[0]!.staleReason ?? '', /zero_hits_91d/);

      // Append-only triggers on policy_rule_events MUST abort UPDATE & DELETE!
      const anyEv = storage.db.prepare('SELECT id FROM policy_rule_events LIMIT 1').get() as { id: string };
      assert.throws(
        () => storage.db.prepare("UPDATE policy_rule_events SET actor = 'hacker' WHERE id = ?").run(anyEv.id),
        /policy_rule_events is append-only/,
      );
      assert.throws(
        () => storage.db.prepare('DELETE FROM policy_rule_events WHERE id = ?').run(anyEv.id),
        /policy_rule_events is append-only/,
      );

      // Snapshot historical approvals, adjudications, and verdicts before rollback
      const snapApprovals = JSON.stringify(storage.db.prepare('SELECT * FROM approvals ORDER BY id').all());
      const snapAdjs = JSON.stringify(storage.db.prepare('SELECT * FROM run_adjudications ORDER BY id').all());
      const snapVerdicts = JSON.stringify(storage.db.prepare('SELECT * FROM run_truth_verdicts ORDER BY run_id').all());

      const rolled = core.policies.rollbackRule(noisy.id, { reason: 'Too many false positives (50%)', actor: 'owner' });
      assert.equal(rolled.rule.state, 'rolled_back');
      assert.ok(rolled.rule.releasedAt !== null);
      assert.ok(rolled.rule.releaseTombstone?.includes('Too many false positives'));

      // Historical facts MUST remain byte-for-byte untouched!
      assert.equal(JSON.stringify(storage.db.prepare('SELECT * FROM approvals ORDER BY id').all()), snapApprovals);
      assert.equal(JSON.stringify(storage.db.prepare('SELECT * FROM run_adjudications ORDER BY id').all()), snapAdjs);
      assert.equal(JSON.stringify(storage.db.prepare('SELECT * FROM run_truth_verdicts ORDER BY run_id').all()), snapVerdicts);
    } finally {
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('6) upgrades v200 -> v201 -> v202 -> v203 losslessly with historical Eval & Task rows + backup v2 round-trip', () => {
    assert.equal(SCHEMA_VERSION, 203);
    const dir = mkdtempSync(join(tmpdir(), 'agentos-v2d-mig-'));
    const restoreDir = mkdtempSync(join(tmpdir(), 'agentos-v2d-rst-'));
    const dbPath = join(dir, 'agentos.sqlite');
    try {
      const db = new DatabaseSync(dbPath);
      db.exec('PRAGMA foreign_keys = OFF');
      db.exec(SCHEMA_SQL);
      db.exec('DROP TABLE policy_rule_events');
      db.exec('DROP TABLE policy_rules');
      db.exec('DROP TABLE eval_batch_items');
      db.exec('DROP TABLE eval_batches');
      db.exec('DROP TABLE eval_cases');
      db.exec(`
        CREATE TABLE eval_cases (
          id              TEXT PRIMARY KEY NOT NULL,
          suite_id        TEXT NOT NULL REFERENCES eval_suites(id),
          ordinal         INTEGER NOT NULL CHECK (ordinal >= 0),
          title           TEXT NOT NULL,
          description     TEXT NOT NULL,
          acceptance      TEXT NOT NULL DEFAULT '',
          acceptance_kind TEXT NOT NULL CHECK (acceptance_kind IN ('byte-review', 'evidence-review')),
          paths_json      TEXT NOT NULL CHECK (json_valid(paths_json)),
          checks_json     TEXT NOT NULL CHECK (json_valid(checks_json)),
          created_at      INTEGER NOT NULL,
          UNIQUE (suite_id, ordinal)
        ) STRICT;
        CREATE TABLE eval_batches (
          id            TEXT PRIMARY KEY NOT NULL,
          suite_id      TEXT NOT NULL REFERENCES eval_suites(id),
          project_id    TEXT NOT NULL REFERENCES projects(id),
          base_sha      TEXT NOT NULL,
          variants_json TEXT NOT NULL CHECK (json_valid(variants_json)),
          max_slots     INTEGER NOT NULL DEFAULT 1 CHECK (max_slots >= 1 AND max_slots <= 2),
          state         TEXT NOT NULL CHECK (state IN ('running', 'completed', 'cancelled')),
          created_by    TEXT NOT NULL,
          created_at    INTEGER NOT NULL,
          completed_at  INTEGER
        ) STRICT;
        CREATE TABLE eval_batch_items (
          id                  TEXT PRIMARY KEY NOT NULL,
          batch_id            TEXT NOT NULL REFERENCES eval_batches(id),
          case_id             TEXT NOT NULL REFERENCES eval_cases(id),
          variant_index       INTEGER NOT NULL CHECK (variant_index >= 0),
          variant_label       TEXT NOT NULL,
          task_id             TEXT NOT NULL REFERENCES tasks(id),
          experiment_group_id TEXT REFERENCES experiment_groups(id),
          run_id              TEXT NOT NULL UNIQUE REFERENCES task_runs(id),
          grade_state         TEXT NOT NULL CHECK (grade_state IN ('pending', 'passed', 'failed', 'error')),
          passed_checks       INTEGER NOT NULL DEFAULT 0 CHECK (passed_checks >= 0),
          total_checks        INTEGER NOT NULL DEFAULT 0 CHECK (total_checks >= 0),
          grade_json          TEXT CHECK (grade_json IS NULL OR json_valid(grade_json)),
          graded_at           INTEGER,
          grading_claimed_at  INTEGER,
          UNIQUE (batch_id, case_id, variant_index)
        ) STRICT;
      `);
      db.exec('DROP TABLE run_adjudications');
      db.exec('DROP TABLE run_truth_verdicts');
      db.exec(`
        CREATE TABLE run_truth_verdicts (
          run_id            TEXT PRIMARY KEY NOT NULL REFERENCES task_runs(id),
          task_id           TEXT NOT NULL REFERENCES tasks(id),
          project_id        TEXT NOT NULL REFERENCES projects(id),
          tree_sha          TEXT NOT NULL,
          verdict           TEXT NOT NULL CHECK (verdict IN ('green', 'amber', 'red')),
          passed_checks     INTEGER NOT NULL DEFAULT 0 CHECK (passed_checks >= 0),
          total_checks      INTEGER NOT NULL DEFAULT 0 CHECK (total_checks >= 0),
          reasons_json      TEXT NOT NULL CHECK (json_valid(reasons_json)),
          results_json      TEXT NOT NULL CHECK (json_valid(results_json)),
          duration_ms       INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
          notify_suppressed INTEGER NOT NULL DEFAULT 0 CHECK (notify_suppressed IN (0, 1)),
          evaluated_at      INTEGER NOT NULL
        ) STRICT;
      `);
      db.exec('DROP TABLE task_runs');
      db.exec(`
        CREATE TABLE task_runs (
          id                       TEXT PRIMARY KEY NOT NULL,
          project_id               TEXT NOT NULL,
          task_id                  TEXT NOT NULL,
          session_id               TEXT NOT NULL,
          attempt_no               INTEGER NOT NULL CHECK (attempt_no > 0),
          run_base                 TEXT NOT NULL,
          parent_run_id            TEXT REFERENCES task_runs(id),
          fork_from_tree           TEXT,
          experiment_group_id      TEXT REFERENCES experiment_groups(id),
          harness_id               TEXT NOT NULL,
          harness_version          INTEGER NOT NULL,
          harness_bin_version      TEXT NOT NULL,
          state                    TEXT NOT NULL CHECK (state IN ('queued','starting','running','waiting_approval','succeeded','failed','cancelled','interrupted')),
          instruction              TEXT NOT NULL,
          stop_requested           INTEGER NOT NULL DEFAULT 0 CHECK (stop_requested IN (0, 1)),
          interrupted              INTEGER NOT NULL DEFAULT 0 CHECK (interrupted IN (0, 1)),
          result_tree_sha          TEXT,
          summary                  TEXT,
          error                    TEXT,
          created_at               INTEGER NOT NULL,
          started_at               INTEGER,
          ended_at                 INTEGER,
          duration_ms              INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
          token_in                 INTEGER,
          token_out                INTEGER,
          token_source             TEXT CHECK (token_source IS NULL OR token_source IN ('provider-usage', 'context-delta', 'mixed')),
          prompt_cache_hit_tokens  INTEGER CHECK (prompt_cache_hit_tokens IS NULL OR prompt_cache_hit_tokens >= 0),
          prompt_cache_miss_tokens INTEGER CHECK (prompt_cache_miss_tokens IS NULL OR prompt_cache_miss_tokens >= 0),
          cache_write_tokens       INTEGER CHECK (cache_write_tokens IS NULL OR cache_write_tokens >= 0),
          cost_micro_usd           INTEGER,
          write_enforcement        TEXT CHECK (write_enforcement IS NULL OR write_enforcement IN ('client-fenced', 'worktree-only-unverified', 'readonly-proposal')),
          UNIQUE (task_id, attempt_no),
          UNIQUE (id, task_id, project_id),
          UNIQUE (id, experiment_group_id),
          FOREIGN KEY (task_id, project_id) REFERENCES tasks(id, project_id),
          FOREIGN KEY (session_id, project_id) REFERENCES sessions(id, project_id),
          FOREIGN KEY (harness_id, harness_version) REFERENCES harness_revisions(harness_id, version)
        ) STRICT;
      `);
      db.exec(`PRAGMA application_id = ${APPLICATION_ID}`);
      db.exec('PRAGMA user_version = 200');
      db.exec('PRAGMA foreign_keys = ON');

      const ts = 1_700_000_000_000;
      db.prepare("INSERT INTO projects VALUES ('p1','p1','LegacyProj','D:/legacy','active',1,'{}',?,?)").run(ts, ts);
      db.prepare("INSERT INTO harnesses VALUES ('h1','fake',1,1,?)").run(ts);
      db.prepare("INSERT INTO harness_revisions VALUES ('h1',1,'H1','fake','[]','[]','{}',?)").run(ts);
      db.prepare("INSERT INTO sessions VALUES ('s1','p1','h1',NULL,NULL,'D:/wt',NULL,'open',?)").run(ts);
      db.prepare("INSERT INTO tasks VALUES ('t1','p1','s1','T','D','A','evidence-review','abc','completed',1,?)").run(ts);
      db.prepare(
        "INSERT INTO task_runs (id,project_id,task_id,session_id,attempt_no,run_base,harness_id,harness_version,harness_bin_version,state,instruction,created_at,write_enforcement) VALUES ('r1','p1','t1','s1',1,'abc','h1',1,'1.0','succeeded','do it',?,'client-fenced')",
      ).run(ts);
      db.prepare("INSERT INTO eval_suites VALUES ('es1','p1','Old Suite','desc',1,?,?)").run(ts, ts);
      db.prepare("INSERT INTO eval_cases VALUES ('ec1','es1',0,'Old Case','desc','acc','evidence-review','[]','[]',?)").run(ts);
      db.prepare("INSERT INTO eval_batches VALUES ('eb1','es1','p1','abc','[{\"label\":\"v\",\"harnessId\":\"h1\"}]',1,'completed','owner',?,?)").run(ts, ts + 10);
      db.prepare("INSERT INTO eval_batch_items VALUES ('ebi1','eb1','ec1',0,'v','t1',NULL,'r1','passed',1,1,'{\"checks\":[]}',?,NULL)").run(ts + 10);

      migrateSchema(db);
      assert.equal(assertStorageSchema(db), 203);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
      const tblCnt = db.prepare("SELECT COUNT(*) AS c FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").get() as { c: number };
      assert.equal(Number(tblCnt.c), 36);

      const cRow = db.prepare("SELECT split FROM eval_cases WHERE id = 'ec1'").get() as { split: string };
      assert.equal(cRow.split, 'development');
      const bRow = db.prepare("SELECT repeat_count, split_filter, evaluator_digest, input_fingerprint FROM eval_batches WHERE id = 'eb1'").get() as {
        repeat_count: number;
        split_filter: string;
        evaluator_digest: string;
        input_fingerprint: string;
      };
      assert.equal(bRow.repeat_count, 1);
      assert.equal(bRow.split_filter, 'all');
      assert.equal(bRow.evaluator_digest.length, 64);
      assert.equal(bRow.input_fingerprint.length, 64);
      const iRow = db.prepare("SELECT repeat_index, grade_state FROM eval_batch_items WHERE id = 'ebi1'").get() as {
        repeat_index: number;
        grade_state: string;
      };
      assert.equal(iRow.repeat_index, 1);
      assert.equal(iRow.grade_state, 'passed');
      db.close();

      // Backup v2 create -> verify -> restore
      const storage = openStorage(dir);
      const core = new ControlPlane(storage, new RuntimeAdapterRegistry(), { allowedRoots: [] });
      const created = core.backups.create(storage.db);
      assert.equal(created.manifest.schemaVersion, 203);
      assert.equal(core.backups.verify(created.manifest.id).ok, true);
      core.backups.restore(created.manifest.id, restoreDir);
      const rDb = new DatabaseSync(join(restoreDir, 'agentos.sqlite'), { readOnly: true });
      assert.equal(assertStorageSchema(rDb), 203);
      rDb.close();
      storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(restoreDir, { recursive: true, force: true });
    }
  });

  it('counterfactual attestation (accepted=1) never bypasses delivery hard_guard gate, and single-variant maxSlots normalizes fingerprint', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentos-v2d-reg-'));
    const repo = await initRepo(dir);
    const storage = openStorage(dir);
    const registry = new RuntimeAdapterRegistry();
    let mode: 'bad' | 'good' = 'bad';
    registry.register({
      kind: 'fake',
      async probeBinaryVersion() {
        return 'fake-1.0';
      },
      async run(input) {
        if (mode === 'bad') {
          writeFileSync(join(input.worktreePath, 'README.md'), '# Repo\nTEMP DO NOT MERGE\n', 'utf8');
        } else {
          writeFileSync(join(input.worktreePath, 'README.md'), '# Repo\nClean doc\n', 'utf8');
        }
        return { summary: 'done', nativeSessionId: null, proposedEdits: [] };
      },
    });
    const core = new ControlPlane(storage, registry, { allowedRoots: [dir] });
    core.start();
    try {
      const proj = core.projects.register(repo, 'RegProj');
      core.harnesses.create({
        id: 'fake-reg',
        adapterKind: 'fake',
        name: 'Fake Reg',
        binOrUrl: 'fake://reg',
        policy: { pricingTier: 'local' },
      });

      // 1. Run bad task producing TEMP DO NOT MERGE in README.md
      const badTask = await core.submitTask({
        projectId: proj.id,
        title: 'Bad edit',
        description: 'add marker',
        harnessId: 'fake-reg',
        acceptanceKind: 'evidence-review',
      }, 'reg-bad-1');
      await core.waitForIdle(10_000);

      // 2. Draft & activate P1 hard_guard forbid_diff_pattern
      const p1 = await core.policies.draftRule({
        projectId: proj.id,
        mode: 'manual',
        ruleKey: 'no-temp-marker',
        priority: 'P1',
        title: 'Block TEMP DO NOT MERGE',
        spec: {
          kind: 'hard_guard',
          guardType: 'forbid_diff_pattern',
          patterns: ['TEMP DO NOT MERGE'],
          pathPatterns: ['README.md'],
        },
      });
      const cf = await core.policies.runCounterfactual(p1.id, { runId: badTask.runId, actor: 'owner' });
      assert.equal(cf.receipt.wouldHaveCaught, true);
      core.policies.activateRule(p1.id, {
        expectedRuleSha: p1.ruleSha,
        actor: 'owner',
        bootstrapWaiver: { enabled: true, reason: 'initial bootstrap for counterfactual gate test' },
      });

      // 3. Counterfactual (accepted=1) MUST NOT satisfy delivery gate on badTask!
      await assert.rejects(
        () => core.applyRunToBranch(badTask.runId, { branchName: 'agentos/should-block', autoAccept: true }),
        (err: unknown) => err instanceof CoreError && err.status === 409 && err.code === 'policy_guard_blocked',
      );

      // 4. Single-variant Eval batches with maxSlots=2 vs maxSlots=1 share input_fingerprint & compare cleanly
      mode = 'good';
      const suite = core.evals.createSuite({
        projectId: proj.id,
        name: 'Single variant slot norm',
        cases: [{
          title: 'Clean edit',
          description: 'update readme',
          acceptanceKind: 'evidence-review',
          split: 'development',
          checks: [{ kind: 'file_changed', path: 'README.md' }],
        }],
      });
      const b1 = await core.evals.runBatch(suite.suite.id, {
        variants: [{ label: 'v1', harnessId: 'fake-reg' }],
        repeatCount: 2,
        maxSlots: 2,
        splitFilter: 'development',
      });
      const b2 = await core.evals.runBatch(suite.suite.id, {
        variants: [{ label: 'v1', harnessId: 'fake-reg' }],
        repeatCount: 2,
        maxSlots: 1,
        splitFilter: 'development',
      });
      assert.equal(b1.batch.input_fingerprint, b2.batch.input_fingerprint);
      await core.waitForIdle(10_000);
      const cmp = await core.evals.compareBatches(b1.batch.id, b2.batch.id);
      assert.equal(cmp.baselineBatchId, b1.batch.id);
      assert.equal(cmp.candidateBatchId, b2.batch.id);
    } finally {
      await core.shutdown();
      storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
