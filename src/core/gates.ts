import { extname } from 'node:path';
import type { DenialReason } from '../domain/errors.js';
import type {
  AcceptanceKind,
  AdapterKind,
  HarnessPolicy,
  HarnessRevision,
  MeasuredCapabilities,
  SandboxTier,
  TokenUsageSource,
  WriteEnforcementMode,
} from '../domain/types.js';

const DOCUMENT_EXTENSIONS = new Set(['.docx', '.doc', '.md', '.txt', '.tex', '.pdf', '.rtf', '.xlsx', '.pptx']);

export function inferAcceptanceKind(paths: string[] | undefined): AcceptanceKind {
  if (paths && paths.length > 0 && paths.every((p) => DOCUMENT_EXTENSIONS.has(extname(p).toLowerCase()))) {
    return 'byte-review';
  }
  return 'evidence-review';
}

export type CapabilityGateResult =
  | { allowed: true; writeEnforcement: WriteEnforcementMode; sandboxTier: SandboxTier }
  | { allowed: false; denial: DenialReason; reason: string; requiredTier?: SandboxTier };

function requireT1Sandbox(input: {
  label: string;
  why: string;
  sandboxAvailable?: boolean;
  sandboxImageReady?: boolean;
  requiredImage?: string | null;
}): { ok: true } | { ok: false; denial: DenialReason; reason: string; requiredTier: 'T1-container' } {
  if (input.sandboxAvailable !== true) {
    return {
      ok: false,
      denial: 'sandbox_unavailable',
      requiredTier: 'T1-container',
      reason: `T1 Docker sandbox required for ${input.label} (${input.why}), but Docker daemon is unavailable. Start Docker Desktop (Linux containers) or pass --wsl <distro> and retry.`,
    };
  }
  if (input.sandboxImageReady === false) {
    const imgLabel = input.requiredImage?.trim() || 'agentos-t1-dsh:v1';
    return {
      ok: false,
      denial: 'sandbox_image_missing',
      requiredTier: 'T1-container',
      reason: `T1 Docker image '${imgLabel}' not found locally for ${input.label}. Build it with scripts/build-t1-images.ps1 (or 'agentos sandbox build') and retry.`,
    };
  }
  return { ok: true };
}

/**
 * Fast synchronous/preflight check used at task submission (`POST /api/v1/tasks`) to detect
 * whether dispatching `harness` strictly demands `T1-container` under Decision D9.
 */
export function isT1RequiredByHint(
  harness: HarnessRevision,
  recordedCaps: ReadonlyArray<Pick<MeasuredCapabilities, 'measured' | 'fsDelegate' | 'directDiskWriteBypass'>>,
): { required: boolean; reason: string } {
  if (harness.adapterKind === 'proposal' || harness.adapterKind === 'fake') {
    return { required: false, reason: '' };
  }
  if (harness.policy.sandboxMode === 'container') {
    return { required: true, reason: 'policy.sandboxMode=container' };
  }
  const measuredRows = recordedCaps.filter((c) => c.measured);
  if (measuredRows.length > 0 && measuredRows.every((c) => c.directDiskWriteBypass || !c.fsDelegate)) {
    return { required: true, reason: 'direct_disk_write_bypass=1' };
  }
  if (measuredRows.length === 0 && harness.policy.allowUnmeasured === true) {
    return { required: true, reason: 'unmeasured harness with allowUnmeasured=true (presumed bypass=1)' };
  }
  return { required: false, reason: '' };
}

/**
 * Enforces `harness_capabilities` and `T1` Docker isolation (Decision D9) as a real fail-closed gate
 * before spawning any external harness:
 * - `proposal` & `fake` run without Docker on `T0-worktree`.
 * - `byte-review` requires structurally read-only `proposal` OR a measured client-fenced harness (`fs_delegate=1 && bypass=0`).
 * - `evidence-review` with `requireApproval` / `requireClientWriteFence` requires measured client-fenced execution.
 * - `bypass=1` (`direct_disk_write_bypass=1` or `fs_delegate=0`, e.g. `dsh-v41-flash`) and `allowUnmeasured=true`
 *   ALWAYS require `T1-container` (whether interactive or unattended); Docker down => 409 `sandbox_unavailable`!
 * - Measured client-fenced harnesses (`codebuddy-hy4-flash`) continue running on `T0-worktree` without Docker,
 *   unless explicitly configured with `policy.sandboxMode='container'`.
 */
export function evaluateCapabilityGate(input: {
  adapterKind: AdapterKind;
  acceptanceKind: AcceptanceKind;
  capabilities: MeasuredCapabilities;
  harnessPolicy: HarnessPolicy;
  agentRequireApproval: boolean;
  sandboxAvailable?: boolean;
  sandboxImageReady?: boolean;
  requiredImage?: string | null;
}): CapabilityGateResult {
  const {
    adapterKind,
    acceptanceKind,
    capabilities: caps,
    harnessPolicy,
    agentRequireApproval,
    sandboxAvailable,
    sandboxImageReady,
    requiredImage,
  } = input;

  if (adapterKind === 'proposal') {
    return { allowed: true, writeEnforcement: 'readonly-proposal', sandboxTier: 'T0-worktree' };
  }
  if (adapterKind === 'fake') {
    return {
      allowed: true,
      writeEnforcement: acceptanceKind === 'byte-review' ? 'readonly-proposal' : 'client-fenced',
      sandboxTier: 'T0-worktree',
    };
  }

  const label = `${caps.harnessId}@${caps.versionId} (${caps.env})`;
  const explicitT1 = harnessPolicy.sandboxMode === 'container';
  const clientFenced = caps.measured && caps.fsDelegate && !caps.directDiskWriteBypass;

  if (acceptanceKind === 'byte-review') {
    if (!caps.measured) {
      return {
        allowed: false,
        denial: 'capability_unmeasured',
        reason: `Capability gate blocked byte-review on unmeasured harness ${label}: run Experiment A probe or use ProposalAdapter.`,
      };
    }
    if (!clientFenced) {
      return {
        allowed: false,
        denial: 'capability_gate_blocked',
        reason: `Capability gate blocked byte-review on ${label}: requires fs_delegate=1 and direct_disk_write_bypass=0 (got fs_delegate=${caps.fsDelegate ? 1 : 0}, direct_disk_write_bypass=${caps.directDiskWriteBypass ? 1 : 0}). Route to ProposalAdapter instead.`,
      };
    }
    if (explicitT1) {
      const check = requireT1Sandbox({ label, why: 'policy.sandboxMode=container', sandboxAvailable, sandboxImageReady, requiredImage });
      if (!check.ok) return { allowed: false, denial: check.denial, reason: check.reason, requiredTier: check.requiredTier };
      return { allowed: true, writeEnforcement: 'readonly-proposal', sandboxTier: 'T1-container' };
    }
    return { allowed: true, writeEnforcement: 'readonly-proposal', sandboxTier: 'T0-worktree' };
  }

  if (agentRequireApproval || harnessPolicy.requireClientWriteFence === true) {
    if (!caps.measured) {
      return {
        allowed: false,
        denial: 'capability_unmeasured',
        reason: `Capability gate blocked fenced execution on unmeasured harness ${label}: requireApproval/requireClientWriteFence demands measured fs_delegate=1 and direct_disk_write_bypass=0.`,
      };
    }
    if (!clientFenced) {
      return {
        allowed: false,
        denial: 'capability_gate_blocked',
        reason: `Capability gate blocked fenced execution on ${label}: direct disk writes bypass client approval (fs_delegate=${caps.fsDelegate ? 1 : 0}, direct_disk_write_bypass=${caps.directDiskWriteBypass ? 1 : 0}).`,
      };
    }
    if (explicitT1) {
      const check = requireT1Sandbox({ label, why: 'policy.sandboxMode=container', sandboxAvailable, sandboxImageReady, requiredImage });
      if (!check.ok) return { allowed: false, denial: check.denial, reason: check.reason, requiredTier: check.requiredTier };
      return { allowed: true, writeEnforcement: 'client-fenced', sandboxTier: 'T1-container' };
    }
    return { allowed: true, writeEnforcement: 'client-fenced', sandboxTier: 'T0-worktree' };
  }

  if (!caps.measured) {
    if (harnessPolicy.allowUnmeasured === true) {
      // Unmeasured external harnesses default fail-closed to bypass=1 -> mandatory T1-container under D9.
      const check = requireT1Sandbox({
        label,
        why: 'unmeasured external harness (presumed direct_disk_write_bypass=1)',
        sandboxAvailable,
        sandboxImageReady,
        requiredImage,
      });
      if (!check.ok) return { allowed: false, denial: check.denial, reason: check.reason, requiredTier: check.requiredTier };
      return { allowed: true, writeEnforcement: 'container-isolated', sandboxTier: 'T1-container' };
    }
    return {
      allowed: false,
      denial: 'capability_unmeasured',
      reason: `Capability gate blocked unmeasured external harness ${label}: record harness_capabilities via Experiment A first (or explicitly set policy.allowUnmeasured=true inside T1 Docker).`,
    };
  }

  if (clientFenced) {
    if (explicitT1) {
      const check = requireT1Sandbox({ label, why: 'policy.sandboxMode=container', sandboxAvailable, sandboxImageReady, requiredImage });
      if (!check.ok) return { allowed: false, denial: check.denial, reason: check.reason, requiredTier: check.requiredTier };
      return { allowed: true, writeEnforcement: 'container-isolated', sandboxTier: 'T1-container' };
    }
    return { allowed: true, writeEnforcement: 'client-fenced', sandboxTier: 'T0-worktree' };
  }

  // Measured bypassing harness (`fs_delegate=0` or `direct_disk_write_bypass=1`):
  if (harnessPolicy.allowDirectDiskWrite !== true && !explicitT1) {
    return {
      allowed: false,
      denial: 'capability_gate_blocked',
      reason: `Capability gate blocked ${label}: harness bypasses client write fencing (fs_delegate=${caps.fsDelegate ? 1 : 0}, direct_disk_write_bypass=${caps.directDiskWriteBypass ? 1 : 0}). Set policy.sandboxMode='container' (or policy.allowDirectDiskWrite=true) to run inside T1 Docker.`,
    };
  }

  // Decision D9 hard invariant: bypassing harnesses NEVER execute on T0 host worktree.
  const t1Check = requireT1Sandbox({
    label,
    why: `direct_disk_write_bypass=${caps.directDiskWriteBypass ? 1 : 0}, fs_delegate=${caps.fsDelegate ? 1 : 0}`,
    sandboxAvailable,
    sandboxImageReady,
    requiredImage,
  });
  if (!t1Check.ok) {
    return { allowed: false, denial: t1Check.denial, reason: t1Check.reason, requiredTier: t1Check.requiredTier };
  }
  return { allowed: true, writeEnforcement: 'container-isolated', sandboxTier: 'T1-container' };
}

/**
 * Checks whether runs in an experiment group share one uniform token accounting source.
 * Cross-source comparisons (e.g. `provider-usage` vs `context-delta` or `mixed`) are marked non-comparable.
 */
export function evaluateTokenComparison(
  runs: ReadonlyArray<{ token_source: TokenUsageSource | null }>,
): { comparable: boolean; source: 'provider-usage' | 'context-delta' | null; sources: TokenUsageSource[] } {
  const sources = [...new Set(runs.map((r) => r.token_source).filter((s): s is TokenUsageSource => s !== null))];
  if (sources.length === 1 && sources[0] !== 'mixed') {
    return { comparable: true, source: sources[0]!, sources };
  }
  return { comparable: false, source: null, sources };
}
