import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { startServer } from '../src/api/server.js';
import {
  decodePbbp2Frame,
  encodePbbp2Frame,
  FRAME_METHOD_CONTROL,
  FRAME_METHOD_DATA,
  getHeader,
  type Pbbp2Frame,
} from '../src/channels/feishu/pbbp2.js';
import { FeishuChannelService } from '../src/channels/feishu/service.js';
import { ControlPlane } from '../src/core/control-plane.js';
import { RuntimeAdapterRegistry } from '../src/runtime/adapter.js';
import { FakeDeterministicAdapter } from '../src/runtime/fake-adapter.js';
import { openStorage } from '../src/storage/database.js';
import { runGit } from '../src/workspace/safe-git.js';
import { installBrowserEnv } from './helpers/mini-dom.js';

function encryptFeishuBody(plainJson: string, encryptKey: string): string {
  const key = createHash('sha256').update(encryptKey, 'utf8').digest();
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  const enc = Buffer.concat([iv, cipher.update(plainJson, 'utf8'), cipher.final()]);
  return JSON.stringify({ encrypt: enc.toString('base64') });
}

function signFeishuBody(timestamp: string, nonce: string, encryptKey: string, rawBody: string): string {
  return createHash('sha256').update(timestamp + nonce + encryptKey + rawBody, 'utf8').digest('hex');
}

describe('Feishu Approval & Notification Channel (pbbp2 LongConn, Outbox, Remote Card Approval & Webhook)', () => {
  it('round-trips pbbp2 binary protobuf frames losslessly', () => {
    const original: Pbbp2Frame = {
      seqId: 1234567890123n,
      logId: 987654321n,
      service: 42,
      method: FRAME_METHOD_DATA,
      headers: [
        { key: 'type', value: 'card' },
        { key: 'message_id', value: 'msg-001' },
      ],
      payloadEncoding: 'none',
      payloadType: 'application/json',
      payload: Buffer.from(JSON.stringify({ hello: '飞书' }), 'utf8'),
      logIdNew: 'log-uuid-999',
    };
    const decoded = decodePbbp2Frame(encodePbbp2Frame(original));
    assert.equal(decoded.seqId, original.seqId);
    assert.equal(decoded.logId, original.logId);
    assert.equal(decoded.service, original.service);
    assert.equal(decoded.method, original.method);
    assert.deepEqual(decoded.headers, original.headers);
    assert.equal(decoded.payloadEncoding, 'none');
    assert.equal(decoded.payloadType, 'application/json');
    assert.equal(decoded.payload?.toString('utf8'), '{"hello":"飞书"}');
    assert.equal(decoded.logIdNew, 'log-uuid-999');

    // Regression guard: proto2 requires fields 1..4 (SeqID, LogID, service, method) serialized even when 0!
    const zeroPing = encodePbbp2Frame({
      seqId: 1n,
      logId: 0n,
      service: 0,
      method: FRAME_METHOD_CONTROL,
      headers: [{ key: 'type', value: 'ping' }],
    });
    assert.ok(zeroPing.subarray(0, 8).equals(Buffer.from([0x08, 0x01, 0x10, 0x00, 0x18, 0x00, 0x20, 0x00])));
  });

  it('delivers outbox approval cards, enforces fail-closed owner authz, reassembles chunked pbbp2 WS frames, executes remote card approval, and verifies signed HTTP webhooks + UI status', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-feishu-'));
    const repo = join(root, 'feishu-repo');
    mkdirSync(repo, { recursive: true });
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.email', 'fs@agentos.local']);
    await runGit(repo, ['config', 'user.name', 'Feishu Test']);
    writeFileSync(join(repo, 'spec.md'), '# Spec v1\n', 'utf8');
    await runGit(repo, ['add', '-A']);
    await runGit(repo, ['commit', '-m', 'init']);

    // Mock Feishu Open API + binary pbbp2 WebSocket Server
    const sentMessages: Array<{ receiveId: string; receiveIdType: string; msgType: string; content: unknown; uuid?: string }> = [];
    const replies: Array<{ messageId: string; text: string }> = [];
    let connectedWs: WebSocket | null = null;
    const receivedAcks = new Map<bigint, Pbbp2Frame>();
    let pingCount = 0;

    const mockFeishuHttp = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      let raw = '';
      req.on('data', (c) => { raw += c.toString(); });
      req.on('end', () => {
        const json = (obj: unknown) => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(obj));
        };
        if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
          json({ code: 0, msg: 'ok', tenant_access_token: 'mock-tenant-token', expire: 7200 });
          return;
        }
        if (url.pathname === '/open-apis/bot/v3/info') {
          json({ code: 0, msg: 'ok', bot: { app_name: '个人智能体管理', open_id: 'ou_bot_mock', activate_status: 2 } });
          return;
        }
        if (url.pathname === '/open-apis/im/v1/chats') {
          json({ code: 0, msg: 'success', data: { items: [{ chat_id: 'oc_demo_group', name: 'AgentOS 审批群' }] } });
          return;
        }
        if (url.pathname === '/callback/ws/endpoint') {
          const addr = mockFeishuHttp.address();
          const p = typeof addr === 'object' && addr ? addr.port : 0;
          json({
            code: 0,
            msg: '',
            data: {
              URL: `ws://127.0.0.1:${p}/ws?service_id=7`,
              ClientConfig: { PingInterval: 60, ReconnectInterval: 10, ReconnectNonce: 0, ReconnectCount: -1 },
            },
          });
          return;
        }
        if (url.pathname === '/open-apis/im/v1/messages') {
          const body = JSON.parse(raw) as { receive_id: string; msg_type: string; content: string; uuid?: string };
          sentMessages.push({
            receiveId: body.receive_id,
            receiveIdType: url.searchParams.get('receive_id_type') ?? 'chat_id',
            msgType: body.msg_type,
            content: JSON.parse(body.content),
            uuid: body.uuid,
          });
          json({ code: 0, msg: 'ok', data: { message_id: `om_msg_${sentMessages.length}` } });
          return;
        }
        const replyMatch = /^\/open-apis\/im\/v1\/messages\/([^/]+)\/reply$/.exec(url.pathname);
        if (replyMatch) {
          const body = JSON.parse(raw) as { content: string };
          const parsed = JSON.parse(body.content) as { text: string };
          replies.push({ messageId: replyMatch[1]!, text: parsed.text });
          json({ code: 0, msg: 'ok', data: { message_id: `om_reply_${replies.length}` } });
          return;
        }
        res.writeHead(404);
        res.end('{}');
      });
    });

    const mockWss = new WebSocketServer({ server: mockFeishuHttp, path: '/ws' });
    mockWss.on('connection', (ws) => {
      connectedWs = ws;
      ws.on('message', (data, isBinary) => {
        if (!isBinary) return;
        const frame = decodePbbp2Frame(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer));
        if (frame.method === FRAME_METHOD_CONTROL && getHeader(frame, 'type') === 'ping') {
          pingCount += 1;
          ws.send(encodePbbp2Frame({
            seqId: frame.seqId,
            logId: frame.logId,
            service: frame.service,
            method: FRAME_METHOD_CONTROL,
            headers: [{ key: 'type', value: 'pong' }],
          }));
          return;
        }
        if (frame.method === FRAME_METHOD_DATA) {
          receivedAcks.set(frame.seqId, frame);
        }
      });
    });

    await new Promise<void>((r) => mockFeishuHttp.listen(0, '127.0.0.1', () => r()));
    const fAddr = mockFeishuHttp.address();
    const feishuBaseUrl = `http://127.0.0.1:${typeof fAddr === 'object' && fAddr ? fAddr.port : 0}`;

    const storage = openStorage(join(root, 'data'));
    const fake = new FakeDeterministicAdapter();
    fake.setHarnessScript('h-prop', {
      summary: 'Updated spec.md',
      steps: [
        { op: 'proposal', summary: 'Polished spec.md', edits: [{ path: 'spec.md', content: '# Spec v2 (Approved via Feishu)\n' }] },
      ],
    });
    const adapters = new RuntimeAdapterRegistry();
    adapters.register(fake);
    const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 2 });

    const encryptKey = 'test-feishu-encrypt-key-2026';
    const verificationToken = 'test-feishu-verify-token';
    const feishu = new FeishuChannelService(core, {
      appId: 'cli_mock_app',
      appSecret: 'mock_secret',
      baseUrl: feishuBaseUrl,
      encryptKey,
      verificationToken,
      enableLongConn: true,
      pollIntervalMs: 60_000, // We flush deterministically in test
    });
    const http = await startServer(core, { port: 0, feishu });

    const sendWsFrameAndWaitAck = async (
      seqId: bigint,
      frameType: 'event' | 'card',
      messageId: string,
      payloadObj: Record<string, unknown>,
      splitChunks = 1,
    ): Promise<Pbbp2Frame> => {
      assert.ok(connectedWs, 'Expected Feishu WS client to be connected');
      const fullPayload = Buffer.from(JSON.stringify(payloadObj), 'utf8');
      const chunkLen = Math.ceil(fullPayload.length / splitChunks);
      for (let i = 0; i < splitChunks; i += 1) {
        const slice = fullPayload.subarray(i * chunkLen, Math.min(fullPayload.length, (i + 1) * chunkLen));
        connectedWs!.send(encodePbbp2Frame({
          seqId,
          logId: 100n + seqId,
          service: 7,
          method: FRAME_METHOD_DATA,
          headers: [
            { key: 'type', value: frameType },
            { key: 'message_id', value: messageId },
            { key: 'sum', value: String(splitChunks) },
            { key: 'seq', value: String(i) },
          ],
          payload: slice,
        }));
      }
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        const ack = receivedAcks.get(seqId);
        if (ack) return ack;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`Timed out waiting for pbbp2 ACK seqId=${seqId}`);
    };

    try {
      await feishu.start();
      assert.equal(feishu.getStatus().longConn.state, 'connected');
      assert.equal(feishu.getStatus().bot?.appName, '个人智能体管理');

      // Setup project, harness & byte-review proposal task -> triggers outbox approval.requested!
      const project = await core.registerProject(repo, 'Feishu Demo');
      core.harnesses.create({ id: 'h-prop', adapterKind: 'fake', name: 'Proposal', binOrUrl: 'fake' });
      const submitted = await core.submitTask({
        projectId: project.id,
        title: 'Revise spec.md',
        description: 'Update spec to v2',
        paths: ['spec.md'],
        harnessId: 'h-prop',
      }, 'fs-task-1');
      await core.waitForIdle();

      const todos = core.listPendingTodos() as Array<{ id: string; subject_digest: string }>;
      assert.equal(todos.length, 1);
      const approval = todos[0]!;

      // Before binding target, flush keeps outbox pending without losing messages
      const preFlush = await feishu.flushOutbox();
      assert.equal(preFlush.reason, 'no_target_bound');
      assert.equal(preFlush.pending, 1);

      // 1. Fail-closed: anonymous click BEFORE owner binding MUST be denied!
      const anonAck = await sendWsFrameAndWaitAck(1n, 'card', 'm-anon', {
        header: { event_type: 'card.action.trigger' },
        event: {
          operator: { open_id: 'ou_stranger' },
          action: {
            value: {
              action: 'decide_approval',
              approvalId: approval.id,
              digest: approval.subject_digest,
              decision: 'approve',
            },
          },
        },
      });
      const anonBody = JSON.parse(anonAck.payload!.toString('utf8')) as { code: number; data: string };
      assert.equal(anonBody.code, 200);
      const anonResp = JSON.parse(Buffer.from(anonBody.data, 'base64').toString('utf8')) as { toast: { type: string } };
      assert.equal(anonResp.toast.type, 'error');
      assert.equal(core.listPendingTodos().length, 1, 'Approval must stay pending after unauthorized click');
      assert.ok(core.audit.list(20).some((e) => e.operation === 'feishu:card_action' && e.reason === 'auth_required'));

      // 2. Owner sends /bind split across 2 pbbp2 chunks -> reassembled, bound, replies & auto-flushes outbox card!
      await sendWsFrameAndWaitAck(2n, 'event', 'm-bind-owner', {
        header: { event_type: 'im.message.receive_v1' },
        event: {
          sender: { sender_type: 'user', sender_id: { open_id: 'ou_owner_1' } },
          message: {
            message_id: 'om_in_bind',
            chat_id: 'oc_p2p_owner',
            chat_type: 'p2p',
            message_type: 'text',
            content: JSON.stringify({ text: '/bind' }),
          },
        },
      }, 2);

      assert.equal(feishu.getTarget()?.receiveId, 'ou_owner_1');
      assert.equal(feishu.getTarget()?.receiveIdType, 'open_id');
      assert.equal(feishu.getTarget()?.ownerOpenId, 'ou_owner_1');
      assert.equal(replies.length, 1);
      assert.match(replies[0]!.text, /已绑定 AgentOS Core/);

      // Outbox should have pushed the pending approval interactive card with uuid dedup & Iron-Law fields!
      assert.equal(sentMessages.length, 1);
      assert.equal(sentMessages[0]!.receiveId, 'ou_owner_1');
      assert.equal(sentMessages[0]!.msgType, 'interactive');
      assert.ok(sentMessages[0]!.uuid, 'Feishu send must include event_id uuid for deduplication');
      const cardStr = JSON.stringify(sentMessages[0]!.content);
      assert.ok(cardStr.includes('proposal_write'));
      assert.ok(cardStr.includes('byte-review'));
      assert.ok(cardStr.includes(approval.subject_digest));

      // 3. Different user (ou_intruder) clicking Approve AFTER binding -> DENIED!
      const intrAck = await sendWsFrameAndWaitAck(3n, 'card', 'm-intruder', {
        header: { event_type: 'card.action.trigger' },
        event: {
          operator: { open_id: 'ou_intruder' },
          action: {
            value: {
              action: 'decide_approval',
              approvalId: approval.id,
              digest: approval.subject_digest,
              decision: 'approve',
            },
          },
        },
      });
      const intrResp = JSON.parse(
        Buffer.from((JSON.parse(intrAck.payload!.toString('utf8')) as { data: string }).data, 'base64').toString('utf8'),
      ) as { toast: { type: string } };
      assert.equal(intrResp.toast.type, 'error');
      assert.equal(core.listPendingTodos().length, 1);

      // 4. Bound owner clicks Approve with exact digest -> approved, card updated, proposal applied to worktree!
      const okAck = await sendWsFrameAndWaitAck(4n, 'card', 'm-approve-ok', {
        header: { event_type: 'card.action.trigger' },
        event: {
          operator: { open_id: 'ou_owner_1' },
          action: {
            value: {
              action: 'decide_approval',
              approvalId: approval.id,
              digest: approval.subject_digest,
              decision: 'approve',
            },
          },
        },
      });
      assert.ok(getHeader(okAck, 'biz_rt') !== undefined, 'ACK frame must carry biz_rt header');
      const okResp = JSON.parse(
        Buffer.from((JSON.parse(okAck.payload!.toString('utf8')) as { data: string }).data, 'base64').toString('utf8'),
      ) as { toast: { type: string }; card: { type: string; data: { header: { title: { content: string } } } } };
      assert.equal(okResp.toast.type, 'success');
      assert.equal(okResp.card.type, 'raw');
      assert.match(okResp.card.data.header.title.content, /已批准/);

      await core.waitForIdle();
      const run = core.getRun(submitted.runId);
      assert.equal(run.state, 'succeeded');
      const diff = await core.getRunDiff(run.id);
      assert.match(diff.diff, /Approved via Feishu/);
      // Flush outbox -> delivers task.review_required card with 1-click accept button
      const flush2 = await feishu.flushOutbox();
      assert.equal(flush2.delivered, 1);
      assert.ok(JSON.stringify(sentMessages[1]!.content).includes('accept_delivery'));

      // 5. Signed HTTP Webhook check: bad signature rejected 401; valid encrypted url_verification returns challenge!
      const encBody = encryptFeishuBody(
        JSON.stringify({ type: 'url_verification', challenge: 'chal-xyz-999', token: verificationToken }),
        encryptKey,
      );
      const badSigRes = await fetch(`${http.origin}/api/v1/channels/feishu/callback`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-lark-request-timestamp': '1700000000',
          'x-lark-request-nonce': 'nonce-1',
          'x-lark-signature': 'deadbeef',
        },
        body: encBody,
      });
      assert.equal(badSigRes.status, 401);

      const goodSig = signFeishuBody('1700000000', 'nonce-1', encryptKey, encBody);
      const goodSigRes = await fetch(`${http.origin}/api/v1/channels/feishu/callback`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-lark-request-timestamp': '1700000000',
          'x-lark-request-nonce': 'nonce-1',
          'x-lark-signature': goodSig,
        },
        body: encBody,
      });
      assert.equal(goodSigRes.status, 200);
      assert.deepEqual(await goodSigRes.json(), { challenge: 'chal-xyz-999' });

      // 6. Web Workbench UI renders Feishu channel panel in 审计与状态 view!
      const indexHtmlPath = resolve(process.cwd(), 'src', 'api', 'public', 'index.html');
      const appJsUrl = pathToFileURL(resolve(process.cwd(), 'src', 'api', 'public', 'app.js')).href;
      const env = installBrowserEnv(http.origin, indexHtmlPath, `#access=${http.token}`);
      let ui: { boot: () => Promise<void>; resetForTest: () => void } | undefined;
      try {
        ui = (await import(appJsUrl)) as { boot: () => Promise<void>; resetForTest: () => void };
        ui.resetForTest();
        await ui.boot();
        env.document.querySelector('button[data-view="audit"]')!.click();
        // Wait for async loadAudit() triggered by switchView('audit') to settle
        const auditDeadline = Date.now() + 2000;
        while (Date.now() < auditDeadline) {
          if (env.document.getElementById('audit-table-wrap')!.textContent.includes('feishu:card_action')) break;
          await new Promise((r) => setTimeout(r, 20));
        }
        const feishuPanelText = env.document.getElementById('feishu-status-body')!.textContent;
        assert.ok(feishuPanelText.includes('个人智能体管理'));
        assert.ok(feishuPanelText.includes('LongConn: connected'));
        assert.ok(feishuPanelText.includes('open_id:ou_owner_1'));
        assert.ok(feishuPanelText.includes('已送达: 2'));
      } finally {
        ui?.resetForTest();
        env.restore();
      }
      assert.ok(pingCount >= 0);
      // Source repo main working tree stays untouched!
      assert.equal(readFileSync(join(repo, 'spec.md'), 'utf8'), '# Spec v1\n');
    } finally {
      feishu.stop();
      await http.close();
      await core.shutdown();
      storage.close();
      mockWss.close();
      await new Promise<void>((r) => mockFeishuHttp.close(() => r()));
      rmSync(root, { recursive: true, force: true });
    }
  });
});
