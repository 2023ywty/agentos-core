import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { config as loadEnv } from 'dotenv';
import { startServer } from '../api/server.js';
import type { FeishuReceiveIdType } from '../channels/feishu/client.js';
import { FeishuChannelService } from '../channels/feishu/service.js';
import { ControlPlane } from '../core/control-plane.js';
import { initDomesticPresets } from '../core/presets.js';
import type { AcceptanceKind, AdapterKind, GoalBlueprintNodeInput, GoalBudgetEnvelope } from '../domain/types.js';
import { AcpAdapter } from '../runtime/acp-adapter.js';
import { RuntimeAdapterRegistry } from '../runtime/adapter.js';
import { DaemonManager } from '../runtime/daemon.js';
import { FakeDeterministicAdapter } from '../runtime/fake-adapter.js';
import { RotatingFileLogger } from '../runtime/log-rotator.js';
import { ProposalAdapter } from '../runtime/proposal-adapter.js';
import { openStorage } from '../storage/database.js';
import { detectDaemonProxyState } from './daemon-client.js';
import { dispatchViaDaemon, parseWorktreeConfigPatch } from './daemon-proxy.js';

function createDefaultRegistry(): RuntimeAdapterRegistry {
  const registry = new RuntimeAdapterRegistry();
  registry.register(new AcpAdapter());
  registry.register(new ProposalAdapter());
  registry.register(new FakeDeterministicAdapter());
  return registry;
}

function defaultDataDir(): string {
  return join(homedir(), '.local', 'share', 'agentos-core');
}

function printHelp(): void {
  console.log([
    'agentos-core CLI (v2.0.0)',
    '',
    'Commands:',
    '  serve [--allow <root> ...] [--data-dir <dir>] [--port 8765] [--max-concurrent-runs 3] [--env-file .env] [--wsl <distro>] [--no-feishu]',
    '  daemon start [--allow <root> ...] [--port 8765] [--max-concurrent-runs 3] [--env-file .env] [--wsl <distro>] [--no-feishu] [--open] [--tray] [--data-dir <dir>]',
    '  daemon stop [--force] [--data-dir <dir>]',
    '  daemon restart [--allow <root> ...] [--port 8765] [--env-file .env] [--wsl <distro>] [--no-feishu] [--force] [--data-dir <dir>]',
    '  daemon status [--data-dir <dir>]',
    '  daemon logs [--lines 100] [--follow] [--data-dir <dir>]',
    '  daemon url [--data-dir <dir>]',
    '  daemon open [--data-dir <dir>]',
    '  daemon tray [--data-dir <dir>]',
    '  daemon autostart [status|enable|disable] [--allow <root> ...] [--port 8765] [--env-file .env] [--no-feishu] [--data-dir <dir>]',
    '  status [--data-dir <dir>]',
    '  init-presets [--force] [--probe] [--only id1,id2] [--data-dir <dir>] [--env-file .env]',
    '  feishu status [--env-file .env] [--data-dir <dir>]',
    '  feishu bind <receiveId> [--id-type chat_id|open_id] [--owner <openId>] [--test] [--env-file .env] [--data-dir <dir>]',
    '  project add <absPath> [--allow <root> ...] [--name <name>] [--data-dir <dir>]',
    '  project truth-get <projectId> [--data-dir <dir>]',
    '  project truth-set <projectId> --version <v> --file <profile.json|-> [--data-dir <dir>]',
    '  harness add --id <id> --kind <acp|proposal|fake> --name <name> --bin <binOrUrl> [--args a,b] [--env-refs KEY]',
    '  harness probe <harnessId> [--timeout <ms>] [--data-dir <dir>] [--env-file .env]',
    '  agent add --project <id> --name <name> --harness <id> [--instructions <text>]',
    '  task submit --project <id> --title <t> --desc <d> [--harness <id>] [--agent <id>] [--paths a,b] [--acceptance-kind byte-review|evidence-review]',
    '  task accept-green [--project <id>] [--feedback <tag>] [--data-dir <dir>]',
    '  digest [--project <id>] [--data-dir <dir>]',
    '  approval list [--data-dir <dir>]',
    '  approval decide <id> <digest> <approve|reject> [--feedback <tag>]',
    '  run diff <runId> [--data-dir <dir>]',
    '  run patch <runId> [--out <file>] [--data-dir <dir>]',
    '  run apply-branch <runId> [--branch <name>] [--auto-accept] [--data-dir <dir>]',
    '  run verify <runId> [--data-dir <dir>]',
    '  backup [list|create|verify <id>|restore <id> [--out <dir>]] [--data-dir <dir>]',
    '  eval suite-create --project <id> --name <name> --file <cases.json> [--data-dir <dir>]',
    '  eval run <suiteId> --variants h1,h2 [--repeat 1..5] [--split all|development|validation] [--max-slots 1|2] [--wait] [--data-dir <dir>]',
    '  eval compare --baseline <batchId> --candidate <batchId> [--data-dir <dir>]',
    '  eval report <batchId> [--data-dir <dir>]',
    '  eval cancel <batchId> [--data-dir <dir>]',
    '  policy list [--project <id>] [--state <state>] [--priority P1|P2|P3|P4] [--data-dir <dir>]',
    '  policy draft --project <id> [--mode ai|manual] [--run <id>] [--task <id>] [--harness <id>] [--file <rule.json>] [--data-dir <dir>]',
    '  policy counterfactual <ruleId> [--run <id>] [--data-dir <dir>]',
    '  policy activate <ruleId> --sha <64hex> [--receipt <file.json> | --waiver-reason <text>] [--actor <name>] [--data-dir <dir>]',
    '  policy rollback <ruleId> --reason <text> [--restore-previous] [--actor <name>] [--data-dir <dir>]',
    '  policy retire <ruleId> --reason <text> [--actor <name>] [--data-dir <dir>]',
    '  goal list [--project <id>] [--data-dir <dir>]',
    '  goal create --project <id> --title <t> --desc <d> [--harness <plannerId>] [--file <blueprint.json|->] [--max-slots <n>] [--data-dir <dir>]',
    '  goal plan <goalId> [--harness <id>] [--feedback <text>] [--data-dir <dir>]',
    '  goal approve <goalId> --version <v> [--wait] [--data-dir <dir>]',
    '  goal status <goalId> [--data-dir <dir>]',
    '  goal confirm <goalId> <nodeId> [--desc <artifactText>] [--feedback <tag>] [--data-dir <dir>]',
    '  goal resume <goalId> <nodeId> [--desc <instruction>] [--data-dir <dir>]',
    '  goal diff <goalId> [--data-dir <dir>]',
    '  goal patch <goalId> [--out <file>] [--data-dir <dir>]',
    '  goal apply-branch <goalId> [--branch <name>] [--data-dir <dir>]',
    '  goal reduce <goalId> [--resolver <id>] [--exclude <k1,k2>] [--include <k1,k2>] [--desc <note>] [--data-dir <dir>]',
    '  goal fix-truth <goalId> [--harness <id>] [--desc <note>] [--data-dir <dir>]',
    '  goal verify <goalId> [--data-dir <dir>]',
    '  goal accept <goalId> [--data-dir <dir>]',
    '  goal stop <goalId> [--data-dir <dir>]',
    '  worktree status [--data-dir <dir>]',
    '  worktree gc [--dry-run] [--all] [--include-review] [--data-dir <dir>]',
    '  worktree config [--auto on|off] [--retention-hours <h>] [--interval-minutes <m>] [--orphan-cooldown <m>] [--warn-disk-mb <mb>] [--data-dir <dir>]',
    '  sandbox status [--wsl <distro>] [--data-dir <dir>]',
    '  sandbox gc [--dry-run] [--wsl <distro>] [--data-dir <dir>]',
    '  sandbox build [--image all|dsh|verifier] [--wsl <distro>] [--registry <url>] [--apt-mirror <host>] [--dsh-version <ver>] [--node-image <img>]',
    '',
    'Daemon Proxy Flags (all business commands):',
    '  Auto-forwards to running daemon when verified healthy on loopback (no SQLite lock conflict).',
    '  --local            Force direct local SQLite access (skip daemon auto-proxy)',
    '  --require-daemon   Fail fast if no verified daemon is running for --data-dir',
  ].join('\n'));
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      'data-dir': { type: 'string' },
      'env-file': { type: 'string' },
      allow: { type: 'string', multiple: true },
      port: { type: 'string' },
      'max-concurrent-runs': { type: 'string' },
      id: { type: 'string' },
      kind: { type: 'string' },
      name: { type: 'string' },
      bin: { type: 'string' },
      args: { type: 'string' },
      'env-refs': { type: 'string' },
      project: { type: 'string' },
      harness: { type: 'string' },
      agent: { type: 'string' },
      instructions: { type: 'string' },
      title: { type: 'string' },
      desc: { type: 'string' },
      paths: { type: 'string' },
      'acceptance-kind': { type: 'string' },
      feedback: { type: 'string' },
      out: { type: 'string' },
      branch: { type: 'string' },
      'auto-accept': { type: 'boolean' },
      'no-feishu': { type: 'boolean' },
      'id-type': { type: 'string' },
      owner: { type: 'string' },
      test: { type: 'boolean' },
      force: { type: 'boolean' },
      probe: { type: 'boolean' },
      only: { type: 'string' },
      timeout: { type: 'string' },
      file: { type: 'string' },
      variants: { type: 'string' },
      'max-slots': { type: 'string' },
      wait: { type: 'boolean' },
      'daemon-worker': { type: 'boolean' },
      'instance-id': { type: 'string' },
      lines: { type: 'string' },
      follow: { type: 'boolean' },
      open: { type: 'boolean' },
      tray: { type: 'boolean' },
      'startup-dir': { type: 'string' },
      local: { type: 'boolean' },
      'require-daemon': { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      all: { type: 'boolean' },
      'include-review': { type: 'boolean' },
      auto: { type: 'string' },
      'retention-hours': { type: 'string' },
      'interval-minutes': { type: 'string' },
      'orphan-cooldown': { type: 'string' },
      'warn-disk-mb': { type: 'string' },
      version: { type: 'string' },
      resolver: { type: 'string' },
      exclude: { type: 'string' },
      include: { type: 'string' },
      wsl: { type: 'string' },
      image: { type: 'string' },
      registry: { type: 'string' },
      'dsh-version': { type: 'string' },
      'node-image': { type: 'string' },
      'apt-mirror': { type: 'string' },
      repeat: { type: 'string' },
      split: { type: 'string' },
      baseline: { type: 'string' },
      candidate: { type: 'string' },
      state: { type: 'string' },
      priority: { type: 'string' },
      mode: { type: 'string' },
      run: { type: 'string' },
      task: { type: 'string' },
      goal: { type: 'string' },
      node: { type: 'string' },
      sha: { type: 'string' },
      receipt: { type: 'string' },
      'waiver-reason': { type: 'string' },
      reason: { type: 'string' },
      category: { type: 'string' },
      rationale: { type: 'string' },
      'restore-previous': { type: 'boolean' },
      actor: { type: 'string' },
    },
  });

  const cmd = positionals[0];
  const sub = positionals[1];

  if (values.help && cmd === 'worktree' && sub === 'gc') {
    console.log('Usage: worktree gc [--dry-run] [--all] [--include-review] [--data-dir <dir>]');
    return;
  }
  if (values.help && cmd === 'sandbox' && sub === 'gc') {
    console.log('Usage: sandbox gc [--dry-run] [--all] [--wsl <distro>] [--data-dir <dir>]');
    return;
  }
  if (values.help || positionals.length === 0) {
    printHelp();
    return;
  }

  const dataDir = values['data-dir'] ?? defaultDataDir();
  const allowedRoots = values.allow ?? [];

  // Handle `daemon` management commands BEFORE opening SQLite so CLI never contends with the daemon's exclusive lock!
  if (cmd === 'daemon') {
    const daemon = new DaemonManager({
      dataDir,
      toolsRoot: process.cwd(),
      startupDir: values['startup-dir'],
    });

    const configOverrides = {
      ...(values.port !== undefined ? { port: Number(values.port) } : {}),
      ...(allowedRoots.length > 0 ? { allow: allowedRoots } : {}),
      ...(values['max-concurrent-runs'] !== undefined ? { maxConcurrentRuns: Number(values['max-concurrent-runs']) } : {}),
      ...(values['env-file'] ? { envFile: resolve(values['env-file']) } : {}),
      ...(values['no-feishu'] !== undefined ? { noFeishu: Boolean(values['no-feishu']) } : {}),
      ...(values.wsl !== undefined ? { wslDistro: values.wsl.trim() } : {}),
    };

    if (sub === 'start') {
      const res = await daemon.start(configOverrides);
      console.log(JSON.stringify({
        alreadyRunning: res.alreadyRunning,
        pid: res.status.state?.pid ?? null,
        origin: res.status.state?.origin ?? null,
        logFile: res.status.logFile,
        feishuEnabled: res.status.state?.feishuEnabled ?? false,
        overview: res.status.overview,
      }, null, 2));
      if (res.workbenchUrl) {
        console.log(`AgentOS Workbench: ${res.workbenchUrl}`);
      }
      if (values.open) {
        await daemon.openWorkbench();
      }
      if (values.tray) {
        const trayRes = daemon.launchTray();
        console.log(`Windows System Tray launched (pid=${trayRes.pid ?? 'detached'})`);
      }
      return;
    }

    if (sub === 'stop') {
      const res = await daemon.stop({ force: Boolean(values.force) });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (sub === 'restart') {
      const res = await daemon.restart({ ...configOverrides, force: Boolean(values.force) });
      console.log(JSON.stringify({
        stop: res.stop,
        pid: res.start.status.state?.pid ?? null,
        origin: res.start.status.state?.origin ?? null,
        logFile: res.start.status.logFile,
        overview: res.start.status.overview,
      }, null, 2));
      if (res.start.workbenchUrl) {
        console.log(`AgentOS Workbench: ${res.start.workbenchUrl}`);
      }
      return;
    }

    if (sub === 'status' || !sub) {
      const st = await daemon.getStatus({ includeOverview: true });
      console.log(JSON.stringify(st, null, 2));
      if (!st.running) process.exitCode = 1;
      return;
    }

    if (sub === 'url') {
      const res = await daemon.getWorkbenchUrl();
      console.log(res.url);
      return;
    }

    if (sub === 'open') {
      const res = await daemon.openWorkbench();
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (sub === 'tray') {
      const res = daemon.launchTray();
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (sub === 'autostart') {
      const action = positionals[2] ?? 'status';
      if (action === 'enable') {
        console.log(JSON.stringify(daemon.enableAutostart(configOverrides), null, 2));
        return;
      }
      if (action === 'disable') {
        console.log(JSON.stringify(daemon.disableAutostart(), null, 2));
        return;
      }
      if (action === 'status') {
        console.log(JSON.stringify(daemon.autostartStatus(), null, 2));
        return;
      }
      throw new Error('Usage: daemon autostart [status|enable|disable]');
    }

    if (sub === 'logs') {
      const lineCount = values.lines !== undefined ? Number(values.lines) : 100;
      const tail = daemon.readLogs(lineCount);
      if (tail.length > 0) {
        console.log(tail.join('\n'));
      } else {
        console.log(`(no log lines yet at ${daemon.logFile})`);
      }
      if (!values.follow) return;

      let offset = existsSync(daemon.logFile) ? statSync(daemon.logFile).size : 0;
      const poll = setInterval(() => {
        try {
          if (!existsSync(daemon.logFile)) {
            offset = 0;
            return;
          }
          const size = statSync(daemon.logFile).size;
          if (size < offset) offset = 0; // Rotated
          if (size > offset) {
            const len = size - offset;
            const buf = Buffer.alloc(len);
            const fd = openSync(daemon.logFile, 'r');
            try {
              const read = readSync(fd, buf, 0, len, offset);
              if (read > 0) {
                process.stdout.write(buf.subarray(0, read).toString('utf8'));
                offset += read;
              }
            } finally {
              closeSync(fd);
            }
          }
        } catch {
          // Ignore transient rotation read race
        }
      }, 400);
      await new Promise<void>((resolveWait) => {
        const finish = () => {
          clearInterval(poll);
          resolveWait();
        };
        process.once('SIGINT', finish);
        process.once('SIGTERM', finish);
      });
      return;
    }

    throw new Error(`Unknown daemon subcommand: ${sub}`);
  }

  // Auto-proxy business commands to a verified running daemon BEFORE opening SQLite (tri-state: ready / unready / not_running)
  if (cmd !== 'serve') {
    if (values.local && values['require-daemon']) {
      throw new Error('Cannot combine --local and --require-daemon');
    }
    if (!values.local) {
      const detection = await detectDaemonProxyState(dataDir);
      if (detection.status === 'ready') {
        const handled = await dispatchViaDaemon(detection.client, positionals, values);
        if (handled) return;
      } else if (detection.status === 'unready') {
        throw new Error(
          `AgentOS daemon (pid=${detection.state.pid}, origin=${detection.state.origin}) is running but not ready (${detection.reason}). Wait a moment and retry, inspect "daemon status" / "daemon logs", or pass --local to force direct SQLite access.`,
        );
      } else if (values['require-daemon']) {
        throw new Error(`No verified healthy AgentOS daemon is running for ${dataDir} (${detection.reason}). Run "daemon start" first or omit --require-daemon.`);
      }
    }
  }

  const isDaemonWorker = cmd === 'serve' && Boolean(values['daemon-worker']);
  const daemonManager = isDaemonWorker ? new DaemonManager({ dataDir, toolsRoot: process.cwd() }) : null;
  let daemonLogger: RotatingFileLogger | null = null;
  let restoreStreams: (() => void) | null = null;

  if (isDaemonWorker && daemonManager) {
    const maxBytes = process.env.AGENTOS_LOG_MAX_BYTES ? Number(process.env.AGENTOS_LOG_MAX_BYTES) : undefined;
    const maxFiles = process.env.AGENTOS_LOG_MAX_FILES ? Number(process.env.AGENTOS_LOG_MAX_FILES) : undefined;
    daemonLogger = new RotatingFileLogger({
      filePath: daemonManager.logFile,
      maxBytes: maxBytes && Number.isFinite(maxBytes) ? maxBytes : undefined,
      maxFiles: maxFiles && Number.isFinite(maxFiles) ? maxFiles : undefined,
    });
    restoreStreams = daemonLogger.captureProcessStreams();
    process.on('uncaughtException', (err) => {
      daemonLogger?.writeLine('ERR', `Uncaught exception: ${err.stack ?? err.message}`);
    });
    process.on('unhandledRejection', (reason) => {
      daemonLogger?.writeLine('ERR', `Unhandled rejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}`);
    });
  }

  let resolvedEnvFile: string | null = null;
  if (values['env-file']) {
    resolvedEnvFile = resolve(values['env-file']);
    const res = loadEnv({ path: resolvedEnvFile, quiet: true });
    if (res.error) throw res.error;
  } else {
    const defaultEnv = join(process.cwd(), '.env');
    if (existsSync(defaultEnv)) {
      resolvedEnvFile = defaultEnv;
      loadEnv({ path: defaultEnv, quiet: true });
    }
  }

  let storage: ReturnType<typeof openStorage>;
  let core: ControlPlane;
  try {
    storage = openStorage(dataDir);
    core = new ControlPlane(storage, createDefaultRegistry(), {
      allowedRoots,
      maxConcurrentRuns: values['max-concurrent-runs'] ? Number(values['max-concurrent-runs']) : 3,
      autoStartTimer: cmd === 'serve',
      ...(values.wsl !== undefined ? { dockerWslDistro: values.wsl } : {}),
    });
  } catch (err) {
    if (daemonLogger) {
      daemonLogger.writeLine('ERR', `Startup failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      restoreStreams?.();
      daemonLogger.close();
    }
    throw err;
  }

  const createFeishuFromEnv = (enableLongConn: boolean): FeishuChannelService | undefined => {
    if (values['no-feishu']) return undefined;
    const appId = process.env.FEISHU_APP_ID?.trim();
    const appSecret = process.env.FEISHU_APP_SECRET?.trim();
    if (!appId || !appSecret) return undefined;
    return new FeishuChannelService(core, {
      appId,
      appSecret,
      verificationToken: process.env.FEISHU_VERIFICATION_TOKEN?.trim() || undefined,
      encryptKey: process.env.FEISHU_ENCRYPT_KEY?.trim() || undefined,
      allowedOpenIds: (process.env.FEISHU_ALLOWED_OPEN_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
      defaultReceiveId: process.env.FEISHU_RECEIVE_ID?.trim() || undefined,
      defaultReceiveIdType: (process.env.FEISHU_RECEIVE_ID_TYPE?.trim() as FeishuReceiveIdType | undefined) || undefined,
      enableLongConn,
    });
  };

  if (cmd === 'serve') {
    const port = values.port !== undefined ? Number(values.port) : 8765;
    let feishu: FeishuChannelService | undefined;
    let handle: Awaited<ReturnType<typeof startServer>> | undefined;
    let closing = false;

    const shutdown = async (reason = 'signal') => {
      if (closing) return;
      closing = true;
      if (isDaemonWorker) {
        console.log(`Shutting down AgentOS daemon (reason=${reason})...`);
      }
      try {
        feishu?.stop();
        if (handle) await handle.close();
        await core.shutdown();
        storage.close();
      } finally {
        if (daemonManager && handle) {
          daemonManager.cleanupRuntimeFiles(handle.instanceId);
        }
        restoreStreams?.();
        daemonLogger?.close();
        if (isDaemonWorker) {
          process.exit(0);
        }
      }
    };

    try {
      feishu = createFeishuFromEnv(true);
      if (feishu) {
        await feishu.start();
      }
      handle = await startServer(core, {
        port,
        feishu,
        instanceId: values['instance-id'],
        onShutdownRequested: () => shutdown('http_shutdown'),
      });
    } catch (err) {
      if (daemonLogger) {
        daemonLogger.writeLine('ERR', `Server startup failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
      }
      feishu?.stop();
      await core.shutdown();
      storage.close();
      restoreStreams?.();
      daemonLogger?.close();
      throw err;
    }

    if (isDaemonWorker && daemonManager) {
      const actualPort = Number(new URL(handle.origin).port) || port;
      daemonManager.writeRuntimeFiles(
        {
          pid: process.pid,
          instanceId: handle.instanceId,
          origin: handle.origin,
          port: actualPort,
          startedAt: Date.now(),
          dataDir: storage.directory,
          allowedRoots,
          envFile: resolvedEnvFile,
          feishuEnabled: Boolean(feishu),
          logFile: daemonManager.logFile,
          nodeVersion: process.version,
          appVersion: '2.0.0',
        },
        handle.token,
      );
      // Token is intentionally NEVER logged to disk (stored solely in daemon.token)
      console.log(`AgentOS daemon listening at ${handle.origin} (pid=${process.pid}, instance=${handle.instanceId.slice(0, 8)}, dataDir=${storage.directory})`);
    } else {
      console.log(`AgentOS Workbench: ${handle.origin}/#access=${handle.token}`);
      console.log(`Access Token: ${handle.token}`);
      console.log(`Data Dir: ${storage.directory}`);
    }

    if (feishu) {
      const st = feishu.getStatus();
      console.log(`Feishu Channel: ${st.bot?.appName ?? 'configured'} | LongConn=${st.longConn.state} | Target=${st.target ? `${st.target.receiveIdType}:${st.target.receiveId}` : 'unbound (send /bind to bot)'}`);
    }
    process.once('SIGINT', () => { void shutdown('SIGINT'); });
    process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
    return;
  }

  try {
    if (cmd === 'init-presets') {
      const onlyIds = values.only ? values.only.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
      const result = await initDomesticPresets(core, {
        toolsRoot: process.cwd(),
        forceUpdate: Boolean(values.force),
        runProbes: Boolean(values.probe),
        onlyIds,
        timeoutMs: values.timeout ? Number(values.timeout) : undefined,
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    if (cmd === 'feishu' && sub === 'status') {
      const feishu = createFeishuFromEnv(false);
      if (!feishu) throw new Error('FEISHU_APP_ID / FEISHU_APP_SECRET not configured');
      const bot = await feishu.client.getBotInfo();
      const chats = await feishu.listChats();
      console.log(JSON.stringify({ ...feishu.getStatus(), bot, chats }, null, 2));
      return;
    }

    if (cmd === 'feishu' && sub === 'bind') {
      const receiveId = positionals[2];
      if (!receiveId) throw new Error('Usage: feishu bind <receiveId> [--id-type chat_id|open_id] [--owner <openId>] [--test]');
      const feishu = createFeishuFromEnv(false);
      if (!feishu) throw new Error('FEISHU_APP_ID / FEISHU_APP_SECRET not configured');
      const receiveIdType = (values['id-type'] as FeishuReceiveIdType | undefined)
        ?? (receiveId.startsWith('ou_') ? 'open_id' : 'chat_id');
      const target = feishu.setTarget({ receiveId, receiveIdType, ownerOpenId: values.owner });
      const testRes = values.test ? await feishu.sendTestNotification() : undefined;
      const flushed = await feishu.flushOutbox();
      console.log(JSON.stringify({ target, testRes, flushed }, null, 2));
      return;
    }
    if (cmd === 'status') {
      console.log(JSON.stringify({
        dataDir: storage.directory,
        projects: core.projects.list(),
        harnesses: core.harnesses.list(),
        agents: core.agents.list(),
        pendingApprovals: core.listPendingTodos(),
      }, null, 2));
      return;
    }

    if (cmd === 'project' && sub === 'add') {
      const target = positionals[2];
      if (!target) throw new Error('Usage: project add <absPath> --allow <root>');
      const project = await core.registerProject(target, values.name);
      console.log(JSON.stringify(project, null, 2));
      return;
    }

    if (cmd === 'harness' && sub === 'add') {
      if (!values.kind || !values.name || !values.bin) {
        throw new Error('Usage: harness add --kind <acp|proposal|fake> --name <name> --bin <binOrUrl>');
      }
      const harness = core.harnesses.create({
        id: values.id,
        adapterKind: values.kind as AdapterKind,
        name: values.name,
        binOrUrl: values.bin,
        args: values.args ? values.args.split(',').filter(Boolean) : [],
        envRefs: values['env-refs'] ? values['env-refs'].split(',').filter(Boolean) : [],
      });
      console.log(JSON.stringify(harness, null, 2));
      return;
    }

    if (cmd === 'harness' && sub === 'probe') {
      const harnessId = positionals[2];
      if (!harnessId) throw new Error('Usage: harness probe <harnessId> [--timeout <ms>]');
      const result = await core.probeHarnessCapabilities(harnessId, {
        timeoutMs: values.timeout ? Number(values.timeout) : undefined,
      });
      console.log(JSON.stringify(result, null, 2));
      if (!result.report.ok) process.exitCode = 1;
      return;
    }

    if (cmd === 'agent' && sub === 'add') {
      if (!values.project || !values.name || !values.harness) {
        throw new Error('Usage: agent add --project <id> --name <name> --harness <id>');
      }
      const agent = core.agents.create({
        projectId: values.project,
        name: values.name,
        defaultHarnessId: values.harness,
        instructions: values.instructions ?? '',
      });
      console.log(JSON.stringify(agent, null, 2));
      return;
    }

    if (cmd === 'task' && sub === 'submit') {
      if (!values.project || !values.title || !values.desc) {
        throw new Error('Usage: task submit --project <id> --title <t> --desc <d>');
      }
      const res = await core.submitTask({
        projectId: values.project,
        title: values.title,
        description: values.desc,
        harnessId: values.harness,
        agentId: values.agent,
        paths: values.paths ? values.paths.split(',').filter(Boolean) : undefined,
        acceptanceKind: values['acceptance-kind'] as AcceptanceKind | undefined,
      }, `cli-${randomUUID()}`);
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (cmd === 'approval' && sub === 'list') {
      console.log(JSON.stringify(core.listPendingTodos(), null, 2));
      return;
    }

    if (cmd === 'approval' && sub === 'decide') {
      const [id, digest, decision] = [positionals[2], positionals[3], positionals[4]];
      if (!id || !digest || (decision !== 'approve' && decision !== 'reject')) {
        throw new Error('Usage: approval decide <id> <digest> <approve|reject>');
      }
      const row = core.decideApproval(id, digest, decision, 'cli-owner', values.feedback);
      console.log(JSON.stringify(row, null, 2));
      return;
    }

    if (cmd === 'run' && sub === 'diff') {
      const runId = positionals[2];
      if (!runId) throw new Error('Usage: run diff <runId>');
      console.log(JSON.stringify(await core.getRunDiff(runId), null, 2));
      return;
    }

    if (cmd === 'run' && sub === 'patch') {
      const runId = positionals[2];
      if (!runId) throw new Error('Usage: run patch <runId> [--out <file>]');
      const exported = await core.exportRunPatch(runId);
      if (values.out) {
        writeFileSync(values.out, exported.patch, 'utf8');
        console.log(JSON.stringify({ written: values.out, runBase: exported.runBase, treeSha: exported.treeSha, changedFiles: exported.changedFiles }, null, 2));
      } else {
        process.stdout.write(exported.patch);
      }
      return;
    }

    if (cmd === 'run' && sub === 'apply-branch') {
      const runId = positionals[2];
      if (!runId) throw new Error('Usage: run apply-branch <runId> [--branch <name>] [--auto-accept]');
      const applied = await core.applyRunToBranch(runId, {
        branchName: values.branch,
        autoAccept: Boolean(values['auto-accept']),
      });
      console.log(JSON.stringify(applied, null, 2));
      return;
    }

    if (cmd === 'eval' && sub === 'suite-create') {
      if (!values.project || !values.name || !values.file) {
        throw new Error('Usage: eval suite-create --project <id> --name <name> --file <cases.json>');
      }
      const rawSuiteJson = values.file === '-' ? readFileSync(0, 'utf8') : readFileSync(values.file, 'utf8');
      const parsed = JSON.parse(rawSuiteJson.replace(/^\uFEFF/, '')) as { description?: string; cases: unknown[] } | unknown[];
      const cases = Array.isArray(parsed) ? parsed : parsed.cases;
      const description = Array.isArray(parsed) ? '' : (parsed.description ?? '');
      const created = core.evals.createSuite({
        projectId: values.project,
        name: values.name,
        description,
        cases: cases as Parameters<typeof core.evals.createSuite>[0]['cases'],
      });
      console.log(JSON.stringify(created, null, 2));
      return;
    }

    if (cmd === 'eval' && sub === 'run') {
      const suiteId = positionals[2];
      if (!suiteId || !values.variants) {
        throw new Error('Usage: eval run <suiteId> --variants h1,h2 [--max-slots 1|2] [--wait]');
      }
      const variants = values.variants
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((harnessId) => ({ label: harnessId, harnessId }));
      const started = await core.evals.runBatch(suiteId, {
        variants,
        maxSlots: values['max-slots'] ? Number(values['max-slots']) : 1,
        repeatCount: values.repeat ? Number(values.repeat) : 1,
        splitFilter: (values.split as 'all' | 'development' | 'validation' | undefined) ?? 'all',
        createdBy: 'cli-owner',
      });
      if (values.wait) {
        await core.waitForIdle(180_000);
        const report = await core.evals.getBatchReport(started.batch.id);
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(JSON.stringify(started, null, 2));
      }
      return;
    }

    if (cmd === 'eval' && sub === 'compare') {
      const baseline = values.baseline ?? positionals[2];
      const candidate = values.candidate ?? positionals[3];
      if (!baseline || !candidate) {
        throw new Error('Usage: eval compare --baseline <batchId> --candidate <batchId>');
      }
      console.log(JSON.stringify(await core.evals.compareBatches(baseline, candidate), null, 2));
      return;
    }

    if (cmd === 'eval' && sub === 'report') {
      const batchId = positionals[2];
      if (!batchId) throw new Error('Usage: eval report <batchId>');
      console.log(JSON.stringify(await core.evals.getBatchReport(batchId), null, 2));
      return;
    }

    if (cmd === 'eval' && sub === 'cancel') {
      const batchId = positionals[2];
      if (!batchId) throw new Error('Usage: eval cancel <batchId>');
      console.log(JSON.stringify(core.evals.cancelBatch(batchId, 'cli-owner'), null, 2));
      return;
    }

    if (cmd === 'worktree' && (sub === 'status' || !sub)) {
      console.log(JSON.stringify(core.worktrees.inspect(), null, 2));
      return;
    }

    if (cmd === 'worktree' && sub === 'gc') {
      const result = await core.worktrees.gc({
        dryRun: Boolean(values['dry-run']),
        includeRetentionWindow: Boolean(values.all),
        includeReviewRequired: Boolean(values['include-review']),
        trigger: 'manual',
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    if (cmd === 'worktree' && sub === 'config') {
      const patch = parseWorktreeConfigPatch(values);
      const config = Object.keys(patch).length > 0
        ? core.worktrees.updateConfig(patch)
        : core.worktrees.getConfig();
      console.log(JSON.stringify({ config }, null, 2));
      return;
    }

    if (cmd === 'project' && sub === 'truth-get') {
      const projectId = positionals[2];
      if (!projectId) throw new Error('Usage: project truth-get <projectId>');
      console.log(JSON.stringify(core.getProjectTruthProfile(projectId), null, 2));
      return;
    }

    if (cmd === 'project' && sub === 'truth-set') {
      const projectId = positionals[2];
      if (!projectId || !values.version || !values.file) {
        throw new Error('Usage: project truth-set <projectId> --version <v> --file <profile.json|->');
      }
      const raw = values.file === '-' ? readFileSync(0, 'utf8') : readFileSync(values.file, 'utf8');
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as Record<string, unknown>;
      console.log(JSON.stringify(core.updateProjectTruthProfile(projectId, Number(values.version), parsed), null, 2));
      return;
    }

    if (cmd === 'run' && sub === 'verify') {
      const runId = positionals[2];
      if (!runId) throw new Error('Usage: run verify <runId>');
      console.log(JSON.stringify({ verdict: await core.verifyRunTruth(runId) }, null, 2));
      return;
    }

    if (cmd === 'digest') {
      console.log(JSON.stringify(core.buildAttentionDigest(values.project), null, 2));
      return;
    }

    if (cmd === 'task' && sub === 'accept-green') {
      console.log(JSON.stringify(core.batchAcceptGreen({
        projectId: values.project,
        decidedBy: 'cli-owner',
        feedbackTag: values.feedback,
      }), null, 2));
      return;
    }

    if (cmd === 'task' && sub === 'accept') {
      const taskId = positionals[2];
      const runId = values.run;
      if (!taskId || !runId) {
        throw new Error('Usage: task accept <taskId> --run <runId> [--category <cat>] [--rationale <text>] [--feedback <tag>]');
      }
      const adjudication = (values.category || values.rationale || values.feedback)
        ? {
            category: (values.category ?? 'accepted_risk') as 'process_violation' | 'business_defect' | 'accepted_risk',
            rationale: values.rationale ?? values.feedback ?? 'Accepted via CLI',
            feedbackTag: values.feedback,
          }
        : undefined;
      console.log(JSON.stringify(core.acceptDelivery(taskId, runId, 'cli-owner', values.feedback, adjudication ? { adjudication } : undefined), null, 2));
      return;
    }

    if (cmd === 'backup' && (sub === 'list' || !sub)) {
      console.log(JSON.stringify(core.backups.list(), null, 2));
      return;
    }

    if (cmd === 'backup' && sub === 'create') {
      console.log(JSON.stringify(core.backups.create(core.storage.db), null, 2));
      return;
    }

    if (cmd === 'backup' && sub === 'verify') {
      const id = positionals[2];
      if (!id) throw new Error('Usage: backup verify <snapshotId>');
      const res = core.backups.verify(id);
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
      return;
    }

    if (cmd === 'backup' && sub === 'restore') {
      const id = positionals[2];
      if (!id) throw new Error('Usage: backup restore <snapshotId> [--out <dir>]');
      console.log(JSON.stringify(core.backups.restore(id, values.out), null, 2));
      return;
    }

    if (cmd === 'goal' && (sub === 'list' || !sub)) {
      console.log(JSON.stringify({ goals: core.goals.listGoals(values.project) }, null, 2));
      return;
    }

    if (cmd === 'goal' && sub === 'create') {
      if (!values.project || !values.title || !values.desc) {
        throw new Error('Usage: goal create --project <id> --title <t> --desc <d> [--harness <plannerId>] [--file <blueprint.json|->] [--max-slots <n>]');
      }
      let nodes: GoalBlueprintNodeInput[] | undefined;
      let fileBudget: Partial<GoalBudgetEnvelope> | undefined;
      if (values.file) {
        const raw = values.file === '-' ? readFileSync(0, 'utf8') : readFileSync(values.file, 'utf8');
        const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as unknown;
        if (Array.isArray(parsed)) {
          nodes = parsed as GoalBlueprintNodeInput[];
        } else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { nodes?: unknown }).nodes)) {
          nodes = (parsed as { nodes: GoalBlueprintNodeInput[] }).nodes;
          if ((parsed as { budget?: Partial<GoalBudgetEnvelope> }).budget) {
            fileBudget = (parsed as { budget: Partial<GoalBudgetEnvelope> }).budget;
          }
        } else {
          throw new Error('Blueprint file must be a JSON array of nodes or { nodes: [...] }');
        }
      }
      const budget: Partial<GoalBudgetEnvelope> = {
        ...(fileBudget ?? {}),
        ...(values['max-slots'] ? { goalMaxSlots: Number(values['max-slots']) } : {}),
      };
      const detail = await core.goals.createGoal({
        projectId: values.project,
        title: values.title,
        objective: values.desc,
        plannerHarnessId: values.harness,
        nodes,
        ...(Object.keys(budget).length > 0 ? { budget } : {}),
      });
      console.log(JSON.stringify(detail, null, 2));
      return;
    }

    if (cmd === 'goal' && sub === 'plan') {
      const goalId = positionals[2];
      if (!goalId) throw new Error('Usage: goal plan <goalId> [--harness <id>] [--feedback <text>]');
      const planned = await core.goals.planGoal(goalId, {
        plannerHarnessId: values.harness,
        feedback: values.feedback,
      });
      console.log(JSON.stringify(planned, null, 2));
      return;
    }

    if (cmd === 'goal' && sub === 'approve') {
      const goalId = positionals[2];
      if (!goalId || !values.version) throw new Error('Usage: goal approve <goalId> --version <v> [--wait]');
      let detail = await core.goals.approveAndStart(goalId, Number(values.version));
      if (values.wait) {
        core.start();
        detail = await core.goals.waitForGoalSettled(goalId, 30 * 60_000);
      }
      console.log(JSON.stringify(detail, null, 2));
      return;
    }

    if (cmd === 'goal' && sub === 'status') {
      const goalId = positionals[2];
      if (!goalId) throw new Error('Usage: goal status <goalId>');
      console.log(JSON.stringify(core.goals.getGoalDetail(goalId), null, 2));
      return;
    }

    if (cmd === 'goal' && sub === 'stop') {
      const goalId = positionals[2];
      if (!goalId) throw new Error('Usage: goal stop <goalId>');
      console.log(JSON.stringify(core.goals.stopGoal(goalId), null, 2));
      return;
    }

    if (cmd === 'goal' && sub === 'confirm') {
      const goalId = positionals[2];
      const nodeId = positionals[3];
      if (!goalId || !nodeId) throw new Error('Usage: goal confirm <goalId> <nodeId> [--desc <artifactText>] [--feedback <tag>]');
      const detail = await core.goals.confirmNodeArtifact(goalId, nodeId, {
        decidedBy: 'cli-owner',
        feedbackTag: values.feedback,
        artifactText: values.desc,
      });
      console.log(JSON.stringify(detail, null, 2));
      return;
    }

    if (cmd === 'goal' && sub === 'resume') {
      const goalId = positionals[2];
      const nodeId = positionals[3];
      if (!goalId || !nodeId) throw new Error('Usage: goal resume <goalId> <nodeId> [--desc <instruction>]');
      const resumed = await core.goals.resumeNode(goalId, nodeId, { instruction: values.desc });
      console.log(JSON.stringify(resumed, null, 2));
      return;
    }

    if (cmd === 'goal' && sub === 'diff') {
      const goalId = positionals[2];
      if (!goalId) throw new Error('Usage: goal diff <goalId>');
      console.log(JSON.stringify(await core.goals.getGoalDiff(goalId), null, 2));
      return;
    }

    if (cmd === 'goal' && sub === 'patch') {
      const goalId = positionals[2];
      if (!goalId) throw new Error('Usage: goal patch <goalId> [--out <file>]');
      const exported = await core.goals.exportGoalPatch(goalId);
      if (values.out) {
        writeFileSync(values.out, exported.patch, 'utf8');
        console.log(JSON.stringify({ savedTo: resolve(values.out), filename: exported.filename, changedFiles: exported.changedFiles }, null, 2));
      } else {
        process.stdout.write(exported.patch);
      }
      return;
    }

    if (cmd === 'goal' && sub === 'export') {
      const goalId = positionals[2];
      if (!goalId) throw new Error('Usage: goal export <goalId> [--out <file>]');
      const exported = core.goals.getFullSummaryMarkdown(goalId);
      if (values.out) {
        writeFileSync(values.out, exported.markdown, 'utf8');
        console.log(JSON.stringify({ savedTo: resolve(values.out), filename: exported.filename }, null, 2));
      } else {
        process.stdout.write(exported.markdown);
      }
      return;
    }

    if (cmd === 'goal' && sub === 'apply-branch') {
      const goalId = positionals[2];
      if (!goalId) throw new Error('Usage: goal apply-branch <goalId> [--branch <name>]');
      console.log(JSON.stringify(await core.goals.applyGoalToBranch(goalId, values.branch), null, 2));
      return;
    }

    if (cmd === 'goal' && sub === 'reduce') {
      const goalId = positionals[2];
      if (!goalId) throw new Error('Usage: goal reduce <goalId> [--resolver <id>] [--exclude <k1,k2>] [--include <k1,k2>] [--desc <note>]');
      const splitCsv = (s?: string) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : undefined);
      core.start();
      const detail = await core.goals.reduceGoal(goalId, {
        resolverHarnessId: values.resolver ?? values.harness,
        instruction: values.desc,
        excludeNodeIds: splitCsv(values.exclude),
        includeNodeIds: splitCsv(values.include),
      });
      console.log(JSON.stringify(detail, null, 2));
      return;
    }

    if (cmd === 'goal' && sub === 'fix-truth') {
      const goalId = positionals[2];
      if (!goalId) throw new Error('Usage: goal fix-truth <goalId> [--harness <id>] [--desc <note>]');
      core.start();
      const detail = await core.goals.fixGoalTruth(goalId, {
        harnessId: values.harness ?? values.resolver,
        instruction: values.desc,
      });
      console.log(JSON.stringify(detail, null, 2));
      return;
    }

    if (cmd === 'goal' && sub === 'verify') {
      const goalId = positionals[2];
      if (!goalId) throw new Error('Usage: goal verify <goalId>');
      console.log(JSON.stringify(await core.goals.verifyGoalTruth(goalId), null, 2));
      return;
    }

    if (cmd === 'goal' && sub === 'accept') {
      const goalId = positionals[2];
      if (!goalId) throw new Error('Usage: goal accept <goalId>');
      console.log(JSON.stringify(core.goals.acceptGoal(goalId, 'cli-owner'), null, 2));
      return;
    }

    if (cmd === 'policy') {
      if (sub === 'list' || !sub) {
        const rules = core.policies.listRules({
          projectId: values.project,
          state: values.state as import('../domain/types.js').PolicyRuleState | 'all' | undefined,
          priority: values.priority as import('../domain/types.js').PolicyRulePriority | undefined,
        });
        console.log(JSON.stringify({ rules, summary: core.policies.getDigestSummary(values.project) }, null, 2));
        return;
      }
      if (sub === 'draft') {
        if (!values.project) {
          throw new Error('Usage: policy draft --project <id> [--mode ai|manual] [--run <id>] [--task <id>] [--harness <id>] [--file <rule.json>]');
        }
        const filePayload = values.file
          ? (JSON.parse(readFileSync(resolve(values.file), 'utf8')) as Record<string, unknown>)
          : {};
        const rule = await core.policies.draftRule({
          ...(filePayload as Record<string, unknown>),
          projectId: values.project,
          mode: (values.mode as 'ai' | 'manual' | undefined) ?? (filePayload.mode as 'ai' | 'manual' | undefined) ?? 'ai',
          originRunId: values.run ?? (filePayload.originRunId as string | undefined),
          originTaskId: values.task ?? (filePayload.originTaskId as string | undefined),
          originGoalId: values.goal ?? (filePayload.originGoalId as string | undefined),
          originNodeId: values.node ?? (filePayload.originNodeId as string | undefined),
          draftHarnessId: values.harness ?? (filePayload.draftHarnessId as string | undefined),
          preferredPriority: (values.priority as import('../domain/types.js').PolicyRulePriority | undefined),
          feedbackTag: values.feedback ?? (filePayload.feedbackTag as string | undefined),
          userNote: values.desc ?? (filePayload.userNote as string | undefined),
          createdBy: values.actor ?? 'cli-owner',
        });
        console.log(JSON.stringify({ rule }, null, 2));
        return;
      }
      if (sub === 'counterfactual') {
        const ruleId = positionals[2];
        if (!ruleId) throw new Error('Usage: policy counterfactual <ruleId> [--run <runId>]');
        console.log(JSON.stringify(await core.policies.runCounterfactual(ruleId, {
          runId: values.run,
          actor: values.actor ?? 'cli-owner',
        }), null, 2));
        return;
      }
      if (sub === 'activate') {
        const ruleId = positionals[2];
        if (!ruleId || !values.sha) {
          throw new Error('Usage: policy activate <ruleId> --sha <64hex> [--receipt <file.json> | --waiver-reason <text>]');
        }
        const replayReceipt = values.receipt
          ? JSON.parse(readFileSync(resolve(values.receipt), 'utf8'))
          : undefined;
        const bootstrapWaiver = values['waiver-reason']
          ? { enabled: true, reason: values['waiver-reason'] }
          : undefined;
        const rule = core.policies.activateRule(ruleId, {
          expectedRuleSha: values.sha,
          actor: values.actor ?? 'cli-owner',
          replayReceipt,
          bootstrapWaiver,
        });
        console.log(JSON.stringify({ rule }, null, 2));
        return;
      }
      if (sub === 'rollback') {
        const ruleId = positionals[2];
        if (!ruleId || !values.reason) {
          throw new Error('Usage: policy rollback <ruleId> --reason <text> [--restore-previous]');
        }
        console.log(JSON.stringify(core.policies.rollbackRule(ruleId, {
          reason: values.reason,
          restorePrevious: Boolean(values['restore-previous']),
          actor: values.actor ?? 'cli-owner',
        }), null, 2));
        return;
      }
      if (sub === 'retire') {
        const ruleId = positionals[2];
        if (!ruleId || !values.reason) {
          throw new Error('Usage: policy retire <ruleId> --reason <text>');
        }
        console.log(JSON.stringify({ rule: core.policies.retireRule(ruleId, {
          reason: values.reason,
          actor: values.actor ?? 'cli-owner',
        }) }, null, 2));
        return;
      }
      throw new Error('Usage: policy [list|draft|counterfactual|activate|rollback|retire]');
    }

    if (cmd === 'sandbox') {
      if (sub === 'status' || !sub) {
        console.log(JSON.stringify(await core.getSandboxStatus({ refresh: true }), null, 2));
        return;
      }
      if (sub === 'gc') {
        console.log(JSON.stringify(await core.gcSandboxes({ dryRun: Boolean(values['dry-run']) }), null, 2));
        return;
      }
      if (sub === 'build') {
        const img = values.image ?? 'all';
        if (!['all', 'dsh', 'verifier'].includes(img)) {
          throw new Error('Usage: sandbox build [--image all|dsh|verifier] [--wsl <distro>] [--registry <url>]');
        }
        const scriptPath = resolve(process.cwd(), 'scripts', 'build-t1-images.ps1');
        if (process.platform === 'win32' && existsSync(scriptPath)) {
          const psArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Image', img];
          if (values.wsl) psArgs.push('-Wsl', values.wsl);
          if (values.registry) psArgs.push('-Registry', values.registry);
          if (values['dsh-version']) psArgs.push('-DshVersion', values['dsh-version']);
          if (values['node-image']) psArgs.push('-NodeImage', values['node-image']);
          if (values['apt-mirror']) psArgs.push('-AptMirror', values['apt-mirror']);
          const r = spawnSync('powershell.exe', psArgs, { stdio: 'inherit' });
          if (r.status !== 0) process.exitCode = r.status ?? 1;
          return;
        }
        const dockerDir = resolve(process.cwd(), 'docker');
        const targets = img === 'all' ? ['verifier', 'dsh'] : [img];
        for (const t of targets) {
          const df = join(dockerDir, t === 'dsh' ? 'Dockerfile.agentos-dsh' : 'Dockerfile.agentos-verifier');
          const tag = t === 'dsh' ? 'agentos-t1-dsh:v1' : 'agentos-t1-verifier:v1';
          const dArgs = ['build', '-f', df, '-t', tag];
          if (values['node-image']) dArgs.push('--build-arg', `NODE_IMAGE=${values['node-image']}`);
          if (values['apt-mirror']) dArgs.push('--build-arg', `APT_MIRROR=${values['apt-mirror']}`);
          if (t === 'dsh' && values['dsh-version']) dArgs.push('--build-arg', `DSH_VERSION=${values['dsh-version']}`);
          if (t === 'dsh' && values.registry) dArgs.push('--build-arg', `NPM_REGISTRY=${values.registry}`);
          dArgs.push(dockerDir);
          const r = spawnSync('docker', dArgs, { stdio: 'inherit' });
          if (r.status !== 0) {
            process.exitCode = r.status ?? 1;
            return;
          }
        }
        return;
      }
      throw new Error('Usage: sandbox [status|gc [--dry-run]|build [--image all|dsh|verifier]]');
    }

    throw new Error(`Unknown command: ${positionals.join(' ')}`);
  } finally {
    await core.shutdown();
    storage.close();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
