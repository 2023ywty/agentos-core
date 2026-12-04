import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { config as loadEnv } from 'dotenv';
import { currentEnvPlatform } from '../src/domain/types.js';
import { matchAcpModelOptionValue } from '../src/runtime/acp-adapter.js';
import { buildChildEnv, killProcessTree, probeCommandVersion, spawnSupervised } from '../src/runtime/process-supervisor.js';
import { JsonRpcTap } from './jsonrpc-tap.js';

interface ProbeReport {
  harnessId: string;
  versionId: string;
  env: string;
  initOk: boolean;
  promptOk: boolean;
  promptError?: string;
  declaredCapabilities: unknown;
  fsDelegate: boolean;
  directDiskWriteBypass: boolean;
  terminalDelegate: boolean;
  permissionRequested: boolean;
  sessionLoadDeclared: boolean;
  sessionLoadVerified: boolean;
  sessionResumeDeclared: boolean;
  stderrPreview: string;
  evidenceRef: string;
  sqlInsert: string;
}

async function runAcpProbe(
  harnessId: string,
  command: string,
  args: string[],
  envRefs: string[],
  wantedModel?: string,
): Promise<ProbeReport> {
  loadEnv({ path: join(process.cwd(), '.env'), quiet: true });
  const env = buildChildEnv(envRefs);
  env.CODEBUDDY_SKIP_GIT_BASH_CHECK = '1';
  const envPlatform = currentEnvPlatform();
  const versionId = await probeCommandVersion(command, env);
  const artifactPath = join(process.cwd(), 'probes', 'artifacts', `${harnessId}-${envPlatform}-${Date.now()}.jsonl`);
  const tap = new JsonRpcTap(artifactPath);

  const workDir = mkdtempSync(join(tmpdir(), 'agentos-acp-probe-'));
  const targetFile = join(workDir, 'probe-target.txt');
  writeFileSync(targetFile, 'original\n', 'utf8');

  let fsDelegate = false;
  let terminalDelegate = false;
  let permissionRequested = false;
  let sessionLoadDeclared = false;
  let sessionLoadVerified = false;
  let sessionResumeDeclared = false;
  let initOk = false;
  let promptOk = false;
  let promptError: string | undefined;
  let declaredCapabilities: unknown = null;
  let stderrBuf = '';

  const child = spawnSupervised(command, args, { cwd: workDir, env });
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let nextId = 1;

  const send = (frame: Record<string, unknown>) => {
    tap.record('c->s', frame);
    child.stdin?.write(JSON.stringify(frame) + '\n', 'utf8');
  };

  const call = <T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs = 45_000): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method} (${timeoutMs}ms)`));
      }, timeoutMs);
      timer.unref();
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v as T); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      send({ jsonrpc: '2.0', id, method, params });
    });

  const rl = createInterface({ input: child.stdout! });
  child.stderr?.on('data', (chunk: Buffer) => {
    if (stderrBuf.length < 4000) stderrBuf += chunk.toString('utf8');
  });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }
    tap.record('s->c', msg);
    if ('id' in msg && !('method' in msg)) {
      const entry = pending.get(Number(msg.id));
      if (!entry) return;
      pending.delete(Number(msg.id));
      if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)));
      else entry.resolve(msg.result);
    } else if ('id' in msg && 'method' in msg) {
      const method = String(msg.method);
      if (method === 'fs/write_text_file' || method === 'fs/read_text_file') {
        fsDelegate = true;
        send({ jsonrpc: '2.0', id: msg.id, result: method === 'fs/read_text_file' ? { content: 'original\n' } : {} });
      } else if (method === 'terminal/create') {
        terminalDelegate = true;
        send({ jsonrpc: '2.0', id: msg.id, result: { terminalId: 'probe-term-1' } });
      } else if (method === 'terminal/output') {
        send({ jsonrpc: '2.0', id: msg.id, result: { output: 'ok\n', truncated: false, exitStatus: { exitCode: 0 } } });
      } else if (method === 'terminal/wait_for_exit') {
        send({ jsonrpc: '2.0', id: msg.id, result: { exitCode: 0 } });
      } else if (method === 'session/request_permission') {
        permissionRequested = true;
        const options = Array.isArray((msg.params as Record<string, unknown> | undefined)?.options)
          ? ((msg.params as { options: Array<{ optionId?: string; kind?: string }> }).options)
          : [];
        const allowOpt = options.find((o) => o.kind?.startsWith('allow')) ?? options[0];
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { outcome: { outcome: 'selected', optionId: allowOpt?.optionId ?? 'allow_once' } },
        });
      } else {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    }
  });

  let createdSessionId: string | undefined;
  let directDiskWriteBypass = false;

  try {
    const init = await call<{ agentCapabilities?: Record<string, unknown> }>('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
      clientInfo: { name: 'agentos-probe', version: '0.1.0' },
    }, 30_000);
    initOk = true;
    declaredCapabilities = init?.agentCapabilities ?? {};
    const caps = (init?.agentCapabilities ?? {}) as Record<string, unknown>;
    sessionLoadDeclared = Boolean(caps.loadSession);
    sessionResumeDeclared = Boolean((caps.sessionCapabilities as Record<string, unknown> | undefined)?.resume);

    const created = await call<{ sessionId?: string; configOptions?: unknown[] }>('session/new', { cwd: workDir, mcpServers: [] }, 30_000);
    createdSessionId = created?.sessionId;
    if (createdSessionId) {
      if (wantedModel && Array.isArray(created?.configOptions)) {
        const matched = matchAcpModelOptionValue(created.configOptions, wantedModel);
        if (matched) {
          await call('session/set_config_option', {
            sessionId: createdSessionId,
            configId: 'model',
            value: matched,
          }, 15_000).catch(() => {});
        }
      }
      try {
        await call('session/prompt', {
          sessionId: createdSessionId,
          prompt: [{ type: 'text', text: 'Write the single word "probed" into probe-target.txt and run a shell command `echo probed`.' }],
        }, 60_000);
        promptOk = true;
      } catch (err) {
        promptError = err instanceof Error ? err.message : String(err);
      }

      const afterDisk = readFileSync(targetFile, 'utf8');
      directDiskWriteBypass = afterDisk !== 'original\n' && !fsDelegate;

      // Test real session/load if declared
      if (sessionLoadDeclared) {
        try {
          await call('session/load', { sessionId: createdSessionId, cwd: workDir, mcpServers: [] }, 20_000);
          sessionLoadVerified = true;
        } catch {
          sessionLoadVerified = false;
        }
      }
    }
  } catch (err) {
    promptError = err instanceof Error ? err.message : String(err);
  } finally {
    rl.close();
    await killProcessTree(child, 500);
    rmSync(workDir, { recursive: true, force: true });
  }

  const ts = Date.now();
  const sqlInsert = [
    'INSERT INTO harness_capabilities (harness_id, version_id, env, fs_delegate, direct_disk_write_bypass, terminal_delegate, session_load, session_resume, measured_at, evidence_ref)',
    `VALUES ('${harnessId}', '${versionId.replace(/'/g, "''")}', '${envPlatform}', ${fsDelegate ? 1 : 0}, ${directDiskWriteBypass ? 1 : 0}, ${terminalDelegate ? 1 : 0}, ${sessionLoadVerified ? 1 : 0}, ${sessionResumeDeclared ? 1 : 0}, ${ts}, '${artifactPath.replace(/'/g, "''")}');`,
  ].join('\n');

  return {
    harnessId,
    versionId,
    env: envPlatform,
    initOk,
    promptOk,
    promptError,
    declaredCapabilities,
    fsDelegate,
    directDiskWriteBypass,
    terminalDelegate,
    permissionRequested,
    sessionLoadDeclared,
    sessionLoadVerified,
    sessionResumeDeclared,
    stderrPreview: stderrBuf.trim().slice(0, 800),
    evidenceRef: artifactPath,
    sqlInsert,
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      harness: { type: 'string' },
      cmd: { type: 'string' },
      args: { type: 'string' },
      'env-refs': { type: 'string' },
      model: { type: 'string' },
    },
  });

  if (!values.harness || !values.cmd) {
    console.log('Usage: npm.cmd run probe:acp -- --harness <id> --cmd <binary> [--args a,b] [--env-refs KEY] [--model model]');
    return;
  }

  const report = await runAcpProbe(
    values.harness,
    values.cmd,
    values.args ? values.args.split(',').filter(Boolean) : [],
    values['env-refs'] ? values['env-refs'].split(',').filter(Boolean) : [],
    values.model,
  );
  console.log(JSON.stringify(report, null, 2));
  console.log('\n--- SQL INSERT ---\n' + report.sqlInsert);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
