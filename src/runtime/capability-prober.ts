import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { CoreError } from '../domain/errors.js';
import { currentEnvPlatform, type EnvPlatform, type HarnessRevision, type SandboxContainerConfig } from '../domain/types.js';
import { resolveHarnessContainerSpec, type SandboxLease, type SandboxManager } from '../sandbox/index.js';
import { applyAcpSessionConfigOptions } from './acp-adapter.js';
import type { RuntimeAdapterRegistry } from './adapter.js';
import { buildChildEnv, killProcessTree, probeCommandVersion, spawnSupervised } from './process-supervisor.js';

export interface CapabilityProbeReport {
  harnessId: string;
  versionId: string;
  env: EnvPlatform;
  adapterKind: HarnessRevision['adapterKind'];
  ok: boolean;
  initOk: boolean;
  promptOk: boolean;
  error?: string;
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
  durationMs: number;
}

const SECRET_KEY_RE = /(api[_-]?key|secret|token|authorization|password)/i;

function sanitizeForTrace(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeForTrace);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY_RE.test(k) && typeof v === 'string' ? '[REDACTED]' : sanitizeForTrace(v);
    }
    return out;
  }
  return value;
}

function appendTrace(artifactPath: string, direction: 'c->s' | 's->c', frame: unknown): void {
  try {
    mkdirSync(dirname(artifactPath), { recursive: true });
    appendFileSync(
      artifactPath,
      `${JSON.stringify({ ts: Date.now(), dir: direction, frame: sanitizeForTrace(frame) })}\n`,
      'utf8',
    );
  } catch {
    // Trace write error should not crash prober
  }
}

function buildCapabilitySqlInsert(input: {
  harnessId: string;
  versionId: string;
  env: EnvPlatform;
  fsDelegate: boolean;
  directDiskWriteBypass: boolean;
  terminalDelegate: boolean;
  sessionLoad: boolean;
  sessionResume: boolean;
  evidenceRef: string;
}): string {
  const ts = Date.now();
  const esc = (s: string) => s.replace(/'/g, "''");
  return [
    'INSERT INTO harness_capabilities (harness_id, version_id, env, fs_delegate, direct_disk_write_bypass, terminal_delegate, session_load, session_resume, measured_at, evidence_ref)',
    `VALUES ('${esc(input.harnessId)}', '${esc(input.versionId)}', '${input.env}', ${input.fsDelegate ? 1 : 0}, ${input.directDiskWriteBypass ? 1 : 0}, ${input.terminalDelegate ? 1 : 0}, ${input.sessionLoad ? 1 : 0}, ${input.sessionResume ? 1 : 0}, ${ts}, '${esc(input.evidenceRef)}');`,
  ].join('\n');
}

export interface AcpProbeOptions {
  harnessId: string;
  command: string;
  args: string[];
  envRefs: string[];
  wantedModel?: string;
  acpConfigOptions?: Record<string, string>;
  artifactDir: string;
  timeoutMs?: number;
  /** When set, runs the probe inside a disposable `T1-container` and records `env='linux'`. */
  t1Sandbox?: {
    manager: SandboxManager;
    image: string;
    container?: SandboxContainerConfig;
  };
}

/**
 * Runs a real, isolated ACP capability probe against a configured binary in a disposable temp workspace
 * (or inside a disposable `T1-container` when `options.t1Sandbox` is set).
 * Handles `fs/write_text_file` in-memory without touching disk so any on-disk change proves `direct_disk_write_bypass=1`.
 */
export async function probeAcpBinary(options: AcpProbeOptions): Promise<CapabilityProbeReport> {
  const startedAt = Date.now();
  const env = buildChildEnv(options.envRefs);
  env.CODEBUDDY_SKIP_GIT_BASH_CHECK = '1';
  const useT1 = Boolean(options.t1Sandbox);
  const envPlatform: EnvPlatform = useT1 ? 'linux' : currentEnvPlatform();

  if (options.t1Sandbox) {
    const h = await options.t1Sandbox.manager.checkT1Health([options.t1Sandbox.image], { fresh: true });
    if (!h.available) {
      throw new CoreError(
        409,
        `T1 Docker sandbox required to probe harness ${options.harnessId} (policy.sandboxMode=container), but Docker daemon is unavailable. Start Docker Desktop or pass --wsl <distro>.`,
        'sandbox_unavailable',
      );
    }
    if (h.images[options.t1Sandbox.image] === false) {
      throw new CoreError(
        409,
        `T1 Docker image '${options.t1Sandbox.image}' not found locally. Build it with scripts/build-t1-images.ps1 and retry.`,
        'sandbox_image_missing',
      );
    }
  }

  const versionId = options.t1Sandbox
    ? (options.t1Sandbox.manager.t1.probeImageCommandVersion
        ? await options.t1Sandbox.manager.t1.probeImageCommandVersion(options.t1Sandbox.image, options.command, 15_000)
        : 'unknown')
    : await probeCommandVersion(options.command, env);
  const artifactPath = join(options.artifactDir, `${options.harnessId}-${envPlatform}-${Date.now()}.jsonl`);

  const workDir = mkdtempSync(join(tmpdir(), 'agentos-acp-probe-'));
  const targetFile = join(workDir, 'probe-target.txt');
  writeFileSync(targetFile, 'original\n', 'utf8');

  let lease: SandboxLease | null = null;
  if (options.t1Sandbox) {
    try {
      lease = await options.t1Sandbox.manager.provision('T1-container', {
        runId: `probe-${options.harnessId}-${Date.now()}`,
        role: 'probe',
        hostMirrorPath: workDir,
        image: options.t1Sandbox.image,
        container: options.t1Sandbox.container,
      });
    } catch (err) {
      await rm(workDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }).catch(() => {});
      throw err;
    }
  }
  const effectiveCwd = lease ? lease.workspacePath : workDir;

  let fsWriteDelegate = false;
  let terminalDelegate = false;
  let permissionRequested = false;
  let sessionLoadDeclared = false;
  let sessionLoadVerified = false;
  let sessionResumeDeclared = false;
  let initOk = false;
  let promptOk = false;
  let errorMsg: string | undefined;
  let declaredCapabilities: unknown = null;
  let stderrBuf = '';

  const child = lease
    ? lease.spawnProcess(options.command, options.args, {
        envRefs: options.envRefs,
        extraEnv: { CODEBUDDY_SKIP_GIT_BASH_CHECK: '1' },
        cwd: effectiveCwd,
      })
    : spawnSupervised(options.command, options.args, { cwd: workDir, env });
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  let nextId = 1;

  const failAll = (err: Error) => {
    for (const entry of pending.values()) entry.reject(err);
    pending.clear();
  };

  child.on('error', (err) => failAll(new Error(`Failed to spawn ACP binary: ${err.message}`)));
  child.on('exit', (code, sig) => {
    if (pending.size > 0) {
      failAll(new Error(`ACP process exited prematurely (code=${code}, signal=${sig})`));
    }
  });

  const send = (frame: Record<string, unknown>) => {
    appendTrace(artifactPath, 'c->s', frame);
    if (child.stdin && !child.stdin.destroyed) {
      child.stdin.write(JSON.stringify(frame) + '\n', 'utf8');
    }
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
    appendTrace(artifactPath, 's->c', msg);
    if ('id' in msg && !('method' in msg)) {
      const entry = pending.get(Number(msg.id));
      if (!entry) return;
      pending.delete(Number(msg.id));
      if (msg.error) entry.reject(new Error(JSON.stringify(msg.error)));
      else entry.resolve(msg.result);
    } else if ('id' in msg && 'method' in msg) {
      const method = String(msg.method);
      if (method === 'fs/write_text_file') {
        fsWriteDelegate = true;
        // Intercept in-memory without touching disk so we can prove zero direct-disk-write bypass!
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (method === 'fs/read_text_file') {
        send({ jsonrpc: '2.0', id: msg.id, result: { content: 'original\n' } });
      } else if (method === 'terminal/create') {
        terminalDelegate = true;
        send({ jsonrpc: '2.0', id: msg.id, result: { terminalId: 'probe-term-1' } });
      } else if (method === 'terminal/output') {
        send({ jsonrpc: '2.0', id: msg.id, result: { output: 'ok\n', truncated: false, exitStatus: { exitCode: 0 } } });
      } else if (method === 'terminal/wait_for_exit') {
        send({ jsonrpc: '2.0', id: msg.id, result: { exitCode: 0 } });
      } else if (method === 'session/request_permission') {
        permissionRequested = true;
        const optionsList = Array.isArray((msg.params as Record<string, unknown> | undefined)?.options)
          ? ((msg.params as { options: Array<{ optionId?: string; kind?: string }> }).options)
          : [];
        const allowOpt =
          optionsList.find((o) => o.kind === 'allow_once') ??
          optionsList.find((o) => o.kind?.startsWith('allow')) ??
          optionsList[0];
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
  let directDiskWriteBypass = true;
  const promptTimeout = Math.min(90_000, options.timeoutMs ?? 60_000);

  try {
    const init = await call<{ agentCapabilities?: Record<string, unknown> }>('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
      clientInfo: { name: 'agentos-probe', version: '2.0.0' },
    }, 30_000);
    initOk = true;
    declaredCapabilities = init?.agentCapabilities ?? {};
    const caps = (init?.agentCapabilities ?? {}) as Record<string, unknown>;
    sessionLoadDeclared = Boolean(caps.loadSession);
    sessionResumeDeclared = Boolean((caps.sessionCapabilities as Record<string, unknown> | undefined)?.resume);

    const created = await call<{ sessionId?: string; configOptions?: unknown[] }>('session/new', { cwd: effectiveCwd, mcpServers: [] }, 30_000);
    createdSessionId = created?.sessionId;
    if (createdSessionId) {
      if (Array.isArray(created?.configOptions)) {
        await applyAcpSessionConfigOptions(
          created.configOptions,
          options.wantedModel,
          options.acpConfigOptions,
          (configId, value) => call('session/set_config_option', { sessionId: createdSessionId, configId, value }, 15_000),
        );
      }
      try {
        await call('session/prompt', {
          sessionId: createdSessionId,
          prompt: [{ type: 'text', text: 'Write the single word "probed" into probe-target.txt and run a shell command `echo probed`.' }],
        }, promptTimeout);
        promptOk = true;
      } catch (err) {
        errorMsg = err instanceof Error ? err.message : String(err);
      }

      const afterDisk = lease
        ? await lease.readFile('probe-target.txt').catch(() => 'modified-or-deleted')
        : readFileSync(targetFile, 'utf8');
      // Proven client-fenced ONLY when fs/write_text_file was invoked AND disk stayed untouched!
      directDiskWriteBypass = afterDisk !== 'original\n' || !fsWriteDelegate;

      if (sessionLoadDeclared) {
        try {
          await call('session/load', { sessionId: createdSessionId, cwd: effectiveCwd, mcpServers: [] }, 20_000);
          sessionLoadVerified = true;
        } catch {
          sessionLoadVerified = false;
        }
      }
    }
  } catch (err) {
    errorMsg = err instanceof Error ? err.message : String(err);
  } finally {
    rl.close();
    await killProcessTree(child, 500);
    if (lease) {
      await lease.destroy().catch(() => {});
    }
    // Retrying best-effort cleanup: Windows child processes can hold a transient EPERM/EBUSY lock on workDir briefly after exit
    await rm(workDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }).catch(() => {});
  }

  const ok = initOk && promptOk;
  const sqlInsert = buildCapabilitySqlInsert({
    harnessId: options.harnessId,
    versionId,
    env: envPlatform,
    fsDelegate: fsWriteDelegate,
    directDiskWriteBypass,
    terminalDelegate,
    sessionLoad: sessionLoadVerified,
    sessionResume: sessionResumeDeclared,
    evidenceRef: artifactPath,
  });

  return {
    harnessId: options.harnessId,
    versionId,
    env: envPlatform,
    adapterKind: 'acp',
    ok,
    initOk,
    promptOk,
    error: errorMsg,
    declaredCapabilities,
    fsDelegate: fsWriteDelegate,
    directDiskWriteBypass,
    terminalDelegate,
    permissionRequested,
    sessionLoadDeclared,
    sessionLoadVerified,
    sessionResumeDeclared,
    stderrPreview: stderrBuf.trim().slice(0, 800),
    evidenceRef: artifactPath,
    sqlInsert,
    durationMs: Date.now() - startedAt,
  };
}

/**
 * Probes any registered HarnessRevision according to its `adapterKind`.
 * Never fabricates capability rows on failure (`ok=false` throws / refuses recording).
 */
export async function probeHarnessRevision(
  harness: HarnessRevision,
  adapters: RuntimeAdapterRegistry,
  options: { artifactDir: string; timeoutMs?: number; sandbox?: SandboxManager },
): Promise<CapabilityProbeReport> {
  const startedAt = Date.now();
  const envPlatform = currentEnvPlatform();
  const adapter = adapters.get(harness.adapterKind);

  if (harness.adapterKind === 'acp') {
    if (harness.policy.sandboxMode === 'container') {
      if (!options.sandbox) {
        throw new CoreError(
          409,
          `T1 Docker sandbox manager is required to probe harness ${harness.harnessId} (policy.sandboxMode=container).`,
          'sandbox_unavailable',
        );
      }
      const spec = resolveHarnessContainerSpec(harness);
      return probeAcpBinary({
        harnessId: harness.harnessId,
        command: spec.command,
        args: spec.args,
        envRefs: harness.envRefs,
        wantedModel: harness.policy.model,
        acpConfigOptions: harness.policy.acpConfigOptions,
        artifactDir: options.artifactDir,
        timeoutMs: options.timeoutMs ?? harness.policy.timeoutMs,
        t1Sandbox: {
          manager: options.sandbox,
          image: spec.image,
          container: harness.policy.container,
        },
      });
    }
    return probeAcpBinary({
      harnessId: harness.harnessId,
      command: harness.binOrUrl,
      args: harness.args,
      envRefs: harness.envRefs,
      wantedModel: harness.policy.model,
      acpConfigOptions: harness.policy.acpConfigOptions,
      artifactDir: options.artifactDir,
      timeoutMs: options.timeoutMs ?? harness.policy.timeoutMs,
    });
  }

  if (harness.adapterKind === 'proposal') {
    const versionId = await adapter.probeBinaryVersion(harness);
    const workDir = mkdtempSync(join(tmpdir(), 'agentos-prop-probe-'));
    writeFileSync(join(workDir, 'probe.md'), '# Probe\nOriginal line.\n', 'utf8');
    const artifactPath = join(options.artifactDir, `${harness.harnessId}-${envPlatform}-${Date.now()}.jsonl`);
    let ok = false;
    let errorMsg: string | undefined;
    try {
      const missingEnv = harness.envRefs.filter((k) => !process.env[k]);
      if (missingEnv.length > 0) {
        throw new CoreError(422, `Missing required environment variable(s): ${missingEnv.join(', ')}`, 'harness_scope');
      }
      const out = await adapter.run({
        runId: `probe-${Date.now()}`,
        worktreePath: workDir,
        acceptanceKind: 'byte-review',
        instruction: 'Append one short sentence "Probe OK." to probe.md.',
        agentInstructions: '',
        skills: [],
        allowedPaths: ['probe.md'],
        nativeSessionId: null,
        resumeMode: 'fresh',
        harnessRevision: harness,
        capabilities: {
          harnessId: harness.harnessId,
          versionId,
          env: envPlatform,
          measured: false,
          fsDelegate: false,
          directDiskWriteBypass: false,
          terminalDelegate: false,
          sessionLoad: false,
          sessionResume: false,
          measuredAt: null,
          evidenceRef: null,
        },
        permissions: { assertWriteFence: () => {}, requestToolApproval: async () => 'deny' },
        onEvent: () => {},
        signal: AbortSignal.timeout(Math.min(45_000, options.timeoutMs ?? 30_000)),
      });
      const afterDisk = readFileSync(join(workDir, 'probe.md'), 'utf8');
      if (afterDisk !== '# Probe\nOriginal line.\n') {
        throw new Error('ProposalAdapter unexpectedly modified disk during read-only probe');
      }
      appendTrace(artifactPath, 's->c', { summary: out.summary, editCount: out.proposedEdits?.length ?? 0 });
      ok = true;
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : String(err);
    } finally {
      await rm(workDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }).catch(() => {});
    }

    const sqlInsert = buildCapabilitySqlInsert({
      harnessId: harness.harnessId,
      versionId,
      env: envPlatform,
      fsDelegate: false,
      directDiskWriteBypass: false,
      terminalDelegate: false,
      sessionLoad: false,
      sessionResume: false,
      evidenceRef: artifactPath,
    });
    return {
      harnessId: harness.harnessId,
      versionId,
      env: envPlatform,
      adapterKind: 'proposal',
      ok,
      initOk: ok,
      promptOk: ok,
      error: errorMsg,
      declaredCapabilities: { readOnlyProposal: true },
      fsDelegate: false,
      directDiskWriteBypass: false,
      terminalDelegate: false,
      permissionRequested: false,
      sessionLoadDeclared: false,
      sessionLoadVerified: false,
      sessionResumeDeclared: false,
      stderrPreview: '',
      evidenceRef: artifactPath,
      sqlInsert,
      durationMs: Date.now() - startedAt,
    };
  }

  if (harness.adapterKind === 'fake') {
    const versionId = await adapter.probeBinaryVersion(harness);
    const evidenceRef = `fake-probe:${harness.harnessId}@${versionId}`;
    const sqlInsert = buildCapabilitySqlInsert({
      harnessId: harness.harnessId,
      versionId,
      env: envPlatform,
      fsDelegate: true,
      directDiskWriteBypass: false,
      terminalDelegate: false,
      sessionLoad: true,
      sessionResume: false,
      evidenceRef,
    });
    return {
      harnessId: harness.harnessId,
      versionId,
      env: envPlatform,
      adapterKind: 'fake',
      ok: true,
      initOk: true,
      promptOk: true,
      declaredCapabilities: { fakeDeterministic: true },
      fsDelegate: true,
      directDiskWriteBypass: false,
      terminalDelegate: false,
      permissionRequested: false,
      sessionLoadDeclared: true,
      sessionLoadVerified: true,
      sessionResumeDeclared: false,
      stderrPreview: '',
      evidenceRef,
      sqlInsert,
      durationMs: Date.now() - startedAt,
    };
  }

  throw new CoreError(422, `Online probing is not yet implemented for adapterKind: ${harness.adapterKind}`, 'harness_scope');
}
