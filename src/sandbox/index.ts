import { createHash, randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import type { HarnessRevision, SandboxTier, VerifierSandboxPolicy } from '../domain/types.js';
import { CliDockerRunner, validateWslDistro, type DockerCommandRunner } from './docker-cli.js';
import { T1ContainerSandboxProvider } from './docker-provider.js';
import {
  DEFAULT_DSH_IMAGE,
  DEFAULT_VERIFIER_IMAGE,
  T1_SECURITY_BOUNDARY_NOTE,
  type SandboxGcResult,
  type SandboxHealthReport,
  type SandboxLease,
  type SandboxProvider,
  type SandboxProvisionSpec,
  type SandboxReconcileResult,
  type SandboxResourceSummary,
} from './types.js';
import { T0WorktreeSandboxProvider } from './worktree-provider.js';

export {
  CliDockerRunner,
  T0WorktreeSandboxProvider,
  T1ContainerSandboxProvider,
  DEFAULT_DSH_IMAGE,
  DEFAULT_VERIFIER_IMAGE,
  T1_SECURITY_BOUNDARY_NOTE,
  validateWslDistro,
};
export * from './types.js';
export type { DockerCommandRunner, DockerExecOptions, DockerExecResult, DockerSpawnOptions } from './docker-cli.js';
export { buildDockerExecEnv, decodeWslAwareError } from './docker-cli.js';
export { extractTarSafely, packDirectoryToTar } from './safe-tar.js';

const HEALTH_CACHE_TTL_MS = 2_000;

export interface ResolvedContainerCommand {
  image: string;
  command: string;
  args: string[];
}

export function resolveHarnessContainerSpec(harness: HarnessRevision): ResolvedContainerCommand {
  const cfg = harness.policy.container;
  const fallbackImg = harness.harnessId.includes('dsh') || /dsh(\.cmd|\.exe)?$/i.test(harness.binOrUrl)
    ? DEFAULT_DSH_IMAGE
    : DEFAULT_VERIFIER_IMAGE;
  const image = cfg?.image?.trim() || fallbackImg;
  const rawBase = basename(harness.binOrUrl.replace(/\\/g, '/')).replace(/\.(cmd|bat|exe|ps1)$/i, '');
  const command = cfg?.command?.trim() || rawBase || harness.binOrUrl;
  const args = cfg?.args && cfg.args.length > 0 ? [...cfg.args] : [...harness.args];
  return { image, command, args };
}

export function resolveVerifierImage(policy?: VerifierSandboxPolicy): string {
  return policy?.image?.trim() || DEFAULT_VERIFIER_IMAGE;
}

export function computeInstanceTag(storageDirectory: string): string {
  if (!storageDirectory || storageDirectory === ':memory:') {
    return `mem-${randomBytes(4).toString('hex')}`;
  }
  const normalized = process.platform === 'win32' ? storageDirectory.toLowerCase() : storageDirectory;
  return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 12);
}

export interface SandboxManagerOptions {
  storageDirectory?: string;
  instanceTag?: string;
  wslDistro?: string | null;
  dockerRunner?: DockerCommandRunner;
  t1Provider?: SandboxProvider;
  now?: () => number;
  healthCacheTtlMs?: number;
}

/**
 * Unified `SandboxProvider` coordinator owning `T0-worktree` and `T1-container` providers,
 * short-TTL health caching, and default image resolution.
 */
export class SandboxManager {
  readonly t0: SandboxProvider;
  readonly t1: SandboxProvider;
  readonly instanceTag: string;
  readonly wslDistro: string | null;
  readonly securityBoundary = T1_SECURITY_BOUNDARY_NOTE;

  private readonly now: () => number;
  private readonly cacheTtlMs: number;
  private cachedT1Health: SandboxHealthReport | null = null;

  constructor(options: SandboxManagerOptions = {}) {
    this.now = options.now ?? Date.now;
    this.cacheTtlMs = options.healthCacheTtlMs ?? HEALTH_CACHE_TTL_MS;
    this.instanceTag = options.instanceTag ?? computeInstanceTag(options.storageDirectory ?? ':memory:');
    const rawWsl = options.wslDistro !== undefined ? options.wslDistro : process.env.AGENTOS_DOCKER_WSL_DISTRO;
    this.wslDistro = validateWslDistro(rawWsl);
    this.t0 = new T0WorktreeSandboxProvider(this.now);
    if (options.t1Provider) {
      this.t1 = options.t1Provider;
    } else {
      const runner = options.dockerRunner ?? new CliDockerRunner({ wslDistro: this.wslDistro });
      this.t1 = new T1ContainerSandboxProvider({ runner, instanceTag: this.instanceTag, now: this.now });
    }
  }

  getCachedT1Health(): SandboxHealthReport | null {
    return this.cachedT1Health;
  }

  async checkT1Health(
    requiredImages: readonly string[] = [DEFAULT_DSH_IMAGE, DEFAULT_VERIFIER_IMAGE],
    options: { fresh?: boolean } = {},
  ): Promise<SandboxHealthReport> {
    const wanted = [...new Set(requiredImages.map((s) => s.trim()).filter(Boolean))];
    const ts = this.now();
    if (
      !options.fresh
      && this.cachedT1Health
      && ts - this.cachedT1Health.checkedAt <= this.cacheTtlMs
      && wanted.every((img) => img in this.cachedT1Health!.images)
    ) {
      return this.cachedT1Health;
    }
    const mergedWanted = [...new Set([DEFAULT_DSH_IMAGE, DEFAULT_VERIFIER_IMAGE, ...wanted])];
    const report = await this.t1.health(mergedWanted);
    this.cachedT1Health = report;
    return report;
  }

  selectProvider(tier: SandboxTier): SandboxProvider {
    return tier === 'T1-container' ? this.t1 : this.t0;
  }

  async provision(tier: SandboxTier, spec: SandboxProvisionSpec): Promise<SandboxLease> {
    return this.selectProvider(tier).provision(spec);
  }

  async probeT1BinaryVersion(harness: HarnessRevision, timeoutMs = 15_000): Promise<string> {
    const spec = resolveHarnessContainerSpec(harness);
    if (this.t1.probeImageCommandVersion) {
      return this.t1.probeImageCommandVersion(spec.image, spec.command, timeoutMs);
    }
    return 'unknown';
  }

  async reconcileOrphans(activeRunIds: ReadonlySet<string>): Promise<SandboxReconcileResult> {
    return this.t1.reconcileOrphans(activeRunIds);
  }

  async inspectResources(
    activeRunIds: ReadonlySet<string>,
    cooldownMs: number,
  ): Promise<SandboxResourceSummary> {
    return this.t1.inspectResources(activeRunIds, this.now(), cooldownMs);
  }

  async gcOrphans(
    activeRunIds: ReadonlySet<string>,
    options: { dryRun: boolean; minAgeMs: number },
  ): Promise<SandboxGcResult> {
    return this.t1.gcOrphans(activeRunIds, { ...options, nowMs: this.now() });
  }

  async close(): Promise<void> {
    await this.t1.close();
    await this.t0.close();
  }
}
