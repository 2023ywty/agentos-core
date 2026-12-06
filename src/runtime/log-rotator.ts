import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';

export interface RotatingLoggerOptions {
  filePath: string;
  maxBytes?: number;
  maxFiles?: number;
  now?: () => Date;
}

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB per file
const DEFAULT_MAX_FILES = 5; // Up to ~25 MiB total retained

/**
 * Redacts high-risk credential patterns defensively before persisting daemon logs or errors.
 */
export function redactLogSecrets(line: string): string {
  return line
    .replace(/(#access=)[A-Za-z0-9_-]{8,}/gi, '$1[REDACTED]')
    .replace(/(Access Token:\s*)[A-Za-z0-9_-]{8,}/gi, '$1[REDACTED]')
    .replace(/(\b(?:Proxy-)?Authorization\s*[:=]\s*["']?)(?:Bearer|Basic|Token)?\s*[^\r\n"',;}{]+/gi, '$1[REDACTED]')
    .replace(/(\b(?:X-Api-Key|Cookie|Set-Cookie)\s*[:=]\s*["']?)[^\r\n"',;}{]+/gi, '$1[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[REDACTED]')
    .replace(/(Basic\s+)[A-Za-z0-9+/=]{8,}/gi, '$1[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, 'sk-[REDACTED]')
    .replace(/("?(?:token|secret|api_?key|app_?secret|encrypt_?key|password|passwd)"?\s*[:=]\s*"?)([^"\s,;}{]{6,})/gi, '$1[REDACTED]');
}

/**
 * Strips raw HTTP header lines, echoed request-header JSON blocks, and secret tokens
 * before feeding error summaries back into retry/rework/resolver Agent prompts.
 */
export function sanitizeErrorForAgent(raw: string, maxLen = 400): string {
  const withoutHeaderBlocks = raw
    .replace(/"(?:headers|request_headers|rawHeaders)"\s*:\s*\{[^{}]*\}/gi, '"headers":"[REDACTED]"')
    .split(/\r?\n/)
    .filter((line) => !/^\s*(?:proxy-authorization|authorization|x-api-key|cookie|set-cookie)\s*:/i.test(line))
    .join(' ');
  const redacted = redactLogSecrets(withoutHeaderBlocks)
    .replace(/\s+/g, ' ')
    .trim();
  if (!redacted) return '(error redacted)';
  return redacted.length > maxLen ? `${redacted.slice(0, Math.max(0, maxLen - 1))}…` : redacted;
}

/**
 * Windows-safe in-process rotating log file writer.
 * Because this process owns and closes its own file descriptor prior to rename,
 * rotation works reliably on Win32 without EBUSY/EPERM handle-lock conflicts.
 */
export class RotatingFileLogger {
  readonly filePath: string;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private readonly now: () => Date;
  private fd: number | null = null;
  private currentSize = 0;
  private closed = false;

  constructor(options: RotatingLoggerOptions) {
    this.filePath = options.filePath;
    this.maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_MAX_BYTES);
    this.maxFiles = Math.max(1, Math.min(20, options.maxFiles ?? DEFAULT_MAX_FILES));
    this.now = options.now ?? (() => new Date());
    mkdirSync(dirname(this.filePath), { recursive: true });
    this.openCurrent();
  }

  private openCurrent(): void {
    if (this.fd !== null) return;
    this.fd = openSync(this.filePath, 'a', 0o600);
    try {
      this.currentSize = statSync(this.filePath).size;
    } catch {
      this.currentSize = 0;
    }
  }

  private rotateIfNeeded(incomingBytes: number): void {
    if (this.currentSize + incomingBytes <= this.maxBytes || this.currentSize === 0) {
      return;
    }
    if (this.fd !== null) {
      try {
        closeSync(this.fd);
      } catch {
        // Ignore close errors
      }
      this.fd = null;
    }

    // Remove oldest archive, shift .N-1 -> .N, then active -> .1
    const oldest = `${this.filePath}.${this.maxFiles}`;
    if (existsSync(oldest)) {
      try {
        unlinkSync(oldest);
      } catch {
        // Best-effort cleanup
      }
    }
    for (let i = this.maxFiles - 1; i >= 1; i -= 1) {
      const src = `${this.filePath}.${i}`;
      const dst = `${this.filePath}.${i + 1}`;
      if (existsSync(src)) {
        try {
          if (existsSync(dst)) unlinkSync(dst);
          renameSync(src, dst);
        } catch {
          // Best-effort shift
        }
      }
    }
    if (existsSync(this.filePath)) {
      const firstArchive = `${this.filePath}.1`;
      try {
        if (existsSync(firstArchive)) unlinkSync(firstArchive);
        renameSync(this.filePath, firstArchive);
      } catch {
        // Fallback: reopen current file if rename fails
      }
    }

    this.currentSize = 0;
    this.openCurrent();
  }

  writeLine(level: 'INFO' | 'ERR', rawMessage: string): void {
    if (this.closed) return;
    const text = redactLogSecrets(rawMessage).replace(/\r\n/g, '\n');
    const lines = text.split('\n');
    // Drop single trailing empty split produced by trailing newline
    if (lines.length > 1 && lines[lines.length - 1] === '') {
      lines.pop();
    }
    const ts = this.now().toISOString();
    let payload = '';
    for (const line of lines) {
      payload += `[${ts}] [${level}] ${line}\n`;
    }
    const buf = Buffer.from(payload, 'utf8');
    this.rotateIfNeeded(buf.length);
    if (this.fd === null) this.openCurrent();
    if (this.fd !== null) {
      writeSync(this.fd, buf);
      this.currentSize += buf.length;
    }
  }

  /**
   * Redirects process stdout/stderr into this rotating log file.
   * Returns a restore function for clean shutdown or testing.
   */
  captureProcessStreams(): () => void {
    const origStdout = process.stdout.write.bind(process.stdout);
    const origStderr = process.stderr.write.bind(process.stderr);

    const makeWriter = (level: 'INFO' | 'ERR'): typeof process.stdout.write => {
      return ((chunk: string | Uint8Array, encodingOrCb?: BufferEncoding | ((err?: Error | null) => void), cb?: (err?: Error | null) => void) => {
        const encoding = typeof encodingOrCb === 'string' ? encodingOrCb : 'utf8';
        const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
        try {
          const str = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString(encoding);
          this.writeLine(level, str);
          callback?.(null);
          return true;
        } catch (err) {
          callback?.(err instanceof Error ? err : new Error(String(err)));
          return false;
        }
      }) as typeof process.stdout.write;
    };

    process.stdout.write = makeWriter('INFO');
    process.stderr.write = makeWriter('ERR');

    return () => {
      process.stdout.write = origStdout;
      process.stderr.write = origStderr;
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.fd !== null) {
      try {
        closeSync(this.fd);
      } catch {
        // Ignore
      }
      this.fd = null;
    }
  }
}

/**
 * Reads the last `maxLines` lines chronologically across the active log file and rotated archives (`.1`, `.2`, ...).
 */
export function readLogTail(filePath: string, maxLines = 100): string[] {
  const limit = Math.max(1, Math.min(5000, Math.trunc(maxLines)));

  const readFileLines = (p: string): string[] => {
    if (!existsSync(p)) return [];
    try {
      const content = readFileSync(p, 'utf8');
      if (!content) return [];
      const raw = content.replace(/\r\n/g, '\n').split('\n');
      if (raw.length > 0 && raw[raw.length - 1] === '') raw.pop();
      return raw;
    } catch {
      return [];
    }
  };

  // Collect chunks newest-first until we have enough lines, then reverse chunks back into chronological order
  const chunksNewestFirst: string[][] = [];
  let total = 0;

  const active = readFileLines(filePath);
  if (active.length > 0) {
    chunksNewestFirst.push(active);
    total += active.length;
  }

  for (let i = 1; i <= 20 && total < limit; i += 1) {
    const archivePath = `${filePath}.${i}`;
    if (!existsSync(archivePath)) break;
    const lines = readFileLines(archivePath);
    if (lines.length > 0) {
      chunksNewestFirst.push(lines);
      total += lines.length;
    }
  }

  const combined: string[] = [];
  for (let i = chunksNewestFirst.length - 1; i >= 0; i -= 1) {
    combined.push(...chunksNewestFirst[i]!);
  }
  return combined.slice(-limit);
}
