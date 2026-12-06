import type { PolicyRulePriority, PolicyRuleState } from '../../domain/types.js';
import { Schemas } from '../schemas.js';
import type { RouteContext } from './evals.js';

const VALID_STATES = new Set<string>(['all', 'draft', 'active', 'stale_review', 'retired', 'rolled_back']);
const VALID_PRIORITIES = new Set<string>(['P1', 'P2', 'P3', 'P4']);

export async function handlePolicyRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, method, path, url, requestId, core, readJsonBody, sendJson } = ctx;
  if (path !== '/api/v1/policies' && !path.startsWith('/api/v1/policies/')) return false;

  if (method === 'GET' && path === '/api/v1/policies') {
    const projectId = url.searchParams.get('project') ?? url.searchParams.get('projectId') ?? undefined;
    const rawState = url.searchParams.get('state') ?? undefined;
    const rawPriority = url.searchParams.get('priority') ?? undefined;
    const limitParam = url.searchParams.get('limit');
    const state = rawState && VALID_STATES.has(rawState) ? (rawState as PolicyRuleState | 'all') : undefined;
    const priority = rawPriority && VALID_PRIORITIES.has(rawPriority) ? (rawPriority as PolicyRulePriority) : undefined;
    const limit = limitParam ? Number(limitParam) : undefined;
    const rules = core.policies.listRules({ projectId, state, priority, limit });
    const summary = core.policies.getDigestSummary(projectId);
    sendJson(res, 200, { rules, summary }, requestId);
    return true;
  }

  if (method === 'POST' && path === '/api/v1/policies/draft') {
    const input = await readJsonBody(req, Schemas.policyDraft);
    const rule = await core.policies.draftRule(input);
    sendJson(res, 201, { rule }, requestId);
    return true;
  }

  if (method === 'POST' && path === '/api/v1/policies/sweep-stale') {
    const projectId = url.searchParams.get('project') ?? url.searchParams.get('projectId') ?? undefined;
    const flagged = core.policies.sweepStaleRules(projectId);
    sendJson(res, 200, { flagged, count: flagged.length }, requestId);
    return true;
  }

  let match = /^\/api\/v1\/policies\/([^/]+)\/edit$/.exec(path);
  if (method === 'POST' && match) {
    const input = await readJsonBody(req, Schemas.policyEdit);
    const rule = core.policies.editDraft(match[1]!, input);
    sendJson(res, 200, { rule }, requestId);
    return true;
  }

  match = /^\/api\/v1\/policies\/([^/]+)\/counterfactual$/.exec(path);
  if (method === 'POST' && match) {
    const input = await readJsonBody(req, Schemas.policyCounterfactual);
    const result = await core.policies.runCounterfactual(match[1]!, input);
    sendJson(res, 200, result, requestId);
    return true;
  }

  match = /^\/api\/v1\/policies\/([^/]+)\/activate$/.exec(path);
  if (method === 'POST' && match) {
    const input = await readJsonBody(req, Schemas.policyActivate);
    const rule = core.policies.activateRule(match[1]!, input);
    sendJson(res, 200, { rule }, requestId);
    return true;
  }

  match = /^\/api\/v1\/policies\/([^/]+)\/rollback$/.exec(path);
  if (method === 'POST' && match) {
    const input = await readJsonBody(req, Schemas.policyRollback);
    const result = core.policies.rollbackRule(match[1]!, input);
    sendJson(res, 200, result, requestId);
    return true;
  }

  match = /^\/api\/v1\/policies\/([^/]+)\/retire$/.exec(path);
  if (method === 'POST' && match) {
    const input = await readJsonBody(req, Schemas.policyRetire);
    const rule = core.policies.retireRule(match[1]!, input);
    sendJson(res, 200, { rule }, requestId);
    return true;
  }

  match = /^\/api\/v1\/policies\/([^/]+)$/.exec(path);
  if (method === 'GET' && match) {
    const detail = core.policies.getRuleDetail(match[1]!);
    sendJson(res, 200, detail, requestId);
    return true;
  }

  return false;
}
