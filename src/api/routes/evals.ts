import type { IncomingMessage, ServerResponse } from 'node:http';
import type { z } from 'zod';
import type { ControlPlane } from '../../core/control-plane.js';
import { CoreError } from '../../domain/errors.js';
import { Schemas } from '../schemas.js';

export interface RouteContext {
  req: IncomingMessage;
  res: ServerResponse;
  method: string;
  path: string;
  url: URL;
  requestId: string;
  core: ControlPlane;
  readJsonBody: <T>(req: IncomingMessage, schema: z.ZodType<T>) => Promise<T>;
  sendJson: (
    res: ServerResponse,
    status: number,
    body: unknown,
    requestId: string,
    extraHeaders?: Record<string, string>,
  ) => void;
}

export async function handleEvalRoutes(ctx: RouteContext): Promise<boolean> {
  const { req, res, method, path, url, requestId, core, readJsonBody, sendJson } = ctx;
  if (!path.startsWith('/api/v1/evals/')) return false;

  if (method === 'GET' && path === '/api/v1/evals/suites') {
    const projectId = url.searchParams.get('project') ?? undefined;
    sendJson(res, 200, { suites: core.evals.listSuites(projectId) }, requestId);
    return true;
  }
  if (method === 'POST' && path === '/api/v1/evals/suites') {
    const input = await readJsonBody(req, Schemas.evalSuiteCreate);
    const created = core.evals.createSuite(input);
    sendJson(res, 201, created, requestId);
    return true;
  }
  if (method === 'GET' && path === '/api/v1/evals/compare') {
    const baseline = url.searchParams.get('baseline')?.trim() ?? '';
    const candidate = url.searchParams.get('candidate')?.trim() ?? '';
    if (!baseline || !candidate) {
      throw new CoreError(422, 'Query parameters "baseline" and "candidate" batch IDs are required');
    }
    const comparison = await core.evals.compareBatches(baseline, candidate);
    sendJson(res, 200, comparison, requestId);
    return true;
  }

  let match = /^\/api\/v1\/evals\/suites\/([^/]+)\/cases$/.exec(path);
  if (method === 'POST' && match) {
    const input = await readJsonBody(req, Schemas.evalCaseAdd);
    const evalCase = 'fromTaskId' in input
      ? await core.evals.importCaseFromTask(match[1]!, input.fromTaskId, input.checks, input.split)
      : core.evals.addCase(match[1]!, input);
    sendJson(res, 201, { evalCase }, requestId);
    return true;
  }
  match = /^\/api\/v1\/evals\/cases\/([^/]+)\/split$/.exec(path);
  if (method === 'POST' && match) {
    const input = await readJsonBody(req, Schemas.evalCaseSplitUpdate);
    const evalCase = core.evals.updateCaseSplit(match[1]!, input.split);
    sendJson(res, 200, { evalCase }, requestId);
    return true;
  }
  match = /^\/api\/v1\/evals\/suites\/([^/]+)\/run$/.exec(path);
  if (method === 'POST' && match) {
    const input = await readJsonBody(req, Schemas.evalBatchRun);
    const started = await core.evals.runBatch(match[1]!, input);
    sendJson(res, 202, started, requestId);
    return true;
  }
  match = /^\/api\/v1\/evals\/suites\/([^/]+)$/.exec(path);
  if (method === 'GET' && match) {
    sendJson(res, 200, core.evals.getSuiteDetail(match[1]!), requestId);
    return true;
  }
  match = /^\/api\/v1\/evals\/batches\/([^/]+)\/grade$/.exec(path);
  if (method === 'POST' && match) {
    sendJson(res, 200, await core.evals.gradeBatch(match[1]!), requestId);
    return true;
  }
  match = /^\/api\/v1\/evals\/batches\/([^/]+)\/cancel$/.exec(path);
  if (method === 'POST' && match) {
    sendJson(res, 200, core.evals.cancelBatch(match[1]!, 'owner'), requestId);
    return true;
  }
  match = /^\/api\/v1\/evals\/batches\/([^/]+)$/.exec(path);
  if (method === 'GET' && match) {
    sendJson(res, 200, await core.evals.getBatchReport(match[1]!), requestId);
    return true;
  }

  return false;
}
