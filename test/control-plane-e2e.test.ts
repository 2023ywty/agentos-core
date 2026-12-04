import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { WebSocket } from 'ws';
import { startServer } from '../src/api/server.js';
import { ControlPlane } from '../src/core/control-plane.js';
import { reconcileOnBoot } from '../src/core/recovery.js';
import { RuntimeAdapterRegistry } from '../src/runtime/adapter.js';
import { FakeDeterministicAdapter } from '../src/runtime/fake-adapter.js';
import { openStorage } from '../src/storage/database.js';
import { runGit } from '../src/workspace/safe-git.js';

describe('ControlPlane end-to-end: Fork-Run, Time-Travel, L2 recovery, Proposal approval & HTTP/WS API', () => {
  it('completes full lifecycle across HTTP REST, WebSocket events, L2 recovery, Time-Travel fork, and Experiment acceptance', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-e2e-'));
    const repo = join(root, 'demo-repo');
    mkdirSync(repo, { recursive: true });
    await runGit(repo, ['init', '-b', 'main']);
    await runGit(repo, ['config', 'user.email', 'e2e@agentos.local']);
    await runGit(repo, ['config', 'user.name', 'E2E']);
    writeFileSync(join(repo, '.gitattributes'), '* text=auto eol=lf\n', 'utf8');
    writeFileSync(join(repo, 'index.ts'), 'export const answer = 0;\n', 'utf8');
    writeFileSync(join(repo, 'thesis.md'), '# Chapter 1\n', 'utf8');
    await runGit(repo, ['add', '-A']);
    await runGit(repo, ['commit', '-m', 'init']);

    const storage = openStorage(join(root, 'data'));
    const fake = new FakeDeterministicAdapter();
    fake.setHarnessScript('h-agentic', (input) => ({
      summary: 'Implemented feature',
      steps: [
        { op: 'write_file', path: 'index.ts', content: `export const answer = 42; // ${input.instruction.slice(0, 20)}\n` },
        { op: 'verification', command: 'npm test', exitCode: 0, output: 'all pass', evidenceSource: 'client-executed' },
        { op: 'usage', tokenIn: 500, tokenOut: 200, costMicroUsd: 1500 },
      ],
    }));
    fake.setHarnessScript('h-proposal', {
      summary: 'Revised chapter 1',
      steps: [
        { op: 'proposal', summary: 'Revised chapter 1', edits: [{ path: 'thesis.md', content: '# Chapter 1 (Revised)\n' }] },
      ],
    });

    const adapters = new RuntimeAdapterRegistry();
    adapters.register(fake);
    const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 3 });
    const http = await startServer(core, { port: 0 });

    try {
      // 1. Unauthenticated request rejected & audited
      const unauth = await fetch(`${http.origin}/api/v1/overview`);
      assert.equal(unauth.status, 401);
      assert.ok(core.audit.list(10).some((e) => e.reason === 'auth_required'));

      const authHeaders = {
        Authorization: `Bearer ${http.token}`,
        'Content-Type': 'application/json',
      };

      // 2. Connect WebSocket & subscribe from cursor 0
      const wsEvents: string[] = [];
      const ws = new WebSocket(`${http.origin.replace('http', 'ws')}/api/v1/ws`, {
        headers: { Authorization: `Bearer ${http.token}` },
      });
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => {
          ws.send(JSON.stringify({ op: 'subscribe', after: 0, projects: [] }));
          resolve();
        });
        ws.once('error', reject);
      });
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString()) as { type: string; events?: Array<{ type: string }> };
        if (msg.type === 'events' && msg.events) {
          for (const ev of msg.events) wsEvents.push(ev.type);
        }
      });

      // 3. Register project, harnesses, agent via HTTP REST
      const projResp = await fetch(`${http.origin}/api/v1/projects`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ path: repo, name: 'Demo Repo' }),
      });
      assert.equal(projResp.status, 201);
      const { project } = (await projResp.json()) as { project: { id: string } };

      await fetch(`${http.origin}/api/v1/harnesses`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          id: 'h-agentic',
          adapterKind: 'fake',
          name: 'Agentic Harness',
          binOrUrl: 'fake',
          policy: { checkpointEveryToolCalls: 1 },
        }),
      });
      await fetch(`${http.origin}/api/v1/harnesses`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          id: 'h-proposal',
          adapterKind: 'fake',
          name: 'Proposal Harness',
          binOrUrl: 'fake',
        }),
      });

      // 4. Submit Proposal task (auto-inferred byte-review for .md!) -> approve -> apply -> verify diff
      const propResp = await fetch(`${http.origin}/api/v1/tasks`, {
        method: 'POST',
        headers: { ...authHeaders, 'Idempotency-Key': 'e2e-prop-task-1' },
        body: JSON.stringify({
          projectId: project.id,
          title: 'Edit Thesis',
          description: 'Revise chapter 1',
          paths: ['thesis.md'],
          harnessId: 'h-proposal',
        }),
      });
      assert.equal(propResp.status, 202);
      const propCreated = (await propResp.json()) as { taskId: string; runId: string };
      assert.equal(core.getTask(propCreated.taskId).acceptance_kind, 'byte-review');

      // Wait for proposal_write approval to appear
      let todos: Array<{ id: string; kind: string; subject_digest: string; acceptance_kind: string }> = [];
      for (let i = 0; i < 100; i += 1) {
        todos = core.listPendingTodos(project.id) as typeof todos;
        if (todos.length > 0) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(todos[0]?.kind, 'proposal_write');
      assert.equal(todos[0]?.acceptance_kind, 'byte-review');

      const decideResp = await fetch(`${http.origin}/api/v1/approvals/${todos[0]!.id}/decide`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ digest: todos[0]!.subject_digest, decision: 'approve', decidedBy: 'owner' }),
      });
      assert.equal(decideResp.status, 200);
      await core.waitForIdle();

      const propDiff = await core.getRunDiff(propCreated.runId);
      assert.match(propDiff.diff, /\+# Chapter 1 \(Revised\)/);

      // 5. Submit Agentic task -> creates checkpoint -> Fork-Run experiment -> accept winner
      const agenticResp = await fetch(`${http.origin}/api/v1/tasks`, {
        method: 'POST',
        headers: { ...authHeaders, 'Idempotency-Key': 'e2e-agentic-task-1' },
        body: JSON.stringify({
          projectId: project.id,
          title: 'Implement answer',
          description: 'Set answer = 42',
          harnessId: 'h-agentic',
        }),
      });
      const agenticCreated = (await agenticResp.json()) as { taskId: string; runId: string };
      await core.waitForIdle();

      const agenticDiff = await core.getRunDiff(agenticCreated.runId);
      assert.match(agenticDiff.diff, /\+export const answer = 42;/);
      assert.ok(agenticDiff.evidenceSummary.clientExecuted >= 2);
      assert.equal(core.getRun(agenticCreated.runId).cost_micro_usd, 1500);

      // Time-Travel Fork from checkpoint on agentic run!
      const forked = await core.forkFromCheckpoint(agenticCreated.runId, { instruction: 'polish fork' });
      await core.waitForIdle();
      assert.equal(core.getRun(forked.runId).state, 'succeeded');
      assert.equal(core.getRun(forked.runId).parent_run_id, agenticCreated.runId);

      // Simulate crash on a running run -> boot reconcile -> L2 recovery!
      storage.db.prepare("UPDATE task_runs SET state = 'running' WHERE id = ?").run(agenticCreated.runId);
      const interrupted = reconcileOnBoot(storage, core.locks, core.events);
      assert.deepEqual(interrupted, [agenticCreated.runId]);
      const resumed = await core.resumeInterruptedRun(agenticCreated.runId, 'finish after crash');
      assert.equal(resumed.level, 'L2'); // Unmeasured capabilities fail-closed to L2!
      await core.waitForIdle();
      assert.equal(core.getRun(resumed.newRunId).state, 'succeeded');

      // Experiment group -> select winning run -> verify winning_run_id persisted
      const exp = await core.createExperimentGroup(
        agenticCreated.taskId,
        [{ harnessId: 'h-agentic', instruction: 'var A' }, { harnessId: 'h-agentic', instruction: 'var B' }],
        'owner',
        2,
      );
      await core.waitForIdle();
      const accepted = core.acceptDelivery(agenticCreated.taskId, exp.runIds[0]!, 'owner', 'clean-diff');
      assert.equal(accepted.experimentGroupId, exp.groupId);
      assert.equal(core.getExperimentGroup(exp.groupId).group.winning_run_id, exp.runIds[0]);

      // Export patch via HTTP REST + apply winning run onto isolated branch (refusing main!)
      const patchResp = await fetch(`${http.origin}/api/v1/runs/${exp.runIds[0]!}/patch`, {
        headers: { Authorization: `Bearer ${http.token}` },
      });
      assert.equal(patchResp.status, 200);
      const patchText = await patchResp.text();
      assert.match(patchText, /\+export const answer = 42;/);

      const badBranchResp = await fetch(`${http.origin}/api/v1/runs/${exp.runIds[0]!}/apply-branch`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ branchName: 'main' }),
      });
      assert.equal(badBranchResp.status, 422);

      const applyResp = await fetch(`${http.origin}/api/v1/runs/${exp.runIds[0]!}/apply-branch`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ branchName: 'agentos/winner-1' }),
      });
      assert.equal(applyResp.status, 200);
      const applied = (await applyResp.json()) as { branchName: string; commitSha: string };
      assert.equal(applied.branchName, 'agentos/winner-1');
      const branchFile = (await runGit(repo, ['show', 'agentos/winner-1:index.ts'])).stdout;
      assert.match(branchFile, /export const answer = 42;/);
      // Duplicate branch apply must fail 409!
      const dupApplyResp = await fetch(`${http.origin}/api/v1/runs/${exp.runIds[0]!}/apply-branch`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ branchName: 'agentos/winner-1' }),
      });
      assert.equal(dupApplyResp.status, 409);

      // Allow WebSocket 250ms poller to flush
      await new Promise((r) => setTimeout(r, 350));
      assert.ok(wsEvents.includes('task.completed'));
      assert.ok(wsEvents.includes('experiment.decided'));
      assert.ok(wsEvents.includes('delivery.applied_to_branch'));
      ws.close();
    } finally {
      await http.close();
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
