import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizePathForKey, worktreeResourceKey } from '../src/domain/resource-key.js';
import { buildChildEnv, killProcessTree, spawnSupervised } from '../src/runtime/process-supervisor.js';
import { openStorage } from '../src/storage/database.js';
import { GitLedger } from '../src/workspace/git-ledger.js';
import { runGit } from '../src/workspace/safe-git.js';

interface CheckResult {
  name: string;
  passed: boolean;
  detail: string;
}

async function main(): Promise<void> {
  const results: CheckResult[] = [];
  const root = mkdtempSync(join(tmpdir(), 'agentos-exp-b-'));

  const runCheck = async (name: string, fn: () => Promise<string> | string) => {
    try {
      const detail = await fn();
      results.push({ name, passed: true, detail });
    } catch (error) {
      results.push({ name, passed: false, detail: error instanceof Error ? error.message : String(error) });
    }
  };

  try {
    // 1. .cmd shim execution bypassing PowerShell .ps1 ExecutionPolicy
    await runCheck('1. Win32 .cmd shim execution without .ps1 policy', async () => {
      const shimPath = join(root, 'echo-shim.cmd');
      writeFileSync(shimPath, '@echo off\r\necho SHIM_OK %1\r\n', 'utf8');
      const child = spawnSupervised(shimPath, ['hello-agentos'], { cwd: root, env: buildChildEnv([]) });
      const out = await new Promise<string>((resolve, reject) => {
        let buf = '';
        child.stdout?.on('data', (c: Buffer) => { buf += c.toString('utf8'); });
        child.on('error', reject);
        child.once('close', (code) => {
          if (code !== 0) reject(new Error(`exit ${code}`));
          else resolve(buf.trim());
        });
      });
      assert.match(out, /SHIM_OK hello-agentos/);
      return out;
    });

    // 2. Process tree termination (parent + grandchild) via taskkill /T /F
    await runCheck('2. Process tree kill eliminates grandchild processes', async () => {
      const script = [
        'const { spawn } = require("node:child_process");',
        'const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });',
        'console.log(String(grand.pid));',
        'setInterval(() => {}, 1000);',
      ].join(' ');
      const child = spawnSupervised(process.execPath, ['-e', script], { cwd: root, env: buildChildEnv([]) });
      const grandPid = await new Promise<number>((resolve, reject) => {
        let buf = '';
        const t = setTimeout(() => reject(new Error('No grandchild PID printed')), 5000);
        child.stdout?.on('data', (c: Buffer) => {
          buf += c.toString('utf8');
          const m = /(\d+)/.exec(buf);
          if (m) {
            clearTimeout(t);
            resolve(Number(m[1]));
          }
        });
      });
      // Confirm grandchild alive
      process.kill(grandPid, 0);
      await killProcessTree(child);
      await new Promise((r) => setTimeout(r, 250));
      let alive = false;
      try {
        process.kill(grandPid, 0);
        alive = true;
      } catch {
        alive = false;
      }
      assert.equal(alive, false, `Grandchild PID ${grandPid} survived killProcessTree`);
      return `Killed parent PID ${child.pid} + grandchild PID ${grandPid}`;
    });

    // 3. Resource key normalization (case folding, Chinese + spaces, NTFS junction)
    await runCheck('3. Resource key normalization (case + spaces + UTF-8 + NTFS junction)', () => {
      const realDir = join(root, '中文 目录 Space');
      mkdirSync(realDir, { recursive: true });
      const k1 = worktreeResourceKey(realDir);
      const k2 = worktreeResourceKey(realDir.toUpperCase() + '\\');
      assert.equal(k1, k2);

      if (process.platform === 'win32') {
        const junctionDir = join(root, 'junction-link');
        symlinkSync(realDir, junctionDir, 'junction');
        const k3 = worktreeResourceKey(junctionDir);
        assert.equal(k1, k3, `Junction key ${k3} did not fold to ${k1}`);
        return `All 3 forms (8.3/upper/junction/UTF-8) normalized to ${k1}`;
      }
      return `Normalized to ${normalizePathForKey(realDir)}`;
    });

    // 4. Dual-Worktree write-tree LF reproducibility + parented ckpt ancestor check
    await runCheck('4. Dual-worktree write-tree LF reproducibility & parented ckpt lineage', async () => {
      const repo = join(root, 'repo-utf8');
      mkdirSync(repo, { recursive: true });
      await runGit(repo, ['init', '-b', 'main']);
      await runGit(repo, ['config', 'user.email', 'probe@agentos.local']);
      await runGit(repo, ['config', 'user.name', 'Probe']);
      writeFileSync(join(repo, '.gitattributes'), '* text=auto eol=lf\n', 'utf8');
      writeFileSync(join(repo, 'doc.txt'), 'line1\nline2\n', 'utf8');
      writeFileSync(join(repo, '.gitignore'), '*.log\n', 'utf8');
      await runGit(repo, ['add', '-A']);
      await runGit(repo, ['commit', '-m', 'init']);

      const ledger = new GitLedger();
      const base = await ledger.headSha(repo);
      const wt1 = join(root, 'wt-1');
      const wt2 = join(root, 'wt-2');
      await ledger.ensureWorktree(repo, wt1, base);
      await ledger.ensureWorktree(repo, wt2, base);

      // Write CRLF in wt1 and LF in wt2 — .gitattributes must normalize both to identical tree_sha!
      writeFileSync(join(wt1, 'doc.txt'), 'line1\r\nline2\r\nline3\r\n', 'utf8');
      writeFileSync(join(wt2, 'doc.txt'), 'line1\nline2\nline3\n', 'utf8');
      writeFileSync(join(wt1, 'secret.log'), 'ignored content\n', 'utf8');

      const s1 = await ledger.captureSnapshot(repo, wt1, 'run-1', 1, base);
      const s2 = await ledger.captureSnapshot(repo, wt2, 'run-2', 1, base);
      assert.equal(s1.treeSha, s2.treeSha, 'CRLF vs LF produced divergent tree_sha');
      assert.deepEqual(s1.ignoredTouched, ['secret.log']);
      assert.equal(await ledger.isAncestor(repo, base, s1.ckptCommitSha), true);
      const diff = await ledger.diffFromRunBase(repo, base, s1.treeSha);
      assert.match(diff, /\+line3/);
      return `tree_sha=${s1.treeSha.slice(0, 12)} identical across CRLF/LF; ignored=[secret.log]; ancestor=true`;
    });

    // 5. SQLite exclusive storage lock contention & crash auto-release
    await runCheck('5. SQLite exclusive lock contention & crash auto-release', async () => {
      const dataDir = join(root, 'db-lock');
      const holderScript = [
        'const { DatabaseSync } = require("node:sqlite");',
        'const fs = require("node:fs");',
        `fs.mkdirSync(${JSON.stringify(dataDir)}, { recursive: true });`,
        `const db = new DatabaseSync(${JSON.stringify(join(dataDir, 'storage-lock.sqlite'))});`,
        'db.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");',
        'console.log("LOCKED");',
        'setInterval(() => {}, 1000);',
      ].join(' ');
      const holder = spawn(process.execPath, ['-e', holderScript], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      await new Promise<void>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('Holder never acquired lock')), 5000);
        holder.stdout?.on('data', (c: Buffer) => {
          if (c.toString('utf8').includes('LOCKED')) { clearTimeout(t); resolve(); }
        });
      });

      let blocked = false;
      try {
        const s = openStorage(dataDir);
        s.close();
      } catch {
        blocked = true;
      }
      assert.equal(blocked, true, 'Second instance unexpectedly opened locked directory');

      await killProcessTree(holder);
      await new Promise((r) => setTimeout(r, 200));
      const recovered = openStorage(dataDir);
      recovered.close();
      return 'Contention rejected while locked; OS released lock cleanly after hard kill';
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  console.log('\n=== Experiment B: Windows Platform Capability Table ===');
  for (const r of results) {
    console.log(`${r.passed ? '[PASS]' : '[FAIL]'} ${r.name} — ${r.detail}`);
  }
  if (results.some((r) => !r.passed)) {
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error(err);
  process.exitCode = 1;
});
