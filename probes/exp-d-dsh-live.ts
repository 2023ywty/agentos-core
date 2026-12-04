import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config as loadEnv } from 'dotenv';
import { ControlPlane } from '../src/core/control-plane.js';
import { AcpAdapter } from '../src/runtime/acp-adapter.js';
import { RuntimeAdapterRegistry } from '../src/runtime/adapter.js';
import { openStorage } from '../src/storage/database.js';
import { runGit } from '../src/workspace/safe-git.js';

async function main(): Promise<void> {
  loadEnv({ path: join(process.cwd(), '.env'), quiet: true });
  if (!process.env.DEEPSEEK_API_KEY) throw new Error('DEEPSEEK_API_KEY missing in .env');

  const dshBin = join(process.cwd(), '.tools', 'node_modules', '.bin', 'dsh.cmd');
  const root = mkdtempSync(join(tmpdir(), 'agentos-live-dsh-'));
  const repo = join(root, 'code-repo');
  mkdirSync(repo, { recursive: true });
  await runGit(repo, ['init', '-b', 'main']);
  await runGit(repo, ['config', 'user.email', 'probe@agentos.local']);
  await runGit(repo, ['config', 'user.name', 'Probe']);
  writeFileSync(join(repo, '.gitattributes'), '* text=auto eol=lf\n', 'utf8');
  writeFileSync(join(repo, 'math.ts'), 'export function add(a: number, b: number): number {\n  return a - b;\n}\n', 'utf8');
  await runGit(repo, ['add', '-A']);
  await runGit(repo, ['commit', '-m', 'init buggy math']);

  const storage = openStorage(join(root, 'data'));
  const adapters = new RuntimeAdapterRegistry();
  adapters.register(new AcpAdapter());
  const core = new ControlPlane(storage, adapters, { allowedRoots: [root], maxConcurrentRuns: 2 });

  try {
    const proj = await core.registerProject(repo, 'Live DSH Repo');
    core.harnesses.create({
      id: 'dsh-acp',
      adapterKind: 'acp',
      name: 'DeepSeek Harness (ACP)',
      binOrUrl: dshBin,
      args: ['acp'],
      envRefs: ['DEEPSEEK_API_KEY'],
      policy: {
        model: 'deepseek-flash',
        timeoutMs: 90_000,
        externalEffectDefault: 'deny',
        allowDirectDiskWrite: true,
        checkpointEveryToolCalls: 2,
      },
    });

    // Record measured Windows capabilities from Experiment A into SQLite
    core.harnesses.recordCapabilities({
      harnessId: 'dsh-acp',
      versionId: '0.2.2-rc.5',
      env: 'win32',
      fsDelegate: false,
      directDiskWriteBypass: true,
      terminalDelegate: false,
      sessionLoad: false,
      sessionResume: true,
      evidenceRef: 'probes/artifacts/dsh-acp-win32.jsonl',
    });

    const submitted = await core.submitTask({
      projectId: proj.id,
      title: 'Fix add bug in math.ts',
      description: 'Fix the bug in math.ts so add(a, b) returns a + b instead of a - b. Do not run shell commands; only edit math.ts.',
      paths: ['math.ts'],
      acceptanceKind: 'evidence-review',
      harnessId: 'dsh-acp',
    }, `live-dsh-${Date.now()}`);

    await core.waitForIdle(90_000);
    const run = core.getRun(submitted.runId);
    assert.equal(run.state, 'succeeded', `DSH run failed: ${run.error}`);

    const diff = await core.getRunDiff(run.id);
    assert.match(diff.diff, /\+  return a \+ b;/);
    assert.equal(diff.changedFiles.includes('math.ts'), true);

    const exported = await core.exportRunPatch(run.id);
    const applied = await core.applyRunToBranch(run.id, { autoAccept: true, decidedBy: 'live-owner' });
    const branchFile = (await runGit(repo, ['show', `${applied.branchName}:math.ts`])).stdout;
    assert.match(branchFile, /return a \+ b;/);
    // Source repo main working tree stays untouched!
    assert.match(readFileSync(join(repo, 'math.ts'), 'utf8'), /return a - b;/);

    console.log(JSON.stringify({
      ok: true,
      harnessId: run.harness_id,
      harnessBinVersion: run.harness_bin_version,
      runId: run.id,
      durationMs: run.duration_ms,
      tokenIn: run.token_in,
      tokenSource: run.token_source,
      writeEnforcement: run.write_enforcement,
      runBase: diff.runBase,
      treeSha: diff.treeSha,
      evidenceSummary: diff.evidenceSummary,
      appliedBranch: applied.branchName,
      appliedCommit: applied.commitSha,
      patch: exported.patch,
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
