import { z } from 'zod';
import { PolicyRuleSpecSchema } from '../core/policy-compiler/types.js';
import { ACCEPTANCE_KINDS, ADAPTER_KINDS, AGENT_ROLES, ENV_PLATFORMS } from '../domain/types.js';

export const ScheduleRuleSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('once'), runAt: z.string().min(1).max(64) }).strict(),
  z.object({ kind: z.literal('interval'), everyMs: z.number().int().min(60_000).max(86_400_000) }).strict(),
  z.object({ kind: z.literal('cron'), expression: z.string().min(1).max(120), timezone: z.string().min(1).max(64).default('Asia/Shanghai') }).strict(),
]);

export const EvalCheckSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('file_changed'), path: z.string().trim().min(1).max(260) }).strict(),
  z.object({ kind: z.literal('diff_contains'), pattern: z.string().min(1).max(512), isRegex: z.boolean().optional() }).strict(),
  z.object({ kind: z.literal('file_contains'), path: z.string().trim().min(1).max(260), pattern: z.string().min(1).max(512), isRegex: z.boolean().optional() }).strict(),
  z.object({
    kind: z.literal('no_ignored_touched'),
    allowPrefixes: z.array(z.string().trim().min(1).max(260)).max(32).optional(),
  }).strict(),
  z.object({
    kind: z.literal('paths_within_scope'),
    paths: z.array(z.string().trim().min(1).max(260)).max(64).optional(),
  }).strict(),
  z.object({
    kind: z.literal('command'),
    command: z.string().trim().min(1).max(260),
    args: z.array(z.string().max(512)).max(32).optional(),
    linkDirs: z.array(z.string().trim().min(1).max(260)).max(12).optional(),
    prepare: z.object({
      command: z.string().trim().min(1).max(260),
      args: z.array(z.string().max(512)).max(32).optional(),
      timeoutMs: z.number().int().min(1000).max(600_000).optional(),
    }).strict().optional(),
    timeoutMs: z.number().int().min(1000).max(600_000).optional(),
  }).strict(),
  z.object({
    kind: z.literal('artifact_min_structure'),
    minChars: z.number().int().min(0).max(100_000).optional(),
    minHeadings: z.number().int().min(0).max(50).optional(),
    requireClosedFences: z.boolean().optional(),
  }).strict(),
  z.object({
    kind: z.literal('artifact_paths_exist'),
    maxPaths: z.number().int().min(1).max(500).optional(),
    ignorePatterns: z.array(z.string().trim().min(1).max(260)).max(32).optional(),
    requireAtLeastOnePath: z.boolean().optional(),
  }).strict(),
  z.object({
    kind: z.literal('artifact_quotes_match'),
    maxQuotes: z.number().int().min(1).max(200).optional(),
    contextRadius: z.number().int().min(0).max(5).optional(),
    maxSourceBytes: z.number().int().min(1024).max(4 * 1024 * 1024).optional(),
  }).strict(),
]).refine(
  (chk) => !(chk.kind === 'command' && chk.linkDirs && chk.linkDirs.length > 0 && chk.prepare),
  { message: 'Eval command check cannot combine linkDirs and prepare (use either linkDirs or prepare, not both)' },
);

export const BlindReviewPolicySchema = z.object({
  enabled: z.boolean().default(false),
  trigger: z.enum(['always', 'sensitive_or_goal', 'goal_only']).default('sensitive_or_goal'),
  reviewerHarnessId: z.string().trim().min(1).max(64).nullable().optional(),
  maxReviewRounds: z.number().int().min(0).max(2).default(1),
}).strict();

export const BlindReviewOverrideSchema = z.object({
  enabled: z.boolean().optional(),
  trigger: z.enum(['always', 'sensitive_or_goal', 'goal_only']).optional(),
  reviewerHarnessId: z.string().trim().min(1).max(64).nullable().optional(),
  maxReviewRounds: z.number().int().min(0).max(2).optional(),
}).strict();

const SAFE_IMAGE_REGEX = /^[a-z0-9][a-z0-9._\/:@-]{0,200}$/i;

export const SandboxContainerConfigSchema = z.object({
  image: z.string().trim().regex(SAFE_IMAGE_REGEX, 'Invalid Docker image reference').optional(),
  command: z.string().trim().min(1).max(160).optional(),
  args: z.array(z.string().max(512)).max(64).optional(),
  cpus: z.number().min(0.25).max(16).optional(),
  memoryMb: z.number().int().min(256).max(32_768).optional(),
  pidsLimit: z.number().int().min(64).max(4096).optional(),
  tmpfsMb: z.number().int().min(32).max(4096).optional(),
  shmMb: z.number().int().min(32).max(4096).optional(),
  extraHosts: z.boolean().optional(),
  secretProxyEndpoint: z.string().trim().max(512).optional(),
}).strict();

export const VerifierSandboxPolicySchema = z.object({
  mode: z.enum(['worktree', 'container']).default('worktree'),
  image: z.string().trim().regex(SAFE_IMAGE_REGEX, 'Invalid Docker image reference').optional(),
  mountLinkDirsReadOnly: z.boolean().optional(),
  cpus: z.number().min(0.25).max(16).optional(),
  memoryMb: z.number().int().min(256).max(32_768).optional(),
  pidsLimit: z.number().int().min(64).max(4096).optional(),
  tmpfsMb: z.number().int().min(32).max(4096).optional(),
}).strict();

export const AdjudicationDispositionSchema = z.object({
  ref: z.string().trim().min(1).max(200),
  status: z.enum(['waived', 'deferred', 'false_positive', 'acknowledged']),
  note: z.string().max(500).optional(),
}).strict();

export const AdjudicationInputSchema = z.object({
  category: z.enum(['process_violation', 'business_defect', 'accepted_risk']).optional(),
  dispositions: z.array(AdjudicationDispositionSchema).max(50).optional(),
  knownLimits: z.string().max(2_000).optional(),
  rationale: z.string().max(2_000).optional(),
}).strict();

const EvalCaseInputSchema = z.object({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().min(1).max(16_000),
  acceptance: z.string().max(8_000).optional(),
  acceptanceKind: z.enum(ACCEPTANCE_KINDS).optional(),
  split: z.enum(['development', 'validation']).optional(),
  paths: z.array(z.string().trim().min(1).max(260)).max(64).optional(),
  checks: z.array(EvalCheckSchema).max(20).optional(),
}).strict();

const SkillSchema = z.object({
  name: z.string().min(1).max(64),
  source: z.string().min(1).max(64),
  blobSha: z.string().min(1).max(64),
  content: z.string().max(16 * 1024),
}).strict();

const GoalBudgetSchema = z.object({
  goalMaxSlots: z.number().int().min(1).max(16).optional(),
  maxNodes: z.number().int().min(1).max(20).optional(),
  maxWallMs: z.union([z.literal(0), z.number().int().min(10_000).max(24 * 60 * 60_000)]).optional(),
  maxCostMicroUsd: z.number().int().nonnegative().nullable().optional(),
  maxTransientRetries: z.number().int().min(0).max(5).optional(),
  maxReworkAttempts: z.number().int().min(0).max(5).optional(),
  maxConflictResolveRounds: z.number().int().min(0).max(5).optional(),
  blindReview: BlindReviewOverrideSchema.optional(),
}).strict();

const GoalBlueprintNodeSchema = z.object({
  nodeKey: z.string().trim().min(1).max(64),
  title: z.string().trim().min(1).max(160),
  objective: z.string().trim().min(1).max(16_000),
  deliverable: z.string().max(4_000).optional(),
  outputMode: z.enum(['workspace', 'artifact']).optional(),
  criticality: z.enum(['critical', 'optional']).optional(),
  contextMode: z.enum(['isolated', 'upstream-summary', 'blind-diff']).optional(),
  dependsOn: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
  harnessId: z.string().trim().min(1).max(64),
  fallbackHarnessId: z.string().trim().min(1).max(64).nullable().optional(),
  agentId: z.string().uuid().nullable().optional(),
  agentVersion: z.number().int().positive().nullable().optional(),
  acceptanceKind: z.enum(ACCEPTANCE_KINDS).optional(),
  scopeHints: z.array(z.string().trim().min(1).max(260)).max(64).optional(),
  checks: z.array(EvalCheckSchema).max(20).optional(),
}).strict();

export const Schemas = {
  login: z.object({ token: z.string().min(1).max(256) }).strict(),
  projectCreate: z.object({
    path: z.string().trim().min(1).max(4096),
    name: z.string().trim().min(1).max(120).optional(),
  }).strict(),
  projectRename: z.object({
    version: z.number().int().positive(),
    name: z.string().trim().min(1).max(120),
  }).strict(),
  skillRead: z.object({
    name: z.string().min(1).max(64),
    source: z.string().min(1).max(64),
    blobSha: z.string().min(1).max(64),
  }).strict(),
  harnessCreate: z.object({
    id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/).optional(),
    adapterKind: z.enum(ADAPTER_KINDS),
    name: z.string().trim().min(1).max(120),
    binOrUrl: z.string().trim().min(1).max(1024),
    args: z.array(z.string().max(512)).max(64).default([]),
    envRefs: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).max(32).default([]),
    policy: z.record(z.string(), z.unknown()).default({}),
    enabled: z.boolean().default(true),
  }).strict(),
  harnessUpdate: z.object({
    version: z.number().int().positive(),
    name: z.string().trim().min(1).max(120).optional(),
    binOrUrl: z.string().trim().min(1).max(1024).optional(),
    args: z.array(z.string().max(512)).max(64).optional(),
    envRefs: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/)).max(32).optional(),
    policy: z.record(z.string(), z.unknown()).optional(),
    enabled: z.boolean().optional(),
  }).strict(),
  capabilitiesRecord: z.object({
    versionId: z.string().trim().min(1).max(128),
    env: z.enum(ENV_PLATFORMS),
    fsDelegate: z.boolean(),
    directDiskWriteBypass: z.boolean().optional(),
    terminalDelegate: z.boolean(),
    sessionLoad: z.boolean(),
    sessionResume: z.boolean(),
    evidenceRef: z.string().trim().min(1).max(512),
  }).strict(),
  agentCreate: z.object({
    projectId: z.string().uuid(),
    role: z.enum(AGENT_ROLES).default('developer'),
    name: z.string().trim().min(1).max(120),
    defaultHarnessId: z.string().min(1).max(64),
    instructions: z.string().max(8000).default(''),
    requireApproval: z.boolean().default(false),
    enabled: z.boolean().default(true),
    skills: z.array(SkillSchema).max(12).default([]),
  }).strict(),
  agentUpdate: z.object({
    version: z.number().int().positive(),
    name: z.string().trim().min(1).max(120),
    defaultHarnessId: z.string().min(1).max(64),
    instructions: z.string().max(8000).default(''),
    requireApproval: z.boolean().optional(),
    enabled: z.boolean().optional(),
    skills: z.array(SkillSchema).max(12).optional(),
  }).strict(),
  taskCreate: z.object({
    projectId: z.string().uuid(),
    title: z.string().trim().min(1).max(160),
    description: z.string().trim().min(1).max(16_000),
    acceptance: z.string().max(8_000).optional(),
    acceptanceKind: z.enum(ACCEPTANCE_KINDS).optional(),
    paths: z.array(z.string().trim().min(1).max(260)).max(64).optional(),
    agentId: z.string().uuid().optional(),
    agentVersion: z.number().int().positive().optional(),
    harnessId: z.string().min(1).max(64).optional(),
    sessionId: z.string().uuid().optional(),
  }).strict(),
  experimentCreate: z.object({
    createdBy: z.string().trim().min(1).max(120).default('owner'),
    maxSlots: z.number().int().min(1).max(2).default(1),
    variants: z.array(z.object({
      harnessId: z.string().min(1).max(64),
      agentId: z.string().uuid().optional(),
      agentVersion: z.number().int().positive().optional(),
      instruction: z.string().max(16_000).optional(),
    }).strict()).min(2).max(8),
  }).strict(),
  forkRun: z.object({
    harnessId: z.string().min(1).max(64).optional(),
    instruction: z.string().max(16_000).optional(),
    ckptSeq: z.number().int().positive().optional(),
  }).strict(),
  resumeRun: z.object({
    instruction: z.string().max(16_000).optional(),
  }).strict(),
  decideApproval: z.object({
    digest: z.string().regex(/^[a-f0-9]{64}$/),
    decision: z.enum(['approve', 'reject']),
    decidedBy: z.string().trim().min(1).max(120).default('owner'),
    feedbackTag: z.string().trim().min(1).max(64).optional(),
  }).strict(),
  acceptDelivery: z.object({
    runId: z.string().uuid(),
    decidedBy: z.string().trim().min(1).max(120).default('owner'),
    feedbackTag: z.string().trim().min(1).max(64).optional(),
    adjudication: AdjudicationInputSchema.optional(),
    allowPolicyOverride: z.boolean().optional(),
    overrideReason: z.string().max(1_000).optional(),
  }).strict(),
  applyBranch: z.object({
    branchName: z.string().regex(/^[a-z0-9][a-z0-9/_-]{1,80}$/).optional(),
    autoAccept: z.boolean().default(false),
    decidedBy: z.string().trim().min(1).max(120).default('owner'),
    allowPolicyOverride: z.boolean().optional(),
    overrideReason: z.string().max(1_000).optional(),
  }).strict(),
  blindReviewTrigger: z.object({
    reviewerHarnessId: z.string().trim().min(1).max(64).nullable().optional(),
  }).strict(),
  adjudicationCreate: z.object({
    decidedBy: z.string().trim().min(1).max(120).default('owner'),
    feedbackTag: z.string().trim().min(1).max(64).optional(),
    category: z.enum(['process_violation', 'business_defect', 'accepted_risk']).optional(),
    dispositions: z.array(AdjudicationDispositionSchema).max(50).optional(),
    knownLimits: z.string().max(2_000).optional(),
    rationale: z.string().max(2_000).optional(),
  }).strict(),
  scheduleCreate: z.object({
    template: z.object({
      projectId: z.string().uuid(),
      title: z.string().trim().min(1).max(160),
      description: z.string().trim().min(1).max(16_000),
      acceptance: z.string().max(8_000).default(''),
      acceptanceKind: z.enum(ACCEPTANCE_KINDS).optional(),
      paths: z.array(z.string().trim().min(1).max(260)).max(64).optional(),
      agentId: z.string().uuid().optional(),
      agentVersion: z.number().int().positive().optional(),
      harnessId: z.string().min(1).max(64).optional(),
    }).strict(),
    rule: ScheduleRuleSchema,
  }).strict(),
  scheduleAction: z.object({
    action: z.enum(['pause', 'resume', 'run']),
  }).strict(),
  feishuTarget: z.object({
    receiveId: z.string().trim().min(1).max(128),
    receiveIdType: z.enum(['open_id', 'chat_id', 'user_id', 'union_id', 'email']).default('chat_id'),
    ownerOpenId: z.string().trim().min(1).max(128).optional(),
    testSend: z.boolean().default(false),
  }).strict(),
  initPresets: z.object({
    forceUpdate: z.boolean().default(false),
    runProbes: z.boolean().default(false),
    onlyIds: z.array(z.string().min(1).max(64)).max(10).optional(),
    timeoutMs: z.number().int().min(5_000).max(120_000).optional(),
  }).strict(),
  probeHarness: z.object({
    timeoutMs: z.number().int().min(5_000).max(120_000).optional(),
  }).strict(),
  evalSuiteCreate: z.object({
    projectId: z.string().uuid(),
    name: z.string().trim().min(1).max(120),
    description: z.string().max(2000).optional(),
    cases: z.array(EvalCaseInputSchema).min(1).max(50),
  }).strict(),
  evalCaseAdd: z.union([
    z.object({
      fromTaskId: z.string().uuid(),
      split: z.enum(['development', 'validation']).optional(),
      checks: z.array(EvalCheckSchema).max(20).optional(),
    }).strict(),
    EvalCaseInputSchema,
  ]),
  evalCaseSplitUpdate: z.object({
    split: z.enum(['development', 'validation']),
  }).strict(),
  evalBatchRun: z.object({
    createdBy: z.string().trim().min(1).max(120).optional(),
    maxSlots: z.number().int().min(1).max(2).default(1),
    repeatCount: z.number().int().min(1).max(5).default(1),
    splitFilter: z.enum(['all', 'development', 'validation']).default('all'),
    variants: z.array(z.object({
      label: z.string().trim().min(1).max(120),
      harnessId: z.string().min(1).max(64),
      agentId: z.string().uuid().optional(),
      agentVersion: z.number().int().positive().optional(),
    }).strict()).min(1).max(8),
  }).strict(),
  worktreeGc: z.object({
    dryRun: z.boolean().default(false),
    includeRetentionWindow: z.boolean().default(false),
    includeReviewRequired: z.boolean().default(false),
  }).strict(),
  sandboxGc: z.object({
    dryRun: z.boolean().default(false),
  }).strict(),
  worktreeGcConfig: z.object({
    autoEnabled: z.boolean().optional(),
    retentionHours: z.number().min(0).max(8760).optional(),
    intervalMinutes: z.number().min(5).max(1440).optional(),
    orphanCooldownMinutes: z.number().min(0).max(1440).optional(),
    warnDiskMb: z.number().min(1).max(1_048_576).optional(),
  }).strict(),
  projectTruthProfile: z.object({
    version: z.number().int().positive(),
    checks: z.array(EvalCheckSchema).max(20).optional(),
    sensitivePaths: z.array(z.string().trim().min(1).max(260)).max(50).optional(),
    protectedTestPaths: z.array(z.string().trim().min(1).max(260)).max(50).optional(),
    notifyMode: z.enum(['exception_only', 'all']).optional(),
    allowBypassGreen: z.boolean().optional(),
    blindReview: BlindReviewPolicySchema.optional(),
    verifierSandbox: VerifierSandboxPolicySchema.optional(),
  }).strict(),
  batchAcceptGreen: z.object({
    projectId: z.string().uuid().optional(),
    taskIds: z.array(z.string().uuid()).max(100).optional(),
    decidedBy: z.string().trim().min(1).max(120).default('owner'),
    feedbackTag: z.string().trim().min(1).max(64).optional(),
  }).strict(),
  backupRestore: z.object({
    targetDir: z.string().trim().min(1).max(500).optional(),
  }).strict(),
  goalFrame: z.object({
    title: z.string().max(160).default(''),
    objective: z.string().max(16_000).default(''),
  }).strict(),
  goalCreate: z.object({
    projectId: z.string().uuid(),
    title: z.string().trim().min(1).max(160),
    objective: z.string().trim().min(1).max(16_000),
    plannerHarnessId: z.string().trim().min(1).max(64).nullable().optional(),
    resolverHarnessId: z.string().trim().min(1).max(64).nullable().optional(),
    budget: GoalBudgetSchema.optional(),
    nodes: z.array(GoalBlueprintNodeSchema).max(20).optional(),
    autoPlan: z.boolean().optional(),
  }).strict(),
  goalPlan: z.object({
    plannerHarnessId: z.string().trim().min(1).max(64).optional(),
    feedback: z.string().max(8_000).optional(),
  }).strict(),
  goalBlueprintUpdate: z.object({
    version: z.number().int().positive(),
    title: z.string().trim().min(1).max(160).optional(),
    objective: z.string().trim().min(1).max(16_000).optional(),
    plannerHarnessId: z.string().trim().min(1).max(64).nullable().optional(),
    resolverHarnessId: z.string().trim().min(1).max(64).nullable().optional(),
    budget: GoalBudgetSchema.optional(),
    nodes: z.array(GoalBlueprintNodeSchema).min(1).max(20),
  }).strict(),
  goalApprove: z.object({
    version: z.number().int().positive(),
  }).strict(),
  goalNodeRetry: z.object({
    harnessId: z.string().trim().min(1).max(64).optional(),
    instruction: z.string().max(8_000).optional(),
  }).strict(),
  goalNodeConfirm: z.object({
    runId: z.string().uuid().optional(),
    artifactText: z.string().max(512_000).optional(),
    markAs: z.enum(['succeeded', 'degraded']).default('succeeded'),
    decidedBy: z.string().trim().min(1).max(120).default('owner'),
    feedbackTag: z.string().trim().min(1).max(64).optional(),
    adjudication: AdjudicationInputSchema.optional(),
  }).strict(),
  goalNodeResume: z.object({
    runId: z.string().uuid().optional(),
    instruction: z.string().max(8_000).optional(),
  }).strict(),
  goalNodeFork: z.object({
    runId: z.string().uuid().optional(),
    ckptSeq: z.number().int().positive().optional(),
    harnessId: z.string().trim().min(1).max(64).optional(),
    instruction: z.string().max(8_000).optional(),
  }).strict(),
  goalNodeExperiment: z.object({
    createdBy: z.string().trim().min(1).max(120).default('owner'),
    maxSlots: z.number().int().min(1).max(2).default(1),
    variants: z.array(z.object({
      harnessId: z.string().trim().min(1).max(64),
      agentId: z.string().uuid().optional(),
      agentVersion: z.number().int().positive().optional(),
      instruction: z.string().max(16_000).optional(),
    }).strict()).min(2).max(8),
  }).strict(),
  goalAccept: z.object({
    decidedBy: z.string().trim().min(1).max(120).default('owner'),
    feedbackTag: z.string().trim().min(1).max(64).optional(),
    adjudication: AdjudicationInputSchema.optional(),
    allowPolicyOverride: z.boolean().optional(),
    overrideReason: z.string().max(1_000).optional(),
  }).strict(),
  goalApplyBranch: z.object({
    branchName: z.string().trim().min(1).max(80).optional(),
    decidedBy: z.string().trim().min(1).max(120).optional(),
    allowPolicyOverride: z.boolean().optional(),
    overrideReason: z.string().max(1_000).optional(),
  }).strict(),
  goalReduce: z.object({
    resolverHarnessId: z.string().trim().min(1).max(64).optional(),
    instruction: z.string().max(8_000).optional(),
    excludeNodeIds: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
    includeNodeIds: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
    resolutions: z.array(z.object({
      path: z.string().trim().min(1).max(400),
      choice: z.enum(['ours', 'theirs']),
    }).strict()).max(100).optional(),
  }).strict(),
  goalFixTruth: z.object({
    harnessId: z.string().trim().min(1).max(64).optional(),
    instruction: z.string().max(8_000).optional(),
  }).strict(),
  policyDraft: z.object({
    projectId: z.string().uuid(),
    mode: z.enum(['ai', 'manual']).default('ai'),
    originKind: z.enum(['run_failure', 'approval_reject', 'adjudication', 'goal_node_failure', 'manual']).optional(),
    originRunId: z.string().uuid().optional(),
    originTaskId: z.string().uuid().optional(),
    originApprovalId: z.string().uuid().optional(),
    originGoalId: z.string().uuid().optional(),
    originNodeId: z.string().trim().min(1).max(120).optional(),
    evalCaseId: z.string().uuid().optional(),
    evalBatchId: z.string().uuid().optional(),
    feedbackTag: z.string().trim().min(1).max(64).optional(),
    userNote: z.string().max(4_000).optional(),
    draftHarnessId: z.string().trim().min(1).max(64).optional(),
    preferredPriority: z.enum(['P1', 'P2', 'P3', 'P4']).optional(),
    ruleKey: z.string().trim().min(2).max(100).optional(),
    priority: z.enum(['P1', 'P2', 'P3', 'P4']).optional(),
    title: z.string().trim().min(1).max(160).optional(),
    rationale: z.string().max(2_000).optional(),
    spec: PolicyRuleSpecSchema.optional(),
    estSavePerHitMicroUsd: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
    compileCostMicroUsd: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
    skipAutoCounterfactual: z.boolean().optional(),
    createdBy: z.string().trim().min(1).max(120).optional(),
  }).strict(),
  policyEdit: z.object({
    priority: z.enum(['P1', 'P2', 'P3', 'P4']).optional(),
    title: z.string().trim().min(1).max(160).optional(),
    rationale: z.string().max(2_000).optional(),
    spec: PolicyRuleSpecSchema.optional(),
    estSavePerHitMicroUsd: z.number().int().min(0).max(1_000_000_000).nullable().optional(),
    actor: z.string().trim().min(1).max(120).optional(),
  }).strict(),
  policyCounterfactual: z.object({
    runId: z.string().uuid().optional(),
    actor: z.string().trim().min(1).max(120).optional(),
  }).strict(),
  policyActivate: z.object({
    expectedRuleSha: z.string().regex(/^[a-f0-9]{64}$/i, 'expectedRuleSha must be a 64-char SHA-256 hex digest'),
    actor: z.string().trim().min(1).max(120).default('owner'),
    passed: z.boolean().optional(),
    replayReceipt: z.object({
      baselineBatchId: z.string().uuid(),
      candidateBatchId: z.string().uuid(),
      baselineSha: z.string().regex(/^[a-f0-9]{64}$/i),
      candidateSha: z.string().regex(/^[a-f0-9]{64}$/i),
      ruleSha: z.string().regex(/^[a-f0-9]{64}$/i),
      evaluatorSha: z.string().regex(/^[a-f0-9]{64}$/i),
      passed: z.boolean().optional(),
    }).strict().optional(),
    bootstrapWaiver: z.object({
      enabled: z.boolean(),
      reason: z.string().max(1_000),
    }).strict().optional(),
  }).strict(),
  policyRollback: z.object({
    reason: z.string().trim().min(1).max(1_000),
    restorePrevious: z.boolean().optional(),
    actor: z.string().trim().min(1).max(120).default('owner'),
  }).strict(),
  policyRetire: z.object({
    reason: z.string().trim().min(1).max(1_000),
    actor: z.string().trim().min(1).max(120).default('owner'),
  }).strict(),
};
