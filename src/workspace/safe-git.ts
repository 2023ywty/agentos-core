import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';

const HARDENED_GIT_FLAGS = [
  '-c', `core.hooksPath=${NULL_DEVICE}`,
  '-c', 'core.fsmonitor=false',
  '-c', 'core.attributesFile=',
  '-c', 'protocol.ext.allow=never',
  '-c', 'core.quotepath=false',
];

function buildGitEnv(localOnly: boolean): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    SYSTEMROOT: process.env.SYSTEMROOT,
    TEMP: process.env.TEMP,
    TMP: process.env.TMP,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: NULL_DEVICE,
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C',
  };
  if (localOnly) {
    base.GIT_NO_LAZY_FETCH = '1';
    base.GIT_ALLOW_PROTOCOL = '';
  }
  return base;
}

export interface GitRunOptions {
  localOnly?: boolean;
  timeoutMs?: number;
  maxBuffer?: number;
}

export async function runGit(
  cwd: string,
  args: string[],
  options: GitRunOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync('git', [...HARDENED_GIT_FLAGS, ...args], {
    cwd,
    env: buildGitEnv(options.localOnly ?? true),
    timeout: options.timeoutMs ?? 30_000,
    maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
    encoding: 'utf8',
    windowsHide: true,
  });
  return { stdout, stderr };
}

export interface GitRawRunOptions extends GitRunOptions {
  env?: Record<string, string>;
  input?: string | Buffer;
  allowNonZero?: boolean;
}

export async function runGitRaw(
  cwd: string,
  args: string[],
  options: GitRawRunOptions = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const timeoutMs = options.timeoutMs ?? 30_000;
  const maxBuffer = options.maxBuffer ?? 16 * 1024 * 1024;
  const env: NodeJS.ProcessEnv = {
    ...buildGitEnv(options.localOnly ?? true),
    ...(options.env ?? {}),
  };

  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', [...HARDENED_GIT_FLAGS, ...args], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch { /* ignore */ }
      rejectPromise(err);
    };

    const timer = setTimeout(() => {
      fail(new Error(`git ${args[0] ?? ''} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk: Buffer) => {
      outLen += chunk.length;
      if (outLen > maxBuffer) {
        fail(new Error(`git ${args[0] ?? ''} stdout exceeded maxBuffer (${maxBuffer})`));
        return;
      }
      outChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      errLen += chunk.length;
      if (errLen > maxBuffer) {
        fail(new Error(`git ${args[0] ?? ''} stderr exceeded maxBuffer (${maxBuffer})`));
        return;
      }
      errChunks.push(chunk);
    });
    child.on('error', (err) => fail(err));
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const exitCode = code ?? 1;
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (exitCode !== 0 && !options.allowNonZero) {
        const err = new Error(
          `git ${args[0] ?? ''} exited with code ${exitCode}: ${stderr.trim() || stdout.trim()}`.trim(),
        );
        rejectPromise(err);
        return;
      }
      resolvePromise({ exitCode, stdout, stderr });
    });

    if (options.input !== undefined) {
      child.stdin.end(options.input);
    } else {
      child.stdin.end();
    }
  });
}

export async function runGitBuffer(
  cwd: string,
  args: string[],
  options: GitRunOptions = {},
): Promise<Buffer> {
  const { stdout } = await execFileAsync('git', [...HARDENED_GIT_FLAGS, ...args], {
    cwd,
    env: buildGitEnv(options.localOnly ?? true),
    timeout: options.timeoutMs ?? 15_000,
    maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
    encoding: 'buffer',
    windowsHide: true,
  });
  return stdout;
}
