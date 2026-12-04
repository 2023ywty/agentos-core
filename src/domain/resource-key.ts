import { realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';

/**
 * Resolves symlinks / Windows junctions for an existing path or its deepest existing ancestor,
 * normalizes separators to `/`, strips trailing slashes, and folds case on win32 so that
 * `C:\Repo\Sub`, `c:/repo/sub/`, and junctions pointing to the same directory yield identical keys.
 */
export function normalizePathForKey(rawPath: string, platform: NodeJS.Platform = process.platform): string {
  const abs = resolve(rawPath);
  const resolved = resolveDeepestRealpath(abs);
  let normalized = resolved.replace(/\\/g, '/');
  // Strip trailing slashes except root `/` or drive root `c:/`
  while (normalized.length > 1 && normalized.endsWith('/') && !/^[a-zA-Z]:\/$/.test(normalized)) {
    normalized = normalized.slice(0, -1);
  }
  if (platform === 'win32') {
    normalized = normalized.toLowerCase();
  }
  return normalized;
}

function resolveDeepestRealpath(absPath: string): string {
  try {
    return realpathSync.native(absPath);
  } catch {
    const tail: string[] = [];
    let cursor = absPath;
    while (true) {
      const parent = dirname(cursor);
      if (parent === cursor) break;
      const base = cursor.slice(parent.length).replace(/^[\\/]+/, '');
      if (base) tail.unshift(base);
      cursor = parent;
      try {
        const real = realpathSync.native(cursor);
        return tail.length ? join(real, ...tail) : real;
      } catch {
        // Keep walking up
      }
    }
    return absPath;
  }
}

export function sessionResourceKey(sessionId: string): string {
  return `session:${sessionId}`;
}

export function worktreeResourceKey(
  repoRoot: string,
  subPath = '',
  platform: NodeJS.Platform = process.platform,
): string {
  const base = normalizePathForKey(repoRoot, platform);
  if (!subPath) return `worktree:${base}`;
  if (isAbsolute(subPath)) {
    return `worktree:${normalizePathForKey(subPath, platform)}`;
  }
  const cleanRel = subPath
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '');
  const rel = platform === 'win32' ? cleanRel.toLowerCase() : cleanRel;
  return rel ? `worktree:${base}:${rel}` : `worktree:${base}`;
}
