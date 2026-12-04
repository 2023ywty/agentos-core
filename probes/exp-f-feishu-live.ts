import assert from 'node:assert/strict';
import { join } from 'node:path';
import { config as loadEnv } from 'dotenv';
import { FeishuApiClient } from '../src/channels/feishu/client.js';
import { FeishuLongConnClient } from '../src/channels/feishu/ws-longconn.js';

/**
 * Live Experiment F: Verify real Feishu Open Platform authentication, bot metadata,
 * joined chats discovery, and live `pbbp2` WebSocket Long Connection ping/pong handshake
 * directly from local Windows (`127.0.0.1`) with zero public HTTPS webhook.
 */
async function main(): Promise<void> {
  loadEnv({ path: join(process.cwd(), '.env'), quiet: true });
  const appId = process.env.FEISHU_APP_ID?.trim();
  const appSecret = process.env.FEISHU_APP_SECRET?.trim();
  if (!appId || !appSecret) {
    throw new Error('FEISHU_APP_ID and FEISHU_APP_SECRET must be set in .env');
  }

  const client = new FeishuApiClient({ appId, appSecret });
  const bot = await client.getBotInfo();
  const chats = await client.listChats();

  let pongLatencyMs: number | null = null;
  let resolvePong!: () => void;
  const pongPromise = new Promise<void>((resolve) => {
    resolvePong = resolve;
  });

  const wsClient = new FeishuLongConnClient(client, {
    onDataFrame: async () => ({}),
    onPong: (latencyMs) => {
      pongLatencyMs = latencyMs;
      resolvePong();
    },
  });

  try {
    await wsClient.start();
    assert.equal(wsClient.getStatus().state, 'connected', `Expected connected WS state, got ${JSON.stringify(wsClient.getStatus())}`);
    wsClient.sendPing();

    await Promise.race([
      pongPromise,
      new Promise<never>((_r, reject) => setTimeout(() => reject(new Error('Timed out waiting for Feishu pbbp2 pong frame')), 10_000)),
    ]);

    console.log(JSON.stringify({
      ok: true,
      bot,
      joinedChatsCount: chats.length,
      chats,
      longConn: wsClient.getStatus(),
      pongLatencyMs,
    }, null, 2));
  } finally {
    wsClient.stop();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
