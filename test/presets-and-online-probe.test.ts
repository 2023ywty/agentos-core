import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { startServer } from '../src/api/server.js';
import { ControlPlane } from '../src/core/control-plane.js';
import { initDomesticPresets } from '../src/core/presets.js';
import { AcpAdapter } from '../src/runtime/acp-adapter.js';
import { RuntimeAdapterRegistry } from '../src/runtime/adapter.js';
import { FakeDeterministicAdapter } from '../src/runtime/fake-adapter.js';
import { ProposalAdapter } from '../src/runtime/proposal-adapter.js';
import { openStorage } from '../src/storage/database.js';
import { installBrowserEnv } from './helpers/mini-dom.js';

const MOCK_PROBE_ACP_JS = `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const modeIdx = process.argv.indexOf('--mode');
const mode = modeIdx !== -1 ? process.argv[modeIdx + 1] : 'fenced';

if (process.argv.includes('--version')) {
  process.stdout.write('probe-mock-' + mode + ' 1.2.3\\n');
  process.exit(0);
}
if (mode === 'crash') {
  process.stderr.write('simulated crash on startup\\n');
  process.exit(1);
}

const rl = readline.createInterface({ input: process.stdin });
let nextReq = 100;
const pending = new Map();
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
function callClient(method, params) {
  return new Promise((resolve, reject) => {
    const id = nextReq++;
    pending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

rl.on('line', async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if ('id' in msg && !('method' in msg)) {
    const p = pending.get(msg.id);
    if (p) {
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    }
    return;
  }
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: mode === 'fenced'
          ? { loadSession: true }
          : { loadSession: false, sessionCapabilities: { resume: {} } },
      },
    });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'probe-sess-1' } });
  } else if (msg.method === 'session/load') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  } else if (msg.method === 'session/prompt') {
    if (mode === 'slow') {
      await new Promise((r) => setTimeout(r, 350));
    }
    if (mode === 'fenced' || mode === 'slow') {
      await callClient('fs/write_text_file', { path: 'probe-target.txt', content: 'probed\\n' });
    } else if (mode === 'bypass') {
      fs.writeFileSync(path.join(process.cwd(), 'probe-target.txt'), 'bypassed-disk\\n', 'utf8');
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`;

function makeWrapperBin(dir: string, name: string, scriptPath: string, mode: string): string {
  const binPath = join(dir, process.platform === 'win32' ? `${name}.cmd` : `${name}.sh`);
  if (process.platform === 'win32') {
    writeFileSync(binPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" --mode ${mode} %*\r\n`, 'utf8');
  } else {
    writeFileSync(binPath, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" --mode ${mode} "$@"\n`, { mode: 0o755 });
  }
  return binPath;
}

async function waitFor(fn: () => boolean, timeoutMs = 4000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe('Domestic Presets Initializer & Online Live Capability Prober (CLI, API & Harness Studio UI)', () => {
  it('initializes presets idempotently without fabricating capabilities, probes fenced/bypass/crashing/proposal harnesses accurately, guards single-flight, and updates Harness Studio UI live', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-presets-probe-'));
    const mockScript = join(root, 'mock-probe-acp.cjs');
    writeFileSync(mockScript, MOCK_PROBE_ACP_JS, 'utf8');
    const fencedBin = makeWrapperBin(root, 'acp-fenced', mockScript, 'fenced');
    const bypassBin = makeWrapperBin(root, 'acp-bypass', mockScript, 'bypass');
    const crashBin = makeWrapperBin(root, 'acp-crash', mockScript, 'crash');
    const slowBin = makeWrapperBin(root, 'acp-slow', mockScript, 'slow');

    // Fake local .tools dir so buildDomesticPresets detects local binaries cleanly
    const fakeToolsRoot = join(root, 'workspace');
    const toolsBin = join(fakeToolsRoot, '.tools', 'node_modules', '.bin');
    mkdirSync(toolsBin, { recursive: true });
    writeFileSync(join(toolsBin, process.platform === 'win32' ? 'dsh.cmd' : 'dsh'), '@echo off\r\n', 'utf8');
    writeFileSync(join(toolsBin, process.platform === 'win32' ? 'codebuddy.cmd' : 'codebuddy'), '@echo off\r\n', 'utf8');

    // Mock read-only Proposal HTTP endpoint
    const mockProposalHttp = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          output_text: JSON.stringify({
            summary: 'Probe proposal ok',
            edits: [{ path: 'probe.md', content: '# Probe\nOriginal line.\nProbe OK.\n' }],
          }),
          usage: { input_tokens: 50, output_tokens: 20 },
        }));
      });
    });
    await new Promise<void>((r) => mockProposalHttp.listen(0, '127.0.0.1', () => r()));
    const pAddr = mockProposalHttp.address();
    const proposalUrl = `http://127.0.0.1:${typeof pAddr === 'object' && pAddr ? pAddr.port : 0}/responses`;

    const storage = openStorage(join(root, 'data'));
    const adapters = new RuntimeAdapterRegistry();
    adapters.register(new AcpAdapter());
    adapters.register(new ProposalAdapter());
    adapters.register(new FakeDeterministicAdapter());
    const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 2 });
    const http = await startServer(core, { port: 0, toolsRoot: fakeToolsRoot });

    try {
      // 1. initDomesticPresets creates 4 presets (incl. local-qwen35-4b) idempotently & leaves capabilities unmeasured (fail-closed)
      const firstInit = await initDomesticPresets(core, { toolsRoot: fakeToolsRoot });
      assert.equal(firstInit.items.length, 4);
      assert.ok(firstInit.items.some((i) => i.harnessId === 'local-qwen35-4b'));
      assert.ok(firstInit.items.every((i) => i.action === 'created' && i.detectedBinary === true));
      assert.equal(core.harnesses.listCapabilities().length, 0, 'initDomesticPresets without --probe must NOT fabricate capability rows');

      const secondInit = await initDomesticPresets(core, { toolsRoot: fakeToolsRoot });
      assert.ok(secondInit.items.every((i) => i.action === 'existing' && i.version === 1));

      const forcedInit = await initDomesticPresets(core, { toolsRoot: fakeToolsRoot, forceUpdate: true, onlyIds: ['dsh-v41-flash'] });
      assert.equal(forcedInit.items.length, 1);
      assert.equal(forcedInit.items[0]!.action, 'updated');
      assert.equal(forcedInit.items[0]!.version, 2);

      // 2. Online ACP probe: fenced -> fs_delegate=1, direct_disk_write_bypass=0, session_load=1 + JSONL evidence
      core.harnesses.create({ id: 'probe-fenced', adapterKind: 'acp', name: 'Fenced Mock', binOrUrl: fencedBin });
      const fencedRes = await core.probeHarnessCapabilities('probe-fenced');
      assert.equal(fencedRes.report.ok, true);
      assert.equal(fencedRes.capabilities?.fsDelegate, true);
      assert.equal(fencedRes.capabilities?.directDiskWriteBypass, false);
      assert.equal(fencedRes.capabilities?.sessionLoad, true);
      assert.ok(existsSync(fencedRes.report.evidenceRef), 'Probe trace JSONL artifact must exist on disk');

      // 3. Online ACP probe: bypass -> fs_delegate=0, direct_disk_write_bypass=1, session_resume=1
      core.harnesses.create({ id: 'probe-bypass', adapterKind: 'acp', name: 'Bypass Mock', binOrUrl: bypassBin });
      const bypassRes = await core.probeHarnessCapabilities('probe-bypass');
      assert.equal(bypassRes.report.ok, true);
      assert.equal(bypassRes.capabilities?.fsDelegate, false);
      assert.equal(bypassRes.capabilities?.directDiskWriteBypass, true);
      assert.equal(bypassRes.capabilities?.sessionResume, true);

      // 4. Crashing ACP binary -> report.ok=false, NO capability row written (remains fail-closed!)
      core.harnesses.create({ id: 'probe-crash', adapterKind: 'acp', name: 'Crash Mock', binOrUrl: crashBin });
      const crashRes = await core.probeHarnessCapabilities('probe-crash');
      assert.equal(crashRes.report.ok, false);
      assert.equal(crashRes.capabilities, null);
      assert.equal(core.harnesses.listCapabilities('probe-crash').length, 0, 'Failed probe must NOT record capabilities');

      // 5. Single-flight guard rejects concurrent duplicate probes on same harness with 409
      core.harnesses.create({ id: 'probe-slow', adapterKind: 'acp', name: 'Slow Mock', binOrUrl: slowBin });
      const p1 = core.probeHarnessCapabilities('probe-slow');
      await waitFor(() => core.runtimeInfo().probingHarnesses.includes('probe-slow'), 1000, 'slow probe active');
      await assert.rejects(() => core.probeHarnessCapabilities('probe-slow'), /already running/i);
      const slowDone = await p1;
      assert.equal(slowDone.report.ok, true);

      // 6. ProposalAdapter read-only live probe records direct_disk_write_bypass=0
      core.harnesses.create({
        id: 'probe-prop',
        adapterKind: 'proposal',
        name: 'Local Mock Proposal',
        binOrUrl: proposalUrl,
        envRefs: [],
        policy: { model: 'mock-flash' },
      });
      const propRes = await core.probeHarnessCapabilities('probe-prop');
      assert.equal(propRes.report.ok, true);
      assert.equal(propRes.capabilities?.directDiskWriteBypass, false);

      // 7. Harness Studio UI DOM E2E: click "一键初始化国产预设" & click "在线实测探针" live!
      core.harnesses.create({ id: 'probe-fenced-ui', adapterKind: 'acp', name: 'UI Probe Target', binOrUrl: fencedBin });
      const indexHtmlPath = resolve(process.cwd(), 'src', 'api', 'public', 'index.html');
      const appJsUrl = pathToFileURL(resolve(process.cwd(), 'src', 'api', 'public', 'app.js')).href;
      const env = installBrowserEnv(http.origin, indexHtmlPath, `#access=${http.token}`);
      let ui: { boot: () => Promise<void>; resetForTest: () => void } | undefined;
      try {
        ui = (await import(appJsUrl)) as { boot: () => Promise<void>; resetForTest: () => void };
        ui.resetForTest();
        await ui.boot();
        env.document.querySelector('button[data-view="harnesses"]')!.click();

        // Click "一键初始化国产预设"
        const initBtn = env.document.querySelector('button[data-action="init-presets"]');
        assert.ok(initBtn, 'Should render 一键初始化国产预设 button in Harness Studio');
        initBtn!.click();
        await waitFor(
          () => env.document.getElementById('harnesses-list')!.textContent.includes('dsh-v41-flash'),
          3000,
          'presets rendered',
        );

        // Before probing probe-fenced-ui, it shows unmeasured (fail-closed)
        const matrixEl = env.document.getElementById('capabilities-matrix')!;
        const beforeRow = matrixEl.querySelectorAll('tr').find((r) => r.textContent.includes('probe-fenced-ui'));
        assert.ok(beforeRow && beforeRow.textContent.includes('unmeasured (fail-closed)'));

        // Click "在线实测探针" on probe-fenced-ui -> matrix row flips to measured + 0 (无绕过)!
        const probeBtn = env.document.querySelector('button[data-probe-harness="probe-fenced-ui"]');
        assert.ok(probeBtn, 'Should render 在线实测探针 button for probe-fenced-ui');
        probeBtn!.click();
        await waitFor(() => {
          const row = matrixEl.querySelectorAll('tr').find((r) => r.textContent.includes('probe-fenced-ui'));
          return Boolean(row && row.textContent.includes('measured') && row.textContent.includes('0 (无绕过)'));
        }, 6000, 'UI capabilities matrix updated to measured');
      } finally {
        ui?.resetForTest();
        env.restore();
      }
    } finally {
      await http.close();
      await core.shutdown();
      storage.close();
      await new Promise<void>((r) => mockProposalHttp.close(() => r()));
      rmSync(root, { recursive: true, force: true });
    }
  });
});
