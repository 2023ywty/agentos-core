import { execFile } from 'node:child_process';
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
