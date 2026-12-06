import { randomBytes } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { buildChildEnv, killProcessTree, spawnSupervised } from '../runtime/process-supervisor.js';
import { safeWriteTextFile } from '../workspace/scope-guard.js';
import type {
  SandboxCommandOptions,
  SandboxGcResult,
  SandboxHealthReport,
  SandboxLease,
  SandboxProvider,
  SandboxProvisionSpec,
  SandboxReconcileResult,
  SandboxResourceSummary,
  SandboxSpawnOptions,
  SandboxSyncResult,
} from './types.js';

/**
 * `T0-worktree` SandboxProvider wrapping host Git worktree execution.
 * Used for read-only `proposal`, `fake`, and measured client-fenced ACP harnesses (e.g. `codebuddy-hy4-flash`).
 */
export class T0WorktreeSandboxProvider implements SandboxProvider {
  readonly tier = 'T0-worktree' as const;
  readonly backend = 'worktree' as const;

  constructor(private readonly now: () => number = Date.now) {}

  async health(): Promise<SandboxHealthReport> {
    return {
      available: true,
      tier: this.tier,
      backend: this.backend,
      wslDistro: null,
      serverVersion: null,
      osType: process.platform,
      images: {},
      checkedAt: this.now(),
    };
  }

  async provision(spec: SandboxProvisionSpec): Promise<SandboxLease> {
    const id = randomBytes(6).toString('hex');
    const root = resolve(spec.hostMirrorPath);
    const readOnlyWorkspace = spec.readOnlyWorkspace === true;

    return {
      id,
      tier: 'T0-worktree',
      role: spec.role,
      containerName: null,
      volumeName: null,
      workspacePath: root,
      hostMirrorPath: root,
      networkMode: 'host',
      readOnlyWorkspace,
      image: null,

      spawnProcess(command: string, args: string[], opts: SandboxSpawnOptions): ChildProcess {
        const env = buildChildEnv(opts.envRefs);
        if (opts.extraEnv) {
          for (const [k, v] of Object.entries(opts.extraEnv)) {
            env[k] = v;
          }
        }
        return spawnSupervised(command, args, { cwd: opts.cwd ?? root, env });
      },

      async runCommand(command: string, args: string[], opts: SandboxCommandOptions): Promise<{ exitCode: number; output: string }> {
        if (opts.signal?.aborted) {
          return { exitCode: 130, output: '[aborted: grading cancelled or lease lost]' };
        }
        const env = buildChildEnv(opts.envRefs ?? []);
        if (opts.extraEnv) Object.assign(env, opts.extraEnv);
        const child = spawnSupervised(command, args, { cwd: opts.cwd ?? root, env });
        let out = '';
        const append = (chunk: Buffer) => {
          if (out.length < 4000) out += chunk.toString('utf8');
        };
        child.stdout?.on('data', append);
        child.stderr?.on('data', append);

        return new Promise<{ exitCode: number; output: string }>((res) => {
          let settled = false;
          const finish = (exitCode: number, suffix = '') => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            opts.signal?.removeEventListener('abort', onAbort);
            res({ exitCode, output: (out + suffix).trim().slice(0, 1000) });
          };
          const onAbort = () => {
            void killProcessTree(child, 300);
            finish(130, '\n[aborted: grading cancelled or lease lost]');
          };
          const timer = setTimeout(() => {
            void killProcessTree(child, 500);
            finish(124, `\n[timed out after ${opts.timeoutMs}ms]`);
          }, Math.max(1000, opts.timeoutMs));
          timer.unref();
          opts.signal?.addEventListener('abort', onAbort, { once: true });
          child.on('error', (err) => finish(127, `\n${err.message}`));
          child.once('close', (code) => finish(code ?? 1));
        });
      },

      async readFile(relPath: string): Promise<string> {
        return readFile(resolve(root, relPath), 'utf8');
      },

      async writeFile(relPath: string, content: string): Promise<void> {
        await safeWriteTextFile(root, relPath, content);
      },

      async stopProcesses(): Promise<void> {
        // Managed directly via ChildProcess tree kill on T0.
      },

      async syncToHost(): Promise<SandboxSyncResult> {
        return { filesExtracted: 0, bytesExtracted: 0, skippedInternalSymlinks: [] };
      },

      async destroy(): Promise<void> {
        // T0 worktrees are lifecycle-managed by WorktreeGcService.
      },
    };
  }

  async reconcileOrphans(): Promise<SandboxReconcileResult> {
    return { ranAt: this.now(), skipped: true, reason: 't0_worktree', removedContainers: [], removedVolumes: [], errors: [] };
  }

  async inspectResources(_active: ReadonlySet<string>, nowMs: number): Promise<SandboxResourceSummary> {
    return {
      measuredAt: nowMs,
      available: true,
      backend: 'worktree',
      wslDistro: null,
      serverVersion: null,
      instanceTag: 't0',
      containersCount: 0,
      activeContainersCount: 0,
      orphanContainersCount: 0,
      volumesCount: 0,
      orphanVolumesCount: 0,
      containers: [],
      volumes: [],
    };
  }

  async gcOrphans(_active: ReadonlySet<string>, opts: { dryRun: boolean; nowMs: number }): Promise<SandboxGcResult> {
    return {
      ranAt: opts.nowMs,
      dryRun: opts.dryRun,
      skipped: true,
      reason: 't0_worktree',
      candidateContainers: 0,
      candidateVolumes: 0,
      removedContainers: [],
      removedVolumes: [],
      errors: [],
    };
  }

  async close(): Promise<void> {}
}
