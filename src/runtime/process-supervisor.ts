import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const BASELINE_ENV_KEYS = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'COMSPEC',
  'WINDIR',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USER',
  'LOGNAME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'LANG',
  'LC_ALL',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'SSL_CERT_FILE',
  'NODE_EXTRA_CA_CERTS',
]);

export function buildChildEnv(envRefs: string[]): NodeJS.ProcessEnv {
  const allowed = new Set<string>(BASELINE_ENV_KEYS);
  for (const ref of envRefs) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(ref)) {
      allowed.add(ref);
    }
  }
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const normalizedKey = process.platform === 'win32' ? key.toUpperCase() : key;
    if (allowed.has(key) || allowed.has(normalizedKey)) {
      env[key] = value;
    }
  }
  return env;
}

/**
 * On Windows, avoids PowerShell `.ps1` ExecutionPolicy traps by resolving `.cmd`/`.bat` shims
 * and invoking them via `cmd.exe /d /s /c`, while invoking `.exe` directly without a shell.
 */
export function resolveWin32Command(command: string): { file: string; needsCmdShim: boolean } {
  if (process.platform !== 'win32') return { file: command, needsCmdShim: false };
  const ext = extname(command).toLowerCase();
  if (ext === '.cmd' || ext === '.bat') return { file: command, needsCmdShim: true };
  if (ext === '.exe') return { file: command, needsCmdShim: false };

  const pathDirs = (process.env.PATH ?? '').split(';').filter(Boolean);
  for (const dir of pathDirs) {
    for (const candidateExt of ['.exe', '.cmd', '.bat']) {
      const full = join(dir, command + candidateExt);
      if (existsSync(full)) {
        return { file: full, needsCmdShim: candidateExt !== '.exe' };
      }
    }
  }
  return { file: command, needsCmdShim: false };
}

function quoteCmdArg(arg: string): string {
  if (arg === '') return '""';
  if (!/[\s"&|<>^()%!]/.test(arg)) return arg;
  return '"' + arg.replace(/"/g, '""') + '"';
}

export interface SupervisedSpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export function spawnSupervised(
  command: string,
  args: string[],
  options: SupervisedSpawnOptions,
): ChildProcess {
  if (process.platform === 'win32') {
    const resolved = resolveWin32Command(command);
    if (resolved.needsCmdShim) {
      const comspec = process.env.COMSPEC || 'cmd.exe';
      const cmdLine = [quoteCmdArg(resolved.file), ...args.map(quoteCmdArg)].join(' ');
      return spawn(comspec, ['/d', '/s', '/c', `"${cmdLine}"`], {
        cwd: options.cwd,
        env: options.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
    }
    return spawn(resolved.file, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
  }

  return spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

/**
 * Terminates a child process AND all of its descendant processes reliably on both
 * Windows (`taskkill /PID <pid> /T /F`) and POSIX (`process.kill(-pid, SIGTERM/SIGKILL)`).
 */
export async function killProcessTree(child: ChildProcess, graceMs = 1500): Promise<void> {
  const pid = child.pid;
  if (!pid || child.exitCode !== null) return;

  if (process.platform === 'win32') {
    try {
      await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        timeout: 5_000,
        windowsHide: true,
      });
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // Already exited
      }
    }
    // Wait for Node's child 'close' event so the Windows kernel finishes releasing CWD/file handles before callers unlink workDir
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, Math.min(graceMs, 1500));
      timer.unref();
      child.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    return;
  }

  try {
    process.kill(-pid, 'SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore
      }
    }
  }

  await new Promise<void>((resolve) => {
    if (child.exitCode !== null) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore
        }
      }
      resolve();
    }, graceMs);
    timer.unref();
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export async function probeCommandVersion(
  command: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 5_000,
): Promise<string> {
  return new Promise<string>((resolve) => {
    const child = spawnSupervised(command, ['--version'], { cwd: process.cwd(), env });
    let stdout = '';
    const timer = setTimeout(() => {
      void killProcessTree(child, 300);
      resolve('unknown');
    }, timeoutMs);
    timer.unref();
    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < 512) stdout += chunk.toString('utf8');
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve('unknown');
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      const line = stdout.trim().split(/\r?\n/)[0]?.slice(0, 120);
      resolve(code === 0 && line ? line : 'unknown');
    });
  });
}
