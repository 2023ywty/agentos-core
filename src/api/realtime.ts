import type { IncomingMessage, Server } from 'node:http';
import { WebSocket, WebSocketServer } from 'ws';
import { z } from 'zod';
import type { ControlPlane } from '../core/control-plane.js';

const SubscribeSchema = z.object({
  op: z.literal('subscribe'),
  after: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  projects: z.array(z.string().uuid()).max(100).default([]),
}).strict();

const MAX_PENDING_BYTES = 256 * 1024;
const MAX_PEERS = 40;
const WS_AUTH_AUDIT_WINDOW_MS = 60_000;

export function attachRealtime(
  server: Server,
  core: ControlPlane,
  authorize: (req: IncomingMessage) => boolean,
): () => void {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 8192, perMessageDeflate: false });
  const peers = new Map<WebSocket, { cursor: number; projects: string[]; alive: boolean; subscribed: boolean }>();
  const lastAuthAuditByIp = new Map<string, number>();
  let lastPing = Date.now();

  function sendFrame(ws: WebSocket, payload: unknown): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    const raw = JSON.stringify(payload);
    if (ws.bufferedAmount + Buffer.byteLength(raw, 'utf8') > MAX_PENDING_BYTES) {
      ws.terminate();
      return false;
    }
    ws.send(raw);
    return true;
  }

  function replay(ws: WebSocket, peer: { cursor: number; projects: string[] }): void {
    const bounds = core.events.bounds();
    if (peer.cursor === bounds.latest) return;
    const page = core.events.listAfter(peer.cursor, 100, peer.projects);
    if (page.resyncRequired) {
      sendFrame(ws, { type: 'resync_required', cursor: page.latest });
      ws.close(1008, 'resync required');
      return;
    }
    if ((page.events.length > 0 || page.cursor !== peer.cursor) &&
      sendFrame(ws, { type: 'events', events: page.events, cursor: page.cursor })) {
      peer.cursor = page.cursor;
    }
  }

  server.on('upgrade', (req, socket, head) => {
    if (req.url !== '/api/v1/ws' || !authorize(req) || peers.size >= MAX_PEERS) {
      const ip = req.socket.remoteAddress ?? 'unknown';
      const now = Date.now();
      const prev = lastAuthAuditByIp.get(ip) ?? 0;
      if (now - prev >= WS_AUTH_AUDIT_WINDOW_MS) {
        lastAuthAuditByIp.set(ip, now);
        core.audit.denied('websocket', 'subscribe', 'auth_required');
      }
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const peer = { cursor: 0, projects: [] as string[], alive: true, subscribed: false };
      peers.set(ws, peer);
      ws.on('pong', () => { peer.alive = true; });
      ws.on('error', () => ws.terminate());
      ws.on('close', () => peers.delete(ws));
      ws.on('message', (data, isBinary) => {
        if (peer.subscribed || isBinary) {
          ws.close(1008, 'invalid subscribe');
          return;
        }
        try {
          const sub = SubscribeSchema.parse(JSON.parse(data.toString()));
          const bounds = core.events.bounds();
          peer.cursor = sub.after ?? bounds.latest;
          peer.projects = sub.projects;
          peer.subscribed = true;
          if (sendFrame(ws, { type: 'snapshot', cursor: bounds.latest })) {
            replay(ws, peer);
          }
        } catch {
          ws.close(1008, 'invalid subscribe');
        }
      });
    });
  });

  const timer = setInterval(() => {
    const now = Date.now();
    const doPing = now - lastPing >= 20_000;
    if (doPing) lastPing = now;
    for (const [ws, peer] of peers) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      if (doPing && (!peer.alive || !peer.subscribed)) {
        ws.terminate();
        continue;
      }
      if (doPing) {
        peer.alive = false;
        ws.ping();
      }
      if (peer.subscribed) {
        try {
          replay(ws, peer);
        } catch {
          ws.close(1011, 'event stream error');
        }
      }
    }
  }, 250);
  timer.unref();

  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    for (const ws of peers.keys()) ws.terminate();
    wss.close();
  };
  server.once('close', close);
  return close;
}
