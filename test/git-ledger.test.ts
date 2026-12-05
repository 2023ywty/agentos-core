import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { CoreError } from '../src/domain/errors.js';
import { GitLedger } from '../src/workspace/git-ledger.js';
import { runGit } from '../src/workspace/safe-git.js';

describe('GitLedger worktree, parented ckpt, tree diff, ignored detection & L2 replay', () => {
  it('supports parented checkpoints, ancestor lineage, ignored_touched, pruning, and L2 read-tree replay', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-git-ledger-'));
    const repo = join(root, 'repo');
    mkdirSync(repo, { recursive: true });

    try {
      await runGit(repo, ['init', '-b', 'main']);
      await runGit(repo, ['config', 'user.email', 'test@agentos.local']);
      await runGit(repo, ['config', 'user.name', 'Test']);
      writeFileSync(join(repo, '.gitattributes'), '* text=auto eol=lf\n', 'utf8');
      writeFileSync(join(repo, '.gitignore'), '*.log\n', 'utf8');
      writeFileSync(join(repo, 'app.ts'), 'export const v = 1;\n', 'utf8');
      await runGit(repo, ['add', '-A']);
      await runGit(repo, ['commit', '-m', 'initial']);

      const ledger = new GitLedger();
      const base = await ledger.headSha(repo);
      const wt = join(root, 'wt-1');
      await ledger.ensureWorktree(repo, wt, base);
      const baselineIgnored = await ledger.listIgnoredFiles(wt);

      // Step 1: modify tracked file + create ignored debug.log
      writeFileSync(join(wt, 'app.ts'), 'export const v = 2;\n', 'utf8');
      writeFileSync(join(wt, 'debug.log'), 'secret trace\n', 'utf8');

      const snap1 = await ledger.captureSnapshot(repo, wt, 'run-a', 1, base, { baselineIgnored });
      assert.deepEqual(snap1.ignoredTouched, ['debug.log']);

      // HEAD must remain unchanged; diff base..HEAD is empty while diff base..treeSha has +v = 2
      assert.equal(await ledger.headSha(wt), base);
      const headDiff = (await runGit(wt, ['diff', base, 'HEAD'])).stdout.trim();
      assert.equal(headDiff, '');
      const treeDiff1 = await ledger.diffFromRunBase(repo, base, snap1.treeSha);
      assert.match(treeDiff1, /\+export const v = 2;/);

      // Step 2: second chained checkpoint (parent = snap1.ckptCommitSha)
      writeFileSync(join(wt, 'app.ts'), 'export const v = 3;\n', 'utf8');
      const snap2 = await ledger.captureSnapshot(repo, wt, 'run-a', 2, snap1.ckptCommitSha, { baselineIgnored });

      // Lineage checks:
      // Agentic: base is ancestor of snap1 & snap2!
      await ledger.assertBaseLineage(repo, 'evidence-review', base, snap1.ckptCommitSha);
      await ledger.assertBaseLineage(repo, 'evidence-review', base, snap2.ckptCommitSha);
      await ledger.assertBaseLineage(repo, 'evidence-review', snap1.ckptCommitSha, snap2.ckptCommitSha);

      // Proposal: strict equality rejects even descendant commit!
      await ledger.assertBaseLineage(repo, 'byte-review', base, base);
      await assert.rejects(
        () => ledger.assertBaseLineage(repo, 'byte-review', base, snap1.ckptCommitSha),
        (err: unknown) => err instanceof CoreError && err.status === 409 && err.denial === 'approval_scope',
      );

      // Diff between snap1 and snap2 only shows v = 2 -> v = 3 (no duplicate history!)
      const deltaDiff = await ledger.diffFromRunBase(repo, snap1.ckptCommitSha, snap2.treeSha);
      assert.match(deltaDiff, /-export const v = 2;/);
      assert.match(deltaDiff, /\+export const v = 3;/);

      // L2 replay into fresh worktree restores snap1 cleanly
      const wtReplay = join(root, 'wt-replay');
      await ledger.ensureWorktree(repo, wtReplay, base);
      const newRunBase = await ledger.replayTreeToWorktree(wtReplay, snap1.ckptCommitSha, snap1.treeSha);
      assert.equal(newRunBase, snap1.ckptCommitSha);
      assert.equal(readFileSync(join(wtReplay, 'app.ts'), 'utf8'), 'export const v = 2;\n');

      // Prune checkpoints keeping latest 1 while protecting snap1 ref
      const removed = await ledger.pruneCheckpoints(repo, 'run-a', 1, new Set([snap1.refName]));
      assert.deepEqual(removed, []);
      const removedUnprotected = await ledger.pruneCheckpoints(repo, 'run-a', 1);
      assert.deepEqual(removedUnprotected, [snap1.refName]);

      // Regression: real repos with NO local user.name/user.email (since safe-git isolates GIT_CONFIG_GLOBAL=NUL)
      // must still succeed in BOTH captureSnapshot and applyTreeToBranch!
      await runGit(repo, ['config', '--unset', 'user.name']);
      await runGit(repo, ['config', '--unset', 'user.email']);
      writeFileSync(join(wt, 'app.ts'), 'export const v = 4;\n', 'utf8');
      const snap3 = await ledger.captureSnapshot(repo, wt, 'run-no-local-id', 1, snap2.ckptCommitSha, {
        baselineIgnored,
      });
      assert.ok(snap3.ckptCommitSha.length >= 40);
      const branchRes = await ledger.applyTreeToBranch(
        repo,
        base,
        snap3.treeSha,
        'agentos/no-local-git-identity',
        'Apply without local git user config',
      );
      assert.equal(branchRes.branchName, 'agentos/no-local-git-identity');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
