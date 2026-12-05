import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { startServer } from '../src/api/server.js';
import { ControlPlane } from '../src/core/control-plane.js';
import { RuntimeAdapterRegistry } from '../src/runtime/adapter.js';
import { FakeDeterministicAdapter } from '../src/runtime/fake-adapter.js';
import { openStorage } from '../src/storage/database.js';
import { runGit } from '../src/workspace/safe-git.js';
import { installBrowserEnv } from './helpers/mini-dom.js';

interface WorkbenchUiModule {
  state: {
    authenticated: boolean;
    view: string;
    wsStatus: string;
    selectedTaskId: string | null;
  };
  boot: () => Promise<void>;
  switchView: (view: string) => void;
  loadTaskDetail: (taskId: string) => Promise<void>;
  closeWebSocket: () => void;
  resetForTest: () => void;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe('Web Workbench UI DOM behavior (real index.html + app.js + live HTTP/WS ControlPlane)', () => {
  it('erases #access= hash on auto-login, renders Fork-Run same- vs cross-source token guards, zeroes decision badge after approval, renders capability bypass matrix, and prevents XSS', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-ui-dom-'));
    const repo = join(root, 'ui-repo');
    mkdirSync(repo, { recursive: true });
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.email', 'ui@agentos.local']);
    await runGit(repo, ['config', 'user.name', 'UI Test']);
    writeFileSync(join(repo, 'app.ts'), 'export const x = 1;\n', 'utf8');
    writeFileSync(join(repo, 'README.md'), '# Doc v1\n', 'utf8');
    await runGit(repo, ['add', '-A']);
    await runGit(repo, ['commit', '-m', 'init']);

    const storage = openStorage(join(root, 'data'));
    const fake = new FakeDeterministicAdapter();
    fake.setHarnessScript('h-provider-a', {
      summary: 'Provider A done',
      steps: [
        { op: 'write_file', path: 'app.ts', content: 'export const x = 10;\n' },
        { op: 'usage', tokenIn: 4820, tokenOut: 610, source: 'provider-usage' },
      ],
    });
    fake.setHarnessScript('h-provider-b', {
      summary: 'Provider B done',
      steps: [
        { op: 'write_file', path: 'app.ts', content: 'export const x = 20;\n' },
        { op: 'usage', tokenIn: 5190, tokenOut: 530, source: 'provider-usage' },
      ],
    });
    fake.setHarnessScript('h-context-delta', {
      summary: 'Context-delta done',
      steps: [
        { op: 'write_file', path: 'app.ts', content: 'export const x = 30;\n' },
        { op: 'usage', tokenIn: 7000, tokenOut: 0, source: 'context-delta' },
      ],
    });
    fake.setHarnessScript('h-proposal', {
      summary: 'Update README',
      steps: [
        { op: 'proposal', summary: 'Polished README', edits: [{ path: 'README.md', content: '# Doc v2\n' }] },
      ],
    });

    const adapters = new RuntimeAdapterRegistry();
    adapters.register(fake);
    const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 3 });

    const project = await core.registerProject(repo, 'UI Test Repo');
    for (const [id, name] of [
      ['h-provider-a', 'CodeBuddy Provider A'],
      ['h-provider-b', 'CodeBuddy Provider B'],
      ['h-context-delta', 'DSH Context Delta'],
      ['h-proposal', 'DeepSeek Proposal'],
      ['h-unprobed', 'Unprobed Harness'],
    ] as const) {
      core.harnesses.create({ id, adapterKind: 'fake', name, binOrUrl: 'fake' });
    }
    core.harnesses.recordCapabilities({
      harnessId: 'h-provider-a',
      versionId: '2.189.0',
      env: 'win32',
      fsDelegate: true,
      directDiskWriteBypass: false,
      terminalDelegate: false,
      sessionLoad: true,
      sessionResume: false,
      evidenceRef: 'probe/codebuddy',
    });
    core.harnesses.recordCapabilities({
      harnessId: 'h-context-delta',
      versionId: '0.2.2-rc.5',
      env: 'win32',
      fsDelegate: false,
      directDiskWriteBypass: true,
      terminalDelegate: false,
      sessionLoad: false,
      sessionResume: true,
      evidenceRef: 'probe/dsh',
    });

    // Task 1: Same-source Fork-Run (provider-usage vs provider-usage) + XSS-payload title
    const xssTitle = '<img src=x onerror=alert(1)> Refactor x';
    const tSame = await core.submitTask({
      projectId: project.id,
      title: xssTitle,
      description: 'Update app.ts',
      harnessId: 'h-provider-a',
    }, 'ui-t-same');
    await core.waitForIdle();
    const sameExp = await core.createExperimentGroup(
      tSame.taskId,
      [{ harnessId: 'h-provider-a' }, { harnessId: 'h-provider-b' }],
      'owner',
      2,
    );
    await core.waitForIdle();

    // Task 2: Cross-source Fork-Run (context-delta vs provider-usage) + worktree-only-unverified run
    const tCross = await core.submitTask({
      projectId: project.id,
      title: 'Cross-source Fork-Run comparison',
      description: 'Compare dsh vs codebuddy',
      harnessId: 'h-context-delta',
    }, 'ui-t-cross');
    await core.waitForIdle();
    const crossExp = await core.createExperimentGroup(
      tCross.taskId,
      [{ harnessId: 'h-context-delta' }, { harnessId: 'h-provider-a' }],
      'owner',
      2,
    );
    await core.waitForIdle();
    // Simulate worktree-only-unverified enforcement on the context-delta run
    storage.db.prepare("UPDATE task_runs SET write_enforcement = 'worktree-only-unverified' WHERE id = ?").run(crossExp.runIds[0]!);

    // Task 3: byte-review Proposal waiting for human approval
    await core.submitTask({
      projectId: project.id,
      title: 'Update README proposal',
      description: 'Polish README.md',
      paths: ['README.md'],
      harnessId: 'h-proposal',
    }, 'ui-t-prop');
    await core.waitForIdle();

    const http = await startServer(core, { port: 0 });
    const indexHtmlPath = resolve(process.cwd(), 'src', 'api', 'public', 'index.html');
    const appJsUrl = pathToFileURL(resolve(process.cwd(), 'src', 'api', 'public', 'app.js')).href;
    const env = installBrowserEnv(http.origin, indexHtmlPath, `#access=${http.token}`);

    let ui: WorkbenchUiModule | undefined;
    try {
      ui = (await import(appJsUrl)) as WorkbenchUiModule;
      ui.resetForTest();

      // 1. Auto-login via #access=<token> & immediate URL hash erasure
      await ui.boot();
      assert.equal(ui.state.authenticated, true);
      assert.equal(env.window.location.hash, '', 'URL #access= hash must be erased immediately after extraction');
      assert.equal(env.replaceStateCalls.length, 1);
      assert.equal(env.document.getElementById('auth-screen')!.classList.contains('hidden'), true);
      assert.equal(env.document.getElementById('app-shell')!.classList.contains('hidden'), false);
      await waitFor(() => env.document.getElementById('ws-status-pill')!.textContent === '实时连接', 4000, 'WebSocket connected');

      // 2. Zero-XSS check: untrusted title must NOT inject an <img> element
      assert.equal(env.document.querySelectorAll('img').length, 0, 'Untrusted task title must never create DOM elements');
      const taskTitles = env.document.querySelectorAll('.task-card-title').map((n) => n.textContent);
      assert.ok(taskTitles.includes(xssTitle), 'Literal XSS string must render safely via textContent');

      // 3. Same-source Fork-Run table renders comparable provider-usage token numbers
      await ui.loadTaskDetail(tSame.taskId);
      const sameTable = env.document.querySelector(`table[data-experiment-group="${sameExp.groupId}"]`);
      assert.ok(sameTable, 'Same-source Fork-Run table should render');
      assert.ok(sameTable!.textContent.includes('Tokens (provider-usage)'));
      const sameTokenCells = sameTable!.querySelectorAll('td[data-col="tokens"]').map((c) => c.textContent);
      assert.ok(sameTokenCells.some((t) => t.includes('4820 in / 610 out')));
      assert.ok(sameTokenCells.some((t) => t.includes('5190 in / 530 out')));

      // 4. Cross-source Fork-Run table suppresses numeric comparison ('—') & bypass run shows alert banner
      await ui.loadTaskDetail(tCross.taskId);
      const crossTable = env.document.querySelector(`table[data-experiment-group="${crossExp.groupId}"]`);
      assert.ok(crossTable, 'Cross-source Fork-Run table should render');
      assert.ok(crossTable!.textContent.includes('Tokens (跨口径不可比)'));
      const crossTokenCells = crossTable!.querySelectorAll('td[data-col="tokens"]');
      assert.equal(crossTokenCells.length, 2);
      for (const cell of crossTokenCells) {
        const primary = cell.children[0]!.textContent;
        assert.equal(primary, '—', `Cross-source comparison cell must show '—', got '${primary}'`);
      }
      // Select the worktree-only-unverified run and assert honest bypass warning banner renders
      const bypassRowBtn = crossTable!.querySelector(`tr[data-run-id="${crossExp.runIds[0]!}"] button`);
      assert.ok(bypassRowBtn, 'Should find 查看 Diff button for bypass run');
      bypassRowBtn!.click();
      await waitFor(() => Boolean(env.document.querySelector('[data-alert="write-bypass"]')), 3000, 'write-bypass banner');
      assert.ok(env.document.querySelector('[data-alert="write-bypass"]')!.textContent.includes('direct_disk_write_bypass=1'));

      // 5. Decision Center: badge starts at '1', clicking Approve consumes approval & zeroes/hides badge!
      const badge = env.document.getElementById('nav-decisions-count')!;
      assert.equal(badge.textContent, '1');
      assert.equal(badge.classList.contains('hidden'), false);

      const decNav = env.document.querySelector('button[data-view="decisions"]')!;
      decNav.click();
      const cards = env.document.querySelectorAll('.decision-card');
      assert.equal(cards.length, 1);
      assert.ok(cards[0]!.textContent.includes('proposal_write'));
      assert.ok(cards[0]!.textContent.includes('byte-review · 字节提案'));
      assert.ok(cards[0]!.textContent.includes('# Doc v2'));

      const approveBtn = cards[0]!.querySelectorAll('button').find((b) => b.textContent === '批准并继续');
      assert.ok(approveBtn, 'Should find 批准并继续 button');
      approveBtn!.click();
      await waitFor(
        () => badge.textContent === '0' && badge.classList.contains('hidden'),
        4000,
        'decision badge zeroed & hidden after approval',
      );
      assert.ok(env.document.getElementById('decisions-container')!.textContent.includes('当前无待审批决策'));

      // 6. Harness Studio capabilities matrix renders direct_disk_write_bypass + unmeasured (fail-closed)
      env.document.querySelector('button[data-view="harnesses"]')!.click();
      const matrixText = env.document.getElementById('capabilities-matrix')!.textContent;
      assert.ok(matrixText.includes('direct_disk_write_bypass'));
      assert.ok(matrixText.includes('unmeasured (fail-closed)'));
      assert.ok(matrixText.includes('1 (fail-closed)'));
      assert.ok(matrixText.includes('1 (绕过)'));
      assert.ok(matrixText.includes('0 (无绕过)'));

      // 7. v1.1-a2: Modal anti-misclick (backdrop click ignored) + dirty-state inline confirmation bar
      env.document.querySelector('button[data-view="goals"]')!.click();
      const newGoalBtn = env.document.querySelector('button[data-action="new-goal"]');
      assert.ok(newGoalBtn, 'Expected + 新建目标 header action button');
      newGoalBtn!.click();
      const modalOverlay = env.document.getElementById('modal-overlay')!;
      assert.equal(modalOverlay.classList.contains('hidden'), false, 'Modal should be open');

      // Clicking backdrop overlay MUST NOT close modal
      modalOverlay.click();
      assert.equal(modalOverlay.classList.contains('hidden'), false, 'Clicking backdrop must never dismiss modal');

      // Typing into form marks modal dirty -> clicking Cancel or modal-close shows inline confirm bar instead of discarding!
      const titleInput = env.document.querySelector('#modal-body input[type="text"]') as { value: string; dispatchEvent: (e: unknown) => void } | null;
      assert.ok(titleInput, 'Expected goal title input inside modal');
      titleInput!.value = 'Draft goal that must not be lost';
      env.document.getElementById('modal-body')!.dispatchEvent({ type: 'input', target: titleInput });

      env.document.getElementById('modal-close')!.click();
      assert.equal(modalOverlay.classList.contains('hidden'), false, 'Dirty modal must pause for confirmation');
      assert.ok(env.document.getElementById('modal-confirm-bar'), 'Inline confirm bar must appear');

      // "继续编辑" hides confirm bar and preserves typed draft
      env.document.querySelector('button[data-action="modal-keep-editing"]')!.click();
      assert.equal(env.document.getElementById('modal-confirm-bar'), null);
      assert.equal(titleInput!.value, 'Draft goal that must not be lost');

      // Trigger close again -> "放弃并关闭" actually closes modal
      env.document.getElementById('modal-close')!.click();
      env.document.querySelector('button[data-action="modal-discard-close"]')!.click();
      assert.equal(modalOverlay.classList.contains('hidden'), true, 'Discard button must close modal');
    } finally {
      ui?.resetForTest();
      env.restore();
      await http.close();
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
