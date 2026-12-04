import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config as loadEnv } from 'dotenv';
import { ControlPlane } from '../src/core/control-plane.js';
import { RuntimeAdapterRegistry } from '../src/runtime/adapter.js';
import { ProposalAdapter } from '../src/runtime/proposal-adapter.js';
import { openStorage } from '../src/storage/database.js';
import { runGit } from '../src/workspace/safe-git.js';

async function main(): Promise<void> {
  loadEnv({ path: join(process.cwd(), '.env'), quiet: true });
  const apiKey = process.env.DEEPSEEK_API_KEY;
  if (!apiKey) {
    throw new Error('DEEPSEEK_API_KEY is missing in .env');
  }
  const baseUrl = (process.env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com').replace(/\/+$/, '');
  const model = process.env.DEEPSEEK_MODEL ?? 'deepseek-flash';
  const endpoint = `${baseUrl}/responses`;

  const root = mkdtempSync(join(tmpdir(), 'agentos-live-proposal-'));
  const repo = join(root, 'doc-repo');
  mkdirSync(repo, { recursive: true });
  await runGit(repo, ['init', '-b', 'main']);
  await runGit(repo, ['config', 'user.email', 'probe@agentos.local']);
  await runGit(repo, ['config', 'user.name', 'Probe']);
  writeFileSync(join(repo, '.gitattributes'), '* text=auto eol=lf\n', 'utf8');
  writeFileSync(
    join(repo, 'abstract.md'),
    '# 摘要\n\n本文提出了一个基于控制平面的多智能体系统架构。\n\n## 关键词\n- AgentOS\n',
    'utf8',
  );
  await runGit(repo, ['add', '-A']);
  await runGit(repo, ['commit', '-m', 'init abstract']);

  const storage = openStorage(join(root, 'data'));
  const adapters = new RuntimeAdapterRegistry();
  adapters.register(new ProposalAdapter());
  const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 2 });

  try {
    const proj = await core.registerProject(repo, 'Doc Repo');
    core.harnesses.create({
      id: 'deepseek-proposal',
      adapterKind: 'proposal',
      name: `DeepSeek Proposal (${model})`,
      binOrUrl: endpoint,
      envRefs: ['DEEPSEEK_API_KEY', 'DEEPSEEK_MODEL'],
      policy: { model, timeoutMs: 60_000 },
    });

    const submitted = await core.submitTask({
      projectId: proj.id,
      title: '增补关键词',
      description: '在 abstract.md 的“关键词”列表末尾增加一项 `- Harness`，保持原文其余内容完全不变。',
      paths: ['abstract.md'],
      harnessId: 'deepseek-proposal',
    }, `live-prop-${Date.now()}`);

    assert.equal(core.getTask(submitted.taskId).acceptance_kind, 'byte-review');

    // Wait for proposal_write approval
    let todos: Array<{ id: string; kind: string; subject_digest: string }> = [];
    for (let i = 0; i < 600; i += 1) {
      const r = core.getRun(submitted.runId);
      if (r.state === 'failed') throw new Error(`Proposal run failed: ${r.error}`);
      todos = core.listPendingTodos(proj.id) as typeof todos;
      if (todos.length > 0) break;
      await new Promise((res) => setTimeout(res, 100));
    }
    assert.equal(todos.length, 1, 'Expected 1 pending proposal_write approval');
    assert.equal(todos[0]!.kind, 'proposal_write');

    // Source repo must be 100% untouched before approval!
    assert.equal(
      readFileSync(join(repo, 'abstract.md'), 'utf8'),
      '# 摘要\n\n本文提出了一个基于控制平面的多智能体系统架构。\n\n## 关键词\n- AgentOS\n',
    );

    // Approve proposal -> apply to isolated worktree -> capture tree_sha
    core.decideApproval(todos[0]!.id, todos[0]!.subject_digest, 'approve', 'live-owner');
    await core.waitForIdle(15_000);

    const runAfter = core.getRun(submitted.runId);
    assert.equal(runAfter.state, 'succeeded');

    const exported = await core.exportRunPatch(submitted.runId);
    assert.match(exported.patch, /Harness/);

    // Accept & apply to isolated branch in source repo (never touching main!)
    const applied = await core.applyRunToBranch(submitted.runId, { autoAccept: true, decidedBy: 'live-owner' });
    const branchLog = (await runGit(repo, ['show', `${applied.branchName}:abstract.md`])).stdout;
    assert.match(branchLog, /Harness/);

    // Verify source repo main branch & working tree are still pristine!
    assert.doesNotMatch(readFileSync(join(repo, 'abstract.md'), 'utf8'), /Harness/);

    console.log(JSON.stringify({
      ok: true,
      endpoint,
      model,
      runId: runAfter.id,
      tokenIn: runAfter.token_in,
      tokenOut: runAfter.token_out,
      runBase: exported.runBase,
      treeSha: exported.treeSha,
      appliedBranch: applied.branchName,
      appliedCommit: applied.commitSha,
      patchPreview: exported.patch,
    }, null, 2));
  } finally {
    await core.shutdown();
    storage.close();
    rmSync(root, { recursive: true, force: true });
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
