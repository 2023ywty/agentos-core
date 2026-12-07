import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { CoreError } from '../domain/errors.js';
import { createTimeoutError } from './adapter.js';
import { sanitizeErrorForAgent } from './log-rotator.js';

export const DEFAULT_HTTP_LLM_TIMEOUT_MS = 3 * 60_000;
export const DEFAULT_HTTP_LLM_IDLE_MS = 3 * 60_000;
export const MAX_PARTIAL_SUMMARY_CHARS = 32_000;
const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/**
 * Normalizes OpenAI-compatible base URLs:
 * - `http://127.0.0.1:11434/v1` or `.../v1/` -> `http://127.0.0.1:11434/v1/chat/completions`
 * - Leaves explicit `/chat/completions`, `/responses`, or other paths unchanged.
 */
export function normalizeOpenAiEndpoint(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\//i.test(trimmed)) {
    throw new CoreError(422, `HTTP LLM endpoint must be an http(s) URL: ${rawUrl}`, 'harness_scope');
  }
  const parsed = new URL(trimmed);
  if (/\/v1\/?$/i.test(parsed.pathname)) {
    parsed.pathname = `${parsed.pathname.replace(/\/+$/, '')}/chat/completions`;
    return parsed.toString();
  }
  return trimmed;
}

/**
 * Removes `<think>...</think>` blocks emitted by reasoning models (e.g. Qwen3/3.5, DeepSeek-R1),
 * including trailing unclosed `<think>` segments when an output is interrupted mid-thought.
 */
export function stripThinkingBlocks(raw: string): string {
  const withoutClosed = raw.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '');
  const openIdx = withoutClosed.search(/<think\b[^>]*>/i);
  const cleaned = openIdx >= 0 ? withoutClosed.slice(0, openIdx) : withoutClosed;
  return cleaned.trim();
}

export function extractTextFromLlmJson(payload: Record<string, unknown>): string {
  // OpenAI / DeepSeek Responses API format (`output_text` or `output[].content[].text`)
  if (typeof payload.output_text === 'string' && payload.output_text.trim()) {
    return stripThinkingBlocks(payload.output_text);
  }
  if (Array.isArray(payload.output)) {
    const parts: string[] = [];
    for (const item of payload.output as Array<{ type?: string; content?: Array<{ type?: string; text?: string }> }>) {
      if (item.type === 'reasoning') continue;
      if (Array.isArray(item.content)) {
        for (const c of item.content) {
          if (c.type === 'reasoning_text') continue;
          if (typeof c.text === 'string') parts.push(c.text);
        }
      }
    }
    if (parts.length) return stripThinkingBlocks(parts.join('\n'));
  }
  // OpenAI Chat Completions format (`choices[0].message.content`)
  if (Array.isArray(payload.choices)) {
    const first = payload.choices[0] as { message?: { content?: string } } | undefined;
    if (typeof first?.message?.content === 'string') {
      return stripThinkingBlocks(first.message.content);
    }
  }
  throw new CoreError(502, 'Proposal API returned no recognizable text output');
}

export interface HttpLlmUsage {
  tokenIn: number;
  tokenOut: number;
  promptCacheHitTokens: number | null;
  promptCacheMissTokens: number | null;
  cacheWriteTokens: number | null;
}

export interface HttpLlmRequestOptions {
  endpoint: string;
  apiKey?: string;
  model: string;
  systemPrompt: string;
  userPrompt: string;
  jsonMode?: boolean;
  temperature?: number;
  stream?: boolean;
  /** Total wall-clock ceiling in ms. `0` disables wall-clock kill (idle-only). */
  timeoutMs?: number;
  /** Silent inactivity limit in ms (resets on every HTTP byte/SSE token). `0` disables idle kill. */
  idleTimeoutMs?: number;
  maxResponseBytes?: number;
  label?: string;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
}

export interface HttpLlmResponse {
  text: string;
  usage: HttpLlmUsage | null;
  streamed: boolean;
}

function optNonNegInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null;
}

/**
 * Extracts normalized token & prefix-cache usage from OpenAI / DeepSeek / compatible JSON objects.
 * Unreported cache fields stay strictly `null` (NEVER coerced to `0`, NEVER equating `miss` to `write`).
 */
export function extractUsage(obj: unknown): HttpLlmUsage | null {
  if (!obj || typeof obj !== 'object') return null;
  const u = obj as {
    input_tokens?: unknown;
    output_tokens?: unknown;
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
    prompt_cache_hit_tokens?: unknown;
    prompt_cache_miss_tokens?: unknown;
    cache_read_input_tokens?: unknown;
    cache_creation_input_tokens?: unknown;
    cache_write_tokens?: unknown;
    prompt_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown } | null;
    input_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown } | null;
  };
  const rawIn = u.input_tokens ?? u.prompt_tokens;
  const rawOut = u.output_tokens ?? u.completion_tokens;
  if (rawIn === undefined && rawOut === undefined) return null;

  const promptCacheHitTokens =
    optNonNegInt(u.prompt_cache_hit_tokens)
    ?? optNonNegInt(u.prompt_tokens_details?.cached_tokens)
    ?? optNonNegInt(u.input_tokens_details?.cached_tokens)
    ?? optNonNegInt(u.cache_read_input_tokens);
  const promptCacheMissTokens = optNonNegInt(u.prompt_cache_miss_tokens);
  const cacheWriteTokens =
    optNonNegInt(u.cache_creation_input_tokens)
    ?? optNonNegInt(u.cache_write_tokens)
    ?? optNonNegInt(u.prompt_tokens_details?.cache_write_tokens)
    ?? optNonNegInt(u.input_tokens_details?.cache_write_tokens);

  return {
    tokenIn: Number(rawIn ?? 0) || 0,
    tokenOut: Number(rawOut ?? 0) || 0,
    promptCacheHitTokens,
    promptCacheMissTokens,
    cacheWriteTokens,
  };
}

/**
 * Produces a redacted, header-safe error summary from an HTTP LLM failure response.
 * Drops raw non-JSON response bodies completely so upstream proxies echoing `Authorization` / `Cookie`
 * headers or HTML dumps can never leak into SQLite or Agent retry prompts.
 */
export function sanitizeHttpErrorSummary(label: string, status: number, rawErrorText?: string): string {
  const raw = rawErrorText ?? '';
  const bytes = Buffer.byteLength(raw, 'utf8');
  if (bytes === 0) {
    return `${label} HTTP ${status}: empty error response`;
  }
  try {
    const parsed = JSON.parse(raw) as {
      error?: string | { code?: unknown; type?: unknown; message?: unknown };
      message?: unknown;
      code?: unknown;
      type?: unknown;
    };
    const errObj = parsed && typeof parsed === 'object' && parsed.error && typeof parsed.error === 'object'
      ? parsed.error
      : null;
    const parts: string[] = [];
    const code = errObj?.code ?? parsed?.code;
    const type = errObj?.type ?? parsed?.type;
    const msg = typeof parsed?.error === 'string'
      ? parsed.error
      : (errObj?.message ?? parsed?.message);
    if (typeof type === 'string' && type.trim()) parts.push(type.trim());
    if ((typeof code === 'string' || typeof code === 'number') && String(code).trim()) {
      parts.push(`code=${String(code).trim()}`);
    }
    if (typeof msg === 'string' && msg.trim()) {
      parts.push(msg.trim());
    }
    if (parts.length > 0) {
      return `${label} HTTP ${status}: ${sanitizeErrorForAgent(parts.join(' | '), 240)}`;
    }
    return `${label} HTTP ${status}: upstream returned JSON error body (${bytes} bytes redacted)`;
  } catch {
    return `${label} HTTP ${status}: upstream returned non-JSON error body (${bytes} bytes redacted)`;
  }
}

function executeSingleHttpLlm(
  urlStr: string,
  bodyObj: Record<string, unknown>,
  opts: {
    apiKey?: string;
    timeoutMs: number;
    idleTimeoutMs: number;
    maxResponseBytes: number;
    label: string;
    signal?: AbortSignal;
    onTextDelta?: (delta: string) => void;
  },
): Promise<{ status: number; rawErrorText?: string; response?: HttpLlmResponse }> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(opts.signal.reason instanceof Error ? opts.signal.reason : new Error('Run aborted'));
      return;
    }

    const parsedUrl = new URL(urlStr);
    const requester = parsedUrl.protocol === 'https:' ? httpsRequest : httpRequest;
    const payloadBuf = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const headers: Record<string, string | number> = {
      'Content-Type': 'application/json',
      'Content-Length': payloadBuf.byteLength,
      ...(bodyObj.stream === true ? { Accept: 'text/event-stream, application/json' } : { Accept: 'application/json' }),
      ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
    };

    let settled = false;
    let totalBytes = 0;
    const streamedText: string[] = [];
    const streamedReasoning: string[] = [];
    let streamedUsage: HttpLlmUsage | null = null;
    let wallTimer: NodeJS.Timeout | undefined;
    let idleTimer: NodeJS.Timeout | undefined;
    let activeRes: { destroy(): void } | undefined;

    const cleanup = () => {
      if (wallTimer) {
        clearTimeout(wallTimer);
        wallTimer = undefined;
      }
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      opts.signal?.removeEventListener('abort', onAbort);
    };

    const currentPartial = (): string | undefined => {
      if (streamedText.length === 0) return undefined;
      const cleaned = stripThinkingBlocks(streamedText.join(''));
      return cleaned ? cleaned.slice(0, MAX_PARTIAL_SUMMARY_CHARS) : undefined;
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const succeed = (val: { status: number; rawErrorText?: string; response?: HttpLlmResponse }) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };

    const req = requester(
      parsedUrl,
      {
        method: 'POST',
        headers,
        timeout: 0, // Managed explicitly by our idle + wall timers (avoids Node default 300s headersTimeout)
      },
      (res) => {
        activeRes = res;
        const status = res.statusCode ?? 0;
        const contentType = String(res.headers['content-type'] ?? '').toLowerCase();
        const isSse = status >= 200 && status < 300 && contentType.includes('text/event-stream');

        let sseBuffer = '';
        const rawChunks: Buffer[] = [];

        const processSseLine = (line: string) => {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith(':')) return;
          if (!trimmed.startsWith('data:')) return;
          const dataStr = trimmed.slice(5).trim();
          if (!dataStr || dataStr === '[DONE]') return;
          try {
            const frame = JSON.parse(dataStr) as {
              choices?: Array<{ delta?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown } }>;
              usage?: unknown;
            };
            const u = extractUsage(frame.usage);
            if (u) streamedUsage = u;
            const delta = frame.choices?.[0]?.delta;
            const deltaContent = delta?.content;
            if (typeof deltaContent === 'string' && deltaContent.length > 0) {
              streamedText.push(deltaContent);
              opts.onTextDelta?.(deltaContent);
            }
            const deltaReason = delta?.reasoning_content ?? delta?.reasoning;
            if (typeof deltaReason === 'string' && deltaReason.length > 0) {
              streamedReasoning.push(deltaReason);
            }
          } catch {
            // Ignore non-JSON heartbeat/comment SSE data lines
          }
        };

        res.on('data', (chunk: Buffer) => {
          resetIdle();
          totalBytes += chunk.byteLength;
          if (totalBytes > opts.maxResponseBytes) {
            req.destroy();
            fail(new CoreError(502, `${opts.label} response exceeded ${opts.maxResponseBytes} bytes`));
            return;
          }
          if (isSse) {
            sseBuffer += chunk.toString('utf8');
            let nl = sseBuffer.indexOf('\n');
            while (nl !== -1) {
              const line = sseBuffer.slice(0, nl);
              sseBuffer = sseBuffer.slice(nl + 1);
              processSseLine(line);
              nl = sseBuffer.indexOf('\n');
            }
          } else {
            rawChunks.push(chunk);
          }
        });

        res.on('end', () => {
          if (settled) return;
          if (status < 200 || status >= 300) {
            const errText = Buffer.concat(rawChunks).toString('utf8');
            succeed({ status, rawErrorText: errText });
            return;
          }
          if (isSse) {
            if (sseBuffer.trim()) processSseLine(sseBuffer);
            const cleaned = stripThinkingBlocks(streamedText.join(''));
            if (!cleaned) {
              const reasoningLen = streamedReasoning.join('').length;
              const detail = reasoningLen > 0
                ? `${opts.label} SSE stream produced only reasoning tokens (${reasoningLen} chars) with empty content (try stream: false or higher max_tokens)`
                : `${opts.label} SSE stream completed with empty text output`;
              fail(new CoreError(502, detail));
              return;
            }
            succeed({
              status,
              response: {
                text: cleaned,
                usage: streamedUsage,
                streamed: true,
              },
            });
            return;
          }

          const rawBody = Buffer.concat(rawChunks).toString('utf8');
          let parsedJson: Record<string, unknown>;
          try {
            parsedJson = JSON.parse(rawBody) as Record<string, unknown>;
          } catch {
            fail(new CoreError(502, `${opts.label} returned invalid JSON (${Buffer.byteLength(rawBody, 'utf8')} bytes redacted)`));
            return;
          }
          try {
            const text = extractTextFromLlmJson(parsedJson);
            const usage = extractUsage(parsedJson.usage);
            succeed({ status, response: { text, usage, streamed: false } });
          } catch (err) {
            fail(err instanceof Error ? err : new Error(String(err)));
          }
        });

        res.on('error', (err) => {
          fail(new Error(`${opts.label} stream error: ${err.message}`));
        });
      },
    );

    const resetIdle = () => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
      if (settled || !Number.isFinite(opts.idleTimeoutMs) || opts.idleTimeoutMs <= 0) return;
      idleTimer = setTimeout(() => {
        const partial = currentPartial();
        req.destroy();
        fail(
          createTimeoutError(
            'idle',
            `${opts.label} idle timed out after ${opts.idleTimeoutMs}ms without activity`,
            partial,
          ),
        );
      }, opts.idleTimeoutMs);
      idleTimer.unref();
    };

    const onAbort = () => {
      activeRes?.destroy();
      req.destroy();
      fail(opts.signal?.reason instanceof Error ? opts.signal.reason : new Error('Run aborted'));
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    if (Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0) {
      wallTimer = setTimeout(() => {
        const partial = currentPartial();
        req.destroy();
        fail(
          createTimeoutError(
            'wall',
            `${opts.label} timed out after ${opts.timeoutMs}ms (total wall-clock ceiling)`,
            partial,
          ),
        );
      }, opts.timeoutMs);
      wallTimer.unref();
    }

    req.on('error', (err) => {
      fail(new Error(`${opts.label} request failed: ${err.message}`));
    });

    resetIdle();
    req.end(payloadBuf);
  });
}

/**
 * Executes an OpenAI Responses API or Chat Completions HTTP request with zero `undici`
 * hidden headersTimeout limits, supporting SSE streaming, `timeoutMs === 0` (idle-only),
 * and automatic `<think>...</think>` stripping for local/cloud reasoning models.
 */
export async function callHttpLlm(opts: HttpLlmRequestOptions): Promise<HttpLlmResponse> {
  const endpoint = normalizeOpenAiEndpoint(opts.endpoint);
  const isChatCompletions = /\/chat\/completions\/?$/i.test(endpoint);
  const useStream = Boolean(opts.stream) && isChatCompletions;
  const label = opts.label ?? 'Proposal API';

  const rawTimeout = opts.timeoutMs;
  const timeoutMs = rawTimeout === 0 ? 0 : (rawTimeout ?? DEFAULT_HTTP_LLM_TIMEOUT_MS);
  const rawIdle = opts.idleTimeoutMs;
  const idleTimeoutMs = rawIdle === 0
    ? 0
    : (rawIdle ?? (timeoutMs > 0 ? Math.min(DEFAULT_HTTP_LLM_IDLE_MS, timeoutMs) : DEFAULT_HTTP_LLM_IDLE_MS));
  const maxResponseBytes = opts.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  const buildBody = (includeStreamOptions: boolean): Record<string, unknown> => {
    if (isChatCompletions) {
      return {
        model: opts.model,
        messages: [
          { role: 'system', content: opts.systemPrompt },
          { role: 'user', content: opts.userPrompt },
        ],
        ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
        ...(opts.jsonMode ? { response_format: { type: 'json_object' } } : {}),
        ...(useStream ? { stream: true } : {}),
        ...(useStream && includeStreamOptions ? { stream_options: { include_usage: true } } : {}),
      };
    }
    return {
      model: opts.model,
      instructions: opts.systemPrompt,
      input: opts.userPrompt,
      ...(opts.jsonMode ? { text: { format: { type: 'json_object' } } } : {}),
    };
  };

  let attempt = await executeSingleHttpLlm(endpoint, buildBody(true), {
    apiKey: opts.apiKey,
    timeoutMs,
    idleTimeoutMs,
    maxResponseBytes,
    label,
    signal: opts.signal,
    onTextDelta: opts.onTextDelta,
  });

  // Some local OpenAI-compatible servers reject `stream_options` with HTTP 400 -> retry once without it.
  if (
    useStream
    && attempt.status === 400
    && /stream_options|unknown field|extra inputs/i.test(attempt.rawErrorText ?? '')
  ) {
    attempt = await executeSingleHttpLlm(endpoint, buildBody(false), {
      apiKey: opts.apiKey,
      timeoutMs,
      idleTimeoutMs,
      maxResponseBytes,
      label,
      signal: opts.signal,
      onTextDelta: opts.onTextDelta,
    });
  }

  if (attempt.status < 200 || attempt.status >= 300 || !attempt.response) {
    throw new CoreError(502, sanitizeHttpErrorSummary(label, attempt.status, attempt.rawErrorText));
  }
  return attempt.response;
}
