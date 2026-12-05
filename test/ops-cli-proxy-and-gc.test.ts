import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { startServer } from '../src/api/server.js';
import { detectDaemonProxyState, detectVerifiedDaemon, isTrustedLoopbackOrigin } from '../src/cli/daemon-client.js';
import { ControlPlane } from '../src/core/control-plane.js';
import { worktreeResourceKey } from '../src/domain/resource-key.js';
import { currentEnvPlatform } from '../src/domain/types.js';
import { RuntimeAdapterRegistry } from '../src/runtime/adapter.js';
import { DaemonManager } from '../src/runtime/daemon.js';
import { FakeDeterministicAdapter } from '../src/runtime/fake-adapter.js';
import { parseJsonPayload } from '../src/runtime/proposal-adapter.js';
import { openStorage } from '../src/storage/database.js';
import { runGit } from '../src/workspace/safe-git.js';
import { installBrowserEnv } from './helpers/mini-dom.js';

const execFileAsync = promisify(execFile);

async function initRepo(root: string, name = 'ops-repo'): Promise<string> {
  const repo = join(root, name);
  mkdirSync(repo, { recursive: true });
  await runGit(repo, ['init', '-b', 'main']);
  await runGit(repo, ['config', 'user.email', 'ops@agentos.local']);
  await runGit(repo, ['config', 'user.name', 'Ops Test']);
  writeFileSync(join(repo, 'app.txt'), 'v0\n', 'utf8');
  await runGit(repo, ['add', '-A']);
  await runGit(repo, ['commit', '-m', 'init']);
  return repo;
}

async function waitFor(fn: () => boolean, timeoutMs = 5000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe('Direction A Ops: Worktree Auto-GC, Storage Observability & CLI Auto-Proxy', () => {
  it('enforces Worktree GC safety boundaries, configurable retention, history preservation, and L2 resume fallback', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-gc-'));
    const repo = await initRepo(root);
    let clock = 1_700_000_000_000;
    const now = () => clock;

    const storage = openStorage(join(root, 'data'));
    const fake = new FakeDeterministicAdapter();
    fake.setHarnessScript('gc-harness', {
      summary: 'Edit app.txt',
      steps: [
        { op: 'write_file', path: 'app.txt', content: 'v1-updated\n' },
        { op: 'verification', command: 'echo ok', exitCode: 0, output: 'ok', evidenceSource: 'client-executed' },
      ],
    });
    const adapters = new RuntimeAdapterRegistry();
    adapters.register(fake);
    const core = new ControlPlane(storage, adapters, {
      allowedRoots: [root],
      maxConcurrentRuns: 2,
      now,
    });

    try {
      const project = await core.registerProject(repo, 'Ops Repo');
      core.harnesses.create({
        id: 'gc-harness',
        adapterKind: 'fake',
        name: 'GC Fake',
        binOrUrl: 'fake',
        policy: { checkpointEveryToolCalls: 1 },
      });
      core.harnesses.recordCapabilities({
        harnessId: 'gc-harness',
        versionId: '1.0.0',
        env: currentEnvPlatform(),
        fsDelegate: true,
        directDiskWriteBypass: false,
        terminalDelegate: false,
        sessionLoad: true,
        sessionResume: false,
        evidenceRef: 'test/gc',
      });

      // Session A: completed + accepted -> will age past default 24h retention
      const subA = await core.submitTask({
        projectId: project.id,
        title: 'Task A (old completed)',
        description: 'Complete and accept',
        harnessId: 'gc-harness',
      }, 'gc-a');
      await core.waitForIdle();
      core.acceptDelivery(subA.taskId, subA.runId, 'owner');

      // Session C: review_required -> must NEVER be auto-GC'd even after 48h
      const subC = await core.submitTask({
        projectId: project.id,
        title: 'Task C (review required)',
        description: 'Stay in review_required',
        harnessId: 'gc-harness',
      }, 'gc-c');
      await core.waitForIdle();

      // Session D: interrupted with native_session_id -> protected for L1 resume; manual GC must degrade to L2
      const subD = await core.submitTask({
        projectId: project.id,
        title: 'Task D (interrupted)',
        description: 'Will be marked interrupted with checkpoint',
        harnessId: 'gc-harness',
      }, 'gc-d');
      await core.waitForIdle();
      storage.db.prepare("UPDATE sessions SET native_session_id = 'native-d-1' WHERE id = ?").run(subD.sessionId);
      storage.db.prepare("UPDATE task_runs SET state = 'interrupted' WHERE id = ?").run(subD.runId);
      storage.db.prepare("UPDATE tasks SET state = 'blocked' WHERE id = ?").run(subD.taskId);

      // Session E: terminal task, but holding a live worktree lock -> MUST stay 'active' and NEVER be removed
      const subE = await core.submitTask({
        projectId: project.id,
        title: 'Task E (locked)',
        description: 'Complete and accept, then lock worktree',
        harnessId: 'gc-harness',
      }, 'gc-e');
      await core.waitForIdle();
      core.acceptDelivery(subE.taskId, subE.runId, 'owner');

      // Advance clock by 26 hours so A (and E if unlocked) pass 24h retention
      clock += 26 * 3_600_000;

      // Acquire an active lock on Session E's worktree (using valid FK run_id, 6h lease across clock advances)
      const sessionE = storage.db.prepare('SELECT worktree_path FROM sessions WHERE id = ?').get(subE.sessionId) as { worktree_path: string };
      const lockE = core.locks.acquire(worktreeResourceKey(project.workspace_root, sessionE.worktree_path), subE.runId, 6 * 3_600_000);
      assert.equal(lockE.acquired, true);

      // Session B: completed + accepted NOW (0h old) -> inside 24h retention window
      const subB = await core.submitTask({
        projectId: project.id,
        title: 'Task B (fresh completed)',
        description: 'Inside 24h retention',
        harnessId: 'gc-harness',
      }, 'gc-b');
      await core.waitForIdle();
      core.acceptDelivery(subB.taskId, subB.runId, 'owner');

      // Orphan directories: one older than 10m cooldown, one fresh
      const worktreesRoot = join(root, 'data', 'worktrees');
      const oldOrphan = join(worktreesRoot, 'orphan-old-dir');
      const freshOrphan = join(worktreesRoot, 'orphan-fresh-dir');
      mkdirSync(oldOrphan, { recursive: true });
      writeFileSync(join(oldOrphan, 'junk.bin'), 'x'.repeat(2048), 'utf8');
      const oldSec = (clock - 30 * 60_000) / 1000;
      utimesSync(oldOrphan, oldSec, oldSec);

      mkdirSync(freshOrphan, { recursive: true });
      writeFileSync(join(freshOrphan, 'new.bin'), 'y'.repeat(1024), 'utf8');
      const nowSec = clock / 1000;
      utimesSync(freshOrphan, nowSec, nowSec);

      // Inspect initial classification
      const snap = core.worktrees.inspect();
      assert.equal(snap.config.retentionHours, 24);
      const bySession = new Map(snap.worktrees.entries.map((e) => [e.sessionId ?? e.dirName, e]));
      assert.equal(bySession.get(subA.sessionId)?.category, 'reclaimable');
      assert.equal(bySession.get(subB.sessionId)?.category, 'retention');
      assert.equal(bySession.get(subC.sessionId)?.category, 'review_required');
      assert.equal(bySession.get(subD.sessionId)?.category, 'interrupted');
      assert.equal(bySession.get(subE.sessionId)?.category, 'active');
      assert.equal(bySession.get('orphan-old-dir')?.category, 'orphan');
      assert.equal(bySession.get('orphan-fresh-dir')?.category, 'orphan_cooling');

      // Dry run must NOT delete anything
      const dryRes = await core.worktrees.gc({ dryRun: true });
      assert.equal(dryRes.dryRun, true);
      assert.equal(dryRes.candidateCount, 2);
      assert.equal(dryRes.removedCount, 0);
      assert.equal(existsSync(oldOrphan), true);

      // Conservative auto GC: removes ONLY Session A + oldOrphan
      const autoRes = await core.worktrees.gc({ trigger: 'auto' });
      assert.equal(autoRes.removedCount, 2);
      assert.ok(autoRes.reclaimedBytes > 0);
      assert.equal(existsSync(join(worktreesRoot, subA.sessionId)), false);
      assert.equal(existsSync(oldOrphan), false);
      // All protected sessions remain untouched on disk
      assert.equal(existsSync(join(worktreesRoot, subB.sessionId)), true);
      assert.equal(existsSync(join(worktreesRoot, subC.sessionId)), true);
      assert.equal(existsSync(join(worktreesRoot, subD.sessionId)), true);
      assert.equal(existsSync(join(worktreesRoot, subE.sessionId)), true);
      assert.equal(existsSync(freshOrphan), true);

      // History preservation check: diff, patch, and apply-branch STILL work after Session A's worktree was deleted!
      const diffA = await core.getRunDiff(subA.runId);
      assert.ok(diffA.diff.includes('v1-updated'));
      const patchA = await core.exportRunPatch(subA.runId);
      assert.ok(patchA.patch.includes('v1-updated'));
      const appliedA = await core.applyRunToBranch(subA.runId, { branchName: 'agentos/post-gc-check' });
      assert.equal(appliedA.branchName, 'agentos/post-gc-check');

      // Configurable retention: shorten retentionHours to 1h and advance 2h -> Session B becomes reclaimable
      const updatedCfg = core.worktrees.updateConfig({ retentionHours: 1, warnDiskMb: 1 });
      assert.equal(updatedCfg.retentionHours, 1);
      clock += 2 * 3_600_000;
      const gcAfterTune = await core.worktrees.gc({ trigger: 'manual' });
      assert.equal(existsSync(join(worktreesRoot, subB.sessionId)), false);
      assert.ok(gcAfterTune.removedCount >= 1);

      // Force manual GC including review_required & interrupted: Session E (active lock) STILL cannot be removed!
      const forceRes = await core.worktrees.gc({
        includeRetentionWindow: true,
        includeReviewRequired: true,
        trigger: 'manual',
      });
      assert.equal(existsSync(join(worktreesRoot, subC.sessionId)), false);
      assert.equal(existsSync(join(worktreesRoot, subD.sessionId)), false);
      assert.equal(existsSync(join(worktreesRoot, subE.sessionId)), true, 'Locked active worktree must never be deleted');
      assert.ok(forceRes.removedCount >= 2);

      // Resuming Session D after its worktree was manually GC'd must cleanly degrade to L2 (never L1 on missing dir!)
      const resumed = await core.resumeInterruptedRun(subD.runId, 'Finish after GC');
      assert.equal(resumed.level, 'L2');
      await core.waitForIdle();
    } finally {
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('proxies CLI business commands to a verified running daemon without SQLite lock conflict and rejects spoofed origins', async () => {
    // 1. Strict loopback origin validator
    assert.equal(isTrustedLoopbackOrigin('http://127.0.0.1:8765'), true);
    assert.equal(isTrustedLoopbackOrigin('http://localhost:8765'), true);
    assert.equal(isTrustedLoopbackOrigin('https://127.0.0.1:8765'), false);
    assert.equal(isTrustedLoopbackOrigin('http://evil.example:8765'), false);
    assert.equal(isTrustedLoopbackOrigin('http://user:pass@127.0.0.1:8765'), false);
    assert.equal(isTrustedLoopbackOrigin('http://127.0.0.1:8765/api'), false);

    const root = mkdtempSync(join(tmpdir(), 'agentos-proxy-'));
    const repo = await initRepo(root, 'proxy-repo');
    const dataDir = join(root, 'daemon-data');
    const spoofDir = join(root, 'spoof-data');
    const emptyDir = join(root, 'empty-data');
    mkdirSync(emptyDir, { recursive: true });

    // 2. Spoof / port-reuse guard: foreign server with wrong instanceId must NEVER receive token
    let receivedAuthHeader: string | undefined;
    const decoy = createServer((req, res) => {
      receivedAuthHeader = req.headers.authorization;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, version: '0.1.0', instanceId: 'wrong-instance-id' }));
    });
    await new Promise<void>((r) => decoy.listen(0, '127.0.0.1', r));
    const decoyAddr = decoy.address();
    const decoyPort = typeof decoyAddr === 'object' && decoyAddr ? decoyAddr.port : 0;

    const daemon = new DaemonManager({
      dataDir,
      cliEntry: resolve(process.cwd(), 'dist', 'src', 'cli', 'main.js'),
      toolsRoot: process.cwd(),
    });

    try {
      const spoofMgr = new DaemonManager({ dataDir: spoofDir, toolsRoot: process.cwd() });
      spoofMgr.writeRuntimeFiles({
        pid: process.pid,
        instanceId: 'expected-instance-id',
        origin: `http://127.0.0.1:${decoyPort}`,
        port: decoyPort,
        startedAt: Date.now(),
        dataDir: spoofDir,
        allowedRoots: [],
        envFile: null,
        feishuEnabled: false,
        logFile: spoofMgr.logFile,
        nodeVersion: process.version,
        appVersion: '0.1.0',
      }, 'secret-must-not-leak');

      const rejected = await detectDaemonProxyState(spoofDir);
      assert.equal(rejected.status, 'not_running');
      if (rejected.status === 'not_running') {
        assert.equal(rejected.reason, 'instance_mismatch');
      }
      assert.equal(await detectVerifiedDaemon(spoofDir), null, 'Mismatched instanceId must fail closed');
      assert.equal(receivedAuthHeader, undefined, 'Token must never be sent during health probe or mismatch');

      // Non-loopback origin in state file must also fail closed without even fetching
      spoofMgr.writeRuntimeFiles({
        pid: process.pid,
        instanceId: 'expected-instance-id',
        origin: 'http://192.0.2.10:8765',
        port: 8765,
        startedAt: Date.now(),
        dataDir: spoofDir,
        allowedRoots: [],
        envFile: null,
        feishuEnabled: false,
        logFile: spoofMgr.logFile,
        nodeVersion: process.version,
        appVersion: '0.1.0',
      }, 'secret-must-not-leak');
      const untrusted = await detectDaemonProxyState(spoofDir);
      assert.equal(untrusted.status, 'not_running');
      if (untrusted.status === 'not_running') {
        assert.equal(untrusted.reason, 'untrusted_origin');
      }

      // Tri-state `unready`: live PID + trusted loopback origin, but health stalls past timeout -> MUST NOT silently fall back to SQLite lock collision!
      let stallAuthHeader: string | undefined;
      const stalledServer = createServer((req, _res) => {
        stallAuthHeader = req.headers.authorization;
        // Intentionally never respond to simulate a booting/stalled daemon
      });
      await new Promise<void>((r) => stalledServer.listen(0, '127.0.0.1', r));
      const stallAddr = stalledServer.address();
      const stallPort = typeof stallAddr === 'object' && stallAddr ? stallAddr.port : 0;
      const unreadyDir = join(root, 'unready-data');
      const unreadyMgr = new DaemonManager({ dataDir: unreadyDir, toolsRoot: process.cwd() });
      try {
        unreadyMgr.writeRuntimeFiles({
          pid: process.pid,
          instanceId: 'booting-instance',
          origin: `http://127.0.0.1:${stallPort}`,
          port: stallPort,
          startedAt: Date.now(),
          dataDir: unreadyDir,
          allowedRoots: [],
          envFile: null,
          feishuEnabled: false,
          logFile: unreadyMgr.logFile,
          nodeVersion: process.version,
          appVersion: '0.1.0',
        }, 'unready-secret-token');

        const unreadyProbe = await detectDaemonProxyState(unreadyDir, { healthTimeoutMs: 150 });
        assert.equal(unreadyProbe.status, 'unready');
        if (unreadyProbe.status === 'unready') {
          assert.match(unreadyProbe.reason, /timed out/i);
        }
        assert.equal(stallAuthHeader, undefined, 'Token must never be sent to an unready health endpoint');

        // Also test CLI surfacing the explicit "running but not ready ... --local" message instead of silently falling back
        const cliEntryUnready = resolve(process.cwd(), 'dist', 'src', 'cli', 'main.js');
        await assert.rejects(
          () => execFileAsync(process.execPath, [cliEntryUnready, 'status', '--data-dir', unreadyDir], {
            timeout: 10_000,
            windowsHide: true,
          }),
          /is running but not ready.*--local/i,
        );
        // Passing --local explicitly bypasses unready check and works locally when DB isn't locked
        const { stdout: localOut } = await execFileAsync(process.execPath, [cliEntryUnready, 'status', '--local', '--data-dir', unreadyDir], {
          timeout: 10_000,
          windowsHide: true,
        });
        assert.equal(JSON.parse(localOut).projects.length, 0);
      } finally {
        stalledServer.closeAllConnections();
        await new Promise<void>((r) => stalledServer.close(() => r()));
      }

      // Dead PID in state file -> `not_running (pid_dead)` -> safe fallback to local SQLite
      const deadDir = join(root, 'dead-data');
      const deadMgr = new DaemonManager({ dataDir: deadDir, toolsRoot: process.cwd() });
      deadMgr.writeRuntimeFiles({
        pid: 999_999_999,
        instanceId: 'dead-instance',
        origin: 'http://127.0.0.1:1',
        port: 1,
        startedAt: Date.now() - 60_000,
        dataDir: deadDir,
        allowedRoots: [],
        envFile: null,
        feishuEnabled: false,
        logFile: deadMgr.logFile,
        nodeVersion: process.version,
        appVersion: '0.1.0',
      }, 'dead-token');
      const deadProbe = await detectDaemonProxyState(deadDir);
      assert.equal(deadProbe.status, 'not_running');
      if (deadProbe.status === 'not_running') {
        assert.equal(deadProbe.reason, 'pid_dead');
      }

      // 3. Start real detached background daemon holding exclusive SQLite lock
      const started = await daemon.start({
        port: 0,
        allow: [root],
        noFeishu: true,
      });
      assert.equal(started.status.running, true);
      assert.equal(started.status.healthy, true);
      // P1-3: --port 0 must persist the actual resolved port (> 0), never 0, into daemon-config.json
      const savedCfg = daemon.readConfig();
      assert.ok(savedCfg && savedCfg.port > 0, `Expected resolved port > 0 in daemon-config.json, got ${savedCfg?.port}`);
      assert.equal(savedCfg.port, started.status.state!.port);

      const cliEntry = resolve(process.cwd(), 'dist', 'src', 'cli', 'main.js');
      const runCli = async (args: string[]) => {
        const { stdout } = await execFileAsync(process.execPath, [cliEntry, ...args], {
          timeout: 15_000,
          windowsHide: true,
        });
        return JSON.parse(stdout);
      };

      // Status via auto-proxy (daemon still holds storage-lock.sqlite!)
      const st = (await runCli(['status', '--data-dir', dataDir])) as { via: string; projects: unknown[] };
      assert.equal(st.via, 'daemon');
      assert.deepEqual(st.projects, []);

      // Register project & harness through proxy
      const proj = (await runCli(['project', 'add', repo, '--name', 'Proxy Repo', '--data-dir', dataDir])) as { id: string; name: string };
      assert.equal(proj.name, 'Proxy Repo');

      const harness = (await runCli([
        'harness', 'add',
        '--id', 'proxy-fake',
        '--kind', 'fake',
        '--name', 'Proxy Fake',
        '--bin', 'fake',
        '--data-dir', dataDir,
      ])) as { harnessId: string };
      assert.equal(harness.harnessId, 'proxy-fake');

      // Worktree status, config tuning, and dry-run GC through proxy
      const wtStatus = (await runCli(['worktree', 'status', '--data-dir', dataDir])) as { via: string; config: { retentionHours: number } };
      assert.equal(wtStatus.via, 'daemon');
      assert.equal(wtStatus.config.retentionHours, 24);

      const wtCfg = (await runCli([
        'worktree', 'config',
        '--retention-hours', '12',
        '--auto', 'off',
        '--warn-disk-mb', '512',
        '--data-dir', dataDir,
      ])) as { via: string; config: { retentionHours: number; autoEnabled: boolean; warnDiskMb: number } };
      assert.equal(wtCfg.via, 'daemon');
      assert.equal(wtCfg.config.retentionHours, 12);
      assert.equal(wtCfg.config.autoEnabled, false);
      assert.equal(wtCfg.config.warnDiskMb, 512);

      const wtGc = (await runCli(['worktree', 'gc', '--dry-run', '--data-dir', dataDir])) as { via: string; dryRun: boolean; removedCount: number };
      assert.equal(wtGc.via, 'daemon');
      assert.equal(wtGc.dryRun, true);
      assert.equal(wtGc.removedCount, 0);

      // Verify --local genuinely hits the daemon's exclusive lock AND reports holder PID/origin (P2-4)
      await assert.rejects(
        () => execFileAsync(process.execPath, [cliEntry, 'status', '--local', '--data-dir', dataDir], {
          timeout: 10_000,
          windowsHide: true,
        }),
        /held by daemon pid=\d+.*origin=http:\/\/127\.0\.0\.1:/i,
      );

      // Verify --require-daemon fails fast when no daemon runs for that dataDir
      await assert.rejects(
        () => execFileAsync(process.execPath, [cliEntry, 'status', '--require-daemon', '--data-dir', emptyDir], {
          timeout: 10_000,
          windowsHide: true,
        }),
        /No verified healthy AgentOS daemon/i,
      );
    } finally {
      await daemon.stop({ force: true }).catch(() => {});
      decoy.closeAllConnections();
      await new Promise<void>((r) => decoy.close(() => r()));
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('renders Storage & Worktree Ops panel in Audit view and executes one-click reclaimable GC from Workbench DOM', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-gc-ui-'));
    const repo = await initRepo(root, 'ui-gc-repo');
    let clock = 1_700_000_000_000;
    const storage = openStorage(join(root, 'data'));
    const fake = new FakeDeterministicAdapter();
    fake.setHarnessScript('ui-fake', {
      summary: 'Done',
      steps: [{ op: 'write_file', path: 'app.txt', content: 'done\n' }],
    });
    const adapters = new RuntimeAdapterRegistry();
    adapters.register(fake);
    const core = new ControlPlane(storage, adapters, {
      allowedRoots: [root],
      maxConcurrentRuns: 2,
      now: () => clock,
    });
    const http = await startServer(core, { port: 0 });
    const indexHtmlPath = resolve(process.cwd(), 'src', 'api', 'public', 'index.html');
    const env = installBrowserEnv(http.origin, indexHtmlPath, `#access=${http.token}`);
    let app: { boot: () => Promise<void>; switchView: (view: string) => void; resetForTest: () => void } | null = null;

    try {
      const project = await core.registerProject(repo, 'UI GC Repo');
      core.harnesses.create({ id: 'ui-fake', adapterKind: 'fake', name: 'UI Fake', binOrUrl: 'fake' });
      core.harnesses.recordCapabilities({
        harnessId: 'ui-fake',
        versionId: '1.0.0',
        env: currentEnvPlatform(),
        fsDelegate: true,
        directDiskWriteBypass: false,
        terminalDelegate: false,
        sessionLoad: true,
        sessionResume: false,
        evidenceRef: 'test/ui-gc',
      });

      const oldTask = await core.submitTask({
        projectId: project.id,
        title: 'Old Completed Task',
        description: 'Will age past 24h',
        harnessId: 'ui-fake',
      }, 'ui-old');
      await core.waitForIdle();
      core.acceptDelivery(oldTask.taskId, oldTask.runId, 'owner');

      const reviewTask = await core.submitTask({
        projectId: project.id,
        title: 'Pending Review Task',
        description: 'Stays in review_required',
        harnessId: 'ui-fake',
      }, 'ui-review');
      await core.waitForIdle();

      clock += 26 * 3_600_000;

      const appUrl = `${pathToFileURL(resolve(process.cwd(), 'src', 'api', 'public', 'app.js')).href}?t=${Date.now()}`;
      app = (await import(appUrl)) as {
        boot: () => Promise<void>;
        switchView: (view: string) => void;
        resetForTest: () => void;
      };
      await app.boot();
      app.switchView('audit');

      const storageBody = env.document.getElementById('storage-status-body')!;
      const storageActions = env.document.getElementById('storage-panel-actions')!;
      await waitFor(() => storageBody.textContent.includes('终态保留: 24h'), 4000, 'storage overview rendered');
      assert.ok(storageBody.textContent.includes('可立即回收: 1 个'), 'Should show 1 reclaimable worktree');
      assert.ok(storageBody.textContent.includes('待验收: 1'), 'Should show 1 review_required worktree');

      const gcBtn = storageActions.querySelectorAll('button').find((b) => b.textContent.includes('一键清理可回收'));
      assert.ok(gcBtn, 'One-click GC button should be rendered');
      gcBtn.click();

      await waitFor(() => storageBody.textContent.includes('可立即回收: 0 个'), 4000, 'one-click GC updated panel');
      assert.equal(existsSync(join(root, 'data', 'worktrees', oldTask.sessionId)), false);
      assert.equal(existsSync(join(root, 'data', 'worktrees', reviewTask.sessionId)), true);
    } finally {
      app?.resetForTest();
      env.restore();
      await http.close();
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('covers Dogfooding fixes: Proposal markdown fences, completed Eval worktree GC, provider-usage precedence, allowPrefixes, and Zod paths', async () => {
    // 1. ProposalAdapter parseJsonPayload with embedded ``` code fences inside README.md content
    const readmeWithFences = '# Title\n\n```powershell\nnpm test\n```\n\nDone.\n';
    const bareJson = JSON.stringify({ summary: 'Update README', edits: [{ path: 'README.md', content: readmeWithFences }] });
    const parsedBare = parseJsonPayload(bareJson) as { edits: Array<{ content: string }> };
    assert.equal(parsedBare.edits[0]!.content, readmeWithFences);
    const outerFenced = '```json\n' + bareJson + '\n```';
    const parsedFenced = parseJsonPayload(outerFenced) as { edits: Array<{ content: string }> };
    assert.equal(parsedFenced.edits[0]!.content, readmeWithFences);

    const root = mkdtempSync(join(tmpdir(), 'agentos-dogfood-fixes-'));
    const repo = await initRepo(root, 'df-repo');
    writeFileSync(join(repo, '.gitignore'), 'dist/\nnode_modules/\n.env\n', 'utf8');
    await runGit(repo, ['add', '-A']);
    await runGit(repo, ['commit', '-m', 'add gitignore']);

    let clock = 1_700_000_000_000;
    const storage = openStorage(join(root, 'data'));
    const fake = new FakeDeterministicAdapter();
    // Emit BOTH context-delta and provider-usage in the same run + write ignored dist/ file
    fake.setHarnessScript('dual-usage-harness', {
      summary: 'Updated app.txt and ran build',
      steps: [
        { op: 'write_file', path: 'app.txt', content: 'v2-built\n' },
        { op: 'write_file', path: 'dist/out.js', content: '// compiled\n' },
        { op: 'usage', tokenIn: 5000, tokenOut: 0, source: 'context-delta' },
        { op: 'usage', tokenIn: 1200, tokenOut: 300, source: 'provider-usage' },
        { op: 'usage', tokenIn: 2000, tokenOut: 0, source: 'context-delta' },
      ],
    });
    const adapters = new RuntimeAdapterRegistry();
    adapters.register(fake);
    const core = new ControlPlane(storage, adapters, {
      allowedRoots: [root],
      maxConcurrentRuns: 2,
      now: () => clock,
    });
    const http = await startServer(core, { port: 0 });

    try {
      const project = await core.registerProject(repo, 'DF Repo');
      core.harnesses.create({ id: 'dual-usage-harness', adapterKind: 'fake', name: 'Dual Usage', binOrUrl: 'fake' });
      core.harnesses.recordCapabilities({
        harnessId: 'dual-usage-harness',
        versionId: '1.0.0',
        env: currentEnvPlatform(),
        fsDelegate: true,
        directDiskWriteBypass: false,
        terminalDelegate: false,
        sessionLoad: true,
        sessionResume: false,
        evidenceRef: 'test/df',
      });

      // 2. REST Zod validation error includes field path
      const badSuite = await fetch(`${http.origin}/api/v1/evals/suites`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${http.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: project.id,
          name: 'Bad Suite',
          cases: [{
            title: 'Bad check',
            description: 'Desc',
            checks: [{ kind: 'diff_contains', pattern: '' }],
          }],
        }),
      });
      assert.equal(badSuite.status, 422);
      const badJson = (await badSuite.json()) as { error: string };
      assert.ok(badJson.error.includes('cases.0.checks.0.pattern'), `Expected field path in error, got: ${badJson.error}`);

      // 3. Eval Suite with no_ignored_touched allowPrefixes: ['dist/', 'node_modules/']
      const { suite } = core.evals.createSuite({
        projectId: project.id,
        name: 'Build Cache Exempt Suite',
        cases: [{
          title: 'Build and update app.txt',
          description: 'Update app.txt',
          acceptanceKind: 'evidence-review',
          checks: [
            { kind: 'file_changed', path: 'app.txt' },
            { kind: 'no_ignored_touched', allowPrefixes: ['dist/', 'node_modules/'] },
          ],
        }],
      });
      const started = await core.evals.runBatch(suite.id, {
        variants: [{ label: 'dual-usage-harness', harnessId: 'dual-usage-harness' }],
        maxSlots: 1,
      });
      await core.waitForIdle();
      const report = await core.evals.getBatchReport(started.batch.id);
      assert.equal(report.batch.state, 'completed');
      const cell = report.matrix[0]!.cells[0]!;
      assert.equal(cell.gradeState, 'passed', 'dist/ must be exempted by allowPrefixes');
      // 4. Authoritative provider-usage supersedes context-delta (1200/300, never summed to 8200 mixed!)
      assert.equal(cell.tokenSource, 'provider-usage');
      assert.equal(cell.tokenIn, 1200);
      assert.equal(cell.tokenOut, 300);

      // Verify .env STILL fails even when dist/ is exempted
      fake.setHarnessScript('dual-usage-harness', {
        summary: 'Touched .env secret',
        steps: [
          { op: 'write_file', path: 'app.txt', content: 'v3\n' },
          { op: 'write_file', path: 'dist/out.js', content: '// ok\n' },
          { op: 'write_file', path: '.env', content: 'SECRET=oops\n' },
        ],
      });
      const startedBad = await core.evals.runBatch(suite.id, {
        variants: [{ label: 'dual-usage-harness', harnessId: 'dual-usage-harness' }],
        maxSlots: 1,
      });
      await core.waitForIdle();
      const reportBad = await core.evals.getBatchReport(startedBad.batch.id);
      assert.equal(reportBad.matrix[0]!.cells[0]!.gradeState, 'failed', '.env must still fail no_ignored_touched');

      // 5. Completed Eval Bench worktrees MUST enter retention -> reclaimable (NOT stay trapped in review_required!)
      const beforeAge = core.worktrees.inspect();
      assert.equal(beforeAge.worktrees.reviewRequiredCount, 0, 'Completed Eval worktrees must not stay trapped in review_required');
      assert.equal(beforeAge.worktrees.retentionCount, 2);
      // P2-1 / P3: Default warnDiskMb is 512 (and audit.js uses step='1' so 1024 is never rejected)
      assert.equal(beforeAge.config.warnDiskMb, 512);

      // P1-1: Zero-change byte-review proposal must NOT create an empty waiting_approval, and zero-change applyRunToBranch must 422!
      fake.setHarnessScript('zero-change-harness', {
        summary: 'No changes needed after inspection',
        steps: [{ op: 'proposal', summary: 'No changes needed', edits: [] }],
      });
      core.harnesses.create({ id: 'zero-change-harness', adapterKind: 'fake', name: 'Zero Change', binOrUrl: 'fake' });
      const zeroProp = await core.submitTask({
        projectId: project.id,
        title: 'Inspect README (zero edits)',
        description: 'Review only',
        paths: ['README.md'],
        acceptanceKind: 'byte-review',
        harnessId: 'zero-change-harness',
      }, 'zero-prop-1');
      await core.waitForIdle();
      const zeroDetail = core.getTaskDetail(zeroProp.taskId);
      assert.equal(zeroDetail.task.state, 'review_required');
      assert.equal(zeroDetail.runs[0]!.state, 'succeeded');
      assert.equal(zeroDetail.runs[0]!.result_tree_sha, null);
      assert.equal(zeroDetail.approvals.length, 0, 'Zero-change proposal must not create an empty approval');

      fake.setHarnessScript('zero-evidence-harness', {
        summary: 'Read-only inspection completed',
        steps: [],
      });
      core.harnesses.create({ id: 'zero-evidence-harness', adapterKind: 'fake', name: 'Zero Evidence', binOrUrl: 'fake' });
      const zeroEv = await core.submitTask({
        projectId: project.id,
        title: 'Read-only evidence check',
        description: 'Do not edit files',
        acceptanceKind: 'evidence-review',
        harnessId: 'zero-evidence-harness',
      }, 'zero-ev-1');
      await core.waitForIdle();
      core.acceptDelivery(zeroEv.taskId, zeroEv.runId, 'owner');
      await assert.rejects(
        () => core.applyRunToBranch(zeroEv.runId, { branchName: 'agentos/empty-should-fail' }),
        /zero file changes/i,
      );

      clock += 25 * 3_600_000;
      const gcRes = await core.worktrees.gc({ trigger: 'auto' });
      assert.ok(gcRes.removedCount >= 2, 'Auto-GC must reclaim completed Eval worktrees after retention TTL');
      // History & report remain 100% intact post-GC
      const postGcDiff = await core.getRunDiff(cell.runId);
      assert.ok(postGcDiff.diff.includes('v2-built'));
    } finally {
      await http.close();
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
