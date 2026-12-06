import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { z } from 'zod';
import type { FeishuChannelService } from '../channels/feishu/service.js';
import type { ControlPlane } from '../core/control-plane.js';
import { frameGoalProblem } from '../core/goals/problem-framer.js';
import { initDomesticPresets } from '../core/presets.js';
import { CoreError } from '../domain/errors.js';
import { attachRealtime } from './realtime.js';
import { SandboxContainerConfigSchema, Schemas } from './schemas.js';
import { loadStaticAsset, resolveStaticRoute, STATIC_SECURITY_HEADERS } from './static-assets.js';

const MAX_BODY_BYTES = 128 * 1024;
const SESSION_COOKIE_NAME = 'agentos_session';

function safeEquals(candidate: string | undefined, expected: string): boolean {
  if (!candidate || candidate.length > 256) return false;
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function readCookie(req: IncomingMessage, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return undefined;
}

async function readRawBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new CoreError(413, 'Request body too large');
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJsonBody<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  const ct = req.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
  if (ct !== 'application/json') {
    throw new CoreError(415, 'Content-Type must be application/json');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > MAX_BODY_BYTES) throw new CoreError(413, 'Request body too large');
    chunks.push(buf);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new CoreError(400, 'Invalid JSON body');
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const fieldPath = issue?.path?.length ? ` at ${issue.path.join('.')}` : '';
    throw new CoreError(422, `Validation failed${fieldPath}: ${issue?.message ?? 'invalid payload'}`);
  }
  return parsed.data;
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  requestId: string,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Request-Id': requestId,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function requireIdempotencyKey(req: IncomingMessage): string {
  const key = req.headers['idempotency-key'];
  if (typeof key !== 'string' || !/^[\w:-]{8,128}$/.test(key)) {
    throw new CoreError(400, 'Missing or invalid Idempotency-Key header');
  }
  return key;
}

export interface ServerHandle {
  server: Server;
  origin: string;
  token: string;
  instanceId: string;
  close: () => Promise<void>;
}

function validateHarnessPolicySandbox(policy: Record<string, unknown> | undefined): void {
  if (!policy) return;
  if (policy.sandboxMode !== undefined && !['worktree', 'container', 'readonly'].includes(String(policy.sandboxMode))) {
    throw new CoreError(422, 'policy.sandboxMode must be "worktree", "container", or "readonly"');
  }
  if (policy.container !== undefined) {
    const parsed = SandboxContainerConfigSchema.safeParse(policy.container);
    if (!parsed.success) {
      throw new CoreError(422, `Invalid policy.container: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
    }
  }
}

export async function startServer(
  core: ControlPlane,
  options: {
    port?: number;
    host?: string;
    token?: string;
    instanceId?: string;
    feishu?: FeishuChannelService;
    toolsRoot?: string;
    onShutdownRequested?: () => Promise<void> | void;
  } = {},
): Promise<ServerHandle> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 8765;
  const token = options.token ?? randomBytes(32).toString('base64url');
  const instanceId = options.instanceId ?? randomUUID();
  const feishu = options.feishu;
  const toolsRoot = options.toolsRoot ?? process.cwd();
  const onShutdownRequested = options.onShutdownRequested;
  const sessionSecret = randomBytes(32).toString('base64url');
  let origin = '';

  const isAuthorized = (req: IncomingMessage): boolean => {
    const reqOrigin = req.headers.origin;
    if (reqOrigin && reqOrigin !== origin) return false;
    const authHeader = req.headers.authorization;
    const bearer = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
    if (safeEquals(bearer, token)) return true;
    const cookieVal = readCookie(req, SESSION_COOKIE_NAME);
    return safeEquals(cookieVal, sessionSecret);
  };

  const server = createServer(async (req, res) => {
    const requestId = randomUUID();
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    const path = url.pathname;
    const method = req.method ?? 'GET';

    try {
      // Static Web Workbench UI assets (explicit allowlist manifest + strict CSP)
      const staticSpec = method === 'GET' ? resolveStaticRoute(path) : undefined;
      if (staticSpec) {
        const bytes = await loadStaticAsset(staticSpec.file);
        if (!bytes) {
          sendJson(res, 404, { error: 'Workbench UI assets not found', requestId }, requestId);
          return;
        }
        res.writeHead(200, {
          'Content-Type': staticSpec.mime,
          ...STATIC_SECURITY_HEADERS,
        });
        res.end(bytes);
        return;
      }

      if (method === 'GET' && path === '/favicon.ico') {
        res.writeHead(204, { 'Cache-Control': 'public, max-age=86400' });
        res.end();
        return;
      }

      if (!path.startsWith('/api/')) {
        sendJson(res, 404, { error: 'Not found', requestId }, requestId);
        return;
      }

      if (method === 'GET' && path === '/api/v1/health') {
        sendJson(res, 200, { ok: true, version: '0.1.0', instanceId }, requestId);
        return;
      }

      // Browser cookie login & logout
      if (method === 'POST' && path === '/api/v1/login') {
        const reqOrigin = req.headers.origin;
        if (reqOrigin && reqOrigin !== origin) {
          core.audit.denied('http', path, 'untrusted_origin', { requestId });
          sendJson(res, 403, { error: 'Untrusted origin', requestId }, requestId);
          return;
        }
        const input = await readJsonBody(req, Schemas.login);
        if (!safeEquals(input.token, token)) {
          core.audit.denied('http', path, 'invalid_access_code', { requestId });
          sendJson(res, 401, { error: 'Invalid access token', requestId }, requestId);
          return;
        }
        sendJson(res, 200, { ok: true }, requestId, {
          'Set-Cookie': `${SESSION_COOKIE_NAME}=${sessionSecret}; HttpOnly; SameSite=Strict; Path=/`,
        });
        return;
      }

      if (method === 'POST' && path === '/api/v1/logout') {
        sendJson(res, 200, { ok: true }, requestId, {
          'Set-Cookie': `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
        });
        return;
      }

      // Optional signed Feishu HTTP webhook callback (verified by Feishu signature/token, fail-closed if unconfigured)
      if (method === 'POST' && path === '/api/v1/channels/feishu/callback') {
        if (!feishu) {
          sendJson(res, 503, { error: 'Feishu channel is not configured', requestId }, requestId);
          return;
        }
        const rawBody = await readRawBody(req);
        const result = await feishu.handleHttpWebhook(rawBody, {
          timestamp: typeof req.headers['x-lark-request-timestamp'] === 'string' ? req.headers['x-lark-request-timestamp'] : undefined,
          nonce: typeof req.headers['x-lark-request-nonce'] === 'string' ? req.headers['x-lark-request-nonce'] : undefined,
          signature: typeof req.headers['x-lark-signature'] === 'string' ? req.headers['x-lark-signature'] : undefined,
        });
        sendJson(res, 200, result, requestId);
        return;
      }

      if (!isAuthorized(req)) {
        core.audit.denied('http', path, 'auth_required', { requestId });
        sendJson(res, 401, { error: 'Unauthorized', requestId }, requestId);
        return;
      }

      if (method === 'GET' && path === '/api/v1/session') {
        sendJson(res, 200, { ok: true, instanceId }, requestId);
        return;
      }

      if (method === 'POST' && path === '/api/v1/system/shutdown') {
        if (!onShutdownRequested) {
          sendJson(res, 409, { error: 'Graceful remote shutdown is not enabled for this server instance', requestId }, requestId);
          return;
        }
        sendJson(res, 202, { ok: true, shuttingDown: true, instanceId }, requestId);
        setImmediate(() => {
          void Promise.resolve(onShutdownRequested()).catch(() => {});
        });
        return;
      }

      if (method === 'GET' && path === '/api/v1/system/storage') {
        sendJson(res, 200, { storage: await core.worktrees.inspectWithSandbox() }, requestId);
        return;
      }
      if (method === 'GET' && path === '/api/v1/system/sandbox') {
        const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
        const status = await core.getSandboxStatus({ refresh });
        sendJson(res, 200, status, requestId);
        return;
      }
      if (method === 'POST' && path === '/api/v1/system/sandbox/gc') {
        const input = await readJsonBody(req, Schemas.sandboxGc);
        const resGc = await core.gcSandboxes({ dryRun: input.dryRun });
        sendJson(res, 200, resGc, requestId);
        return;
      }
      if (method === 'POST' && path === '/api/v1/system/worktrees/gc') {
        const input = await readJsonBody(req, Schemas.worktreeGc);
        const result = await core.worktrees.gc({ ...input, trigger: 'manual' });
        sendJson(res, 200, { result, storage: await core.worktrees.inspectWithSandbox() }, requestId);
        return;
      }
      if (method === 'POST' && path === '/api/v1/system/worktrees/config') {
        const input = await readJsonBody(req, Schemas.worktreeGcConfig);
        const config = core.worktrees.updateConfig(input);
        sendJson(res, 200, { config, storage: await core.worktrees.inspectWithSandbox() }, requestId);
        return;
      }

      if (method === 'GET' && path === '/api/v1/system/backups') {
        sendJson(res, 200, core.backups.list(), requestId);
        return;
      }
      if (method === 'POST' && path === '/api/v1/system/backups') {
        const created = core.backups.create(core.storage.db);
        sendJson(res, 201, { ...created, backups: core.backups.list() }, requestId);
        return;
      }
      let sysMatch = /^\/api\/v1\/system\/backups\/([^/]+)\/verify$/.exec(path);
      if (method === 'POST' && sysMatch) {
        const result = core.backups.verify(decodeURIComponent(sysMatch[1]!));
        sendJson(res, result.ok ? 200 : 422, result, requestId);
        return;
      }
      sysMatch = /^\/api\/v1\/system\/backups\/([^/]+)\/restore$/.exec(path);
      if (method === 'POST' && sysMatch) {
        const input = await readJsonBody(req, Schemas.backupRestore);
        const result = core.backups.restore(decodeURIComponent(sysMatch[1]!), input.targetDir);
        sendJson(res, 200, result, requestId);
        return;
      }

      if (method === 'GET' && path === '/api/v1/digest') {
        const projectId = url.searchParams.get('projectId') ?? url.searchParams.get('project') ?? undefined;
        sendJson(res, 200, { digest: core.buildAttentionDigest(projectId) }, requestId);
        return;
      }

      if (method === 'GET' && path === '/api/v1/overview') {
        sendJson(res, 200, {
          info: core.runtimeInfo(),
          sandbox: {
            backend: core.sandbox.t1.backend,
            wslDistro: core.sandbox.wslDistro,
            instanceTag: core.sandbox.instanceTag,
            health: core.sandbox.getCachedT1Health(),
            securityBoundary: core.sandbox.securityBoundary,
          },
          feishu: feishu ? feishu.getStatus() : { configured: false },
          projects: core.projects.list(),
          harnesses: core.harnesses.list(),
          capabilities: core.harnesses.listCapabilities(),
          agents: core.agents.list(),
          tasks: core.listTasks(),
          pendingTodos: core.listPendingTodos(),
          schedules: core.scheduler.list(),
          evalSuites: core.evals.listSuites(),
          goals: core.goals.listGoals(),
          digest: core.buildAttentionDigest(),
          cursor: core.events.bounds().latest,
        }, requestId);
        return;
      }

      if (method === 'GET' && path === '/api/v1/channels/feishu/status') {
        sendJson(res, 200, { feishu: feishu ? feishu.getStatus() : { configured: false } }, requestId);
        return;
      }
      if (method === 'GET' && path === '/api/v1/channels/feishu/chats') {
        if (!feishu) throw new CoreError(503, 'Feishu channel is not configured');
        sendJson(res, 200, { chats: await feishu.listChats() }, requestId);
        return;
      }
      if (method === 'POST' && path === '/api/v1/channels/feishu/target') {
        if (!feishu) throw new CoreError(503, 'Feishu channel is not configured');
        const input = await readJsonBody(req, Schemas.feishuTarget);
        const target = feishu.setTarget(input);
        let testMessageId: string | undefined;
        if (input.testSend) {
          testMessageId = (await feishu.sendTestNotification()).messageId;
        }
        const flushed = await feishu.flushOutbox();
        sendJson(res, 200, { target, testMessageId, flushed, feishu: feishu.getStatus() }, requestId);
        return;
      }
      if (method === 'POST' && path === '/api/v1/channels/feishu/flush') {
        if (!feishu) throw new CoreError(503, 'Feishu channel is not configured');
        const result = await feishu.flushOutbox();
        sendJson(res, 200, { result, feishu: feishu.getStatus() }, requestId);
        return;
      }

      if (method === 'GET' && path === '/api/v1/projects') {
        sendJson(res, 200, { projects: core.projects.list() }, requestId);
        return;
      }
      if (method === 'POST' && path === '/api/v1/projects') {
        const input = await readJsonBody(req, Schemas.projectCreate);
        const project = await core.registerProject(input.path, input.name);
        sendJson(res, 201, { project }, requestId);
        return;
      }
      let match = /^\/api\/v1\/projects\/([^/]+)\/rename$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.projectRename);
        const project = core.projects.rename(match[1]!, input.version, input.name);
        sendJson(res, 200, { project }, requestId);
        return;
      }
      match = /^\/api\/v1\/projects\/([^/]+)\/truth-profile$/.exec(path);
      if (method === 'GET' && match) {
        sendJson(res, 200, core.getProjectTruthProfile(match[1]!), requestId);
        return;
      }
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.projectTruthProfile);
        const { version, ...patch } = input;
        const updated = core.updateProjectTruthProfile(match[1]!, version, patch);
        sendJson(res, 200, updated, requestId);
        return;
      }
      match = /^\/api\/v1\/projects\/([^/]+)\/skills\/read$/.exec(path);
      if (method === 'POST' && match) {
        const ref = await readJsonBody(req, Schemas.skillRead);
        const skill = await core.readProjectSkill(match[1]!, ref);
        sendJson(res, 200, { skill }, requestId);
        return;
      }
      match = /^\/api\/v1\/projects\/([^/]+)\/skills$/.exec(path);
      if (method === 'GET' && match) {
        const skills = await core.listProjectSkills(match[1]!);
        sendJson(res, 200, { skills }, requestId);
        return;
      }

      if (method === 'GET' && path === '/api/v1/harnesses/capabilities') {
        const harnessId = url.searchParams.get('harness') ?? undefined;
        sendJson(res, 200, { capabilities: core.harnesses.listCapabilities(harnessId) }, requestId);
        return;
      }
      if (method === 'GET' && path === '/api/v1/harnesses') {
        sendJson(res, 200, { harnesses: core.harnesses.list() }, requestId);
        return;
      }
      if (method === 'POST' && path === '/api/v1/harnesses/init-presets') {
        const input = await readJsonBody(req, Schemas.initPresets);
        const result = await initDomesticPresets(core, { toolsRoot, ...input });
        sendJson(res, 200, {
          items: result.items,
          harnesses: core.harnesses.list(),
          capabilities: core.harnesses.listCapabilities(),
        }, requestId);
        return;
      }
      if (method === 'POST' && path === '/api/v1/harnesses') {
        const input = await readJsonBody(req, Schemas.harnessCreate);
        validateHarnessPolicySandbox(input.policy);
        const harness = core.harnesses.create(input);
        sendJson(res, 201, { harness }, requestId);
        return;
      }
      match = /^\/api\/v1\/harnesses\/([^/]+)\/probe$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.probeHarness);
        const result = await core.probeHarnessCapabilities(match[1]!, input);
        sendJson(res, 200, { ok: result.report.ok, report: result.report, capabilities: result.capabilities }, requestId);
        return;
      }
      match = /^\/api\/v1\/harnesses\/([^/]+)\/capabilities$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.capabilitiesRecord);
        const capabilities = core.harnesses.recordCapabilities({ harnessId: match[1]!, ...input });
        sendJson(res, 200, { capabilities }, requestId);
        return;
      }
      match = /^\/api\/v1\/harnesses\/([^/]+)$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.harnessUpdate);
        if (input.policy) validateHarnessPolicySandbox(input.policy);
        const harness = core.harnesses.update(match[1]!, input.version, input);
        sendJson(res, 200, { harness }, requestId);
        return;
      }
      if (method === 'DELETE' && match) {
        const cur = core.harnesses.current(match[1]!);
        const harness = cur.enabled
          ? core.harnesses.update(cur.harnessId, cur.version, { enabled: false })
          : cur;
        sendJson(res, 200, { harness, disabled: true }, requestId);
        return;
      }

      if (method === 'GET' && path === '/api/v1/agents') {
        const projectId = url.searchParams.get('project') ?? undefined;
        sendJson(res, 200, { agents: core.agents.list(projectId) }, requestId);
        return;
      }
      if (method === 'POST' && path === '/api/v1/agents') {
        const input = await readJsonBody(req, Schemas.agentCreate);
        const agent = core.agents.create(input);
        sendJson(res, 201, { agent }, requestId);
        return;
      }
      match = /^\/api\/v1\/agents\/([^/]+)$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.agentUpdate);
        const agent = core.agents.update(match[1]!, input.version, input);
        sendJson(res, 200, { agent }, requestId);
        return;
      }

      if (method === 'GET' && path === '/api/v1/tasks') {
        const projectId = url.searchParams.get('project') ?? undefined;
        sendJson(res, 200, { tasks: core.listTasks(projectId) }, requestId);
        return;
      }
      if (method === 'POST' && path === '/api/v1/tasks') {
        const key = requireIdempotencyKey(req);
        const input = await readJsonBody(req, Schemas.taskCreate);
        const result = await core.submitTask(input, key);
        sendJson(res, 202, result, requestId);
        return;
      }
      if (method === 'POST' && path === '/api/v1/tasks/batch-accept-green') {
        const input = await readJsonBody(req, Schemas.batchAcceptGreen);
        const result = core.batchAcceptGreen(input);
        sendJson(res, 200, result, requestId);
        return;
      }
      match = /^\/api\/v1\/tasks\/([^/]+)\/experiments$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.experimentCreate);
        const result = await core.createExperimentGroup(match[1]!, input.variants, input.createdBy, input.maxSlots);
        sendJson(res, 202, result, requestId);
        return;
      }
      match = /^\/api\/v1\/tasks\/([^/]+)\/accept$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.acceptDelivery);
        const result = core.acceptDelivery(match[1]!, input.runId, input.decidedBy, input.feedbackTag, {
          adjudication: input.adjudication,
        });
        sendJson(res, 200, result, requestId);
        return;
      }
      match = /^\/api\/v1\/tasks\/([^/]+)$/.exec(path);
      if (method === 'GET' && match) {
        sendJson(res, 200, core.getTaskDetail(match[1]!), requestId);
        return;
      }

      match = /^\/api\/v1\/blobs\/([^/]+)$/.exec(path);
      if (method === 'GET' && match) {
        const blob = core.readBlobText(decodeURIComponent(match[1]!));
        sendJson(res, 200, blob, requestId);
        return;
      }

      match = /^\/api\/v1\/runs\/([^/]+)\/events$/.exec(path);
      if (method === 'GET' && match) {
        sendJson(res, 200, { events: core.listRunEvents(match[1]!) }, requestId);
        return;
      }
      match = /^\/api\/v1\/runs\/([^/]+)\/diff$/.exec(path);
      if (method === 'GET' && match) {
        sendJson(res, 200, await core.getRunDiff(match[1]!), requestId);
        return;
      }
      match = /^\/api\/v1\/runs\/([^/]+)\/patch$/.exec(path);
      if (method === 'GET' && match) {
        const exported = await core.exportRunPatch(match[1]!);
        res.writeHead(200, {
          'Content-Type': 'text/x-diff; charset=utf-8',
          'Content-Disposition': `attachment; filename="${exported.filename}"`,
          'X-Request-Id': requestId,
          'X-Run-Base': exported.runBase,
          'X-Tree-Sha': exported.treeSha,
          'Cache-Control': 'no-store',
        });
        res.end(exported.patch);
        return;
      }
      match = /^\/api\/v1\/runs\/([^/]+)\/apply-branch$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.applyBranch);
        sendJson(res, 200, await core.applyRunToBranch(match[1]!, input), requestId);
        return;
      }
      match = /^\/api\/v1\/runs\/([^/]+)\/fork$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.forkRun);
        sendJson(res, 202, await core.forkFromCheckpoint(match[1]!, input), requestId);
        return;
      }
      match = /^\/api\/v1\/runs\/([^/]+)\/resume$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.resumeRun);
        sendJson(res, 202, await core.resumeInterruptedRun(match[1]!, input.instruction), requestId);
        return;
      }
      match = /^\/api\/v1\/runs\/([^/]+)\/stop$/.exec(path);
      if (method === 'POST' && match) {
        core.stopRun(match[1]!);
        sendJson(res, 200, { stopped: true }, requestId);
        return;
      }
      match = /^\/api\/v1\/runs\/([^/]+)\/verify$/.exec(path);
      if (method === 'POST' && match) {
        const verdict = await core.verifyRunTruth(match[1]!);
        sendJson(res, 200, { verdict }, requestId);
        return;
      }
      match = /^\/api\/v1\/runs\/([^/]+)\/blind-review$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.blindReviewTrigger);
        const verdict = await core.runBlindReviewForRun(match[1]!, input.reviewerHarnessId);
        sendJson(res, 200, { verdict }, requestId);
        return;
      }
      match = /^\/api\/v1\/runs\/([^/]+)\/adjudications$/.exec(path);
      if (method === 'GET' && match) {
        sendJson(res, 200, { adjudications: core.listRunAdjudications(match[1]!) }, requestId);
        return;
      }
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.adjudicationCreate);
        const adjudication = core.recordRunAdjudication(match[1]!, input);
        sendJson(res, 201, { adjudication }, requestId);
        return;
      }
      match = /^\/api\/v1\/runs\/([^/]+)$/.exec(path);
      if (method === 'GET' && match) {
        sendJson(res, 200, { run: core.getRun(match[1]!) }, requestId);
        return;
      }

      if (method === 'GET' && path === '/api/v1/approvals') {
        const projectId = url.searchParams.get('project') ?? undefined;
        sendJson(res, 200, { approvals: core.listPendingTodos(projectId) }, requestId);
        return;
      }
      match = /^\/api\/v1\/approvals\/([^/]+)\/decide$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.decideApproval);
        const approval = core.decideApproval(match[1]!, input.digest, input.decision, input.decidedBy, input.feedbackTag);
        sendJson(res, 200, { approval }, requestId);
        return;
      }

      if (method === 'GET' && path === '/api/v1/schedules') {
        sendJson(res, 200, { schedules: core.scheduler.list() }, requestId);
        return;
      }
      if (method === 'POST' && path === '/api/v1/schedules') {
        const key = requireIdempotencyKey(req);
        const input = await readJsonBody(req, Schemas.scheduleCreate);
        const created = core.scheduler.create(input.template, input.rule, key);
        sendJson(res, 201, created, requestId);
        return;
      }
      match = /^\/api\/v1\/schedules\/([^/]+)\/action$/.exec(path);
      if (method === 'POST' && match) {
        const key = requireIdempotencyKey(req);
        const input = await readJsonBody(req, Schemas.scheduleAction);
        sendJson(res, 200, core.scheduler.action(match[1]!, input.action, key), requestId);
        return;
      }

      if (method === 'GET' && path === '/api/v1/evals/suites') {
        const projectId = url.searchParams.get('project') ?? undefined;
        sendJson(res, 200, { suites: core.evals.listSuites(projectId) }, requestId);
        return;
      }
      if (method === 'POST' && path === '/api/v1/evals/suites') {
        const input = await readJsonBody(req, Schemas.evalSuiteCreate);
        const created = core.evals.createSuite(input);
        sendJson(res, 201, created, requestId);
        return;
      }
      match = /^\/api\/v1\/evals\/suites\/([^/]+)\/cases$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.evalCaseAdd);
        const evalCase = 'fromTaskId' in input
          ? await core.evals.importCaseFromTask(match[1]!, input.fromTaskId, input.checks)
          : core.evals.addCase(match[1]!, input);
        sendJson(res, 201, { evalCase }, requestId);
        return;
      }
      match = /^\/api\/v1\/evals\/suites\/([^/]+)\/run$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.evalBatchRun);
        const started = await core.evals.runBatch(match[1]!, input);
        sendJson(res, 202, started, requestId);
        return;
      }
      match = /^\/api\/v1\/evals\/suites\/([^/]+)$/.exec(path);
      if (method === 'GET' && match) {
        sendJson(res, 200, core.evals.getSuiteDetail(match[1]!), requestId);
        return;
      }
      match = /^\/api\/v1\/evals\/batches\/([^/]+)\/grade$/.exec(path);
      if (method === 'POST' && match) {
        sendJson(res, 200, await core.evals.gradeBatch(match[1]!), requestId);
        return;
      }
      match = /^\/api\/v1\/evals\/batches\/([^/]+)\/cancel$/.exec(path);
      if (method === 'POST' && match) {
        sendJson(res, 200, core.evals.cancelBatch(match[1]!, 'owner'), requestId);
        return;
      }
      match = /^\/api\/v1\/evals\/batches\/([^/]+)$/.exec(path);
      if (method === 'GET' && match) {
        sendJson(res, 200, await core.evals.getBatchReport(match[1]!), requestId);
        return;
      }

      if (method === 'GET' && path === '/api/v1/goals') {
        const projectId = url.searchParams.get('project') ?? url.searchParams.get('projectId') ?? undefined;
        sendJson(res, 200, { goals: core.goals.listGoals(projectId) }, requestId);
        return;
      }
      if (method === 'POST' && path === '/api/v1/goals/frame') {
        const input = await readJsonBody(req, Schemas.goalFrame);
        sendJson(res, 200, frameGoalProblem(input), requestId);
        return;
      }
      if (method === 'POST' && path === '/api/v1/goals') {
        const input = await readJsonBody(req, Schemas.goalCreate);
        const detail = await core.goals.createGoal(input);
        sendJson(res, 201, detail, requestId);
        return;
      }
      match = /^\/api\/v1\/goals\/([^/]+)\/plan$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.goalPlan);
        const planned = await core.goals.planGoal(match[1]!, input);
        sendJson(res, 200, planned, requestId);
        return;
      }
      match = /^\/api\/v1\/goals\/([^/]+)\/blueprint$/.exec(path);
      if (method === 'POST' && match) {
        const { version, ...rest } = await readJsonBody(req, Schemas.goalBlueprintUpdate);
        const detail = core.goals.updateBlueprint(match[1]!, version, rest);
        sendJson(res, 200, detail, requestId);
        return;
      }
      match = /^\/api\/v1\/goals\/([^/]+)\/approve$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.goalApprove);
        const detail = await core.goals.approveAndStart(match[1]!, input.version);
        sendJson(res, 200, detail, requestId);
        return;
      }
      match = /^\/api\/v1\/goals\/([^/]+)\/nodes\/([^/]+)\/retry$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.goalNodeRetry);
        const detail = await core.goals.retryNode(match[1]!, match[2]!, input);
        sendJson(res, 200, detail, requestId);
        return;
      }
      match = /^\/api\/v1\/goals\/([^/]+)\/nodes\/([^/]+)\/confirm$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.goalNodeConfirm);
        const detail = await core.goals.confirmNodeArtifact(match[1]!, match[2]!, input);
        sendJson(res, 200, detail, requestId);
        return;
      }
      match = /^\/api\/v1\/goals\/([^/]+)\/nodes\/([^/]+)\/resume$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.goalNodeResume);
        const resumed = await core.goals.resumeNode(match[1]!, match[2]!, input);
        sendJson(res, 200, resumed, requestId);
        return;
      }
      match = /^\/api\/v1\/goals\/([^/]+)\/nodes\/([^/]+)\/fork$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.goalNodeFork);
        const forked = await core.goals.forkNodeFromCheckpoint(match[1]!, match[2]!, input);
        sendJson(res, 200, forked, requestId);
        return;
      }
      match = /^\/api\/v1\/goals\/([^/]+)\/nodes\/([^/]+)\/experiment$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.goalNodeExperiment);
        const started = await core.goals.startNodeExperiment(match[1]!, match[2]!, input);
        sendJson(res, 201, started, requestId);
        return;
      }
      match = /^\/api\/v1\/goals\/([^/]+)\/nodes\/([^/]+)\/skip$/.exec(path);
      if (method === 'POST' && match) {
        const detail = await core.goals.skipNode(match[1]!, match[2]!);
        sendJson(res, 200, detail, requestId);
        return;
      }
      match = /^\/api\/v1\/goals\/([^/]+)\/diff$/.exec(path);
      if (method === 'GET' && match) {
        const diff = await core.goals.getGoalDiff(match[1]!);
        sendJson(res, 200, diff, requestId);
        return;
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
        return;
      }
      match = /^\/api\/v1\/goals\/([^/]+)\/apply-branch$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.goalApplyBranch);
        const applied = await core.goals.applyGoalToBranch(match[1]!, input.branchName);
        sendJson(res, 200, applied, requestId);
        return;
      }
      match = /^\/api\/v1\/goals\/([^/]+)\/reduce$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.goalReduce);
        const detail = await core.goals.reduceGoal(match[1]!, input);
        sendJson(res, 200, detail, requestId);
        return;
      }
      match = /^\/api\/v1\/goals\/([^/]+)\/fix-truth$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.goalFixTruth);
        const detail = await core.goals.fixGoalTruth(match[1]!, input);
        sendJson(res, 200, detail, requestId);
        return;
      }
      match = /^\/api\/v1\/goals\/([^/]+)\/verify$/.exec(path);
      if (method === 'POST' && match) {
        const detail = await core.goals.verifyGoalTruth(match[1]!);
        sendJson(res, 200, detail, requestId);
        return;
      }
      match = /^\/api\/v1\/goals\/([^/]+)\/blind-review$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.blindReviewTrigger);
        const detail = await core.goals.runGoalBlindReview(match[1]!, input.reviewerHarnessId);
        sendJson(res, 200, detail, requestId);
        return;
      }
      match = /^\/api\/v1\/goals\/([^/]+)\/adjudications$/.exec(path);
      if (method === 'GET' && match) {
        sendJson(res, 200, { adjudications: core.listGoalAdjudications(match[1]!) }, requestId);
        return;
      }
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.adjudicationCreate);
        const adjudication = core.goals.recordGoalAdjudication(match[1]!, input);
        sendJson(res, 201, { adjudication }, requestId);
        return;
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
        return;
      }
      match = /^\/api\/v1\/goals\/([^/]+)\/stop$/.exec(path);
      if (method === 'POST' && match) {
        const detail = core.goals.stopGoal(match[1]!);
        sendJson(res, 200, detail, requestId);
        return;
      }
      match = /^\/api\/v1\/goals\/([^/]+)\/accept$/.exec(path);
      if (method === 'POST' && match) {
        const input = await readJsonBody(req, Schemas.goalAccept);
        const detail = core.goals.acceptGoal(match[1]!, input.decidedBy, {
          adjudication: input.adjudication,
          feedbackTag: input.feedbackTag,
        });
        sendJson(res, 200, detail, requestId);
        return;
      }
      match = /^\/api\/v1\/goals\/([^/]+)$/.exec(path);
      if (method === 'GET' && match) {
        sendJson(res, 200, core.goals.getGoalDetail(match[1]!), requestId);
        return;
      }

      if (method === 'GET' && path === '/api/v1/events') {
        const after = Number(url.searchParams.get('after') ?? '0');
        const limit = Number(url.searchParams.get('limit') ?? '100');
        const projects = url.searchParams.getAll('project');
        sendJson(res, 200, core.events.listAfter(after, limit, projects), requestId);
        return;
      }

      if (method === 'GET' && path === '/api/v1/audit') {
        const limit = Number(url.searchParams.get('limit') ?? '50');
        sendJson(res, 200, { entries: core.audit.list(limit) }, requestId);
        return;
      }

      sendJson(res, 404, { error: 'Not Found', requestId }, requestId);
    } catch (error) {
      if (error instanceof CoreError) {
        if (error.denial) core.audit.denied('http', path, error.denial, { requestId });
        sendJson(
          res,
          error.status,
          { error: error.message, denial: error.denial, ...(error.code ? { code: error.code } : {}), requestId },
          requestId,
        );
        return;
      }
      sendJson(res, 500, { error: error instanceof Error ? error.message : 'Internal error', requestId }, requestId);
    }
  });

  const closeRealtime = attachRealtime(server, core, isAuthorized);

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(port, host, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  origin = `http://${host}:${actualPort}`;

  return {
    server,
    origin,
    token,
    instanceId,
    close: async () => {
      closeRealtime();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}
