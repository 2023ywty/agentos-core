import { WebSocket } from 'ws';
import type { FeishuApiClient, FeishuWsEndpointInfo } from './client.js';
import {
  decodePbbp2Frame,
  encodePbbp2Frame,
  FRAME_METHOD_CONTROL,
  FRAME_METHOD_DATA,
  getHeader,
  type Pbbp2Frame,
} from './pbbp2.js';

export type FeishuLongConnState = 'stopped' | 'connecting' | 'connected' | 'reconnecting' | 'error';

export interface FeishuLongConnHandlers {
  onDataFrame: (frameType: 'event' | 'card', payload: Record<string, unknown>) => Promise<unknown>;
  onStateChange?: (state: FeishuLongConnState, detail?: string) => void;
  onPong?: (latencyMs: number) => void;
}

interface ChunkAssembly {
  total: number;
  parts: Array<Buffer | undefined>;
  received: number;
  createdAt: number;
}

const MAX_SEEN_MESSAGE_IDS = 500;
const CHUNK_TTL_MS = 30_000;

export class FeishuLongConnClient {
  private ws: WebSocket | null = null;
  private state: FeishuLongConnState = 'stopped';
  private lastError: string | null = null;
  private lastPongAt: number | null = null;
  private serviceId = 0;
  private pingIntervalSec = 90;
  private reconnectIntervalSec = 15;
  private reconnectAttempts = 0;
  private stopped = true;
  private pingTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pendingPingSentAt: number | null = null;
  private seqCounter = 1n;
  private readonly chunks = new Map<string, ChunkAssembly>();
  private readonly seenMessageIds: string[] = [];
  private readonly seenSet = new Set<string>();

  constructor(
    private readonly client: FeishuApiClient,
    private readonly handlers: FeishuLongConnHandlers,
    private readonly options: { endpointOverride?: FeishuWsEndpointInfo } = {},
  ) {}

  getStatus() {
    return {
      state: this.state,
      lastError: this.lastError,
      lastPongAt: this.lastPongAt,
      pingIntervalSec: this.pingIntervalSec,
      reconnectAttempts: this.reconnectAttempts,
    };
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    await this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.close();
      } catch {
        // Ignore close errors
      }
      this.ws = null;
    }
    this.chunks.clear();
    this.setState('stopped');
  }

  sendPing(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.pendingPingSentAt = Date.now();
    const frame: Pbbp2Frame = {
      seqId: this.seqCounter++,
      logId: 0n,
      service: this.serviceId,
      method: FRAME_METHOD_CONTROL,
      headers: [{ key: 'type', value: 'ping' }],
    };
    this.ws.send(encodePbbp2Frame(frame));
  }

  private setState(next: FeishuLongConnState, detail?: string): void {
    this.state = next;
    if (next === 'error' || detail) this.lastError = detail ?? this.lastError;
    if (next === 'connected') this.lastError = null;
    this.handlers.onStateChange?.(next, detail);
  }

  private clearTimers(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    this.clearTimers();
    this.setState(this.reconnectAttempts > 0 ? 'reconnecting' : 'connecting');

    let endpoint: FeishuWsEndpointInfo;
    try {
      endpoint = this.options.endpointOverride ?? (await this.client.getWsEndpoint());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setState('error', msg);
      this.scheduleReconnect();
      return;
    }

    if (this.stopped) return;
    this.pingIntervalSec = endpoint.pingIntervalSec;
    this.reconnectIntervalSec = endpoint.reconnectIntervalSec;
    try {
      const u = new URL(endpoint.url);
      this.serviceId = Number(u.searchParams.get('service_id') ?? '0') || 0;
    } catch {
      this.serviceId = 0;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };

      const ws = new WebSocket(endpoint.url);
      this.ws = ws;

      ws.on('open', () => {
        if (this.stopped) {
          ws.close();
          done();
          return;
        }
        this.reconnectAttempts = 0;
        this.setState('connected');
        this.startPingLoop();
        done();
      });

      ws.on('message', (data, isBinary) => {
        if (!isBinary) return;
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
        void this.handleBinaryFrame(buf);
      });

      ws.on('error', (err) => {
        this.setState('error', err.message);
        done();
      });

      ws.on('close', (code, reasonBuf) => {
        this.clearTimers();
        if (this.ws === ws) this.ws = null;
        if (!this.stopped) {
          const reason = reasonBuf.toString('utf8');
          this.setState('reconnecting', `WS closed (${code}${reason ? `: ${reason}` : ''})`);
          this.scheduleReconnect();
        }
        done();
      });
    });
  }

  private startPingLoop(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      this.pruneChunks();
      this.sendPing();
    }, Math.max(10_000, this.pingIntervalSec * 1000));
    this.pingTimer.unref();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectAttempts += 1;
    const delayMs = Math.min(60_000, Math.max(2000, this.reconnectIntervalSec * 1000));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delayMs);
    this.reconnectTimer.unref();
  }

  private pruneChunks(): void {
    const cutoff = Date.now() - CHUNK_TTL_MS;
    for (const [id, item] of this.chunks) {
      if (item.createdAt < cutoff) this.chunks.delete(id);
    }
  }

  private rememberMessageId(msgId: string): boolean {
    if (!msgId) return true;
    if (this.seenSet.has(msgId)) return false;
    this.seenSet.add(msgId);
    this.seenMessageIds.push(msgId);
    if (this.seenMessageIds.length > MAX_SEEN_MESSAGE_IDS) {
      const oldest = this.seenMessageIds.shift();
      if (oldest) this.seenSet.delete(oldest);
    }
    return true;
  }

  private async handleBinaryFrame(buf: Buffer): Promise<void> {
    let frame: Pbbp2Frame;
    try {
      frame = decodePbbp2Frame(buf);
    } catch {
      return;
    }

    const type = getHeader(frame, 'type') ?? '';
    if (frame.method === FRAME_METHOD_CONTROL) {
      if (type === 'pong') {
        const now = Date.now();
        this.lastPongAt = now;
        const latency = this.pendingPingSentAt ? now - this.pendingPingSentAt : 0;
        this.pendingPingSentAt = null;
        if (frame.payload && frame.payload.length > 0) {
          try {
            const cfg = JSON.parse(frame.payload.toString('utf8')) as { PingInterval?: number; ReconnectInterval?: number };
            if (typeof cfg.PingInterval === 'number' && cfg.PingInterval >= 15 && cfg.PingInterval !== this.pingIntervalSec) {
              this.pingIntervalSec = cfg.PingInterval;
              this.startPingLoop();
            }
            if (typeof cfg.ReconnectInterval === 'number' && cfg.ReconnectInterval >= 5) {
              this.reconnectIntervalSec = cfg.ReconnectInterval;
            }
          } catch {
            // Ignore non-JSON pong payload
          }
        }
        this.handlers.onPong?.(latency);
      }
      return;
    }

    if (frame.method !== FRAME_METHOD_DATA) return;
    const messageId = getHeader(frame, 'message_id') ?? '';
    const sum = Number(getHeader(frame, 'sum') ?? '1');
    const seq = Number(getHeader(frame, 'seq') ?? '0');

    let assembled: Buffer | undefined = frame.payload;
    if (sum > 1 && messageId) {
      let bucket = this.chunks.get(messageId);
      if (!bucket || bucket.total !== sum) {
        bucket = { total: sum, parts: new Array<Buffer | undefined>(sum), received: 0, createdAt: Date.now() };
        this.chunks.set(messageId, bucket);
      }
      if (seq >= 0 && seq < sum && !bucket.parts[seq]) {
        bucket.parts[seq] = frame.payload ?? Buffer.alloc(0);
        bucket.received += 1;
      }
      if (bucket.received < sum) return;
      this.chunks.delete(messageId);
      assembled = Buffer.concat(bucket.parts.map((p) => p ?? Buffer.alloc(0)));
    }

    const startedAt = Date.now();
    let ackCode = 200;
    let ackData: unknown;

    if (!this.rememberMessageId(messageId)) {
      // Already processed duplicate delivery: acknowledge 200 idempotently
      this.sendAck(frame, 200, undefined, 0);
      return;
    }

    try {
      const jsonText = assembled ? assembled.toString('utf8') : '{}';
      const parsed = JSON.parse(jsonText) as Record<string, unknown>;
      const frameType: 'event' | 'card' = type === 'card' ? 'card' : 'event';
      ackData = await this.handlers.onDataFrame(frameType, parsed);
    } catch {
      ackCode = 500;
    }

    this.sendAck(frame, ackCode, ackData, Date.now() - startedAt);
  }

  private sendAck(original: Pbbp2Frame, code: number, data: unknown, bizRtMs: number): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const respObj: { code: number; headers: Record<string, string>; data?: string } = {
      code,
      headers: {},
    };
    if (data !== undefined) {
      respObj.data = Buffer.from(JSON.stringify(data), 'utf8').toString('base64');
    }
    const headers = [...original.headers, { key: 'biz_rt', value: String(bizRtMs) }];
    const ack: Pbbp2Frame = {
      seqId: original.seqId,
      logId: original.logId,
      service: original.service,
      method: original.method,
      headers,
      payloadEncoding: original.payloadEncoding,
      payloadType: original.payloadType,
      payload: Buffer.from(JSON.stringify(respObj), 'utf8'),
      logIdNew: original.logIdNew,
    };
    this.ws.send(encodePbbp2Frame(ack));
  }
}
