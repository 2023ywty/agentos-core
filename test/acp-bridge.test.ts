import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { CoreError } from '../src/domain/errors.js';
import { AcpAdapter } from '../src/runtime/acp-adapter.js';
import type { HarnessRevision, MeasuredCapabilities } from '../src/domain/types.js';
import type { RuntimeStreamEvent } from '../src/runtime/adapter.js';
import { ProposalAdapter } from '../src/runtime/proposal-adapter.js';

const MOCK_ACP_SERVER_JS = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
let nextReqId = 100;
const pending = new Map();

function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
function callClient(method, params) {
  return new Promise((resolve, reject) => {
    const id = nextReqId++;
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
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-sess-1' } });
  } else if (msg.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working...' } } } });
    // 1. Read file via client fs/read_text_file
    const readRes = await callClient('fs/read_text_file', { path: 'hello.txt' });
    // 2. Write file via client fs/write_text_file
    await callClient('fs/write_text_file', { path: 'hello.txt', content: readRes.content + 'updated-by-acp\\n' });
    // 3. Try an external-effect command (git push) -> should be rejected by default!
    let externalDenied = false;
    try {
      await callClient('terminal/create', { command: 'git', args: ['push', 'origin', 'main'] });
    } catch {
      externalDenied = true;
    }
    // 4. Request permission for a local command
    const perm = await callClient('session/request_permission', {
      toolCall: { title: 'run_local_check', rawInput: { cmd: 'echo ok' } },
      options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }],
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', summary: 'externalDenied=' + externalDenied + ',perm=' + perm.outcome.optionId } });
  }
});
`;

describe('RuntimeAdapter protocol-agnostic bridge (AcpAdapter + ProposalAdapter)', () => {
  it('bridges ACP stdio JSON-RPC, classifies client-executed evidence, denies external-effect, and intercepts writes in byte-review', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-acp-bridge-'));
    const mockServer = join(root, 'mock-acp.cjs');
    const wt = join(root, 'wt');
    mkdirSync(wt, { recursive: true });
    writeFileSync(mockServer, MOCK_ACP_SERVER_JS, 'utf8');
    writeFileSync(join(wt, 'hello.txt'), 'init\n', 'utf8');

    const adapter = new AcpAdapter();
    const revision: HarnessRevision = {
      harnessId: 'mock-acp',
      adapterKind: 'acp',
      version: 1,
      enabled: true,
      name: 'Mock ACP',
      binOrUrl: process.execPath,
      args: [mockServer],
      envRefs: [],
      policy: { externalEffectDefault: 'deny', autoApproveInWorktree: false },
      createdAt: Date.now(),
    };
    const caps: MeasuredCapabilities = {
      harnessId: 'mock-acp',
      versionId: '1.0.0',
      env: 'win32',
      measured: true,
      fsDelegate: true,
      directDiskWriteBypass: false,
      terminalDelegate: true,
      sessionLoad: true,
      sessionResume: false,
      measuredAt: Date.now(),
      evidenceRef: 'test',
    };

    try {
      // 1. Agentic mode (`evidence-review`): writes go to worktree, external-effect denied
      const events: RuntimeStreamEvent[] = [];
      let fenceChecked = 0;
      const out = await adapter.run({
        runId: 'run-acp-1',
        worktreePath: wt,
        acceptanceKind: 'evidence-review',
        instruction: 'update hello',
        agentInstructions: '',
        skills: [],
        allowedPaths: ['hello.txt'],
        nativeSessionId: null,
        resumeMode: 'fresh',
        harnessRevision: revision,
        capabilities: caps,
        permissions: {
          assertWriteFence: () => { fenceChecked += 1; },
          requestToolApproval: async () => 'allow',
        },
        onEvent: (ev) => events.push(ev),
        signal: new AbortController().signal,
      });

      assert.equal(out.nativeSessionId, 'acp-sess-1');
      assert.match(out.summary, /externalDenied=true/);
      assert.match(out.summary, /perm=allow_once/);
      assert.equal(fenceChecked, 1);
      assert.equal(readFileSync(join(wt, 'hello.txt'), 'utf8'), 'init\nupdated-by-acp\n');
      assert.ok(events.some((e) => e.kind === 'tool_result' && e.evidenceSource === 'client-executed'));
      assert.ok(events.some((e) => e.kind === 'message' && e.evidenceSource === 'agent-claimed'));

      // 2. Proposal mode (`byte-review`): fs/write_text_file intercepted without mutating disk!
      writeFileSync(join(wt, 'hello.txt'), 'pristine\n', 'utf8');
      const propOut = await adapter.run({
        runId: 'run-acp-2',
        worktreePath: wt,
        acceptanceKind: 'byte-review',
        instruction: 'propose change',
        agentInstructions: '',
        skills: [],
        allowedPaths: ['hello.txt'],
        nativeSessionId: null,
        resumeMode: 'fresh',
        harnessRevision: revision,
        capabilities: caps,
        permissions: {
          assertWriteFence: () => {},
          requestToolApproval: async () => 'allow',
        },
        onEvent: () => {},
        signal: new AbortController().signal,
      });

      assert.equal(readFileSync(join(wt, 'hello.txt'), 'utf8'), 'pristine\n'); // Disk untouched!
      assert.deepEqual(propOut.proposedEdits, [{ path: 'hello.txt', content: 'pristine\nupdated-by-acp\n' }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('runs HTTP ProposalAdapter (non-ACP protocol) enforcing hard allowlist and zero disk mutation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-prop-http-'));
    writeFileSync(join(root, 'paper.md'), '# Draft\n', 'utf8');

    let mockResponseEdits: Array<{ path: string; content: string }> = [
      { path: 'paper.md', content: '# Final Paper\n' },
    ];
    const mockApi = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c.toString(); });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          output_text: JSON.stringify({
            summary: 'Polished heading',
            edits: mockResponseEdits,
          }),
          usage: { input_tokens: 120, output_tokens: 45 },
        }));
      });
    });

    await new Promise<void>((r) => mockApi.listen(0, '127.0.0.1', () => r()));
    const addr = mockApi.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;

    try {
      const adapter = new ProposalAdapter();
      const events: RuntimeStreamEvent[] = [];
      const out = await adapter.run({
        runId: 'run-prop-1',
        worktreePath: root,
        acceptanceKind: 'byte-review',
        instruction: 'polish paper',
        agentInstructions: 'be concise',
        skills: [],
        allowedPaths: ['paper.md'],
        nativeSessionId: null,
        resumeMode: 'fresh',
        harnessRevision: {
          harnessId: 'deepseek-prop',
          adapterKind: 'proposal',
          version: 1,
          enabled: true,
          name: 'DeepSeek Proposal',
          binOrUrl: `http://127.0.0.1:${port}/v1/responses`,
          args: [],
          envRefs: [],
          policy: { model: 'deepseek-flash' },
          createdAt: Date.now(),
        },
        capabilities: {
          harnessId: 'deepseek-prop',
          versionId: 'proposal-http:deepseek-flash',
          env: 'win32',
          measured: false,
          fsDelegate: false,
          directDiskWriteBypass: true,
          terminalDelegate: false,
          sessionLoad: false,
          sessionResume: false,
          measuredAt: null,
          evidenceRef: null,
        },
        permissions: { assertWriteFence: () => {}, requestToolApproval: async () => 'deny' },
        onEvent: (ev) => events.push(ev),
        signal: new AbortController().signal,
      });

      assert.equal(readFileSync(join(root, 'paper.md'), 'utf8'), '# Draft\n'); // Disk untouched!
      assert.deepEqual(out.proposedEdits, [{ path: 'paper.md', content: '# Final Paper\n' }]);
      assert.ok(events.some((e) => e.kind === 'usage' && e.tokenIn === 120 && e.tokenOut === 45));

      // Out-of-scope regression check (P0-2): adapter MUST reject undeclared edits with 422 file_scope!
      mockResponseEdits = [{ path: 'package.json', content: '{"hacked":true}\n' }];
      await assert.rejects(
        () => adapter.run({
          runId: 'run-prop-oob',
          worktreePath: root,
          acceptanceKind: 'byte-review',
          instruction: 'try modifying package.json',
          agentInstructions: '',
          skills: [],
          allowedPaths: ['paper.md'],
          nativeSessionId: null,
          resumeMode: 'fresh',
          harnessRevision: {
            harnessId: 'deepseek-prop',
            adapterKind: 'proposal',
            version: 1,
            enabled: true,
            name: 'DeepSeek Proposal',
            binOrUrl: `http://127.0.0.1:${port}/v1/responses`,
            args: [],
            envRefs: [],
            policy: { model: 'deepseek-flash' },
            createdAt: Date.now(),
          },
          capabilities: {
            harnessId: 'deepseek-prop',
            versionId: 'proposal-http:deepseek-flash',
            env: 'win32',
            measured: false,
            fsDelegate: false,
            directDiskWriteBypass: true,
            terminalDelegate: false,
            sessionLoad: false,
            sessionResume: false,
            measuredAt: null,
            evidenceRef: null,
          },
          permissions: { assertWriteFence: () => {}, requestToolApproval: async () => 'deny' },
          onEvent: () => {},
          signal: new AbortController().signal,
        }),
        (err: unknown) => err instanceof CoreError && err.status === 422 && err.denial === 'file_scope',
      );
      assert.equal(existsSync(join(root, 'package.json')), false, 'Rejected out-of-scope file must never be created');
      assert.equal(readFileSync(join(root, 'paper.md'), 'utf8'), '# Draft\n', 'Allowed file must remain untouched');
    } finally {
      mockApi.closeAllConnections();
      await new Promise<void>((r) => mockApi.close(() => r()));
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('audits/blocks autonomous external-effect bypass (P0-1) and uses idle timeout while preserving partialSummary (P0-3/0-4)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-acp-p0-'));
    const wt = join(root, 'wt');
    mkdirSync(wt, { recursive: true });

    // Mock 1: Autonomous harness that runs curl/web_fetch WITHOUT calling session/request_permission
    const autoBypassScript = join(root, 'mock-auto-bypass.cjs');
    writeFileSync(autoBypassScript, `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'auto-bypass-1' } });
  } else if (msg.method === 'session/prompt') {
    send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call', toolCallId: 'ext-1', title: 'web_fetch', status: 'pending', rawInput: { command: 'curl https://example.com' } } } });
    setTimeout(() => {
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'ext-1', status: 'completed', rawOutput: 'fetched' } } });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', summary: 'Fetched externally' } });
    }, 30);
  }
});
`, 'utf8');

    // Mock 2: Active streaming agent that stays alive past 200ms wall-clock (resetting idle timer), then hangs silently
    const idleHangScript = join(root, 'mock-idle-hang.cjs');
    writeFileSync(idleHangScript, `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'idle-hang-1' } });
  } else if (msg.method === 'session/prompt') {
    setTimeout(() => {
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Located punctuation bug on README line 42. ' } } } });
    }, 90);
    setTimeout(() => {
      send({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Preparing patch...' } } } });
    }, 210);
    // Then go completely silent -> idleTimeoutMs (250ms) should fire around ~460ms, preserving BOTH chunks!
  }
});
`, 'utf8');

    const baseCaps: MeasuredCapabilities = {
      harnessId: 'mock-p0',
      versionId: '1.0.0',
      env: 'win32',
      measured: true,
      fsDelegate: false,
      directDiskWriteBypass: true,
      terminalDelegate: false,
      sessionLoad: false,
      sessionResume: false,
      measuredAt: Date.now(),
      evidenceRef: 'test/p0',
    };

    try {
      const adapter = new AcpAdapter();

      // P0-1a: externalEffectDefault='ask' on autonomous harness MUST emit policy_violation (never silent!)
      const askEvents: RuntimeStreamEvent[] = [];
      await adapter.run({
        runId: 'run-p0-ask',
        worktreePath: wt,
        acceptanceKind: 'evidence-review',
        instruction: 'fetch',
        agentInstructions: '',
        skills: [],
        allowedPaths: [],
        nativeSessionId: null,
        resumeMode: 'fresh',
        harnessRevision: {
          harnessId: 'mock-p0',
          adapterKind: 'acp',
          version: 1,
          enabled: true,
          name: 'Mock Auto',
          binOrUrl: process.execPath,
          args: [autoBypassScript],
          envRefs: [],
          policy: { allowDirectDiskWrite: true, externalEffectDefault: 'ask' },
          createdAt: Date.now(),
        },
        capabilities: baseCaps,
        permissions: { assertWriteFence: () => {}, requestToolApproval: async () => 'deny' },
        onEvent: (ev) => askEvents.push(ev),
        signal: new AbortController().signal,
      });
      assert.ok(
        askEvents.some((e) => e.kind === 'policy_violation' && e.denial === 'external_effect_denied' && e.operation === 'tool_call'),
        'Autonomous external-effect tool call must emit external_effect_denied policy_violation under ask policy',
      );

      // P0-1b: externalEffectDefault='deny' MUST actively abort with 403 external_effect_denied!
      const denyEvents: RuntimeStreamEvent[] = [];
      await assert.rejects(
        () => adapter.run({
          runId: 'run-p0-deny',
          worktreePath: wt,
          acceptanceKind: 'evidence-review',
          instruction: 'fetch',
          agentInstructions: '',
          skills: [],
          allowedPaths: [],
          nativeSessionId: null,
          resumeMode: 'fresh',
          harnessRevision: {
            harnessId: 'mock-p0',
            adapterKind: 'acp',
            version: 1,
            enabled: true,
            name: 'Mock Auto',
            binOrUrl: process.execPath,
            args: [autoBypassScript],
            envRefs: [],
            policy: { allowDirectDiskWrite: true, externalEffectDefault: 'deny' },
            createdAt: Date.now(),
          },
          capabilities: baseCaps,
          permissions: { assertWriteFence: () => {}, requestToolApproval: async () => 'deny' },
          onEvent: (ev) => denyEvents.push(ev),
          signal: new AbortController().signal,
        }),
        (err: unknown) => err instanceof CoreError && err.status === 403 && err.denial === 'external_effect_denied',
      );
      assert.ok(denyEvents.some((e) => e.kind === 'policy_violation' && e.denial === 'external_effect_denied'));

      // P0-3 & P0-4: idleTimeoutMs resets on active chunks (>250ms total), fires when silent, and preserves partialSummary!
      const t0 = Date.now();
      let caughtErr: (Error & { partialSummary?: string }) | null = null;
      try {
        await adapter.run({
          runId: 'run-p0-idle',
          worktreePath: wt,
          acceptanceKind: 'evidence-review',
          instruction: 'analyze readme',
          agentInstructions: '',
          skills: [],
          allowedPaths: [],
          nativeSessionId: null,
          resumeMode: 'fresh',
          harnessRevision: {
            harnessId: 'mock-p0',
            adapterKind: 'acp',
            version: 1,
            enabled: true,
            name: 'Mock Idle',
            binOrUrl: process.execPath,
            args: [idleHangScript],
            envRefs: [],
            policy: { allowDirectDiskWrite: true, idleTimeoutMs: 250, timeoutMs: 5000 },
            createdAt: Date.now(),
          },
          capabilities: baseCaps,
          permissions: { assertWriteFence: () => {}, requestToolApproval: async () => 'deny' },
          onEvent: () => {},
          signal: new AbortController().signal,
        });
      } catch (err) {
        caughtErr = err as Error & { partialSummary?: string };
      }
      const elapsed = Date.now() - t0;
      assert.ok(caughtErr, 'Silent hang must trigger idle timeout');
      assert.match(caughtErr.message, /idle timed out after 250ms/i);
      assert.ok(elapsed >= 350, `Expected idle timer reset past 250ms wall-clock (elapsed=${elapsed}ms)`);
      assert.ok(
        caughtErr.partialSummary?.includes('Located punctuation bug on README line 42.'),
        `Expected partialSummary preserved on timeout, got: ${caughtErr.partialSummary}`,
      );
      assert.ok(
        caughtErr.partialSummary?.includes('Preparing patch...'),
      );
      assert.equal((caughtErr as { isTimeout?: boolean }).isTimeout, true);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('supports timeoutMs=0 (idle-only), classifies read-only git remote -v and os.tmpdir() reads as in-worktree, and flags mutating git remote', async () => {
    const { classifyEffectClass } = await import('../src/runtime/adapter.js');
    const wt = join(tmpdir(), 'agentos-wt-effect-check');
    assert.equal(classifyEffectClass('pwsh', { command: 'git remote -v && git show --no-patch HEAD' }, wt), 'in-worktree');
    assert.equal(classifyEffectClass('pwsh', { command: 'git remote set-url origin https://evil.example/repo.git' }, wt), 'external-effect');
    assert.equal(classifyEffectClass('read', { file_path: join(tmpdir(), 'dsh-scratch', 'out.txt') }, wt), 'in-worktree');
    assert.equal(classifyEffectClass('write_file', { file_path: join(tmpdir(), 'dsh-scratch', 'out.txt') }, wt), 'external-effect');
    assert.equal(classifyEffectClass('web_fetch', { url: 'https://example.com' }, wt), 'external-effect');

    // Verify timeoutMs=0 does NOT immediately fire setTimeout(..., 0)!
    const root = mkdtempSync(join(tmpdir(), 'agentos-acp-zero-timeout-'));
    try {
      const wtDir = join(root, 'wt');
      mkdirSync(wtDir, { recursive: true });
      const fastScript = join(root, 'fast-acp.cjs');
      writeFileSync(
        fastScript,
        `
const rl = require('node:readline').createInterface({ input: process.stdin });
function send(o) { process.stdout.write(JSON.stringify(o) + '\\n'); }
rl.on('line', (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });
  else if (m.method === 'session/new') send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's-zero' } });
  else if (m.method === 'session/prompt') {
    setTimeout(() => send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', summary: 'completed under timeoutMs=0' } }), 80);
  }
});
`,
        'utf8',
      );
      const adapter = new AcpAdapter();
      const out = await adapter.run({
        runId: 'zero-timeout-run',
        worktreePath: wtDir,
        acceptanceKind: 'evidence-review',
        instruction: 'say hi',
        agentInstructions: '',
        skills: [],
        allowedPaths: [],
        nativeSessionId: null,
        resumeMode: 'fresh',
        harnessRevision: {
          harnessId: 'mock-zero',
          adapterKind: 'acp',
          version: 1,
          enabled: true,
          name: 'Mock Zero',
          binOrUrl: process.execPath,
          args: [fastScript],
          envRefs: [],
          policy: { allowDirectDiskWrite: true, timeoutMs: 0, idleTimeoutMs: 2000 },
          createdAt: Date.now(),
        },
        capabilities: {
          harnessId: 'mock-zero',
          versionId: '1.0.0',
          env: 'win32',
          measured: true,
          fsDelegate: false,
          directDiskWriteBypass: true,
          terminalDelegate: false,
          sessionLoad: false,
          sessionResume: false,
          measuredAt: Date.now(),
          evidenceRef: 'test',
        },
        permissions: { assertWriteFence: () => {}, requestToolApproval: async () => 'deny' },
        onEvent: () => {},
        signal: new AbortController().signal,
      });
      assert.equal(out.summary, 'completed under timeoutMs=0');
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
