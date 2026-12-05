import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { promisify } from 'node:util';
import { DaemonManager, isPidAlive } from '../src/runtime/daemon.js';
import { readLogTail, redactLogSecrets, RotatingFileLogger } from '../src/runtime/log-rotator.js';
import { openStorage } from '../src/storage/database.js';

const execFileAsync = promisify(execFile);

describe('Windows Resident Daemon, Rotating File Logger, Autostart & Tray Script', () => {
  it('rotates logs in-process without Windows lock errors, bounds archive count, and redacts secrets', () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-log-rot-'));
    const logPath = join(root, 'logs', 'agentos.log');

    try {
      // Secret redaction assertions
      const redacted = redactLogSecrets(
        'URL http://127.0.0.1:8765/#access=AbCdEfGh12345678 Bearer tok_secret_987654321 sk-live-secret-abcdef123456 "app_secret":"mysecretvalue99"',
      );
      assert.equal(redacted.includes('AbCdEfGh12345678'), false);
      assert.equal(redacted.includes('tok_secret_987654321'), false);
      assert.equal(redacted.includes('sk-live-secret-abcdef123456'), false);
      assert.equal(redacted.includes('mysecretvalue99'), false);
      assert.ok(redacted.includes('[REDACTED]'));

      // Rotation assertions (maxBytes = 1024, maxFiles = 3)
      const logger = new RotatingFileLogger({ filePath: logPath, maxBytes: 1024, maxFiles: 3 });
      try {
        for (let i = 1; i <= 45; i += 1) {
          logger.writeLine('INFO', `line-${String(i).padStart(3, '0')} ${'x'.repeat(90)} #access=SecretTokenValue99999`);
        }
      } finally {
        logger.close();
      }

      assert.equal(existsSync(logPath), true, 'active log must exist');
      assert.equal(existsSync(`${logPath}.1`), true, '.1 archive must exist');
      assert.equal(existsSync(`${logPath}.2`), true, '.2 archive must exist');
      assert.equal(existsSync(`${logPath}.3`), true, '.3 archive must exist');
      assert.equal(existsSync(`${logPath}.4`), false, 'archives beyond maxFiles=3 must be pruned');

      // Verify zero raw token leaks in active or archived logs
      for (const p of [logPath, `${logPath}.1`, `${logPath}.2`, `${logPath}.3`]) {
        const content = readFileSync(p, 'utf8');
        assert.equal(content.includes('SecretTokenValue99999'), false, `Secret leaked in ${p}`);
      }

      // readLogTail seamlessly spans .1 and active log
      const tail = readLogTail(logPath, 15);
      assert.equal(tail.length, 15);
      assert.ok(tail[tail.length - 1]!.includes('line-045'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('starts detached background daemon, enforces auth on shutdown, supports idempotent start + graceful restart + graceful HTTP stop', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-daemon-e2e-'));
    const dataDir = join(root, 'data');
    const startupDir = join(root, 'startup');
    const daemon = new DaemonManager({
      dataDir,
      startupDir,
      toolsRoot: process.cwd(),
    });

    try {
      // 1. Start real detached background daemon on ephemeral port 0
      const started = await daemon.start({
        port: 0,
        allow: [root],
        noFeishu: true,
        logMaxBytes: 16 * 1024,
        logMaxFiles: 3,
      });
      assert.equal(started.alreadyRunning, false);
      assert.equal(started.status.running, true);
      assert.equal(started.status.healthy, true);
      assert.ok(started.status.state, 'daemon state must be populated');
      assert.ok(started.workbenchUrl?.includes('/#access='), 'workbench URL must include access token');

      const pid1 = started.status.state!.pid;
      const instance1 = started.status.state!.instanceId;
      const origin1 = started.status.state!.origin;
      const token1 = daemon.readToken()!;
      assert.equal(isPidAlive(pid1), true);
      assert.ok(token1.length >= 24);

      // 2. Security boundary: token MUST NOT appear in daemon-state.json OR logs/agentos.log!
      const rawState = readFileSync(daemon.statePath, 'utf8');
      assert.equal(rawState.includes(token1), false, 'daemon-state.json must never contain the access token');
      const logLines = daemon.readLogs(100).join('\n');
      assert.ok(logLines.includes('AgentOS daemon listening'), `Expected listening log, got:\n${logLines}`);
      assert.equal(logLines.includes(token1), false, 'agentos.log must never contain the access token');

      // 3. Unauthenticated POST /api/v1/system/shutdown MUST return 401 and leave daemon alive!
      const unauthShutdown = await fetch(`${origin1}/api/v1/system/shutdown`, { method: 'POST' });
      assert.equal(unauthShutdown.status, 401);
      assert.equal(isPidAlive(pid1), true);

      // 4. Second start is strictly idempotent (no duplicate daemon spawned)
      const secondStart = await daemon.start({ port: 0, noFeishu: true });
      assert.equal(secondStart.alreadyRunning, true);
      assert.equal(secondStart.status.state?.pid, pid1);
      assert.equal(secondStart.status.state?.instanceId, instance1);

      // 5. Graceful restart stops pid1 cleanly via HTTP and spawns a fresh worker pid2 + instance2
      const restarted = await daemon.restart({ port: 0, noFeishu: true });
      assert.equal(restarted.stop.method, 'graceful-http');
      assert.equal(restarted.stop.pid, pid1);
      assert.equal(restarted.start.alreadyRunning, false);
      assert.equal(restarted.start.status.running, true);
      const pid2 = restarted.start.status.state!.pid;
      const instance2 = restarted.start.status.state!.instanceId;
      // Windows can immediately recycle pid1 for pid2; verify pid1 exited when PIDs differ, and always verify instanceId changed
      if (pid2 !== pid1) {
        assert.equal(isPidAlive(pid1), false);
      }
      assert.notEqual(instance2, instance1);
      assert.equal(isPidAlive(pid2), true);

      // 6. Graceful HTTP stop cleanly terminates pid2, removes state/token, and releases SQLite exclusive lock!
      const stopped = await daemon.stop({ graceMs: 8_000 });
      assert.equal(stopped.stopped, true);
      assert.equal(stopped.wasRunning, true);
      assert.equal(stopped.method, 'graceful-http');
      assert.equal(isPidAlive(pid2), false);
      assert.equal(existsSync(daemon.statePath), false);
      assert.equal(existsSync(daemon.tokenPath), false);

      // Exclusive SQLite lock must now be immediately acquirable
      const storage = openStorage(dataDir);
      storage.close();
    } finally {
      await daemon.stop({ force: true, graceMs: 3_000 }).catch(() => {});
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('guards against PID reuse, auto-cleans dead state, manages windowless Startup VBS autostart, and validates tray PS1 syntax', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-daemon-guard-'));
    const dataDir = join(root, 'data');
    const startupDir = join(root, 'startup');
    const daemon = new DaemonManager({
      dataDir,
      startupDir,
      toolsRoot: process.cwd(),
    });

    try {
      // 1. Dead PID stale state is auto-cleaned by getStatus()
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(
        daemon.statePath,
        JSON.stringify({
          pid: 99999999,
          instanceId: 'dead-inst',
          origin: 'http://127.0.0.1:1',
          port: 1,
          startedAt: Date.now() - 10_000,
          dataDir,
          allowedRoots: [],
          envFile: null,
          feishuEnabled: false,
          logFile: daemon.logFile,
          nodeVersion: process.version,
          appVersion: '0.1.0',
        }),
        'utf8',
      );
      const stDead = await daemon.getStatus();
      assert.equal(stDead.running, false);
      assert.equal(stDead.staleCleaned, true);
      assert.equal(existsSync(daemon.statePath), false);

      // 2. Live unrelated PID (simulating PID reuse with mismatched instanceId) -> refuses stop without --force!
      writeFileSync(
        daemon.statePath,
        JSON.stringify({
          pid: process.pid,
          instanceId: 'reused-pid-instance',
          origin: 'http://127.0.0.1:1',
          port: 1,
          startedAt: Date.now(),
          dataDir,
          allowedRoots: [],
          envFile: null,
          feishuEnabled: false,
          logFile: daemon.logFile,
          nodeVersion: process.version,
          appVersion: '0.1.0',
        }),
        'utf8',
      );
      const stMismatch = await daemon.getStatus();
      assert.equal(stMismatch.running, false);
      assert.equal(stMismatch.stalePidMismatch, true);
      await assert.rejects(
        () => daemon.stop(),
        (err: unknown) => err instanceof Error && err.message.includes('possible PID reuse'),
      );
      rmSync(daemon.statePath, { force: true });

      // 3. Windows Startup folder windowless VBS autostart enable / status / disable (isolated in temp startupDir!)
      assert.equal(daemon.autostartStatus().enabled, false);
      const enabled = daemon.enableAutostart({ port: 8765, allow: [root], noFeishu: true });
      assert.equal(enabled.enabled, true);
      assert.equal(existsSync(enabled.launcherPath), true);
      const vbs = readFileSync(enabled.launcherPath, 'utf8');
      assert.ok(vbs.includes('CreateObject("WScript.Shell")'));
      assert.ok(vbs.includes('sh.Run cmd, 0, False'));
      assert.ok(vbs.includes('daemon start --data-dir'));
      assert.equal(vbs.includes('#access='), false);
      const savedCfg = daemon.readConfig();
      assert.equal(savedCfg?.port, 8765);
      assert.deepEqual(savedCfg?.allow, [root]);

      const disabled = daemon.disableAutostart();
      assert.equal(disabled.enabled, false);
      assert.equal(existsSync(disabled.launcherPath), false);

      // 4. Verify scripts/agentos-tray.ps1 has 0 syntax errors under Windows PowerShell 5.1 AST parser
      if (process.platform === 'win32') {
        const trayPath = resolve(process.cwd(), 'scripts', 'agentos-tray.ps1');
        assert.equal(existsSync(trayPath), true);
        const { stdout } = await execFileAsync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `$errors = $null; [void][System.Management.Automation.Language.Parser]::ParseFile($env:TRAY_PS1, [ref]$null, [ref]$errors); if ($errors.Count -gt 0) { $errors | ForEach-Object { $_.Message }; exit 1 }; Write-Output 'PS1_AST_OK'`,
          ],
          {
            windowsHide: true,
            env: { ...process.env, TRAY_PS1: trayPath },
          },
        );
        assert.ok(stdout.includes('PS1_AST_OK'), `Tray PS1 AST parse failed: ${stdout}`);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
