import { z } from 'zod';
import { canonicalDigest } from '../../domain/canonical-json.js';
import { CoreError } from '../../domain/errors.js';
import type {
  EvalCaseSplit,
  EvalCheckSpec,
  PolicyDraftMode,
  PolicyOriginKind,
  PolicyRuleKind,
  PolicyRulePriority,
  PolicyRuleSpec,
  StalePolicyDigestItem,
} from '../../domain/types.js';
import { validateCheckSpecs } from '../truth-grader.js';

export const PRIORITY_TO_KIND: Record<PolicyRulePriority, PolicyRuleKind> = {
  P1: 'hard_guard',
  P2: 'truth_check',
  P3: 'eval_case',
  P4: 'soft_instruction_pr',
};

export const KIND_TO_PRIORITY: Record<PolicyRuleKind, PolicyRulePriority> = {
  hard_guard: 'P1',
  truth_check: 'P2',
  eval_case: 'P3',
  soft_instruction_pr: 'P4',
};

export const PRIORITY_RANK: Record<PolicyRulePriority, number> = {
  P1: 1,
  P2: 2,
  P3: 3,
  P4: 4,
};

export const RULE_SHA_RE = /^[a-f0-9]{64}$/;
export const RULE_KEY_RE = /^[a-z0-9][a-z0-9_-]{1,79}$/;
export const STALE_OVERRIDE_RATE = 0.35;
export const STALE_OVERRIDE_MIN_HITS = 5;
export const STALE_ZERO_HIT_MS = 90 * 86_400_000;

const NON_HUMAN_ACTOR_RE = /^(agent|harness|auto|bot|system|scheduler|llm|model)(:|$)/i;

/**
 * Iron Law (D11): agents, harnesses, and automated workflows can NEVER activate, edit,
 * relax, rollback, retire, or override any compiled policy rule.
 */
export function isHumanActor(actor: string | null | undefined): boolean {
  const trimmed = (actor ?? '').trim();
  if (!trimmed) return false;
  return !NON_HUMAN_ACTOR_RE.test(trimmed);
}

export function assertHumanActor(actor: string | null | undefined, action: string): string {
  const trimmed = (actor ?? '').trim();
  if (!trimmed || NON_HUMAN_ACTOR_RE.test(trimmed)) {
    throw new CoreError(
      403,
      `Policy permission denied: actor '${trimmed || 'unknown'}' cannot ${action}; explicit human operator approval is required.`,
      'policy_guard_blocked',
      'policy_guard_blocked',
    );
  }
  return trimmed;
}

export function normalizeRuleKey(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 80);
  if (!RULE_KEY_RE.test(slug)) {
    throw new CoreError(
      422,
      `Invalid policy ruleKey '${raw}': must normalize to 2-80 chars matching [a-z0-9][a-z0-9_-]*`,
    );
  }
  return slug;
}

const PolicyEvalCheckSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('file_changed'), path: z.string().trim().min(1).max(300) }).strict(),
  z.object({
    kind: z.literal('diff_contains'),
    pattern: z.string().min(1).max(500),
    isRegex: z.boolean().optional(),
  }).strict(),
  z.object({
    kind: z.literal('file_contains'),
    path: z.string().trim().min(1).max(300),
    pattern: z.string().min(1).max(500),
    isRegex: z.boolean().optional(),
  }).strict(),
  z.object({
    kind: z.literal('no_ignored_touched'),
    allowPrefixes: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  }).strict(),
  z.object({
    kind: z.literal('paths_within_scope'),
    paths: z.array(z.string().trim().min(1).max(300)).max(50).optional(),
  }).strict(),
  z.object({
    kind: z.literal('command'),
    command: z.string().trim().min(1).max(260),
    args: z.array(z.string().max(500)).max(40).optional(),
    linkDirs: z.array(z.string().trim().min(1).max(200)).max(12).optional(),
    prepare: z.object({
      command: z.string().trim().min(1).max(260),
      args: z.array(z.string().max(500)).max(40).optional(),
      timeoutMs: z.number().int().min(1_000).max(600_000).optional(),
    }).strict().optional(),
    timeoutMs: z.number().int().min(1_000).max(600_000).optional(),
  }).strict(),
  z.object({
    kind: z.literal('artifact_min_structure'),
    minChars: z.number().int().min(1).max(200_000).optional(),
    minHeadings: z.number().int().min(0).max(100).optional(),
    requireClosedFences: z.boolean().optional(),
  }).strict(),
  z.object({
    kind: z.literal('artifact_paths_exist'),
    maxPaths: z.number().int().min(1).max(200).optional(),
    ignorePatterns: z.array(z.string().trim().min(1).max(200)).max(30).optional(),
    requireAtLeastOnePath: z.boolean().optional(),
  }).strict(),
  z.object({
    kind: z.literal('artifact_quotes_match'),
    maxQuotes: z.number().int().min(1).max(100).optional(),
    contextRadius: z.number().int().min(0).max(10).optional(),
    maxSourceBytes: z.number().int().min(1_024).max(2_000_000).optional(),
  }).strict(),
]);

const CheckKindEnum = z.enum([
  'file_changed',
  'diff_contains',
  'file_contains',
  'no_ignored_touched',
  'paths_within_scope',
  'command',
  'artifact_min_structure',
  'artifact_paths_exist',
  'artifact_quotes_match',
]);

export const PolicyHardGuardSpecSchema = z.discriminatedUnion('guardType', [
  z.object({
    kind: z.literal('hard_guard'),
    guardType: z.literal('forbid_path_pattern'),
    patterns: z.array(z.string().trim().min(1).max(260)).min(1).max(30),
    message: z.string().trim().max(400).optional(),
  }).strict(),
  z.object({
    kind: z.literal('hard_guard'),
    guardType: z.literal('forbid_diff_pattern'),
    patterns: z.array(z.string().min(1).max(400)).min(1).max(30),
    isRegex: z.boolean().optional(),
    pathPatterns: z.array(z.string().trim().min(1).max(260)).max(30).optional(),
    message: z.string().trim().max(400).optional(),
  }).strict(),
  z.object({
    kind: z.literal('hard_guard'),
    guardType: z.literal('require_diff_with_file'),
    triggerPatterns: z.array(z.string().trim().min(1).max(260)).min(1).max(30),
    requiredPatterns: z.array(z.string().trim().min(1).max(260)).min(1).max(30),
    message: z.string().trim().max(400).optional(),
  }).strict(),
  z.object({
    kind: z.literal('hard_guard'),
    guardType: z.literal('forbid_protected_test_mutation'),
    testPatterns: z.array(z.string().trim().min(1).max(260)).max(30).optional(),
    message: z.string().trim().max(400).optional(),
  }).strict(),
  z.object({
    kind: z.literal('hard_guard'),
    guardType: z.literal('require_check_kind'),
    checkKinds: z.array(CheckKindEnum).min(1).max(12),
    message: z.string().trim().max(400).optional(),
  }).strict(),
]);

export const PolicyTruthCheckSpecSchema = z.object({
  kind: z.literal('truth_check'),
  check: PolicyEvalCheckSchema,
  severity: z.enum(['red', 'amber']).optional(),
}).strict();

export const PolicyEvalCaseSpecSchema = z.object({
  kind: z.literal('eval_case'),
  suiteId: z.string().trim().min(1).max(120).nullable().optional(),
  suiteName: z.string().trim().min(1).max(120).optional(),
  caseTitle: z.string().trim().min(1).max(200),
  description: z.string().trim().min(1).max(4_000),
  acceptance: z.string().trim().max(2_000).optional(),
  acceptanceKind: z.enum(['byte-review', 'evidence-review']).optional(),
  split: z.enum(['development', 'validation']).optional(),
  paths: z.array(z.string().trim().min(1).max(300)).max(50).optional(),
  checks: z.array(PolicyEvalCheckSchema).min(1).max(20),
}).strict();

export const PolicySoftInstructionSpecSchema = z.object({
  kind: z.literal('soft_instruction_pr'),
  targetAgentIds: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
  heading: z.string().trim().min(1).max(160).optional(),
  instruction: z.string().trim().min(5).max(4_000),
}).strict();

export const PolicyRuleSpecSchema = z.union([
  PolicyHardGuardSpecSchema,
  PolicyTruthCheckSpecSchema,
  PolicyEvalCaseSpecSchema,
  PolicySoftInstructionSpecSchema,
]);

export function validatePolicyRuleSpec(
  priority: PolicyRulePriority,
  rawSpec: unknown,
): PolicyRuleSpec {
  const expectedKind = PRIORITY_TO_KIND[priority];
  let parsed = PolicyRuleSpecSchema.safeParse(rawSpec);
  if (!parsed.success && rawSpec && typeof rawSpec === 'object') {
    const obj = rawSpec as Record<string, unknown>;
    const targetedSchema =
      obj.kind === 'hard_guard'
        ? PolicyHardGuardSpecSchema
        : obj.kind === 'truth_check'
          ? PolicyTruthCheckSpecSchema
          : obj.kind === 'eval_case'
            ? PolicyEvalCaseSpecSchema
            : obj.kind === 'soft_instruction_pr'
              ? PolicySoftInstructionSpecSchema
              : expectedKind === 'hard_guard'
                ? PolicyHardGuardSpecSchema
                : expectedKind === 'truth_check'
                  ? PolicyTruthCheckSpecSchema
                  : expectedKind === 'eval_case'
                    ? PolicyEvalCaseSpecSchema
                    : PolicySoftInstructionSpecSchema;
    const narrowed = targetedSchema.safeParse(rawSpec);
    if (!narrowed.success) parsed = narrowed;
  }
  if (!parsed.success) {
    const issue = parsed.error.issues
      .slice(0, 4)
      .map((i) => `${i.path.join('.') || 'spec'}: ${i.message}`)
      .join('; ');
    throw new CoreError(422, `Invalid policy rule spec: ${issue}`);
  }
  const spec = parsed.data as PolicyRuleSpec;
  if (spec.kind !== expectedKind) {
    throw new CoreError(
      422,
      `Priority/kind mismatch: priority '${priority}' requires kind '${expectedKind}', got '${spec.kind}'`,
    );
  }

  if (spec.kind === 'hard_guard' && spec.guardType === 'forbid_diff_pattern' && spec.isRegex) {
    for (const pat of spec.patterns) {
      try {
        new RegExp(pat, 'm');
      } catch {
        throw new CoreError(422, `Invalid regex pattern in forbid_diff_pattern: ${pat}`);
      }
    }
  } else if (spec.kind === 'truth_check') {
    const normalized = validateCheckSpecs([spec.check as EvalCheckSpec], []);
    return { ...spec, check: normalized[0]! };
  } else if (spec.kind === 'eval_case') {
    const normalized = validateCheckSpecs(spec.checks as EvalCheckSpec[], spec.paths ?? []);
    return {
      ...spec,
      split: (spec.split ?? 'development') as EvalCaseSplit,
      checks: normalized,
    };
  }
  return spec;
}

export function computeRuleSha(input: {
  ruleKey: string;
  priority: PolicyRulePriority;
  kind: PolicyRuleKind;
  title: string;
  rationale: string;
  spec: PolicyRuleSpec;
}): string {
  return canonicalDigest({
    version: 'agentos-policy-rule-v1',
    ruleKey: input.ruleKey,
    priority: input.priority,
    kind: input.kind,
    title: input.title,
    rationale: input.rationale,
    spec: input.spec,
  });
}

export interface DraftPolicyRuleInput {
  projectId: string;
  /** Default `'ai'` per Decision D10. */
  mode?: PolicyDraftMode;
  originKind?: PolicyOriginKind;
  originRunId?: string;
  originTaskId?: string;
  originApprovalId?: string;
  originGoalId?: string;
  originNodeId?: string;
  /** Optional explicit Eval references — checked by holdout firewall (`validation` -> 422). */
  evalCaseId?: string;
  evalBatchId?: string;
  feedbackTag?: string;
  userNote?: string;
  draftHarnessId?: string;
  preferredPriority?: PolicyRulePriority;
  /** Required when `mode === 'manual'`. */
  ruleKey?: string;
  priority?: PolicyRulePriority;
  title?: string;
  rationale?: string;
  spec?: PolicyRuleSpec;
  estSavePerHitMicroUsd?: number | null;
  compileCostMicroUsd?: number | null;
  skipAutoCounterfactual?: boolean;
  createdBy?: string;
}

export interface EditPolicyDraftInput {
  priority?: PolicyRulePriority;
  title?: string;
  rationale?: string;
  spec?: PolicyRuleSpec;
  estSavePerHitMicroUsd?: number | null;
  actor?: string;
}

export interface PolicyReplayReceiptInput {
  baselineBatchId: string;
  candidateBatchId: string;
  baselineSha: string;
  candidateSha: string;
  ruleSha: string;
  evaluatorSha: string;
  /** Ignored — bare boolean claims are NEVER trusted (D11). */
  passed?: boolean;
}

export interface PolicyBootstrapWaiverInput {
  enabled: boolean;
  reason: string;
}

export interface ActivatePolicyRuleInput {
  expectedRuleSha: string;
  actor?: string;
  replayReceipt?: PolicyReplayReceiptInput;
  bootstrapWaiver?: PolicyBootstrapWaiverInput;
  /** Ignored — bare boolean claims are rejected (D11). */
  passed?: boolean;
}

export interface RollbackPolicyRuleInput {
  reason: string;
  restorePrevious?: boolean;
  actor?: string;
}

export interface RetirePolicyRuleInput {
  reason: string;
  actor?: string;
}

export interface HardGuardSnapshotContext {
  changedFiles: string[];
  changedWithStatus: Array<{ path: string; status: 'A' | 'M' | 'D' | 'T' | 'U' }>;
  diffText: string;
  protectedTestPaths: string[];
  passedCheckKinds: ReadonlySet<EvalCheckSpec['kind']>;
}

export interface HardGuardEvalResult {
  passed: boolean;
  detail: string;
  matchedItems: string[];
}

export interface PolicyDigestSummary {
  activeCount: number;
  draftCount: number;
  staleCount: number;
  retiredCount: number;
  rolledBackCount: number;
  staleRules: StalePolicyDigestItem[];
}
