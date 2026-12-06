import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { startServer } from '../src/api/server.js';
import { runBlindReview } from '../src/core/blind-reviewer.js';
import { ControlPlane } from '../src/core/control-plane.js';
import { evaluateCapabilityGate } from '../src/core/gates.js';
import { buildDomesticPresets } from '../src/core/presets.js';
import { evaluateChecksAgainstSnapshot } from '../src/core/truth-grader.js';
import { CoreError } from '../src/domain/errors.js';
import { AcpAdapter } from '../src/runtime/acp-adapter.js';
import { classifyEffectClass, RuntimeAdapterRegistry } from '../src/runtime/adapter.js';
import { FakeDeterministicAdapter } from '../src/runtime/fake-adapter.js';
import { ProposalAdapter } from '../src/runtime/proposal-adapter.js';
import {
  buildDockerExecEnv,
  CliDockerRunner,
  decodeWslAwareError,
  DEFAULT_DSH_IMAGE,
  DEFAULT_VERIFIER_IMAGE,
  extractTarSafely,
  packDirectoryToTar,
  SandboxManager,
  T1ContainerSandboxProvider,
  validateWslDistro,
  type DockerCommandRunner,
  type DockerExecOptions,
  type DockerExecResult,
  type DockerSpawnOptions,
  type SandboxHealthReport,
  type SandboxLease,
  type SandboxProvider,
  type SandboxProvisionSpec,
} from '../src/sandbox/index.js';
import { openMemoryStorage, openStorage } from '../src/storage/database.js';
import { APPLICATION_ID, assertStorageSchema, migrateSchema, SCHEMA_SQL, SCHEMA_VERSION } from '../src/storage/schema.js';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

function initTempGitRepo(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@local'], { cwd: dir, stdio: 'ignore' });
  writeFileSync(join(dir, 'index.ts'), 'export const value = 1;\n', 'utf8');
  execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function buildRawTarHeader(input: {
  name: string;
  typeflag: string;
  linkname?: string;
  size?: number;
  mode?: number;
}): Buffer {
  const h = Buffer.alloc(512, 0);
  Buffer.from(input.name, 'utf8').subarray(0, 100).copy(h, 0);
  h.write((input.mode ?? 0o644).toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii');
  h.write('0001750\0', 108, 8, 'ascii');
  h.write('0001750\0', 116, 8, 'ascii');
  h.write((input.size ?? 0).toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  h.write('00000000000\0', 136, 12, 'ascii');
  h.fill(0x20, 148, 156);
  h.write(input.typeflag.charAt(0), 156, 1, 'ascii');
  if (input.linkname) {
    Buffer.from(input.linkname, 'utf8').subarray(0, 100).copy(h, 157);
  }
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += h[i]!;
  h.write(sum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  h[154] = 0;
  h[155] = 0x20;
  return h;
}

function createFakeChildProcess(exitCode = 0, stdoutText = ''): ChildProcess {
  const ee = new EventEmitter() as unknown as ChildProcess;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  Object.assign(ee, {
    stdin,
    stdout,
    stderr,
    pid: 999999,
    exitCode: null,
    signalCode: null,
    kill: () => true,
  });
  setImmediate(() => {
    if (stdoutText) stdout.write(stdoutText);
    stdout.end();
    stderr.end();
    (ee as unknown as { exitCode: number }).exitCode = exitCode;
    ee.emit('exit', exitCode, null);
    ee.emit('close', exitCode, null);
  });
  return ee;
}

function makeOfflineT1Provider(reason = 'Docker daemon stopped (test)'): SandboxProvider {
  return {
    tier: 'T1-container',
    backend: 'mock',
    async health(requiredImages = []): Promise<SandboxHealthReport> {
      const images: Record<string, boolean> = {};
      for (const img of requiredImages) images[img] = false;
      return {
        available: false,
        tier: 'T1-container',
        backend: 'mock',
        wslDistro: null,
        serverVersion: null,
        osType: null,
        images,
        error: reason,
        checkedAt: Date.now(),
      };
    },
    async provision(): Promise<SandboxLease> {
      throw new CoreError(409, reason, 'sandbox_unavailable');
    },
    async reconcileOrphans() {
      return { ranAt: Date.now(), skipped: true, reason: 'docker_unavailable', removedContainers: [], removedVolumes: [], errors: [] };
    },
    async inspectResources(_a, nowMs) {
      return {
        measuredAt: nowMs,
        available: false,
        backend: 'mock',
        wslDistro: null,
        serverVersion: null,
        instanceTag: 'test',
        containersCount: 0,
        activeContainersCount: 0,
        orphanContainersCount: 0,
        volumesCount: 0,
        orphanVolumesCount: 0,
        containers: [],
        volumes: [],
        error: reason,
      };
    },
    async gcOrphans(_a, opts) {
      return {
        ranAt: opts.nowMs,
        dryRun: opts.dryRun,
        skipped: true,
        reason: 'docker_unavailable',
        candidateContainers: 0,
        candidateVolumes: 0,
        removedContainers: [],
        removedVolumes: [],
        errors: [],
      };
    },
    async close() {},
  };
}

function writeMockAcpScript(dir: string): string {
  const scriptPath = join(dir, 'mock-t1-acp.mjs');
  const code = `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('mock-dsh 0.2.2-rc.5\\n');
  process.exit(0);
}
const mode = args.includes('--hang') ? 'hang' : 'write';
const mirrorDir = process.env.MOCK_CONTAINER_FS || process.cwd();
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let seenCwd = '';

rl.on('line', (line) => {
  const t = line.trim();
  if (!t) return;
  const msg = JSON.parse(t);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    seenCwd = msg.params?.cwd || '';
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-t1-1', configOptions: [] } });
  } else if (msg.method === 'session/prompt') {
    // Emit a POSIX container path tool_call to verify classifyEffectClass maps /workspace & /tmp cleanly on Windows!
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          title: 'read_file',
          rawInput: { path: '/tmp/dsh-scratch.txt' },
          status: 'completed',
        },
      },
    });
    writeFileSync(join(mirrorDir, 't1-out.ts'), 'export const cwd = ' + JSON.stringify(seenCwd) + ';\\n', 'utf8');
    if (mode === 'hang') {
      // Write partial progress then wait forever to trigger idle timeout & Table 10-1 salvage
      return;
    }
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'usage_update', inputTokens: 120, outputTokens: 45 } },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', summary: 'Updated t1-out.ts in ' + seenCwd } });
  }
});
`;
  writeFileSync(scriptPath, code, 'utf8');
  return scriptPath;
}

describe('v2.0-c T1 Docker Sandbox Isolation (D7 / D8 / D9)', () => {
  it('safe-tar round-trips UTF-8 & long PAX paths, mirrors deletions, preserves .git, and rejects traversal/symlinks/devices atomically', () => {
    const src = mkdtempSync(join(tmpdir(), 'agentos-tar-src-'));
    const dst = mkdtempSync(join(tmpdir(), 'agentos-tar-dst-'));
    try {
      const deepDir = join(src, 'very-long-directory-segment-alpha-0123456789', 'nested-segment-beta-0123456789', '中文目录');
      mkdirSync(deepDir, { recursive: true });
      const deepFile = join(deepDir, '超长文件名-验证PAX扩展头-report-0123456789abcdef.txt');
      writeFileSync(deepFile, 'hello pax 中文\n', 'utf8');
      writeFileSync(join(src, 'keep.txt'), 'v1\n', 'utf8');
      writeFileSync(join(src, '.git'), 'gitdir: /should/never/export\n', 'utf8');

      writeFileSync(join(dst, '.git'), 'gitdir: D:/host/real/worktree\n', 'utf8');
      writeFileSync(join(dst, 'stale-deleted.txt'), 'remove me\n', 'utf8');

      const tarBuf = packDirectoryToTar(src, { exclude: new Set(['.git']) });
      const res = extractTarSafely(tarBuf, dst, { preserveTopEntries: new Set(['.git']) });

      assert.equal(res.filesExtracted, 2);
      assert.equal(readFileSync(join(dst, '.git'), 'utf8'), 'gitdir: D:/host/real/worktree\n');
      assert.equal(existsSync(join(dst, 'stale-deleted.txt')), false, 'Deleted container files must be removed from host mirror');
      assert.equal(
        readFileSync(
          join(dst, 'very-long-directory-segment-alpha-0123456789', 'nested-segment-beta-0123456789', '中文目录', '超长文件名-验证PAX扩展头-report-0123456789abcdef.txt'),
          'utf8',
        ),
        'hello pax 中文\n',
      );

      // Atomic validation: malicious archives must throw AND keep `dst/keep.txt` intact!
      const badArchives = [
        Buffer.concat([buildRawTarHeader({ name: '../escape.txt', typeflag: '0' }), Buffer.alloc(1024)]),
        Buffer.concat([buildRawTarHeader({ name: '/etc/passwd', typeflag: '0' }), Buffer.alloc(1024)]),
        Buffer.concat([buildRawTarHeader({ name: 'C:/Windows/win.ini', typeflag: '0' }), Buffer.alloc(1024)]),
        Buffer.concat([buildRawTarHeader({ name: 'a\\b.txt', typeflag: '0' }), Buffer.alloc(1024)]),
        Buffer.concat([buildRawTarHeader({ name: 'leak.txt', typeflag: '2', linkname: '/etc/passwd' }), Buffer.alloc(1024)]),
        Buffer.concat([buildRawTarHeader({ name: 'sub/leak.txt', typeflag: '2', linkname: '../../outside' }), Buffer.alloc(1024)]),
        Buffer.concat([buildRawTarHeader({ name: 'hl.txt', typeflag: '1', linkname: 'keep.txt' }), Buffer.alloc(1024)]),
        Buffer.concat([buildRawTarHeader({ name: 'devnull', typeflag: '3' }), Buffer.alloc(1024)]),
      ];
      for (const bad of badArchives) {
        assert.throws(() => extractTarSafely(bad, dst), CoreError);
      }
      assert.equal(readFileSync(join(dst, 'keep.txt'), 'utf8'), 'v1\n', 'Rejected tar must never wipe destination');

      // Internal safe relative symlink is skipped cleanly without throwing EPERM on Windows.
      const internalSym = Buffer.concat([
        buildRawTarHeader({ name: 'sub/link.txt', typeflag: '2', linkname: '../keep.txt' }),
        Buffer.alloc(1024),
      ]);
      const symRes = extractTarSafely(internalSym, dst, { cleanTarget: false });
      assert.deepEqual(symRes.skippedInternalSymlinks, ['sub/link.txt']);
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(dst, { recursive: true, force: true });
    }
  });

  it('T1ContainerSandboxProvider enforces D7 hardened flags, --network none for Verifier, name-only -e envRefs, WSLENV & non-Linux rejection', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'agentos-t1-flags-'));
    writeFileSync(join(workDir, 'app.ts'), 'export const x = 1;\n', 'utf8');
    const execCalls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
    const spawnCalls: Array<{ args: string[]; env?: NodeJS.ProcessEnv }> = [];
    let osType = 'linux';

    const makeRunner = (wslDistro: string | null): DockerCommandRunner => ({
      backend: wslDistro ? 'wsl-docker' : 'docker',
      wslDistro,
      async exec(args: readonly string[], options?: DockerExecOptions): Promise<DockerExecResult> {
        execCalls.push({ args: [...args], env: options?.env });
        if (args[0] === 'version') {
          return { exitCode: 0, stdout: Buffer.from(`29.9.2|${osType}\n`), stderr: Buffer.alloc(0) };
        }
        if (args[0] === 'image' && args[1] === 'inspect') {
          return { exitCode: args[2] === DEFAULT_DSH_IMAGE ? 0 : 1, stdout: Buffer.from('[]'), stderr: Buffer.alloc(0) };
        }
        if (args[0] === 'cp') {
          return { exitCode: 0, stdout: packDirectoryToTar(workDir), stderr: Buffer.alloc(0) };
        }
        return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      },
      spawn(args: readonly string[], options?: DockerSpawnOptions): ChildProcess {
        spawnCalls.push({ args: [...args], env: options?.env });
        return createFakeChildProcess(0, 'ok\n');
      },
      async close() {},
    });

    const fakeEnv: NodeJS.ProcessEnv = {
      PATH: process.env.PATH,
      DEEPSEEK_API_KEY: 'sk-test-declared-only',
      UNRELATED_SECRET_TOKEN: 'sk-test-must-never-leak',
      FEISHU_APP_SECRET: 'feishu-must-never-leak',
    };

    try {
      const provider = new T1ContainerSandboxProvider({
        runner: makeRunner('Ubuntu'),
        instanceTag: 'inst-alpha',
        sourceEnv: fakeEnv,
        now: () => 1_700_000_000_000,
      });

      const h = await provider.health([DEFAULT_DSH_IMAGE, DEFAULT_VERIFIER_IMAGE]);
      assert.equal(h.available, true);
      assert.equal(h.backend, 'wsl-docker');
      assert.equal(h.wslDistro, 'Ubuntu');
      assert.equal(h.images[DEFAULT_DSH_IMAGE], true);
      assert.equal(h.images[DEFAULT_VERIFIER_IMAGE], false);

      // 1. Agent container provisioning & exec env hygiene
      const agentLease = await provider.provision({
        runId: 'run-agent-1',
        role: 'agent',
        hostMirrorPath: workDir,
        image: DEFAULT_DSH_IMAGE,
        container: { cpus: 2, memoryMb: 1024, pidsLimit: 256, tmpfsMb: 128 },
      });
      const runCall = execCalls.find((c) => c.args[0] === 'run' && c.args[1] === '-d')!;
      assert.ok(runCall, 'Expected docker run -d call');
      const joined = runCall.args.join(' ');
      assert.match(joined, /--read-only/);
      assert.match(joined, /--cap-drop ALL/);
      assert.match(joined, /--security-opt no-new-privileges:true/);
      assert.match(joined, /--user 1000:1000/);
      assert.match(joined, /--init/);
      assert.match(joined, /--network bridge/);
      assert.match(joined, /--cpus 2/);
      assert.match(joined, /--memory 1024m --memory-swap 1024m/);
      assert.match(joined, /--pids-limit 256/);
      assert.match(joined, /--tmpfs \/tmp:rw,nosuid,nodev,size=128m/);
      assert.match(joined, /--mount type=volume,src=agentos-vol-/);
      assert.equal(joined.includes('type=bind'), false, 'Agent container must have ZERO host directory bind mounts');
      assert.equal(joined.includes('sk-test-'), false, 'Secrets must NEVER appear in docker run argv');
      assert.equal(joined.includes('DEEPSEEK_API_KEY'), false, 'API key must NOT be persisted in docker run container env');

      agentLease.spawnProcess('dsh', ['acp'], { envRefs: ['DEEPSEEK_API_KEY'] });
      const execSpawn = spawnCalls[0]!;
      assert.equal(execSpawn.args.includes('DEEPSEEK_API_KEY'), true, 'Expected name-only -e DEEPSEEK_API_KEY');
      assert.equal(execSpawn.args.some((a) => a.includes('sk-test-declared-only')), false, 'Secret value must NEVER appear in CLI argv');
      assert.equal(execSpawn.env?.DEEPSEEK_API_KEY, 'sk-test-declared-only');
      assert.equal(execSpawn.env?.UNRELATED_SECRET_TOKEN, undefined);
      assert.equal(execSpawn.env?.FEISHU_APP_SECRET, undefined);
      assert.equal(execSpawn.env?.WSLENV, 'DEEPSEEK_API_KEY', 'WSLENV must forward ONLY declared envRefs');
      await agentLease.destroy();

      // 2. Verifier container ALWAYS forces `--network none`, zero `envRefs`, no syncToHost, and WSL mount path conversion
      execCalls.length = 0;
      spawnCalls.length = 0;
      const verLease = await provider.provision({
        runId: 'run-ver-1',
        role: 'verifier',
        hostMirrorPath: workDir,
        image: DEFAULT_VERIFIER_IMAGE,
        readOnlyMounts: [{ hostPath: 'D:\\Repo\\node_modules', containerRelPath: 'node_modules' }],
      });
      const verRun = execCalls.find((c) => c.args[0] === 'run' && c.args[1] === '-d')!;
      const verJoined = verRun.args.join(' ');
      assert.match(verJoined, /--network none/);
      assert.match(verJoined, /type=bind,src=\/mnt\/d\/Repo\/node_modules,dst=\/workspace\/node_modules,readonly/);
      await verLease.runCommand('npm', ['test'], { timeoutMs: 5_000, envRefs: ['DEEPSEEK_API_KEY'] });
      const verSpawn = spawnCalls[0]!;
      assert.equal(verSpawn.args.includes('DEEPSEEK_API_KEY'), false, 'Verifier must NEVER receive envRefs even if caller passes them');
      assert.equal(verSpawn.env?.DEEPSEEK_API_KEY, undefined);
      const syncNoop = await verLease.syncToHost(workDir);
      assert.equal(syncNoop.filesExtracted, 0);
      assert.equal(execCalls.some((c) => c.args[0] === 'cp'), false, 'Verifier must NEVER export changes back to host');
      await verLease.destroy();

      // 3. Reject Windows container engine mode honestly
      osType = 'windows';
      const winHealth = await provider.health();
      assert.equal(winHealth.available, false);
      assert.match(winHealth.error ?? '', /Linux containers/i);

      // 4. UTF-16LE WSL stderr decoding & distro validation & D8 presets check
      const utf16Banner = Buffer.concat([Buffer.from('wsl: warning\n', 'utf16le'), Buffer.from('daemon down sk-1234567890abcdef12345678', 'utf8')]);
      const decoded = decodeWslAwareError(utf16Banner);
      assert.match(decoded, /daemon down/);
      assert.equal(decoded.includes('sk-1234567890abcdef12345678'), false);
      assert.throws(() => validateWslDistro('Ubuntu; rm -rf /'), CoreError);
      assert.equal(buildDockerExecEnv(['DEEPSEEK_API_KEY', 'BAD;KEY'], undefined, false, fakeEnv).injectedRefs.length, 1);

      const presets = buildDomesticPresets(workDir);
      assert.equal(presets.length, 4, 'D8: keep exactly the 4 existing domestic presets');
      const dshPreset = presets.find((p) => p.id === 'dsh-v41-flash')!;
      assert.equal(dshPreset.input.policy?.sandboxMode, 'container');
      assert.equal(dshPreset.input.policy?.container?.image, DEFAULT_DSH_IMAGE);
      assert.equal(dshPreset.input.policy?.container?.command, 'dsh');
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  it('enforces D9 fail-closed 409 across submitTask, RunExecutor, EvalBench, ACP blind-reviewer, and probe when Docker is down while T0 works, and runs T1 end-to-end when ready', async () => {
    const repoDir = initTempGitRepo('agentos-t1-e2e-repo-');
    const mockDir = mkdtempSync(join(tmpdir(), 'agentos-t1-mock-'));
    const mockScript = writeMockAcpScript(mockDir);
    const storage = openMemoryStorage();

    // Verify POSIX path effect classification on Windows host
    assert.equal(classifyEffectClass('read_file', { path: '/workspace/src/a.ts' }, repoDir, { posixRoot: '/workspace' }), 'in-worktree');
    assert.equal(classifyEffectClass('read_file', { path: '/tmp/dsh-1.txt' }, repoDir, { posixRoot: '/workspace' }), 'in-worktree');
    assert.equal(classifyEffectClass('read_file', { path: '/etc/passwd' }, repoDir, { posixRoot: '/workspace' }), 'external-effect');

    // Pure gate matrix assertions for D9
    const bypassCaps = {
      harnessId: 'dsh-v41-flash',
      versionId: '0.2.2-rc.5',
      env: 'linux' as const,
      measured: true,
      fsDelegate: false,
      directDiskWriteBypass: true,
      terminalDelegate: false,
      sessionLoad: false,
      sessionResume: false,
      measuredAt: 1,
      evidenceRef: 'test',
    };
    const gDown = evaluateCapabilityGate({
      adapterKind: 'acp',
      acceptanceKind: 'evidence-review',
      capabilities: bypassCaps,
      harnessPolicy: { allowDirectDiskWrite: true, sandboxMode: 'container' },
      agentRequireApproval: false,
      sandboxAvailable: false,
    });
    assert.equal(gDown.allowed, false);
    if (!gDown.allowed) assert.equal(gDown.denial, 'sandbox_unavailable');

    const gMissingImg = evaluateCapabilityGate({
      adapterKind: 'acp',
      acceptanceKind: 'evidence-review',
      capabilities: bypassCaps,
      harnessPolicy: { allowDirectDiskWrite: true, sandboxMode: 'container' },
      agentRequireApproval: false,
      sandboxAvailable: true,
      sandboxImageReady: false,
      requiredImage: DEFAULT_DSH_IMAGE,
    });
    assert.equal(gMissingImg.allowed, false);
    if (!gMissingImg.allowed) assert.equal(gMissingImg.denial, 'sandbox_image_missing');

    const gUnmeasured = evaluateCapabilityGate({
      adapterKind: 'acp',
      acceptanceKind: 'evidence-review',
      capabilities: { ...bypassCaps, measured: false },
      harnessPolicy: { allowUnmeasured: true },
      agentRequireApproval: false,
      sandboxAvailable: false,
    });
    assert.equal(gUnmeasured.allowed, false);
    if (!gUnmeasured.allowed) assert.equal(gUnmeasured.denial, 'sandbox_unavailable');

    const adapters = new RuntimeAdapterRegistry();
    adapters.register(new AcpAdapter());
    adapters.register(new ProposalAdapter());
    adapters.register(new FakeDeterministicAdapter());

    const lifecycleOrder: string[] = [];
    let t1Online = false;
    let t1ImageReady = true;
    const verifierRolesSeen: string[] = [];

    const switchableT1: SandboxProvider = {
      tier: 'T1-container',
      backend: 'mock',
      async health(requiredImages = []): Promise<SandboxHealthReport> {
        const images: Record<string, boolean> = {};
        for (const img of requiredImages) images[img] = t1Online && t1ImageReady;
        return {
          available: t1Online,
          tier: 'T1-container',
          backend: 'mock',
          wslDistro: null,
          serverVersion: t1Online ? '29.9.2-mock' : null,
          osType: t1Online ? 'linux' : null,
          images,
          ...(t1Online ? {} : { error: 'Docker stopped' }),
          checkedAt: Date.now(),
        };
      },
      async probeImageCommandVersion(): Promise<string> {
        return 'mock-dsh 0.2.2-rc.5';
      },
      async provision(spec: SandboxProvisionSpec): Promise<SandboxLease> {
        lifecycleOrder.push(`provision:${spec.role}`);
        if (spec.role === 'verifier') verifierRolesSeen.push(spec.role);
        const containerFs = mkdtempSync(join(tmpdir(), 'agentos-mock-vol-'));
        const tar = packDirectoryToTar(spec.hostMirrorPath, { exclude: new Set(['.git']) });
        extractTarSafely(tar, containerFs, { cleanTarget: true });
        return {
          id: 'mock12345678',
          tier: 'T1-container',
          role: spec.role,
          containerName: `agentos-${spec.role}-mock12345678`,
          volumeName: 'agentos-vol-mock12345678',
          workspacePath: '/workspace',
          hostMirrorPath: spec.hostMirrorPath,
          networkMode: spec.role === 'verifier' ? 'none' : 'bridge',
          readOnlyWorkspace: spec.readOnlyWorkspace === true,
          image: spec.image ?? DEFAULT_DSH_IMAGE,
          spawnProcess(_cmd, args) {
            return spawn(process.execPath, [mockScript, ...args], {
              cwd: containerFs,
              env: { ...process.env, MOCK_CONTAINER_FS: containerFs },
              stdio: ['pipe', 'pipe', 'pipe'],
              windowsHide: true,
            });
          },
          async runCommand() {
            return { exitCode: 0, output: 'verified inside mock T1 --network none' };
          },
          async readFile(rel) {
            return readFileSync(resolve(containerFs, rel), 'utf8');
          },
          async writeFile(rel, content) {
            writeFileSync(resolve(containerFs, rel), content, 'utf8');
          },
          async stopProcesses() {
            lifecycleOrder.push(`stop:${spec.role}`);
          },
          async syncToHost(targetDir = spec.hostMirrorPath) {
            lifecycleOrder.push(`sync:${spec.role}`);
            if (spec.role === 'verifier' || spec.readOnlyWorkspace) {
              return { filesExtracted: 0, bytesExtracted: 0, skippedInternalSymlinks: [] };
            }
            const outTar = packDirectoryToTar(containerFs, { exclude: new Set(['.git']) });
            return extractTarSafely(outTar, targetDir, { preserveTopEntries: new Set(['.git']) });
          },
          async destroy() {
            lifecycleOrder.push(`destroy:${spec.role}`);
            rmSync(containerFs, { recursive: true, force: true });
          },
        };
      },
      async reconcileOrphans() {
        return { ranAt: Date.now(), skipped: !t1Online, removedContainers: [], removedVolumes: [], errors: [] };
      },
      async inspectResources(_a, nowMs) {
        return {
          measuredAt: nowMs,
          available: t1Online,
          backend: 'mock',
          wslDistro: null,
          serverVersion: t1Online ? '29.9.2-mock' : null,
          instanceTag: 'test-inst',
          containersCount: 0,
          activeContainersCount: 0,
          orphanContainersCount: 0,
          volumesCount: 0,
          orphanVolumesCount: 0,
          containers: [],
          volumes: [],
        };
      },
      async gcOrphans(_a, opts) {
        return {
          ranAt: opts.nowMs,
          dryRun: opts.dryRun,
          skipped: !t1Online,
          candidateContainers: 0,
          candidateVolumes: 0,
          removedContainers: [],
          removedVolumes: [],
          errors: [],
        };
      },
      async close() {},
    };

    const sandbox = new SandboxManager({ t1Provider: switchableT1, instanceTag: 'test-inst', healthCacheTtlMs: 0 });
    const core = new ControlPlane(storage, adapters, { allowedRoots: [repoDir], sandbox });
    const srv = await startServer(core, { port: 0, token: 'test-t1-token' });
    const headers = { Authorization: 'Bearer test-t1-token', 'Content-Type': 'application/json' };

    try {
      const proj = await core.registerProject(repoDir, 't1-proj');
      const dsh = core.harnesses.create({
        id: 'dsh-t1',
        adapterKind: 'acp',
        name: 'DSH T1',
        binOrUrl: 'dsh',
        args: ['acp'],
        envRefs: ['DEEPSEEK_API_KEY'],
        policy: {
          modelFamily: 'deepseek',
          sandboxMode: 'container',
          container: { image: DEFAULT_DSH_IMAGE, command: 'dsh' },
          allowDirectDiskWrite: true,
        },
      });
      core.harnesses.recordCapabilities({
        harnessId: dsh.harnessId,
        versionId: 'mock-dsh 0.2.2-rc.5',
        env: 'linux',
        fsDelegate: false,
        directDiskWriteBypass: true,
        terminalDelegate: false,
        sessionLoad: false,
        sessionResume: false,
        evidenceRef: 'test/t1',
      });
      core.harnesses.create({
        id: 'fake-t0',
        adapterKind: 'fake',
        name: 'Fake T0',
        binOrUrl: 'fake',
        policy: { modelFamily: 'qwen' },
      });

      // Invalid policy.container.image is rejected with 422 at API boundary
      const badImgRes = await fetch(`${srv.origin}/api/v1/harnesses`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          adapterKind: 'acp',
          name: 'Bad Img',
          binOrUrl: 'dsh',
          policy: { sandboxMode: 'container', container: { image: 'bad image; rm -rf /' } },
        }),
      });
      assert.equal(badImgRes.status, 422);

      // 1. Docker DOWN -> POST /api/v1/tasks returns HTTP 409 sandbox_unavailable immediately
      const subRes = await fetch(`${srv.origin}/api/v1/tasks`, {
        method: 'POST',
        headers: { ...headers, 'Idempotency-Key': 't1-down-task-1' },
        body: JSON.stringify({
          projectId: proj.id,
          title: 'Should block 409',
          description: 'Run dsh while Docker stopped',
          harnessId: 'dsh-t1',
          acceptanceKind: 'evidence-review',
        }),
      });
      assert.equal(subRes.status, 409);
      const subBody = (await subRes.json()) as { error: string; code?: string };
      assert.match(subBody.error, /Docker/i);

      // 2. Docker DOWN -> probeHarnessCapabilities throws 409 sandbox_unavailable
      await assert.rejects(
        () => core.probeHarnessCapabilities('dsh-t1'),
        (err: unknown) => err instanceof CoreError && err.status === 409 && err.denial === 'sandbox_unavailable',
      );

      // 3. Docker DOWN -> EvalBench batch preflight blocks with 409 sandbox_unavailable
      const suite = core.evals.createSuite({
        projectId: proj.id,
        name: 'T1 Gate Suite',
        cases: [{ title: 'c1', description: 'edit', checks: [{ kind: 'file_changed', path: 't1-out.ts' }] }],
      });
      await assert.rejects(
        () => core.evals.runBatch(suite.suite.id, { variants: [{ label: 'dsh', harnessId: 'dsh-t1' }] }),
        (err: unknown) => err instanceof CoreError && err.status === 409 && err.denial === 'sandbox_unavailable',
      );

      // 4. Docker DOWN -> ACP Tier 2 blind reviewer fails closed (zero host execution!)
      const head = await core.ledger.headSha(repoDir);
      const baseTree = await core.ledger.treeShaForCommit(repoDir, head);
      const brDown = await runBlindReview(
        {
          harnesses: core.harnesses.list(),
          adapters,
          ledger: core.ledger,
          sandbox,
          listCapabilities: (id) => core.harnesses.listCapabilities(id),
          now: Date.now,
        },
        {
          deliveryMode: 'code',
          title: 'Blind check',
          contractDescription: 'Check diff',
          acceptance: 'ok',
          scopePaths: [],
          changedFiles: ['index.ts'],
          diffText: '+export const y = 2;',
          tier1Results: [],
          workspaceRoot: repoDir,
          baseSha: head,
          targetTreeSha: baseTree,
          authorFamilies: ['qwen'],
          pinnedReviewerHarnessId: 'dsh-t1',
          round: 1,
        },
      );
      assert.equal(brDown.status, 'error');
      assert.match(brDown.summary, /sandbox_unavailable/i);
      assert.equal(lifecycleOrder.length, 0, 'No container or host process should have spawned while Docker was down');

      // 5. Docker DOWN -> Verifier container command check fails closed with sandbox_unavailable
      const verDown = await evaluateChecksAgainstSnapshot({
        ledger: core.ledger,
        workspaceRoot: repoDir,
        runBase: head,
        resultTreeSha: baseTree,
        diff: { diff: '', changedFiles: [], ignoredTouched: [] },
        checks: [{ kind: 'command', command: 'npm', args: ['test'] }],
        fallbackScopePaths: [],
        sandbox,
        verifierSandbox: { mode: 'container', image: DEFAULT_VERIFIER_IMAGE },
      });
      assert.equal(verDown[0]?.passed, false);
      assert.match(verDown[0]?.detail ?? '', /sandbox_unavailable/i);

      // 6. Docker DOWN -> T0 harness (`fake-t0`) still succeeds cleanly without Docker!
      const t0Task = await core.submitTask({
        projectId: proj.id,
        title: 'T0 ok without docker',
        description: 'Run fake harness on T0',
        harnessId: 'fake-t0',
        acceptanceKind: 'evidence-review',
      }, 't0-still-works-1');
      await core.waitForIdle();
      const t0Run = core.getRun(t0Task.runId);
      assert.equal(t0Run.state, 'succeeded');
      assert.equal(t0Run.sandbox_tier, 'T0-worktree');

      // 7. Docker UP but image MISSING -> 409 sandbox_image_missing
      t1Online = true;
      t1ImageReady = false;
      await assert.rejects(
        () => core.submitTask({
          projectId: proj.id,
          title: 'Missing image',
          description: 'edit',
          harnessId: 'dsh-t1',
          acceptanceKind: 'evidence-review',
        }, 't1-missing-img-1'),
        (err: unknown) => err instanceof CoreError && err.status === 409 && err.denial === 'sandbox_image_missing',
      );

      // 8. Persist verifierSandbox via API + run dsh-t1 end-to-end inside T1-container!
      t1ImageReady = true;
      const tpRes = await fetch(`${srv.origin}/api/v1/projects/${proj.id}/truth-profile`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          version: proj.version,
          checks: [{ kind: 'command', command: 'npm', args: ['test'] }],
          verifierSandbox: { mode: 'container', image: DEFAULT_VERIFIER_IMAGE, cpus: 1, memoryMb: 512 },
        }),
      });
      assert.equal(tpRes.status, 200);
      const tpBody = (await tpRes.json()) as { profile: { verifierSandbox?: { mode: string; cpus?: number } } };
      assert.equal(tpBody.profile.verifierSandbox?.mode, 'container');
      assert.equal(tpBody.profile.verifierSandbox?.cpus, 1);

      const t1Task = await core.submitTask({
        projectId: proj.id,
        title: 'T1 isolated dsh run',
        description: 'Create t1-out.ts',
        harnessId: 'dsh-t1',
        acceptanceKind: 'evidence-review',
      }, 't1-ok-run-1');
      await core.waitForIdle();
      const t1Run = core.getRun(t1Task.runId);
      assert.equal(t1Run.state, 'succeeded', `Expected T1 run to succeed, got: ${t1Run.error}`);
      assert.equal(t1Run.sandbox_tier, 'T1-container');
      assert.equal(t1Run.write_enforcement, 'container-isolated');

      const diff = await core.getRunDiff(t1Run.id);
      assert.equal(diff.sandboxTier, 'T1-container');
      assert.match(diff.diff, /export const cwd = "\/workspace";/);

      const verdict = core.getRunTruthVerdict(t1Run.id);
      assert.ok(verdict);
      assert.equal(verdict.verdict, 'green', `Expected green inside T1 without write_fence_bypassed, got: ${verdict.reasons.join(',')}`);
      assert.equal(verdict.negativeScope.verifierSandboxTier, 'T1-container');
      assert.equal(verdict.negativeScope.verifierNetworkIsolated, true);
      assert.match(verdict.results[0]?.detail ?? '', /\[T1 --network none\]/);
      assert.deepEqual(verifierRolesSeen, ['verifier']);

      // 9. Timeout inside T1 calls stop -> sync (Table 10-1 salvage) -> destroy in order!
      lifecycleOrder.length = 0;
      core.harnesses.update('dsh-t1', 1, {
        args: ['acp', '--hang'],
        policy: {
          modelFamily: 'deepseek',
          sandboxMode: 'container',
          container: { image: DEFAULT_DSH_IMAGE, command: 'dsh' },
          allowDirectDiskWrite: true,
          idleTimeoutMs: 250,
          timeoutMs: 5000,
        },
      });
      const hangTask = await core.submitTask({
        projectId: proj.id,
        title: 'T1 idle timeout salvage',
        description: 'hang after writing file',
        harnessId: 'dsh-t1',
        acceptanceKind: 'evidence-review',
      }, 't1-hang-1');
      await core.waitForIdle();
      const hangRun = core.getRun(hangTask.runId);
      assert.equal(hangRun.state, 'interrupted');
      assert.ok(hangRun.result_tree_sha, 'Timeout checkpoint tree_sha must be salvaged from T1 volume');
      assert.deepEqual(lifecycleOrder, ['provision:agent', 'stop:agent', 'sync:agent', 'destroy:agent']);

      // 10. System sandbox API endpoints
      const sbRes = await fetch(`${srv.origin}/api/v1/system/sandbox?refresh=1`, { headers });
      assert.equal(sbRes.status, 200);
      const sbJson = (await sbRes.json()) as { health: SandboxHealthReport; securityBoundary: string };
      assert.equal(sbJson.health.available, true);
      assert.match(sbJson.securityBoundary, /--network none/);

      const gcRes = await fetch(`${srv.origin}/api/v1/system/sandbox/gc`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ dryRun: true }),
      });
      assert.equal(gcRes.status, 200);
    } finally {
      await srv.close();
      await core.shutdown();
      storage.close();
      rmSync(repoDir, { recursive: true, force: true });
      rmSync(mockDir, { recursive: true, force: true });
    }
  });

  it('reconciles boot orphans and executes TTL-guarded container/volume GC scoped to instanceTag', async () => {
    const removedContainers: string[] = [];
    const removedVolumes: string[] = [];
    const nowMs = 1_700_000_900_000;
    const oldTs = nowMs - 30 * 60_000; // 30m old (past 10m cooldown)
    const freshTs = nowMs - 2 * 60_000; // 2m old (inside 10m cooldown)

    const runner: DockerCommandRunner = {
      backend: 'docker',
      wslDistro: null,
      async exec(args: readonly string[]): Promise<DockerExecResult> {
        if (args[0] === 'version') return { exitCode: 0, stdout: Buffer.from('29.9.2|linux\n'), stderr: Buffer.alloc(0) };
        if (args[0] === 'ps') {
          assert.ok(args.includes('label=agentos.instance=inst-scoped'), 'Must filter strictly by agentos.instance');
          const rows = [
            `agentos-agent-active|c1|running|${DEFAULT_DSH_IMAGE}|agent|run-live|${oldTs}`,
            `agentos-agent-cooling|c2|exited|${DEFAULT_DSH_IMAGE}|agent|run-dead-new|${freshTs}`,
            `agentos-agent-orphan|c3|exited|${DEFAULT_DSH_IMAGE}|agent|run-dead-old|${oldTs}`,
          ].join('\n');
          return { exitCode: 0, stdout: Buffer.from(rows + '\n'), stderr: Buffer.alloc(0) };
        }
        if (args[0] === 'volume' && args[1] === 'ls') {
          const rows = [
            `agentos-vol-active|run-live|${oldTs}`,
            `agentos-vol-cooling|run-dead-new|${freshTs}`,
            `agentos-vol-orphan|run-dead-old|${oldTs}`,
          ].join('\n');
          return { exitCode: 0, stdout: Buffer.from(rows + '\n'), stderr: Buffer.alloc(0) };
        }
        if (args[0] === 'rm') {
          removedContainers.push(args[2]!);
          return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
        }
        if (args[0] === 'volume' && args[1] === 'rm') {
          removedVolumes.push(args[3]!);
          return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
        }
        return { exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      },
      spawn() {
        return createFakeChildProcess(0);
      },
      async close() {},
    };

    const provider = new T1ContainerSandboxProvider({ runner, instanceTag: 'inst-scoped', now: () => nowMs });
    const active = new Set(['run-live']);

    const preview = await provider.gcOrphans(active, { dryRun: true, minAgeMs: 10 * 60_000, nowMs });
    assert.equal(preview.candidateContainers, 1);
    assert.equal(preview.candidateVolumes, 1);
    assert.equal(removedContainers.length, 0);

    const gc = await provider.gcOrphans(active, { dryRun: false, minAgeMs: 10 * 60_000, nowMs });
    assert.deepEqual(gc.removedContainers, ['agentos-agent-orphan']);
    assert.deepEqual(gc.removedVolumes, ['agentos-vol-orphan']);

    removedContainers.length = 0;
    removedVolumes.length = 0;
    const rec = await provider.reconcileOrphans(active);
    assert.deepEqual(rec.removedContainers, ['agentos-agent-cooling', 'agentos-agent-orphan']);
    assert.deepEqual(rec.removedVolumes, ['agentos-vol-cooling', 'agentos-vol-orphan']);
  });

  it('upgrades v200 -> v201 -> v202 -> v203 losslessly with byte-identical sqlite_schema, zero FK violations, and backup v2 round-trip', () => {
    assert.equal(SCHEMA_VERSION, 203);
    const dir = mkdtempSync(join(tmpdir(), 'agentos-v203-mig-'));
    const restoreDir = mkdtempSync(join(tmpdir(), 'agentos-v203-rst-'));
    const dbPath = join(dir, 'agentos.sqlite');
    try {
      const db = new DatabaseSync(dbPath);
      db.exec('PRAGMA foreign_keys = OFF');
      db.exec(SCHEMA_SQL);
      // Revert to exact v200 layout (no policy_rules*, no run_adjudications, old eval_*, old run_truth_verdicts, old task_runs)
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
      db.prepare("INSERT INTO projects VALUES ('p1','p1','Proj','D:/proj','active',1,'{}',?,?)").run(ts, ts);
      db.prepare("INSERT INTO harnesses VALUES ('h1','acp',1,1,?)").run(ts);
      db.prepare("INSERT INTO harness_revisions VALUES ('h1',1,'H1','dsh','[]','[]','{}',?)").run(ts);
      db.prepare("INSERT INTO sessions VALUES ('s1','p1','h1',NULL,NULL,'D:/wt',NULL,'open',?)").run(ts);
      db.prepare("INSERT INTO tasks VALUES ('t1','p1','s1','T','D','A','evidence-review','abc','completed',1,?)").run(ts);
      db.prepare(
        "INSERT INTO task_runs (id,project_id,task_id,session_id,attempt_no,run_base,harness_id,harness_version,harness_bin_version,state,instruction,created_at,write_enforcement) VALUES ('r1','p1','t1','s1',1,'abc','h1',1,'1.0','succeeded','do it',?,'client-fenced')",
      ).run(ts);
      db.prepare(
        "INSERT INTO run_truth_verdicts VALUES ('r1','t1','p1','tree1','green',1,1,'[\"all_checks_passed\"]','[]',10,0,?)",
      ).run(ts);

      migrateSchema(db);
      assert.equal(assertStorageSchema(db), 203);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

      const runRow = db.prepare("SELECT sandbox_tier, write_enforcement FROM task_runs WHERE id = 'r1'").get() as {
        sandbox_tier: string;
        write_enforcement: string;
      };
      assert.equal(runRow.sandbox_tier, 'T0-worktree');
      assert.equal(runRow.write_enforcement, 'client-fenced');

      // New T1 values accepted strictly by v202 CHECK constraints
      db.prepare(
        "INSERT INTO task_runs (id,project_id,task_id,session_id,attempt_no,run_base,harness_id,harness_version,harness_bin_version,state,instruction,created_at,write_enforcement,sandbox_tier) VALUES ('r2','p1','t1','s1',2,'abc','h1',1,'1.0','succeeded','do t1',?,'container-isolated','T1-container')",
      ).run(ts + 1);
      db.close();

      // Backup v2 round-trip on upgraded v202 DB
      const storage = openStorage(dir);
      const adapters = new RuntimeAdapterRegistry();
      const core = new ControlPlane(storage, adapters, {
        allowedRoots: [],
        sandbox: new SandboxManager({ t1Provider: makeOfflineT1Provider() }),
      });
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

  it('live Docker isolation check (10-1 parallel volumes + Verifier NetworkMode=none + envRefs only) [auto-skipped if Docker stopped]', async (t) => {
    const runner = new CliDockerRunner({ wslDistro: process.env.AGENTOS_DOCKER_WSL_DISTRO });
    const provider = new T1ContainerSandboxProvider({ runner, instanceTag: `live-test-${Date.now()}` });
    try {
      const candidates = [DEFAULT_VERIFIER_IMAGE, 'node:24-bookworm-slim', 'alpine:latest'];
      const h = await provider.health(candidates);
      if (!h.available) {
        t.skip(`Docker daemon is not running (${h.error ?? 'offline'}). Start Docker Desktop and re-run to execute live T1 isolation check.`);
        return;
      }
      const image = candidates.find((c) => h.images[c]);
      if (!image) {
        t.skip('No local Linux test image found (build agentos-t1-verifier:v1 via scripts/build-t1-images.ps1).');
        return;
      }

      const dirA = mkdtempSync(join(tmpdir(), 'agentos-live-a-'));
      const dirB = mkdtempSync(join(tmpdir(), 'agentos-live-b-'));
      writeFileSync(join(dirA, 'orders.csv'), 'day,total\nweekday,100\n', 'utf8');
      writeFileSync(join(dirB, 'orders.csv'), 'day,total\nweekend,250\n', 'utf8');
      process.env.AGENTOS_TEST_ALLOWED_KEY = 'allowed-secret-value';
      process.env.AGENTOS_TEST_DECOY_KEY = 'decoy-secret-value';

      const [leaseA, leaseB] = await Promise.all([
        provider.provision({ runId: 'live-a', role: 'verifier', hostMirrorPath: dirA, image }),
        provider.provision({ runId: 'live-b', role: 'agent', hostMirrorPath: dirB, image }),
      ]);
      try {
        // Mutual volume isolation (how-agentic 10-1)
        const [aOut, bOut] = await Promise.all([
          leaseA.runCommand('cat', ['/workspace/orders.csv'], { timeoutMs: 10_000 }),
          leaseB.runCommand('cat', ['/workspace/orders.csv'], { timeoutMs: 10_000 }),
        ]);
        assert.match(aOut.output, /weekday,100/);
        assert.equal(aOut.output.includes('weekend'), false);
        assert.match(bOut.output, /weekend,250/);
        assert.equal(bOut.output.includes('weekday'), false);

        // Hardened inspect verification on Verifier container
        const insp = await runner.exec(['inspect', leaseA.containerName!], { timeoutMs: 10_000 });
        assert.equal(insp.exitCode, 0);
        const info = JSON.parse(insp.stdout.toString('utf8'))[0] as {
          HostConfig: { NetworkMode: string; ReadonlyRootfs: boolean; CapDrop: string[] };
          Mounts: Array<{ Type: string }>;
        };
        assert.equal(info.HostConfig.NetworkMode, 'none');
        assert.equal(info.HostConfig.ReadonlyRootfs, true);
        assert.ok(info.HostConfig.CapDrop.includes('ALL'));
        assert.ok(info.Mounts.every((m) => m.Type === 'volume'));

        // Agent receives ONLY declared envRefs, NEVER decoy secret
        const envCheck = await leaseB.runCommand('env', [], {
          timeoutMs: 10_000,
          envRefs: ['AGENTOS_TEST_ALLOWED_KEY'],
        });
        assert.match(envCheck.output, /AGENTOS_TEST_ALLOWED_KEY=allowed-secret-value/);
        assert.equal(envCheck.output.includes('decoy-secret-value'), false);
      } finally {
        delete process.env.AGENTOS_TEST_ALLOWED_KEY;
        delete process.env.AGENTOS_TEST_DECOY_KEY;
        await Promise.allSettled([leaseA.destroy(), leaseB.destroy()]);
        rmSync(dirA, { recursive: true, force: true });
        rmSync(dirB, { recursive: true, force: true });
      }
    } finally {
      await provider.close();
    }
  });
});
