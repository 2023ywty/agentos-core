import { CoreError } from '../domain/errors.js';
import {
  currentEnvPlatform,
  type AcceptanceKind,
  type EnvPlatform,
  type HarnessRevision,
  type MeasuredCapabilities,
  type SandboxTier,
  type WriteEnforcementMode,
} from '../domain/types.js';
import type { RuntimeAdapter } from '../runtime/adapter.js';
import { resolveHarnessContainerSpec, type SandboxLease, type SandboxManager } from '../sandbox/index.js';
import type { HarnessRegistry } from '../storage/registries.js';
import type { GitLedger, SnapshotResult } from '../workspace/git-ledger.js';
import { evaluateCapabilityGate, type CapabilityGateResult } from './gates.js';

export interface ResolvedRunGate {
  binVersion: string;
  envPlatform: EnvPlatform;
  capabilities: MeasuredCapabilities;
  gate: CapabilityGateResult;
  requiredImage: string | null;
}

/**
 * Resolves binary version, measured capabilities, `T1` Docker health/image readiness,
 * and evaluates `evaluateCapabilityGate` consistently across `RunExecutor` and `EvalBenchService`.
 */
export async function resolveRunGateAndTier(params: {
  harness: HarnessRevision;
  adapter: RuntimeAdapter;
  harnesses: HarnessRegistry;
  sandbox: SandboxManager;
  acceptanceKind: AcceptanceKind;
  agentRequireApproval: boolean;
  freshHealth?: boolean;
}): Promise<ResolvedRunGate> {
  const { harness, adapter, harnesses, sandbox, acceptanceKind, agentRequireApproval, freshHealth = true } = params;

  if (harness.adapterKind === 'proposal' || harness.adapterKind === 'fake') {
    const envPlatform = currentEnvPlatform();
    const binVersion = await adapter.probeBinaryVersion(harness);
    const capabilities = harnesses.lookupCapabilities(harness.harnessId, binVersion, envPlatform);
    const gate = evaluateCapabilityGate({
      adapterKind: harness.adapterKind,
      acceptanceKind,
      capabilities,
      harnessPolicy: harness.policy,
      agentRequireApproval,
    });
    return { binVersion, envPlatform, capabilities, gate, requiredImage: null };
  }

  const containerSpec = resolveHarnessContainerSpec(harness);
  const explicitT1 = harness.policy.sandboxMode === 'container';

  if (explicitT1) {
    const health = await sandbox.checkT1Health([containerSpec.image], { fresh: freshHealth });
    const imageReady = health.available ? health.images[containerSpec.image] !== false : false;
    if (!health.available) {
      const capabilities = harnesses.lookupCapabilities(harness.harnessId, 'unknown', 'linux');
      return {
        binVersion: 'unknown',
        envPlatform: 'linux',
        capabilities,
        requiredImage: containerSpec.image,
        gate: {
          allowed: false,
          denial: 'sandbox_unavailable',
          requiredTier: 'T1-container',
          reason: `T1 Docker sandbox required for ${harness.harnessId} (policy.sandboxMode=container), but Docker daemon is unavailable. Start Docker Desktop (Linux containers) or pass --wsl <distro> and retry.`,
        },
      };
    }
    if (!imageReady) {
      const capabilities = harnesses.lookupCapabilities(harness.harnessId, 'unknown', 'linux');
      return {
        binVersion: 'unknown',
        envPlatform: 'linux',
        capabilities,
        requiredImage: containerSpec.image,
        gate: {
          allowed: false,
          denial: 'sandbox_image_missing',
          requiredTier: 'T1-container',
          reason: `T1 Docker image '${containerSpec.image}' not found locally for ${harness.harnessId}. Build it with scripts/build-t1-images.ps1 (or 'agentos sandbox build') and retry.`,
        },
      };
    }
    const binVersion = await sandbox.probeT1BinaryVersion(harness);
    const capabilities = harnesses.lookupCapabilities(harness.harnessId, binVersion, 'linux');
    const gate = evaluateCapabilityGate({
      adapterKind: harness.adapterKind,
      acceptanceKind,
      capabilities,
      harnessPolicy: harness.policy,
      agentRequireApproval,
      sandboxAvailable: true,
      sandboxImageReady: true,
      requiredImage: containerSpec.image,
    });
    return { binVersion, envPlatform: 'linux', capabilities, gate, requiredImage: containerSpec.image };
  }

  // Non-explicit T1 (e.g. `codebuddy-hy4-flash` or legacy `bypass=1` harness without `sandboxMode='container'`).
  const envPlatform = currentEnvPlatform();
  const binVersion = await adapter.probeBinaryVersion(harness);
  const capabilities = harnesses.lookupCapabilities(harness.harnessId, binVersion, envPlatform);

  const clientFenced = capabilities.measured && capabilities.fsDelegate && !capabilities.directDiskWriteBypass;
  const needsT1Check =
    acceptanceKind === 'evidence-review'
    && !agentRequireApproval
    && harness.policy.requireClientWriteFence !== true
    && (
      (!capabilities.measured && harness.policy.allowUnmeasured === true)
      || (capabilities.measured && !clientFenced && harness.policy.allowDirectDiskWrite === true)
    );

  let sandboxAvailable = false;
  let sandboxImageReady = false;
  if (needsT1Check) {
    const health = await sandbox.checkT1Health([containerSpec.image], { fresh: freshHealth });
    sandboxAvailable = health.available;
    sandboxImageReady = health.available ? health.images[containerSpec.image] !== false : false;
  }

  const gate = evaluateCapabilityGate({
    adapterKind: harness.adapterKind,
    acceptanceKind,
    capabilities,
    harnessPolicy: harness.policy,
    agentRequireApproval,
    sandboxAvailable,
    sandboxImageReady,
    requiredImage: containerSpec.image,
  });
  return {
    binVersion,
    envPlatform,
    capabilities,
    gate,
    requiredImage: needsT1Check ? containerSpec.image : null,
  };
}

/**
 * Throws `CoreError(409)` when `gate` is denied (preserving `denial` reason for `security_audit`).
 */
export function assertAllowedRunGate(
  gate: CapabilityGateResult,
  statusCode = 409,
): { writeEnforcement: WriteEnforcementMode; sandboxTier: SandboxTier } {
  if (!gate.allowed) {
    throw new CoreError(statusCode, gate.reason, gate.denial, gate.denial);
  }
  return { writeEnforcement: gate.writeEnforcement, sandboxTier: gate.sandboxTier };
}

/**
 * Syncs `T1-container` workspace volume safely into `worktreePath` (if applicable) before committing
 * an immutable parented Git checkpoint via `GitLedger.captureSnapshot`.
 */
export async function captureRunSnapshot(params: {
  ledger: GitLedger;
  sandboxLease: SandboxLease | null;
  repoRoot: string;
  worktreePath: string;
  runId: string;
  seq: number;
  prevCommitSha: string;
  baselineIgnored: Set<string>;
}): Promise<SnapshotResult> {
  if (params.sandboxLease?.tier === 'T1-container') {
    await params.sandboxLease.syncToHost(params.worktreePath);
  }
  return params.ledger.captureSnapshot(
    params.repoRoot,
    params.worktreePath,
    params.runId,
    params.seq,
    params.prevCommitSha,
    { baselineIgnored: params.baselineIgnored },
  );
}
