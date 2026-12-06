import { spawn, type ChildProcess } from 'node:child_process';
import { CoreError } from '../domain/errors.js';
import { redactLogSecrets } from '../runtime/log-rotator.js';
import { buildChildEnv, killProcessTree } from '../runtime/process-supervisor.js';
import { SAFE_ENV_REF_RE, SAFE_WSL_DISTRO_RE, type SandboxBackendKind } from './types.js';

export interface DockerExecOptions {
  input?: Buffer;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  maxOutputBytes?: number;
}

export interface DockerExecResult {
  exitCode: number;
  stdout: Buffer;
  stderr: Buffer;
}

export interface DockerSpawnOptions {
  env?: NodeJS.ProcessEnv;
}

export interface DockerCommandRunner {
  readonly backend: SandboxBackendKind;
  readonly wslDistro: string | null;
  exec(args: readonly string[], options?: DockerExecOptions): Promise<DockerExecResult>;
  spawn(args: readonly string[], options?: DockerSpawnOptions): ChildProcess;
  close(): Promise<void>;
}

const DEFAULT_MAX_BUFFER = 300 * 1024 * 1024; // Accommodates workspace tar streams up to 256 MiB + framing

/**
 * Decodes stderr from Docker CLI or Windows `wsl.exe` (which occasionally prefixes UTF-16LE banner lines),
 * redacting any sensitive values before surfacing to callers or logs.
 */
export function decodeWslAwareError(data: Buffer, maxChars = 1200): string {
  let slice = data;
  if (slice.length >= 6 && slice[0] === 0x77 && slice[1] === 0x00 && slice[2] === 0x73 && slice[3] === 0x00) {
    const nlIdx = slice.indexOf(Buffer.from([0x0a, 0x00]));
    if (nlIdx >= 0 && nlIdx + 2 < slice.length) {
      slice = slice.subarray(nlIdx + 2);
    } else {
      return redactLogSecrets(slice.toString('utf16le').replace(/\0/g, '').trim()).slice(-maxChars);
    }
  }
  const text = slice.toString('utf8').replace(/\0/g, '').trim();
  return redactLogSecrets(text).slice(-maxChars);
}

/**
 * Builds `docker exec` `-e KEY` flags (NEVER `-e KEY=VALUE` for secret `envRefs`!) and the corresponding
 * strictly allowlisted child process environment.
 * On WSL Docker, populates `WSLENV=<ref1>:<ref2>` so ONLY explicitly declared variables cross into WSL2.
 */
export function buildDockerExecEnv(
  envRefs: readonly string[],
  extraEnv: Record<string, string> | undefined,
  isWsl: boolean,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): { envFlags: string[]; childEnv: NodeJS.ProcessEnv; injectedRefs: string[] } {
  const validRefs: string[] = [];
  const seen = new Set<string>();
  for (const ref of envRefs) {
    if (SAFE_ENV_REF_RE.test(ref) && !seen.has(ref)) {
      seen.add(ref);
      validRefs.push(ref);
    }
  }

  // Start from minimal baseline OS keys (PATH, SYSTEMROOT, etc.) without pulling arbitrary `.env` secrets.
  const childEnv: NodeJS.ProcessEnv = sourceEnv === process.env
    ? buildChildEnv(validRefs)
    : (() => {
        const out: NodeJS.ProcessEnv = {};
        for (const baseKey of ['PATH', 'SYSTEMROOT', 'COMSPEC', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE']) {
          if (sourceEnv[baseKey] !== undefined) out[baseKey] = sourceEnv[baseKey];
        }
        for (const ref of validRefs) {
          if (sourceEnv[ref] !== undefined) out[ref] = sourceEnv[ref];
        }
        return out;
      })();

  const envFlags: string[] = [];
  const injectedRefs: string[] = [];
  const wslForward: string[] = [];

  for (const ref of validRefs) {
    if (childEnv[ref] !== undefined) {
      // Name-only `-e KEY`: value stays strictly in process env, never in argv or `docker inspect`!
      envFlags.push('-e', ref);
      injectedRefs.push(ref);
      wslForward.push(ref);
    }
  }

  if (extraEnv) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (!SAFE_ENV_REF_RE.test(k) || seen.has(k)) continue;
      childEnv[k] = v;
      envFlags.push('-e', k);
      wslForward.push(k);
    }
  }

  if (isWsl) {
    childEnv.WSLENV = wslForward.join(':');
  }

  return { envFlags, childEnv, injectedRefs };
}

export function validateWslDistro(raw?: string | null): string | null {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed) return null;
  if (!SAFE_WSL_DISTRO_RE.test(trimmed)) {
    throw new CoreError(422, `Invalid WSL distro name: ${trimmed}`);
  }
  return trimmed;
}

/**
 * Zero-dependency Docker CLI runner supporting native Docker Desktop (`docker`)
 * and Windows WSL2 Docker (`wsl -d <distro> -- docker`) with a lazy background keepalive anchor.
 */
export class CliDockerRunner implements DockerCommandRunner {
  readonly backend: SandboxBackendKind;
  readonly wslDistro: string | null;
  private anchor: ChildProcess | null = null;
  private closed = false;

  constructor(options: { wslDistro?: string | null; dockerBin?: string } = {}) {
    this.wslDistro = validateWslDistro(options.wslDistro);
    this.backend = this.wslDistro ? 'wsl-docker' : 'docker';
    this.dockerBin = options.dockerBin?.trim() || 'docker';
  }

  private readonly dockerBin: string;

  private ensureWslAnchor(): void {
    if (!this.wslDistro || this.anchor || this.closed) return;
    // Matches how-agentic Ch10: systemd services inside WSL can shut down between CLI calls without an anchor process.
    try {
      const proc = spawn('wsl', ['-d', this.wslDistro, '--', 'sh', '-c', 'cat >/dev/null'], {
        stdio: ['pipe', 'ignore', 'ignore'],
        windowsHide: true,
      });
      proc.unref();
      proc.once('exit', () => {
        if (this.anchor === proc) this.anchor = null;
      });
      proc.on('error', () => {
        if (this.anchor === proc) this.anchor = null;
      });
      this.anchor = proc;
    } catch {
      this.anchor = null;
    }
  }

  private commandTuple(args: readonly string[]): { file: string; fullArgs: string[] } {
    if (this.wslDistro) {
      return { file: 'wsl', fullArgs: ['-d', this.wslDistro, '--', this.dockerBin, ...args] };
    }
    return { file: this.dockerBin, fullArgs: [...args] };
  }

  spawn(args: readonly string[], options: DockerSpawnOptions = {}): ChildProcess {
    if (this.wslDistro) this.ensureWslAnchor();
    const { file, fullArgs } = this.commandTuple(args);
    return spawn(file, fullArgs, {
      env: options.env ?? buildChildEnv([]),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  }

  async exec(args: readonly string[], options: DockerExecOptions = {}): Promise<DockerExecResult> {
    if (options.signal?.aborted) {
      return { exitCode: 130, stdout: Buffer.alloc(0), stderr: Buffer.from('[aborted]') };
    }
    const maxBytes = options.maxOutputBytes ?? DEFAULT_MAX_BUFFER;
    const timeoutMs = options.timeoutMs ?? 45_000;
    const child = this.spawn(args, { env: options.env });

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    let overflowed = false;

    child.stdout?.on('data', (chunk: Buffer) => {
      outLen += chunk.length;
      if (outLen > maxBytes) {
        overflowed = true;
        void killProcessTree(child, 300);
        return;
      }
      outChunks.push(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      if (errLen < 64 * 1024) {
        errChunks.push(chunk);
        errLen += chunk.length;
      }
    });

    if (options.input && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(options.input);
    } else {
      child.stdin?.end();
    }

    return new Promise<DockerExecResult>((resolve) => {
      let settled = false;
      const finish = (exitCode: number, extraStderr?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        if (extraStderr) errChunks.push(Buffer.from(extraStderr, 'utf8'));
        resolve({
          exitCode,
          stdout: Buffer.concat(outChunks),
          stderr: Buffer.concat(errChunks),
        });
      };
      const onAbort = () => {
        void killProcessTree(child, 300);
        finish(130, '\n[aborted]');
      };
      const timer = setTimeout(() => {
        void killProcessTree(child, 500);
        finish(124, `\n[docker timed out after ${timeoutMs}ms]`);
      }, Math.max(500, timeoutMs));
      timer.unref();

      options.signal?.addEventListener('abort', onAbort, { once: true });
      child.on('error', (err) => finish(127, err.message));
      child.once('close', (code) => {
        if (overflowed) {
          finish(1, `\n[docker stdout exceeded maxOutputBytes (${maxBytes})]`);
        } else {
          finish(code ?? 1);
        }
      });
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const proc = this.anchor;
    this.anchor = null;
    if (!proc) return;
    try {
      proc.stdin?.end();
    } catch {
      // Ignore
    }
    await killProcessTree(proc, 400);
  }
}
