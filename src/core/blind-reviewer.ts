import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CoreError } from '../domain/errors.js';
import {
  currentEnvPlatform,
  type BlindReviewNegativeScope,
  type BlindReviewPolicy,
  type BlindReviewRecord,
  type EvalCheckResult,
  type HarnessPolicy,
  type HarnessRevision,
  type MeasuredCapabilities,
  type TokenUsageSource,
} from '../domain/types.js';
import type { PermissionBridge, RuntimeAdapterRegistry } from '../runtime/adapter.js';
import { callHttpLlm, stripThinkingBlocks } from '../runtime/http-llm.js';
import { sanitizeErrorForAgent } from '../runtime/log-rotator.js';
import { parseJsonPayload } from '../runtime/proposal-adapter.js';
import type { BlobStore } from '../storage/blob-store.js';
import { MAX_BLIND_REVIEW_ROUNDS } from '../storage/registries.js';
import { resolveHarnessContainerSpec, type SandboxLease, type SandboxManager } from '../sandbox/index.js';
import type { GitLedger } from '../workspace/git-ledger.js';
import { computeRunCostMicroUsd, UsageAccumulator } from './run-accounting.js';
import { isT1RequiredByHint } from './gates.js';

const BlindReviewFindingSchema = z.object({
  severity: z.enum(['P0', 'P1', 'P2', 'info']),
  location: z.string().trim().max(300).default(''),
  title: z.string().trim().min(1).max(200),
  detail: z.string().trim().min(1).max(2_000),
  suggestion: z.string().trim().max(1_000).optional(),
}).strict();

const BlindReviewNegativeScopeSchema = z.object({
  commandsExecuted: z.boolean(),
  binaryInspected: z.boolean(),
  fullRepoRead: z.boolean(),
  runtimeTested: z.boolean().optional(),
  diffTruncated: z.boolean().optional(),
  notes: z.array(z.string().max(200)).max(10).optional(),
}).strict();

const BlindReviewPayloadSchema = z.object({
  approved: z.boolean(),
  p0Count: z.number().int().nonnegative(),
  p1Count: z.number().int().nonnegative().optional(),
  summary: z.string().trim().max(2_000),
  findings: z.array(BlindReviewFindingSchema).max(50),
  negativeScopeFlags: BlindReviewNegativeScopeSchema,
}).strict();

const TIER_PRIORITY: Record<string, number> = {
  local: 0,
  free: 1,
  paid: 2,
};

const ADAPTER_PRIORITY: Record<string, number> = {
  proposal: 0,
  fake: 1,
  acp: 2,
  openhands: 3,
};

/**
 * Returns the canonical lowercase model family slug when explicitly declared on a Harness policy.
 * Fail-closed: returns `null` when undeclared so missing metadata never slips past heterogeneity checks.
 */
export function resolveModelFamily(policy?: HarnessPolicy | null): string | null {
  const raw = policy?.modelFamily;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed : null;
}

export function mergeBlindReviewPolicy(
  projectPolicy?: BlindReviewPolicy,
  goalOverride?: Partial<BlindReviewPolicy>,
): BlindReviewPolicy | undefined {
  if (!projectPolicy && !goalOverride) return undefined;
  const enabled = goalOverride?.enabled !== undefined
    ? goalOverride.enabled === true
    : projectPolicy?.enabled === true;
  const trigger =
    goalOverride?.trigger === 'always' || goalOverride?.trigger === 'goal_only' || goalOverride?.trigger === 'sensitive_or_goal'
      ? goalOverride.trigger
      : (projectPolicy?.trigger ?? 'sensitive_or_goal');
  const reviewerHarnessId =
    goalOverride?.reviewerHarnessId !== undefined
      ? (goalOverride.reviewerHarnessId?.trim() || null)
      : (projectPolicy?.reviewerHarnessId?.trim() || null);
  const rawRounds =
    typeof goalOverride?.maxReviewRounds === 'number' && Number.isFinite(goalOverride.maxReviewRounds)
      ? Math.trunc(goalOverride.maxReviewRounds)
      : (projectPolicy?.maxReviewRounds ?? 1);
  return {
    enabled,
    trigger,
    reviewerHarnessId,
    maxReviewRounds: Math.max(0, Math.min(MAX_BLIND_REVIEW_ROUNDS, rawRounds)),
  };
}

export function shouldTriggerBlindReview(
  policy: BlindReviewPolicy | undefined,
  ctx: {
    scope: 'solo_run' | 'goal_node' | 'goal_post_merge';
    touchedSensitive: boolean;
    touchedProtectedTests: boolean;
  },
): boolean {
  if (!policy || !policy.enabled) return false;
  if (policy.trigger === 'always') return true;
  if (policy.trigger === 'goal_only') return ctx.scope === 'goal_post_merge';
  return ctx.scope === 'goal_post_merge' || ctx.touchedSensitive || ctx.touchedProtectedTests;
}

export type ReviewerSelectionResult =
  | { ok: true; reviewer: HarnessRevision; reviewerFamily: string }
  | { ok: false; status: 'same_model_family' | 'error'; reason: string; reviewerHarnessId: string | null; reviewerFamily: string | null };

/**
 * Selects an enabled reviewer Harness whose explicit `modelFamily` is strictly disjoint from
 * EVERY author's `modelFamily` (Decision D5). Never returns a same-family or undeclared-family reviewer.
 */
export function selectHeterogeneousReviewer(
  enabledHarnesses: readonly HarnessRevision[],
  authorFamilies: readonly (string | null)[],
  pinnedHarnessId?: string | null,
): ReviewerSelectionResult {
  const pinned = pinnedHarnessId?.trim() || null;
  if (authorFamilies.length === 0 || authorFamilies.some((f) => !f)) {
    const pinnedObj = pinned ? enabledHarnesses.find((h) => h.harnessId === pinned) : undefined;
    return {
      ok: false,
      status: 'same_model_family',
      reason: 'Author harness is missing explicit policy.modelFamily; cannot verify heterogeneity (fail-closed).',
      reviewerHarnessId: pinnedObj?.harnessId ?? pinned,
      reviewerFamily: pinnedObj ? resolveModelFamily(pinnedObj.policy) : null,
    };
  }
  const authorSet = new Set(authorFamilies.filter((f): f is string => Boolean(f)).map((f) => f.toLowerCase()));

  if (pinned) {
    const target = enabledHarnesses.find((h) => h.harnessId === pinned && h.enabled);
    if (!target) {
      return {
        ok: false,
        status: 'error',
        reason: `Pinned reviewer harness "${pinned}" is not found or disabled.`,
        reviewerHarnessId: pinned,
        reviewerFamily: null,
      };
    }
    const fam = resolveModelFamily(target.policy);
    if (!fam) {
      return {
        ok: false,
        status: 'same_model_family',
        reason: `Reviewer harness "${pinned}" is missing explicit policy.modelFamily.`,
        reviewerHarnessId: target.harnessId,
        reviewerFamily: null,
      };
    }
    if (authorSet.has(fam)) {
      return {
        ok: false,
        status: 'same_model_family',
        reason: `Blocked same-family blind review: reviewer "${pinned}" (${fam}) matches author family (${[...authorSet].join(', ')}).`,
        reviewerHarnessId: target.harnessId,
        reviewerFamily: fam,
      };
    }
    return { ok: true, reviewer: target, reviewerFamily: fam };
  }

  const candidates = enabledHarnesses
    .filter((h) => h.enabled)
    .map((h) => ({ harness: h, family: resolveModelFamily(h.policy) }))
    .filter((entry): entry is { harness: HarnessRevision; family: string } =>
      entry.family !== null && !authorSet.has(entry.family),
    )
    .sort((a, b) => {
      const ta = TIER_PRIORITY[a.harness.policy.pricingTier ?? ''] ?? 3;
      const tb = TIER_PRIORITY[b.harness.policy.pricingTier ?? ''] ?? 3;
      if (ta !== tb) return ta - tb;
      const aa = ADAPTER_PRIORITY[a.harness.adapterKind] ?? 9;
      const ab = ADAPTER_PRIORITY[b.harness.adapterKind] ?? 9;
      if (aa !== ab) return aa - ab;
      return a.harness.harnessId.localeCompare(b.harness.harnessId);
    });

  const best = candidates[0];
  if (!best) {
    return {
      ok: false,
      status: 'same_model_family',
      reason: `No enabled heterogeneous reviewer available outside author modelFamily (${[...authorSet].join(', ')}).`,
      reviewerHarnessId: null,
      reviewerFamily: null,
    };
  }
  return { ok: true, reviewer: best.harness, reviewerFamily: best.family };
}

export interface BlindReviewPromptInput {
  deliveryMode: 'code' | 'artifact';
  title: string;
  contractDescription: string;
  acceptance: string;
  scopePaths: readonly string[];
  changedFiles: readonly string[];
  /** Unified `base..target` diff text (used ONLY when `deliveryMode === 'code'`). */
  diffText?: string;
  /** Deliverable Markdown report (used ONLY when `deliveryMode === 'artifact'`). NEVER pass author chat rationale for code deliveries! */
  artifactText?: string;
  /** Host-executed Tier 1 check results ONLY (`evidenceSource === 'client-executed'`). */
  tier1Results: readonly EvalCheckResult[];
  modifiedProtectedTests?: readonly string[];
  sourceExcerpts?: readonly string[];
  maxPayloadChars?: number;
}

/**
 * Pure `blind-diff-only` prompt builder (Decision D5).
 * Deliberately omits author `run.summary` (for code), author message trace, author harnessId,
 * and self-justifications so the independent reviewer inspects ONLY contract + artifact/diff + host checks.
 */
export function buildBlindReviewPrompt(input: BlindReviewPromptInput): { prompt: string; diffTruncated: boolean } {
  const budget = Math.max(2_000, Math.min(120_000, Math.trunc(input.maxPayloadChars ?? 36_000)));
  const clientChecks = input.tier1Results.filter((r) => r.evidenceSource === 'client-executed');

  const lines: string[] = [
    '# Independent Tier 2 Blind Review (blind-diff-only)',
    'You are an independent code/artifact reviewer. Author identity and self-explanations have been intentionally stripped.',
    'Evaluate strictly against the Task/Goal Contract, the raw diff/artifact, and host-executed Tier 1 outputs below.',
    'Do NOT trust unverified claims; cite concrete file paths and lines whenever reporting findings.',
    '',
    '## Required JSON Output Schema (return ONLY valid JSON, no prose wrapper)',
    '{',
    '  "approved": boolean,          // MUST strictly equal (p0Count === 0); contradictory verdicts are mechanically rejected!',
    '  "p0Count": number,            // MUST equal exact count of findings with severity === "P0"',
    '  "p1Count": number,            // MUST equal exact count of findings with severity === "P1"',
    '  "summary": string,            // concise objective review verdict (<= 2000 chars)',
    '  "findings": [',
    '    { "severity": "P0"|"P1"|"P2"|"info", "location": "path:line", "title": "short title", "detail": "evidence-backed defect", "suggestion": "optional fix" }',
    '  ],',
    '  "negativeScopeFlags": {',
    '    "commandsExecuted": boolean, // false if you did not execute shell/test commands',
    '    "binaryInspected": boolean,  // false if binary files were not inspected',
    '    "fullRepoRead": boolean,     // false if you only saw the diff / excerpts',
    '    "runtimeTested": boolean,    // false if runtime behavior was not executed',
    '    "diffTruncated": boolean,    // true if input diff/artifact was truncated',
    '    "notes": ["optional limits"]',
    '  }',
    '}',
    '',
    '## Severity Rules',
    '- P0: security vulnerability, data loss, broken core logic, fabricated evidence/path, test tampering hiding bugs, or contract violation (blocks approval).',
    '- P1: significant edge-case defect, missing critical error handling, incomplete acceptance requirement (triggers rework / amber review).',
    '- P2: maintainability, clarity, minor edge case.',
    '- info: non-blocking observation.',
    '',
    '## Contract',
    `- Title: ${input.title.slice(0, 200)}`,
    `- Acceptance: ${(input.acceptance || '(not specified)').slice(0, 1_500)}`,
    `- Declared Scope: ${input.scopePaths.length > 0 ? input.scopePaths.join(', ') : '(unscoped)'}`,
    '',
    '### Description / Objective',
    input.contractDescription.slice(0, 4_000),
    '',
    '## Host-Executed Tier 1 Checks (client-executed)',
  ];

  if (clientChecks.length === 0) {
    lines.push('- (none executed)');
  } else {
    for (const c of clientChecks) {
      lines.push(`- [${c.passed ? 'PASS' : 'FAIL'}] ${c.kind}: ${c.detail.slice(0, 400)}`);
    }
  }

  if (input.modifiedProtectedTests && input.modifiedProtectedTests.length > 0) {
    lines.push(
      '',
      '## Protected Existing Test Files Modified / Deleted',
      `Inspect carefully for weakened assertions or bypassed tests: ${input.modifiedProtectedTests.join(', ')}`,
    );
  }

  if (input.sourceExcerpts && input.sourceExcerpts.length > 0) {
    lines.push('', '## Authoritative Source Excerpts (neighbor lines)', ...input.sourceExcerpts);
  }

  let diffTruncated = false;
  if (input.deliveryMode === 'code') {
    const rawDiff = input.diffText ?? '';
    const diffBody = rawDiff.length > budget
      ? `${rawDiff.slice(0, budget)}\n... [TRUNCATED AT ${budget} OF ${rawDiff.length} CHARS]`
      : rawDiff;
    if (rawDiff.length > budget) diffTruncated = true;
    lines.push(
      '',
      `## Changed Files (${input.changedFiles.length})`,
      input.changedFiles.length > 0 ? input.changedFiles.map((f) => `- ${f}`).join('\n') : '- (none)',
      '',
      '## Raw Unified Diff (base..target)',
      '```diff',
      diffBody || '(empty diff)',
      '```',
    );
  } else {
    const rawArtifact = input.artifactText ?? '';
    const artBody = rawArtifact.length > budget
      ? `${rawArtifact.slice(0, budget)}\n... [TRUNCATED AT ${budget} OF ${rawArtifact.length} CHARS]`
      : rawArtifact;
    if (rawArtifact.length > budget) diffTruncated = true;
    lines.push(
      '',
      '## Artifact Deliverable Under Review (UNVERIFIED CLAIMS — NOT AUTHORITATIVE EVIDENCE)',
      artBody || '(empty artifact)',
    );
  }

  return { prompt: lines.join('\n'), diffTruncated };
}

export interface HostNegativeScopeClamp {
  cannotExecuteCommands: boolean;
  cannotReadFullRepo: boolean;
  diffTruncated: boolean;
}

export function parseAndVerifyBlindReviewResponse(
  rawText: string,
  clamp: HostNegativeScopeClamp,
): {
  status: 'passed' | 'failed_p0' | 'failed_p1' | 'rejected_invalid_verdict';
  approved: boolean;
  p0Count: number;
  p1Count: number;
  mechanicalCheckPassed: boolean;
  mechanicalError: string | null;
  summary: string;
  findings: BlindReviewRecord['findings'];
  negativeScopeFlags: BlindReviewNegativeScope;
} {
  const defaultScope: BlindReviewNegativeScope = {
    commandsExecuted: false,
    binaryInspected: false,
    fullRepoRead: false,
    runtimeTested: false,
    diffTruncated: clamp.diffTruncated,
  };

  let parsedJson: unknown;
  try {
    parsedJson = parseJsonPayload(stripThinkingBlocks(rawText));
  } catch (err) {
    return {
      status: 'rejected_invalid_verdict',
      approved: false,
      p0Count: 0,
      p1Count: 0,
      mechanicalCheckPassed: false,
      mechanicalError: `invalid_json: ${sanitizeErrorForAgent(err instanceof Error ? err.message : String(err), 200)}`,
      summary: 'Blind reviewer response was not valid JSON (mechanically rejected).',
      findings: [],
      negativeScopeFlags: defaultScope,
    };
  }

  const zodRes = BlindReviewPayloadSchema.safeParse(parsedJson);
  if (!zodRes.success) {
    const issue = zodRes.error.issues.slice(0, 3).map((x) => `${x.path.join('.') || 'root'}: ${x.message}`).join('; ');
    return {
      status: 'rejected_invalid_verdict',
      approved: false,
      p0Count: 0,
      p1Count: 0,
      mechanicalCheckPassed: false,
      mechanicalError: `schema_violation: ${issue.slice(0, 260)}`,
      summary: 'Blind reviewer JSON violated required schema (mechanically rejected).',
      findings: [],
      negativeScopeFlags: defaultScope,
    };
  }

  const payload = zodRes.data;
  const actualP0 = payload.findings.filter((f) => f.severity === 'P0').length;
  const actualP1 = payload.findings.filter((f) => f.severity === 'P1').length;

  // Host-clamped truthful negativeScopeFlags: reviewer cannot falsely claim capabilities blocked by host sandbox.
  const clampedScope: BlindReviewNegativeScope = {
    commandsExecuted: clamp.cannotExecuteCommands ? false : payload.negativeScopeFlags.commandsExecuted,
    binaryInspected: clamp.cannotExecuteCommands ? false : payload.negativeScopeFlags.binaryInspected,
    fullRepoRead: clamp.cannotReadFullRepo ? false : payload.negativeScopeFlags.fullRepoRead,
    runtimeTested: clamp.cannotExecuteCommands ? false : Boolean(payload.negativeScopeFlags.runtimeTested),
    diffTruncated: clamp.diffTruncated || Boolean(payload.negativeScopeFlags.diffTruncated),
    ...(payload.negativeScopeFlags.notes && payload.negativeScopeFlags.notes.length > 0
      ? { notes: payload.negativeScopeFlags.notes }
      : {}),
  };

  if (payload.p0Count !== actualP0) {
    return {
      status: 'rejected_invalid_verdict',
      approved: false,
      p0Count: actualP0,
      p1Count: actualP1,
      mechanicalCheckPassed: false,
      mechanicalError: `p0_count_mismatch: claimed p0Count=${payload.p0Count}, findings contain ${actualP0} P0 item(s)`,
      summary: payload.summary || 'Mechanically rejected: p0Count mismatch.',
      findings: payload.findings,
      negativeScopeFlags: clampedScope,
    };
  }

  if (payload.p1Count !== undefined && payload.p1Count !== actualP1) {
    return {
      status: 'rejected_invalid_verdict',
      approved: false,
      p0Count: actualP0,
      p1Count: actualP1,
      mechanicalCheckPassed: false,
      mechanicalError: `p1_count_mismatch: claimed p1Count=${payload.p1Count}, findings contain ${actualP1} P1 item(s)`,
      summary: payload.summary || 'Mechanically rejected: p1Count mismatch.',
      findings: payload.findings,
      negativeScopeFlags: clampedScope,
    };
  }

  const expectedApproved = actualP0 === 0;
  if (payload.approved !== expectedApproved) {
    return {
      status: 'rejected_invalid_verdict',
      approved: false,
      p0Count: actualP0,
      p1Count: actualP1,
      mechanicalCheckPassed: false,
      mechanicalError: `approved_p0_mismatch: approved=${String(payload.approved)} contradicts (p0Count === 0) => ${String(expectedApproved)}`,
      summary: payload.summary || 'Mechanically rejected: approved !== (p0Count === 0).',
      findings: payload.findings,
      negativeScopeFlags: clampedScope,
    };
  }

  const status = actualP0 > 0 ? 'failed_p0' : actualP1 > 0 ? 'failed_p1' : 'passed';
  return {
    status,
    approved: expectedApproved,
    p0Count: actualP0,
    p1Count: actualP1,
    mechanicalCheckPassed: true,
    mechanicalError: null,
    summary: payload.summary,
    findings: payload.findings,
    negativeScopeFlags: clampedScope,
  };
}

export interface RunBlindReviewDeps {
  harnesses: readonly HarnessRevision[];
  adapters: RuntimeAdapterRegistry;
  ledger: GitLedger;
  blobs?: BlobStore;
  sandbox?: SandboxManager;
  /** Optional capability lookup used to enforce Decision D9 (`bypass=1` ACP reviewers MUST run in `T1-container`). */
  listCapabilities?: (harnessId: string) => ReadonlyArray<MeasuredCapabilities>;
  now: () => number;
}

export interface RunBlindReviewInput extends Omit<BlindReviewPromptInput, 'maxPayloadChars'> {
  workspaceRoot: string;
  baseSha: string;
  targetTreeSha: string;
  authorFamilies: readonly (string | null)[];
  pinnedReviewerHarnessId?: string | null;
  round: number;
  signal?: AbortSignal;
}

/**
 * Executes an isolated, read-only Tier 2 heterogeneous blind review (`Write-BlindReview`, Decision D5).
 * Stores exact prompt and raw reviewer response in `BlobStore` for tamper-evident auditability.
 */
export async function runBlindReview(
  deps: RunBlindReviewDeps,
  input: RunBlindReviewInput,
): Promise<BlindReviewRecord> {
  const startTs = deps.now();
  const selection = selectHeterogeneousReviewer(
    deps.harnesses,
    input.authorFamilies,
    input.pinnedReviewerHarnessId,
  );
  if (!selection.ok) {
    return {
      status: selection.status,
      reviewerHarnessId: selection.reviewerHarnessId,
      reviewerModelFamily: selection.reviewerFamily,
      authorModelFamilies: [...input.authorFamilies],
      round: input.round,
      approved: false,
      p0Count: 0,
      p1Count: 0,
      mechanicalCheckPassed: false,
      mechanicalError: null,
      summary: selection.reason,
      findings: [],
      negativeScopeFlags: {
        commandsExecuted: false,
        binaryInspected: false,
        fullRepoRead: false,
        runtimeTested: false,
        diffTruncated: false,
      },
      promptBlobSha: null,
      rawResponseBlobSha: null,
      durationMs: Math.max(0, deps.now() - startTs),
      evaluatedAt: deps.now(),
    };
  }

  const { reviewer, reviewerFamily } = selection;
  const maxPayloadChars =
    typeof reviewer.policy.maxUpstreamChars === 'number' && reviewer.policy.maxUpstreamChars > 0
      ? reviewer.policy.maxUpstreamChars
      : (reviewer.policy.pricingTier === 'local' ? 12_000 : 48_000);

  const { prompt, diffTruncated } = buildBlindReviewPrompt({
    deliveryMode: input.deliveryMode,
    title: input.title,
    contractDescription: input.contractDescription,
    acceptance: input.acceptance,
    scopePaths: input.scopePaths,
    changedFiles: input.changedFiles,
    diffText: input.diffText,
    artifactText: input.artifactText,
    tier1Results: input.tier1Results,
    modifiedProtectedTests: input.modifiedProtectedTests,
    sourceExcerpts: input.sourceExcerpts,
    maxPayloadChars,
  });

  const promptBlobSha = deps.blobs ? deps.blobs.putText(prompt).sha256 : null;

  let rawText = '';
  let tokenIn: number | null = null;
  let tokenOut: number | null = null;
  let tokenSource: TokenUsageSource | null = null;
  let costMicroUsd: number | null = null;

  try {
    if (reviewer.adapterKind === 'proposal') {
      const apiKeyEnv = reviewer.envRefs[0];
      const apiKey = apiKeyEnv ? process.env[apiKeyEnv] : undefined;
      const model = reviewer.policy.model ?? 'deepseek-flash';
      const res = await callHttpLlm({
        endpoint: reviewer.binOrUrl,
        apiKey,
        model,
        systemPrompt: 'You are a strict blind code/artifact reviewer. Return ONLY valid JSON matching the requested schema.',
        userPrompt: prompt,
        temperature: 0.1,
        stream: reviewer.policy.stream === true,
        timeoutMs: reviewer.policy.timeoutMs,
        idleTimeoutMs: reviewer.policy.idleTimeoutMs,
        label: 'BlindReviewer HTTP API',
        signal: input.signal,
      });
      rawText = res.text;
      if (res.usage) {
        tokenIn = res.usage.tokenIn;
        tokenOut = res.usage.tokenOut;
        tokenSource = 'provider-usage';
        costMicroUsd = computeRunCostMicroUsd({ tokenIn, tokenOut, tokenSource }, reviewer.policy, null);
      }
    } else {
      const adapter = deps.adapters.get(reviewer.adapterKind);
      // Decision D9: never run a `bypass=1`, unmeasured, or `sandboxMode=container` ACP reviewer on the T0 host worktree!
      let useT1Reviewer = false;
      let reviewerImage: string | undefined;
      if (reviewer.adapterKind !== 'fake') {
        const recorded = deps.listCapabilities ? deps.listCapabilities(reviewer.harnessId) : [];
        const hint = isT1RequiredByHint(reviewer, recorded);
        const hasFenced = recorded.some((c) => c.measured && c.fsDelegate && !c.directDiskWriteBypass);
        if (hint.required || !hasFenced) {
          useT1Reviewer = true;
          const spec = resolveHarnessContainerSpec(reviewer);
          reviewerImage = spec.image;
          if (!deps.sandbox) {
            throw new CoreError(
              409,
              `sandbox_unavailable: ACP blind reviewer '${reviewer.harnessId}' requires T1 Docker isolation (${hint.reason || 'not proven client-fenced'})`,
              'sandbox_unavailable',
            );
          }
          const health = await deps.sandbox.checkT1Health([spec.image], { fresh: true });
          if (!health.available) {
            throw new CoreError(
              409,
              `sandbox_unavailable: ACP blind reviewer '${reviewer.harnessId}' requires T1 Docker (${hint.reason || 'not proven client-fenced'}), but Docker is unavailable.`,
              'sandbox_unavailable',
            );
          }
          if (health.images[spec.image] === false) {
            throw new CoreError(
              409,
              `sandbox_image_missing: T1 Docker image '${spec.image}' not found for ACP blind reviewer '${reviewer.harnessId}'.`,
              'sandbox_image_missing',
            );
          }
        }
      }

      const readOnlyBridge: PermissionBridge = {
        async requestToolApproval() {
          return 'deny';
        },
        assertWriteFence() {
          throw new CoreError(403, 'Tier 2 blind reviewer runs strictly read-only', 'file_scope');
        },
      };
      const readOnlyCaps: MeasuredCapabilities = {
        harnessId: reviewer.harnessId,
        versionId: 'blind-reviewer',
        env: useT1Reviewer ? 'linux' : currentEnvPlatform(),
        measured: false,
        fsDelegate: false,
        directDiskWriteBypass: useT1Reviewer,
        terminalDelegate: false,
        sessionLoad: false,
        sessionResume: false,
        measuredAt: null,
        evidenceRef: null,
      };
      const controller = new AbortController();
      const onAbort = () => controller.abort(input.signal?.reason);
      input.signal?.addEventListener('abort', onAbort, { once: true });
      const usageAcc = new UsageAccumulator();
      try {
        const out = await deps.ledger.withEphemeralTreeCheckout(
          input.workspaceRoot,
          input.baseSha,
          input.targetTreeSha,
          async (checkoutDir) => {
            const reviewRunId = `blind-review-${randomUUID().slice(0, 8)}`;
            let lease: SandboxLease | undefined;
            if (useT1Reviewer && deps.sandbox) {
              lease = await deps.sandbox.provision('T1-container', {
                runId: reviewRunId,
                role: 'blind-reviewer',
                hostMirrorPath: checkoutDir,
                image: reviewerImage,
                readOnlyWorkspace: true,
                container: reviewer.policy.container,
              });
            }
            try {
              return await adapter.run({
                runId: reviewRunId,
                worktreePath: checkoutDir,
                instruction: prompt,
                agentInstructions: '',
                skills: [],
                acceptanceKind: 'evidence-review',
                allowedPaths: [],
                nativeSessionId: null,
                resumeMode: 'fresh',
                capabilities: readOnlyCaps,
                sandboxLease: lease,
                harnessRevision: {
                  ...reviewer,
                  policy: {
                    ...reviewer.policy,
                    sandboxMode: useT1Reviewer ? 'container' : 'readonly',
                    autoApproveInWorktree: false,
                    externalEffectDefault: 'deny',
                    timeoutMs: reviewer.policy.timeoutMs === 0
                      ? 0
                      : Math.min(reviewer.policy.timeoutMs ?? 180_000, 300_000),
                  },
                },
                signal: controller.signal,
                onEvent: (ev) => {
                  if (ev.kind === 'usage') {
                    usageAcc.record(ev);
                  }
                },
                permissions: readOnlyBridge,
              });
            } finally {
              if (lease) {
                await lease.destroy().catch(() => {});
              }
            }
          },
        );
        rawText = out.summary;
        const snap = usageAcc.snapshot(reviewer.policy);
        tokenIn = snap.tokenIn;
        tokenOut = snap.tokenOut;
        tokenSource = snap.tokenSource;
        costMicroUsd = snap.costMicroUsd;
      } finally {
        input.signal?.removeEventListener('abort', onAbort);
      }
    }
  } catch (err) {
    const safeMsg = sanitizeErrorForAgent(err instanceof Error ? err.message : String(err), 320);
    return {
      status: 'error',
      reviewerHarnessId: reviewer.harnessId,
      reviewerModelFamily: reviewerFamily,
      authorModelFamilies: [...input.authorFamilies],
      round: input.round,
      approved: false,
      p0Count: 0,
      p1Count: 0,
      mechanicalCheckPassed: false,
      mechanicalError: null,
      summary: `Blind review failed (fail-closed amber): ${safeMsg}`,
      findings: [],
      negativeScopeFlags: {
        commandsExecuted: false,
        binaryInspected: false,
        fullRepoRead: false,
        runtimeTested: false,
        diffTruncated,
      },
      promptBlobSha,
      rawResponseBlobSha: null,
      durationMs: Math.max(0, deps.now() - startTs),
      evaluatedAt: deps.now(),
      tokenIn,
      tokenOut,
      tokenSource,
      costMicroUsd,
    };
  }

  const rawResponseBlobSha = deps.blobs && rawText.length > 0 ? deps.blobs.putText(rawText).sha256 : null;
  const verified = parseAndVerifyBlindReviewResponse(rawText, {
    cannotExecuteCommands: true, // Both proposal HTTP and read-only PermissionBridge forbid shell execution
    cannotReadFullRepo: reviewer.adapterKind === 'proposal',
    diffTruncated,
  });

  return {
    ...verified,
    reviewerHarnessId: reviewer.harnessId,
    reviewerModelFamily: reviewerFamily,
    authorModelFamilies: [...input.authorFamilies],
    round: input.round,
    promptBlobSha,
    rawResponseBlobSha,
    durationMs: Math.max(0, deps.now() - startTs),
    evaluatedAt: deps.now(),
    tokenIn,
    tokenOut,
    tokenSource,
    costMicroUsd,
  };
}
