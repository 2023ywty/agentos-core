import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { ControlPlane, evaluateCapabilityGate, evaluateTokenComparison } from '../src/core/control-plane.js';
import { CoreError } from '../src/domain/errors.js';
import { AcpAdapter } from '../src/runtime/acp-adapter.js';
import { RuntimeAdapterRegistry, type RuntimeStreamEvent } from '../src/runtime/adapter.js';
import { SandboxManager, type SandboxLease, type SandboxProvider, type SandboxProvisionSpec } from '../src/sandbox/index.js';
import { openStorage } from '../src/storage/database.js';
import { APPLICATION_ID, assertStorageSchema, migrateSchema, SCHEMA_VERSION } from '../src/storage/schema.js';
import { runGit } from '../src/workspace/safe-git.js';

/**
 * Mock ACP binary that:
 * - Touches a marker file on startup so tests can PROVE the binary was NEVER spawned when blocked by the gate.
 * - Directly writes `target.ts` on disk (bypassing `fs/write_text_file`) and emits configurable usage_update frames.
 */
const MOCK_BYPASS_ACP_JS = `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

if (process.argv.includes('--version')) {
  process.stdout.write('mock-acp 0.9.0\\n');
  process.exit(0);
}

const markerIdx = process.argv.indexOf('--marker');
if (markerIdx !== -1 && process.argv[markerIdx + 1]) {
  fs.writeFileSync(process.argv[markerIdx + 1], 'SPAWNED', 'utf8');
}
const usageModeIdx = process.argv.indexOf('--usage-mode');
const usageMode = usageModeIdx !== -1 ? process.argv[usageModeIdx + 1] : 'context-delta';

const rl = readline.createInterface({ input: process.stdin });
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'bypass-sess-1' } });
  } else if (msg.method === 'session/prompt') {
    // Directly mutate disk bypassing client fs/write_text_file!
    fs.writeFileSync(path.join(process.cwd(), 'target.ts'), 'export const bypassed = true;\\n', 'utf8');
    if (usageMode === 'context-delta-compaction') {
      // Simulate context window growth -> compaction drop -> post-compaction growth
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'usage_update', used: 4000, size: 128000 } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'usage_update', used: 7000, size: 128000 } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'usage_update', used: 2000, size: 128000 } } });
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'usage_update', used: 5500, size: 128000 } } });
    } else if (usageMode === 'provider-usage') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          update: {
            sessionUpdate: 'usage_update',
            _meta: { usage: { prompt_tokens: 1200, completion_tokens: 340 } },
          },
        },
      });
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', summary: 'Direct write completed' } });
  }
});
`;

describe('Capability Gate Enforcement, Schema v200 Defaults & Token Source Accounting', () => {
  it('initializes clean v200 schema with fail-closed direct_disk_write_bypass=1 default and rejects legacy v1 DBs', () => {
    const legacy = new DatabaseSync(':memory:');
    try {
      legacy.exec(`PRAGMA user_version = 1; PRAGMA application_id = ${APPLICATION_ID};`);
      assert.throws(() => migrateSchema(legacy), /Legacy AgentOS v1\.x/i);
    } finally {
      legacy.close();
    }

    const db = new DatabaseSync(':memory:');
    try {
      db.exec('PRAGMA foreign_keys = ON;');
      migrateSchema(db);
      assert.equal(assertStorageSchema(db), SCHEMA_VERSION);
      const ts = Date.now();
      db.prepare("INSERT INTO harnesses VALUES ('h-default', 'acp', 1, 1, ?)").run(ts);
      db.prepare(
        "INSERT INTO harness_capabilities (harness_id, version_id, env, fs_delegate, terminal_delegate, session_load, session_resume, measured_at, evidence_ref) VALUES ('h-default', '1.0.0', 'win32', 0, 0, 0, 1, ?, 'default-check')",
      ).run(ts);

      const row = db
        .prepare("SELECT direct_disk_write_bypass FROM harness_capabilities WHERE harness_id = 'h-default'")
        .get() as { direct_disk_write_bypass: number };
      assert.equal(row.direct_disk_write_bypass, 1, 'Capabilities must default fail-closed to direct_disk_write_bypass=1');
    } finally {
      db.close();
    }
  });

  it('blocks unmeasured and direct-disk-write-bypass ACP harnesses fail-closed before spawning child processes, and tags write_enforcement honestly when explicitly opted in', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-cap-gate-'));
    const repo = join(root, 'repo');
    const mockScript = join(root, 'mock-bypass-acp.cjs');
    const mockBin = join(root, process.platform === 'win32' ? 'mock-acp.cmd' : 'mock-acp.sh');
    const markerFile = join(root, 'spawned.marker');
    mkdirSync(repo, { recursive: true });
    writeFileSync(mockScript, MOCK_BYPASS_ACP_JS, 'utf8');
    if (process.platform === 'win32') {
      writeFileSync(mockBin, `@echo off\r\n"${process.execPath}" "${mockScript}" %*\r\n`, 'utf8');
    } else {
      writeFileSync(mockBin, `#!/bin/sh\nexec "${process.execPath}" "${mockScript}" "$@"\n`, { mode: 0o755 });
    }

    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.email', 'gate@agentos.local']);
    await runGit(repo, ['config', 'user.name', 'Gate']);
    writeFileSync(join(repo, 'target.ts'), 'export const bypassed = false;\n', 'utf8');
    writeFileSync(join(repo, 'doc.md'), '# Original\n', 'utf8');
    await runGit(repo, ['add', '-A']);
    await runGit(repo, ['commit', '-m', 'init']);

    const storage = openStorage(join(root, 'data'));
    const adapters = new RuntimeAdapterRegistry();
    adapters.register(new AcpAdapter());
    let t1Online = false;
    const mockT1Provider: SandboxProvider = {
      tier: 'T1-container',
      backend: 'mock',
      async health(requiredImages = []) {
        const images: Record<string, boolean> = {};
        for (const img of requiredImages) images[img] = t1Online;
        return {
          available: t1Online,
          tier: 'T1-container',
          backend: 'mock',
          wslDistro: null,
          serverVersion: t1Online ? 'mock' : null,
          osType: t1Online ? 'linux' : null,
          images,
          checkedAt: Date.now(),
        };
      },
      async provision(spec: SandboxProvisionSpec): Promise<SandboxLease> {
        return {
          id: 'capgate12345',
          tier: 'T1-container',
          role: spec.role,
          containerName: 'agentos-agent-capgate',
          volumeName: 'agentos-vol-capgate',
          workspacePath: spec.hostMirrorPath,
          hostMirrorPath: spec.hostMirrorPath,
          networkMode: 'bridge',
          readOnlyWorkspace: false,
          image: spec.image ?? 'agentos-t1-dsh:v1',
          spawnProcess(_cmd, args) {
            return spawn(process.execPath, [mockScript, ...args], {
              cwd: spec.hostMirrorPath,
              env: process.env,
              stdio: ['pipe', 'pipe', 'pipe'],
              windowsHide: true,
            });
          },
          async runCommand() {
            return { exitCode: 0, output: '' };
          },
          async readFile(rel) {
            return readFileSync(resolve(spec.hostMirrorPath, rel), 'utf8');
          },
          async writeFile(rel, content) {
            writeFileSync(resolve(spec.hostMirrorPath, rel), content, 'utf8');
          },
          async stopProcesses() {},
          async syncToHost() {
            return { filesExtracted: 0, bytesExtracted: 0, skippedInternalSymlinks: [] };
          },
          async destroy() {},
        };
      },
      async reconcileOrphans() {
        return { ranAt: Date.now(), skipped: true, removedContainers: [], removedVolumes: [], errors: [] };
      },
      async inspectResources(_a, nowMs) {
        return {
          measuredAt: nowMs,
          available: t1Online,
          backend: 'mock',
          wslDistro: null,
          serverVersion: null,
          instanceTag: 'capgate',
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
          skipped: true,
          candidateContainers: 0,
          candidateVolumes: 0,
          removedContainers: [],
          removedVolumes: [],
          errors: [],
        };
      },
      async close() {},
    };
    const core = new ControlPlane(storage, adapters, {
      allowedRoots: [root],
      maxConcurrentRuns: 2,
      sandbox: new SandboxManager({ t1Provider: mockT1Provider, healthCacheTtlMs: 0 }),
    });

    try {
      const proj = await core.registerProject(repo, 'Gate Repo');

      // 1. Unmeasured ACP harness -> MUST be blocked fail-closed BEFORE spawning!
      core.harnesses.create({
        id: 'acp-unmeasured',
        adapterKind: 'acp',
        name: 'Unmeasured ACP',
        binOrUrl: mockBin,
        args: ['--marker', markerFile],
      });
      const t1 = await core.submitTask({
        projectId: proj.id,
        title: 'Run on unmeasured ACP',
        description: 'Should fail-closed',
        acceptanceKind: 'evidence-review',
        harnessId: 'acp-unmeasured',
      }, 'gate-t1');
      await core.waitForIdle();
      const r1 = core.getRun(t1.runId);
      assert.equal(r1.state, 'failed');
      assert.match(r1.error ?? '', /unmeasured external harness/i);
      assert.equal(existsSync(markerFile), false, 'Unmeasured ACP child process must NOT be spawned');
      assert.ok(core.audit.list(20).some((e) => e.reason === 'capability_unmeasured' && e.run_id === r1.id));

      // 2. Measured bypassing harness (fs_delegate=0, direct_disk_write_bypass=1 like dsh-acp)
      //    WITHOUT allowDirectDiskWrite -> blocked on BOTH byte-review AND evidence-review!
      core.harnesses.create({
        id: 'acp-bypass',
        adapterKind: 'acp',
        name: 'Bypassing ACP (dsh-like)',
        binOrUrl: mockBin,
        args: ['--marker', markerFile, '--usage-mode', 'context-delta-compaction'],
      });
      core.harnesses.recordCapabilities({
        harnessId: 'acp-bypass',
        versionId: 'mock-acp 0.9.0',
        env: process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux',
        fsDelegate: false,
        directDiskWriteBypass: true,
        terminalDelegate: false,
        sessionLoad: false,
        sessionResume: true,
        evidenceRef: 'test/cap-gate',
      });

      // 2a. Blocked on byte-review (even if allowDirectDiskWrite were set, byte-review NEVER allows bypass!)
      const t2 = await core.submitTask({
        projectId: proj.id,
        title: 'Byte-review on bypassing ACP',
        description: 'Edit doc.md',
        paths: ['doc.md'],
        acceptanceKind: 'byte-review',
        harnessId: 'acp-bypass',
      }, 'gate-t2');
      await core.waitForIdle();
      const r2 = core.getRun(t2.runId);
      assert.equal(r2.state, 'failed');
      assert.match(r2.error ?? '', /blocked byte-review/i);
      assert.equal(existsSync(markerFile), false, 'Bypassing ACP must NEVER spawn for byte-review');

      // 2b. Blocked synchronously at submitTask on evidence-review without explicit T1/allowDirectDiskWrite opt-in
      await assert.rejects(
        () => core.submitTask({
          projectId: proj.id,
          title: 'Evidence-review without allowDirectDiskWrite',
          description: 'Edit target.ts',
          acceptanceKind: 'evidence-review',
          harnessId: 'acp-bypass',
        }, 'gate-t3'),
        (err: unknown) => err instanceof CoreError && err.status === 409 && err.code === 'capability_gate_blocked',
      );
      assert.equal(existsSync(markerFile), false, 'Bypassing ACP must NOT spawn without explicit allowDirectDiskWrite');
      assert.ok(core.audit.list(20).some((e) => e.reason === 'capability_gate_blocked'));

      // 2c. Upgrade harness with allowDirectDiskWrite=true -> STILL blocked when Agent.requireApproval=true!
      core.harnesses.update('acp-bypass', 1, {
        name: 'Bypassing ACP (allowDirectDiskWrite)',
        binOrUrl: mockBin,
        args: ['--marker', markerFile, '--usage-mode', 'context-delta-compaction'],
        policy: { allowDirectDiskWrite: true },
      });
      const fencedAgent = core.agents.create({
        projectId: proj.id,
        role: 'developer',
        name: 'Approval-Required Agent',
        defaultHarnessId: 'acp-bypass',
        instructions: 'Need per-write approval',
        requireApproval: true,
      });
      const t4 = await core.submitTask({
        projectId: proj.id,
        title: 'Agent with requireApproval=true on bypassing harness',
        description: 'Edit target.ts',
        acceptanceKind: 'evidence-review',
        agentId: fencedAgent.id,
      }, 'gate-t4');
      await core.waitForIdle();
      const r4 = core.getRun(t4.runId);
      assert.equal(r4.state, 'failed');
      assert.match(r4.error ?? '', /bypass client approval/i);
      assert.equal(existsSync(markerFile), false, 'Agent with requireApproval=true must block bypassing harness');

      // 2d. Decision D9: evidence-review with allowDirectDiskWrite=true MUST fail-closed (409) when T1 Docker is unavailable!
      await assert.rejects(
        () => core.submitTask({
          projectId: proj.id,
          title: 'Bypass without T1 Docker must fail-closed',
          description: 'Edit target.ts',
          acceptanceKind: 'evidence-review',
          harnessId: 'acp-bypass',
        }, 'gate-t5-offline'),
        (err: unknown) => err instanceof CoreError && err.status === 409 && err.denial === 'sandbox_unavailable',
      );
      assert.equal(existsSync(markerFile), false, 'Bypassing ACP must NOT spawn on T0 when T1 Docker is offline');

      // 2e. Once T1 Docker sandbox is available -> ALLOWED inside T1, tagged container-isolated + context-delta compaction!
      t1Online = true;
      const t5 = await core.submitTask({
        projectId: proj.id,
        title: 'Bypass inside T1 container',
        description: 'Edit target.ts',
        acceptanceKind: 'evidence-review',
        harnessId: 'acp-bypass',
      }, 'gate-t5');
      await core.waitForIdle();
      const r5 = core.getRun(t5.runId);
      assert.equal(r5.state, 'succeeded', `Expected T1 run to succeed, got error: ${r5.error}`);
      assert.equal(existsSync(markerFile), true);
      assert.equal(r5.sandbox_tier, 'T1-container');
      assert.equal(r5.write_enforcement, 'container-isolated');
      assert.equal(r5.token_source, 'context-delta');
      // 4000 + (7000-4000) + (compaction to 2000 -> reset) + (5500-2000) = 10500
      assert.equal(r5.token_in, 10500);
      assert.equal(r5.token_out, 0);

      const diff5 = await core.getRunDiff(r5.id);
      assert.equal(diff5.sandboxTier, 'T1-container');
      assert.equal(diff5.writeEnforcement, 'container-isolated');
      assert.equal(diff5.tokenSource, 'context-delta');
      assert.match(diff5.diff, /\+export const bypassed = true;/);

      // 3. Measured client-fenced harness emitting provider-usage -> write_enforcement='client-fenced' & token_source='provider-usage'
      core.harnesses.create({
        id: 'acp-fenced',
        adapterKind: 'acp',
        name: 'Fenced ACP (codebuddy-like)',
        binOrUrl: mockBin,
        args: ['--usage-mode', 'provider-usage'],
      });
      core.harnesses.recordCapabilities({
        harnessId: 'acp-fenced',
        versionId: 'mock-acp 0.9.0',
        env: process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux',
        fsDelegate: true,
        directDiskWriteBypass: false,
        terminalDelegate: false,
        sessionLoad: true,
        sessionResume: false,
        evidenceRef: 'test/cap-gate',
      });
      const t6 = await core.submitTask({
        projectId: proj.id,
        title: 'Provider usage run',
        description: 'Edit target.ts',
        acceptanceKind: 'evidence-review',
        harnessId: 'acp-fenced',
      }, 'gate-t6');
      await core.waitForIdle();
      const r6 = core.getRun(t6.runId);
      assert.equal(r6.state, 'succeeded');
      assert.equal(r6.write_enforcement, 'client-fenced');
      assert.equal(r6.token_source, 'provider-usage');
      assert.equal(r6.token_in, 1200);
      assert.equal(r6.token_out, 340);

      // 4. Token comparability guard: same-source comparable, cross-source non-comparable!
      assert.deepEqual(evaluateTokenComparison([r6, r6]), {
        comparable: true,
        source: 'provider-usage',
        sources: ['provider-usage'],
      });
      assert.deepEqual(evaluateTokenComparison([r5, r5]), {
        comparable: true,
        source: 'context-delta',
        sources: ['context-delta'],
      });
      const cross = evaluateTokenComparison([r5, r6]);
      assert.equal(cross.comparable, false);
      assert.equal(cross.source, null);
      assert.deepEqual(cross.sources, ['context-delta', 'provider-usage']);

      // 5. Direct AcpAdapter defense-in-depth blocks byte-review when directDiskWriteBypass=true
      const directAdapter = new AcpAdapter();
      const directEvents: RuntimeStreamEvent[] = [];
      await assert.rejects(
        () =>
          directAdapter.run({
            runId: 'direct-block',
            worktreePath: repo,
            acceptanceKind: 'byte-review',
            instruction: 'edit doc',
            agentInstructions: '',
            skills: [],
            allowedPaths: ['doc.md'],
            nativeSessionId: null,
            resumeMode: 'fresh',
            harnessRevision: core.harnesses.current('acp-bypass'),
            capabilities: core.harnesses.lookupCapabilities(
              'acp-bypass',
              'mock-acp 0.9.0',
              process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux',
            ),
            permissions: { assertWriteFence: () => {}, requestToolApproval: async () => 'deny' },
            onEvent: (e) => directEvents.push(e),
            signal: new AbortController().signal,
          }),
        /ACP capability gate blocked byte-review/i,
      );

      // Pure unit check on evaluateCapabilityGate for proposal adapter (always readonly-proposal)
      assert.deepEqual(
        evaluateCapabilityGate({
          adapterKind: 'proposal',
          acceptanceKind: 'byte-review',
          capabilities: core.harnesses.lookupCapabilities('acp-unmeasured', '0.0.0', 'win32'),
          harnessPolicy: {},
          agentRequireApproval: true,
        }),
        { allowed: true, writeEnforcement: 'readonly-proposal', sandboxTier: 'T0-worktree' },
      );

      // Synchronous D9 preflight on submitTask rejects measured bypass=1 harness without T1 policy
      core.harnesses.create({
        id: 'acp-bypass-no-t1',
        adapterKind: 'acp',
        name: 'Measured bypass without T1 policy',
        binOrUrl: mockBin,
        policy: {},
      });
      core.harnesses.recordCapabilities({
        harnessId: 'acp-bypass-no-t1',
        versionId: 'mock-acp 0.9.0',
        env: process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux',
        fsDelegate: false,
        directDiskWriteBypass: true,
        terminalDelegate: false,
        sessionLoad: true,
        sessionResume: true,
        evidenceRef: 'test/cap-gate',
      });
      await assert.rejects(
        () => core.submitTask({
          projectId: proj.id,
          title: 'Sync D9 block',
          description: 'should fail at submit',
          acceptanceKind: 'evidence-review',
          harnessId: 'acp-bypass-no-t1',
        }, 'gate-sync-d9-block'),
        (err: unknown) => err instanceof CoreError && err.status === 409 && err.code === 'capability_gate_blocked',
      );
    } finally {
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
