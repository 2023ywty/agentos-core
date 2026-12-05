import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { startServer } from '../src/api/server.js';
import { STATIC_JS_MODULES } from '../src/api/static-assets.js';
import { ControlPlane } from '../src/core/control-plane.js';
import { RuntimeAdapterRegistry } from '../src/runtime/adapter.js';
import { FakeDeterministicAdapter } from '../src/runtime/fake-adapter.js';
import { openStorage } from '../src/storage/database.js';
import { runGit } from '../src/workspace/safe-git.js';

describe('Web Workbench API, Cookie Auth, Static Assets & Skills/Schedule Contracts', () => {
  it('serves CSP-hardened UI assets, authenticates via HttpOnly cookie + WS, and supports full workbench endpoints', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-wb-'));
    const repo = join(root, 'wb-repo');
    mkdirSync(join(repo, '.agents', 'skills', 'testing'), { recursive: true });
    mkdirSync(join(repo, '.agents', 'skills', 'uncommitted'), { recursive: true });
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.email', 'wb@agentos.local']);
    await runGit(repo, ['config', 'user.name', 'Workbench Test']);
    writeFileSync(join(repo, 'app.ts'), 'export const v = 1;\n', 'utf8');
    writeFileSync(
      join(repo, '.agents', 'skills', 'testing', 'SKILL.md'),
      '# Testing Skill\nAlways run unit tests before delivery.\n',
      'utf8',
    );
    await runGit(repo, ['add', '-A']);
    await runGit(repo, ['commit', '-m', 'init']);
    // Uncommitted skill must NOT be discovered by Git HEAD skill reader
    writeFileSync(join(repo, '.agents', 'skills', 'uncommitted', 'SKILL.md'), '# Untrusted\n', 'utf8');

    const storage = openStorage(join(root, 'data'));
    const fake = new FakeDeterministicAdapter();
    fake.setHarnessScript('wb-harness', {
      summary: 'Updated app.ts cleanly',
      steps: [
        { op: 'write_file', path: 'app.ts', content: 'export const v = 2;\n' },
        { op: 'verification', command: 'npm test', exitCode: 0, output: 'ok', evidenceSource: 'client-executed' },
        { op: 'usage', tokenIn: 120, tokenOut: 40, costMicroUsd: 100 },
      ],
    });
    const adapters = new RuntimeAdapterRegistry();
    adapters.register(fake);
    const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 2 });
    const http = await startServer(core, { port: 0 });

    try {
      // 1. Bidirectional static allowlist check: EVERY *.js file on disk under src/api/public MUST match STATIC_JS_MODULES 1:1
      const publicRoot = resolve(process.cwd(), 'src', 'api', 'public');
      const walkJs = (dir: string): string[] => {
        const out: string[] = [];
        for (const ent of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, ent.name);
          if (ent.isDirectory()) out.push(...walkJs(full));
          else if (ent.name.endsWith('.js')) out.push('/' + relative(publicRoot, full).replace(/\\/g, '/'));
        }
        return out;
      };
      const diskJsRoutes = walkJs(publicRoot).sort();
      assert.deepEqual(
        diskJsRoutes,
        [...STATIC_JS_MODULES].sort(),
        'STATIC_JS_MODULES allowlist must match actual JS files on disk (bidirectional set equality)',
      );

      // Static UI assets (including every allowlisted ES module) & strict CSP enforcement
      const staticChecks: Array<readonly [string, string]> = [
        ['/', 'text/html'],
        ['/index.html', 'text/html'],
        ['/style.css', 'text/css'],
        ...STATIC_JS_MODULES.map((route) => [route, 'text/javascript'] as const),
      ];
      for (const [route, expectedMime] of staticChecks) {
        const res = await fetch(`${http.origin}${route}`);
        assert.equal(res.status, 200, `GET ${route} should succeed`);
        assert.ok(res.headers.get('content-type')?.includes(expectedMime), `MIME for ${route}`);
        assert.ok(res.headers.get('content-security-policy')?.includes("script-src 'self'"));
        assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
        assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
        assert.equal(res.headers.get('cache-control'), 'no-store');
        const body = await res.text();
        if (route === '/') {
          assert.ok(body.includes('AgentOS Core'));
          assert.ok(!/\sonclick=/i.test(body), 'HTML must not contain inline onclick handlers');
          assert.ok(!/\sstyle=/i.test(body), 'HTML must not contain inline style attributes');
        } else if (expectedMime === 'text/javascript') {
          assert.ok(!/\bfrom\s+['"]\/js\//.test(body), `${route} must use relative ESM imports, not root-absolute /js/`);
        }
      }

      // Fail-closed allowlist: unlisted & traversal static paths must return 404
      for (const badRoute of [
        '/js/unknown.js',
        '/js/views/nonexistent.js',
        '/js/../server.ts',
        '/js/%2e%2e/server.js',
        '/../package.json',
      ]) {
        const badRes = await fetch(`${http.origin}${badRoute}`);
        assert.equal(badRes.status, 404, `GET ${badRoute} must be rejected with 404`);
      }

      // 2. Cookie Login security checks
      const badOrigin = await fetch(`${http.origin}/api/v1/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({ token: http.token }),
      });
      assert.equal(badOrigin.status, 403);

      const badToken = await fetch(`${http.origin}/api/v1/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: http.origin },
        body: JSON.stringify({ token: 'wrong-token' }),
      });
      assert.equal(badToken.status, 401);

      const loginRes = await fetch(`${http.origin}/api/v1/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: http.origin },
        body: JSON.stringify({ token: http.token }),
      });
      assert.equal(loginRes.status, 200);
      const setCookie = loginRes.headers.get('set-cookie') ?? '';
      assert.ok(setCookie.includes('agentos_session='));
      assert.ok(setCookie.includes('HttpOnly'));
      assert.ok(setCookie.includes('SameSite=Strict'));
      const cookiePair = setCookie.split(';')[0]!;

      // Cross-origin request with valid cookie must be rejected
      const crossOriginCookie = await fetch(`${http.origin}/api/v1/overview`, {
        headers: { Cookie: cookiePair, Origin: 'https://evil.example' },
      });
      assert.equal(crossOriginCookie.status, 401);

      // Same-origin Cookie auth succeeds on overview & WebSocket
      const cookieHeaders = { Cookie: cookiePair, Origin: http.origin, 'Content-Type': 'application/json' };
      const ovRes = await fetch(`${http.origin}/api/v1/overview`, { headers: { Cookie: cookiePair, Origin: http.origin } });
      assert.equal(ovRes.status, 200);
      const ov = (await ovRes.json()) as { info: { env: string; maxConcurrentRuns: number }; projects: unknown[]; capabilities: unknown[] };
      assert.equal(ov.info.maxConcurrentRuns, 2);
      assert.ok(Array.isArray(ov.capabilities));

      // WebSocket connects with Cookie + same Origin
      const ws = new WebSocket(`${http.origin.replace('http', 'ws')}/api/v1/ws`, {
        headers: { Cookie: cookiePair, Origin: http.origin },
      });
      const snapshotMsg = await new Promise<{ type: string; cursor: number }>((resolve, reject) => {
        ws.once('open', () => ws.send(JSON.stringify({ op: 'subscribe', after: 0, projects: [] })));
        ws.once('message', (d) => resolve(JSON.parse(d.toString())));
        ws.once('error', reject);
      });
      assert.equal(snapshotMsg.type, 'snapshot');
      ws.close();

      // WebSocket with bad Origin rejected
      const badWsErr = await new Promise<boolean>((resolve) => {
        const badWs = new WebSocket(`${http.origin.replace('http', 'ws')}/api/v1/ws`, {
          headers: { Cookie: cookiePair, Origin: 'https://evil.example' },
        });
        badWs.once('unexpected-response', (_req, res) => resolve(res.statusCode === 403));
        badWs.once('error', () => resolve(true));
      });
      assert.equal(badWsErr, true);

      // 3. Register project, read Git-committed skills only, create & update Agent with optimistic lock
      const projRes = await fetch(`${http.origin}/api/v1/projects`, {
        method: 'POST',
        headers: cookieHeaders,
        body: JSON.stringify({ path: repo, name: 'WB Repo' }),
      });
      assert.equal(projRes.status, 201);
      const { project } = (await projRes.json()) as { project: { id: string } };

      const skillsRes = await fetch(`${http.origin}/api/v1/projects/${project.id}/skills`, {
        headers: { Cookie: cookiePair, Origin: http.origin },
      });
      assert.equal(skillsRes.status, 200);
      const { skills } = (await skillsRes.json()) as { skills: Array<{ name: string; source: string; blobSha: string }> };
      assert.equal(skills.length, 1);
      assert.equal(skills[0]!.name, 'testing');

      const readSkillRes = await fetch(`${http.origin}/api/v1/projects/${project.id}/skills/read`, {
        method: 'POST',
        headers: cookieHeaders,
        body: JSON.stringify(skills[0]),
      });
      assert.equal(readSkillRes.status, 200);
      const { skill } = (await readSkillRes.json()) as { skill: { name: string; source: string; blobSha: string; content: string } };
      assert.ok(skill.content.includes('Always run unit tests'));

      // Create harness + record capability + list capabilities
      await fetch(`${http.origin}/api/v1/harnesses`, {
        method: 'POST',
        headers: cookieHeaders,
        body: JSON.stringify({
          id: 'wb-harness',
          adapterKind: 'fake',
          name: 'WB Fake Harness',
          binOrUrl: 'fake',
          policy: { checkpointEveryToolCalls: 1 },
        }),
      });
      const capRec = await fetch(`${http.origin}/api/v1/harnesses/wb-harness/capabilities`, {
        method: 'POST',
        headers: cookieHeaders,
        body: JSON.stringify({
          versionId: '1.0.0',
          env: 'win32',
          fsDelegate: true,
          terminalDelegate: false,
          sessionLoad: true,
          sessionResume: false,
          evidenceRef: 'test/workbench-api',
        }),
      });
      assert.equal(capRec.status, 200);
      const capsRes = await fetch(`${http.origin}/api/v1/harnesses/capabilities?harness=wb-harness`, {
        headers: { Cookie: cookiePair, Origin: http.origin },
      });
      assert.equal(capsRes.status, 200);
      const { capabilities } = (await capsRes.json()) as { capabilities: Array<{ harnessId: string; fsDelegate: boolean }> };
      assert.equal(capabilities.length, 1);
      assert.equal(capabilities[0]!.fsDelegate, true);

      // P2-5: Soft-delete (`DELETE /api/v1/harnesses/:id`) + re-enable via partial update
      const tempCreate = await fetch(`${http.origin}/api/v1/harnesses`, {
        method: 'POST',
        headers: cookieHeaders,
        body: JSON.stringify({ id: 'temp-mock-harness', adapterKind: 'fake', name: 'Temp Mock', binOrUrl: 'fake' }),
      });
      assert.equal(tempCreate.status, 201);
      const delRes = await fetch(`${http.origin}/api/v1/harnesses/temp-mock-harness`, {
        method: 'DELETE',
        headers: { Cookie: cookiePair, Origin: http.origin },
      });
      assert.equal(delRes.status, 200);
      const delJson = (await delRes.json()) as { disabled: boolean; harness: { enabled: boolean; version: number } };
      assert.equal(delJson.disabled, true);
      assert.equal(delJson.harness.enabled, false);
      const reEnableRes = await fetch(`${http.origin}/api/v1/harnesses/temp-mock-harness`, {
        method: 'POST',
        headers: cookieHeaders,
        body: JSON.stringify({ version: delJson.harness.version, enabled: true }),
      });
      assert.equal(reEnableRes.status, 200);
      const reEnableJson = (await reEnableRes.json()) as { harness: { enabled: boolean } };
      assert.equal(reEnableJson.harness.enabled, true);

      // Create agent -> update to v2 with skill -> verify stale version 1 gets 409
      const agentCreate = await fetch(`${http.origin}/api/v1/agents`, {
        method: 'POST',
        headers: cookieHeaders,
        body: JSON.stringify({
          projectId: project.id,
          role: 'developer',
          name: 'WB Dev',
          defaultHarnessId: 'wb-harness',
          instructions: 'Initial instructions',
        }),
      });
      assert.equal(agentCreate.status, 201);
      const { agent } = (await agentCreate.json()) as { agent: { id: string; version: number } };
      assert.equal(agent.version, 1);

      const agentUpd = await fetch(`${http.origin}/api/v1/agents/${agent.id}`, {
        method: 'POST',
        headers: cookieHeaders,
        body: JSON.stringify({
          version: 1,
          name: 'WB Dev v2',
          defaultHarnessId: 'wb-harness',
          instructions: 'Updated instructions',
          skills: [skill],
        }),
      });
      assert.equal(agentUpd.status, 200);
      const { agent: agentV2 } = (await agentUpd.json()) as { agent: { version: number; skills: unknown[] } };
      assert.equal(agentV2.version, 2);
      assert.equal(agentV2.skills.length, 1);

      const agentConflict = await fetch(`${http.origin}/api/v1/agents/${agent.id}`, {
        method: 'POST',
        headers: cookieHeaders,
        body: JSON.stringify({
          version: 1,
          name: 'Stale write',
          defaultHarnessId: 'wb-harness',
          instructions: 'Should conflict',
        }),
      });
      assert.equal(agentConflict.status, 409);

      // 4. Submit task, wait for completion, verify GET /api/v1/tasks & GET /api/v1/tasks/:id workbench detail
      const taskSubmit = await fetch(`${http.origin}/api/v1/tasks`, {
        method: 'POST',
        headers: { ...cookieHeaders, 'Idempotency-Key': 'wb-task-001' },
        body: JSON.stringify({
          projectId: project.id,
          title: 'Update app.ts version',
          description: 'Bump v to 2',
          agentId: agent.id,
        }),
      });
      assert.equal(taskSubmit.status, 202);
      const { taskId, runId } = (await taskSubmit.json()) as { taskId: string; runId: string };
      await core.waitForIdle();

      const tasksListRes = await fetch(`${http.origin}/api/v1/tasks?project=${project.id}`, {
        headers: { Cookie: cookiePair, Origin: http.origin },
      });
      assert.equal(tasksListRes.status, 200);
      const { tasks } = (await tasksListRes.json()) as { tasks: Array<{ id: string; state: string; run_count: number }> };
      assert.equal(tasks.length, 1);
      assert.equal(tasks[0]!.state, 'review_required');
      assert.equal(tasks[0]!.run_count, 1);

      const detailRes = await fetch(`${http.origin}/api/v1/tasks/${taskId}`, {
        headers: { Cookie: cookiePair, Origin: http.origin },
      });
      assert.equal(detailRes.status, 200);
      const detail = (await detailRes.json()) as {
        task: { id: string };
        project: { id: string };
        runs: Array<{ id: string }>;
        artifacts: Array<{ kind: string }>;
      };
      assert.equal(detail.task.id, taskId);
      assert.equal(detail.project.id, project.id);
      assert.equal(detail.runs[0]!.id, runId);
      assert.ok(detail.artifacts.some((a) => a.kind === 'tree-snapshot'));

      // 5. Schedules API: create -> list -> pause -> resume -> manual run
      const schedCreate = await fetch(`${http.origin}/api/v1/schedules`, {
        method: 'POST',
        headers: { ...cookieHeaders, 'Idempotency-Key': 'wb-sched-001' },
        body: JSON.stringify({
          template: {
            projectId: project.id,
            title: 'Hourly check',
            description: 'Check app.ts',
            acceptance: '',
            harnessId: 'wb-harness',
          },
          rule: { kind: 'interval', everyMs: 3600_000 },
        }),
      });
      assert.equal(schedCreate.status, 201);
      const { id: schedId } = (await schedCreate.json()) as { id: string };

      const pauseRes = await fetch(`${http.origin}/api/v1/schedules/${schedId}/action`, {
        method: 'POST',
        headers: { ...cookieHeaders, 'Idempotency-Key': 'wb-sched-pause' },
        body: JSON.stringify({ action: 'pause' }),
      });
      assert.equal(pauseRes.status, 200);

      const resumeRes = await fetch(`${http.origin}/api/v1/schedules/${schedId}/action`, {
        method: 'POST',
        headers: { ...cookieHeaders, 'Idempotency-Key': 'wb-sched-resume' },
        body: JSON.stringify({ action: 'resume' }),
      });
      assert.equal(resumeRes.status, 200);

      const runSchedRes = await fetch(`${http.origin}/api/v1/schedules/${schedId}/action`, {
        method: 'POST',
        headers: { ...cookieHeaders, 'Idempotency-Key': 'wb-sched-run' },
        body: JSON.stringify({ action: 'run' }),
      });
      assert.equal(runSchedRes.status, 200);
      const schedFired = (await runSchedRes.json()) as { taskId?: string };
      assert.ok(schedFired.taskId);
      await core.waitForIdle();

      // 6. Logout clears cookie
      const logoutRes = await fetch(`${http.origin}/api/v1/logout`, {
        method: 'POST',
        headers: { Cookie: cookiePair, Origin: http.origin },
      });
      assert.equal(logoutRes.status, 200);
      assert.ok((logoutRes.headers.get('set-cookie') ?? '').includes('Max-Age=0'));
    } finally {
      await http.close();
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
