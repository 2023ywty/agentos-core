import { existsSync, mkdirSync, mkdtempSync, realpath as fsRealpath, statSync, symlinkSync, unlinkSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { CoreError } from '../domain/errors.js';
import type { AcceptanceKind, AgentSkill, AgentSkillRef, GoalConflictItem, GoalConflictKind } from '../domain/types.js';
import { runGit, runGitBuffer, runGitRaw } from './safe-git.js';

const DEFAULT_KEEP_CHECKPOINTS = 20;
const ZERO_SHA = '0000000000000000000000000000000000000000';
const SAFE_BRANCH_RE = /^[a-z0-9][a-z0-9/_-]{1,80}$/;
const SKILL_DIR_SOURCES = ['.agents', '.claude', '.codex', '.opencode'] as const;
const MAX_SKILL_BYTES = 16 * 1024;
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const GIT_SHA_RE = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const CONFLICT_MARKER_RE = /^(?:<{7}(?: .*)?|={7}|>{7}(?: .*)?|\|{7}(?: .*)?)\r?$/m;

export interface ThreeWayMergeResult {
  ok: boolean;
  treeSha: string;
  conflicts: GoalConflictItem[];
  messages: string[];
}

function assertSafeRepoRelPath(relPath: string): string {
  const clean = relPath.trim();
  if (
    !clean
    || clean.includes('\0')
    || clean.includes('\\')
    || clean.startsWith('/')
    || clean.endsWith('/')
    || clean.split('/').some((seg) => seg === '' || seg === '.' || seg === '..' || seg === '.git')
  ) {
    throw new CoreError(422, `Invalid repository relative path: ${relPath}`, 'project_scope');
  }
  return clean;
}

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
   * Lists changed paths with single-letter Git status (`A` added, `M` modified, `D` deleted, `T` typechange)
   * without rename pairing so existing protected test edits/deletes are separated cleanly from newly added tests.
   */
  async listChangedFilesWithStatus(
    repoRoot: string,
    runBase: string,
    treeSha: string,
  ): Promise<Array<{ path: string; status: 'A' | 'M' | 'D' | 'T' | 'U' }>> {
    const { stdout } = await runGit(repoRoot, [
      '--no-replace-objects',
      'diff-tree',
      '-r',
      '--name-status',
      '--no-renames',
      '-z',
      runBase,
      treeSha,
    ]);
    if (!stdout) return [];
    const tokens = stdout.split('\0');
    const items: Array<{ path: string; status: 'A' | 'M' | 'D' | 'T' | 'U' }> = [];
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const code = tokens[i]!.trim().charAt(0).toUpperCase();
      const relPath = tokens[i + 1]!.replace(/\\/g, '/').replace(/^\/+/, '');
      if (!code || !relPath) continue;
      const status = code === 'A' || code === 'M' || code === 'D' || code === 'T' ? code : 'U';
      items.push({ path: relPath, status });
    }
    return items;
  }

  /**
   * Lists every blob entry (`relPath -> objectOid`) inside an immutable Git commit or tree without touching disk.
   */
  async listTreeEntries(repoRoot: string, treeOrCommit: string): Promise<Map<string, string>> {
    const { stdout } = await runGit(repoRoot, ['--no-replace-objects', 'ls-tree', '-r', '-z', treeOrCommit]);
    const entries = new Map<string, string>();
    if (!stdout) return entries;
    for (const record of stdout.split('\0')) {
      if (!record) continue;
      const tabIdx = record.indexOf('\t');
      if (tabIdx <= 0) continue;
      const metaParts = record.slice(0, tabIdx).trim().split(/\s+/);
      const oid = metaParts[2];
      const relPath = record.slice(tabIdx + 1).replace(/\\/g, '/').replace(/^\/+/, '');
      if (oid && relPath) {
        entries.set(relPath, oid);
      }
    }
    return entries;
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

  async treeShaForCommit(repoRoot: string, commitOrRef: string): Promise<string> {
    const { stdout } = await runGit(repoRoot, ['rev-parse', '--verify', `${commitOrRef}^{tree}`]);
    return stdout.trim();
  }

  async createSyntheticCommit(
    repoRoot: string,
    treeSha: string,
    parentSha: string,
    message: string,
  ): Promise<string> {
    const { stdout } = await runGit(repoRoot, [
      '-c', 'user.name=AgentOS Core',
      '-c', 'user.email=agentos@local',
      'commit-tree',
      treeSha,
      '-p',
      parentSha,
      '-m',
      message,
    ]);
    return stdout.trim();
  }

  async pinRef(repoRoot: string, refName: string, oid: string): Promise<void> {
    if (!refName.startsWith('refs/agentos/') || refName.includes('..') || !GIT_SHA_RE.test(oid)) {
      throw new CoreError(422, `Invalid internal ref update: ${refName}`, 'project_scope');
    }
    await runGit(repoRoot, ['update-ref', refName, oid]);
  }

  /**
   * Deterministic in-object-store 3-way merge using `git merge-tree --write-tree` (Git 2.38+).
   * Never touches the source repo working tree, index, or HEAD.
   */
  async mergeTreesThreeWay(
    repoRoot: string,
    baseSha: string,
    oursTreeSha: string,
    theirsTreeSha: string,
  ): Promise<ThreeWayMergeResult> {
    const baseTree = await this.treeShaForCommit(repoRoot, baseSha);
    if (theirsTreeSha === baseTree) {
      return { ok: true, treeSha: oursTreeSha, conflicts: [], messages: [] };
    }
    if (oursTreeSha === baseTree) {
      return { ok: true, treeSha: theirsTreeSha, conflicts: [], messages: [] };
    }
    if (oursTreeSha === theirsTreeSha) {
      return { ok: true, treeSha: oursTreeSha, conflicts: [], messages: [] };
    }

    const oursCommit = await this.createSyntheticCommit(repoRoot, oursTreeSha, baseSha, 'agentos: merge ours');
    const theirsCommit = await this.createSyntheticCommit(repoRoot, theirsTreeSha, baseSha, 'agentos: merge theirs');

    const res = await runGitRaw(
      repoRoot,
      ['merge-tree', '--write-tree', `--merge-base=${baseSha}`, '-z', oursCommit, theirsCommit],
      { allowNonZero: true, maxBuffer: 32 * 1024 * 1024 },
    );

    if (res.exitCode !== 0 && res.exitCode !== 1) {
      throw new CoreError(
        500,
        `git merge-tree failed (exit=${res.exitCode}): ${res.stderr.trim() || res.stdout.slice(0, 300)}`,
      );
    }

    const tokens = res.stdout.split('\0');
    const treeSha = (tokens[0] ?? '').trim();
    if (!GIT_SHA_RE.test(treeSha)) {
      throw new CoreError(500, `git merge-tree returned unexpected tree OID: ${treeSha.slice(0, 80)}`);
    }

    if (res.exitCode === 0) {
      return { ok: true, treeSha, conflicts: [], messages: [] };
    }

    // Parse stage entries (<mode> <oid> <stage>\t<path>) up to the empty NUL delimiter.
    type StageEntry = { mode: string; oid: string };
    const stagesByPath = new Map<string, { s1?: StageEntry; s2?: StageEntry; s3?: StageEntry }>();
    let idx = 1;
    for (; idx < tokens.length; idx += 1) {
      const tok = tokens[idx] ?? '';
      if (tok === '') {
        idx += 1;
        break;
      }
      const m = /^([0-7]{6}) ([a-f0-9]{40,64}) ([123])\t(.+)$/.exec(tok);
      if (!m) continue;
      const [, mode, oid, stage, filePath] = m;
      if (!mode || !oid || !stage || !filePath) continue;
      const entry = stagesByPath.get(filePath) ?? {};
      if (stage === '1') entry.s1 = { mode, oid };
      else if (stage === '2') entry.s2 = { mode, oid };
      else if (stage === '3') entry.s3 = { mode, oid };
      stagesByPath.set(filePath, entry);
    }

    // Parse informational conflict message records after the empty delimiter.
    const messages: string[] = [];
    const reasonByPath = new Map<string, string>();
    const rawMsgTail = tokens.slice(idx).filter((t) => t.length > 0);
    for (let i = 0; i < rawMsgTail.length; ) {
      const countStr = rawMsgTail[i] ?? '';
      const pathCount = /^[0-9]+$/.test(countStr) ? Number(countStr) : -1;
      if (pathCount > 0 && i + pathCount + 2 < rawMsgTail.length) {
        const msgPaths = rawMsgTail.slice(i + 1, i + 1 + pathCount);
        const msgType = rawMsgTail[i + 1 + pathCount] ?? '';
        const msgText = (rawMsgTail[i + 2 + pathCount] ?? '').trim();
        const combined = msgText || msgType;
        if (combined) messages.push(combined);
        for (const p of msgPaths) {
          if (p && !reasonByPath.has(p)) reasonByPath.set(p, combined);
        }
        i += pathCount + 3;
      } else {
        if (countStr.includes('CONFLICT')) messages.push(countStr.trim());
        i += 1;
      }
    }

    const isBlobBinary = async (oid: string): Promise<boolean> => {
      try {
        const buf = await runGitBuffer(repoRoot, ['cat-file', 'blob', oid], {
          maxBuffer: 16 * 1024 * 1024,
        });
        return buf.subarray(0, 8000).includes(0);
      } catch {
        return true; // Fail closed: unreadable or oversized blob cannot be sent to text AI resolver
      }
    };

    const conflicts: GoalConflictItem[] = [];
    const sortedPaths = [...stagesByPath.keys()].sort((a, b) => a.localeCompare(b));
    for (const filePath of sortedPaths) {
      const st = stagesByPath.get(filePath)!;
      const oursExists = Boolean(st.s2);
      const theirsExists = Boolean(st.s3);
      const reason = reasonByPath.get(filePath)
        ?? messages.find((m) => m.includes(filePath))
        ?? undefined;
      const lowerReason = (reason ?? '').toLowerCase();

      let kind: GoalConflictKind = 'text';
      if (lowerReason.includes('file/directory') || lowerReason.includes('directory/file')) {
        kind = 'file_directory';
      } else if (!oursExists || !theirsExists) {
        kind = 'modify_delete';
      } else if (
        st.s2!.mode === '120000'
        || st.s3!.mode === '120000'
        || st.s2!.mode === '160000'
        || st.s3!.mode === '160000'
        || (!['100644', '100755'].includes(st.s2!.mode) || !['100644', '100755'].includes(st.s3!.mode))
      ) {
        kind = 'mode_or_symlink';
      } else if (
        lowerReason.includes('binary')
        || (await isBlobBinary(st.s2!.oid))
        || (await isBlobBinary(st.s3!.oid))
      ) {
        kind = 'binary';
      } else if (lowerReason.includes('rename/rename') || lowerReason.includes('submodule')) {
        kind = 'other';
      }

      conflicts.push({
        path: filePath,
        kind,
        oursExists,
        theirsExists,
        ...(reason ? { reason } : {}),
      });
    }

    if (conflicts.length === 0) {
      // Defensive fallback if merge-tree exited 1 without stage records
      conflicts.push({
        path: '(unresolved-tree)',
        kind: 'other',
        oursExists: true,
        theirsExists: true,
        reason: messages[0] ?? 'git merge-tree reported conflict without stage records',
      });
    }

    return { ok: false, treeSha, conflicts, messages };
  }

  /**
   * Scans `paths` inside `treeSha` for unresolved Git conflict marker lines.
   */
  async hasConflictMarkersInTree(
    repoRoot: string,
    treeSha: string,
    paths: readonly string[],
  ): Promise<string[]> {
    const residual: string[] = [];
    for (const rawPath of paths) {
      const clean = assertSafeRepoRelPath(rawPath);
      const content = await this.readFileFromTree(repoRoot, treeSha, clean);
      if (content !== null && CONFLICT_MARKER_RE.test(content)) {
        residual.push(clean);
      }
    }
    return residual;
  }

  /**
   * Produces a new tree by applying explicit `ours` / `theirs` choices for specific paths
   * inside an isolated temporary `GIT_INDEX_FILE` (source repo index & working tree untouched).
   */
  async applyTreePathResolutions(
    repoRoot: string,
    baseTreeSha: string,
    oursTreeSha: string,
    theirsTreeSha: string,
    resolutions: ReadonlyArray<{ path: string; choice: 'ours' | 'theirs' }>,
  ): Promise<string> {
    if (resolutions.length === 0) return baseTreeSha;
    const tmpDir = mkdtempSync(join(tmpdir(), 'agentos-git-idx-'));
    const indexFile = join(tmpDir, 'index');
    const env = { GIT_INDEX_FILE: indexFile };
    try {
      await runGitRaw(repoRoot, ['read-tree', baseTreeSha], { env });
      for (const r of resolutions) {
        const clean = assertSafeRepoRelPath(r.path);
        const srcTree = r.choice === 'ours' ? oursTreeSha : theirsTreeSha;
        const ls = await runGitRaw(repoRoot, ['ls-tree', '-z', srcTree, '--', clean], { allowNonZero: true });
        const line = ls.stdout.split('\0').find((t) => t.length > 0) ?? '';
        const m = /^([0-7]{6}) (blob|commit) ([a-f0-9]{40,64})\t(.+)$/.exec(line);
        if (m && m[1] && m[3]) {
          await runGitRaw(repoRoot, ['update-index', '--add', '--cacheinfo', `${m[1]},${m[3]},${clean}`], { env });
        } else {
          await runGitRaw(repoRoot, ['update-index', '--force-remove', '--', clean], { env, allowNonZero: true });
        }
      }
      const written = await runGitRaw(repoRoot, ['write-tree'], { env });
      return written.stdout.trim();
    } finally {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
    }
  }

  /**
   * Produces a new tree by writing UTF-8 text files into `baseTreeSha` using an isolated temp index.
   * Used when an explicitly selected `proposal` harness resolves text merge conflicts.
   */
  async applyTextEditsToTree(
    repoRoot: string,
    baseTreeSha: string,
    edits: ReadonlyArray<{ path: string; content: string }>,
  ): Promise<string> {
    if (edits.length === 0) return baseTreeSha;
    const tmpDir = mkdtempSync(join(tmpdir(), 'agentos-git-idx-'));
    const indexFile = join(tmpDir, 'index');
    const env = { GIT_INDEX_FILE: indexFile };
    try {
      await runGitRaw(repoRoot, ['read-tree', baseTreeSha], { env });
      for (const edit of edits) {
        const clean = assertSafeRepoRelPath(edit.path);
        const ls = await runGitRaw(repoRoot, ['ls-tree', '-z', baseTreeSha, '--', clean], { allowNonZero: true });
        const existingLine = ls.stdout.split('\0').find((t) => t.length > 0) ?? '';
        const modeMatch = /^(100644|100755) blob /.exec(existingLine);
        const mode = modeMatch?.[1] ?? '100644';
        const hashed = await runGitRaw(repoRoot, ['hash-object', '-w', '--stdin'], {
          input: Buffer.from(edit.content, 'utf8'),
        });
        const oid = hashed.stdout.trim();
        await runGitRaw(repoRoot, ['update-index', '--add', '--cacheinfo', `${mode},${oid},${clean}`], { env });
      }
      const written = await runGitRaw(repoRoot, ['write-tree'], { env });
      return written.stdout.trim();
    } finally {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => undefined);
    }
  }
}
