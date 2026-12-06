import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CoreError } from '../domain/errors.js';
import { readLogTail } from './log-rotator.js';

const execFileAsync = promisify(execFile);

export interface DaemonConfig {
  port: number;
  allow: string[];
  maxConcurrentRuns: number;
  envFile?: string;
  noFeishu: boolean;
  wslDistro?: string;
  toolsRoot: string;
  logMaxBytes?: number;
  logMaxFiles?: number;
}

export interface DaemonState {
  pid: number;
  instanceId: string;
  origin: string;
  port: number;
  startedAt: number;
  dataDir: string;
  allowedRoots: string[];
  envFile: string | null;
  feishuEnabled: boolean;
  logFile: string;
  nodeVersion: string;
  appVersion: string;
}

export interface DaemonHealth {
  ok: boolean;
  version: string;
  instanceId?: string;
}

export interface DaemonAutostartStatus {
  enabled: boolean;
  platform: NodeJS.Platform;
  startupDir: string;
  launcherPath: string;
}

export interface DaemonStatusReport {
  running: boolean;
  healthy: boolean;
  staleCleaned: boolean;
  stalePidMismatch: boolean;
  uptimeMs: number | null;
  dataDir: string;
  logFile: string;
  state: DaemonState | null;
  config: DaemonConfig | null;
  autostart: DaemonAutostartStatus;
  overview?: {
    projects: number;
    activeRuns: number;
    pendingApprovals: number;
    feishuConfigured: boolean;
    feishuLongConn?: string;
  };
}

export interface DaemonManagerOptions {
  dataDir: string;
  cliEntry?: string;
  toolsRoot?: string;
  startupDir?: string;
  trayScriptPath?: string;
  nodeExecPath?: string;
}

const DEFAULT_STARTUP_FILENAME = 'AgentOS-Core.vbs';

export function resolveDefaultCliEntry(): string {
  // This file compiles to dist/src/runtime/daemon.js -> CLI entry is dist/src/cli/main.js
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '..', 'cli', 'main.js');
}

export function resolveDefaultToolsRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // dist/src/runtime -> repo root is 3 levels up when compiled, or 2 levels up from src/runtime
  const candidate3 = resolve(here, '..', '..', '..');
  if (existsSync(join(candidate3, 'package.json'))) return candidate3;
  const candidate2 = resolve(here, '..', '..');
  if (existsSync(join(candidate2, 'package.json'))) return candidate2;
  return process.cwd();
}

export function resolveDefaultStartupDir(): string {
  const appData = process.env.APPDATA?.trim() || join(homedir(), 'AppData', 'Roaming');
  return join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // EPERM means the process exists but belongs to another user/elevation level
    return code === 'EPERM';
  }
}

function writeJsonAtomic(filePath: string, value: unknown, mode = 0o600): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode });
  renameSync(tmpPath, filePath);
}

function writeTextAtomic(filePath: string, text: string, mode = 0o600): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmpPath, text, { encoding: 'utf8', mode });
  renameSync(tmpPath, filePath);
}

function safeUnlink(filePath: string): void {
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    // Ignore cleanup race
  }
}

function escapeVbsString(value: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new CoreError(422, `Invalid control character in autostart path: ${value}`);
  }
  return value.replace(/"/g, '""');
}

async function fetchHealth(origin: string, timeoutMs = 1500): Promise<DaemonHealth | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref();
  try {
    const res = await fetch(`${origin}/api/v1/health`, {
      method: 'GET',
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const json = (await res.json()) as Partial<DaemonHealth>;
    if (json && json.ok === true && typeof json.version === 'string') {
      return {
        ok: true,
        version: json.version,
        instanceId: typeof json.instanceId === 'string' ? json.instanceId : undefined,
      };
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function forceKillPidTree(pid: number): Promise<void> {
  if (!isPidAlive(pid)) return;
  if (process.platform === 'win32') {
    try {
      await execFileAsync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        timeout: 5_000,
        windowsHide: true,
      });
      return;
    } catch {
      // Fallback below
    }
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already dead
  }
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 80));
  }
  return !isPidAlive(pid);
}

/**
 * Manages the local background resident daemon lifecycle for AgentOS Core on Windows:
 * - Separate `daemon-state.json` (no secrets) & `daemon.token` (mode 0600)
 * - Authenticated graceful HTTP shutdown (`POST /api/v1/system/shutdown`) before any force kill
 * - `instanceId` verification on `/api/v1/health` to prevent PID-reuse collisions
 * - Windowless detached launch (`windowsHide: true`, `stdio: 'ignore'`)
 * - Rotating log inspection, one-click Workbench launch, optional Startup folder autostart & tray UI
 */
export class DaemonManager {
  readonly dataDir: string;
  readonly statePath: string;
  readonly tokenPath: string;
  readonly configPath: string;
  readonly logFile: string;
  readonly cliEntry: string;
  readonly toolsRoot: string;
  readonly startupDir: string;
  readonly trayScriptPath: string;
  readonly nodeExecPath: string;

  constructor(options: DaemonManagerOptions) {
    this.dataDir = resolve(options.dataDir);
    this.statePath = join(this.dataDir, 'daemon-state.json');
    this.tokenPath = join(this.dataDir, 'daemon.token');
    this.configPath = join(this.dataDir, 'daemon-config.json');
    this.logFile = join(this.dataDir, 'logs', 'agentos.log');
    this.cliEntry = resolve(options.cliEntry ?? resolveDefaultCliEntry());
    this.toolsRoot = resolve(options.toolsRoot ?? resolveDefaultToolsRoot());
    this.startupDir = resolve(options.startupDir ?? resolveDefaultStartupDir());
    this.trayScriptPath = resolve(options.trayScriptPath ?? join(this.toolsRoot, 'scripts', 'agentos-tray.ps1'));
    this.nodeExecPath = options.nodeExecPath ?? process.execPath;
  }

  readState(): DaemonState | null {
    if (!existsSync(this.statePath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, 'utf8')) as DaemonState;
      if (!parsed || typeof parsed.pid !== 'number' || typeof parsed.origin !== 'string' || typeof parsed.instanceId !== 'string') {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  readToken(): string | null {
    if (!existsSync(this.tokenPath)) return null;
    try {
      const token = readFileSync(this.tokenPath, 'utf8').trim();
      return token.length > 0 ? token : null;
    } catch {
      return null;
    }
  }

  readConfig(): DaemonConfig | null {
    if (!existsSync(this.configPath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(this.configPath, 'utf8')) as DaemonConfig;
      if (!parsed || typeof parsed.port !== 'number') return null;
      return parsed;
    } catch {
      return null;
    }
  }

  writeConfig(config: DaemonConfig): void {
    writeJsonAtomic(this.configPath, config, 0o600);
  }

  /** Called by the `serve --daemon-worker` process once HTTP server is listening. */
  writeRuntimeFiles(state: DaemonState, token: string): void {
    writeTextAtomic(this.tokenPath, token, 0o600);
    writeJsonAtomic(this.statePath, state, 0o600);
  }

  /** Called by the worker during clean shutdown — only removes files belonging to `expectedInstanceId`. */
  cleanupRuntimeFiles(expectedInstanceId?: string): void {
    if (expectedInstanceId) {
      const current = this.readState();
      if (current && current.instanceId !== expectedInstanceId) {
        return; // Another worker superseded us; do not delete its state
      }
    }
    safeUnlink(this.statePath);
    safeUnlink(this.tokenPath);
  }

  async getStatus(options: { includeOverview?: boolean } = {}): Promise<DaemonStatusReport> {
    const autostart = this.autostartStatus();
    const config = this.readConfig();
    const state = this.readState();

    if (!state) {
      return {
        running: false,
        healthy: false,
        staleCleaned: false,
        stalePidMismatch: false,
        uptimeMs: null,
        dataDir: this.dataDir,
        logFile: this.logFile,
        state: null,
        config,
        autostart,
      };
    }

    const alive = isPidAlive(state.pid);
    if (!alive) {
      this.cleanupRuntimeFiles(state.instanceId);
      return {
        running: false,
        healthy: false,
        staleCleaned: true,
        stalePidMismatch: false,
        uptimeMs: null,
        dataDir: this.dataDir,
        logFile: this.logFile,
        state: null,
        config,
        autostart,
      };
    }

    const health = await fetchHealth(state.origin, 1500);
    const matched = Boolean(health?.ok && health.instanceId === state.instanceId);

    if (!matched) {
      return {
        running: false,
        healthy: false,
        staleCleaned: false,
        stalePidMismatch: true,
        uptimeMs: null,
        dataDir: this.dataDir,
        logFile: this.logFile,
        state,
        config,
        autostart,
      };
    }

    const report: DaemonStatusReport = {
      running: true,
      healthy: true,
      staleCleaned: false,
      stalePidMismatch: false,
      uptimeMs: Math.max(0, Date.now() - state.startedAt),
      dataDir: this.dataDir,
      logFile: state.logFile || this.logFile,
      state,
      config,
      autostart,
    };

    if (options.includeOverview) {
      const token = this.readToken();
      if (token) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 2000);
          timer.unref();
          const res = await fetch(`${state.origin}/api/v1/overview`, {
            headers: { Authorization: `Bearer ${token}` },
            signal: controller.signal,
          });
          clearTimeout(timer);
          if (res.ok) {
            const ov = (await res.json()) as {
              info?: { activeRuns?: number };
              projects?: unknown[];
              pendingTodos?: unknown[];
              feishu?: { configured?: boolean; longConn?: { state?: string } };
            };
            report.overview = {
              projects: ov.projects?.length ?? 0,
              activeRuns: ov.info?.activeRuns ?? 0,
              pendingApprovals: ov.pendingTodos?.length ?? 0,
              feishuConfigured: Boolean(ov.feishu?.configured),
              feishuLongConn: ov.feishu?.longConn?.state,
            };
          }
        } catch {
          // Overview enrichment is best-effort
        }
      }
    }

    return report;
  }

  async start(overrides: Partial<DaemonConfig> & { readyTimeoutMs?: number } = {}): Promise<{
    alreadyRunning: boolean;
    status: DaemonStatusReport;
    workbenchUrl: string | null;
  }> {
    const existing = await this.getStatus();
    if (existing.running && existing.healthy) {
      const token = this.readToken();
      return {
        alreadyRunning: true,
        status: existing,
        workbenchUrl: existing.state && token ? `${existing.state.origin}/#access=${token}` : null,
      };
    }

    if (!existsSync(this.cliEntry)) {
      throw new CoreError(500, `CLI entry not found at ${this.cliEntry}. Run "npm run build" first.`);
    }

    const saved = this.readConfig();
    const defaultEnvPath = join(this.toolsRoot, '.env');
    const merged: DaemonConfig = {
      port: overrides.port ?? saved?.port ?? 8765,
      allow: overrides.allow && overrides.allow.length > 0 ? overrides.allow : (saved?.allow ?? []),
      maxConcurrentRuns: overrides.maxConcurrentRuns ?? saved?.maxConcurrentRuns ?? 3,
      envFile: overrides.envFile ?? saved?.envFile ?? (existsSync(defaultEnvPath) ? defaultEnvPath : undefined),
      noFeishu: overrides.noFeishu ?? saved?.noFeishu ?? false,
      wslDistro: overrides.wslDistro !== undefined ? (overrides.wslDistro || undefined) : saved?.wslDistro,
      toolsRoot: resolve(overrides.toolsRoot ?? saved?.toolsRoot ?? this.toolsRoot),
      logMaxBytes: overrides.logMaxBytes ?? saved?.logMaxBytes,
      logMaxFiles: overrides.logMaxFiles ?? saved?.logMaxFiles,
    };
    this.writeConfig(merged);

    mkdirSync(join(this.dataDir, 'logs'), { recursive: true });
    const expectedInstanceId = randomUUID();
    const workerArgs: string[] = [
      this.cliEntry,
      'serve',
      '--daemon-worker',
      '--instance-id',
      expectedInstanceId,
      '--data-dir',
      this.dataDir,
      '--port',
      String(merged.port),
      '--max-concurrent-runs',
      String(merged.maxConcurrentRuns),
    ];
    for (const root of merged.allow) {
      workerArgs.push('--allow', root);
    }
    if (merged.envFile) {
      workerArgs.push('--env-file', merged.envFile);
    }
    if (merged.noFeishu) {
      workerArgs.push('--no-feishu');
    }
    if (merged.wslDistro) {
      workerArgs.push('--wsl', merged.wslDistro);
    }

    const child = spawn(this.nodeExecPath, workerArgs, {
      cwd: merged.toolsRoot,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: {
        ...process.env,
        ...(merged.logMaxBytes ? { AGENTOS_LOG_MAX_BYTES: String(merged.logMaxBytes) } : {}),
        ...(merged.logMaxFiles ? { AGENTOS_LOG_MAX_FILES: String(merged.logMaxFiles) } : {}),
      },
    });
    const childPid = child.pid;
    child.unref();

    const deadline = Date.now() + (overrides.readyTimeoutMs ?? 15_000);
    while (Date.now() < deadline) {
      const state = this.readState();
      if (state && state.instanceId === expectedInstanceId) {
        const health = await fetchHealth(state.origin, 1000);
        if (health?.ok && health.instanceId === expectedInstanceId) {
          // Persist the actual resolved listening port when started with ephemeral `--port 0` so future restarts/autostart stay stable
          if (merged.port === 0 && state.port > 0) {
            this.writeConfig({ ...merged, port: state.port });
          }
          const status = await this.getStatus({ includeOverview: true });
          const token = this.readToken();
          return {
            alreadyRunning: false,
            status,
            workbenchUrl: token ? `${state.origin}/#access=${token}` : null,
          };
        }
      }
      if (childPid && !isPidAlive(childPid)) {
        const tail = readLogTail(this.logFile, 25).join('\n');
        throw new CoreError(
          500,
          `AgentOS daemon exited early (PID ${childPid}). Recent log:\n${tail || '(no log output)'}`,
        );
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    if (childPid && isPidAlive(childPid)) {
      await forceKillPidTree(childPid);
    }
    const tail = readLogTail(this.logFile, 25).join('\n');
    throw new CoreError(
      504,
      `Timed out waiting for AgentOS daemon startup. Recent log:\n${tail || '(no log output)'}`,
    );
  }

  async stop(options: { graceMs?: number; force?: boolean } = {}): Promise<{
    stopped: boolean;
    wasRunning: boolean;
    method: 'not-running' | 'stale-cleaned' | 'graceful-http' | 'force-kill';
    pid: number | null;
  }> {
    const state = this.readState();
    if (!state) {
      return { stopped: true, wasRunning: false, method: 'not-running', pid: null };
    }

    if (!isPidAlive(state.pid)) {
      this.cleanupRuntimeFiles(state.instanceId);
      return { stopped: true, wasRunning: false, method: 'stale-cleaned', pid: state.pid };
    }

    const health = await fetchHealth(state.origin, 1500);
    const verifiedIdentity = Boolean(health?.ok && health.instanceId === state.instanceId);

    if (!verifiedIdentity && !options.force) {
      throw new CoreError(
        409,
        `Refusing to terminate PID ${state.pid}: /api/v1/health did not match recorded instanceId ${state.instanceId.slice(0, 8)} (possible PID reuse). Pass --force to override or verify manually.`,
      );
    }

    const graceMs = options.graceMs ?? 8_000;
    const token = this.readToken();
    if (verifiedIdentity && token) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3000);
        timer.unref();
        const res = await fetch(`${state.origin}/api/v1/system/shutdown`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (res.status === 202 || res.ok) {
          const exited = await waitForPidExit(state.pid, graceMs);
          if (exited) {
            this.cleanupRuntimeFiles(state.instanceId);
            return { stopped: true, wasRunning: true, method: 'graceful-http', pid: state.pid };
          }
        }
      } catch {
        // Fall through to force kill below
      }
    }

    await forceKillPidTree(state.pid);
    await waitForPidExit(state.pid, 3_000);
    this.cleanupRuntimeFiles(state.instanceId);
    return { stopped: true, wasRunning: true, method: 'force-kill', pid: state.pid };
  }

  async restart(overrides: Partial<DaemonConfig> & { readyTimeoutMs?: number; force?: boolean } = {}) {
    const { force, ...startOverrides } = overrides;
    const stopRes = await this.stop({ graceMs: 8_000, force: Boolean(force) });
    const startRes = await this.start(startOverrides);
    return { stop: stopRes, start: startRes };
  }

  async getWorkbenchUrl(): Promise<{ origin: string; url: string; pid: number }> {
    const st = await this.getStatus();
    if (!st.running || !st.healthy || !st.state) {
      throw new CoreError(409, 'AgentOS daemon is not running. Start it first with "daemon start".');
    }
    const token = this.readToken();
    if (!token) {
      throw new CoreError(500, `Daemon access token file missing: ${this.tokenPath}`);
    }
    return {
      origin: st.state.origin,
      url: `${st.state.origin}/#access=${token}`,
      pid: st.state.pid,
    };
  }

  async openWorkbench(): Promise<{ origin: string; opened: boolean }> {
    const { origin, url } = await this.getWorkbenchUrl();
    if (process.platform === 'win32') {
      // Pass URL via env var so `#access=` fragment never gets mangled by shell quoting
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', 'Start-Process -FilePath $env:AGENTOS_OPEN_URL'],
        {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
          env: { ...process.env, AGENTOS_OPEN_URL: url },
        },
      );
      child.unref();
      return { origin, opened: true };
    }
    const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawn(opener, [url], { detached: true, stdio: 'ignore' });
    child.unref();
    return { origin, opened: true };
  }

  readLogs(maxLines = 100): string[] {
    return readLogTail(this.logFile, maxLines);
  }

  autostartStatus(): DaemonAutostartStatus {
    const launcherPath = join(this.startupDir, DEFAULT_STARTUP_FILENAME);
    return {
      enabled: existsSync(launcherPath),
      platform: process.platform,
      startupDir: this.startupDir,
      launcherPath,
    };
  }

  enableAutostart(overrides: Partial<DaemonConfig> = {}): DaemonAutostartStatus {
    if (!existsSync(this.cliEntry)) {
      throw new CoreError(500, `CLI entry not found at ${this.cliEntry}. Run "npm run build" first.`);
    }
    // Persist latest config into daemon-config.json so the Startup launcher stays minimal & secret-free
    const saved = this.readConfig();
    const defaultEnvPath = join(this.toolsRoot, '.env');
    const merged: DaemonConfig = {
      port: overrides.port ?? saved?.port ?? 8765,
      allow: overrides.allow && overrides.allow.length > 0 ? overrides.allow : (saved?.allow ?? []),
      maxConcurrentRuns: overrides.maxConcurrentRuns ?? saved?.maxConcurrentRuns ?? 3,
      envFile: overrides.envFile ?? saved?.envFile ?? (existsSync(defaultEnvPath) ? defaultEnvPath : undefined),
      noFeishu: overrides.noFeishu ?? saved?.noFeishu ?? false,
      wslDistro: overrides.wslDistro !== undefined ? (overrides.wslDistro || undefined) : saved?.wslDistro,
      toolsRoot: resolve(overrides.toolsRoot ?? saved?.toolsRoot ?? this.toolsRoot),
      logMaxBytes: overrides.logMaxBytes ?? saved?.logMaxBytes,
      logMaxFiles: overrides.logMaxFiles ?? saved?.logMaxFiles,
    };
    this.writeConfig(merged);

    mkdirSync(this.startupDir, { recursive: true });
    const launcherPath = join(this.startupDir, DEFAULT_STARTUP_FILENAME);
    const vbsNode = escapeVbsString(this.nodeExecPath);
    const vbsCli = escapeVbsString(this.cliEntry);
    const vbsData = escapeVbsString(this.dataDir);
    const vbsRoot = escapeVbsString(merged.toolsRoot);

    const script = [
      "' Auto-generated by agentos-core daemon autostart (windowless Windows logon launcher)",
      'Option Explicit',
      'Dim sh, cmd',
      'Set sh = CreateObject("WScript.Shell")',
      `sh.CurrentDirectory = "${vbsRoot}"`,
      `cmd = """${vbsNode}"" ""${vbsCli}"" daemon start --data-dir ""${vbsData}"""`,
      'sh.Run cmd, 0, False',
      '',
    ].join('\r\n');

    writeTextAtomic(launcherPath, script, 0o600);
    return this.autostartStatus();
  }

  disableAutostart(): DaemonAutostartStatus {
    const launcherPath = join(this.startupDir, DEFAULT_STARTUP_FILENAME);
    safeUnlink(launcherPath);
    return this.autostartStatus();
  }

  launchTray(): { launched: boolean; pid: number | null; scriptPath: string } {
    if (process.platform !== 'win32') {
      throw new CoreError(422, 'System tray companion is supported on Windows (win32) only.');
    }
    if (!existsSync(this.trayScriptPath)) {
      throw new CoreError(404, `Tray script not found at ${this.trayScriptPath}`);
    }
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-WindowStyle',
        'Hidden',
        '-STA',
        '-File',
        this.trayScriptPath,
        '-DataDir',
        this.dataDir,
        '-NodeExe',
        this.nodeExecPath,
        '-CliEntry',
        this.cliEntry,
        '-ToolsRoot',
        this.toolsRoot,
      ],
      {
        cwd: this.toolsRoot,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      },
    );
    child.unref();
    return { launched: true, pid: child.pid ?? null, scriptPath: this.trayScriptPath };
  }
}
