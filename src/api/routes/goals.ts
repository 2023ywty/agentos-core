import { frameGoalProblem } from '../../core/goals/problem-framer.js';
import { Schemas } from '../schemas.js';
import type { RouteContext } from './evals.js';

export async function handleGoalRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, method, path, url, requestId, core, readJsonBody, sendJson } = ctx;
  if (path !== '/api/v1/goals' && !path.startsWith('/api/v1/goals/')) return false;

  if (method === 'GET' && path === '/api/v1/goals') {
    const projectId = url.searchParams.get('project') ?? url.searchParams.get('projectId') ?? undefined;
    sendJson(res, 200, { goals: core.goals.listGoals(projectId) }, requestId);
    return true;
  }
  if (method === 'POST' && path === '/api/v1/goals/frame') {
    const input = await readJsonBody(req, Schemas.goalFrame);
    sendJson(res, 200, frameGoalProblem(input), requestId);
    return true;
  }
  if (method === 'POST' && path === '/api/v1/goals') {
    const input = await readJsonBody(req, Schemas.goalCreate);
    const detail = await core.goals.createGoal(input);
    sendJson(res, 201, detail, requestId);
    return true;
  }

  let match = /^\/api\/v1\/goals\/([^/]+)\/plan$/.exec(path);
  if (method === 'POST' && match) {
    const input = await readJsonBody(req, Schemas.goalPlan);
    sendJson(res, 200, await core.goals.planGoal(match[1]!, input), requestId);
    return true;
  }
  match = /^\/api\/v1\/goals\/([^/]+)\/blueprint$/.exec(path);
  if (method === 'POST' && match) {
    const { version, ...rest } = await readJsonBody(req, Schemas.goalBlueprintUpdate);
    sendJson(res, 200, core.goals.updateBlueprint(match[1]!, version, rest), requestId);
    return true;
  }
  match = /^\/api\/v1\/goals\/([^/]+)\/approve$/.exec(path);
  if (method === 'POST' && match) {
    const input = await readJsonBody(req, Schemas.goalApprove);
    sendJson(res, 200, await core.goals.approveAndStart(match[1]!, input.version), requestId);
    return true;
  }
  match = /^\/api\/v1\/goals\/([^/]+)\/nodes\/([^/]+)\/retry$/.exec(path);
  if (method === 'POST' && match) {
    const input = await readJsonBody(req, Schemas.goalNodeRetry);
    sendJson(res, 200, await core.goals.retryNode(match[1]!, match[2]!, input), requestId);
    return true;
  }
  match = /^\/api\/v1\/goals\/([^/]+)\/nodes\/([^/]+)\/confirm$/.exec(path);
  if (method === 'POST' && match) {
    const input = await readJsonBody(req, Schemas.goalNodeConfirm);
    sendJson(res, 200, await core.goals.confirmNodeArtifact(match[1]!, match[2]!, input), requestId);
    return true;
  }
  match = /^\/api\/v1\/goals\/([^/]+)\/nodes\/([^/]+)\/resume$/.exec(path);
  if (method === 'POST' && match) {
    const input = await readJsonBody(req, Schemas.goalNodeResume);
    sendJson(res, 200, await core.goals.resumeNode(match[1]!, match[2]!, input), requestId);
    return true;
  }
  match = /^\/api\/v1\/goals\/([^/]+)\/nodes\/([^/]+)\/fork$/.exec(path);
  if (method === 'POST' && match) {
    const input = await readJsonBody(req, Schemas.goalNodeFork);
    sendJson(res, 200, await core.goals.forkNodeFromCheckpoint(match[1]!, match[2]!, input), requestId);
    return true;
  }
  match = /^\/api\/v1\/goals\/([^/]+)\/nodes\/([^/]+)\/experiment$/.exec(path);
  if (method === 'POST' && match) {
    const input = await readJsonBody(req, Schemas.goalNodeExperiment);
    sendJson(res, 201, await core.goals.startNodeExperiment(match[1]!, match[2]!, input), requestId);
    return true;
  }
  match = /^\/api\/v1\/goals\/([^/]+)\/nodes\/([^/]+)\/skip$/.exec(path);
  if (method === 'POST' && match) {
    sendJson(res, 200, await core.goals.skipNode(match[1]!, match[2]!), requestId);
    return true;
  }
  match = /^\/api\/v1\/goals\/([^/]+)\/diff$/.exec(path);
  if (method === 'GET' && match) {
    sendJson(res, 200, await core.goals.getGoalDiff(match[1]!), requestId);
    return true;
  }
  match = /^\/api\/v1\/goals\/([^/]+)\/patch$/.exec(path);
  if (method === 'GET' && match) {
    const exported = await core.goals.exportGoalPatch(match[1]!);
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': `attachment; filename="${exported.filename}"`,
      'X-Request-Id': requestId,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    res.end(exported.patch, 'utf8');
    return true;
  }
  match = /^\/api\/v1\/goals\/([^/]+)\/apply-branch$/.exec(path);
  if (method === 'POST' && match) {
    const input = await readJsonBody(req, Schemas.goalApplyBranch);
    const applied = await core.goals.applyGoalToBranch(match[1]!, input.branchName, {
      decidedBy: input.decidedBy,
      allowPolicyOverride: input.allowPolicyOverride,
      overrideReason: input.overrideReason,
    });
    sendJson(res, 200, applied, requestId);
    return true;
  }
  match = /^\/api\/v1\/goals\/([^/]+)\/reduce$/.exec(path);
  if (method === 'POST' && match) {
    const input = await readJsonBody(req, Schemas.goalReduce);
    sendJson(res, 200, await core.goals.reduceGoal(match[1]!, input), requestId);
    return true;
  }
  match = /^\/api\/v1\/goals\/([^/]+)\/fix-truth$/.exec(path);
  if (method === 'POST' && match) {
    const input = await readJsonBody(req, Schemas.goalFixTruth);
    sendJson(res, 200, await core.goals.fixGoalTruth(match[1]!, input), requestId);
    return true;
  }
  match = /^\/api\/v1\/goals\/([^/]+)\/verify$/.exec(path);
  if (method === 'POST' && match) {
    sendJson(res, 200, await core.goals.verifyGoalTruth(match[1]!), requestId);
    return true;
  }
  match = /^\/api\/v1\/goals\/([^/]+)\/blind-review$/.exec(path);
  if (method === 'POST' && match) {
    const input = await readJsonBody(req, Schemas.blindReviewTrigger);
    sendJson(res, 200, await core.goals.runGoalBlindReview(match[1]!, input.reviewerHarnessId), requestId);
    return true;
  }
  match = /^\/api\/v1\/goals\/([^/]+)\/adjudications$/.exec(path);
  if (method === 'GET' && match) {
    sendJson(res, 200, { adjudications: core.listGoalAdjudications(match[1]!) }, requestId);
    return true;
  }
  if (method === 'POST' && match) {
    const input = await readJsonBody(req, Schemas.adjudicationCreate);
    sendJson(res, 201, { adjudication: core.goals.recordGoalAdjudication(match[1]!, input) }, requestId);
    return true;
  }
  match = /^\/api\/v1\/goals\/([^/]+)\/summary\.md$/.exec(path);
  if (method === 'GET' && match) {
    const exported = core.goals.getFullSummaryMarkdown(match[1]!);
    res.writeHead(200, {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': `attachment; filename="${exported.filename}"`,
      'X-Request-Id': requestId,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    res.end(exported.markdown, 'utf8');
    return true;
  }
  match = /^\/api\/v1\/goals\/([^/]+)\/stop$/.exec(path);
  if (method === 'POST' && match) {
    sendJson(res, 200, core.goals.stopGoal(match[1]!), requestId);
    return true;
  }
  match = /^\/api\/v1\/goals\/([^/]+)\/accept$/.exec(path);
  if (method === 'POST' && match) {
    const input = await readJsonBody(req, Schemas.goalAccept);
    const goalRow = core.goals.getGoal(match[1]!);
    if (goalRow.merged_tree_sha) {
      const project = core.projects.get(goalRow.project_id);
      await core.policies.ensureHardGuardAttestations({
        projectId: project.id,
        workspaceRoot: project.workspace_root,
        baseSha: goalRow.base_sha,
        treeSha: goalRow.merged_tree_sha,
        targetKind: 'goal',
        goalId: goalRow.id,
      });
    }
    const detail = core.goals.acceptGoal(match[1]!, input.decidedBy, {
      adjudication: input.adjudication,
      feedbackTag: input.feedbackTag,
      allowPolicyOverride: input.allowPolicyOverride,
      overrideReason: input.overrideReason,
    });
    sendJson(res, 200, detail, requestId);
    return true;
  }
  match = /^\/api\/v1\/goals\/([^/]+)$/.exec(path);
  if (method === 'GET' && match) {
    sendJson(res, 200, core.goals.getGoalDetail(match[1]!), requestId);
    return true;
  }

  return false;
}
