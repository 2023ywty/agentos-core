import { existsSync, mkdirSync, mkdtempSync, realpath as fsRealpath, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { CoreError } from '../domain/errors.js';
import type { AcceptanceKind, AgentSkill, AgentSkillRef } from '../domain/types.js';
import { runGit, runGitBuffer } from './safe-git.js';

const DEFAULT_KEEP_CHECKPOINTS = 20;
const ZERO_SHA = '0000000000000000000000000000000000000000';
const SAFE_BRANCH_RE = /^[a-z0-9][a-z0-9/_-]{1,80}$/;
const SKILL_DIR_SOURCES = ['.agents', '.claude', '.codex', '.opencode'] as const;
const MAX_SKILL_BYTES = 16 * 1024;
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const GIT_SHA_RE = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;

const nativeRealpathAsync = promisify(fsRealpath.native);

export async function nativeRealpath(target: string): Promise<string> {
  return nativeRealpathAsync(target);
}

export function isPathWithin(root: string, candidate: string): boolean {
  const normRoot = process.platform === 'win32' ? root.toLowerCase() : root;
  const normCand = process.platform === 'win32' ? candidate.toLowerCase() : candidate;
  const rel = relative(normRoot, normCand);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}

export async function authorizeRepo(
  inputPath: string,
  allowedRoots: string[],
  dataDirectory: string,
): Promise<{ root: string; headSha: string; defaultName: string }> {
  if (!isAbsolute(inputPath)) {
    throw new CoreError(422, 'Project path must be an absolute path', 'project_scope');
  }
  const canonical = await nativeRealpath(inputPath).catch(() => {
    throw new CoreError(422, 'Project directory does not exist', 'project_scope');
  });
  const canonicalRoots = await Promise.all(
    allowedRoots.map((r) => nativeRealpath(r).catch(() => r)),
  );
  const canonicalData = dataDirectory === ':memory:'
    ? null
    : await nativeRealpath(dataDirectory).catch(() => dataDirectory);

  if (canonicalRoots.length && !canonicalRoots.some((r) => isPathWithin(r, canonical))) {
    throw new CoreError(422, 'Project directory is outside authorized roots', 'project_scope');
  }
  if (canonicalData && (isPathWithin(canonicalData, canonical) || isPathWithin(canonical, canonicalData))) {
    throw new CoreError(422, 'Project directory cannot overlap AgentOS data directory', 'project_scope');
  }

  const topOut = await runGit(canonical, ['rev-parse', '--show-toplevel'])
    .then(({ stdout }) => nativeRealpath(stdout.trim()))
    .catch(() => {
      throw new CoreError(422, 'Directory is not a valid Git repository', 'project_scope');
    });
  const sameRoot = process.platform === 'win32'
    ? topOut.toLowerCase() === canonical.toLowerCase()
    : topOut === canonical;
  if (!sameRoot) {
    throw new CoreError(422, 'Please register the Git repository root directory', 'project_scope');
  }

  const headSha = await runGit(canonical, ['rev-parse', '--verify', 'HEAD'])
    .then(({ stdout }) => stdout.trim())
    .catch(() => {
      throw new CoreError(422, 'Git repository must have at least one commit', 'project_scope');
    });

  return { root: topOut, headSha, defaultName: basename(topOut) || 'project' };
}

export interface SnapshotResult {
  treeSha: string;
  ckptCommitSha: string;
  refName: string;
  ignoredTouched: string[];
}

export class GitLedger {
  async headSha(repoOrWorktree: string): Promise<string> {
    const { stdout } = await runGit(repoOrWorktree, ['rev-parse', '--verify', 'HEAD']);
    return stdout.trim();
  }

  async ensureWorktree(repoRoot: string, worktreePath: string, baseSha: string): Promise<string> {
    await mkdir(dirname(worktreePath), { recursive: true });
    if (!existsSync(worktreePath)) {
      await runGit(repoRoot, ['worktree', 'add', '--detach', '--quiet', worktreePath, baseSha]);
    }
    return this.headSha(worktreePath);
  }

  async removeWorktree(repoRoot: string, worktreePath: string): Promise<void> {
    if (existsSync(worktreePath)) {
      await runGit(repoRoot, ['worktree', 'remove', '--force', worktreePath]).catch(async () => {
        await rm(worktreePath, { recursive: true, force: true });
        await runGit(repoRoot, ['worktree', 'prune']);
      });
    } else {
      await runGit(repoRoot, ['worktree', 'prune']).catch(() => {});
    }
  }

  /**
   * Lists ignored files currently present in the worktree (used for Gap A detection).
   */
  async listIgnoredFiles(worktreePath: string): Promise<Set<string>> {
    const buf = await runGitBuffer(worktreePath, [
      'status', '--porcelain=v1', '--ignored=matching', '--untracked-files=all', '-z',
    ]);
    const text = buf.toString('utf8');
    const entries = text.split('\0').filter(Boolean);
    const ignored = new Set<string>();
    for (const entry of entries) {
      if (entry.startsWith('!! ')) {
        ignored.add(entry.slice(3));
      }
    }
    return ignored;
  }

  /**
   * Captures worktree state as an immutable tree object + parented checkpoint commit under
   * refs/agentos/ckpt/<runId>/<seq> without ever moving HEAD or touching any branch.
   */
  async captureSnapshot(
    repoRoot: string,
    worktreePath: string,
    runId: string,
    seq: number,
    prevCommitSha: string,
    options: {
      baselineIgnored?: Set<string>;
      keepLatest?: number;
      protectedRefs?: Set<string>;
    } = {},
  ): Promise<SnapshotResult> {
    const currentIgnored = await this.listIgnoredFiles(worktreePath);
    const baseline = options.baselineIgnored ?? new Set<string>();
    const ignoredTouched = [...currentIgnored].filter((p) => !baseline.has(p)).sort();

    await runGit(worktreePath, ['add', '-A']);
    const treeSha = (await runGit(worktreePath, ['write-tree'])).stdout.trim();
    const ckptCommitSha = (
      await runGit(worktreePath, [
        '-c', 'user.name=AgentOS Core',
        '-c', 'user.email=agentos@local',
        'commit-tree',
        treeSha,
        '-p',
        prevCommitSha,
        '-m',
        `agentos-ckpt:${runId}:${seq}`,
      ])
    ).stdout.trim();
    const refName = `refs/agentos/ckpt/${runId}/${seq}`;
    await runGit(repoRoot, ['update-ref', refName, ckptCommitSha]);

    await this.pruneCheckpoints(
      repoRoot,
      runId,
      options.keepLatest ?? DEFAULT_KEEP_CHECKPOINTS,
      options.protectedRefs ?? new Set<string>(),
    );

    return { treeSha, ckptCommitSha, refName, ignoredTouched };
  }

  async pruneCheckpoints(
    repoRoot: string,
    runId: string,
    keepLatest: number = DEFAULT_KEEP_CHECKPOINTS,
    protectedRefs: Set<string> = new Set<string>(),
  ): Promise<string[]> {
    const prefix = `refs/agentos/ckpt/${runId}/`;
    const { stdout } = await runGit(repoRoot, ['for-each-ref', '--format=%(refname)', prefix]);
    const refs = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .sort((a, b) => {
        const na = Number(a.slice(prefix.length));
        const nb = Number(b.slice(prefix.length));
        return na - nb;
      });

    if (refs.length <= keepLatest) return [];
    const candidates = refs.slice(0, refs.length - keepLatest);
    const removed: string[] = [];
    for (const ref of candidates) {
      if (protectedRefs.has(ref)) continue;
      await runGit(repoRoot, ['update-ref', '-d', ref]);
      removed.push(ref);
    }
    return removed;
  }

  async diffFromRunBase(repoRoot: string, runBase: string, treeSha: string): Promise<string> {
    const { stdout } = await runGit(repoRoot, ['diff', '--binary', runBase, treeSha]);
    return stdout;
  }

  async listChangedFiles(repoRoot: string, runBase: string, treeSha: string): Promise<string[]> {
    const { stdout } = await runGit(repoRoot, ['diff', '--name-only', runBase, treeSha]);
    return stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  /**
   * Reads a UTF-8 file directly from an immutable Git tree without touching disk.
   * Returns null if the path does not exist in `treeSha`.
   */
  async readFileFromTree(repoRoot: string, treeSha: string, relPath: string): Promise<string | null> {
    const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
    if (!norm || norm.includes('..') || norm.includes('\0')) {
      throw new CoreError(422, `Invalid tree file path: ${relPath}`, 'file_scope');
    }
    try {
      const { stdout } = await runGit(repoRoot, ['--no-replace-objects', 'show', `${treeSha}:${norm}`]);
      return stdout;
    } catch {
      return null;
    }
  }

  /**
   * Materializes `treeSha` into a disposable detached worktree, optionally links specified source-repo
   * dependency directories (e.g. `node_modules`, `.venv`) via NTFS Junction / symlink, runs `fn(checkoutDir)`,
   * and unconditionally unlinks all junctions BEFORE removing the worktree (never mutating the source repo).
   *
   * Isolation note: isolates ONLY the working directory — NOT network, `$HOME`, or host OS state.
   */
  async withEphemeralTreeCheckout<T>(
    repoRoot: string,
    baseSha: string,
    treeSha: string,
    fn: (checkoutDir: string) => Promise<T>,
    options: { linkDirs?: string[] } = {},
  ): Promise<T> {
    const parentTmp = mkdtempSync(join(tmpdir(), 'agentos-eval-chk-'));
    const checkoutDir = join(parentTmp, 'wt');
    const createdLinks: string[] = [];
    try {
      await runGit(repoRoot, ['worktree', 'add', '--detach', '--force', checkoutDir, baseSha]);
      await runGit(checkoutDir, ['read-tree', '--reset', '-u', treeSha]);

      for (const rawDir of options.linkDirs ?? []) {
        const norm = rawDir.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
        if (!norm || norm.includes('..') || norm.includes('\0') || isAbsolute(rawDir)) {
          throw new CoreError(422, `Invalid linkDir path: ${rawDir}`, 'file_scope');
        }
        const srcPath = resolve(repoRoot, norm);
        if (!isPathWithin(repoRoot, srcPath)) {
          throw new CoreError(422, `linkDir escapes source repository: ${rawDir}`, 'file_scope');
        }
        if (!existsSync(srcPath) || !statSync(srcPath).isDirectory()) {
          throw new CoreError(422, `linkDir does not exist as a directory in source repository: ${norm}`, 'file_scope');
        }
        const dstPath = resolve(checkoutDir, norm);
        if (!isPathWithin(checkoutDir, dstPath)) {
          throw new CoreError(422, `linkDir escapes checkout directory: ${rawDir}`, 'file_scope');
        }
        if (existsSync(dstPath)) continue; // Already tracked in Git tree; do not shadow tracked files
        mkdirSync(dirname(dstPath), { recursive: true });
        symlinkSync(srcPath, dstPath, process.platform === 'win32' ? 'junction' : 'dir');
        createdLinks.push(dstPath);
      }

      return await fn(checkoutDir);
    } finally {
      // Unlink junctions/symlinks FIRST so recursive worktree cleanup can never touch source repo directories
      for (const linkPath of createdLinks.reverse()) {
        try {
          unlinkSync(linkPath);
        } catch {
          // Ignore if already removed
        }
      }
      await runGit(repoRoot, ['worktree', 'remove', '--force', checkoutDir]).catch(() => {});
      await runGit(repoRoot, ['worktree', 'prune']).catch(() => {});
      // Retrying best-effort cleanup so a transient Win32 EPERM/EBUSY handle release never fails a passing grader check
      await rm(parentTmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }).catch(() => {});
    }
  }

  async isAncestor(repoRoot: string, ancestorSha: string, descendantSha: string): Promise<boolean> {
    if (ancestorSha === descendantSha) return true;
    try {
      await runGit(repoRoot, ['merge-base', '--is-ancestor', ancestorSha, descendantSha]);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Enforces v2.0 base lineage contract:
   * - Proposal (byte-review): strict runBase === approvalBase, else 409 approval_scope.
   * - Agentic (evidence-review): approvalBase must be ancestor of runBase, else 409 approval_scope.
   */
  async assertBaseLineage(
    repoRoot: string,
    acceptanceKind: AcceptanceKind,
    approvalBase: string,
    runBase: string,
  ): Promise<void> {
    if (acceptanceKind === 'byte-review') {
      if (runBase !== approvalBase) {
        throw new CoreError(
          409,
          `Proposal base mismatch: run_base (${runBase}) !== approval_base (${approvalBase})`,
          'approval_scope',
        );
      }
      return;
    }
    const ok = await this.isAncestor(repoRoot, approvalBase, runBase);
    if (!ok) {
      throw new CoreError(
        409,
        `Agentic lineage broken: approval_base (${approvalBase}) is not an ancestor of run_base (${runBase})`,
        'approval_scope',
      );
    }
  }

  /**
   * L2 recovery / Time-Travel Fork replay:
   * Resets both index and working tree to target treeSha using `--reset -u`,
   * returning ckptCommitSha to be persisted as the new Run's run_base.
   */
  async replayTreeToWorktree(
    worktreePath: string,
    ckptCommitSha: string,
    treeSha: string,
  ): Promise<string> {
    await runGit(worktreePath, ['read-tree', '--reset', '-u', treeSha]);
    return ckptCommitSha;
  }

  /**
   * Atomically materializes an immutable tree snapshot onto a brand-new branch in the source repo
   * (`refs/heads/<branchName>`) without touching the source repo's working directory, index, or main branch.
   */
  async applyTreeToBranch(
    repoRoot: string,
    runBase: string,
    treeSha: string,
    branchName: string,
    commitMessage: string,
  ): Promise<{ branchName: string; refName: string; commitSha: string; baseSha: string; treeSha: string }> {
    if (!SAFE_BRANCH_RE.test(branchName) || branchName.includes('..') || branchName.endsWith('/')) {
      throw new CoreError(422, `Invalid target branch name: ${branchName}`, 'project_scope');
    }
    const lower = branchName.toLowerCase();
    if (lower === 'main' || lower === 'master' || lower === 'head') {
      throw new CoreError(422, `Refusing to apply delivery directly to protected branch: ${branchName}`, 'project_scope');
    }
    const currentBranch = await runGit(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
      .then(({ stdout }) => stdout.trim())
      .catch(() => '');
    if (currentBranch && currentBranch.toLowerCase() === lower) {
      throw new CoreError(422, `Refusing to overwrite currently checked-out branch: ${branchName}`, 'project_scope');
    }

    const commitSha = (
      await runGit(repoRoot, [
        '-c', 'user.name=AgentOS Core',
        '-c', 'user.email=agentos@local',
        'commit-tree',
        treeSha,
        '-p',
        runBase,
        '-m',
        commitMessage,
      ])
    ).stdout.trim();

    const refName = `refs/heads/${branchName}`;
    try {
      // Atomic create-only ref update: fails with 409 if branch already exists!
      await runGit(repoRoot, ['update-ref', refName, commitSha, ZERO_SHA]);
    } catch {
      throw new CoreError(409, `Target branch already exists: ${branchName}`, 'project_scope');
    }

    return { branchName, refName, commitSha, baseSha: runBase, treeSha };
  }

  /**
   * Discovers committed SKILL.md files across supported project skill directories.
   */
  async listRepoSkills(repoRoot: string): Promise<AgentSkillRef[]> {
    const paths = SKILL_DIR_SOURCES.map((dir) => `${dir}/skills`);
    let stdout = '';
    try {
      ({ stdout } = await runGit(repoRoot, ['--no-replace-objects', 'ls-tree', '-rz', 'HEAD', '--', ...paths]));
    } catch {
      return [];
    }
    const found = new Map<string, AgentSkillRef>();
    for (const entry of stdout.split('\0')) {
      const match = /^100(?:644|755) blob ([a-f0-9]+)\t\.([a-z0-9_-]+)\/skills\/([^/]+)\/SKILL\.md$/.exec(entry);
      if (!match) continue;
      const [, blobSha, source, name] = match;
      if (!blobSha || !source || !name) continue;
      if (!SKILL_NAME_RE.test(name) || !GIT_SHA_RE.test(blobSha)) continue;
      if (!found.has(name) || source === 'agents') {
        found.set(name, { name, source, blobSha });
      }
    }
    return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  async readRepoSkill(repoRoot: string, ref: AgentSkillRef): Promise<AgentSkill> {
    if (!SKILL_NAME_RE.test(ref.name) || !GIT_SHA_RE.test(ref.blobSha)) {
      throw new CoreError(422, 'Invalid skill reference', 'skill_scope');
    }
    const buf = await runGitBuffer(repoRoot, ['--no-replace-objects', 'cat-file', 'blob', ref.blobSha], {
      maxBuffer: MAX_SKILL_BYTES,
    }).catch(() => {
      throw new CoreError(422, `Unable to read skill blob ${ref.blobSha} (max ${MAX_SKILL_BYTES} bytes)`, 'skill_scope');
    });
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buf);
    if (!content.trim() || content.includes('\0')) {
      throw new CoreError(422, 'Skill content must be non-empty UTF-8 text', 'skill_scope');
    }
    return { ...ref, content };
  }
}
