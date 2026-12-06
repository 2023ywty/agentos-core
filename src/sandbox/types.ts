import type { ChildProcess } from 'node:child_process';
import type { SandboxContainerConfig, SandboxTier } from '../domain/types.js';

export type SandboxRole = 'agent' | 'verifier' | 'probe' | 'blind-reviewer';
export type SandboxBackendKind = 'worktree' | 'docker' | 'wsl-docker' | 'mock';
export type SandboxNetworkMode = 'host' | 'bridge' | 'none';

export const DEFAULT_DSH_IMAGE = 'agentos-t1-dsh:v1';
export const DEFAULT_VERIFIER_IMAGE = 'agentos-t1-verifier:v1';
export const CONTAINER_WORKSPACE_ROOT = '/workspace';
export const CONTAINER_HOME_DIR = '/home/agent';

export const DEFAULT_CONTAINER_LIMITS = {
  cpus: 2,
  memoryMb: 2048,
  pidsLimit: 512,
  tmpfsMb: 256,
  shmMb: 256,
} as const;

export const SAFE_WSL_DISTRO_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const SAFE_ENV_REF_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Single source of truth for the honest D7 security boundary shown in Web UI, API, and CLI.
 */
export const T1_SECURITY_BOUNDARY_NOTE =
  'T1 容器隔离宿主机文件系统（零目录挂载、不暴露主仓 .git）、PID/IPC、root（USER 1000:1000）与全部 Linux Capabilities（--cap-drop ALL / --read-only / no-new-privileges）。'
  + 'Verifier 验真容器永远严格 --network none 且零密钥注入。'
  + 'Agent / 探针 / 盲审容器开放受控出网，仅通过 docker exec -e KEY 注入该 Harness 显式声明的 envRefs（不挂载 .env、不出现在 argv 或 docker inspect）；'
  + '但容器内执行进程自身仍可读取其环境中的 API Key。SandboxContainerConfig 已预留 secretProxyEndpoint 字段供后续升级宿主注密代理。';

export interface SandboxHealthReport {
  available: boolean;
  tier: SandboxTier;
  backend: SandboxBackendKind;
  wslDistro: string | null;
  serverVersion: string | null;
  osType: string | null;
  images: Record<string, boolean>;
  error?: string;
  checkedAt: number;
}

export interface ReadOnlyBindMount {
  hostPath: string;
  containerRelPath: string;
}

export interface SandboxProvisionSpec {
  runId: string;
  role: SandboxRole;
  hostMirrorPath: string;
  image?: string;
  readOnlyWorkspace?: boolean;
  container?: SandboxContainerConfig;
  /** Optional read-only source repo dependency mounts (strictly restricted to `role === 'verifier'`). */
  readOnlyMounts?: ReadOnlyBindMount[];
}

export interface SandboxSpawnOptions {
  envRefs: string[];
  extraEnv?: Record<string, string>;
  cwd?: string;
}

export interface SandboxCommandOptions {
  timeoutMs: number;
  signal?: AbortSignal;
  envRefs?: string[];
  extraEnv?: Record<string, string>;
  cwd?: string;
}

export interface SandboxSyncResult {
  filesExtracted: number;
  bytesExtracted: number;
  skippedInternalSymlinks: string[];
}

export interface SandboxLease {
  readonly id: string;
  readonly tier: SandboxTier;
  readonly role: SandboxRole;
  readonly containerName: string | null;
  readonly volumeName: string | null;
  readonly workspacePath: string;
  readonly hostMirrorPath: string;
  readonly networkMode: SandboxNetworkMode;
  readonly readOnlyWorkspace: boolean;
  readonly image: string | null;
  spawnProcess(command: string, args: string[], options: SandboxSpawnOptions): ChildProcess;
  runCommand(command: string, args: string[], options: SandboxCommandOptions): Promise<{ exitCode: number; output: string }>;
  readFile(relPath: string): Promise<string>;
  writeFile(relPath: string, content: string): Promise<void>;
  /** Stops all in-container processes while keeping the volume readable for Table 10-1 checkpoint salvage. */
  stopProcesses(): Promise<void>;
  /** Streams container workspace changes safely into `targetDir` (no-op for T0). Preserves host `.git`. */
  syncToHost(targetDir?: string): Promise<SandboxSyncResult>;
  destroy(options?: { keepVolume?: boolean }): Promise<void>;
}

export interface SandboxContainerEntry {
  name: string;
  id: string;
  role: string;
  runId: string;
  state: string;
  image: string;
  createdAt: number;
  ageMs: number;
  orphan: boolean;
  cooling: boolean;
}

export interface SandboxVolumeEntry {
  name: string;
  runId: string;
  createdAt: number;
  ageMs: number;
  orphan: boolean;
  cooling: boolean;
}

export interface SandboxResourceSummary {
  measuredAt: number;
  available: boolean;
  backend: SandboxBackendKind;
  wslDistro: string | null;
  serverVersion: string | null;
  instanceTag: string;
  containersCount: number;
  activeContainersCount: number;
  orphanContainersCount: number;
  volumesCount: number;
  orphanVolumesCount: number;
  containers: SandboxContainerEntry[];
  volumes: SandboxVolumeEntry[];
  error?: string;
}

export interface SandboxReconcileResult {
  ranAt: number;
  skipped: boolean;
  reason?: string;
  removedContainers: string[];
  removedVolumes: string[];
  errors: Array<{ target: string; message: string }>;
}

export interface SandboxGcResult {
  ranAt: number;
  dryRun: boolean;
  skipped: boolean;
  reason?: string;
  candidateContainers: number;
  candidateVolumes: number;
  removedContainers: string[];
  removedVolumes: string[];
  errors: Array<{ target: string; message: string }>;
}

export interface SandboxProvider {
  readonly tier: SandboxTier;
  readonly backend: SandboxBackendKind;
  health(requiredImages?: readonly string[]): Promise<SandboxHealthReport>;
  provision(spec: SandboxProvisionSpec): Promise<SandboxLease>;
  probeImageCommandVersion?(image: string, command: string, timeoutMs?: number): Promise<string>;
  reconcileOrphans(activeRunIds: ReadonlySet<string>): Promise<SandboxReconcileResult>;
  inspectResources(
    activeRunIds: ReadonlySet<string>,
    nowMs: number,
    cooldownMs: number,
  ): Promise<SandboxResourceSummary>;
  gcOrphans(
    activeRunIds: ReadonlySet<string>,
    options: { dryRun: boolean; minAgeMs: number; nowMs: number },
  ): Promise<SandboxGcResult>;
  close(): Promise<void>;
}

export interface NormalizedContainerLimits {
  cpus: number;
  memoryMb: number;
  pidsLimit: number;
  tmpfsMb: number;
  shmMb: number;
}

export function normalizeContainerLimits(cfg?: SandboxContainerConfig): NormalizedContainerLimits {
  const clamp = (raw: unknown, fallback: number, min: number, max: number, int = true): number => {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback;
    const v = Math.max(min, Math.min(max, raw));
    return int ? Math.trunc(v) : Math.round(v * 100) / 100;
  };
  return {
    cpus: clamp(cfg?.cpus, DEFAULT_CONTAINER_LIMITS.cpus, 0.25, 16, false),
    memoryMb: clamp(cfg?.memoryMb, DEFAULT_CONTAINER_LIMITS.memoryMb, 256, 32_768, true),
    pidsLimit: clamp(cfg?.pidsLimit, DEFAULT_CONTAINER_LIMITS.pidsLimit, 64, 4096, true),
    tmpfsMb: clamp(cfg?.tmpfsMb, DEFAULT_CONTAINER_LIMITS.tmpfsMb, 32, 4096, true),
    shmMb: clamp(cfg?.shmMb, DEFAULT_CONTAINER_LIMITS.shmMb, 32, 4096, true),
  };
}
