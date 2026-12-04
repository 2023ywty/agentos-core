import { CoreError, type DenialReason } from '../domain/errors.js';
import { DaemonManager, isPidAlive, type DaemonState } from '../runtime/daemon.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function isTrustedLoopbackOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:') return false;
    if (!LOOPBACK_HOSTS.has(parsed.hostname)) return false;
    if (parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.username || parsed.password) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export interface DaemonClientRequestOptions {
  idempotencyKey?: string;
  timeoutMs?: number;
}

export class DaemonClient {
  constructor(
    readonly state: DaemonState,
    private readonly token: string,
  ) {}

  get origin(): string {
    return this.state.origin;
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    options: DaemonClientRequestOptions = {},
  ): Promise<Response> {
    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? 60_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${this.token}`,
      };
      if (options.idempotencyKey) {
        headers['Idempotency-Key'] = options.idempotencyKey;
      }
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
      }
      const res = await fetch(`${this.state.origin}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      if (!res.ok) {
        let message = `Daemon HTTP ${res.status}`;
        let denial: DenialReason | undefined;
        try {
          const payload = (await res.json()) as { error?: string; denial?: DenialReason };
          if (payload?.error) message = payload.error;
          if (payload?.denial) denial = payload.denial;
        } catch {
          // Non-JSON error body
        }
        throw new CoreError(res.status, message, denial);
      }
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  async getJson<T>(path: string, options?: DaemonClientRequestOptions): Promise<T> {
    const res = await this.request('GET', path, undefined, options);
    return (await res.json()) as T;
  }

  async postJson<T>(path: string, body: unknown, options?: DaemonClientRequestOptions): Promise<T> {
    const res = await this.request('POST', path, body, options);
    return (await res.json()) as T;
  }

  async getTextWithHeaders(
    path: string,
    options?: DaemonClientRequestOptions,
  ): Promise<{ text: string; headers: Headers }> {
    const res = await this.request('GET', path, undefined, options);
    return { text: await res.text(), headers: res.headers };
  }
}

/**
 * Verifies whether a live, identity-matched AgentOS daemon is serving `dataDir` on loopback.
 * Fails closed (returns null) if:
 * - state or token file is missing
 * - PID is dead
 * - origin is not a strict loopback http:// URL (never sends daemon.token off-box)
 * - /api/v1/health fails or returns a mismatched instanceId (protects against port reuse)
 */
export async function detectVerifiedDaemon(
  dataDir: string,
  options: { healthTimeoutMs?: number } = {},
): Promise<DaemonClient | null> {
  const manager = new DaemonManager({ dataDir });
  const state = manager.readState();
  const token = manager.readToken();
  if (!state || !token) return null;
  if (!isPidAlive(state.pid)) return null;
  if (!isTrustedLoopbackOrigin(state.origin)) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.healthTimeoutMs ?? 1500);
  timer.unref();
  try {
    const res = await fetch(`${state.origin}/api/v1/health`, {
      method: 'GET',
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const health = (await res.json()) as { ok?: boolean; instanceId?: string };
    if (health?.ok !== true || health.instanceId !== state.instanceId) {
      return null;
    }
    return new DaemonClient(state, token);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
