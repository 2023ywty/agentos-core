import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { BlobIntegrityError, CoreError } from '../../domain/errors.js';
import {
  currentEnvPlatform,
  type HarnessRevision,
  type MeasuredCapabilities,
  type PolicyRuleKind,
  type PolicyRulePriority,
  type PolicyRuleSpec,
  type TokenUsageSource,
} from '../../domain/types.js';
import type { PermissionBridge, RuntimeAdapterRegistry } from '../../runtime/adapter.js';
import { callHttpLlm, stripThinkingBlocks } from '../../runtime/http-llm.js';
import { sanitizeErrorForAgent } from '../../runtime/log-rotator.js';
import { parseJsonPayload } from '../../runtime/proposal-adapter.js';
import { resolveHarnessContainerSpec, type SandboxLease, type SandboxManager } from '../../sandbox/index.js';
import type { BlobStore } from '../../storage/blob-store.js';
import type { DatabaseSync } from 'node:sqlite';
import type { GitLedger } from '../../workspace/git-ledger.js';
import { isT1RequiredByHint } from '../gates.js';
import { computeRunCostMicroUsd, UsageAccumulator } from '../run-accounting.js';
import {
  normalizeRuleKey,
  PRIORITY_TO_KIND,
  validatePolicyRuleSpec,
} from './types.js';

const TIER_PRIORITY: Record<string, number> = {
  local: 0,
  free: 1,
  paid: 2,
};

const ADAPTER_PRIORITY: Record<string, number> = {
  proposal: 0,
  acp: 1,
  fake: 2,
};

/** Generous safety ceiling so raw `blobs/` trajectories (> 4 KiB..128 KiB) stay unclipped verbatim. */
const MAX_TOTAL_BLOB_PROMPT_CHARS = 400_000;
const MAX_DIFF_PROMPT_CHARS = 80_000;

export class PolicyDraftValidationError extends CoreError {
  constructor(
    message: string,
    readonly promptBlobSha: string,
    readonly responseBlobSha: string | null,
    readonly harnessId: string,
  ) {
    super(422, message);
  }
}

const AiDraftResponseSchema = z.object({
  ruleKey: z.string().trim().min(2).max(100),
  priority: z.enum(['P1', 'P2', 'P3', 'P4']),
  title: z.string().trim().min(2).max(160),
  rationale: z.string().trim().min(2).max(2_000),
  spec: z.unknown(),
  estSavePerHitMicroUsd: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
}).strict();

export interface CollectedFailureEvidence {
  runId: string | null;
  taskId: string | null;
  taskTitle: string | null;
  taskDescription: string | null;
  acceptance: string | null;
  scopePaths: string[];
  baseSha: string | null;
  treeSha: string | null;
  runState: string | null;
  runError: string | null;
  runSummary: string | null;
  feedbackTag: string | null;
  approvalNotes: string[];
  adjudicationNotes: string[];
  truthReasons: string[];
  truthSummary: string | null;
  changedFiles: string[];
  diffText: string;
  goalContext: string | null;
  sourceBlobShas: string[];
  rawTrajectorySegments: Array<{ seq: number; kind: string; blobSha: string | null; text: string }>;
}

export interface PolicyDraftDeps {
  db: DatabaseSync;
  blobs: BlobStore;
  ledger: GitLedger;
  adapters: RuntimeAdapterRegistry;
  listEnabledHarnesses: () => HarnessRevision[];
  getHarness: (id: string) => HarnessRevision;
  listCapabilities: (harnessId: string) => MeasuredCapabilities[];
  sandbox?: SandboxManager;
}

export interface AiDraftResult {
  ruleKey: string;
  priority: PolicyRulePriority;
  kind: PolicyRuleKind;
  title: string;
  rationale: string;
  spec: PolicyRuleSpec;
  estSavePerHitMicroUsd: number | null;
  sourceBlobShas: string[];
  draftHarnessId: string;
  draftPromptBlobSha: string;
  draftResponseBlobSha: string;
  compileCostMicroUsd: number | null;
  tokenIn: number | null;
  tokenOut: number | null;
  tokenSource: TokenUsageSource | null;
}

/**
 * Collects unclipped raw trajectory `.blobs/<sha256>` (re-hashing every blob via `BlobStore.getText`),
 * git diff, truth failure reasons, approval rejections (`feedback_tag`), and human adjudications.
 * Always lets `BlobIntegrityError` propagate if any archived blob is tampered!
 */
export async function collectFailureEvidence(params: {
  db: DatabaseSync;
  blobs: BlobStore;
  ledger: GitLedger;
  workspaceRoot: string;
  originRunId?: string | null;
  originTaskId?: string | null;
  originApprovalId?: string | null;
  originGoalId?: string | null;
  originNodeId?: string | null;
  feedbackTag?: string | null;
}): Promise<CollectedFailureEvidence> {
  const { db, blobs, ledger, workspaceRoot } = params;
  let runId = params.originRunId ?? null;
  let taskId = params.originTaskId ?? null;
  let feedbackTag = params.feedbackTag ?? null;
  const approvalNotes: string[] = [];
  const adjudicationNotes: string[] = [];
  let goalContext: string | null = null;

  if (params.originApprovalId) {
    const app = db.prepare(`
      SELECT id, run_id, kind, state, feedback_tag, decided_by, decided_at
      FROM approvals WHERE id = ?
    `).get(params.originApprovalId) as {
      id: string;
      run_id: string;
      kind: string;
      state: string;
      feedback_tag: string | null;
      decided_by: string | null;
    } | undefined;
    if (app) {
      if (!runId) runId = app.run_id;
      if (!feedbackTag && app.feedback_tag) feedbackTag = app.feedback_tag;
      approvalNotes.push(`approval ${app.id.slice(0, 8)} (${app.kind}, state=${app.state}, tag=${app.feedback_tag ?? 'none'}, by=${app.decided_by ?? 'n/a'})`);
    }
  }

  if (params.originGoalId) {
    const goal = db.prepare('SELECT id, title, objective, state, verdict, error FROM goals WHERE id = ?')
      .get(params.originGoalId) as {
        id: string;
        title: string;
        objective: string;
        state: string;
        verdict: string | null;
        error: string | null;
      } | undefined;
    if (goal) {
      const parts = [`Goal "${goal.title}" (state=${goal.state}, verdict=${goal.verdict ?? 'none'})`];
      if (goal.error) parts.push(`goalError=${goal.error}`);
      if (params.originNodeId) {
        const node = db.prepare(`
          SELECT id, node_key, title, state, failure_category, failure_detail, task_id, latest_run_id
          FROM goal_nodes WHERE goal_id = ? AND (id = ? OR node_key = ?)
        `).get(goal.id, params.originNodeId, params.originNodeId) as {
          id: string;
          node_key: string;
          title: string;
          state: string;
          failure_category: string | null;
          failure_detail: string | null;
          task_id: string | null;
          latest_run_id: string | null;
        } | undefined;
        if (node) {
          if (!runId && node.latest_run_id) runId = node.latest_run_id;
          if (!taskId && node.task_id) taskId = node.task_id;
          parts.push(`Node ${node.node_key} "${node.title}" (state=${node.state}, category=${node.failure_category ?? 'none'}, detail=${node.failure_detail ?? ''})`);
        }
      }
      goalContext = parts.join('\n');
    }
  }

  if (!runId && taskId) {
    const latestRun = db.prepare(`
      SELECT id FROM task_runs WHERE task_id = ? ORDER BY attempt_no DESC LIMIT 1
    `).get(taskId) as { id: string } | undefined;
    if (latestRun) runId = latestRun.id;
  }

  let runRow: {
    id: string;
    task_id: string;
    run_base: string;
    result_tree_sha: string | null;
    state: string;
    error: string | null;
    summary: string | null;
  } | undefined;
  if (runId) {
    runRow = db.prepare(`
      SELECT id, task_id, run_base, result_tree_sha, state, error, summary
      FROM task_runs WHERE id = ?
    `).get(runId) as typeof runRow;
    if (runRow && !taskId) taskId = runRow.task_id;
  }

  let taskRow: { title: string; description: string; acceptance: string } | undefined;
  let scopePaths: string[] = [];
  if (taskId) {
    taskRow = db.prepare('SELECT title, description, acceptance FROM tasks WHERE id = ?')
      .get(taskId) as typeof taskRow;
    const sc = db.prepare('SELECT paths_json FROM task_scope WHERE task_id = ?')
      .get(taskId) as { paths_json: string } | undefined;
    if (sc) scopePaths = JSON.parse(sc.paths_json) as string[];
  }

  const truthReasons: string[] = [];
  let truthSummary: string | null = null;
  const sourceBlobShaSet = new Set<string>();
  const rawTrajectorySegments: Array<{ seq: number; kind: string; blobSha: string | null; text: string }> = [];

  if (runId) {
    const apps = db.prepare(`
      SELECT id, kind, state, feedback_tag, decided_by FROM approvals
      WHERE run_id = ? ORDER BY seq ASC
    `).all(runId) as Array<{ id: string; kind: string; state: string; feedback_tag: string | null; decided_by: string | null }>;
    for (const a of apps) {
      if (!feedbackTag && a.feedback_tag) feedbackTag = a.feedback_tag;
      if (a.state === 'rejected' || a.feedback_tag) {
        const note = `approval ${a.id.slice(0, 8)} (${a.kind}, state=${a.state}, tag=${a.feedback_tag ?? 'none'}, by=${a.decided_by ?? 'n/a'})`;
        if (!approvalNotes.includes(note)) approvalNotes.push(note);
      }
    }

    const adjs = db.prepare(`
      SELECT action, category, rationale, known_limits, feedback_tag, decided_by
      FROM run_adjudications WHERE run_id = ? ORDER BY decided_at DESC LIMIT 10
    `).all(runId) as Array<{
      action: string;
      category: string;
      rationale: string;
      known_limits: string;
      feedback_tag: string | null;
      decided_by: string;
    }>;
    for (const adj of adjs) {
      if (!feedbackTag && adj.feedback_tag) feedbackTag = adj.feedback_tag;
      adjudicationNotes.push(
        `[${adj.action}/${adj.category}] by=${adj.decided_by} tag=${adj.feedback_tag ?? 'none'}: ${adj.rationale} (limits: ${adj.known_limits})`,
      );
    }

    const verdict = db.prepare(`
      SELECT verdict, passed_checks, total_checks, reasons_json, results_json
      FROM run_truth_verdicts WHERE run_id = ?
    `).get(runId) as {
      verdict: string;
      passed_checks: number;
      total_checks: number;
      reasons_json: string;
      results_json: string;
    } | undefined;
    if (verdict) {
      const reasons = JSON.parse(verdict.reasons_json) as string[];
      truthReasons.push(...reasons);
      const results = JSON.parse(verdict.results_json) as Array<{ kind: string; passed: boolean; detail: string }>;
      const failedDesc = results
        .filter((r) => !r.passed)
        .map((r) => `  - FAIL ${r.kind}: ${r.detail}`)
        .join('\n');
      truthSummary = `verdict=${verdict.verdict} (${verdict.passed_checks}/${verdict.total_checks}) reasons=[${reasons.join(', ')}]${failedDesc ? `\n${failedDesc}` : ''}`;
    }

    // Read EVERY `task_run_events` row — re-hashing every `.blobs/<sha256>` via `BlobStore.getText` (NO silent swallowing of BlobIntegrityError!)
    const evRows = db.prepare(`
      SELECT seq, kind, blob_sha, payload_json
      FROM task_run_events WHERE run_id = ? ORDER BY seq ASC
    `).all(runId) as Array<{ seq: number; kind: string; blob_sha: string | null; payload_json: string | null }>;

    let totalBlobChars = 0;
    for (const ev of evRows) {
      if (ev.blob_sha) {
        // Always call `blobs.getText` to enforce SHA-256 verification even on large histories.
        const rawText = blobs.getText(ev.blob_sha);
        sourceBlobShaSet.add(ev.blob_sha);
        if (totalBlobChars < MAX_TOTAL_BLOB_PROMPT_CHARS) {
          const remaining = MAX_TOTAL_BLOB_PROMPT_CHARS - totalBlobChars;
          const slice = rawText.length <= remaining
            ? rawText
            : `${rawText.slice(0, remaining)}\n... [PROMPT SAFETY CAP ${MAX_TOTAL_BLOB_PROMPT_CHARS} CHARS]`;
          rawTrajectorySegments.push({ seq: ev.seq, kind: ev.kind, blobSha: ev.blob_sha, text: slice });
          totalBlobChars += rawText.length;
        }
      } else if (ev.payload_json && totalBlobChars < MAX_TOTAL_BLOB_PROMPT_CHARS) {
        rawTrajectorySegments.push({ seq: ev.seq, kind: ev.kind, blobSha: null, text: ev.payload_json });
        totalBlobChars += ev.payload_json.length;
      }
    }
  }

  let changedFiles: string[] = [];
  let diffText = '';
  if (runRow?.result_tree_sha) {
    try {
      changedFiles = await ledger.listChangedFiles(workspaceRoot, runRow.run_base, runRow.result_tree_sha);
      const rawDiff = await ledger.diffFromRunBase(workspaceRoot, runRow.run_base, runRow.result_tree_sha);
      diffText = rawDiff.length > MAX_DIFF_PROMPT_CHARS
        ? `${rawDiff.slice(0, MAX_DIFF_PROMPT_CHARS)}\n... [DIFF TRUNCATED AT ${MAX_DIFF_PROMPT_CHARS} OF ${rawDiff.length} CHARS]`
        : rawDiff;
    } catch {
      // Tree might have been pruned in ancient test snapshots; leave diff empty cleanly.
    }
  }

  return {
    runId,
    taskId,
    taskTitle: taskRow?.title ?? null,
    taskDescription: taskRow?.description ?? null,
    acceptance: taskRow?.acceptance ?? null,
    scopePaths,
    baseSha: runRow?.run_base ?? null,
    treeSha: runRow?.result_tree_sha ?? null,
    runState: runRow?.state ?? null,
    runError: runRow?.error ?? null,
    runSummary: runRow?.summary ?? null,
    feedbackTag,
    approvalNotes,
    adjudicationNotes,
    truthReasons,
    truthSummary,
    changedFiles,
    diffText,
    goalContext,
    sourceBlobShas: [...sourceBlobShaSet],
    rawTrajectorySegments,
  };
}

export function selectDraftHarness(
  deps: Pick<PolicyDraftDeps, 'listEnabledHarnesses' | 'getHarness'>,
  explicitHarnessId?: string,
): HarnessRevision {
  if (explicitHarnessId?.trim()) {
    const h = deps.getHarness(explicitHarnessId.trim());
    if (!h.enabled) {
      throw new CoreError(409, `Draft harness is disabled: ${h.harnessId}`, 'harness_scope');
    }
    return h;
  }
  const enabled = deps.listEnabledHarnesses()
    .filter((h) => h.enabled && (h.adapterKind === 'proposal' || h.adapterKind === 'acp'));
  if (enabled.length === 0) {
    throw new CoreError(
      422,
      'No enabled proposal/acp harness is available for AI policy drafting. Enable a local/free proposal harness or pass mode="manual".',
      'harness_scope',
    );
  }
  const ranked = [...enabled].sort((a, b) => {
    const adapterCmp = (ADAPTER_PRIORITY[a.adapterKind] ?? 9) - (ADAPTER_PRIORITY[b.adapterKind] ?? 9);
    if (adapterCmp !== 0) return adapterCmp;
    const tierCmp = (TIER_PRIORITY[a.policy.pricingTier ?? 'paid'] ?? 2) - (TIER_PRIORITY[b.policy.pricingTier ?? 'paid'] ?? 2);
    if (tierCmp !== 0) return tierCmp;
    return a.harnessId.localeCompare(b.harnessId);
  });
  return ranked[0]!;
}

export function buildPolicyDraftPrompt(params: {
  projectName: string;
  evidence: CollectedFailureEvidence;
  preferredPriority?: PolicyRulePriority;
  userNote?: string;
}): string {
  const { evidence } = params;
  const lines: string[] = [
    'You are AgentOS Core PolicyCompiler (Decision D10).',
    'Analyze the UNCLIPPED failure/rejection evidence below and compile ONE concrete, minimal, deterministic policy rule draft.',
    '',
    'CRITICAL PRIORITY ORDER (prefer highest determinism that genuinely catches the root cause):',
    '1. P1 -> kind: "hard_guard" (deterministic delivery gate at accept/apply-branch). Exact spec schemas (strict — no extra keys):',
    '   - { "kind": "hard_guard", "guardType": "forbid_path_pattern", "patterns": ["glob-or-substr"], "message"?: "..." }',
    '   - { "kind": "hard_guard", "guardType": "forbid_diff_pattern", "patterns": ["literal-or-regex"], "isRegex"?: false, "pathPatterns"?: ["README.md"], "message"?: "..." }',
    '   - { "kind": "hard_guard", "guardType": "require_diff_with_file", "triggerPatterns": ["..."], "requiredPatterns": ["..."], "message"?: "..." }',
    '   - { "kind": "hard_guard", "guardType": "forbid_protected_test_mutation", "testPatterns"?: ["test/"], "message"?: "..." }',
    '   - { "kind": "hard_guard", "guardType": "require_check_kind", "checkKinds": ["verify","build"], "message"?: "..." }',
    '2. P2 -> kind: "truth_check" (host-executed check spec appended to Tier 1 truth verification: { "kind": "truth_check", "check": <EvalCheckSpec>, "severity"?: "red"|"amber" })',
    '3. P3 -> kind: "eval_case" (regression eval case added to a suite: { "kind": "eval_case", "caseTitle": "...", "description": "...", "split"?: "development", "paths"?: [...], "checks": [<EvalCheckSpec>, ...] })',
    '4. P4 -> kind: "soft_instruction_pr" (runtime read-only appended instruction: { "kind": "soft_instruction_pr", "heading"?: "...", "instruction": "...", "targetAgentIds"?: [...] })',
    '',
    'Anti-false-causality: base your rule strictly on concrete evidence present in the raw trajectory / diff below.',
    'Return ONLY a single JSON object (no markdown commentary outside JSON) with exact keys:',
    '{ "ruleKey": "kebab-case-id", "priority": "P1"|"P2"|"P3"|"P4", "title": "...", "rationale": "...", "spec": { ... }, "estSavePerHitMicroUsd": 10000 }',
    '',
    `## Project: ${params.projectName}`,
  ];
  if (params.preferredPriority) lines.push(`Preferred priority hint: ${params.preferredPriority}`);
  if (params.userNote?.trim()) lines.push(`Operator note: ${params.userNote.trim()}`);
  if (evidence.feedbackTag) lines.push(`feedback_tag: ${evidence.feedbackTag}`);
  if (evidence.runId) lines.push(`origin_run_id: ${evidence.runId} (state=${evidence.runState ?? 'unknown'})`);
  if (evidence.taskTitle) lines.push(`task_title: ${evidence.taskTitle}`);
  if (evidence.taskDescription) lines.push(`task_description: ${evidence.taskDescription}`);
  if (evidence.acceptance) lines.push(`acceptance: ${evidence.acceptance}`);
  if (evidence.scopePaths.length > 0) lines.push(`scope_paths: ${JSON.stringify(evidence.scopePaths)}`);
  if (evidence.runError) lines.push(`run_error: ${evidence.runError}`);
  if (evidence.runSummary) lines.push(`run_summary: ${evidence.runSummary}`);
  if (evidence.goalContext) lines.push('', '## Goal / Node Context', evidence.goalContext);
  if (evidence.approvalNotes.length > 0) lines.push('', '## Approval / Rejection Notes', ...evidence.approvalNotes);
  if (evidence.adjudicationNotes.length > 0) lines.push('', '## Human Adjudications', ...evidence.adjudicationNotes);
  if (evidence.truthSummary) lines.push('', '## Truth Verdict', evidence.truthSummary);
  if (evidence.changedFiles.length > 0) {
    lines.push('', `## Changed Files (${evidence.changedFiles.length})`, evidence.changedFiles.join('\n'));
  }
  if (evidence.diffText) {
    lines.push('', '## Unified Diff', '```diff', evidence.diffText, '```');
  }
  if (evidence.rawTrajectorySegments.length > 0) {
    lines.push('', `## Raw Trajectory Events (${evidence.rawTrajectorySegments.length}, source blobs=${evidence.sourceBlobShas.length})`);
    for (const seg of evidence.rawTrajectorySegments) {
      const ref = seg.blobSha ? ` blob=${seg.blobSha}` : '';
      lines.push(`--- seq=${seg.seq} kind=${seg.kind}${ref} ---`, seg.text);
    }
  }
  return lines.join('\n');
}

export async function runAiPolicyDraft(params: {
  deps: PolicyDraftDeps;
  projectName: string;
  workspaceRoot: string;
  evidence: CollectedFailureEvidence;
  draftHarnessId?: string;
  preferredPriority?: PolicyRulePriority;
  userNote?: string;
}): Promise<AiDraftResult> {
  const { deps, evidence } = params;
  const harness = selectDraftHarness(deps, params.draftHarnessId);
  const prompt = buildPolicyDraftPrompt({
    projectName: params.projectName,
    evidence,
    preferredPriority: params.preferredPriority,
    userNote: params.userNote,
  });
  const draftPromptBlobSha = deps.blobs.putText(prompt).sha256;

  let rawText = '';
  let tokenIn: number | null = null;
  let tokenOut: number | null = null;
  let tokenSource: TokenUsageSource | null = null;
  let compileCostMicroUsd: number | null = null;

  const invokeModel = async (userPromptText: string): Promise<string> => {
    if (harness.adapterKind === 'proposal') {
      const apiKeyEnv = harness.envRefs[0];
      const apiKey = apiKeyEnv ? process.env[apiKeyEnv] : undefined;
      const model = harness.policy.model ?? 'deepseek-flash';
      const res = await callHttpLlm({
        endpoint: harness.binOrUrl,
        apiKey,
        model,
        systemPrompt: 'You are AgentOS PolicyCompiler. Output ONLY strict JSON representing one P1..P4 policy rule draft.',
        userPrompt: userPromptText,
        jsonMode: true,
        temperature: 0.1,
        stream: harness.policy.stream === true,
        timeoutMs: harness.policy.timeoutMs,
        idleTimeoutMs: harness.policy.idleTimeoutMs,
        label: 'PolicyCompiler AI Drafter',
      });
      if (res.usage) {
        tokenIn = (tokenIn ?? 0) + res.usage.tokenIn;
        tokenOut = (tokenOut ?? 0) + res.usage.tokenOut;
        tokenSource = 'provider-usage';
        compileCostMicroUsd = computeRunCostMicroUsd({ tokenIn, tokenOut, tokenSource }, harness.policy, null);
      }
      return res.text;
    }
    if (harness.adapterKind === 'acp') {
      const adapter = deps.adapters.get(harness.adapterKind);
      const recorded = deps.listCapabilities(harness.harnessId);
      const hint = isT1RequiredByHint(harness, recorded);
      const hasFenced = recorded.some((c) => c.measured && c.fsDelegate && !c.directDiskWriteBypass);
      let useT1 = false;
      let image: string | undefined;
      if (hint.required || !hasFenced) {
        useT1 = true;
        const spec = resolveHarnessContainerSpec(harness);
        image = spec.image;
        if (!deps.sandbox) {
          throw new CoreError(
            409,
            `sandbox_unavailable: ACP policy drafter '${harness.harnessId}' requires T1 Docker isolation.`,
            'sandbox_unavailable',
            'sandbox_unavailable',
          );
        }
        const health = await deps.sandbox.checkT1Health([spec.image], { fresh: true });
        if (!health.available) {
          throw new CoreError(
            409,
            `sandbox_unavailable: ACP policy drafter '${harness.harnessId}' requires T1 Docker, but Docker is unavailable.`,
            'sandbox_unavailable',
            'sandbox_unavailable',
          );
        }
        if (health.images[spec.image] === false) {
          throw new CoreError(
            409,
            `sandbox_image_missing: T1 Docker image '${spec.image}' not found for policy drafter '${harness.harnessId}'.`,
            'sandbox_image_missing',
            'sandbox_image_missing',
          );
        }
      }

      const readOnlyBridge: PermissionBridge = {
        async requestToolApproval() {
          return 'deny';
        },
        assertWriteFence() {
          throw new CoreError(403, 'PolicyCompiler AI drafter runs strictly read-only', 'file_scope');
        },
      };
      const caps: MeasuredCapabilities = {
        harnessId: harness.harnessId,
        versionId: 'policy-drafter',
        env: useT1 ? 'linux' : currentEnvPlatform(),
        measured: false,
        fsDelegate: false,
        directDiskWriteBypass: useT1,
        terminalDelegate: false,
        sessionLoad: false,
        sessionResume: false,
        measuredAt: null,
        evidenceRef: null,
      };
      const baseSha = evidence.baseSha ?? await deps.ledger.headSha(params.workspaceRoot);
      const targetTreeSha = evidence.treeSha ?? baseSha;
      const usageAcc = new UsageAccumulator();
      const out = await deps.ledger.withEphemeralTreeCheckout(
        params.workspaceRoot,
        baseSha,
        targetTreeSha,
        async (checkoutDir) => {
          const draftRunId = `policy-draft-${randomUUID().slice(0, 8)}`;
          let lease: SandboxLease | undefined;
          if (useT1 && deps.sandbox) {
            lease = await deps.sandbox.provision('T1-container', {
              runId: draftRunId,
              role: 'blind-reviewer',
              hostMirrorPath: checkoutDir,
              image,
              readOnlyWorkspace: true,
              container: harness.policy.container,
            });
          }
          try {
            return await adapter.run({
              runId: draftRunId,
              worktreePath: checkoutDir,
              instruction: userPromptText,
              agentInstructions: '',
              skills: [],
              acceptanceKind: 'evidence-review',
              allowedPaths: [],
              nativeSessionId: null,
              resumeMode: 'fresh',
              capabilities: caps,
              sandboxLease: lease,
              harnessRevision: {
                ...harness,
                policy: {
                  ...harness.policy,
                  sandboxMode: useT1 ? 'container' : 'readonly',
                  autoApproveInWorktree: false,
                  externalEffectDefault: 'deny',
                  timeoutMs: harness.policy.timeoutMs === 0
                    ? 0
                    : Math.min(harness.policy.timeoutMs ?? 180_000, 300_000),
                },
              },
              signal: new AbortController().signal,
              permissions: readOnlyBridge,
              onEvent: (ev) => {
                if (ev.kind === 'usage') usageAcc.record(ev);
              },
            });
          } finally {
            if (lease) {
              await lease.destroy().catch(() => {});
            }
          }
        },
      );
      const snap = usageAcc.snapshot(harness.policy);
      if (snap.tokenIn !== null || snap.tokenOut !== null) {
        tokenIn = (tokenIn ?? 0) + (snap.tokenIn ?? 0);
        tokenOut = (tokenOut ?? 0) + (snap.tokenOut ?? 0);
        tokenSource = snap.tokenSource ?? tokenSource;
        compileCostMicroUsd = snap.costMicroUsd !== null
          ? (compileCostMicroUsd ?? 0) + snap.costMicroUsd
          : compileCostMicroUsd;
      }
      return out.summary ?? '';
    }
    throw new CoreError(
      422,
      `Harness '${harness.harnessId}' (${harness.adapterKind}) does not support AI policy drafting; select a proposal/acp harness or use mode="manual".`,
    );
  };

  const validateCandidate = (candidateRaw: string) => {
    let parsedJson: unknown;
    try {
      parsedJson = parseJsonPayload(stripThinkingBlocks(candidateRaw));
    } catch (err) {
      return { ok: false as const, stage: 'json', error: err instanceof Error ? err.message : String(err) };
    }
    const zodRes = AiDraftResponseSchema.safeParse(parsedJson);
    if (!zodRes.success) {
      const issue = zodRes.error.issues.slice(0, 4).map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; ');
      return { ok: false as const, stage: 'envelope', error: issue };
    }
    const data = zodRes.data;
    try {
      const spec = validatePolicyRuleSpec(data.priority, data.spec);
      return { ok: true as const, data, spec };
    } catch (err) {
      return { ok: false as const, stage: 'spec', error: err instanceof Error ? err.message : String(err) };
    }
  };

  try {
    rawText = await invokeModel(prompt);
  } catch (err) {
    if (err instanceof BlobIntegrityError || err instanceof CoreError) throw err;
    throw new PolicyDraftValidationError(
      `PolicyCompiler AI draft call failed (prompt blob ${draftPromptBlobSha.slice(0, 12)}): ${sanitizeErrorForAgent(err instanceof Error ? err.message : String(err), 300)}`,
      draftPromptBlobSha,
      null,
      harness.harnessId,
    );
  }

  let draftResponseBlobSha = deps.blobs.putText(rawText).sha256;
  let validated = validateCandidate(rawText);

  // One-shot schema repair retry when the model emits near-valid JSON with wrong field names.
  if (!validated.ok) {
    const repairPrompt = [
      'Your previous JSON policy draft failed strict schema validation:',
      `Error (${validated.stage}): ${validated.error}`,
      '',
      'Fix ONLY the JSON fields to match the exact strict schema (no extra keys).',
      'For P1 hard_guard forbid_diff_pattern use: { "kind": "hard_guard", "guardType": "forbid_diff_pattern", "patterns": ["..."], "isRegex"?: false, "pathPatterns"?: ["..."], "message"?: "..." }.',
      'For P1 hard_guard forbid_path_pattern use: { "kind": "hard_guard", "guardType": "forbid_path_pattern", "patterns": ["..."], "message"?: "..." }.',
      'Return ONLY the corrected single JSON object: { "ruleKey", "priority", "title", "rationale", "spec", "estSavePerHitMicroUsd" }.',
      '',
      'Previous output:',
      rawText.slice(0, 4000),
    ].join('\n');
    try {
      const retryRaw = await invokeModel(repairPrompt);
      const retryBlobSha = deps.blobs.putText(retryRaw).sha256;
      const retryValidated = validateCandidate(retryRaw);
      rawText = retryRaw;
      draftResponseBlobSha = retryBlobSha;
      validated = retryValidated;
    } catch {
      // Keep original response & validation error when repair call fails.
    }
  }

  if (!validated.ok) {
    throw new PolicyDraftValidationError(
      `PolicyCompiler AI draft failed ${validated.stage} validation (prompt blob ${draftPromptBlobSha.slice(0, 12)}, response blob ${draftResponseBlobSha.slice(0, 12)}): ${validated.error}`,
      draftPromptBlobSha,
      draftResponseBlobSha,
      harness.harnessId,
    );
  }

  const { data, spec } = validated;
  const ruleKey = normalizeRuleKey(data.ruleKey);
  return {
    ruleKey,
    priority: data.priority,
    kind: PRIORITY_TO_KIND[data.priority],
    title: data.title,
    rationale: data.rationale,
    spec,
    estSavePerHitMicroUsd: data.estSavePerHitMicroUsd ?? null,
    sourceBlobShas: evidence.sourceBlobShas,
    draftHarnessId: harness.harnessId,
    draftPromptBlobSha,
    draftResponseBlobSha,
    compileCostMicroUsd,
    tokenIn,
    tokenOut,
    tokenSource,
  };
}
