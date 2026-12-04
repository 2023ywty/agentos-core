import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { startServer } from '../src/api/server.js';
import { ControlPlane } from '../src/core/control-plane.js';
import { AcpAdapter } from '../src/runtime/acp-adapter.js';
import { RuntimeAdapterRegistry } from '../src/runtime/adapter.js';
import { FakeDeterministicAdapter } from '../src/runtime/fake-adapter.js';
import { openStorage } from '../src/storage/database.js';
import { runGit } from '../src/workspace/safe-git.js';
import { installBrowserEnv } from './helpers/mini-dom.js';

async function waitFor(fn: () => boolean, timeoutMs = 4000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function initEvalRepo(root: string, name = 'eval-repo'): Promise<string> {
  const repo = join(root, name);
  mkdirSync(repo, { recursive: true });
  await runGit(repo, ['init', '-b', 'main']);
  await runGit(repo, ['config', 'user.email', 'eval@agentos.local']);
  await runGit(repo, ['config', 'user.name', 'Eval Bench']);
  writeFileSync(join(repo, '.gitattributes'), '* text=auto eol=lf\n', 'utf8');
  writeFileSync(join(repo, '.gitignore'), 'debug.tmp\nnode_modules/\n', 'utf8');
  writeFileSync(
    join(repo, 'math.mjs'),
    'export function add(a, b) { return a - b; }\nexport function mul(a, b) { return a + b; }\n',
    'utf8',
  );
  await runGit(repo, ['add', '-A']);
  await runGit(repo, ['commit', '-m', 'init buggy math']);
  return repo;
}

describe('Eval Bench (Schema v4, Preflight Gate, linkDirs/prepare, CAS Grading, Cancel, Smart Import & UI DOM)', () => {
  it('blocks unmeasured harnesses up front with 422, replays multi-case suites, grades via host checks, guards cross-source tokens, and renders Eval Bench UI', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-eval-bench-'));
    const repo = await initEvalRepo(root);

    const storage = openStorage(join(root, 'data'));
    const fake = new FakeDeterministicAdapter();
    fake.setHarnessScript('h-good', (input) => ({
      summary: 'Fixed accurately',
      steps: [
        {
          op: 'write_file',
          path: 'math.mjs',
          content: input.instruction.includes('add')
            ? 'export function add(a, b) { return a + b; }\nexport function mul(a, b) { return a + b; }\n'
            : 'export function add(a, b) { return a - b; }\nexport function mul(a, b) { return a * b; }\n',
        },
        { op: 'usage', tokenIn: 1000, tokenOut: 250, source: 'provider-usage' },
      ],
    }));
    fake.setHarnessScript('h-good-v2', (input) => ({
      summary: 'Fixed accurately v2',
      steps: [
        {
          op: 'write_file',
          path: 'math.mjs',
          content: input.instruction.includes('add')
            ? 'export function add(a, b) { return a + b; }\nexport function mul(a, b) { return a + b; }\n'
            : 'export function add(a, b) { return a - b; }\nexport function mul(a, b) { return a * b; }\n',
        },
        { op: 'usage', tokenIn: 800, tokenOut: 200, source: 'provider-usage' },
      ],
    }));
    fake.setHarnessScript('h-buggy', {
      summary: 'Attempted fix (wrong implementation + touches ignored file)',
      steps: [
        { op: 'write_file', path: 'math.mjs', content: 'export function add(a, b) { return 999; }\nexport function mul(a, b) { return 0; }\n' },
        { op: 'write_file', path: 'debug.tmp', content: 'leak\n' },
        { op: 'usage', tokenIn: 6000, tokenOut: 0, source: 'context-delta' },
      ],
    });

    const adapters = new RuntimeAdapterRegistry();
    adapters.register(fake);
    adapters.register(new AcpAdapter());
    const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 3 });
    const http = await startServer(core, { port: 0 });
    const authHeaders = {
      Authorization: `Bearer ${http.token}`,
      'Content-Type': 'application/json',
    };

    try {
      const project = await core.registerProject(repo, 'Eval Repo');
      core.harnesses.create({ id: 'h-good', adapterKind: 'fake', name: 'Good Provider', binOrUrl: 'fake' });
      core.harnesses.create({ id: 'h-good-v2', adapterKind: 'fake', name: 'Good Provider v2', binOrUrl: 'fake' });
      core.harnesses.create({ id: 'h-buggy', adapterKind: 'fake', name: 'Buggy ContextDelta', binOrUrl: 'fake' });
      // Unmeasured ACP harness MUST be rejected UP FRONT at runBatch with 422!
      core.harnesses.create({ id: 'acp-unmeasured', adapterKind: 'acp', name: 'Unmeasured ACP', binOrUrl: process.execPath, args: ['-v'] });

      // Seed 1 historical task to test `fromTaskId` import + backend single-source tokenComparison on Fork-Run
      const hist = await core.submitTask({
        projectId: project.id,
        title: 'Fix mul bug',
        description: 'Fix mul(a, b) in math.mjs so it returns a * b',
        harnessId: 'h-good',
      }, 'hist-task-1');
      await core.waitForIdle();
      await core.createExperimentGroup(hist.taskId, [{ harnessId: 'h-good' }, { harnessId: 'h-buggy' }], 'owner', 2);
      await core.waitForIdle();

      // Verify Point 6: GET /api/v1/tasks/:id returns server-computed tokenComparison AND app.js does NOT duplicate it
      const taskDetailRes = await fetch(`${http.origin}/api/v1/tasks/${hist.taskId}`, {
        headers: { Authorization: `Bearer ${http.token}` },
      });
      assert.equal(taskDetailRes.status, 200);
      const taskDetailJson = (await taskDetailRes.json()) as {
        experimentGroups: Array<{ tokenComparison: { comparable: boolean; source: string | null; sources: string[] } }>;
      };
      assert.equal(taskDetailJson.experimentGroups.length, 1);
      assert.equal(taskDetailJson.experimentGroups[0]!.tokenComparison.comparable, false);
      assert.deepEqual(taskDetailJson.experimentGroups[0]!.tokenComparison.sources.sort(), ['context-delta', 'provider-usage']);
      const appJsSource = readFileSync(resolve(process.cwd(), 'src', 'api', 'public', 'app.js'), 'utf8');
      assert.equal(appJsSource.includes('function evaluateTokenComparison'), false, 'app.js must not duplicate evaluateTokenComparison');

      // 1. Create Eval Suite via REST with Case 1
      const createSuiteRes = await fetch(`${http.origin}/api/v1/evals/suites`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          projectId: project.id,
          name: 'Math Regression Bench',
          description: 'Core arithmetic regression suite',
          cases: [
            {
              title: 'Fix add bug',
              description: 'Fix add(a, b) in math.mjs so it returns a + b',
              acceptanceKind: 'evidence-review',
              checks: [
                { kind: 'file_changed', path: 'math.mjs' },
                { kind: 'diff_contains', pattern: 'return a + b' },
                { kind: 'file_contains', path: 'math.mjs', pattern: 'export function add\\(a, b\\)', isRegex: true },
                { kind: 'no_ignored_touched' },
                {
                  kind: 'command',
                  command: process.execPath,
                  args: ['-e', 'import("./math.mjs").then(m => { if (m.add(2, 3) !== 5) process.exit(1); })'],
                },
              ],
            },
          ],
        }),
      });
      assert.equal(createSuiteRes.status, 201);
      const { suite } = (await createSuiteRes.json()) as { suite: { id: string } };

      // 2. Import Case 2 from historical task via REST (`fromTaskId`) with deterministic host checks
      const importRes = await fetch(`${http.origin}/api/v1/evals/suites/${suite.id}/cases`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          fromTaskId: hist.taskId,
          checks: [
            { kind: 'file_contains', path: 'math.mjs', pattern: 'return a * b' },
            { kind: 'no_ignored_touched' },
            {
              kind: 'command',
              command: process.execPath,
              args: ['-e', 'import("./math.mjs").then(m => { if (m.mul(3, 4) !== 12) process.exit(1); })'],
            },
          ],
        }),
      });
      assert.equal(importRes.status, 201);

      // 3. Point 4: Pre-flight Capability Gate MUST reject a batch containing an unmeasured ACP harness with 422
      //    and create ZERO eval_batches / tasks / task_runs!
      const taskCountBefore = (storage.db.prepare('SELECT COUNT(*) AS c FROM tasks').get() as { c: number }).c;
      const runCountBefore = (storage.db.prepare('SELECT COUNT(*) AS c FROM task_runs').get() as { c: number }).c;
      const blockedRes = await fetch(`${http.origin}/api/v1/evals/suites/${suite.id}/run`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          maxSlots: 2,
          createdBy: 'owner',
          variants: [
            { label: 'good-provider', harnessId: 'h-good' },
            { label: 'unmeasured-acp', harnessId: 'acp-unmeasured' },
          ],
        }),
      });
      assert.equal(blockedRes.status, 422, 'Unmeasured harness must be rejected up front with 422');
      const blockedBody = (await blockedRes.json()) as { error: string; denial?: string };
      assert.equal(blockedBody.denial, 'capability_unmeasured');
      assert.ok(blockedBody.error.includes('acp-unmeasured'));
      assert.ok(blockedBody.error.includes('Capability Gate'));
      assert.equal((storage.db.prepare('SELECT COUNT(*) AS c FROM eval_batches').get() as { c: number }).c, 0);
      assert.equal((storage.db.prepare('SELECT COUNT(*) AS c FROM tasks').get() as { c: number }).c, taskCountBefore);
      assert.equal((storage.db.prepare('SELECT COUNT(*) AS c FROM task_runs').get() as { c: number }).c, runCountBefore);
      const auditHit = core.audit
        .list(50)
        .filter((e) => e.operation === 'eval_run_batch' && e.reason === 'capability_unmeasured');
      assert.ok(auditHit.length >= 1, 'Pre-flight capability rejection must be recorded in security_audit');

      // 4. Batch 1: 2-variant replay (h-good [provider-usage] vs h-buggy [context-delta])
      const runBatchRes = await fetch(`${http.origin}/api/v1/evals/suites/${suite.id}/run`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          maxSlots: 2,
          createdBy: 'owner',
          variants: [
            { label: 'good-provider', harnessId: 'h-good' },
            { label: 'buggy-ctx-delta', harnessId: 'h-buggy' },
          ],
        }),
      });
      assert.equal(runBatchRes.status, 202);
      const { batch: batch1 } = (await runBatchRes.json()) as { batch: { id: string } };
      await core.waitForIdle(20_000);

      // Fetch Batch 1 report -> triggers host deterministic grading
      const rep1Res = await fetch(`${http.origin}/api/v1/evals/batches/${batch1.id}`, {
        headers: { Authorization: `Bearer ${http.token}` },
      });
      assert.equal(rep1Res.status, 200);
      const rep1 = (await rep1Res.json()) as {
        batch: { state: string };
        tokenComparison: { comparable: boolean; sources: string[] };
        scoreboard: Array<{
          label: string;
          passedCases: number;
          failedCases: number;
          errorCases: number;
          passRate: number;
          ignoredTouchedCount: number;
          feedbackTags: Record<string, number>;
        }>;
        matrix: Array<{ cells: Array<{ taskId: string; runId: string; gradeState: string; passedChecks: number; totalChecks: number }> }>;
      };

      assert.equal(rep1.batch.state, 'completed');
      assert.equal(rep1.tokenComparison.comparable, false, 'Mixed provider-usage vs context-delta MUST be non-comparable');

      const goodScore = rep1.scoreboard.find((s) => s.label === 'good-provider')!;
      const buggyScore = rep1.scoreboard.find((s) => s.label === 'buggy-ctx-delta')!;

      assert.equal(goodScore.passedCases, 2);
      assert.equal(goodScore.passRate, 1);
      assert.equal(goodScore.ignoredTouchedCount, 0);

      assert.equal(buggyScore.passedCases, 0);
      assert.equal(buggyScore.failedCases, 2);
      assert.equal(buggyScore.passRate, 0);
      assert.equal(buggyScore.ignoredTouchedCount, 2);

      // Accept one task with a feedbackTag and confirm Scoreboard aggregates feedbackTags!
      const cell0 = rep1.matrix[0]!.cells[0]!;
      core.acceptDelivery(cell0.taskId, cell0.runId, 'owner', 'missing-test');
      const rep1Tagged = await core.evals.getBatchReport(batch1.id);
      assert.equal(rep1Tagged.scoreboard[0]!.feedbackTags['missing-test'], 1);

      // 5. Batch 2: Same-source comparison (h-good vs h-good-v2 -> both provider-usage -> comparable=true!)
      const started2 = await core.evals.runBatch(suite.id, {
        maxSlots: 2,
        variants: [
          { label: 'good-v1', harnessId: 'h-good' },
          { label: 'good-v2', harnessId: 'h-good-v2' },
        ],
      });
      await core.waitForIdle(20_000);
      const rep2 = await core.evals.getBatchReport(started2.batch.id);
      assert.equal(rep2.tokenComparison.comparable, true);
      assert.equal(rep2.tokenComparison.source, 'provider-usage');
      assert.equal(rep2.scoreboard[0]!.totalTokenIn, 2000);
      assert.equal(rep2.scoreboard[1]!.totalTokenIn, 1600);

      // Source repo working tree MUST stay 100% clean even after command graders ran!
      assert.equal(
        readFileSync(join(repo, 'math.mjs'), 'utf8'),
        'export function add(a, b) { return a - b; }\nexport function mul(a, b) { return a + b; }\n',
      );
      assert.equal((await runGit(repo, ['status', '--porcelain'])).stdout.trim(), '');

      // 6. Real Web Workbench UI DOM E2E: render 评估基准 view, verify Scoreboard, cross-source '—', Matrix & Jump to Diff!
      const indexHtmlPath = resolve(process.cwd(), 'src', 'api', 'public', 'index.html');
      const appJsUrl = pathToFileURL(resolve(process.cwd(), 'src', 'api', 'public', 'app.js')).href;
      const env = installBrowserEnv(http.origin, indexHtmlPath, `#access=${http.token}`);
      let ui: {
        boot: () => Promise<void>;
        loadBatchReport: (id: string) => Promise<void>;
        resetForTest: () => void;
      } | undefined;

      try {
        ui = (await import(appJsUrl)) as {
          boot: () => Promise<void>;
          loadBatchReport: (id: string) => Promise<void>;
          resetForTest: () => void;
        };
        ui.resetForTest();
        await ui.boot();

        assert.equal(env.document.getElementById('nav-evals-count')!.textContent, '1');
        env.document.querySelector('button[data-view="evals"]')!.click();
        await waitFor(
          () => Boolean(env.document.querySelector('table[data-eval-scoreboard]')),
          4000,
          'Eval Bench scoreboard rendered',
        );

        // Latest batch (batch2) is same-source provider-usage -> shows exact summed tokens
        const sb2 = env.document.querySelector(`table[data-eval-scoreboard="${started2.batch.id}"]`)!;
        assert.ok(sb2.textContent.includes('2000 in / 500 out'));
        assert.ok(sb2.textContent.includes('1600 in / 400 out'));

        // Switch to Batch 1 (mixed sources) -> cross-source tokens column MUST display '—'!
        await ui.loadBatchReport(batch1.id);
        const sb1 = env.document.querySelector(`table[data-eval-scoreboard="${batch1.id}"]`)!;
        assert.ok(sb1.textContent.includes('跨口径不可比'));
        const tokCells = sb1.querySelectorAll('td[data-col="eval-tokens"]');
        assert.equal(tokCells.length, 2);
        for (const c of tokCells) {
          assert.equal(c.children[0]!.textContent, '—');
        }
        assert.ok(sb1.textContent.includes('2/2 (100%)'));
        assert.ok(sb1.textContent.includes('0/2 (0%)'));
        assert.ok(sb1.textContent.includes('missing-test×1'));

        // Verify Case x Variant matrix renders PASS / FAIL and clicking "查看 Diff" navigates to Workbench!
        const mat1 = env.document.querySelector(`table[data-eval-matrix="${batch1.id}"]`)!;
        assert.ok(mat1.textContent.includes('PASS'));
        assert.ok(mat1.textContent.includes('FAIL'));

        const jumpBtn = mat1.querySelector('button');
        assert.ok(jumpBtn);
        jumpBtn!.click();
        await waitFor(
          () => !env.document.getElementById('view-workbench')!.classList.contains('hidden'),
          3000,
          'jumped to workbench view from eval matrix',
        );
      } finally {
        ui?.resetForTest();
        env.restore();
      }
    } finally {
      await http.close();
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('supports linkDirs NTFS junctions and prepare step in detached-worktree command checks without mutating source-repo dependencies', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-eval-linkdirs-'));
    const repo = await initEvalRepo(root, 'deps-repo');

    // Seed an ignored dependency directory in source repo (NOT tracked in git)
    const depDir = join(repo, 'node_modules', 'mini-assert');
    mkdirSync(depDir, { recursive: true });
    const depFile = join(depDir, 'index.mjs');
    writeFileSync(depFile, 'export function eq(a, b) { if (a !== b) throw new Error(`${a} !== ${b}`); }\n', 'utf8');
    assert.equal((await runGit(repo, ['status', '--porcelain'])).stdout.trim(), '', 'node_modules must be gitignored');

    const storage = openStorage(join(root, 'data'));
    const fake = new FakeDeterministicAdapter();
    fake.setHarnessScript('h-fix', {
      summary: 'Fix add',
      steps: [
        {
          op: 'write_file',
          path: 'math.mjs',
          content: 'export function add(a, b) { return a + b; }\nexport function mul(a, b) { return a + b; }\n',
        },
        { op: 'usage', tokenIn: 500, tokenOut: 100, source: 'provider-usage' },
      ],
    });
    const adapters = new RuntimeAdapterRegistry();
    adapters.register(fake);
    const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 2 });

    try {
      const project = await core.registerProject(repo, 'Deps Repo');
      core.harnesses.create({ id: 'h-fix', adapterKind: 'fake', name: 'Fixer', binOrUrl: 'fake' });

      const { suite } = core.evals.createSuite({
        projectId: project.id,
        name: 'Deps Command Bench',
        cases: [
          {
            title: 'Test with linked node_modules and prepare step',
            description: 'Fix add(a, b)',
            acceptanceKind: 'evidence-review',
            checks: [
              {
                kind: 'command',
                linkDirs: ['node_modules'],
                prepare: {
                  command: process.execPath,
                  args: ['-e', 'import("node:fs").then(fs => fs.writeFileSync(".prepared-ok.txt", "ready", "utf8"))'],
                  timeoutMs: 30_000,
                },
                command: process.execPath,
                args: [
                  '-e',
                  'Promise.all([import("./math.mjs"), import("./node_modules/mini-assert/index.mjs"), import("node:fs")]).then(([m, a, fs]) => { if (fs.readFileSync(".prepared-ok.txt", "utf8") !== "ready") process.exit(2); a.eq(m.add(7, 8), 15); })',
                ],
                timeoutMs: 120_000,
              },
            ],
          },
          {
            title: 'Missing linkDir fails cleanly',
            description: 'Fix add(a, b)',
            acceptanceKind: 'evidence-review',
            checks: [
              {
                kind: 'command',
                linkDirs: ['nonexistent-venv'],
                command: process.execPath,
                args: ['-e', 'process.exit(0)'],
              },
            ],
          },
        ],
      });

      const started = await core.evals.runBatch(suite.id, {
        maxSlots: 2,
        variants: [{ label: 'fixer', harnessId: 'h-fix' }],
      });
      await core.waitForIdle(20_000);

      const report = await core.evals.getBatchReport(started.batch.id);
      assert.equal(report.batch.state, 'completed');
      const passCell = report.matrix[0]!.cells[0]!;
      const missingLinkCell = report.matrix[1]!.cells[0]!;

      assert.equal(passCell.gradeState, 'passed', JSON.stringify(passCell.grade));
      assert.equal(missingLinkCell.gradeState, 'failed');
      assert.ok(missingLinkCell.grade?.checks[0]?.detail.includes('linkDir does not exist'));

      // Critical Windows Junction safety guarantee: source repo node_modules MUST remain 100% intact,
      // and prepare artifact MUST NOT leak into source repo!
      assert.equal(existsSync(depFile), true, 'Source repo node_modules file must survive junction teardown');
      assert.ok(readFileSync(depFile, 'utf8').includes('export function eq'));
      assert.equal(existsSync(join(repo, '.prepared-ok.txt')), false, 'Prepare artifact must stay inside ephemeral checkout');
    } finally {
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('enforces two-phase claim + CAS in gradeBatch so concurrent polls execute side-effecting command graders exactly once', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-eval-cas-'));
    const repo = await initEvalRepo(root, 'cas-repo');
    const counterFile = join(root, 'side-effect-hits.log');

    const storage = openStorage(join(root, 'data'));
    const fake = new FakeDeterministicAdapter();
    fake.setHarnessScript('h-fix', {
      summary: 'Fix add',
      steps: [
        {
          op: 'write_file',
          path: 'math.mjs',
          content: 'export function add(a, b) { return a + b; }\nexport function mul(a, b) { return a + b; }\n',
        },
        { op: 'usage', tokenIn: 300, tokenOut: 80, source: 'provider-usage' },
      ],
    });
    const adapters = new RuntimeAdapterRegistry();
    adapters.register(fake);
    const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 2 });

    try {
      const project = await core.registerProject(repo, 'CAS Repo');
      core.harnesses.create({ id: 'h-fix', adapterKind: 'fake', name: 'Fixer', binOrUrl: 'fake' });

      const script = [
        'import fs from "node:fs";',
        `fs.appendFileSync(${JSON.stringify(counterFile)}, "hit\\n", "utf8");`,
        'await new Promise((r) => setTimeout(r, 150));',
      ].join(' ');

      const { suite } = core.evals.createSuite({
        projectId: project.id,
        name: 'CAS Grading Bench',
        cases: [
          {
            title: 'Side-effecting command must run once under concurrency',
            description: 'Fix add',
            acceptanceKind: 'evidence-review',
            checks: [{ kind: 'command', command: process.execPath, args: ['--input-type=module', '-e', script] }],
          },
        ],
      });

      const started = await core.evals.runBatch(suite.id, {
        maxSlots: 1,
        variants: [{ label: 'fixer', harnessId: 'h-fix' }],
      });
      await core.waitForIdle(20_000);

      // Fire 4 concurrent grading/report calls at the exact same instant
      const [g1, g2, g3, report] = await Promise.all([
        core.evals.gradeBatch(started.batch.id),
        core.evals.gradeBatch(started.batch.id),
        core.evals.gradeBatch(started.batch.id),
        core.evals.getBatchReport(started.batch.id),
      ]);

      const totalGradedNow = g1.gradedNow + g2.gradedNow + g3.gradedNow;
      assert.equal(totalGradedNow <= 1, true, `At most 1 concurrent gradeBatch call may grade the item, got ${totalGradedNow}`);
      const hits = readFileSync(counterFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
      assert.equal(hits.length, 1, `Command grader must execute EXACTLY once under concurrent polling, executed ${hits.length} times`);

      const finalReport = report.batch.state === 'completed'
        ? report
        : await core.evals.getBatchReport(started.batch.id);
      assert.equal(finalReport.batch.state, 'completed');
      assert.equal(finalReport.matrix[0]!.cells[0]!.gradeState, 'passed');
    } finally {
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('cancels a running eval batch parked on byte-review approval via Workbench UI and REST API, releasing locks and rejecting pending approvals', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-eval-cancel-'));
    const repo = await initEvalRepo(root, 'cancel-repo');

    const storage = openStorage(join(root, 'data'));
    const fake = new FakeDeterministicAdapter();
    fake.setHarnessScript('h-prop', {
      summary: 'Propose math fix',
      steps: [
        {
          op: 'proposal',
          summary: 'Fix add(a, b) via proposal',
          edits: [{ path: 'math.mjs', content: 'export function add(a, b) { return a + b; }\nexport function mul(a, b) { return a + b; }\n' }],
        },
      ],
    });
    const adapters = new RuntimeAdapterRegistry();
    adapters.register(fake);
    const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 2 });
    const http = await startServer(core, { port: 0 });

    try {
      const project = await core.registerProject(repo, 'Cancel Repo');
      core.harnesses.create({ id: 'h-prop', adapterKind: 'fake', name: 'Proposal', binOrUrl: 'fake' });

      const { suite } = core.evals.createSuite({
        projectId: project.id,
        name: 'Byte-Review Cancel Bench',
        cases: [
          {
            title: 'Proposal waits for approval',
            description: 'Fix add via byte-review proposal',
            acceptanceKind: 'byte-review',
            paths: ['math.mjs'],
            checks: [{ kind: 'file_changed', path: 'math.mjs' }],
          },
        ],
      });

      const started = await core.evals.runBatch(suite.id, {
        maxSlots: 1,
        variants: [{ label: 'proposal', harnessId: 'h-prop' }],
      });
      await core.waitForIdle(10_000);

      // Batch must still be running (parked on waiting_approval) with 1 pending approval & 2 suspended locks (session + proposal_path)
      const beforeReport = await core.evals.getBatchReport(started.batch.id);
      assert.equal(beforeReport.batch.state, 'running');
      assert.equal(beforeReport.matrix[0]!.cells[0]!.gradeState, 'pending');
      assert.equal((storage.db.prepare("SELECT COUNT(*) AS c FROM approvals WHERE state = 'pending'").get() as { c: number }).c, 1);
      assert.equal((storage.db.prepare("SELECT COUNT(*) AS c FROM resource_locks WHERE state != 'free'").get() as { c: number }).c, 2);

      // Cancel via real Workbench UI DOM button ("取消此批次")
      const indexHtmlPath = resolve(process.cwd(), 'src', 'api', 'public', 'index.html');
      const appJsUrl = pathToFileURL(resolve(process.cwd(), 'src', 'api', 'public', 'app.js')).href;
      const env = installBrowserEnv(http.origin, indexHtmlPath, `#access=${http.token}`);
      let ui: { boot: () => Promise<void>; resetForTest: () => void } | undefined;
      try {
        ui = (await import(appJsUrl)) as { boot: () => Promise<void>; resetForTest: () => void };
        ui.resetForTest();
        await ui.boot();

        env.document.querySelector('button[data-view="evals"]')!.click();
        await waitFor(
          () => Boolean(env.document.querySelector('button[data-action="cancel-eval-batch"]')),
          4000,
          'cancel-eval-batch button rendered for running batch',
        );
        env.document.querySelector('button[data-action="cancel-eval-batch"]')!.click();

        await waitFor(
          () => core.evals.getBatch(started.batch.id).state === 'cancelled',
          4000,
          'batch state transitioned to cancelled',
        );
      } finally {
        ui?.resetForTest();
        env.restore();
      }

      const afterReport = await core.evals.getBatchReport(started.batch.id);
      assert.equal(afterReport.batch.state, 'cancelled');
      assert.equal(afterReport.matrix[0]!.cells[0]!.gradeState, 'error');
      assert.equal(
        (storage.db.prepare("SELECT COUNT(*) AS c FROM approvals WHERE state = 'pending'").get() as { c: number }).c,
        0,
        'Pending proposal approval must be rejected on batch cancel',
      );
      assert.equal(
        (storage.db.prepare("SELECT COUNT(*) AS c FROM resource_locks WHERE state != 'free'").get() as { c: number }).c,
        0,
        'Suspended workspace & proposal locks must be released (state=free) on batch cancel',
      );

      const runRow = storage.db
        .prepare('SELECT state FROM task_runs WHERE id = ?')
        .get(afterReport.matrix[0]!.cells[0]!.runId) as { state: string };
      assert.equal(runRow.state, 'cancelled');

      // Re-cancelling an already-cancelled batch via REST is idempotent (200, stoppedRuns: 0)
      const secondCancel = await fetch(`${http.origin}/api/v1/evals/batches/${started.batch.id}/cancel`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${http.token}` },
      });
      assert.equal(secondCancel.status, 200);
      const secondBody = (await secondCancel.json()) as { batch: { state: string }; stoppedRuns: number };
      assert.equal(secondBody.batch.state, 'cancelled');
      assert.equal(secondBody.stoppedRuns, 0);
    } finally {
      await http.close();
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('infers substantive checks from historical task diff / feedback_tag / scopePaths and fails closed with 422 instead of empty checks', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-eval-import-'));
    const repo = await initEvalRepo(root, 'import-repo');

    const storage = openStorage(join(root, 'data'));
    const fake = new FakeDeterministicAdapter();
    fake.setHarnessScript('h-ok', {
      summary: 'Fixed add',
      steps: [
        {
          op: 'write_file',
          path: 'math.mjs',
          content: 'export function add(a, b) { return a + b; }\nexport function mul(a, b) { return a + b; }\n',
        },
      ],
    });
    fake.setHarnessScript('h-wrong', {
      summary: 'Wrote buggy edit and requested external tool',
      steps: [
        { op: 'write_file', path: 'math.mjs', content: 'export function add(a, b) { return 9999; }\nexport function mul(a, b) { return a + b; }\n' },
        { op: 'tool_approval', toolName: 'publish_build', args: {}, effectClass: 'external-effect', onDeny: 'continue' },
      ],
    });
    fake.setHarnessScript('h-drift', {
      summary: 'Drifted into wrong file and requested external tool',
      steps: [
        { op: 'write_file', path: 'random.txt', content: 'oops drifted\n' },
        { op: 'tool_approval', toolName: 'publish_build', args: {}, effectClass: 'external-effect', onDeny: 'continue' },
      ],
    });
    fake.setHarnessScript('h-fail', {
      summary: 'Crashed before editing',
      steps: [{ op: 'fail', message: 'simulated harness crash' }],
    });

    const adapters = new RuntimeAdapterRegistry();
    adapters.register(fake);
    const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 3 });
    const http = await startServer(core, { port: 0 });
    const authHeaders = {
      Authorization: `Bearer ${http.token}`,
      'Content-Type': 'application/json',
    };

    try {
      const project = await core.registerProject(repo, 'Import Repo');
      core.harnesses.create({ id: 'h-ok', adapterKind: 'fake', name: 'OK', binOrUrl: 'fake' });
      core.harnesses.create({ id: 'h-wrong', adapterKind: 'fake', name: 'Wrong', binOrUrl: 'fake' });
      core.harnesses.create({ id: 'h-drift', adapterKind: 'fake', name: 'Drift', binOrUrl: 'fake' });
      core.harnesses.create({ id: 'h-fail', adapterKind: 'fake', name: 'Fail', binOrUrl: 'fake' });

      const { suite } = core.evals.createSuite({
        projectId: project.id,
        name: 'Import Inference Bench',
        cases: [{ title: 'Seed case', description: 'Baseline', checks: [{ kind: 'file_changed', path: 'math.mjs' }] }],
      });

      // Task A: Succeeded edit + owner delivery acceptance tagged 'missing-test'
      const tOk = await core.submitTask({
        projectId: project.id,
        title: 'Fix add with tag',
        description: 'Fix add(a, b)',
        harnessId: 'h-ok',
      }, 'imp-ok');
      await core.waitForIdle();
      core.acceptDelivery(tOk.taskId, tOk.runId, 'owner', 'missing-test');

      // Import WITHOUT checks -> must auto-infer file_changed + diff_contains + no_ignored_touched & carry feedback_tag!
      const resA = await fetch(`${http.origin}/api/v1/evals/suites/${suite.id}/cases`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ fromTaskId: tOk.taskId }),
      });
      assert.equal(resA.status, 201);
      const bodyA = (await resA.json()) as { evalCase: { acceptance: string; checks_json: string } };
      const checksA = JSON.parse(bodyA.evalCase.checks_json) as Array<{ kind: string; path?: string; pattern?: string }>;
      assert.ok(bodyA.evalCase.acceptance.includes('[feedback_tag: missing-test]'));
      assert.ok(checksA.some((c) => c.kind === 'file_changed' && c.path === 'math.mjs'));
      assert.ok(checksA.some((c) => c.kind === 'diff_contains' && c.pattern?.includes('return a + b')));

      // Task B: Rejected 'wrong-edit' with NO scopePaths -> must fail closed 422 (never lock in wrong diff or empty check!)
      const tWrong = await core.submitTask({
        projectId: project.id,
        title: 'Wrong edit rejected',
        description: 'Fix add(a, b)',
        harnessId: 'h-wrong',
      }, 'imp-wrong');
      await waitFor(
        () => core.getTaskDetail(tWrong.taskId).approvals.some((a) => a.state === 'pending'),
        4000,
        'wrong-edit pending approval',
      );
      const wrongApp = core.getTaskDetail(tWrong.taskId).approvals.find((a) => a.state === 'pending')!;
      core.decideApproval(wrongApp.id, wrongApp.subject_digest, 'reject', 'owner', 'wrong-edit');
      await core.waitForIdle();

      const resB = await fetch(`${http.origin}/api/v1/evals/suites/${suite.id}/cases`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ fromTaskId: tWrong.taskId }),
      });
      assert.equal(resB.status, 422);
      const errB = (await resB.json()) as { error: string };
      assert.ok(errB.error.includes('wrong-edit'));

      // Task C: Rejected 'scope-drift' WITH scopePaths=['math.mjs'] -> must infer math.mjs from scopePaths, NOT drifted random.txt!
      const tDrift = await core.submitTask({
        projectId: project.id,
        title: 'Scoped drift task',
        description: 'Only touch math.mjs',
        acceptanceKind: 'evidence-review',
        paths: ['math.mjs'],
        harnessId: 'h-drift',
      }, 'imp-drift');
      await waitFor(
        () => core.getTaskDetail(tDrift.taskId).approvals.some((a) => a.state === 'pending'),
        4000,
        'scope-drift pending approval',
      );
      const driftApp = core.getTaskDetail(tDrift.taskId).approvals.find((a) => a.state === 'pending')!;
      core.decideApproval(driftApp.id, driftApp.subject_digest, 'reject', 'owner', 'scope-drift');
      await core.waitForIdle();

      const resC = await fetch(`${http.origin}/api/v1/evals/suites/${suite.id}/cases`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ fromTaskId: tDrift.taskId }),
      });
      assert.equal(resC.status, 201);
      const bodyC = (await resC.json()) as { evalCase: { acceptance: string; checks_json: string } };
      const checksC = JSON.parse(bodyC.evalCase.checks_json) as Array<{ kind: string; path?: string }>;
      assert.ok(bodyC.evalCase.acceptance.includes('[feedback_tag: scope-drift]'));
      assert.ok(checksC.some((c) => c.kind === 'file_changed' && c.path === 'math.mjs'));
      assert.equal(checksC.some((c) => c.path === 'random.txt'), false, 'Must not infer drifted file');

      // Task D: Failed run with zero diff and no scopePaths -> fails closed 422 even if trivial no_ignored_touched is passed;
      // succeeds 201 when explicit substantive check is supplied!
      const tFail = await core.submitTask({
        projectId: project.id,
        title: 'Crashed run',
        description: 'Fix mul',
        harnessId: 'h-fail',
      }, 'imp-fail');
      await core.waitForIdle();

      const resD1 = await fetch(`${http.origin}/api/v1/evals/suites/${suite.id}/cases`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ fromTaskId: tFail.taskId, checks: [{ kind: 'no_ignored_touched' }] }),
      });
      assert.equal(resD1.status, 422, 'Trivial no_ignored_touched alone must not bypass 422 fail-closed check');

      const resD2 = await fetch(`${http.origin}/api/v1/evals/suites/${suite.id}/cases`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          fromTaskId: tFail.taskId,
          checks: [{ kind: 'file_changed', path: 'math.mjs' }],
        }),
      });
      assert.equal(resD2.status, 201);
    } finally {
      await http.close();
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
