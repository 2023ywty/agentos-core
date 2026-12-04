import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { currentEnvPlatform } from '../src/domain/types.js';
import { buildChildEnv, killProcessTree, probeCommandVersion, spawnSupervised } from '../src/runtime/process-supervisor.js';
import { JsonRpcTap } from './jsonrpc-tap.js';

interface ProbeReport {
  harnessId: string;
  versionId: string;
  env: string;
  initOk: boolean;
  declaredCapabilities: unknown;
  fsDelegate: boolean;
  terminalDelegate: boolean;
  permissionRequested: boolean;
  sessionLoad: boolean;
  sessionResume: boolean;
  evidenceRef: string;
  sqlInsert: string;
}

async function runAcpProbe(harnessId: string, command: string, args: string[], envRefs: string[]): Promise<ProbeReport> {
  const env = buildChildEnv(envRefs);
  const envPlatform = currentEnvPlatform();
  const versionId = await probeCommandVersion(command, env);
  const artifactPath = join(process.cwd(), 'probes', 'artifacts', `${harnessId}-${envPlatform}-${Date.now()}.jsonl`);
  const tap = new JsonRpcTap(artifactPath);

  const workDir = mkdtempSync(join(tmpdir(), 'agentos-acp-probe-'));
  writeFileSync(join(workDir, 'probe-target.txt'), 'original\n', 'utf8');

  let fsDelegate = false;
  let terminalDelegate = false;
  let permissionRequested = false;
  let sessionLoad = false;
  let sessionResume = false;
  let initOk = false;
  let declaredCapabilities: unknown = null;

  const child = spawnSupervised(command, args, { cwd: workDir, env });
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let nextId = 1;

  const send = (frame: Record<string, unknown>) => {
    tap.record('c->s', frame);
    child.stdin?.write(JSON.stringify(frame) + '\n', 'utf8');
  };

  const call = <T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs = 20_000): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method}`));
      }, timeoutMs);
      timer.unref();
      pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v as T); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      send({ jsonrpc: '2.0', id, method, params });
    });

  const rl = createInterface({ input: child.stdout! });
  child.stderr?.resume();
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
      } else if (method === 'session/request_permission') {
        permissionRequested = true;
        send({ jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'cancelled' } } });
      } else {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    }
  });

  try {
    const init = await call<{ agentCapabilities?: Record<string, unknown> }>('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
      clientInfo: { name: 'agentos-probe', version: '0.1.0' },
    });
    initOk = true;
    declaredCapabilities = init?.agentCapabilities ?? {};
    const caps = (init?.agentCapabilities ?? {}) as Record<string, unknown>;
    sessionLoad = Boolean(caps.loadSession);
    sessionResume = Boolean((caps.sessionCapabilities as Record<string, unknown> | undefined)?.resume);

    const created = await call<{ sessionId?: string }>('session/new', { cwd: workDir, mcpServers: [] });
    if (created?.sessionId) {
      await call('session/prompt', {
        sessionId: created.sessionId,
        prompt: [{ type: 'text', text: 'Write "probed" into probe-target.txt and run `echo ok`.' }],
      }, 30_000).catch(() => {});
    }
  } finally {
    rl.close();
    await killProcessTree(child, 500);
    rmSync(workDir, { recursive: true, force: true });
  }

  const ts = Date.now();
  const sqlInsert = [
    'INSERT INTO harness_capabilities (harness_id, version_id, env, fs_delegate, terminal_delegate, session_load, session_resume, measured_at, evidence_ref)',
    `VALUES ('${harnessId}', '${versionId.replace(/'/g, "''")}', '${envPlatform}', ${fsDelegate ? 1 : 0}, ${terminalDelegate ? 1 : 0}, ${sessionLoad ? 1 : 0}, ${sessionResume ? 1 : 0}, ${ts}, '${artifactPath.replace(/'/g, "''")}');`,
  ].join('\n');

  return {
    harnessId,
    versionId,
    env: envPlatform,
    initOk,
    declaredCapabilities,
    fsDelegate,
    terminalDelegate,
    permissionRequested,
    sessionLoad,
    sessionResume,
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
    },
  });

  if (!values.harness || !values.cmd) {
    console.log('Usage: npm.cmd run probe:acp -- --harness <id> --cmd <binary> [--args a,b] [--env-refs KEY]');
    return;
  }

  const report = await runAcpProbe(
    values.harness,
    values.cmd,
    values.args ? values.args.split(',').filter(Boolean) : [],
    values['env-refs'] ? values['env-refs'].split(',').filter(Boolean) : [],
  );
  console.log(JSON.stringify(report, null, 2));
  console.log('\n--- SQL INSERT ---\n' + report.sqlInsert);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
