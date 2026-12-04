import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config as loadEnv } from 'dotenv';
import { ControlPlane, evaluateTokenComparison } from '../src/core/control-plane.js';
import { AcpAdapter } from '../src/runtime/acp-adapter.js';
import { RuntimeAdapterRegistry } from '../src/runtime/adapter.js';
import { openStorage } from '../src/storage/database.js';
import { runGit } from '../src/workspace/safe-git.js';

/**
 * Live 2-way Fork-Run head-to-head on Windows:
 *   Variant A: dsh-acp (DeepSeek V4.1 Flash via @deepseek-ai/dsh)
 *   Variant B: codebuddy-acp (Hy4 Flash via @tencent-ai/codebuddy-code, with client-delegated fs/write_text_file!)
 */
async function main(): Promise<void> {
  loadEnv({ path: join(process.cwd(), '.env'), quiet: true });
  if (!process.env.DEEPSEEK_API_KEY) throw new Error('DEEPSEEK_API_KEY missing in .env');

  const binDir = join(process.cwd(), '.tools', 'node_modules', '.bin');
  const dshBin = join(binDir, 'dsh.cmd');
  const cbBin = join(binDir, 'codebuddy.cmd');

  const root = mkdtempSync(join(tmpdir(), 'agentos-live-fork-'));
  const repo = join(root, 'fork-repo');
  mkdirSync(repo, { recursive: true });
  await runGit(repo, ['init', '-b', 'main']);
  await runGit(repo, ['config', 'user.email', 'probe@agentos.local']);
  await runGit(repo, ['config', 'user.name', 'Probe']);
  writeFileSync(join(repo, '.gitattributes'), '* text=auto eol=lf\n', 'utf8');
  writeFileSync(
    join(repo, 'calc.ts'),
    'export function multiply(a: number, b: number): number {\n  return a + b;\n}\n',
    'utf8',
  );
  await runGit(repo, ['add', '-A']);
  await runGit(repo, ['commit', '-m', 'init buggy calc']);

  const storage = openStorage(join(root, 'data'));
  const adapters = new RuntimeAdapterRegistry();
  adapters.register(new AcpAdapter());
  const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 3 });

  try {
    const proj = await core.registerProject(repo, 'Live Fork Repo');

    core.harnesses.create({
      id: 'dsh-v41-flash',
      adapterKind: 'acp',
      name: 'DeepSeek Harness (V4.1 Flash)',
      binOrUrl: dshBin,
      args: ['acp'],
      envRefs: ['DEEPSEEK_API_KEY'],
      policy: {
        model: 'deepseek-flash',
        timeoutMs: 90_000,
        autoApproveInWorktree: true,
        allowDirectDiskWrite: true,
        externalEffectDefault: 'deny',
      },
    });
    core.harnesses.recordCapabilities({
      harnessId: 'dsh-v41-flash',
      versionId: '0.2.2-rc.5',
      env: 'win32',
      fsDelegate: false,
      directDiskWriteBypass: true,
      terminalDelegate: false,
      sessionLoad: false,
      sessionResume: true,
      evidenceRef: 'probes/artifacts/dsh-acp-win32.jsonl',
    });

    core.harnesses.create({
      id: 'codebuddy-hy4-flash',
      adapterKind: 'acp',
      name: 'CodeBuddy ACP (Hy4 Flash)',
      binOrUrl: cbBin,
      args: ['--acp', '--model', 'hy4flash-free'],
      envRefs: [],
      policy: {
        model: 'hy4flash-free',
        timeoutMs: 90_000,
        autoApproveInWorktree: true,
        externalEffectDefault: 'deny',
      },
    });
    core.harnesses.recordCapabilities({
      harnessId: 'codebuddy-hy4-flash',
      versionId: '2.189.0',
      env: 'win32',
      fsDelegate: true,
      directDiskWriteBypass: false,
      terminalDelegate: false,
      sessionLoad: true,
      sessionResume: false,
      evidenceRef: 'probes/artifacts/codebuddy-acp-win32.jsonl',
    });

    // Seed parent task (draft-like single baseline) via direct SQL or first submit -> launch 2-way Fork-Run!
    const seed = await core.submitTask({
      projectId: proj.id,
      title: 'Fix multiply bug in calc.ts',
      description: 'Fix the bug in calc.ts so multiply(a, b) returns a * b instead of a + b. Only edit calc.ts; do not run shell commands.',
      paths: ['calc.ts'],
      acceptanceKind: 'evidence-review',
      harnessId: 'codebuddy-hy4-flash',
    }, `live-fork-seed-${Date.now()}`);
    await core.waitForIdle(90_000);

    const seedRun = core.getRun(seed.runId);
    assert.equal(seedRun.state, 'succeeded', `Seed codebuddy-hy4-flash failed: ${seedRun.error}`);
    const seedDiff = await core.getRunDiff(seedRun.id);
    assert.match(seedDiff.diff, /\+  return a \* b;/);
    // Verify client-executed fs/write_text_file evidence from codebuddy-acp!
    const seedEvents = core.listRunEvents(seedRun.id);
    const hasClientWrite = seedEvents.some(
      (e) => e.kind === 'tool_result' && e.evidence_source === 'client-executed',
    );
    assert.equal(hasClientWrite, true, 'Expected client-executed fs/write_text_file evidence from codebuddy-acp');

    // Now run 2-way Fork-Run head-to-head (maxSlots=2) comparing dsh-v41-flash vs codebuddy-hy4-flash!
    const exp = await core.createExperimentGroup(
      seed.taskId,
      [
        {
          harnessId: 'dsh-v41-flash',
          instruction: 'Fix calc.ts so multiply(a, b) returns a * b and add a 1-line JSDoc comment. Only edit calc.ts; do not run shell commands.',
        },
        {
          harnessId: 'codebuddy-hy4-flash',
          instruction: 'Fix calc.ts so multiply(a, b) returns a * b and add a 1-line JSDoc comment. Only edit calc.ts; do not run shell commands.',
        },
      ],
      'live-owner',
      2,
    );

    await core.waitForIdle(120_000);

    const results = await Promise.all(
      exp.runIds.map(async (id) => {
        const run = core.getRun(id);
        const diff = await core.getRunDiff(id);
        return {
          runId: id,
          harnessId: run.harness_id,
          state: run.state,
          error: run.error,
          durationMs: run.duration_ms,
          tokenIn: run.token_in,
          tokenOut: run.token_out,
          tokenSource: run.token_source,
          writeEnforcement: run.write_enforcement,
          evidenceSummary: diff.evidenceSummary,
          changedFiles: diff.changedFiles,
          diff: diff.diff,
        };
      }),
    );

    for (const r of results) {
      assert.equal(r.state, 'succeeded', `Fork variant ${r.harnessId} failed: ${r.error}`);
      assert.match(r.diff, /a \* b/);
    }

    // Pick winner (codebuddy-hy4-flash) and apply to isolated branch in source repo!
    const winner = results.find((r) => r.harnessId === 'codebuddy-hy4-flash')!;
    core.acceptDelivery(seed.taskId, winner.runId, 'live-owner', 'hy4-flash-winner');
    const applied = await core.applyRunToBranch(winner.runId, { branchName: 'agentos/live-fork-winner' });
    const branchCode = (await runGit(repo, ['show', `${applied.branchName}:calc.ts`])).stdout;
    assert.match(branchCode, /a \* b/);
    // Source repo main working tree stays 100% untouched!
    assert.match(readFileSync(join(repo, 'calc.ts'), 'utf8'), /return a \+ b;/);

    const tokenComparison = evaluateTokenComparison(results.map((r) => ({ token_source: r.tokenSource })));
    console.log(JSON.stringify({
      ok: true,
      experimentGroupId: exp.groupId,
      winnerRunId: winner.runId,
      appliedBranch: applied.branchName,
      tokenComparison,
      variants: results,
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
