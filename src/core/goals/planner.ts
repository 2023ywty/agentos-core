import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { CoreError } from '../../domain/errors.js';
import {
  currentEnvPlatform,
  type AgentProfile,
  type GoalBlueprintNodeInput,
  type HarnessRevision,
  type MeasuredCapabilities,
  type ProjectRow,
} from '../../domain/types.js';
import type { PermissionBridge, RuntimeAdapterRegistry } from '../../runtime/adapter.js';
import { extractTextFromApiResponse, parseJsonPayload } from '../../runtime/proposal-adapter.js';
import type { GitLedger } from '../../workspace/git-ledger.js';
import { runGit } from '../../workspace/safe-git.js';
import { validateBlueprintNodes, type ValidatedBlueprint } from './dag.js';

const PlannerNodeSchema = z.object({
  nodeKey: z.string().trim().min(1).max(48),
  title: z.string().trim().min(1).max(160),
  objective: z.string().trim().min(1).max(8_000),
  deliverable: z.string().max(1_000).optional(),
  outputMode: z.enum(['workspace', 'artifact']).optional(),
  criticality: z.enum(['critical', 'optional']).optional(),
  contextMode: z.enum(['isolated', 'upstream-summary', 'blind-diff']).optional(),
  dependsOn: z.array(z.string().trim().min(1).max(48)).max(20).optional(),
  harnessId: z.string().trim().min(1).max(64).optional(),
  fallbackHarnessId: z.string().trim().min(1).max(64).nullable().optional(),
  agentId: z.string().trim().min(1).max(64).nullable().optional(),
  acceptanceKind: z.enum(['evidence-review', 'byte-review']).optional(),
  scopeHints: z.array(z.string().trim().min(1).max(260)).max(24).optional(),
});

const PlannerOutputSchema = z.object({
  summary: z.string().max(4_000).optional(),
  nodes: z.array(PlannerNodeSchema).min(1).max(20),
});

export interface GenerateGoalBlueprintParams {
  project: ProjectRow;
  baseSha: string;
  title: string;
  objective: string;
  plannerHarness: HarnessRevision;
  availableHarnesses: readonly HarnessRevision[];
  availableAgents: readonly AgentProfile[];
  maxNodes: number;
  feedback?: string;
  existingNodes?: readonly GoalBlueprintNodeInput[];
  adapters: RuntimeAdapterRegistry;
  ledger: GitLedger;
  signal?: AbortSignal;
}

export interface GeneratedBlueprintResult {
  blueprint: ValidatedBlueprint;
  plannerSummary: string;
  rawText: string;
}

async function gatherRepoContext(ledger: GitLedger, workspaceRoot: string, baseSha: string): Promise<string> {
  let fileList: string[] = [];
  try {
    const res = await runGit(workspaceRoot, ['ls-tree', '-r', '--name-only', baseSha]);
    fileList = res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 200);
  } catch {
    fileList = [];
  }

  let readmeSnippet = '';
  for (const candidate of ['README.md', 'readme.md', 'README.MD']) {
    const content = await ledger.readFileFromTree(workspaceRoot, baseSha, candidate).catch(() => null);
    if (content) {
      readmeSnippet = content.slice(0, 4_096);
      break;
    }
  }

  const sections: string[] = [
    `## Repository Files (${fileList.length}${fileList.length === 200 ? ', truncated at 200' : ''})`,
    fileList.length > 0 ? fileList.join('\n') : '(empty repository)',
  ];
  if (readmeSnippet) {
    sections.push('', '## README.md (excerpt)', readmeSnippet);
  }
  return sections.join('\n');
}

function buildPlannerPrompt(params: GenerateGoalBlueprintParams, repoContext: string): string {
  const harnessList = params.availableHarnesses
    .filter((h) => h.enabled)
    .map((h) => `- ${h.harnessId} (kind=${h.adapterKind}, name=${h.name})`)
    .join('\n');
  const agentList = params.availableAgents
    .filter((a) => a.enabled)
    .map((a) => `- ${a.id} (${a.name}, role=${a.role}, defaultHarness=${a.defaultHarnessId})`)
    .join('\n');

  const lines: string[] = [
    'You are the Commander planner of AgentOS Core.',
    'Decompose the user goal into a clean, goal-driven DAG of sub-goals based on the actual problem structure and deliverables (do NOT force artificial fixed role buckets when unnecessary).',
    'Output ONLY a single valid JSON object (no surrounding commentary) with shape:',
    '{"summary":"brief plan rationale","nodes":[{"nodeKey":"n1","title":"short title","objective":"concrete actionable instructions","deliverable":"expected concrete output","outputMode":"workspace|artifact","criticality":"critical|optional","contextMode":"isolated|upstream-summary|blind-diff","dependsOn":[],"harnessId":"<enabled-harness-id>","fallbackHarnessId":null,"acceptanceKind":"evidence-review|byte-review","scopeHints":["optional/path.ts"]}]}',
    '',
    'Rules:',
    `- Produce between 1 and ${params.maxNodes} sub-goal nodes.`,
    '- nodeKey must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,47}$/ and be unique.',
    '- Dependencies (dependsOn) MUST be strictly acyclic (DAG).',
    '- Use outputMode="artifact" for read-only investigation, architecture audits, or review reports (zero merge conflict); use outputMode="workspace" for sub-goals that modify repository files.',
    '- Use contextMode="isolated" for parallel siblings so they stay independent without anchoring; use "upstream-summary" or "blind-diff" only when dependsOn is non-empty.',
    '- Mark core deliverables criticality="critical" and nice-to-have / secondary deliverables criticality="optional".',
    `- Choose harnessId strictly from the enabled Harnesses below (never invent IDs).`,
    '- Do NOT edit any files during planning.',
    '',
    '## Enabled Harnesses',
    harnessList || `(none; fallback to ${params.plannerHarness.harnessId})`,
  ];

  if (agentList) {
    lines.push('', '## Enabled Project Agents (optional)', agentList);
  }
  lines.push(
    '',
    `## Goal Title\n${params.title}`,
    '',
    `## Goal Objective\n${params.objective}`,
  );
  if (params.existingNodes && params.existingNodes.length > 0) {
    lines.push('', '## Previous Blueprint Draft', JSON.stringify(params.existingNodes, null, 2));
  }
  if (params.feedback && params.feedback.trim()) {
    lines.push('', `## User Revision Feedback\n${params.feedback.trim()}`);
  }
  lines.push('', repoContext);
  return lines.join('\n');
}

async function callProposalHttpPlanner(
  revision: HarnessRevision,
  prompt: string,
  signal?: AbortSignal,
): Promise<string> {
  const endpoint = revision.binOrUrl;
  if (!/^https?:\/\//i.test(endpoint)) {
    throw new CoreError(422, `Planner HTTP harness endpoint must be http(s): ${endpoint}`);
  }
  const apiKeyEnv = revision.envRefs[0];
  const apiKey = apiKeyEnv ? process.env[apiKeyEnv] : undefined;
  const timeoutMs = revision.policy.timeoutMs ?? 90_000;
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error(`Planner timed out after ${timeoutMs}ms`)), timeoutMs);
  timer.unref();

  const isChatCompletions = /\/chat\/completions\/?$/i.test(endpoint);
  const model = revision.policy.model ?? 'deepseek-flash';
  const body = isChatCompletions
    ? {
        model,
        messages: [
          { role: 'system', content: 'Return ONLY valid JSON matching the requested schema.' },
          { role: 'user', content: prompt },
        ],
        temperature: 0.2,
      }
    : {
        model,
        instructions: 'Return ONLY valid JSON matching the requested schema.',
        input: prompt,
      };

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      throw new CoreError(502, `Planner HTTP API returned ${res.status}: ${text.slice(0, 300)}`);
    }
    const parsed = JSON.parse(text) as Record<string, unknown>;
    return extractTextFromApiResponse(parsed);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Generates and strictly validates a semantic goal-driven DAG blueprint using the selected Commander Harness
 * (`proposal` HTTP, `acp` read-only detached checkout, or `fake` adapter for deterministic tests).
 */
export async function generateGoalBlueprint(
  params: GenerateGoalBlueprintParams,
): Promise<GeneratedBlueprintResult> {
  const { project, baseSha, plannerHarness, availableHarnesses, adapters, ledger, signal } = params;
  const repoContext = await gatherRepoContext(ledger, project.workspace_root, baseSha);
  const prompt = buildPlannerPrompt(params, repoContext);

  let rawText = '';
  if (plannerHarness.adapterKind === 'proposal') {
    rawText = await callProposalHttpPlanner(plannerHarness, prompt, signal);
  } else {
    const adapter = adapters.get(plannerHarness.adapterKind);
    const readOnlyBridge: PermissionBridge = {
      async requestToolApproval() {
        // Fail-closed during planning: deny all file writes, terminal mutations, and external effects.
        return 'deny';
      },
      assertWriteFence() {
        throw new CoreError(403, 'Commander planner runs strictly read-only', 'file_scope');
      },
    };
    const readOnlyCapabilities: MeasuredCapabilities = {
      harnessId: plannerHarness.harnessId,
      versionId: 'planner',
      env: currentEnvPlatform(),
      measured: false,
      fsDelegate: false,
      directDiskWriteBypass: false,
      terminalDelegate: false,
      sessionLoad: false,
      sessionResume: false,
      measuredAt: null,
      evidenceRef: null,
    };
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      rawText = await ledger.withEphemeralTreeCheckout(
        project.workspace_root,
        baseSha,
        baseSha,
        async (checkoutDir) => {
          const out = await adapter.run({
            runId: `goal-plan-${randomUUID().slice(0, 8)}`,
            worktreePath: checkoutDir,
            instruction: prompt,
            agentInstructions: '',
            skills: [],
            acceptanceKind: 'evidence-review',
            allowedPaths: [],
            nativeSessionId: null,
            resumeMode: 'fresh',
            capabilities: readOnlyCapabilities,
            harnessRevision: {
              ...plannerHarness,
              policy: {
                ...plannerHarness.policy,
                sandboxMode: 'readonly',
                autoApproveInWorktree: false,
                externalEffectDefault: 'deny',
                timeoutMs: Math.min(plannerHarness.policy.timeoutMs ?? 120_000, 180_000),
              },
            },
            signal: controller.signal,
            onEvent: () => {},
            permissions: readOnlyBridge,
          });
          return out.summary;
        },
      );
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  let parsedJson: unknown;
  try {
    parsedJson = parseJsonPayload(rawText);
  } catch (err) {
    throw new CoreError(
      502,
      `Commander planner output was not valid JSON (${err instanceof Error ? err.message : String(err)}): ${rawText.slice(0, 240)}`,
    );
  }

  const checked = PlannerOutputSchema.safeParse(parsedJson);
  if (!checked.success) {
    const issue = checked.error.issues[0];
    const path = issue?.path?.length ? ` at ${issue.path.join('.')}` : '';
    throw new CoreError(422, `Commander blueprint schema invalid${path}: ${issue?.message ?? 'invalid payload'}`);
  }

  const enabledIds = new Set(availableHarnesses.filter((h) => h.enabled).map((h) => h.harnessId));
  const defaultExecHarness =
    availableHarnesses.find((h) => h.enabled && h.adapterKind !== 'proposal')?.harnessId
    ?? availableHarnesses.find((h) => h.enabled)?.harnessId
    ?? plannerHarness.harnessId;

  const nodeInputs: GoalBlueprintNodeInput[] = checked.data.nodes.map((n) => ({
    nodeKey: n.nodeKey,
    title: n.title,
    objective: n.objective,
    deliverable: n.deliverable ?? '',
    outputMode: n.outputMode ?? 'workspace',
    criticality: n.criticality ?? 'critical',
    contextMode: n.contextMode ?? (n.dependsOn && n.dependsOn.length > 0 ? 'upstream-summary' : 'isolated'),
    dependsOn: n.dependsOn ?? [],
    harnessId: n.harnessId && enabledIds.has(n.harnessId) ? n.harnessId : defaultExecHarness,
    fallbackHarnessId:
      n.fallbackHarnessId && enabledIds.has(n.fallbackHarnessId) && n.fallbackHarnessId !== n.harnessId
        ? n.fallbackHarnessId
        : null,
    agentId: n.agentId ?? null,
    acceptanceKind: n.acceptanceKind ?? 'evidence-review',
    scopeHints: n.scopeHints ?? [],
  }));

  const blueprint = validateBlueprintNodes(nodeInputs, params.maxNodes);
  return {
    blueprint,
    plannerSummary: checked.data.summary ?? '',
    rawText,
  };
}
