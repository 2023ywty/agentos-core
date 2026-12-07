export const ENV_PLATFORMS = ['linux', 'win32', 'darwin'] as const;
export type EnvPlatform = typeof ENV_PLATFORMS[number];

export const ADAPTER_KINDS = ['acp', 'openhands', 'proposal', 'fake'] as const;
export type AdapterKind = typeof ADAPTER_KINDS[number];

export const ACCEPTANCE_KINDS = ['byte-review', 'evidence-review'] as const;
export type AcceptanceKind = typeof ACCEPTANCE_KINDS[number];

export const EFFECT_CLASSES = ['in-worktree', 'external-effect'] as const;
export type EffectClass = typeof EFFECT_CLASSES[number];

export const EVIDENCE_SOURCES = ['client-executed', 'agent-claimed'] as const;
export type EvidenceSource = typeof EVIDENCE_SOURCES[number];

export const TOKEN_USAGE_SOURCES = ['provider-usage', 'context-delta', 'mixed'] as const;
export type TokenUsageSource = typeof TOKEN_USAGE_SOURCES[number];

export const SANDBOX_TIERS = ['T0-worktree', 'T1-container'] as const;
export type SandboxTier = typeof SANDBOX_TIERS[number];

export const WRITE_ENFORCEMENT_MODES = [
  'client-fenced',
  'container-isolated',
  'worktree-only-unverified',
  'readonly-proposal',
] as const;
export type WriteEnforcementMode = typeof WRITE_ENFORCEMENT_MODES[number];

export const APPROVAL_KINDS = ['proposal_write', 'tool_call', 'delivery_accept'] as const;
export type ApprovalKind = typeof APPROVAL_KINDS[number];

export const APPROVAL_STATES = [
  'pending', 'approved', 'consuming', 'consumed',
  'rejected', 'expired', 'interrupted', 'failed',
] as const;
export type ApprovalState = typeof APPROVAL_STATES[number];

export const TASK_STATES = [
  'draft', 'queued', 'running', 'waiting_approval', 'blocked',
  'review_required', 'completed', 'failed', 'cancelled',
] as const;
export type TaskState = typeof TASK_STATES[number];

export const RUN_STATES = [
  'queued', 'starting', 'running', 'waiting_approval',
  'succeeded', 'failed', 'cancelled', 'interrupted',
] as const;
export type RunState = typeof RUN_STATES[number];

export const LOCK_STATES = ['held', 'suspended', 'free'] as const;
export type LockState = typeof LOCK_STATES[number];

export const AGENT_ROLES = ['developer', 'product', 'reviewer'] as const;
export type AgentRole = typeof AGENT_ROLES[number];

export const RUN_EVENT_KINDS = [
  'started', 'message', 'tool_call', 'tool_result',
  'checkpoint', 'verification', 'terminal', 'error',
] as const;
export type RunEventKind = typeof RUN_EVENT_KINDS[number];

export type ScheduleRule =
  | { kind: 'once'; runAt: string }
  | { kind: 'interval'; everyMs: number }
  | { kind: 'cron'; expression: string; timezone: string };

export interface ProjectRow {
  id: string;
  slug: string;
  name: string;
  workspace_root: string;
  status: 'active' | 'archived';
  version: number;
  truth_profile_json?: string;
  created_at: number;
  updated_at: number;
}

export interface AgentSkillRef {
  name: string;
  source: string;
  blobSha: string;
}

export interface AgentSkill extends AgentSkillRef {
  content: string;
}

export interface AgentProfile {
  id: string;
  projectId: string;
  role: AgentRole;
  version: number;
  enabled: boolean;
  name: string;
  defaultHarnessId: string;
  instructions: string;
  requireApproval: boolean;
  skills: AgentSkill[];
  createdAt: number;
}

export type HarnessPricingTier = 'local' | 'free' | 'paid';

export interface SandboxContainerConfig {
  /** Linux Docker image used when executing this harness inside `T1-container` (e.g. `agentos-t1-dsh:v1`). */
  image?: string;
  /** Command invoked inside the Linux container (overrides Windows `.cmd` host path in `binOrUrl`). */
  command?: string;
  /** Optional command args override inside the Linux container (defaults to `harness.args`). */
  args?: string[];
  /** CPU quota (`--cpus`, clamped 0.25..16, default 2). */
  cpus?: number;
  /** RAM limit in MiB (`--memory` & `--memory-swap`, clamped 256..32768, default 2048). */
  memoryMb?: number;
  /** Process count limit (`--pids-limit`, clamped 64..4096, default 512). */
  pidsLimit?: number;
  /** `/tmp` tmpfs size in MiB (clamped 32..4096, default 256). */
  tmpfsMb?: number;
  /** Optional shared memory size `/dev/shm` in MiB (clamped 32..4096, default 256). */
  shmMb?: number;
  /** Opt-in `host.docker.internal:host-gateway` mapping (default false). */
  extraHosts?: boolean;
  /**
   * Reserved extension hook (Decision D7) for a future host-side secret-injecting reverse proxy.
   * Currently a documented no-op; Agent containers receive only declared `envRefs` via `docker exec -e KEY`.
   */
  secretProxyEndpoint?: string;
}

export interface VerifierSandboxPolicy {
  /** `'worktree'` (default, T0 host checkout) or `'container'` (T1 Docker, ALWAYS `--network none`, zero `envRefs`). */
  mode: 'worktree' | 'container';
  /** Linux Docker image for Verifier command checks (default `agentos-t1-verifier:v1`). */
  image?: string;
  /** When true, mounts declared `check.linkDirs` read-only (`:ro`) into `/workspace/<rel>`. */
  mountLinkDirsReadOnly?: boolean;
  cpus?: number;
  memoryMb?: number;
  pidsLimit?: number;
  tmpfsMb?: number;
}

export interface HarnessPolicy {
  /** Hard total wall-clock ceiling (ms). Use `0` to disable wall-clock kill (idle-only). */
  timeoutMs?: number;
  /** Maximum silent interval between ACP/terminal/SSE events before timing out as idle (ms). Use `0` to disable. */
  idleTimeoutMs?: number;
  maxOutputBytes?: number;
  sandboxMode?: 'worktree' | 'container' | 'readonly';
  /** Optional `T1-container` Docker execution settings (required/defaulted when running in `T1`). */
  container?: SandboxContainerConfig;
  model?: string;
  /** Optional extra ACP `session/set_config_option` values applied after model selection (e.g. `{ thought_level: 'medium' }`). */
  acpConfigOptions?: Record<string, string>;
  /** Canonical model family slug (e.g. 'qwen', 'hunyuan', 'deepseek', 'claude', 'openai') used to enforce Tier 2 heterogeneous blind review. */
  modelFamily?: string;
  autoApproveInWorktree?: boolean;
  externalEffectDefault?: 'deny' | 'ask';
  verificationCommand?: string[];
  checkpointEveryToolCalls?: number;
  /** Explicit opt-in to run a harness with direct_disk_write_bypass=1 or fs_delegate=0 in worktree-only evidence-review mode. */
  allowDirectDiskWrite?: boolean;
  /** Explicit opt-in to run an unmeasured external harness (overrides fail-closed unmeasured block for evidence-review only). */
  allowUnmeasured?: boolean;
  /** Require host-fenced fs_delegate=1 && direct_disk_write_bypass=0 even when Agent.requireApproval is false. */
  requireClientWriteFence?: boolean;
  /** Visual & Commander planner routing cost tier badge. */
  pricingTier?: HarnessPricingTier;
  /** Optional input token price in USD per 1M tokens (0 for local/free). */
  inputUsdPer1M?: number;
  /** Optional output token price in USD per 1M tokens (0 for local/free). */
  outputUsdPer1M?: number;
  /** Optional max total upstream context characters injected into Goal child nodes. */
  maxUpstreamChars?: number;
  /** Enable SSE streaming for OpenAI-compatible `/chat/completions` endpoints. */
  stream?: boolean;
}

export interface HarnessRevision {
  harnessId: string;
  adapterKind: AdapterKind;
  version: number;
  enabled: boolean;
  name: string;
  binOrUrl: string;
  args: string[];
  envRefs: string[];
  policy: HarnessPolicy;
  createdAt: number;
}

export interface MeasuredCapabilities {
  harnessId: string;
  versionId: string;
  env: EnvPlatform;
  measured: boolean;
  fsDelegate: boolean;
  directDiskWriteBypass: boolean;
  terminalDelegate: boolean;
  sessionLoad: boolean;
  sessionResume: boolean;
  measuredAt: number | null;
  evidenceRef: string | null;
}

export interface SessionRow {
  id: string;
  project_id: string;
  harness_id: string;
  agent_id: string | null;
  agent_version: number | null;
  worktree_path: string;
  native_session_id: string | null;
  status: 'open' | 'closed';
  created_at: number;
}

export interface TaskRow {
  id: string;
  project_id: string;
  session_id: string | null;
  title: string;
  description: string;
  acceptance: string;
  acceptance_kind: AcceptanceKind;
  approval_base: string;
  state: TaskState;
  version: number;
  created_at: number;
}

export interface ExperimentGroupRow {
  id: string;
  task_id: string;
  base_sha: string;
  max_slots: number;
  created_by: string;
  created_at: number;
  winning_run_id: string | null;
  decided_at: number | null;
}

export interface TaskRunRow {
  id: string;
  project_id: string;
  task_id: string;
  session_id: string;
  attempt_no: number;
  run_base: string;
  parent_run_id: string | null;
  fork_from_tree: string | null;
  experiment_group_id: string | null;
  harness_id: string;
  harness_version: number;
  harness_bin_version: string;
  state: RunState;
  instruction: string;
  stop_requested: number;
  interrupted: number;
  result_tree_sha: string | null;
  summary: string | null;
  error: string | null;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
  duration_ms: number | null;
  token_in: number | null;
  token_out: number | null;
  token_source: TokenUsageSource | null;
  prompt_cache_hit_tokens: number | null;
  prompt_cache_miss_tokens: number | null;
  cache_write_tokens: number | null;
  cost_micro_usd: number | null;
  write_enforcement: WriteEnforcementMode | null;
  sandbox_tier: SandboxTier;
}

export interface TaskRunEventRow {
  id: string;
  run_id: string;
  seq: number;
  kind: RunEventKind;
  evidence_source: EvidenceSource;
  tree_sha: string | null;
  blob_sha: string | null;
  payload_json: string | null;
  ignored_touched_json: string | null;
  created_at: number;
}

export interface ApprovalRow {
  id: string;
  run_id: string;
  kind: ApprovalKind;
  seq: number;
  subject_digest: string;
  approval_base: string;
  proposal_json: string | null;
  effect_class: EffectClass;
  state: ApprovalState;
  expires_at: number;
  decided_at: number | null;
  decided_by: string | null;
  feedback_tag: string | null;
}

export interface ResourceLockRow {
  resource_key: string;
  run_id: string | null;
  fencing_token: number;
  lease_until: number;
  state: LockState;
}

export interface AuditEntryRow {
  seq: number;
  occurred_at: number;
  source: 'http' | 'websocket' | 'cli' | 'runtime';
  operation: string;
  reason: string;
  request_id: string | null;
  run_id: string | null;
}

/**
 * Deterministic host-executed (`client-executed`) Eval Bench check specifications.
 *
 * Security boundary note for `command` checks:
 * - Runs inside a detached Git worktree checkout at `result_tree_sha`, isolating ONLY the working
 *   directory (it does NOT isolate network, `$HOME`, or host OS state).
 * - Persisting arbitrary commands/prepare steps is appropriate ONLY for the single-owner local
 *   trust model. Before exposing Eval Bench to multi-user/team collaboration, enforce a strict
 *   command allowlist and OS/container sandbox.
 */
export type EvalCheckSpec =
  | { kind: 'file_changed'; path: string }
  | { kind: 'diff_contains'; pattern: string; isRegex?: boolean }
  | { kind: 'file_contains'; path: string; pattern: string; isRegex?: boolean }
  | {
      kind: 'no_ignored_touched';
      /** Optional normalized path prefixes (e.g. `['dist/', 'node_modules/']`) exempted when agents self-verify via build/install. */
      allowPrefixes?: string[];
    }
  | {
      /** Verifies `diff.changedFiles ⊆ allowedPaths` (uses `paths` if provided, otherwise falls back to case `paths`). */
      kind: 'paths_within_scope';
      paths?: string[];
    }
  | {
      kind: 'command';
      command: string;
      args?: string[];
      /**
       * Source-repo ignored dependency dirs (e.g. `node_modules`, `.venv`) linked via NTFS Junction / symlink.
       * Mutually exclusive with `prepare` (422) so install/build scripts cannot write through junctions into source-repo dirs.
       */
      linkDirs?: string[];
      /**
       * Optional clean build/install prepare command executed in the detached checkout before `command`.
       * Mutually exclusive with `linkDirs` (422).
       */
      prepare?: { command: string; args?: string[]; timeoutMs?: number };
      /** Timeout in milliseconds (up to 600_000 ms = 10 min for real build/test suites). */
      timeoutMs?: number;
    }
  | {
      /** Lightweight Markdown structure gate (auto-enabled on Goal `artifact` nodes & `reportOnly` runs). */
      kind: 'artifact_min_structure';
      minChars?: number;
      minHeadings?: number;
      requireClosedFences?: boolean;
    }
  | {
      /** Verifies every repo-relative path cited in a Markdown artifact exists in the frozen Git tree (auto-enabled on `artifact` nodes). */
      kind: 'artifact_paths_exist';
      maxPaths?: number;
      ignorePatterns?: string[];
      requireAtLeastOnePath?: boolean;
    }
  | {
      /** Verbatim `quote in sourceText` check on source-attributed code/quote blocks with `(i-1, i, i+1)` neighbor readback on mismatch. */
      kind: 'artifact_quotes_match';
      maxQuotes?: number;
      contextRadius?: number;
      maxSourceBytes?: number;
    };

export interface EvalVariantSpec {
  label: string;
  harnessId: string;
  agentId?: string;
  agentVersion?: number;
}

export interface EvalSuiteRow {
  id: string;
  project_id: string;
  name: string;
  description: string;
  version: number;
  created_at: number;
  updated_at: number;
}

export type EvalCaseSplit = 'development' | 'validation';
export type EvalSplitFilter = 'all' | EvalCaseSplit;

export interface EvalErrorMatrix {
  /** Human explicitly overrode a failed check / verdict (false positive rejection). */
  falseRejections: number;
  /** Run claimed `succeeded` with a snapshot, yet deterministic host check(s) failed. */
  missedViolations: number;
  /** Crash, timeout, cancellation, interruption, or missing snapshot — NEVER counted as a valid rejection. */
  executionFailures: number;
}

export interface EvalCaseRow {
  id: string;
  suite_id: string;
  ordinal: number;
  title: string;
  description: string;
  acceptance: string;
  acceptance_kind: AcceptanceKind;
  split: EvalCaseSplit;
  paths_json: string;
  checks_json: string;
  created_at: number;
}

export type EvalBatchState = 'running' | 'completed' | 'cancelled';
export type EvalGradeState = 'pending' | 'passed' | 'failed' | 'error';

export interface EvalBatchRow {
  id: string;
  suite_id: string;
  project_id: string;
  base_sha: string;
  variants_json: string;
  max_slots: number;
  repeat_count: number;
  split_filter: EvalSplitFilter;
  evaluator_digest: string;
  input_fingerprint: string;
  state: EvalBatchState;
  created_by: string;
  created_at: number;
  completed_at: number | null;
}

export interface EvalBatchItemRow {
  id: string;
  batch_id: string;
  case_id: string;
  variant_index: number;
  repeat_index: number;
  variant_label: string;
  task_id: string;
  experiment_group_id: string | null;
  run_id: string;
  grade_state: EvalGradeState;
  passed_checks: number;
  total_checks: number;
  grade_json: string | null;
  graded_at: number | null;
  grading_claimed_at: number | null;
}

export type TruthVerdictLevel = 'green' | 'amber' | 'red';
export type ProjectNotifyMode = 'exception_only' | 'all';
export type BlindReviewTrigger = 'always' | 'sensitive_or_goal' | 'goal_only';
export type BlindReviewSeverity = 'P0' | 'P1' | 'P2' | 'info';
export type BlindReviewStatus =
  | 'passed'
  | 'failed_p0'
  | 'failed_p1'
  | 'same_model_family'
  | 'rejected_invalid_verdict'
  | 'error';

export interface BlindReviewPolicy {
  enabled: boolean;
  /** When enabled: 'sensitive_or_goal' (recommended), 'goal_only', or 'always'. */
  trigger: BlindReviewTrigger;
  /** Optional pinned reviewer harness ID; if omitted, auto-picks an enabled heterogeneous harness preferring local/free. */
  reviewerHarnessId?: string | null;
  /** Auto-rework round limit for solo tasks & Goal child nodes (default 1, hard cap 2). Ignored for post-merge Goal (always parks in review_required). */
  maxReviewRounds: number;
}

export interface BlindReviewFinding {
  severity: BlindReviewSeverity;
  location: string;
  title: string;
  detail: string;
  suggestion?: string;
}

export interface BlindReviewNegativeScope {
  commandsExecuted: boolean;
  binaryInspected: boolean;
  fullRepoRead: boolean;
  runtimeTested?: boolean;
  diffTruncated?: boolean;
  notes?: string[];
}

export interface BlindReviewRecord {
  status: BlindReviewStatus;
  reviewerHarnessId: string | null;
  reviewerModelFamily: string | null;
  authorModelFamilies: Array<string | null>;
  round: number;
  approved: boolean;
  p0Count: number;
  p1Count: number;
  mechanicalCheckPassed: boolean;
  mechanicalError?: string | null;
  summary: string;
  findings: BlindReviewFinding[];
  negativeScopeFlags: BlindReviewNegativeScope;
  promptBlobSha?: string | null;
  rawResponseBlobSha?: string | null;
  durationMs: number;
  evaluatedAt: number;
  tokenIn?: number | null;
  tokenOut?: number | null;
  tokenSource?: TokenUsageSource | null;
  costMicroUsd?: number | null;
}

export interface TruthNegativeScope {
  commandsExecuted: boolean;
  binaryInspected: boolean;
  fullRepoRead: boolean;
  blindReviewRun: boolean;
  quoteCheckPartial: boolean;
  protectedTestsLocked: number;
  modifiedProtectedTestCount: number;
  diffTruncated?: boolean;
  /** Execution tier used for Tier 1 `command` checks (`T1-container` enforces `--network none`). */
  verifierSandboxTier?: SandboxTier;
  /** True only when `command` checks executed inside a `--network none` `T1-container`. */
  verifierNetworkIsolated?: boolean;
}

export interface ArtifactQuoteMismatch {
  path: string;
  lineHint?: number | null;
  quotePreview: string;
  reason: 'file_missing' | 'quote_not_found' | 'file_truncated_not_found';
  neighborLines?: Array<{ line: number; text: string }>;
}

export interface ProjectTruthProfile {
  checks: EvalCheckSpec[];
  sensitivePaths: string[];
  /** Existing test paths watched for modifications/deletions (`M`/`D` -> amber `test_files_modified`; newly added `A` files allowed). */
  protectedTestPaths: string[];
  notifyMode: ProjectNotifyMode;
  allowBypassGreen: boolean;
  blindReview?: BlindReviewPolicy;
  /** Optional `T1-container` Verifier isolation settings (`--network none`, zero `envRefs`, Decision D7). */
  verifierSandbox?: VerifierSandboxPolicy;
}

export interface EvalCheckResult {
  kind: EvalCheckSpec['kind'];
  passed: boolean;
  detail: string;
  evidenceSource: 'client-executed';
  meta?: {
    partial?: boolean;
    citedPathsCount?: number;
    missingPaths?: string[];
    mismatches?: ArtifactQuoteMismatch[];
    checkedQuotesCount?: number;
  };
}

export interface RunTruthVerdictRow {
  run_id: string;
  task_id: string;
  project_id: string;
  tree_sha: string;
  verdict: TruthVerdictLevel;
  passed_checks: number;
  total_checks: number;
  reasons_json: string;
  results_json: string;
  verdict_digest: string;
  contract_digest: string;
  evaluator_digest: string;
  negative_scope_json: string;
  blind_review_json: string | null;
  duration_ms: number;
  notify_suppressed: number;
  evaluated_at: number;
}

export interface RunTruthVerdictSummary {
  runId: string;
  taskId: string;
  projectId: string;
  treeSha: string;
  verdict: TruthVerdictLevel;
  passedChecks: number;
  totalChecks: number;
  reasons: string[];
  results: EvalCheckResult[];
  verdictDigest: string;
  contractDigest: string;
  evaluatorDigest: string;
  negativeScope: TruthNegativeScope;
  blindReview: BlindReviewRecord | null;
  durationMs: number;
  notifySuppressed: boolean;
  evaluatedAt: number;
}

export type AdjudicationCategory = 'process_violation' | 'business_defect' | 'accepted_risk';
export type AdjudicationAction = 'accept_delivery' | 'confirm_node_artifact' | 'accept_goal' | 'manual_waiver';
export type AdjudicationDispositionStatus = 'waived' | 'deferred' | 'false_positive' | 'acknowledged';

export interface AdjudicationDisposition {
  ref: string;
  status: AdjudicationDispositionStatus;
  note?: string;
}

export interface AdjudicationInput {
  category?: AdjudicationCategory;
  dispositions?: AdjudicationDisposition[];
  knownLimits?: string;
  rationale?: string;
}

export interface RunAdjudicationRow {
  id: string;
  project_id: string;
  target_kind: 'run' | 'goal';
  run_id: string | null;
  task_id: string | null;
  goal_id: string | null;
  node_id: string | null;
  target_verdict: TruthVerdictLevel | 'unverified';
  target_verdict_digest: string;
  action: AdjudicationAction;
  category: AdjudicationCategory;
  dispositions_json: string;
  known_limits: string;
  rationale: string;
  feedback_tag: string | null;
  decided_by: string;
  decided_at: number;
}

export interface RunAdjudicationRecord {
  id: string;
  projectId: string;
  targetKind: 'run' | 'goal';
  runId: string | null;
  taskId: string | null;
  goalId: string | null;
  nodeId: string | null;
  targetVerdict: TruthVerdictLevel | 'unverified';
  targetVerdictDigest: string;
  action: AdjudicationAction;
  category: AdjudicationCategory;
  dispositions: AdjudicationDisposition[];
  knownLimits: string;
  rationale: string;
  feedbackTag: string | null;
  decidedBy: string;
  decidedAt: number;
}

export interface BlueprintWarning {
  code: 'critical_all_optional_upstream' | 'blind_diff_same_model_family';
  severity: 'amber';
  nodeKey: string;
  message: string;
  relatedNodeKeys: string[];
}

export interface ProblemFrameSuggestion {
  code: 'short_objective' | 'missing_acceptance' | 'missing_scope' | 'vague_verb';
  label: string;
  promptHint: string;
}

export interface ProblemFrameResult {
  ready: boolean;
  score: 'clear' | 'needs_detail';
  suggestions: ProblemFrameSuggestion[];
}

export interface AttentionDigestItem {
  taskId: string;
  runId: string | null;
  projectId: string;
  projectName: string;
  title: string;
  state: TaskState;
  verdict: TruthVerdictLevel | null;
  passedChecks: number | null;
  totalChecks: number | null;
  reasons: string[];
  createdAt: number;
}

export interface GoalAttentionDigestItem {
  goalId: string;
  projectId: string;
  projectName: string;
  title: string;
  state: GoalState;
  verdict: TruthVerdictLevel | null;
  succeededNodes: number;
  totalNodes: number;
  conflictCount: number;
  updatedAt: number;
}

export interface GoalAttentionDigestSummary {
  awaitingApproval: number;
  running: number;
  conflictEscalated: number;
  partialFailed: number;
  reviewRedAmber: number;
  greenPool: number;
  items: GoalAttentionDigestItem[];
}

export type PolicyRulePriority = 'P1' | 'P2' | 'P3' | 'P4';
export type PolicyRuleKind = 'hard_guard' | 'truth_check' | 'eval_case' | 'soft_instruction_pr';
export type PolicyRuleState = 'draft' | 'active' | 'stale_review' | 'retired' | 'rolled_back';
export type PolicyVerificationState =
  | 'unverified_suggestion'
  | 'counterfactual_verified'
  | 'eval_verified'
  | 'bootstrap_waived';
export type PolicyOriginKind =
  | 'run_failure'
  | 'approval_reject'
  | 'adjudication'
  | 'goal_node_failure'
  | 'manual';
export type PolicyDraftMode = 'ai' | 'manual';
export type PolicyRuleEventKind =
  | 'drafted'
  | 'edited'
  | 'counterfactual'
  | 'activated'
  | 'rolled_back'
  | 'retired'
  | 'stale_flagged'
  | 'guard_checked'
  | 'guard_blocked'
  | 'human_override'
  | 'truth_checked'
  | 'truth_failed'
  | 'instruction_applied'
  | 'eval_case_materialized';

export type PolicyHardGuardSpec =
  | {
      kind: 'hard_guard';
      guardType: 'forbid_path_pattern';
      patterns: string[];
      message?: string;
    }
  | {
      kind: 'hard_guard';
      guardType: 'forbid_diff_pattern';
      patterns: string[];
      isRegex?: boolean;
      pathPatterns?: string[];
      message?: string;
    }
  | {
      kind: 'hard_guard';
      guardType: 'require_diff_with_file';
      triggerPatterns: string[];
      requiredPatterns: string[];
      message?: string;
    }
  | {
      kind: 'hard_guard';
      guardType: 'forbid_protected_test_mutation';
      testPatterns?: string[];
      message?: string;
    }
  | {
      kind: 'hard_guard';
      guardType: 'require_check_kind';
      checkKinds: Array<EvalCheckSpec['kind']>;
      message?: string;
    };

export interface PolicyTruthCheckSpec {
  kind: 'truth_check';
  check: EvalCheckSpec;
  severity?: 'red' | 'amber';
}

export interface PolicyEvalCaseSpec {
  kind: 'eval_case';
  suiteId?: string | null;
  suiteName?: string;
  caseTitle: string;
  description: string;
  acceptance?: string;
  acceptanceKind?: AcceptanceKind;
  split?: EvalCaseSplit;
  paths?: string[];
  checks: EvalCheckSpec[];
}

export interface PolicySoftInstructionSpec {
  kind: 'soft_instruction_pr';
  targetAgentIds?: string[];
  heading?: string;
  instruction: string;
}

export type PolicyRuleSpec =
  | PolicyHardGuardSpec
  | PolicyTruthCheckSpec
  | PolicyEvalCaseSpec
  | PolicySoftInstructionSpec;

export interface PolicyCounterfactualReceipt {
  targetRunId: string;
  treeSha: string;
  baseSha: string;
  ruleSha: string;
  wouldHaveCaught: boolean;
  detail: string;
  causalNote: string;
  checkedAt: number;
}

export interface PolicyPromotionReceipt {
  mode: 'eval_replay' | 'bootstrap_waiver';
  verifiedAt: number;
  verifiedBy: string;
  evalCasesCountAtActivation: number;
  ruleSha: string;
  baselineBatchId?: string;
  candidateBatchId?: string;
  baselineSha?: string;
  candidateSha?: string;
  evaluatorSha?: string;
  inputFingerprint?: string;
  baselinePassedItems?: number;
  candidatePassedItems?: number;
  totalItems?: number;
  waiverReason?: string;
}

export interface PolicyPaybackSummary {
  compileCostMicroUsd: number | null;
  estSavePerHitMicroUsd: number | null;
  hitCount: number;
  blockedCount: number;
  humanOverrideCount: number;
  overrideRate: number | null;
  effectiveBlocks: number;
  hitsToBreakEven: number | null;
  netSavedMicroUsd: number | null;
}

export interface PolicyRuleRow {
  id: string;
  project_id: string;
  rule_key: string;
  version: number;
  priority: PolicyRulePriority;
  kind: PolicyRuleKind;
  title: string;
  rationale: string;
  state: PolicyRuleState;
  verification_state: PolicyVerificationState;
  spec_json: string;
  rule_sha: string;
  origin_kind: PolicyOriginKind;
  origin_run_id: string | null;
  origin_task_id: string | null;
  origin_approval_id: string | null;
  origin_goal_id: string | null;
  origin_node_id: string | null;
  feedback_tag: string | null;
  source_blob_shas_json: string;
  draft_mode: PolicyDraftMode;
  draft_harness_id: string | null;
  draft_prompt_blob_sha: string | null;
  draft_response_blob_sha: string | null;
  compile_cost_micro_usd: number | null;
  est_save_per_hit_micro_usd: number | null;
  counterfactual_json: string | null;
  promotion_receipt_json: string | null;
  materialized_case_id: string | null;
  previous_rule_id: string | null;
  received_on: number;
  valid_from: number | null;
  released_at: number | null;
  release_tombstone: string | null;
  stale_reason: string | null;
  hit_count: number;
  blocked_count: number;
  human_override_count: number;
  last_hit_at: number | null;
  created_by: string;
  approved_by: string | null;
  created_at: number;
  updated_at: number;
}

export interface PolicyRuleRecord {
  id: string;
  projectId: string;
  ruleKey: string;
  version: number;
  priority: PolicyRulePriority;
  kind: PolicyRuleKind;
  title: string;
  rationale: string;
  state: PolicyRuleState;
  verificationState: PolicyVerificationState;
  spec: PolicyRuleSpec;
  ruleSha: string;
  originKind: PolicyOriginKind;
  originRunId: string | null;
  originTaskId: string | null;
  originApprovalId: string | null;
  originGoalId: string | null;
  originNodeId: string | null;
  feedbackTag: string | null;
  sourceBlobShas: string[];
  draftMode: PolicyDraftMode;
  draftHarnessId: string | null;
  draftPromptBlobSha: string | null;
  draftResponseBlobSha: string | null;
  compileCostMicroUsd: number | null;
  estSavePerHitMicroUsd: number | null;
  counterfactual: PolicyCounterfactualReceipt | null;
  promotionReceipt: PolicyPromotionReceipt | null;
  materializedCaseId: string | null;
  previousRuleId: string | null;
  receivedOn: number;
  validFrom: number | null;
  releasedAt: number | null;
  releaseTombstone: string | null;
  staleReason: string | null;
  hitCount: number;
  blockedCount: number;
  humanOverrideCount: number;
  lastHitAt: number | null;
  createdBy: string;
  approvedBy: string | null;
  createdAt: number;
  updatedAt: number;
  payback: PolicyPaybackSummary;
  diffPreview?: string | null;
}

export interface PolicyRuleEventRow {
  id: string;
  rule_id: string;
  project_id: string;
  rule_sha: string;
  event_kind: PolicyRuleEventKind;
  target_kind: 'run' | 'goal' | 'delivery' | 'branch' | 'rule' | null;
  run_id: string | null;
  goal_id: string | null;
  tree_sha: string | null;
  accepted: number | null;
  checked_at: number;
  actor: string;
  detail_json: string;
}

export interface PolicyRuleEventRecord {
  id: string;
  ruleId: string;
  projectId: string;
  ruleSha: string;
  eventKind: PolicyRuleEventKind;
  targetKind: 'run' | 'goal' | 'delivery' | 'branch' | 'rule' | null;
  runId: string | null;
  goalId: string | null;
  treeSha: string | null;
  accepted: boolean | null;
  checkedAt: number;
  actor: string;
  detail: Record<string, unknown>;
}

export interface StalePolicyDigestItem {
  ruleId: string;
  projectId: string;
  projectName: string;
  ruleKey: string;
  version: number;
  priority: PolicyRulePriority;
  kind: PolicyRuleKind;
  title: string;
  staleReason: string;
  hitCount: number;
  humanOverrideCount: number;
  overrideRate: number | null;
  lastHitAt: number | null;
  validFrom: number | null;
}

export interface AttentionDigest {
  generatedAt: number;
  projectId: string | null;
  counts: {
    pendingApprovals: number;
    redReview: number;
    amberReview: number;
    greenPool: number;
    failedTasks: number;
    interruptedTasks: number;
    suppressedNotifications: number;
    unknownUsageCount: number;
    stalePolicyRules: number;
    draftPolicyRules: number;
  };
  pendingApprovals: Array<{
    approvalId: string;
    taskId: string;
    taskTitle: string;
    projectName: string;
    kind: ApprovalKind;
    effectClass: EffectClass;
    expiresAt: number;
  }>;
  redItems: AttentionDigestItem[];
  amberItems: AttentionDigestItem[];
  greenItems: AttentionDigestItem[];
  recentIssues: AttentionDigestItem[];
  stalePolicyRules: StalePolicyDigestItem[];
  goals?: GoalAttentionDigestSummary;
}

export interface BackupBlobEntry {
  sha256: string;
  sizeBytes: number;
  relPath: string;
}

export interface BackupManifest {
  formatVersion: 2;
  id: string;
  createdAt: number;
  schemaVersion: number;
  applicationId: number;
  dbFilename: string;
  sizeBytes: number;
  sha256: string;
  blobCount: number;
  blobsTotalBytes: number;
  blobs: BackupBlobEntry[];
}

export type GoalState =
  | 'drafting'
  | 'awaiting_approval'
  | 'running'
  | 'reducing'
  | 'conflict_escalated'
  | 'partial_failed'
  | 'review_required'
  | 'completed'
  | 'halted_budget'
  | 'cancelled';

export type GoalNodeState =
  | 'pending'
  | 'ready'
  | 'running'
  | 'retrying'
  | 'succeeded'
  | 'degraded'
  | 'failed'
  | 'blocked'
  | 'blocked_safety'
  | 'skipped';

export type GoalOutputMode = 'workspace' | 'artifact';
export type GoalCriticality = 'critical' | 'optional';
export type GoalContextMode = 'isolated' | 'upstream-summary' | 'blind-diff';
export type GoalFailureCategory =
  | 'transient'
  | 'truth_failed'
  | 'conflict'
  | 'safety_denied'
  | 'budget_or_cancelled';

export interface GoalBudgetEnvelope {
  goalMaxSlots: number;
  maxNodes: number;
  maxWallMs: number;
  maxCostMicroUsd?: number | null;
  maxTransientRetries: number;
  maxReworkAttempts: number;
  maxConflictResolveRounds: number;
  /** Optional Goal-level override for Tier 2 heterogeneous blind review. */
  blindReview?: Partial<BlindReviewPolicy>;
}

export interface GoalBlueprintNodeInput {
  nodeKey: string;
  title: string;
  objective: string;
  deliverable?: string;
  outputMode?: GoalOutputMode;
  criticality?: GoalCriticality;
  contextMode?: GoalContextMode;
  dependsOn?: string[];
  harnessId: string;
  fallbackHarnessId?: string | null;
  agentId?: string | null;
  agentVersion?: number | null;
  acceptanceKind?: AcceptanceKind;
  scopeHints?: string[];
  checks?: EvalCheckSpec[];
}

export interface GoalRow {
  id: string;
  project_id: string;
  title: string;
  objective: string;
  base_sha: string;
  state: GoalState;
  planner_harness_id: string | null;
  resolver_harness_id: string | null;
  budget_json: string;
  merged_tree_sha: string | null;
  summary_markdown: string | null;
  verdict: TruthVerdictLevel | null;
  error: string | null;
  version: number;
  dispatch_paused: number;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
}

export interface GoalNodeRow {
  id: string;
  goal_id: string;
  ordinal: number;
  node_key: string;
  title: string;
  objective: string;
  deliverable: string;
  output_mode: GoalOutputMode;
  criticality: GoalCriticality;
  context_mode: GoalContextMode;
  harness_id: string;
  fallback_harness_id: string | null;
  agent_id: string | null;
  agent_version: number | null;
  acceptance_kind: AcceptanceKind;
  scope_hints_json: string;
  checks_json: string;
  task_id: string | null;
  latest_run_id: string | null;
  state: GoalNodeState;
  attempt_count: number;
  rework_count: number;
  failure_category: GoalFailureCategory | null;
  failure_detail: string | null;
  artifact_text: string | null;
  result_tree_sha: string | null;
  created_at: number;
  started_at: number | null;
  ended_at: number | null;
}

export interface GoalNodeEdgeRow {
  goal_id: string;
  from_node_id: string;
  to_node_id: string;
}

export type GoalConflictKind =
  | 'text'
  | 'binary'
  | 'modify_delete'
  | 'file_directory'
  | 'mode_or_symlink'
  | 'other';

export interface GoalConflictItem {
  path: string;
  kind: GoalConflictKind;
  oursExists: boolean;
  theirsExists: boolean;
  reason?: string;
}

export interface GoalTotalTruthSummary {
  treeSha: string;
  verdict: TruthVerdictLevel;
  passedChecks: number;
  totalChecks: number;
  reasons: string[];
  results: EvalCheckResult[];
  changedFiles: string[];
  ignoredTouched: string[];
  writeEnforcement: WriteEnforcementMode;
  verdictDigest?: string;
  contractDigest?: string;
  evaluatorDigest?: string;
  negativeScope?: TruthNegativeScope;
  blindReview?: BlindReviewRecord | null;
  durationMs: number;
  evaluatedAt: number;
}

export interface GoalMergeAttemptDetail {
  phase?: 'merge' | 'ai_resolve' | 'manual_resolution' | 'semantic_fix' | 'total_truth' | 'boot_reconcile';
  nodeId?: string;
  nodeKey?: string;
  mergedNodeIds?: string[];
  mergedNodeKeys?: string[];
  excludedNodeIds?: string[];
  oursTreeSha?: string;
  theirsTreeSha?: string;
  conflictedTreeSha?: string;
  conflictMeta?: GoalConflictItem[];
  writeEnforcement?: WriteEnforcementMode;
  resolverHarnessId?: string;
  aiRoundsUsed?: number;
  outOfScopeFiles?: string[];
  residualMarkerFiles?: string[];
  totalTruth?: GoalTotalTruthSummary;
  message?: string;
}

export interface GoalMergeAttemptRow {
  id: string;
  goal_id: string;
  round: number;
  strategy: 'deterministic' | 'ai_resolve';
  conflict_files_json: string;
  resolver_run_id: string | null;
  result_tree_sha: string | null;
  state: 'running' | 'succeeded' | 'conflict' | 'failed';
  interrupted: number;
  detail: string | null;
  created_at: number;
  ended_at: number | null;
  duration_ms: number | null;
}

export function currentEnvPlatform(): EnvPlatform {
  if (process.platform === 'win32') return 'win32';
  if (process.platform === 'darwin') return 'darwin';
  return 'linux';
}
