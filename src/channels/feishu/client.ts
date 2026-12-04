import { createDecipheriv, createHash, timingSafeEqual } from 'node:crypto';
import { CoreError } from '../../domain/errors.js';

export type FeishuReceiveIdType = 'open_id' | 'chat_id' | 'user_id' | 'union_id' | 'email';

export interface FeishuClientConfig {
  appId: string;
  appSecret: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface FeishuBotInfo {
  appName: string;
  openId: string;
  activateStatus: number;
}

export interface FeishuChatItem {
  chatId: string;
  name: string;
  description?: string;
}

export interface FeishuWsEndpointInfo {
  url: string;
  pingIntervalSec: number;
  reconnectIntervalSec: number;
  reconnectNonceSec: number;
  reconnectCount: number;
}

export class FeishuApiClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private cachedToken: { value: string; expiresAt: number } | null = null;

  constructor(private readonly config: FeishuClientConfig) {
    this.baseUrl = (config.baseUrl ?? 'https://open.feishu.cn').replace(/\/+$/, '');
    this.fetchImpl = config.fetchImpl ?? fetch;
    this.timeoutMs = config.timeoutMs ?? 15_000;
  }

  private async requestJson<T>(
    path: string,
    options: { method?: string; headers?: Record<string, string>; body?: unknown; auth?: boolean } = {},
  ): Promise<T> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json; charset=utf-8',
      ...(options.headers ?? {}),
    };
    if (options.auth) {
      const token = await this.getTenantAccessToken();
      headers.Authorization = `Bearer ${token}`;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Feishu API timed out after ${this.timeoutMs}ms`)), this.timeoutMs);
    timer.unref();
    try {
      const resp = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: options.method ?? 'GET',
        headers,
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
      });
      const text = await resp.text();
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        throw new CoreError(502, `Feishu API returned non-JSON HTTP ${resp.status}: ${text.slice(0, 200)}`);
      }
      if (!resp.ok) {
        const msg = typeof parsed.msg === 'string' ? parsed.msg : text.slice(0, 200);
        throw new CoreError(502, `Feishu API HTTP ${resp.status}: ${msg}`);
      }
      return parsed as T;
    } finally {
      clearTimeout(timer);
    }
  }

  async getTenantAccessToken(forceRefresh = false): Promise<string> {
    const now = Date.now();
    if (!forceRefresh && this.cachedToken && this.cachedToken.expiresAt > now + 120_000) {
      return this.cachedToken.value;
    }
    const res = await this.requestJson<{ code: number; msg: string; tenant_access_token?: string; expire?: number }>(
      '/open-apis/auth/v3/tenant_access_token/internal',
      {
        method: 'POST',
        body: { app_id: this.config.appId, app_secret: this.config.appSecret },
      },
    );
    if (res.code !== 0 || !res.tenant_access_token) {
      throw new CoreError(502, `Feishu tenant_access_token error (${res.code}): ${res.msg}`);
    }
    const expireSec = Math.max(300, Number(res.expire ?? 7200));
    this.cachedToken = {
      value: res.tenant_access_token,
      expiresAt: now + expireSec * 1000,
    };
    return this.cachedToken.value;
  }

  async getBotInfo(): Promise<FeishuBotInfo> {
    const res = await this.requestJson<{
      code: number;
      msg: string;
      bot?: { app_name?: string; open_id?: string; activate_status?: number };
    }>('/open-apis/bot/v3/info', { auth: true });
    if (res.code !== 0 || !res.bot) {
      throw new CoreError(502, `Feishu bot info error (${res.code}): ${res.msg}`);
    }
    return {
      appName: res.bot.app_name ?? 'AgentOS Bot',
      openId: res.bot.open_id ?? '',
      activateStatus: Number(res.bot.activate_status ?? 0),
    };
  }

  async listChats(pageSize = 30): Promise<FeishuChatItem[]> {
    const res = await this.requestJson<{
      code: number;
      msg: string;
      data?: { items?: Array<{ chat_id?: string; name?: string; description?: string }> };
    }>(`/open-apis/im/v1/chats?page_size=${Math.max(1, Math.min(100, pageSize))}`, { auth: true });
    if (res.code !== 0) {
      throw new CoreError(502, `Feishu list chats error (${res.code}): ${res.msg}`);
    }
    return (res.data?.items ?? [])
      .filter((c) => Boolean(c.chat_id))
      .map((c) => ({
        chatId: c.chat_id!,
        name: c.name ?? c.chat_id!,
        description: c.description,
      }));
  }

  async sendInteractiveCard(
    receiveId: string,
    receiveIdType: FeishuReceiveIdType,
    card: Record<string, unknown>,
    dedupUuid?: string,
  ): Promise<{ messageId: string }> {
    const body: Record<string, unknown> = {
      receive_id: receiveId,
      msg_type: 'interactive',
      content: JSON.stringify(card),
    };
    if (dedupUuid) body.uuid = dedupUuid.slice(0, 50);

    const res = await this.requestJson<{
      code: number;
      msg: string;
      data?: { message_id?: string };
    }>(`/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(receiveIdType)}`, {
      method: 'POST',
      auth: true,
      body,
    });
    if (res.code !== 0 || !res.data?.message_id) {
      throw new CoreError(502, `Feishu send card error (${res.code}): ${res.msg}`);
    }
    return { messageId: res.data.message_id };
  }

  async sendText(
    receiveId: string,
    receiveIdType: FeishuReceiveIdType,
    text: string,
    dedupUuid?: string,
  ): Promise<{ messageId: string }> {
    const body: Record<string, unknown> = {
      receive_id: receiveId,
      msg_type: 'text',
      content: JSON.stringify({ text }),
    };
    if (dedupUuid) body.uuid = dedupUuid.slice(0, 50);

    const res = await this.requestJson<{
      code: number;
      msg: string;
      data?: { message_id?: string };
    }>(`/open-apis/im/v1/messages?receive_id_type=${encodeURIComponent(receiveIdType)}`, {
      method: 'POST',
      auth: true,
      body,
    });
    if (res.code !== 0 || !res.data?.message_id) {
      throw new CoreError(502, `Feishu send text error (${res.code}): ${res.msg}`);
    }
    return { messageId: res.data.message_id };
  }

  async replyText(messageId: string, text: string, dedupUuid?: string): Promise<{ messageId: string }> {
    const body: Record<string, unknown> = {
      msg_type: 'text',
      content: JSON.stringify({ text }),
    };
    if (dedupUuid) body.uuid = dedupUuid.slice(0, 50);

    const res = await this.requestJson<{
      code: number;
      msg: string;
      data?: { message_id?: string };
    }>(`/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/reply`, {
      method: 'POST',
      auth: true,
      body,
    });
    if (res.code !== 0 || !res.data?.message_id) {
      throw new CoreError(502, `Feishu reply error (${res.code}): ${res.msg}`);
    }
    return { messageId: res.data.message_id };
  }

  async getWsEndpoint(): Promise<FeishuWsEndpointInfo> {
    const res = await this.requestJson<{
      code: number;
      msg?: string;
      data?: {
        URL?: string;
        ClientConfig?: {
          PingInterval?: number;
          ReconnectInterval?: number;
          ReconnectNonce?: number;
          ReconnectCount?: number;
        };
      };
    }>('/callback/ws/endpoint', {
      method: 'POST',
      headers: { locale: 'zh' },
      body: { AppID: this.config.appId, AppSecret: this.config.appSecret },
    });
    if (res.code !== 0 || !res.data?.URL) {
      throw new CoreError(502, `Feishu WS endpoint error (${res.code}): ${res.msg ?? 'missing URL'}`);
    }
    const cfg = res.data.ClientConfig ?? {};
    return {
      url: res.data.URL,
      pingIntervalSec: Math.max(15, Number(cfg.PingInterval ?? 90)),
      reconnectIntervalSec: Math.max(5, Number(cfg.ReconnectInterval ?? 30)),
      reconnectNonceSec: Math.max(0, Number(cfg.ReconnectNonce ?? 10)),
      reconnectCount: Number(cfg.ReconnectCount ?? -1),
    };
  }
}

/**
 * Verifies Feishu HTTP callback `X-Lark-Signature`:
 *   SHA256(timestamp + nonce + encryptKey + rawBody)
 */
export function verifyFeishuWebhookSignature(
  timestamp: string | undefined,
  nonce: string | undefined,
  encryptKey: string,
  rawBody: string,
  signature: string | undefined,
): boolean {
  if (!timestamp || !nonce || !signature) return false;
  const expected = createHash('sha256')
    .update(timestamp + nonce + encryptKey + rawBody, 'utf8')
    .digest('hex');
  const a = Buffer.from(signature, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Decrypts Feishu encrypted callback body (`{ encrypt: "<base64>" }`) using AES-256-CBC with SHA256(encryptKey).
 */
export function decryptFeishuEventPayload(encryptedBase64: string, encryptKey: string): string {
  const key = createHash('sha256').update(encryptKey, 'utf8').digest();
  const raw = Buffer.from(encryptedBase64, 'base64');
  if (raw.length <= 16) throw new Error('Invalid Feishu encrypted payload length');
  const iv = raw.subarray(0, 16);
  const cipherText = raw.subarray(16);
  const decipher = createDecipheriv('aes-256-cbc', key, iv);
  return Buffer.concat([decipher.update(cipherText), decipher.final()]).toString('utf8');
}
