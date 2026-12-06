import { randomBytes } from 'node:crypto';
import type { ChildProcess } from 'node:child_process';
import { CoreError } from '../domain/errors.js';
import { killProcessTree } from '../runtime/process-supervisor.js';
import { SAFE_DOCKER_IMAGE_RE } from '../storage/registries.js';
import { buildDockerExecEnv, decodeWslAwareError, type DockerCommandRunner } from './docker-cli.js';
import { extractTarSafely, packDirectoryToTar } from './safe-tar.js';
import {
  CONTAINER_HOME_DIR,
  CONTAINER_WORKSPACE_ROOT,
  DEFAULT_VERIFIER_IMAGE,
  normalizeContainerLimits,
  type SandboxCommandOptions,
  type SandboxContainerEntry,
  type SandboxGcResult,
  type SandboxHealthReport,
  type SandboxLease,
  type SandboxProvider,
  type SandboxProvisionSpec,
  type SandboxReconcileResult,
  type SandboxResourceSummary,
  type SandboxSpawnOptions,
  type SandboxSyncResult,
  type SandboxVolumeEntry,
} from './types.js';

const LABEL_MANAGED = 'agentos.managed';
const LABEL_INSTANCE = 'agentos.instance';
const LABEL_ROLE = 'agentos.role';
const LABEL_RUN_ID = 'agentos.run_id';
const LABEL_CREATED_AT = 'agentos.created_at';

function assertSafeRelPath(relPath: string): string {
  const norm = relPath.replace(/^\/+/, '').trim();
  if (
    !norm
    || norm.includes('\0')
    || norm.includes('\\')
    || norm.split('/').some((seg) => seg === '' || seg === '.' || seg === '..' || seg === '.git')
  ) {
    throw new CoreError(422, `Unsafe container workspace relative path: ${relPath}`, 'file_scope');
  }
  return norm;
}

function assertSafeImage(image: string): string {
  const trimmed = image.trim();
  if (!trimmed || !SAFE_DOCKER_IMAGE_RE.test(trimmed)) {
    throw new CoreError(422, `Invalid Docker image reference: ${image}`);
  }
  return trimmed;
}

function sanitizeLabelValue(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._:-]/g, '_').slice(0, 96);
}

function toDockerHostPath(hostPath: string, isWsl: boolean): string {
  if (!isWsl) return hostPath;
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(hostPath);
  if (!m) return hostPath.replace(/\\/g, '/');
  return `/mnt/${m[1]!.toLowerCase()}/${m[2]!.replace(/\\/g, '/')}`;
}

export interface DockerProviderOptions {
  runner: DockerCommandRunner;
  instanceTag: string;
  now?: () => number;
  sourceEnv?: NodeJS.ProcessEnv;
}

/**
 * `T1-container` SandboxProvider (Decision D7 / D9).
 *
 * Security invariants enforced directly inside `provision()`:
 * - Zero host directory bind mounts for Agent / Probe / BlindReviewer (isolated Docker named volume only).
 * - `--read-only` rootfs, `--cap-drop ALL`, `--security-opt no-new-privileges:true`, `--user 1000:1000`, `--init`.
 * - Hard resource caps (`--cpus`, `--memory`, `--memory-swap`, `--pids-limit`, `--shm-size`, `--tmpfs`).
 * - Verifier containers ALWAYS get `--network none` and zero `envRefs` (cannot be overridden by caller).
 * - API keys NEVER appear in `docker run`, CLI argv, or `docker inspect` (passed solely via `docker exec -e KEY`).
 */
export class T1ContainerSandboxProvider implements SandboxProvider {
  readonly tier = 'T1-container' as const;
  private readonly runner: DockerCommandRunner;
  private readonly instanceTag: string;
  private readonly now: () => number;
  private readonly sourceEnv: NodeJS.ProcessEnv;

  constructor(options: DockerProviderOptions) {
    this.runner = options.runner;
    this.instanceTag = sanitizeLabelValue(options.instanceTag || 'default');
    this.now = options.now ?? Date.now;
    this.sourceEnv = options.sourceEnv ?? process.env;
  }

  get backend() {
    return this.runner.backend;
  }

  async health(requiredImages: readonly string[] = []): Promise<SandboxHealthReport> {
    const checkedAt = this.now();
    const images: Record<string, boolean> = {};
    for (const img of requiredImages) {
      if (img.trim()) images[img.trim()] = false;
    }

    const ver = await this.runner.exec(['version', '--format', '{{.Server.Version}}|{{.Server.Os}}'], {
      timeoutMs: 6_000,
    });
    if (ver.exitCode !== 0) {
      const detail = decodeWslAwareError(ver.stderr, 320) || 'Docker daemon unreachable';
      return {
        available: false,
        tier: this.tier,
        backend: this.runner.backend,
        wslDistro: this.runner.wslDistro,
        serverVersion: null,
        osType: null,
        images,
        error: detail,
        checkedAt,
      };
    }

    const line = ver.stdout.toString('utf8').trim().split(/\r?\n/)[0] ?? '';
    const [rawVersion, rawOs] = line.split('|');
    const serverVersion = rawVersion?.trim() || null;
    const osType = rawOs?.trim().toLowerCase() || null;

    if (!serverVersion) {
      return {
        available: false,
        tier: this.tier,
        backend: this.runner.backend,
        wslDistro: this.runner.wslDistro,
        serverVersion: null,
        osType,
        images,
        error: 'Docker daemon returned an empty server version (is the engine started?)',
        checkedAt,
      };
    }

    if (osType && osType !== 'linux') {
      return {
        available: false,
        tier: this.tier,
        backend: this.runner.backend,
        wslDistro: this.runner.wslDistro,
        serverVersion,
        osType,
        images,
        error: `Unsupported Docker engine OS "${osType}": switch Docker Desktop to Linux containers.`,
        checkedAt,
      };
    }

    for (const img of Object.keys(images)) {
      if (!SAFE_DOCKER_IMAGE_RE.test(img)) {
        images[img] = false;
        continue;
      }
      const insp = await this.runner.exec(['image', 'inspect', img], { timeoutMs: 6_000 });
      images[img] = insp.exitCode === 0;
    }

    return {
      available: true,
      tier: this.tier,
      backend: this.runner.backend,
      wslDistro: this.runner.wslDistro,
      serverVersion,
      osType: osType ?? 'linux',
      images,
      checkedAt,
    };
  }

  async probeImageCommandVersion(image: string, command: string, timeoutMs = 15_000): Promise<string> {
    const safeImage = assertSafeImage(image);
    const res = await this.runner.exec(
      [
        'run', '--rm',
        '--network', 'none',
        '--read-only',
        '--init',
        '--user', '1000:1000',
        '--cap-drop', 'ALL',
        '--security-opt', 'no-new-privileges:true',
        '--pids-limit', '128',
        '--memory', '512m',
        '--memory-swap', '512m',
        '--tmpfs', '/tmp:rw,nosuid,nodev,size=64m',
        '--tmpfs', `${CONTAINER_HOME_DIR}:rw,nosuid,nodev,size=32m,uid=1000,gid=1000`,
        '-e', `HOME=${CONTAINER_HOME_DIR}`,
        safeImage,
        command, '--version',
      ],
      { timeoutMs },
    );
    if (res.exitCode !== 0) return 'unknown';
    const firstLine = res.stdout.toString('utf8').trim().split(/\r?\n/)[0]?.slice(0, 120);
    return firstLine || 'unknown';
  }

  async provision(spec: SandboxProvisionSpec): Promise<SandboxLease> {
    const image = assertSafeImage(spec.image ?? spec.container?.image ?? DEFAULT_VERIFIER_IMAGE);
    const limits = normalizeContainerLimits(spec.container);
    const id = randomBytes(6).toString('hex');
    const roleSlug = spec.role === 'blind-reviewer' ? 'review' : spec.role;
    const containerName = `agentos-${roleSlug}-${id}`;
    const volumeName = `agentos-vol-${id}`;
    const createdAt = String(this.now());
    const safeRunId = sanitizeLabelValue(spec.runId || id);
    const isWsl = this.runner.wslDistro !== null;

    // Decision D7 hard invariant: Verifier containers are ALWAYS strictly `--network none`.
    const networkMode: 'none' | 'bridge' = spec.role === 'verifier' ? 'none' : 'bridge';
    const readOnlyWorkspace = spec.readOnlyWorkspace === true;

    const labels = [
      '--label', `${LABEL_MANAGED}=true`,
      '--label', `${LABEL_INSTANCE}=${this.instanceTag}`,
      '--label', `${LABEL_ROLE}=${spec.role}`,
      '--label', `${LABEL_RUN_ID}=${safeRunId}`,
      '--label', `${LABEL_CREATED_AT}=${createdAt}`,
    ];

    const volRes = await this.runner.exec(['volume', 'create', ...labels, volumeName], { timeoutMs: 20_000 });
    if (volRes.exitCode !== 0) {
      throw new CoreError(
        409,
        `Failed to create T1 sandbox volume ${volumeName}: ${decodeWslAwareError(volRes.stderr, 400)}`,
        'sandbox_unavailable',
      );
    }

    const runArgs = [
      'run', '-d',
      '--name', containerName,
      ...labels,
      '--network', networkMode,
      '--init',
      '--user', '1000:1000',
      '--read-only',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges:true',
      '--cpus', String(limits.cpus),
      '--memory', `${limits.memoryMb}m`,
      '--memory-swap', `${limits.memoryMb}m`,
      '--pids-limit', String(limits.pidsLimit),
      '--shm-size', `${limits.shmMb}m`,
      '--tmpfs', `/tmp:rw,nosuid,nodev,size=${limits.tmpfsMb}m`,
      '--tmpfs', `${CONTAINER_HOME_DIR}:rw,nosuid,nodev,size=128m,uid=1000,gid=1000`,
      '--mount', `type=volume,src=${volumeName},dst=${CONTAINER_WORKSPACE_ROOT}`,
      '--workdir', CONTAINER_WORKSPACE_ROOT,
      '-e', `HOME=${CONTAINER_HOME_DIR}`,
      '-e', `XDG_CONFIG_HOME=${CONTAINER_HOME_DIR}/.config`,
      '-e', `XDG_CACHE_HOME=${CONTAINER_HOME_DIR}/.cache`,
      '-e', `XDG_DATA_HOME=${CONTAINER_HOME_DIR}/.local/share`,
      '-e', 'TMPDIR=/tmp',
    ];

    if (spec.role !== 'verifier' && spec.container?.extraHosts === true) {
      runArgs.push('--add-host', 'host.docker.internal:host-gateway');
    }

    // Optional read-only source repo linkDirs strictly scoped to `verifier` checks.
    if (spec.role === 'verifier' && spec.readOnlyMounts && spec.readOnlyMounts.length > 0) {
      for (const m of spec.readOnlyMounts) {
        const rel = assertSafeRelPath(m.containerRelPath);
        runArgs.push(
          '--mount',
          `type=bind,src=${toDockerHostPath(m.hostPath, isWsl)},dst=${CONTAINER_WORKSPACE_ROOT}/${rel},readonly`,
        );
      }
    }

    runArgs.push(image, 'sleep', 'infinity');

    let destroyed = false;
    const cleanupOnError = async (): Promise<void> => {
      if (destroyed) return;
      destroyed = true;
      await this.runner.exec(['rm', '-f', containerName], { timeoutMs: 15_000 }).catch(() => {});
      await this.runner.exec(['volume', 'rm', '-f', volumeName], { timeoutMs: 15_000 }).catch(() => {});
    };

    try {
      const startRes = await this.runner.exec(runArgs, { timeoutMs: 60_000 });
      if (startRes.exitCode !== 0) {
        const errText = decodeWslAwareError(startRes.stderr, 450);
        const missingImg = /no such image|unable to find image|pull access denied/i.test(errText);
        throw new CoreError(
          409,
          missingImg
            ? `T1 Docker image '${image}' not found locally: ${errText}`
            : `Failed to start T1 sandbox container ${containerName}: ${errText}`,
          missingImg ? 'sandbox_image_missing' : 'sandbox_unavailable',
        );
      }

      // Ensure `/workspace` volume root is writable by UID 1000 even for generic custom images.
      const writable = await this.runner.exec(['exec', containerName, 'test', '-w', CONTAINER_WORKSPACE_ROOT], {
        timeoutMs: 10_000,
      });
      if (writable.exitCode !== 0) {
        const chownRes = await this.runner.exec(
          [
            'run', '--rm',
            '--network', 'none',
            '--user', '0:0',
            '--cap-drop', 'ALL',
            '--cap-add', 'CHOWN',
            '--security-opt', 'no-new-privileges:true',
            '--mount', `type=volume,src=${volumeName},dst=${CONTAINER_WORKSPACE_ROOT}`,
            image,
            'chown', '1000:1000', CONTAINER_WORKSPACE_ROOT,
          ],
          { timeoutMs: 20_000 },
        );
        if (chownRes.exitCode !== 0) {
          throw new CoreError(
            500,
            `Failed to initialize /workspace ownership for UID 1000: ${decodeWslAwareError(chownRes.stderr, 300)}`,
          );
        }
      }

      // Stream host workspace contents into the isolated volume without exposing host `.git`.
      const excludeSet = new Set<string>(['.git']);
      if (spec.role === 'verifier' && spec.readOnlyMounts) {
        for (const m of spec.readOnlyMounts) {
          const top = m.containerRelPath.split('/')[0];
          if (top) excludeSet.add(top);
        }
      }
      const tarPayload = packDirectoryToTar(spec.hostMirrorPath, { exclude: excludeSet, uid: 1000, gid: 1000 });
      const uploadRes = await this.runner.exec(
        ['exec', '-i', containerName, 'tar', '--no-same-owner', '--no-same-permissions', '-xf', '-', '-C', CONTAINER_WORKSPACE_ROOT],
        { input: tarPayload, timeoutMs: 90_000 },
      );
      if (uploadRes.exitCode !== 0) {
        throw new CoreError(
          500,
          `Failed to stage workspace into T1 container: ${decodeWslAwareError(uploadRes.stderr, 400)}`,
        );
      }

      if (readOnlyWorkspace) {
        await this.runner.exec(['exec', containerName, 'chmod', '-R', 'a-w', CONTAINER_WORKSPACE_ROOT], {
          timeoutMs: 15_000,
        });
      }
    } catch (err) {
      await cleanupOnError();
      throw err;
    }

    const runner = this.runner;
    const sourceEnv = this.sourceEnv;
    const isVerifier = spec.role === 'verifier';

    return {
      id,
      tier: 'T1-container',
      role: spec.role,
      containerName,
      volumeName,
      workspacePath: CONTAINER_WORKSPACE_ROOT,
      hostMirrorPath: spec.hostMirrorPath,
      networkMode,
      readOnlyWorkspace,
      image,

      spawnProcess(command: string, args: string[], opts: SandboxSpawnOptions): ChildProcess {
        // Hard invariant: Verifier containers NEVER receive any envRefs.
        const effectiveRefs = isVerifier ? [] : opts.envRefs;
        const { envFlags, childEnv } = buildDockerExecEnv(effectiveRefs, opts.extraEnv, isWsl, sourceEnv);
        const workdir = opts.cwd || CONTAINER_WORKSPACE_ROOT;
        return runner.spawn(
          ['exec', '-i', '-u', '1000:1000', '-w', workdir, ...envFlags, containerName, command, ...args],
          { env: childEnv },
        );
      },

      async runCommand(command: string, args: string[], opts: SandboxCommandOptions): Promise<{ exitCode: number; output: string }> {
        if (opts.signal?.aborted) {
          return { exitCode: 130, output: '[aborted: grading cancelled or lease lost]' };
        }
        const effectiveRefs = isVerifier ? [] : (opts.envRefs ?? []);
        const { envFlags, childEnv } = buildDockerExecEnv(effectiveRefs, opts.extraEnv, isWsl, sourceEnv);
        const workdir = opts.cwd || CONTAINER_WORKSPACE_ROOT;
        const child = runner.spawn(
          ['exec', '-u', '1000:1000', '-w', workdir, ...envFlags, containerName, command, ...args],
          { env: childEnv },
        );
        let out = '';
        const append = (chunk: Buffer) => {
          if (out.length < 4000) out += chunk.toString('utf8');
        };
        child.stdout?.on('data', append);
        child.stderr?.on('data', append);

        return new Promise<{ exitCode: number; output: string }>((resolve) => {
          let settled = false;
          const finish = (exitCode: number, suffix = '') => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            opts.signal?.removeEventListener('abort', onAbort);
            resolve({ exitCode, output: (out + suffix).trim().slice(0, 1000) });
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
        const clean = assertSafeRelPath(relPath);
        const res = await runner.exec(
          ['exec', '-u', '1000:1000', containerName, 'cat', '--', `${CONTAINER_WORKSPACE_ROOT}/${clean}`],
          { timeoutMs: 15_000 },
        );
        if (res.exitCode !== 0) {
          throw new CoreError(404, `Unable to read container file ${clean}: ${decodeWslAwareError(res.stderr, 200)}`, 'file_scope');
        }
        return res.stdout.toString('utf8');
      },

      async writeFile(relPath: string, content: string): Promise<void> {
        if (readOnlyWorkspace) {
          throw new CoreError(403, 'Container workspace is strictly read-only', 'file_scope');
        }
        const clean = assertSafeRelPath(relPath);
        const target = `${CONTAINER_WORKSPACE_ROOT}/${clean}`;
        // Positional arg `$1` prevents any shell injection through file paths.
        const res = await runner.exec(
          ['exec', '-i', '-u', '1000:1000', containerName, 'sh', '-c', 'mkdir -p "$(dirname "$1")" && cat > "$1"', '_', target],
          { input: Buffer.from(content, 'utf8'), timeoutMs: 15_000 },
        );
        if (res.exitCode !== 0) {
          throw new CoreError(500, `Unable to write container file ${clean}: ${decodeWslAwareError(res.stderr, 200)}`, 'file_scope');
        }
      },

      async stopProcesses(): Promise<void> {
        if (destroyed) return;
        await runner.exec(['stop', '-t', '2', containerName], { timeoutMs: 15_000 }).catch(() => {});
      },

      async syncToHost(targetDir = spec.hostMirrorPath): Promise<SandboxSyncResult> {
        if (readOnlyWorkspace || isVerifier) {
          return { filesExtracted: 0, bytesExtracted: 0, skippedInternalSymlinks: [] };
        }
        // `docker cp <container>:/workspace/. -` streams a POSIX tar archive from BOTH running and stopped containers.
        const cpRes = await runner.exec(['cp', `${containerName}:${CONTAINER_WORKSPACE_ROOT}/.`, '-'], {
          timeoutMs: 120_000,
        });
        if (cpRes.exitCode !== 0) {
          throw new CoreError(
            500,
            `Failed to export workspace from T1 container ${containerName}: ${decodeWslAwareError(cpRes.stderr, 400)}`,
          );
        }
        return extractTarSafely(cpRes.stdout, targetDir, {
          preserveTopEntries: new Set(['.git']),
          cleanTarget: true,
        });
      },

      async destroy(opts?: { keepVolume?: boolean }): Promise<void> {
        if (destroyed) return;
        destroyed = true;
        await runner.exec(['rm', '-f', containerName], { timeoutMs: 20_000 }).catch(() => {});
        if (!opts?.keepVolume) {
          await runner.exec(['volume', 'rm', '-f', volumeName], { timeoutMs: 20_000 }).catch(() => {});
        }
      },
    };
  }

  private async listManagedContainers(): Promise<Array<{
    name: string;
    id: string;
    role: string;
    runId: string;
    state: string;
    image: string;
    createdAt: number;
  }>> {
    const res = await this.runner.exec(
      [
        'ps', '-a',
        '--filter', `label=${LABEL_MANAGED}=true`,
        '--filter', `label=${LABEL_INSTANCE}=${this.instanceTag}`,
        '--format',
        `{{.Names}}|{{.ID}}|{{.State}}|{{.Image}}|{{.Label "${LABEL_ROLE}"}}|{{.Label "${LABEL_RUN_ID}"}}|{{.Label "${LABEL_CREATED_AT}"}}`,
      ],
      { timeoutMs: 10_000 },
    );
    if (res.exitCode !== 0) return [];
    const lines = res.stdout.toString('utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const out = [];
    for (const line of lines) {
      const [name, id, state, image, role, runId, rawTs] = line.split('|');
      if (!name) continue;
      const parsedTs = Number.parseInt(rawTs ?? '', 10);
      out.push({
        name,
        id: id ?? '',
        state: state ?? 'unknown',
        image: image ?? '',
        role: role || 'unknown',
        runId: runId || '',
        createdAt: Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : 0,
      });
    }
    return out;
  }

  private async listManagedVolumes(): Promise<Array<{ name: string; runId: string; createdAt: number }>> {
    const res = await this.runner.exec(
      [
        'volume', 'ls',
        '--filter', `label=${LABEL_MANAGED}=true`,
        '--filter', `label=${LABEL_INSTANCE}=${this.instanceTag}`,
        '--format',
        `{{.Name}}|{{.Label "${LABEL_RUN_ID}"}}|{{.Label "${LABEL_CREATED_AT}"}}`,
      ],
      { timeoutMs: 10_000 },
    );
    if (res.exitCode !== 0) return [];
    const lines = res.stdout.toString('utf8').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const out = [];
    for (const line of lines) {
      const [name, runId, rawTs] = line.split('|');
      if (!name) continue;
      const parsedTs = Number.parseInt(rawTs ?? '', 10);
      out.push({
        name,
        runId: runId || '',
        createdAt: Number.isFinite(parsedTs) && parsedTs > 0 ? parsedTs : 0,
      });
    }
    return out;
  }

  async reconcileOrphans(activeRunIds: ReadonlySet<string>): Promise<SandboxReconcileResult> {
    const ranAt = this.now();
    const h = await this.health();
    if (!h.available) {
      return { ranAt, skipped: true, reason: 'docker_unavailable', removedContainers: [], removedVolumes: [], errors: [] };
    }
    const containers = await this.listManagedContainers();
    const volumes = await this.listManagedVolumes();
    const removedContainers: string[] = [];
    const removedVolumes: string[] = [];
    const errors: Array<{ target: string; message: string }> = [];

    for (const c of containers) {
      if (c.runId && activeRunIds.has(c.runId)) continue;
      const rmRes = await this.runner.exec(['rm', '-f', c.name], { timeoutMs: 15_000 });
      if (rmRes.exitCode === 0) removedContainers.push(c.name);
      else errors.push({ target: c.name, message: decodeWslAwareError(rmRes.stderr, 200) });
    }
    for (const v of volumes) {
      if (v.runId && activeRunIds.has(v.runId)) continue;
      const rmRes = await this.runner.exec(['volume', 'rm', '-f', v.name], { timeoutMs: 15_000 });
      if (rmRes.exitCode === 0) removedVolumes.push(v.name);
      else errors.push({ target: v.name, message: decodeWslAwareError(rmRes.stderr, 200) });
    }

    return { ranAt, skipped: false, removedContainers, removedVolumes, errors };
  }

  async inspectResources(
    activeRunIds: ReadonlySet<string>,
    nowMs: number,
    cooldownMs: number,
  ): Promise<SandboxResourceSummary> {
    const h = await this.health();
    if (!h.available) {
      return {
        measuredAt: nowMs,
        available: false,
        backend: this.runner.backend,
        wslDistro: this.runner.wslDistro,
        serverVersion: null,
        instanceTag: this.instanceTag,
        containersCount: 0,
        activeContainersCount: 0,
        orphanContainersCount: 0,
        volumesCount: 0,
        orphanVolumesCount: 0,
        containers: [],
        volumes: [],
        error: h.error,
      };
    }

    const rawContainers = await this.listManagedContainers();
    const rawVolumes = await this.listManagedVolumes();

    const containers: SandboxContainerEntry[] = rawContainers.map((c) => {
      const ageMs = c.createdAt > 0 ? Math.max(0, nowMs - c.createdAt) : cooldownMs + 1;
      const active = Boolean(c.runId && activeRunIds.has(c.runId));
      const cooling = !active && ageMs < cooldownMs;
      return { ...c, ageMs, orphan: !active, cooling };
    });
    const volumes: SandboxVolumeEntry[] = rawVolumes.map((v) => {
      const ageMs = v.createdAt > 0 ? Math.max(0, nowMs - v.createdAt) : cooldownMs + 1;
      const active = Boolean(v.runId && activeRunIds.has(v.runId));
      const cooling = !active && ageMs < cooldownMs;
      return { ...v, ageMs, orphan: !active, cooling };
    });

    const activeContainersCount = containers.filter((c) => !c.orphan).length;
    return {
      measuredAt: nowMs,
      available: true,
      backend: this.runner.backend,
      wslDistro: this.runner.wslDistro,
      serverVersion: h.serverVersion,
      instanceTag: this.instanceTag,
      containersCount: containers.length,
      activeContainersCount,
      orphanContainersCount: containers.length - activeContainersCount,
      volumesCount: volumes.length,
      orphanVolumesCount: volumes.filter((v) => v.orphan).length,
      containers,
      volumes,
    };
  }

  async gcOrphans(
    activeRunIds: ReadonlySet<string>,
    options: { dryRun: boolean; minAgeMs: number; nowMs: number },
  ): Promise<SandboxGcResult> {
    const h = await this.health();
    if (!h.available) {
      return {
        ranAt: options.nowMs,
        dryRun: options.dryRun,
        skipped: true,
        reason: 'docker_unavailable',
        candidateContainers: 0,
        candidateVolumes: 0,
        removedContainers: [],
        removedVolumes: [],
        errors: [],
      };
    }

    const containers = (await this.listManagedContainers()).filter((c) => {
      if (c.runId && activeRunIds.has(c.runId)) return false;
      const ageMs = c.createdAt > 0 ? Math.max(0, options.nowMs - c.createdAt) : options.minAgeMs + 1;
      return ageMs >= options.minAgeMs;
    });
    const volumes = (await this.listManagedVolumes()).filter((v) => {
      if (v.runId && activeRunIds.has(v.runId)) return false;
      const ageMs = v.createdAt > 0 ? Math.max(0, options.nowMs - v.createdAt) : options.minAgeMs + 1;
      return ageMs >= options.minAgeMs;
    });

    if (options.dryRun) {
      return {
        ranAt: options.nowMs,
        dryRun: true,
        skipped: false,
        candidateContainers: containers.length,
        candidateVolumes: volumes.length,
        removedContainers: containers.map((c) => c.name),
        removedVolumes: volumes.map((v) => v.name),
        errors: [],
      };
    }

    const removedContainers: string[] = [];
    const removedVolumes: string[] = [];
    const errors: Array<{ target: string; message: string }> = [];

    for (const c of containers) {
      const rmRes = await this.runner.exec(['rm', '-f', c.name], { timeoutMs: 15_000 });
      if (rmRes.exitCode === 0) removedContainers.push(c.name);
      else errors.push({ target: c.name, message: decodeWslAwareError(rmRes.stderr, 200) });
    }
    for (const v of volumes) {
      const rmRes = await this.runner.exec(['volume', 'rm', '-f', v.name], { timeoutMs: 15_000 });
      if (rmRes.exitCode === 0) removedVolumes.push(v.name);
      else errors.push({ target: v.name, message: decodeWslAwareError(rmRes.stderr, 200) });
    }

    return {
      ranAt: options.nowMs,
      dryRun: false,
      skipped: false,
      candidateContainers: containers.length,
      candidateVolumes: volumes.length,
      removedContainers,
      removedVolumes,
      errors,
    };
  }

  async close(): Promise<void> {
    await this.runner.close();
  }
}
