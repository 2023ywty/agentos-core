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

export type DaemonDetectionResult =
  | { status: 'ready'; client: DaemonClient }
  | {
      status: 'unready';
      state: DaemonState;
      reason: string;
    }
  | {
      status: 'not_running';
      reason: 'no_state' | 'pid_dead' | 'untrusted_origin' | 'instance_mismatch';
      state?: DaemonState;
    };

/**
 * Tri-state daemon probe for CLI auto-proxy:
 * - `ready`: PID alive, strict loopback origin, and `/api/v1/health` verified `instanceId === state.instanceId`.
 * - `unready`: PID alive with a trusted loopback origin, but `/api/v1/health` timed out, refused connection,
 *   returned non-200, or `daemon.token` is missing — CLI should surface "daemon starting / not ready" instead
 *   of silently falling back to local SQLite and colliding with the exclusive lock.
 * - `not_running`: No state file, dead PID, untrusted non-loopback origin (never sends token), or mismatched
 *   `instanceId` (port reuse guard; never sends token).
 */
export async function detectDaemonProxyState(
  dataDir: string,
  options: { healthTimeoutMs?: number } = {},
): Promise<DaemonDetectionResult> {
  const manager = new DaemonManager({ dataDir });
  const state = manager.readState();
  if (!state) return { status: 'not_running', reason: 'no_state' };
  if (!isPidAlive(state.pid)) return { status: 'not_running', reason: 'pid_dead', state };
  if (!isTrustedLoopbackOrigin(state.origin)) {
    return { status: 'not_running', reason: 'untrusted_origin', state };
  }

  const token = manager.readToken();
  if (!token) {
    return { status: 'unready', state, reason: 'daemon.token missing or unreadable while daemon PID is alive' };
  }

  const timeoutMs = options.healthTimeoutMs ?? 1500;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();
  try {
    const res = await fetch(`${state.origin}/api/v1/health`, {
      method: 'GET',
      signal: controller.signal,
    });
    if (!res.ok) {
      return isPidAlive(state.pid)
        ? { status: 'unready', state, reason: `health endpoint returned HTTP ${res.status}` }
        : { status: 'not_running', reason: 'pid_dead', state };
    }
    let health: { ok?: boolean; instanceId?: string } | null = null;
    try {
      health = (await res.json()) as { ok?: boolean; instanceId?: string };
    } catch {
      return isPidAlive(state.pid)
        ? { status: 'unready', state, reason: 'health endpoint returned invalid JSON' }
        : { status: 'not_running', reason: 'pid_dead', state };
    }
    if (health?.ok === true && typeof health.instanceId === 'string' && health.instanceId !== state.instanceId) {
      return { status: 'not_running', reason: 'instance_mismatch', state };
    }
    if (health?.ok !== true || health.instanceId !== state.instanceId) {
      return isPidAlive(state.pid)
        ? { status: 'unready', state, reason: 'health payload incomplete or not ok' }
        : { status: 'not_running', reason: 'pid_dead', state };
    }
    return { status: 'ready', client: new DaemonClient(state, token) };
  } catch (err) {
    if (!isPidAlive(state.pid)) {
      return { status: 'not_running', reason: 'pid_dead', state };
    }
    const isAbort = err instanceof Error && err.name === 'AbortError';
    const detail = isAbort
      ? `health probe timed out after ${timeoutMs}ms`
      : (err instanceof Error ? err.message : String(err));
    return { status: 'unready', state, reason: detail };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Convenience wrapper returning `DaemonClient` only when the daemon is verified `ready`.
 */
export async function detectVerifiedDaemon(
  dataDir: string,
  options: { healthTimeoutMs?: number } = {},
): Promise<DaemonClient | null> {
  const res = await detectDaemonProxyState(dataDir, options);
  return res.status === 'ready' ? res.client : null;
}
