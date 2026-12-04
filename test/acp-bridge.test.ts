import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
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

    const mockApi = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c.toString(); });
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          output_text: JSON.stringify({
            summary: 'Polished heading',
            edits: [{ path: 'paper.md', content: '# Final Paper\n' }],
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
    } finally {
      await new Promise<void>((r) => mockApi.close(() => r()));
      rmSync(root, { recursive: true, force: true });
    }
  });
});
