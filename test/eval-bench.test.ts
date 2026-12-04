import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

describe('Eval Bench (Schema v3, Host Deterministic Graders, Capability Gate Respect, Token Source Guard & UI DOM)', () => {
  it('replays multi-case suites across variants, grades via host checks + isolated command worktree, guards cross-source tokens, aggregates feedback tags, and renders Eval Bench UI', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-eval-bench-'));
    const repo = join(root, 'eval-repo');
    mkdirSync(repo, { recursive: true });
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.email', 'eval@agentos.local']);
    await runGit(repo, ['config', 'user.name', 'Eval Bench']);
    writeFileSync(join(repo, '.gitattributes'), '* text=auto eol=lf\n', 'utf8');
    writeFileSync(join(repo, '.gitignore'), 'debug.tmp\n', 'utf8');
    writeFileSync(
      join(repo, 'math.mjs'),
      'export function add(a, b) { return a - b; }\nexport function mul(a, b) { return a + b; }\n',
      'utf8',
    );
    await runGit(repo, ['add', '-A']);
    await runGit(repo, ['commit', '-m', 'init buggy math']);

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
      // Unmeasured ACP harness must be honestly blocked by Capability Gate inside Eval Bench too!
      core.harnesses.create({ id: 'acp-unmeasured', adapterKind: 'acp', name: 'Unmeasured ACP', binOrUrl: process.execPath, args: ['-v'] });

      // Seed 1 historical task to test `fromTaskId` import
      const hist = await core.submitTask({
        projectId: project.id,
        title: 'Fix mul bug',
        description: 'Fix mul(a, b) in math.mjs so it returns a * b',
        harnessId: 'h-good',
      }, 'hist-task-1');
      await core.waitForIdle();

      // 1. Create Eval Suite via REST with Case 1 (covering file_changed, diff_contains, file_contains, no_ignored_touched, AND isolated host command!)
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

      // 3. Batch 1: 3-variant replay (h-good [provider-usage] vs h-buggy [context-delta] vs acp-unmeasured [blocked by gate!])
      const runBatchRes = await fetch(`${http.origin}/api/v1/evals/suites/${suite.id}/run`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          maxSlots: 2,
          createdBy: 'owner',
          variants: [
            { label: 'good-provider', harnessId: 'h-good' },
            { label: 'buggy-ctx-delta', harnessId: 'h-buggy' },
            { label: 'unmeasured-acp', harnessId: 'acp-unmeasured' },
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
      const gateBlockedScore = rep1.scoreboard.find((s) => s.label === 'unmeasured-acp')!;

      assert.equal(goodScore.passedCases, 2);
      assert.equal(goodScore.passRate, 1);
      assert.equal(goodScore.ignoredTouchedCount, 0);

      assert.equal(buggyScore.passedCases, 0);
      assert.equal(buggyScore.failedCases, 2);
      assert.equal(buggyScore.passRate, 0);
      assert.equal(buggyScore.ignoredTouchedCount, 2);

      assert.equal(gateBlockedScore.errorCases, 2, 'Unmeasured ACP must fail capability gate and record as error');
      assert.equal(gateBlockedScore.passRate, 0);

      // Accept one task with a feedbackTag and confirm Scoreboard aggregates feedbackTags!
      const cell0 = rep1.matrix[0]!.cells[0]!;
      core.acceptDelivery(cell0.taskId, cell0.runId, 'owner', 'missing-test');
      const rep1Tagged = await core.evals.getBatchReport(batch1.id);
      assert.equal(rep1Tagged.scoreboard[0]!.feedbackTags['missing-test'], 1);

      // 4. Batch 2: Same-source comparison (h-good vs h-good-v2 -> both provider-usage -> comparable=true!)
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

      // 5. Real Web Workbench UI DOM E2E: render 评估基准 view, verify Scoreboard, cross-source '—', Matrix & Jump to Diff!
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
        assert.equal(tokCells.length, 3);
        for (const c of tokCells) {
          assert.equal(c.children[0]!.textContent, '—');
        }
        assert.ok(sb1.textContent.includes('2/2 (100%)'));
        assert.ok(sb1.textContent.includes('0/2 (0%)'));
        assert.ok(sb1.textContent.includes('missing-test×1'));

        // Verify Case x Variant matrix renders PASS / FAIL / ERROR and clicking "查看 Diff" navigates to Workbench!
        const mat1 = env.document.querySelector(`table[data-eval-matrix="${batch1.id}"]`)!;
        assert.ok(mat1.textContent.includes('PASS'));
        assert.ok(mat1.textContent.includes('FAIL'));
        assert.ok(mat1.textContent.includes('ERROR'));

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
});
