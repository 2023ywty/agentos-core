import { extname } from 'node:path';
import type { DenialReason } from '../domain/errors.js';
import type {
  AcceptanceKind,
  AdapterKind,
  HarnessPolicy,
  MeasuredCapabilities,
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
  | { allowed: true; writeEnforcement: WriteEnforcementMode }
  | { allowed: false; denial: DenialReason; reason: string };

/**
 * Enforces `harness_capabilities` as a real fail-closed execution gate before spawning any external harness.
 * - `byte-review` requires structurally read-only ProposalAdapter OR a measured client-fenced harness (`fs_delegate=1 && direct_disk_write_bypass=0`).
 * - `evidence-review` with `agentRequireApproval` or `requireClientWriteFence` requires a measured client-fenced harness.
 * - Unmeasured external harnesses are blocked fail-closed unless `policy.allowUnmeasured=true` (evidence-review only).
 * - Measured bypassing harnesses (`fs_delegate=0` or `direct_disk_write_bypass=1`) are blocked fail-closed unless `policy.allowDirectDiskWrite=true`
 *   (evidence-review only, explicitly tagged `write_enforcement='worktree-only-unverified'`).
 */
export function evaluateCapabilityGate(input: {
  adapterKind: AdapterKind;
  acceptanceKind: AcceptanceKind;
  capabilities: MeasuredCapabilities;
  harnessPolicy: HarnessPolicy;
  agentRequireApproval: boolean;
}): CapabilityGateResult {
  const { adapterKind, acceptanceKind, capabilities: caps, harnessPolicy, agentRequireApproval } = input;
  if (adapterKind === 'proposal') {
    return { allowed: true, writeEnforcement: 'readonly-proposal' };
  }
  if (adapterKind === 'fake') {
    return {
      allowed: true,
      writeEnforcement: acceptanceKind === 'byte-review' ? 'readonly-proposal' : 'client-fenced',
    };
  }

  const label = `${caps.harnessId}@${caps.versionId} (${caps.env})`;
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
    return { allowed: true, writeEnforcement: 'readonly-proposal' };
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
    return { allowed: true, writeEnforcement: 'client-fenced' };
  }

  if (!caps.measured) {
    if (harnessPolicy.allowUnmeasured === true) {
      return { allowed: true, writeEnforcement: 'worktree-only-unverified' };
    }
    return {
      allowed: false,
      denial: 'capability_unmeasured',
      reason: `Capability gate blocked unmeasured external harness ${label}: record harness_capabilities via Experiment A first (or explicitly set policy.allowUnmeasured=true for worktree-only execution).`,
    };
  }

  if (clientFenced) {
    return { allowed: true, writeEnforcement: 'client-fenced' };
  }

  if (harnessPolicy.allowDirectDiskWrite === true) {
    return { allowed: true, writeEnforcement: 'worktree-only-unverified' };
  }

  return {
    allowed: false,
    denial: 'capability_gate_blocked',
    reason: `Capability gate blocked ${label}: harness bypasses client write fencing (fs_delegate=${caps.fsDelegate ? 1 : 0}, direct_disk_write_bypass=${caps.directDiskWriteBypass ? 1 : 0}). Explicitly set policy.allowDirectDiskWrite=true to acknowledge worktree-only isolation without per-write client fencing.`,
  };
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
