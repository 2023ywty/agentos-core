import { lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { CoreError } from '../domain/errors.js';
import type { AcceptanceKind } from '../domain/types.js';

const MAX_PROPOSAL_FILE_BYTES = 256 * 1024;
const MAX_PROPOSAL_TOTAL_BYTES = 1024 * 1024;

export function normalizeRelPath(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (
    !cleaned ||
    cleaned.length > 260 ||
    cleaned.startsWith('/') ||
    cleaned.includes(':') ||
    /[\u0000-\u001f\u007f]/.test(cleaned)
  ) {
    throw new CoreError(422, `Unsupported relative path: ${raw}`, 'file_scope');
  }
  const parts = cleaned.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || part === '.git') {
      throw new CoreError(422, `Forbidden path segment in: ${raw}`, 'file_scope');
    }
  }
  if (/(?:^|\/)(?:id_(rsa|ed25519)|[^/]+\.(?:pem|key|p12|pfx))$/i.test(cleaned)) {
    throw new CoreError(422, `Private key path rejected: ${raw}`, 'file_scope');
  }
  return cleaned;
}

export function validateScopedPaths(paths: string[], allowEmpty: boolean): string[] {
  const normalized = [...new Set(paths.map(normalizeRelPath))];
  if (!allowEmpty && normalized.length === 0) {
    throw new CoreError(422, 'Proposal tasks must declare at least one scoped path', 'file_scope');
  }
  const lower = new Set(normalized.map((p) => p.toLowerCase()));
  if (lower.size !== normalized.length) {
    throw new CoreError(422, 'Scoped paths contain case-colliding duplicates', 'file_scope');
  }
  return normalized;
}

function foldForCompare(p: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? p.toLowerCase() : p;
}

/**
 * Returns true if two declared path sets overlap (exact match or directory prefix containment).
 * Used for Proposal-mode scheduling mutual exclusion.
 */
export function pathsIntersect(
  left: string[],
  right: string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  const normLeft = left.map((p) => foldForCompare(normalizeRelPath(p), platform));
  const normRight = right.map((p) => foldForCompare(normalizeRelPath(p), platform));
  for (const a of normLeft) {
    for (const b of normRight) {
      if (a === b || a.startsWith(b + '/') || b.startsWith(a + '/')) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Non-throwing path normalizer for observed Git diff paths (e.g. `.pem`, `.key`, `a:b.txt`).
 * Unlike `normalizeRelPath` (strict input validator for declared scopes), this never throws
 * so Eval Bench graders can cleanly evaluate and fail out-of-scope sensitive files instead of crashing.
 */
export function normalizeObservedRepoPath(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+|\/+$/g, '');
}

/**
 * Directional subset containment: returns true iff observed `relPath` equals one of `allowedPaths`
 * or resides strictly inside a directory entry of `allowedPaths`.
 * Never throws on observed Git diff paths (e.g. `.pem`, `.key`, `:`); malformed or traversal
 * segments evaluate to `false` (fail-closed) so `paths_within_scope` cleanly fails the check.
 */
export function isPathWithinScope(
  relPath: string,
  allowedPaths: string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (allowedPaths.length === 0) return false;
  const normRaw = normalizeObservedRepoPath(relPath);
  if (!normRaw || normRaw.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')) {
    return false;
  }
  const normFile = foldForCompare(normRaw, platform);
  for (const rawAllowed of allowedPaths) {
    const normAllowedRaw = normalizeObservedRepoPath(rawAllowed);
    if (!normAllowedRaw) continue;
    const normAllowed = foldForCompare(normAllowedRaw, platform);
    if (normFile === normAllowed || normFile.startsWith(normAllowed + '/')) {
      return true;
    }
  }
  return false;
}

export function checkPathScope(
  relPath: string,
  declaredPaths: string[],
  acceptanceKind: AcceptanceKind,
  platform: NodeJS.Platform = process.platform,
): { normalized: string; withinScope: boolean } {
  const normalized = normalizeRelPath(relPath);
  const withinScope = declaredPaths.length === 0
    ? acceptanceKind === 'evidence-review'
    : pathsIntersect([normalized], declaredPaths, platform);
  if (!withinScope && acceptanceKind === 'byte-review') {
    throw new CoreError(422, `Path outside Proposal hard allowlist: ${normalized}`, 'file_scope');
  }
  return { normalized, withinScope };
}

async function assertSafeTargetFile(root: string, relPath: string): Promise<string> {
  const normalized = normalizeRelPath(relPath);
  const parts = normalized.split('/');
  let cursor = root;
  for (let i = 0; i < parts.length; i += 1) {
    cursor = join(cursor, parts[i]!);
    const info = await lstat(cursor).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!info) continue;
    if (info.isSymbolicLink()) {
      throw new CoreError(422, `Symbolic link rejected: ${normalized}`, 'file_scope');
    }
    const isLeaf = i === parts.length - 1;
    if (isLeaf && !info.isFile()) {
      throw new CoreError(422, `Target is not a regular file: ${normalized}`, 'file_scope');
    }
    if (!isLeaf && !info.isDirectory()) {
      throw new CoreError(422, `Parent segment is not a directory: ${normalized}`, 'file_scope');
    }
  }
  return cursor;
}

export interface ScopedFileContent {
  path: string;
  content: string | null;
}

export async function safeReadTextFiles(root: string, relPaths: string[]): Promise<ScopedFileContent[]> {
  let total = 0;
  const results: ScopedFileContent[] = [];
  for (const raw of relPaths) {
    const normalized = normalizeRelPath(raw);
    const target = await assertSafeTargetFile(root, normalized);
    const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!info) {
      results.push({ path: normalized, content: null });
      continue;
    }
    if (info.size > MAX_PROPOSAL_FILE_BYTES || total + info.size > MAX_PROPOSAL_TOTAL_BYTES) {
      throw new CoreError(422, `Scoped file exceeds size limit: ${normalized}`, 'file_scope');
    }
    total += info.size;
    const bytes = await readFile(target);
    const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    if (content.includes('\0')) {
      throw new CoreError(422, `Binary file rejected in text proposal mode: ${normalized}`, 'file_scope');
    }
    results.push({ path: normalized, content });
  }
  return results;
}

export interface ArtifactContextBundle {
  files: ScopedFileContent[];
  directories: Array<{ path: string; entries: string[]; truncated: boolean }>;
  skippedPaths: Array<{ path: string; reason: string }>;
}

const SKIP_DIR_NAMES = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.cache', '__pycache__']);
const PRIVATE_KEY_FILE_RE = /(?:^|\/)(?:id_(rsa|ed25519)|[^/]+\.(?:pem|key|p12|pfx))$/i;

/**
 * Safe read-only context loader for `outputMode='artifact'` Proposal report nodes.
 * Unlike `safeReadTextFiles` (strict byte-review regular-file contract), directory hints are
 * expanded into bounded relative file-path listings instead of failing with 422.
 * Traversal segments, `.git`, symlinks, and private keys remain strictly rejected/excluded.
 */
export async function safeReadArtifactContext(
  root: string,
  relPaths: string[],
  options: { maxTotalBytes?: number; maxEntriesPerDir?: number; maxDepth?: number } = {},
): Promise<ArtifactContextBundle> {
  const maxTotalBytes = options.maxTotalBytes ?? 256 * 1024;
  const maxEntriesPerDir = options.maxEntriesPerDir ?? 60;
  const maxDepth = options.maxDepth ?? 3;

  let totalBytes = 0;
  const files: ScopedFileContent[] = [];
  const directories: Array<{ path: string; entries: string[]; truncated: boolean }> = [];
  const skippedPaths: Array<{ path: string; reason: string }> = [];

  for (const raw of relPaths) {
    const normalized = normalizeRelPath(raw);
    const parts = normalized.split('/');
    let cursor = root;
    let missing = false;
    let leafInfo: Awaited<ReturnType<typeof lstat>> | undefined;

    for (let i = 0; i < parts.length; i += 1) {
      cursor = join(cursor, parts[i]!);
      const info = await lstat(cursor).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      });
      if (!info) {
        missing = true;
        break;
      }
      if (info.isSymbolicLink()) {
        throw new CoreError(422, `Symbolic link rejected: ${normalized}`, 'file_scope');
      }
      const isLeaf = i === parts.length - 1;
      if (!isLeaf && !info.isDirectory()) {
        missing = true;
        break;
      }
      if (isLeaf) leafInfo = info;
    }

    if (missing || !leafInfo) {
      skippedPaths.push({ path: normalized, reason: 'not_found' });
      continue;
    }

    if (leafInfo.isDirectory()) {
      const entries: string[] = [];
      let truncated = false;
      const walk = async (absDir: string, relPrefix: string, depth: number): Promise<void> => {
        if (depth > maxDepth || entries.length >= maxEntriesPerDir) {
          if (entries.length >= maxEntriesPerDir) truncated = true;
          return;
        }
        const dirents = await readdir(absDir, { withFileTypes: true }).catch(() => []);
        dirents.sort((a, b) => a.name.localeCompare(b.name));
        for (const d of dirents) {
          if (SKIP_DIR_NAMES.has(d.name) || d.isSymbolicLink()) continue;
          const childRel = `${relPrefix}/${d.name}`;
          if (PRIVATE_KEY_FILE_RE.test(childRel)) continue;
          if (entries.length >= maxEntriesPerDir) {
            truncated = true;
            return;
          }
          if (d.isDirectory()) {
            entries.push(`${childRel}/`);
            await walk(join(absDir, d.name), childRel, depth + 1);
          } else if (d.isFile()) {
            entries.push(childRel);
          }
        }
      };
      await walk(cursor, normalized, 1);
      directories.push({ path: normalized, entries, truncated });
      continue;
    }

    if (!leafInfo.isFile()) {
      skippedPaths.push({ path: normalized, reason: 'not_regular_file' });
      continue;
    }
    const fileSize = Number(leafInfo.size);
    if (fileSize > MAX_PROPOSAL_FILE_BYTES) {
      skippedPaths.push({ path: normalized, reason: `file_too_large(${fileSize}B)` });
      continue;
    }
    if (totalBytes + fileSize > maxTotalBytes) {
      skippedPaths.push({ path: normalized, reason: 'context_byte_budget_reached' });
      continue;
    }
    const bytes = await readFile(cursor);
    let content: string;
    try {
      content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      skippedPaths.push({ path: normalized, reason: 'non_utf8_binary' });
      continue;
    }
    if (content.includes('\0')) {
      skippedPaths.push({ path: normalized, reason: 'binary_nul_byte' });
      continue;
    }
    totalBytes += fileSize;
    files.push({ path: normalized, content });
  }

  return { files, directories, skippedPaths };
}

export async function safeWriteTextFile(
  root: string,
  relPath: string,
  content: string,
): Promise<string> {
  if (content.includes('\0')) {
    throw new CoreError(422, `NUL byte rejected in text write: ${relPath}`, 'file_scope');
  }
  if (Buffer.byteLength(content, 'utf8') > MAX_PROPOSAL_FILE_BYTES) {
    throw new CoreError(422, `Write content exceeds size limit: ${relPath}`, 'file_scope');
  }
  const normalized = normalizeRelPath(relPath);
  const target = await assertSafeTargetFile(root, normalized);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, 'utf8');
  return normalized;
}
