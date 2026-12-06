import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { startServer } from '../src/api/server.js';
import { FeishuChannelService } from '../src/channels/feishu/service.js';
import { ControlPlane } from '../src/core/control-plane.js';
import { reconcileOnBoot } from '../src/core/recovery.js';
import type { GoalDetailView } from '../src/core/goals/service.js';
import { RuntimeAdapterRegistry } from '../src/runtime/adapter.js';
import { FakeDeterministicAdapter } from '../src/runtime/fake-adapter.js';
import { ProposalAdapter } from '../src/runtime/proposal-adapter.js';
import { openStorage } from '../src/storage/database.js';
import { runGit } from '../src/workspace/safe-git.js';

async function initTempGitRepo(root: string): Promise<string> {
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  await runGit(repo, ['init', '-b', 'main']);
  await runGit(repo, ['config', 'user.name', 'Test User']);
  await runGit(repo, ['config', 'user.email', 'test@local']);
  writeFileSync(join(repo, 'README.md'), '# Reduce Demo\nBase line.\n', 'utf8');
  writeFileSync(join(repo, 'shared.mjs'), 'export const tag = "base";\nexport const count = 0;\n', 'utf8');
  writeFileSync(join(repo, 'lib.mjs'), 'export function greet() { return "hi"; }\n', 'utf8');
  writeFileSync(join(repo, 'app.mjs'), 'import { greet } from "./lib.mjs";\nif (greet() !== "hi") process.exit(1);\n', 'utf8');
  await runGit(repo, ['add', '.']);
  await runGit(repo, ['commit', '-m', 'init']);
  return repo;
}

function rmTemp(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

describe('v1.2-a: Goal Team Reduce Merge, Conflict Resolution, Total Truth & Feishu Firewall', () => {
  it('merges 3 clean parallel workspace nodes with zero AI, runs project command truth ONCE post-merge, applies isolated branch, and cascades acceptGoal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-v12a-clean-'));
    try {
      const repo = await initTempGitRepo(root);
      const counterFile = join(root, 'truth-runs.txt');
      const storage = openStorage(join(root, 'data'));
      const fake = new FakeDeterministicAdapter();
      fake.setHarnessScript('h-a', {
        summary: 'Added a.mjs',
        steps: [{ op: 'write_file', path: 'a.mjs', content: 'export const a = 1;\n' }],
      });
      fake.setHarnessScript('h-b', {
        summary: 'Added b.mjs',
        steps: [{ op: 'write_file', path: 'b.mjs', content: 'export const b = 2;\n' }],
      });
      fake.setHarnessScript('h-c', {
        summary: 'Added c.mjs',
        steps: [{ op: 'write_file', path: 'c.mjs', content: 'export const c = 3;\n' }],
      });
      fake.setHarnessScript('h-doc', {
        summary: '# Overview Report\n\nRead-only overview report summarizing parallel workspace modules cleanly.',
        steps: [{ op: 'message', text: 'Analyzed all files cleanly.' }],
      });
      const adapters = new RuntimeAdapterRegistry();
      adapters.register(fake);
      const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 4 });
      core.start();
      const http = await startServer(core, { port: 0 });

      try {
        const project = await core.registerProject(repo, 'Reduce Clean Repo');
        core.updateProjectTruthProfile(project.id, project.version, {
          checks: [
            { kind: 'no_ignored_touched' },
            {
              kind: 'command',
              command: process.execPath,
              args: ['-e', `const fs=require('node:fs'); fs.appendFileSync(${JSON.stringify(counterFile)}, '1\\n');`],
              timeoutMs: 15_000,
            },
          ],
          notifyMode: 'exception_only',
        });

        for (const id of ['h-a', 'h-b', 'h-c', 'h-doc']) {
          core.harnesses.create({ id, adapterKind: 'fake', name: id, binOrUrl: 'fake', policy: { pricingTier: 'free' } });
        }

        const created = await core.goals.createGoal({
          projectId: project.id,
          title: 'Parallel Clean Edits',
          objective: 'Create a.mjs, b.mjs, c.mjs in parallel plus an artifact note',
          budget: { goalMaxSlots: 3 },
          nodes: [
            { nodeKey: 'n1', title: 'Write a', objective: 'Add a.mjs', outputMode: 'workspace', criticality: 'critical', harnessId: 'h-a' },
            { nodeKey: 'n2', title: 'Write b', objective: 'Add b.mjs', outputMode: 'workspace', criticality: 'critical', harnessId: 'h-b' },
            { nodeKey: 'n3', title: 'Write c', objective: 'Add c.mjs', outputMode: 'workspace', criticality: 'optional', harnessId: 'h-c' },
            { nodeKey: 'n4', title: 'Doc note', objective: 'Summarize', outputMode: 'artifact', criticality: 'optional', harnessId: 'h-doc' },
          ],
        });

        await core.goals.approveAndStart(created.goal.id, created.goal.version);
        const settled = await core.goals.waitForGoalSettled(created.goal.id, 20_000);

        assert.equal(settled.goal.state, 'review_required');
        assert.equal(settled.goal.verdict, 'green');
        assert.ok(settled.goal.merged_tree_sha);
        assert.equal(settled.mergeAttempts.length, 1);
        assert.equal(settled.mergeAttempts[0]!.strategy, 'deterministic');
        assert.equal(settled.mergeAttempts[0]!.state, 'succeeded');
        assert.equal(settled.totalTruth?.verdict, 'green');
        assert.equal(settled.totalTruth?.passedChecks, 2);
        assert.equal(settled.totalTruth?.totalChecks, 2);
        assert.deepEqual(settled.mergedChangedFiles.sort(), ['a.mjs', 'b.mjs', 'c.mjs']);

        // Decision #5: project command check must run ONCE (post-Reduce only, NOT on individual child nodes!)
        const countLines = readFileSync(counterFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
        assert.equal(countLines.length, 1, `Expected project command truth to run once, ran ${countLines.length} times`);

        // REST API diff / patch / apply-branch (decoupled from acceptGoal!)
        const auth = { Authorization: `Bearer ${http.token}` };
        const diffRes = await fetch(`${http.origin}/api/v1/goals/${created.goal.id}/diff`, { headers: auth });
        assert.equal(diffRes.status, 200);
        const diffJson = (await diffRes.json()) as { changedFiles: string[]; diff: string };
        assert.deepEqual(diffJson.changedFiles.sort(), ['a.mjs', 'b.mjs', 'c.mjs']);
        assert.ok(diffJson.diff.includes('export const c = 3;'));

        const patchRes = await fetch(`${http.origin}/api/v1/goals/${created.goal.id}/patch`, { headers: auth });
        assert.equal(patchRes.status, 200);
        assert.ok((await patchRes.text()).includes('export const a = 1;'));

        const applyRes = await fetch(`${http.origin}/api/v1/goals/${created.goal.id}/apply-branch`, {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        assert.equal(applyRes.status, 200);
        const applied = (await applyRes.json()) as { branchName: string; commitSha: string };
        assert.equal(applied.branchName, `agentos/goal-${created.goal.id.slice(0, 8)}`);

        // Source repo main untouched & goal still `review_required` (decoupled!)
        assert.equal(existsSync(join(repo, 'a.mjs')), false);
        assert.equal(core.goals.getGoal(created.goal.id).state, 'review_required');

        // Duplicate apply-branch returns 409
        const dupRes = await fetch(`${http.origin}/api/v1/goals/${created.goal.id}/apply-branch`, {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ branchName: applied.branchName }),
        });
        assert.equal(dupRes.status, 409);

        // Decision #6: acceptGoal cascades child tasks -> completed with suppressNotify=true
        const acceptRes = await fetch(`${http.origin}/api/v1/goals/${created.goal.id}/accept`, {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ decidedBy: 'owner' }),
        });
        assert.equal(acceptRes.status, 200);
        const accepted = (await acceptRes.json()) as GoalDetailView;
        assert.equal(accepted.goal.state, 'completed');
        for (const n of accepted.nodes) {
          assert.ok(n.task_id);
          assert.equal(core.getTask(n.task_id).state, 'completed', `Expected child task ${n.node_key} to cascade to completed`);
        }
        const taskCompletedEvents = storage.db
          .prepare("SELECT payload_json FROM events WHERE type = 'task.completed'")
          .all() as Array<{ payload_json: string }>;
        assert.equal(taskCompletedEvents.length, 4);
        assert.ok(taskCompletedEvents.every((e) => (JSON.parse(e.payload_json) as { suppressNotify?: boolean }).suppressNotify === true));
      } finally {
        await http.close();
        await core.shutdown();
        storage.close();
      }
    } finally {
      rmTemp(root);
    }
  });

  it('resolves text conflicts via agentic resolver and explicit proposal HTTP resolver while preserving child result_tree_sha', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-v12a-resolve-'));
    const propServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{
            message: {
              content: JSON.stringify({
                summary: 'Merged both sides via Proposal',
                edits: [{ path: 'shared.mjs', content: 'export const tag = "n1+n2-proposal";\nexport const count = 3;\n' }],
              }),
            },
          }],
          usage: { prompt_tokens: 120, completion_tokens: 45 },
        }));
      });
    });
    await new Promise<void>((r) => propServer.listen(0, '127.0.0.1', () => r()));
    const pAddr = propServer.address();
    const propUrl = `http://127.0.0.1:${typeof pAddr === 'object' && pAddr ? pAddr.port : 0}/v1/chat/completions`;
    process.env.TEST_PROP_RESOLVE_KEY = 'dummy-local-key';

    try {
      const repo = await initTempGitRepo(root);
      const storage = openStorage(join(root, 'data'));
      const fake = new FakeDeterministicAdapter();
      fake.setHarnessScript('h-n1', {
        summary: 'Set tag=n1',
        steps: [{ op: 'write_file', path: 'shared.mjs', content: 'export const tag = "n1";\nexport const count = 1;\n' }],
      });
      fake.setHarnessScript('h-n2', {
        summary: 'Set tag=n2',
        steps: [{ op: 'write_file', path: 'shared.mjs', content: 'export const tag = "n2";\nexport const count = 2;\n' }],
      });
      fake.setHarnessScript('h-resolver', {
        summary: 'Resolved shared.mjs cleanly',
        steps: [
          { op: 'write_file', path: 'shared.mjs', content: 'export const tag = "n1+n2";\nexport const count = 3;\n' },
          { op: 'usage', tokenIn: 200, tokenOut: 80, source: 'provider-usage' },
        ],
      });
      const adapters = new RuntimeAdapterRegistry();
      adapters.register(fake);
      adapters.register(new ProposalAdapter());
      const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 4 });
      core.start();

      try {
        const project = await core.registerProject(repo, 'Conflict Resolve Repo');
        core.harnesses.create({ id: 'h-n1', adapterKind: 'fake', name: 'N1', binOrUrl: 'fake', policy: { pricingTier: 'free' } });
        core.harnesses.create({ id: 'h-n2', adapterKind: 'fake', name: 'N2', binOrUrl: 'fake', policy: { pricingTier: 'free' } });
        core.harnesses.create({ id: 'h-resolver', adapterKind: 'fake', name: 'Resolver', binOrUrl: 'fake', policy: { pricingTier: 'free' } });
        core.harnesses.create({
          id: 'h-prop-res',
          adapterKind: 'proposal',
          name: 'Proposal Resolver',
          binOrUrl: propUrl,
          envRefs: ['TEST_PROP_RESOLVE_KEY'],
          policy: { model: 'mock-model', pricingTier: 'local', stream: false },
        });
        core.harnesses.recordCapabilities({
          harnessId: 'h-prop-res',
          versionId: 'proposal-http:mock-model',
          env: process.platform === 'win32' ? 'win32' : process.platform === 'darwin' ? 'darwin' : 'linux',
          fsDelegate: false,
          directDiskWriteBypass: false,
          terminalDelegate: false,
          sessionLoad: false,
          sessionResume: false,
          evidenceRef: 'test',
          measuredAt: Date.now(),
        });

        // 1) Agentic resolver
        const g1 = await core.goals.createGoal({
          projectId: project.id,
          title: 'Agentic Conflict Goal',
          objective: 'Merge competing shared.mjs edits',
          resolverHarnessId: 'h-resolver',
          nodes: [
            { nodeKey: 'n1', title: 'Edit 1', objective: 'tag=n1', outputMode: 'workspace', criticality: 'critical', harnessId: 'h-n1' },
            { nodeKey: 'n2', title: 'Edit 2', objective: 'tag=n2', outputMode: 'workspace', criticality: 'critical', harnessId: 'h-n2' },
          ],
        });
        await core.goals.approveAndStart(g1.goal.id, g1.goal.version);
        const s1 = await core.goals.waitForGoalSettled(g1.goal.id, 20_000);
        assert.equal(s1.goal.state, 'review_required');
        assert.ok(s1.goal.merged_tree_sha);
        assert.ok(s1.mergeAttempts.some((a) => a.strategy === 'deterministic' && a.state === 'conflict'));
        const aiAtt = s1.mergeAttempts.find((a) => a.strategy === 'ai_resolve' && a.state === 'succeeded');
        assert.ok(aiAtt?.resolver_run_id);
        const mergedFile = await core.ledger.readFileFromTree(repo, s1.goal.merged_tree_sha, 'shared.mjs');
        assert.equal(mergedFile, 'export const tag = "n1+n2";\nexport const count = 3;\n');

        // Child original `result_tree_sha` preserved intact!
        const n1Tree = s1.nodes.find((n) => n.node_key === 'n1')!.result_tree_sha!;
        const n2Tree = s1.nodes.find((n) => n.node_key === 'n2')!.result_tree_sha!;
        assert.ok((await core.ledger.readFileFromTree(repo, n1Tree, 'shared.mjs'))!.includes('"n1"'));
        assert.ok((await core.ledger.readFileFromTree(repo, n2Tree, 'shared.mjs'))!.includes('"n2"'));

        // 2) Explicit proposal HTTP resolver
        const g2 = await core.goals.createGoal({
          projectId: project.id,
          title: 'Proposal Conflict Goal',
          objective: 'Merge competing shared.mjs via proposal JSON',
          resolverHarnessId: 'h-prop-res',
          nodes: [
            { nodeKey: 'n1', title: 'Edit 1', objective: 'tag=n1', outputMode: 'workspace', criticality: 'critical', harnessId: 'h-n1' },
            { nodeKey: 'n2', title: 'Edit 2', objective: 'tag=n2', outputMode: 'workspace', criticality: 'critical', harnessId: 'h-n2' },
          ],
        });
        await core.goals.approveAndStart(g2.goal.id, g2.goal.version);
        const s2 = await core.goals.waitForGoalSettled(g2.goal.id, 20_000);
        assert.equal(s2.goal.state, 'review_required');
        assert.ok(s2.goal.merged_tree_sha);
        const propFile = await core.ledger.readFileFromTree(repo, s2.goal.merged_tree_sha, 'shared.mjs');
        assert.equal(propFile, 'export const tag = "n1+n2-proposal";\nexport const count = 3;\n');
        const propAiAtt = s2.mergeAttempts.find((a) => a.strategy === 'ai_resolve' && a.state === 'succeeded');
        assert.ok(propAiAtt?.resolver_run_id);
        const propRun = core.getRun(propAiAtt.resolver_run_id);
        assert.equal(propRun.token_in, 120);
        assert.equal(propRun.token_out, 45);
        assert.equal(propRun.token_source, 'provider-usage');
      } finally {
        await core.shutdown();
        storage.close();
      }
    } finally {
      delete process.env.TEST_PROP_RESOLVE_KEY;
      await new Promise<void>((r) => propServer.close(() => r()));
      rmTemp(root);
    }
  });

  it('rejects out-of-scope resolver edits, halts at maxConflictResolveRounds, supports excluding optional node and re-including with ours/theirs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-v12a-guard-'));
    try {
      const repo = await initTempGitRepo(root);
      const storage = openStorage(join(root, 'data'));
      const fake = new FakeDeterministicAdapter();
      fake.setHarnessScript('h-n1', {
        summary: 'Edit 1',
        steps: [{ op: 'write_file', path: 'shared.mjs', content: 'export const tag = "n1";\n' }],
      });
      fake.setHarnessScript('h-n2', {
        summary: 'Edit 2',
        steps: [{ op: 'write_file', path: 'shared.mjs', content: 'export const tag = "n2";\n' }],
      });
      fake.setHarnessScript('h-rogue', {
        summary: 'Edited shared.mjs AND sneaked README.md edit',
        steps: [
          { op: 'write_file', path: 'shared.mjs', content: 'export const tag = "clean";\n' },
          { op: 'write_file', path: 'README.md', content: 'SNEAKY OUT OF SCOPE EDIT\n' },
        ],
      });
      const adapters = new RuntimeAdapterRegistry();
      adapters.register(fake);
      const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 3 });
      core.start();

      try {
        const project = await core.registerProject(repo, 'Guard Repo');
        for (const id of ['h-n1', 'h-n2', 'h-rogue']) {
          core.harnesses.create({ id, adapterKind: 'fake', name: id, binOrUrl: 'fake', policy: { pricingTier: 'free' } });
        }

        const created = await core.goals.createGoal({
          projectId: project.id,
          title: 'Optional Conflict Guard',
          objective: 'Test out-of-scope rejection and hard stop',
          resolverHarnessId: 'h-rogue',
          budget: { maxConflictResolveRounds: 2 },
          nodes: [
            { nodeKey: 'n1', title: 'Main', objective: 'tag=n1', outputMode: 'workspace', criticality: 'critical', harnessId: 'h-n1' },
            { nodeKey: 'n2', title: 'Side', objective: 'tag=n2', outputMode: 'workspace', criticality: 'optional', harnessId: 'h-n2' },
          ],
        });
        await core.goals.approveAndStart(created.goal.id, created.goal.version);
        const stuck = await core.goals.waitForGoalSettled(created.goal.id, 20_000);

        // Decision #3: optional node conflict exhaustion STILL pauses in `conflict_escalated` (never silently drops code!)
        assert.equal(stuck.goal.state, 'conflict_escalated');
        assert.equal(stuck.goal.verdict, 'red');
        assert.equal(stuck.goal.merged_tree_sha, null);
        const aiAttempts = stuck.mergeAttempts.filter((a) => a.strategy === 'ai_resolve');
        assert.equal(aiAttempts.length, 2);
        assert.deepEqual(aiAttempts[0]!.parsedDetail?.outOfScopeFiles, ['README.md']);
        assert.equal(stuck.activeConflicts?.nodeKey, 'n2');

        // Exclude optional node n2 -> clean merge of n1, verdict='amber', n2 keeps original result_tree_sha!
        const excluded = await core.goals.reduceGoal(created.goal.id, { excludeNodeIds: ['n2'] });
        assert.equal(excluded.goal.state, 'review_required');
        assert.equal(excluded.goal.verdict, 'amber');
        assert.ok(excluded.goal.merged_tree_sha);
        const n2After = excluded.nodes.find((n) => n.node_key === 'n2')!;
        assert.equal(n2After.state, 'degraded');
        assert.ok(n2After.result_tree_sha, 'Excluded node must preserve original result_tree_sha');
        assert.deepEqual(excluded.excludedNodeIds, [n2After.id]);
        assert.equal(await core.ledger.readFileFromTree(repo, excluded.goal.merged_tree_sha, 'shared.mjs'), 'export const tag = "n1";\n');

        // Re-include n2 with explicit `theirs` choice -> monotonic rounds & n2 content wins
        const reincluded = await core.goals.reduceGoal(created.goal.id, {
          includeNodeIds: ['n2'],
          resolutions: [{ path: 'shared.mjs', choice: 'theirs' }],
        });
        assert.equal(reincluded.goal.state, 'review_required');
        assert.equal(await core.ledger.readFileFromTree(repo, reincluded.goal.merged_tree_sha!, 'shared.mjs'), 'export const tag = "n2";\n');
        const rounds = reincluded.mergeAttempts.map((a) => a.round);
        assert.deepEqual(rounds, rounds.map((_, i) => i + 1));
      } finally {
        await core.shutdown();
        storage.close();
      }
    } finally {
      rmTemp(root);
    }
  });

  it('skips AI strictly on non-text conflicts (binary & modify/delete) and resolves via explicit ours/theirs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-v12a-binary-'));
    try {
      const repo = await initTempGitRepo(root);
      const storage = openStorage(join(root, 'data'));
      const fake = new FakeDeterministicAdapter();
      const adapters = new RuntimeAdapterRegistry();
      adapters.register(fake);
      const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 2 });

      try {
        const project = await core.registerProject(repo, 'Binary Repo');
        const baseSha = await core.ledger.headSha(repo);
        core.harnesses.create({ id: 'h-a', adapterKind: 'fake', name: 'A', binOrUrl: 'fake', policy: { pricingTier: 'free' } });

        // Create two trees with conflicting binary `asset.bin` (containing NUL bytes)
        const mkBinTree = async (bytes: Buffer): Promise<string> => {
          const wt = mkdtempSync(join(tmpdir(), 'agentos-wt-bin-'));
          rmSync(wt, { recursive: true, force: true });
          await core.ledger.ensureWorktree(repo, wt, baseSha);
          writeFileSync(join(wt, 'asset.bin'), bytes);
          await runGit(wt, ['add', 'asset.bin']);
          const tree = (await runGit(wt, ['write-tree'])).stdout.trim();
          await core.ledger.removeWorktree(repo, wt);
          return tree;
        };
        const t1 = await mkBinTree(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
        const t2 = await mkBinTree(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xfe, 0xff]));

        // Also test modify/delete at ledger level directly
        const wtDel = mkdtempSync(join(tmpdir(), 'agentos-wt-del-'));
        rmSync(wtDel, { recursive: true, force: true });
        await core.ledger.ensureWorktree(repo, wtDel, baseSha);
        rmSync(join(wtDel, 'README.md'));
        await runGit(wtDel, ['add', '-A']);
        const tDel = (await runGit(wtDel, ['write-tree'])).stdout.trim();
        await core.ledger.removeWorktree(repo, wtDel);

        const tMod = await core.ledger.applyTextEditsToTree(
          repo,
          await core.ledger.treeShaForCommit(repo, baseSha),
          [{ path: 'README.md', content: '# Modified line\n' }],
        );
        const mdMerge = await core.ledger.mergeTreesThreeWay(repo, baseSha, tMod, tDel);
        assert.equal(mdMerge.ok, false);
        assert.equal(mdMerge.conflicts[0]!.kind, 'modify_delete');

        // Seed a Goal in `review_required` with two binary-conflicting succeeded workspace nodes
        const g = await core.goals.createGoal({
          projectId: project.id,
          title: 'Binary Conflict Goal',
          objective: 'Ensure binary never invokes AI',
          resolverHarnessId: 'h-a',
          nodes: [
            { nodeKey: 'n1', title: 'Bin 1', objective: 'b1', outputMode: 'workspace', criticality: 'critical', harnessId: 'h-a' },
            { nodeKey: 'n2', title: 'Bin 2', objective: 'b2', outputMode: 'workspace', criticality: 'critical', harnessId: 'h-a' },
          ],
        });
        storage.db.prepare("UPDATE goals SET state = 'running' WHERE id = ?").run(g.goal.id);
        storage.db.prepare("UPDATE goal_nodes SET state = 'succeeded', result_tree_sha = ? WHERE goal_id = ? AND node_key = 'n1'").run(t1, g.goal.id);
        storage.db.prepare("UPDATE goal_nodes SET state = 'succeeded', result_tree_sha = ? WHERE goal_id = ? AND node_key = 'n2'").run(t2, g.goal.id);

        await core.goals.advanceGoal(g.goal.id);
        const escalated = core.goals.getGoalDetail(g.goal.id);
        assert.equal(escalated.goal.state, 'conflict_escalated');
        assert.equal(escalated.mergeAttempts.filter((a) => a.strategy === 'ai_resolve').length, 0, 'Binary conflict MUST skip AI');
        assert.equal(escalated.activeConflicts?.items[0]?.kind, 'binary');

        const resolved = await core.goals.reduceGoal(g.goal.id, {
          resolutions: [{ path: 'asset.bin', choice: 'theirs' }],
        });
        assert.equal(resolved.goal.state, 'review_required');
        assert.ok(resolved.goal.merged_tree_sha);
      } finally {
        await core.shutdown();
        storage.close();
      }
    } finally {
      rmTemp(root);
    }
  });

  it('parks semantic conflict (clean merge + red total truth) without auto-editing repo, then passes after manual fixGoalTruth', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-v12a-semantic-'));
    try {
      const repo = await initTempGitRepo(root);
      const storage = openStorage(join(root, 'data'));
      const fake = new FakeDeterministicAdapter();
      fake.setHarnessScript('h-lib', {
        summary: 'Renamed greet -> greetV2',
        steps: [{ op: 'write_file', path: 'lib.mjs', content: 'export function greetV2() { return "hi-v2"; }\n' }],
      });
      fake.setHarnessScript('h-app', {
        summary: 'Added extra app log keeping old greet()',
        steps: [{ op: 'write_file', path: 'app.mjs', content: 'import { greet } from "./lib.mjs";\nif (greet() !== "hi") process.exit(1);\n// extra comment\n' }],
      });
      fake.setHarnessScript('h-fix', {
        summary: 'Updated app.mjs to greetV2',
        steps: [{ op: 'write_file', path: 'app.mjs', content: 'import { greetV2 } from "./lib.mjs";\nif (greetV2() !== "hi-v2") process.exit(1);\n' }],
      });
      const adapters = new RuntimeAdapterRegistry();
      adapters.register(fake);
      const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 3 });
      core.start();

      try {
        const project = await core.registerProject(repo, 'Semantic Repo');
        core.updateProjectTruthProfile(project.id, project.version, {
          checks: [{ kind: 'command', command: process.execPath, args: ['app.mjs'], timeoutMs: 15_000 }],
        });
        for (const id of ['h-lib', 'h-app', 'h-fix']) {
          core.harnesses.create({ id, adapterKind: 'fake', name: id, binOrUrl: 'fake', policy: { pricingTier: 'free' } });
        }

        const created = await core.goals.createGoal({
          projectId: project.id,
          title: 'Semantic Breakage',
          objective: 'Rename greet across files',
          nodes: [
            { nodeKey: 'n1', title: 'Lib', objective: 'rename', outputMode: 'workspace', criticality: 'critical', harnessId: 'h-lib' },
            { nodeKey: 'n2', title: 'App', objective: 'comment', outputMode: 'workspace', criticality: 'critical', harnessId: 'h-app' },
          ],
        });
        await core.goals.approveAndStart(created.goal.id, created.goal.version);
        const redDetail = await core.goals.waitForGoalSettled(created.goal.id, 20_000);

        // Decision #4: clean merge + failed total truth -> review_required (red), NO auto AI fix!
        assert.equal(redDetail.goal.state, 'review_required');
        assert.equal(redDetail.goal.verdict, 'red');
        assert.ok(redDetail.goal.merged_tree_sha);
        assert.equal(redDetail.mergeAttempts.filter((a) => a.strategy === 'ai_resolve').length, 0);
        assert.equal(redDetail.totalTruth?.verdict, 'red');

        // Manual semantic fix -> turns green!
        const fixed = await core.goals.fixGoalTruth(created.goal.id, { harnessId: 'h-fix', instruction: 'Switch to greetV2' });
        assert.equal(fixed.goal.state, 'review_required');
        assert.equal(fixed.goal.verdict, 'green');
        assert.equal(fixed.totalTruth?.verdict, 'green');
        assert.notEqual(fixed.goal.merged_tree_sha, redDetail.goal.merged_tree_sha);
      } finally {
        await core.shutdown();
        storage.close();
      }
    } finally {
      rmTemp(root);
    }
  });

  it('reconciles crashed reducing goals on boot and serves Feishu Goal cards, optimistic-lock approve, green-only accept, /goals & /digest', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-v12a-feishu-'));
    const sentCards: Array<{ title: string; hasButton: boolean; raw: string }> = [];
    const sentReplies: string[] = [];

    const mockFeishu = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const url = req.url ?? '';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (url.includes('tenant_access_token')) {
          res.end(JSON.stringify({ code: 0, tenant_access_token: 'tok-test', expire: 7200 }));
          return;
        }
        if (url.includes('/im/v1/messages') && url.includes('/reply')) {
          const parsed = JSON.parse(body) as { content?: string };
          const inner = JSON.parse(parsed.content ?? '{}') as { text?: string };
          sentReplies.push(inner.text ?? '');
          res.end(JSON.stringify({ code: 0, data: { message_id: 'm-reply' } }));
          return;
        }
        if (url.includes('/im/v1/messages')) {
          const parsed = JSON.parse(body) as { content?: string };
          const cardStr = parsed.content ?? '{}';
          const card = JSON.parse(cardStr) as {
            header?: { title?: { content?: string } };
            body?: { elements?: Array<{ tag?: string }> };
          };
          sentCards.push({
            title: card.header?.title?.content ?? '',
            hasButton: Boolean(card.body?.elements?.some((e) => e.tag === 'button')),
            raw: cardStr,
          });
          res.end(JSON.stringify({ code: 0, data: { message_id: `m-${sentCards.length}` } }));
          return;
        }
        res.end(JSON.stringify({ code: 0, data: {} }));
      });
    });
    await new Promise<void>((r) => mockFeishu.listen(0, '127.0.0.1', () => r()));
    const fAddr = mockFeishu.address();
    const baseUrl = `http://127.0.0.1:${typeof fAddr === 'object' && fAddr ? fAddr.port : 0}`;

    try {
      const repo = await initTempGitRepo(root);
      const storage = openStorage(join(root, 'data'));
      const fake = new FakeDeterministicAdapter();
      fake.setHarnessScript('h-ok', {
        summary: '# Feishu Goal Report\n\nClean report verified against repository baseline without issues.',
        steps: [{ op: 'message', text: 'all good' }],
      });
      const adapters = new RuntimeAdapterRegistry();
      adapters.register(fake);
      const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 2 });
      core.start();

      const feishu = new FeishuChannelService(core, {
        appId: 'cli_test',
        appSecret: 'sec_test',
        baseUrl,
        enableLongConn: false,
        pollIntervalMs: 60_000,
      });
      feishu.setTarget({ receiveId: 'ou_test_owner', receiveIdType: 'open_id', ownerOpenId: 'ou_test_owner' });

      try {
        const project = await core.registerProject(repo, 'Feishu Goal Repo');
        core.updateProjectTruthProfile(project.id, project.version, { notifyMode: 'all' });
        core.harnesses.create({ id: 'h-ok', adapterKind: 'fake', name: 'OK', binOrUrl: 'fake', policy: { pricingTier: 'free' } });

        // Create Goal with blueprint -> emits `goal.awaiting_approval` card with `approve_goal` button!
        const created = await core.goals.createGoal({
          projectId: project.id,
          title: 'Feishu Interactive Goal',
          objective: 'Test Feishu approve + accept + /goals + /digest',
          nodes: [
            { nodeKey: 'n1', title: 'Report', objective: 'write report', outputMode: 'artifact', criticality: 'critical', harnessId: 'h-ok' },
          ],
        });
        await feishu.flushOutbox();
        assert.ok(sentCards.some((c) => c.title.includes('蓝图待确认') && c.hasButton));

        // /goals and /digest text commands
        await feishu.handleIncomingPayload('websocket', 'event', {
          header: { event_type: 'im.message.receive_v1' },
          event: {
            sender: { sender_id: { open_id: 'ou_test_owner' }, sender_type: 'user' },
            message: { message_id: 'msg-1', message_type: 'text', content: JSON.stringify({ text: '/goals' }) },
          },
        });
        await feishu.handleIncomingPayload('websocket', 'event', {
          header: { event_type: 'im.message.receive_v1' },
          event: {
            sender: { sender_id: { open_id: 'ou_test_owner' }, sender_type: 'user' },
            message: { message_id: 'msg-2', message_type: 'text', content: JSON.stringify({ text: '/digest' }) },
          },
        });
        assert.ok(sentReplies.some((t) => t.includes('Feishu Interactive Goal')));
        assert.ok(sentReplies.some((t) => t.includes('目标团队')));

        // Stale version card action rejected cleanly
        const staleResp = (await feishu.handleIncomingPayload('websocket', 'card', {
          header: { event_type: 'card.action.trigger' },
          event: {
            operator: { open_id: 'ou_test_owner' },
            action: { value: { action: 'approve_goal', goalId: created.goal.id, version: 99 } },
          },
        })) as { toast?: { type?: string } };
        assert.equal(staleResp.toast?.type, 'warning');

        // Valid version approves & starts goal
        const okResp = (await feishu.handleIncomingPayload('websocket', 'card', {
          header: { event_type: 'card.action.trigger' },
          event: {
            operator: { open_id: 'ou_test_owner' },
            action: { value: { action: 'approve_goal', goalId: created.goal.id, version: 1 } },
          },
        })) as { toast?: { type?: string } };
        assert.equal(okResp.toast?.type, 'success');

        const settled = await core.goals.waitForGoalSettled(created.goal.id, 15_000);
        assert.equal(settled.goal.state, 'review_required');
        assert.equal(settled.goal.verdict, 'green');
        await feishu.flushOutbox();
        assert.ok(sentCards.some((c) => c.title.includes('目标团队全绿') && c.hasButton));

        // Guard: non-green goal cannot be accepted via mobile Feishu card
        storage.db.prepare("UPDATE goals SET verdict = 'amber' WHERE id = ?").run(created.goal.id);
        const blockedAccept = (await feishu.handleIncomingPayload('websocket', 'card', {
          header: { event_type: 'card.action.trigger' },
          event: {
            operator: { open_id: 'ou_test_owner' },
            action: { value: { action: 'accept_goal', goalId: created.goal.id } },
          },
        })) as { toast?: { type?: string } };
        assert.equal(blockedAccept.toast?.type, 'warning');

        // Restore green -> mobile accept succeeds and cascades child task!
        storage.db.prepare("UPDATE goals SET verdict = 'green' WHERE id = ?").run(created.goal.id);
        const acceptedResp = (await feishu.handleIncomingPayload('websocket', 'card', {
          header: { event_type: 'card.action.trigger' },
          event: {
            operator: { open_id: 'ou_test_owner' },
            action: { value: { action: 'accept_goal', goalId: created.goal.id } },
          },
        })) as { toast?: { type?: string } };
        assert.equal(acceptedResp.toast?.type, 'success');
        assert.equal(core.goals.getGoal(created.goal.id).state, 'completed');

        // Crash recovery: `reducing` goal + `running` attempt reconciled on boot -> conflict_escalated / failed
        const gCrash = await core.goals.createGoal({
          projectId: project.id,
          title: 'Crashed Reduce Goal',
          objective: 'Simulate restart mid-reduce',
          nodes: [
            { nodeKey: 'n1', title: 'Node', objective: 'x', outputMode: 'workspace', criticality: 'critical', harnessId: 'h-ok' },
          ],
        });
        storage.db.prepare("UPDATE goals SET state = 'reducing' WHERE id = ?").run(gCrash.goal.id);
        storage.db.prepare(`
          INSERT INTO goal_merge_attempts (id, goal_id, round, strategy, conflict_files_json, state, detail, created_at)
          VALUES ('att-crash', ?, 1, 'ai_resolve', '["shared.mjs"]', 'running', '{"phase":"ai_resolve"}', ?)
        `).run(gCrash.goal.id, Date.now());

        reconcileOnBoot(core.storage, core.locks, core.events);
        const afterBoot = core.goals.getGoalDetail(gCrash.goal.id);
        assert.equal(afterBoot.goal.state, 'conflict_escalated');
        assert.equal(afterBoot.mergeAttempts[0]!.state, 'failed');
        assert.equal(afterBoot.mergeAttempts[0]!.parsedDetail?.phase, 'boot_reconcile');

        // Flush outbox -> conflict card MUST be read-only (NO button!)
        sentCards.length = 0;
        await feishu.flushOutbox();
        const conflictCard = sentCards.find((c) => c.title.includes('合并冲突'));
        assert.ok(conflictCard);
        assert.equal(conflictCard.hasButton, false, 'Conflict card must be read-only on mobile');

        // Regression: suppress child `run.failed` & `run.interrupted` cards even when critical node is `failed` or `running`
        const gChildFail = await core.goals.createGoal({
          projectId: project.id,
          title: 'Child Failure Suppress Goal',
          objective: 'Ensure no duplicate child failure cards',
          nodes: [
            { nodeKey: 'crit', title: 'Critical Node', objective: 'x', outputMode: 'artifact', criticality: 'critical', harnessId: 'h-ok' },
          ],
        });
        const critNode = gChildFail.nodes[0]!;
        const fakeTask = await core.submitTask(
          { projectId: project.id, title: 'child crit task', description: 'x', acceptance: 'x', acceptanceKind: 'evidence-review', paths: [], harnessId: 'h-ok' },
          'goal-suppress-child-fail-test',
        );
        storage.db.prepare("UPDATE goal_nodes SET task_id = ?, latest_run_id = ?, state = 'failed' WHERE id = ?")
          .run(fakeTask.taskId, fakeTask.runId, critNode.id);
        storage.db.prepare("UPDATE goals SET state = 'partial_failed' WHERE id = ?").run(gChildFail.goal.id);
        core.events.emit({ type: 'run.interrupted', projectId: project.id, taskId: fakeTask.taskId, runId: fakeTask.runId, payload: { message: 'idle timeout' } });
        core.events.emit({ type: 'run.failed', projectId: project.id, taskId: fakeTask.taskId, runId: fakeTask.runId, payload: { message: 'ECONNREFUSED' } });
        core.events.emit({ type: 'goal.partial_failed', projectId: project.id, payload: { goalId: gChildFail.goal.id, failedNodes: ['crit(transient)'], succeeded: 0, total: 1 } });

        sentCards.length = 0;
        await feishu.flushOutbox();
        assert.ok(!sentCards.some((c) => c.title.includes('任务执行失败') || c.title.includes('任务已中断')), 'Goal child run.failed/run.interrupted must be suppressed');
        assert.ok(sentCards.some((c) => c.title.includes('异常') || c.title.includes('部分失败')), 'Goal-level partial_failed card must still be sent');
      } finally {
        await core.shutdown();
        storage.close();
      }
    } finally {
      await new Promise<void>((r) => mockFeishu.close(() => r()));
      rmTemp(root);
    }
  });

  it('preserves ai_resolve tree SHA when a later node merges cleanly, rolls back fixGoalTruth on throw, and clears stale totalTruth when all workspace nodes are excluded', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-v12a-reg-'));
    try {
      const repo = await initTempGitRepo(root);
      const storage = openStorage(join(root, 'data'));
      const fake = new FakeDeterministicAdapter();
      fake.setHarnessScript('h-1', {
        summary: 'Edit shared v1',
        steps: [{ op: 'write_file', path: 'shared.mjs', content: 'export const tag = "one";\nexport const count = 1;\n' }],
      });
      fake.setHarnessScript('h-2', {
        summary: 'Edit shared v2',
        steps: [{ op: 'write_file', path: 'shared.mjs', content: 'export const tag = "two";\nexport const count = 2;\n' }],
      });
      fake.setHarnessScript('h-3', {
        summary: 'Add extra.mjs cleanly',
        steps: [{ op: 'write_file', path: 'extra.mjs', content: 'export const extra = true;\n' }],
      });
      fake.setHarnessScript('h-res', {
        summary: 'Resolve shared.mjs cleanly',
        steps: [{ op: 'write_file', path: 'shared.mjs', content: 'export const tag = "one+two";\nexport const count = 3;\n' }],
      });
      const adapters = new RuntimeAdapterRegistry();
      adapters.register(fake);
      const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 4 });
      core.start();
      try {
        const project = await core.registerProject(repo, 'reg-proj');
        core.updateProjectTruthProfile(project.id, project.version, { checks: [{ kind: 'no_ignored_touched' }] });
        for (const id of ['h-1', 'h-2', 'h-3', 'h-res']) {
          core.harnesses.create({
            id,
            adapterKind: 'fake',
            name: id,
            binOrUrl: 'fake',
            policy: { pricingTier: 'free' },
          });
        }

        const created = await core.goals.createGoal({
          projectId: project.id,
          title: 'Multi-node AI Resolve + Clean Tail',
          objective: 'Test audit SHA preservation and rollback invariants',
          resolverHarnessId: 'h-res',
          budget: { maxConflictResolveRounds: 1 },
          nodes: [
            { nodeKey: 'n1', title: 'One', objective: 'x', outputMode: 'workspace', criticality: 'critical', harnessId: 'h-1' },
            { nodeKey: 'n2', title: 'Two', objective: 'x', outputMode: 'workspace', criticality: 'critical', harnessId: 'h-2' },
            { nodeKey: 'n3', title: 'Three', objective: 'x', outputMode: 'workspace', criticality: 'optional', harnessId: 'h-3' },
          ],
        });
        await core.goals.approveAndStart(created.goal.id, created.goal.version);
        const settled = await core.goals.waitForGoalSettled(created.goal.id, 15_000);
        assert.equal(settled.goal.state, 'review_required');
        assert.ok(settled.goal.merged_tree_sha);

        const aiAtt = settled.mergeAttempts.find((a) => a.strategy === 'ai_resolve' && a.state === 'succeeded');
        const finalDetAtt = settled.mergeAttempts[settled.mergeAttempts.length - 1]!;
        assert.ok(aiAtt?.result_tree_sha, 'ai_resolve attempt should exist');
        assert.equal(finalDetAtt.strategy, 'deterministic');
        assert.equal(finalDetAtt.result_tree_sha, settled.goal.merged_tree_sha);
        assert.notEqual(
          aiAtt!.result_tree_sha,
          settled.goal.merged_tree_sha,
          'ai_resolve tree SHA must remain the post-n2 snapshot, not overwritten by post-n3 final tree',
        );
        assert.equal(await core.ledger.readFileFromTree(repo, aiAtt!.result_tree_sha!, 'extra.mjs'), null);
        assert.ok((await core.ledger.readFileFromTree(repo, settled.goal.merged_tree_sha!, 'extra.mjs'))?.includes('extra = true'));

        // Regression: fixGoalTruth throwing mid-flight rolls back goal to review_required & attempt to failed
        const origSubmit = core.submitTask.bind(core);
        const prevTree = settled.goal.merged_tree_sha!;
        core.submitTask = async () => {
          throw new Error('simulated submitTask failure');
        };
        await assert.rejects(
          () => core.goals.fixGoalTruth(created.goal.id, { harnessId: 'h-res' }),
          /simulated submitTask failure/,
        );
        core.submitTask = origSubmit;

        const afterThrow = core.goals.getGoalDetail(created.goal.id);
        assert.equal(afterThrow.goal.state, 'review_required');
        assert.equal(afterThrow.goal.merged_tree_sha, prevTree);
        assert.equal(
          afterThrow.mergeAttempts.filter((a) => a.state === 'running').length,
          0,
          'No dangling running merge attempt after fixGoalTruth throw',
        );
        const failedFix = afterThrow.mergeAttempts[afterThrow.mergeAttempts.length - 1]!;
        assert.equal(failedFix.state, 'failed');
        assert.equal(failedFix.parsedDetail?.phase, 'semantic_fix');

        // Regression: excluding all workspace nodes clears merged_tree_sha, stale merged totalTruth, and mergedChangedFiles;
        // under v2.0-b honest green gate (Decision D4), zero-change Goal records an amber `unverified_no_checks` totalTruth on base tree.
        const afterExcludeAll = await core.goals.reduceGoal(created.goal.id, {
          excludeNodeIds: settled.nodes.map((n) => n.id),
        });
        assert.equal(afterExcludeAll.goal.merged_tree_sha, null);
        assert.equal(afterExcludeAll.goal.verdict, 'amber');
        assert.equal(afterExcludeAll.totalTruth?.verdict, 'amber');
        assert.notEqual(afterExcludeAll.totalTruth?.treeSha, prevTree);
        assert.ok(
          afterExcludeAll.totalTruth?.reasons.some((r) => r === 'unverified_no_checks' || r === 'critical_node_skipped' || r === 'node_degraded'),
        );
        assert.deepEqual(afterExcludeAll.mergedChangedFiles, []);
        const diffView = await core.goals.getGoalDiff(created.goal.id);
        assert.equal(diffView.totalTruth, null);
      } finally {
        await core.shutdown();
        storage.close();
      }
    } finally {
      rmTemp(root);
    }
  });
});
