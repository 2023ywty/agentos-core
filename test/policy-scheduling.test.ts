import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ControlPlane } from '../src/core/control-plane.js';
import { CronScheduler } from '../src/core/scheduler.js';
import { RuntimeAdapterRegistry } from '../src/runtime/adapter.js';
import { FakeDeterministicAdapter } from '../src/runtime/fake-adapter.js';
import { openMemoryStorage, openStorage } from '../src/storage/database.js';
import { HarnessRegistry, ProjectRegistry } from '../src/storage/registries.js';
import { runGit } from '../src/workspace/safe-git.js';

async function initTempRepo(root: string, name: string): Promise<string> {
  const repo = join(root, name);
  mkdirSync(repo, { recursive: true });
  await runGit(repo, ['init', '-b', 'main']);
  await runGit(repo, ['config', 'user.email', 'test@agentos.local']);
  await runGit(repo, ['config', 'user.name', 'Test']);
  writeFileSync(join(repo, '.gitattributes'), '* text=auto eol=lf\n', 'utf8');
  writeFileSync(join(repo, 'a.txt'), 'a\n', 'utf8');
  writeFileSync(join(repo, 'b.txt'), 'b\n', 'utf8');
  await runGit(repo, ['add', '-A']);
  await runGit(repo, ['commit', '-m', 'init']);
  return repo;
}

describe('Scheduling Policy: experiment group quota, routing override, approval slot yield & proposal path mutex', () => {
  it('limits a 4-way Fork-Run to 1 global slot so an ordinary task runs immediately without starvation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-policy-group-'));
    const repo = await initTempRepo(root, 'repo');
    const storage = openStorage(join(root, 'data'));
    const fake = new FakeDeterministicAdapter();
    const eventsOrder: string[] = [];

    fake.setHarnessScript('h-exp', (input) => ({
      summary: `exp-${input.runId}`,
      steps: [
        { op: 'delay', ms: 180 },
        { op: 'write_file', path: 'a.txt', content: `exp-${input.runId}\n` },
      ],
    }));
    fake.setHarnessScript('h-fast', () => ({
      summary: 'fast-normal',
      steps: [
        { op: 'write_file', path: 'b.txt', content: 'fast-done\n' },
      ],
    }));

    const adapters = new RuntimeAdapterRegistry();
    adapters.register(fake);
    const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 2 });

    try {
      const proj = await core.registerProject(repo);
      core.harnesses.create({ id: 'h-exp', adapterKind: 'fake', name: 'Exp', binOrUrl: 'fake' });
      core.harnesses.create({ id: 'h-fast', adapterKind: 'fake', name: 'Fast', binOrUrl: 'fake' });

      const seed = await core.submitTask({
        projectId: proj.id,
        title: 'Seed task',
        description: 'seed',
        harnessId: 'h-fast',
      }, 'seed-key-1');
      await core.waitForIdle();

      // Launch 4-way experiment group (maxSlots = 1)
      const group = await core.createExperimentGroup(
        seed.taskId,
        [
          { harnessId: 'h-exp', instruction: 'v1' },
          { harnessId: 'h-exp', instruction: 'v2' },
          { harnessId: 'h-exp', instruction: 'v3' },
          { harnessId: 'h-exp', instruction: 'v4' },
        ],
        'owner',
        1,
      );

      // Immediately submit a normal task; it must finish while experiment group is still running!
      const normal = await core.submitTask({
        projectId: proj.id,
        title: 'Normal task',
        description: 'must not starve',
        harnessId: 'h-fast',
      }, 'normal-key-1');

      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const nr = core.getRun(normal.runId);
        if (nr.state === 'succeeded') {
          eventsOrder.push('normal_done');
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }

      const unfinishedExpCount = group.runIds.filter((id) => core.getRun(id).state !== 'succeeded').length;
      assert.equal(eventsOrder[0], 'normal_done');
      assert.ok(unfinishedExpCount >= 2, `Expected normal task to complete before remaining experiment runs, unfinished=${unfinishedExpCount}`);

      await core.waitForIdle();
    } finally {
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('yields global slot during tool approval while keeping session lock suspended, and supports task harness routing override', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-policy-yield-'));
    const repo = await initTempRepo(root, 'repo');
    const storage = openStorage(join(root, 'data'));
    const fake = new FakeDeterministicAdapter();

    fake.setHarnessScript('h-approval', {
      summary: 'needs-approval',
      steps: [
        { op: 'write_file', path: 'a.txt', content: 'step1\n' },
        { op: 'tool_approval', toolName: 'run_migration', args: { dryRun: false }, effectClass: 'external-effect' },
        { op: 'write_file', path: 'a.txt', content: 'step2-approved\n' },
      ],
    });
    fake.setHarnessScript('h-override', {
      summary: 'override-ran',
      steps: [{ op: 'write_file', path: 'b.txt', content: 'from-override\n' }],
    });

    const adapters = new RuntimeAdapterRegistry();
    adapters.register(fake);
    // Deliberately maxConcurrentRuns = 1 so yielding global slot is strictly required for task 2!
    const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 1 });

    try {
      const proj = await core.registerProject(repo);
      core.harnesses.create({ id: 'h-approval', adapterKind: 'fake', name: 'H-App', binOrUrl: 'fake' });
      core.harnesses.create({ id: 'h-override', adapterKind: 'fake', name: 'H-Ovr', binOrUrl: 'fake' });
      const agent = core.agents.create({
        projectId: proj.id,
        name: 'Dev',
        defaultHarnessId: 'h-approval',
        instructions: 'do work',
      });

      // Task 1 uses agent default harness (h-approval) -> suspends waiting for approval
      const t1 = await core.submitTask({
        projectId: proj.id,
        title: 'Task 1',
        description: 'wait for approval',
        agentId: agent.id,
        agentVersion: agent.version,
      }, 'yield-t1-key');

      // Wait until approval is pending
      let pending: Array<{ id: string; subject_digest: string }> = [];
      for (let i = 0; i < 100; i += 1) {
        pending = core.listPendingTodos() as Array<{ id: string; subject_digest: string }>;
        if (pending.length === 1) break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(pending.length, 1);
      assert.equal(core.activeGlobalSlotCount(), 0); // Global slot yielded!

      // Task 2 on SAME session must remain queued because session lock is suspended!
      const t2SameSession = await core.submitTask({
        projectId: proj.id,
        title: 'Same session queued',
        description: 'must wait on session lock',
        sessionId: t1.sessionId,
        harnessId: 'h-override',
      }, 'yield-t2-same');

      // Task 3 on DIFFERENT session overrides agent's default harness -> executes immediately in yielded slot!
      const t3OtherSession = await core.submitTask({
        projectId: proj.id,
        title: 'Override routing task',
        description: 'runs while t1 suspended',
        agentId: agent.id,
        agentVersion: agent.version,
        harnessId: 'h-override',
      }, 'yield-t3-other');

      for (let i = 0; i < 100; i += 1) {
        if (core.getRun(t3OtherSession.runId).state === 'succeeded') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const r3 = core.getRun(t3OtherSession.runId);
      assert.equal(r3.state, 'succeeded');
      assert.equal(r3.harness_id, 'h-override'); // Task-level routing override persisted!
      assert.equal(core.getRun(t2SameSession.runId).state, 'queued'); // Still blocked by suspended session lock!

      // Now approve Task 1 -> finishes -> then Task 2 on same session unblocks and completes
      core.decideApproval(pending[0]!.id, pending[0]!.subject_digest, 'approve', 'owner');
      await core.waitForIdle();

      assert.equal(core.getRun(t1.runId).state, 'succeeded');
      assert.equal(core.getRun(t2SameSession.runId).state, 'succeeded');
    } finally {
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('enforces Proposal-mode path intersection mutex while allowing disjoint paths concurrently', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-policy-prop-'));
    const repo = await initTempRepo(root, 'repo');
    const storage = openStorage(join(root, 'data'));
    const fake = new FakeDeterministicAdapter();

    fake.setHarnessScript('h-prop', {
      summary: 'proposed edit',
      steps: [
        { op: 'proposal', summary: 'proposed edit', edits: [{ path: 'a.txt', content: 'next\n' }] },
      ],
    });
    fake.setHarnessScript('h-prop-b', {
      summary: 'proposed edit b',
      steps: [
        { op: 'proposal', summary: 'proposed edit b', edits: [{ path: 'b.txt', content: 'next-b\n' }] },
      ],
    });

    const adapters = new RuntimeAdapterRegistry();
    adapters.register(fake);
    const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 3 });

    try {
      const proj = await core.registerProject(repo);
      core.harnesses.create({ id: 'h-prop', adapterKind: 'fake', name: 'P1', binOrUrl: 'fake' });
      core.harnesses.create({ id: 'h-prop-b', adapterKind: 'fake', name: 'P2', binOrUrl: 'fake' });

      // Task A locks a.txt into waiting_approval (proposal_write pending)
      const tA = await core.submitTask({
        projectId: proj.id,
        title: 'Prop A',
        description: 'edit a.txt',
        acceptanceKind: 'byte-review',
        paths: ['a.txt'],
        harnessId: 'h-prop',
      }, 'prop-mutex-a');

      for (let i = 0; i < 100; i += 1) {
        if (core.getRun(tA.runId).state === 'waiting_approval') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(core.getRun(tA.runId).state, 'waiting_approval');

      // Task A2 overlaps a.txt -> MUST stay queued!
      const tA2 = await core.submitTask({
        projectId: proj.id,
        title: 'Prop A2 overlapping',
        description: 'also edit a.txt',
        acceptanceKind: 'byte-review',
        paths: ['a.txt'],
        harnessId: 'h-prop',
      }, 'prop-mutex-a2');

      // Task B touches disjoint b.txt -> MUST advance to waiting_approval immediately!
      const tB = await core.submitTask({
        projectId: proj.id,
        title: 'Prop B disjoint',
        description: 'edit b.txt',
        acceptanceKind: 'byte-review',
        paths: ['b.txt'],
        harnessId: 'h-prop-b',
      }, 'prop-mutex-b');

      for (let i = 0; i < 100; i += 1) {
        if (core.getRun(tB.runId).state === 'waiting_approval') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(core.getRun(tB.runId).state, 'waiting_approval');
      assert.equal(core.getRun(tA2.runId).state, 'queued');
    } finally {
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('paginates past >64 blocked queued runs without silently starving item #71', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-policy-starve-'));
    const repo = await initTempRepo(root, 'repo');
    const storage = openStorage(join(root, 'data'));
    const fake = new FakeDeterministicAdapter();

    fake.setHarnessScript('h-prop', {
      summary: 'proposed a',
      steps: [{ op: 'proposal', summary: 'proposed a', edits: [{ path: 'a.txt', content: 'next\n' }] }],
    });
    fake.setHarnessScript('h-fast', {
      summary: 'done #71',
      steps: [{ op: 'write_file', path: 'b.txt', content: 'run71\n' }],
    });

    const adapters = new RuntimeAdapterRegistry();
    adapters.register(fake);
    const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 2 });

    try {
      const proj = await core.registerProject(repo);
      core.harnesses.create({ id: 'h-prop', adapterKind: 'fake', name: 'P', binOrUrl: 'fake' });
      core.harnesses.create({ id: 'h-fast', adapterKind: 'fake', name: 'F', binOrUrl: 'fake' });

      // Lock a.txt in Proposal waiting_approval
      const blocker = await core.submitTask({
        projectId: proj.id,
        title: 'Blocker on a.txt',
        description: 'block a.txt',
        acceptanceKind: 'byte-review',
        paths: ['a.txt'],
        harnessId: 'h-prop',
      }, 'starve-blocker');

      for (let i = 0; i < 100; i += 1) {
        if (core.getRun(blocker.runId).state === 'waiting_approval') break;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(core.getRun(blocker.runId).state, 'waiting_approval');

      // Queue 70 Proposal runs all blocked on a.txt (exceeds single batch size of 64!)
      for (let i = 0; i < 70; i += 1) {
        await core.submitTask({
          projectId: proj.id,
          title: `Blocked ${i}`,
          description: 'blocked on a.txt',
          acceptanceKind: 'byte-review',
          paths: ['a.txt'],
          harnessId: 'h-prop',
        }, `starve-blocked-${i}`);
      }

      // Queue run #71 (Agentic on b.txt) — MUST NOT starve!
      const runnable71 = await core.submitTask({
        projectId: proj.id,
        title: 'Runnable #71',
        description: 'must run past 70 blocked items',
        acceptanceKind: 'evidence-review',
        paths: ['b.txt'],
        harnessId: 'h-fast',
      }, 'starve-runnable-71');

      for (let i = 0; i < 150; i += 1) {
        if (core.getRun(runnable71.runId).state === 'succeeded') break;
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(core.getRun(runnable71.runId).state, 'succeeded');
    } finally {
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('distinguishes just-due schedules within grace window from downtime misses on restart using last_tick_at', () => {
    let clock = 1_700_000_000_000;
    const now = () => clock;
    const storage = openMemoryStorage();
    try {
      const proj = new ProjectRegistry(storage, now).register('/repo/sched', 'sched');
      new HarnessRegistry(storage, now).create({ id: 'h1', adapterKind: 'fake', name: 'H1', binOrUrl: 'fake' });

      const fired: string[] = [];
      const scheduler = new CronScheduler(storage, (tpl, key) => {
        // Insert minimal task row so schedule_firings FK is satisfied
        const id = `task-${fired.length + 1}`;
        storage.db.prepare(
          "INSERT INTO tasks VALUES (?, ?, NULL, ?, ?, '', 'evidence-review', 'base', 'queued', 1, ?)",
        ).run(id, tpl.projectId, tpl.title, tpl.description, now());
        fired.push(key);
        return id;
      }, now);

      // Record baseline last_tick_at = T0
      scheduler.tick(false);

      // Schedule A due at T0 + 2s; Core restarts at T0 + 3s (1s overdue <= 5s GRACE, after last_tick_at) -> MUST FIRE!
      const sA = scheduler.create(
        { projectId: proj.id, title: 'Just due', description: 'run me', acceptance: '' },
        { kind: 'once', runAt: new Date(clock + 2_000).toISOString() },
        'sched-just-due',
      );
      clock += 3_000;
      scheduler.tick(true);
      const listAfterA = scheduler.list().find((s) => s.id === sA.id);
      assert.equal(fired.length, 1);
      assert.equal((listAfterA?.firings[0] as { task_id: string | null })?.task_id, 'task-1');

      // Schedule B due at now + 2s; Core crashes/stops and restarts 30s later (28s overdue > 5s GRACE) -> MUST SKIP!
      const sB = scheduler.create(
        { projectId: proj.id, title: 'Missed downtime', description: 'skip me', acceptance: '' },
        { kind: 'once', runAt: new Date(clock + 2_000).toISOString() },
        'sched-missed',
      );
      clock += 30_000;
      scheduler.tick(true);
      const listAfterB = scheduler.list().find((s) => s.id === sB.id);
      assert.equal(fired.length, 1); // Did not fire!
      assert.equal((listAfterB?.firings[0] as { task_id: string | null })?.task_id, null);
      assert.match(String((listAfterB?.firings[0] as { reason: string | null })?.reason), /Missed one-shot/);
    } finally {
      storage.close();
    }
  });
});
