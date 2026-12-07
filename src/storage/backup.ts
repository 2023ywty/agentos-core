import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CoreError } from '../domain/errors.js';
import type { BackupBlobEntry, BackupManifest } from '../domain/types.js';
import { BLOB_SHA256_RE, blobRelativePath } from './blob-store.js';
import { APPLICATION_ID, assertStorageSchema, readSchemaVersion } from './schema.js';

const SNAPSHOT_ID_RE = /^\d{13}-[a-f0-9-]{36}$/;
const BACKUP_DB_FILENAME = 'agentos.sqlite';
const MANIFEST_FILENAME = 'manifest.json';

export const BACKUP_FORMAT_VERSION = 2;

export interface BackupListItem {
  id: string;
  damaged: boolean;
  error?: string;
  formatVersion?: number;
  createdAt?: number;
  schemaVersion?: number;
  sizeBytes?: number;
  sha256?: string;
  blobCount?: number;
  blobsTotalBytes?: number;
}

export interface BackupVerifyResult {
  ok: boolean;
  id: string;
  path: string;
  manifest?: BackupManifest;
  integrityCheck?: string;
  foreignKeyViolations?: number;
  verifiedBlobs?: number;
  error?: string;
}

export interface BackupRestoreResult {
  id: string;
  restoredPath: string;
  dbPath: string;
  restoredBlobs: number;
  manifest: BackupManifest;
  instructions: string;
}

function sha256File(filePath: string): { sha256: string; sizeBytes: number } {
  const buf = readFileSync(filePath);
  return {
    sha256: createHash('sha256').update(buf).digest('hex'),
    sizeBytes: buf.byteLength,
  };
}

function assertSafeDir(dirPath: string): string {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  const info = lstatSync(dirPath);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new CoreError(409, `Backup directory must be a regular directory: ${dirPath}`);
  }
  const real = realpathSync.native(dirPath);
  if (process.platform !== 'win32') {
    if (real !== resolve(dirPath)) {
      throw new CoreError(409, `Backup directory must not traverse symlinks: ${dirPath}`);
    }
    if ((info.mode & 0o022) !== 0) {
      throw new CoreError(409, `Backup directory must not be group/world writable on POSIX: ${dirPath}`);
    }
  }
  return real;
}

function escapeSqlStringLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

export function queryReferencedBlobShas(db: DatabaseSync): string[] {
  const shas = new Set<string>();
  const addSha = (val: unknown) => {
    if (typeof val === 'string' && BLOB_SHA256_RE.test(val)) shas.add(val);
  };
  const evRows = db
    .prepare('SELECT DISTINCT blob_sha FROM task_run_events WHERE blob_sha IS NOT NULL')
    .all() as Array<{ blob_sha: string }>;
  for (const r of evRows) addSha(r.blob_sha);

  // Include Tier 2 blind-review prompt & raw response audit blobs (v2.0-b).
  const brRows = db
    .prepare('SELECT blind_review_json FROM run_truth_verdicts WHERE blind_review_json IS NOT NULL')
    .all() as Array<{ blind_review_json: string }>;
  for (const r of brRows) {
    try {
      const br = JSON.parse(r.blind_review_json) as { promptBlobSha?: unknown; rawResponseBlobSha?: unknown };
      addSha(br.promptBlobSha);
      addSha(br.rawResponseBlobSha);
    } catch { /* ignore malformed historical JSON */ }
  }

  const maRows = db
    .prepare('SELECT detail FROM goal_merge_attempts WHERE detail IS NOT NULL')
    .all() as Array<{ detail: string }>;
  for (const r of maRows) {
    if (!r.detail.includes('BlobSha')) continue;
    try {
      const pd = JSON.parse(r.detail) as {
        totalTruth?: { blindReview?: { promptBlobSha?: unknown; rawResponseBlobSha?: unknown } };
      };
      addSha(pd.totalTruth?.blindReview?.promptBlobSha);
      addSha(pd.totalTruth?.blindReview?.rawResponseBlobSha);
    } catch { /* ignore */ }
  }

  // Include PolicyCompiler raw trajectory, prompt & response audit blobs (v2.0-d).
  const prRows = db
    .prepare('SELECT source_blob_shas_json, draft_prompt_blob_sha, draft_response_blob_sha FROM policy_rules')
    .all() as Array<{
      source_blob_shas_json: string;
      draft_prompt_blob_sha: string | null;
      draft_response_blob_sha: string | null;
    }>;
  for (const r of prRows) {
    addSha(r.draft_prompt_blob_sha);
    addSha(r.draft_response_blob_sha);
    try {
      const list = JSON.parse(r.source_blob_shas_json) as unknown;
      if (Array.isArray(list)) {
        for (const item of list) addSha(item);
      }
    } catch { /* ignore malformed historical JSON */ }
  }

  // Include failed AI draft prompt/response blobs referenced in events so they stay diagnosable and survive GC.
  const failedDraftEvents = db
    .prepare("SELECT payload_json FROM events WHERE type = 'policy.draft_failed'")
    .all() as Array<{ payload_json: string }>;
  for (const r of failedDraftEvents) {
    try {
      const p = JSON.parse(r.payload_json) as { promptBlobSha?: unknown; responseBlobSha?: unknown };
      addSha(p.promptBlobSha);
      addSha(p.responseBlobSha);
    } catch { /* ignore malformed historical JSON */ }
  }

  return [...shas].sort();
}

function readManifestFile(snapshotDir: string): BackupManifest {
  const manifestPath = join(snapshotDir, MANIFEST_FILENAME);
  if (!existsSync(manifestPath)) {
    throw new Error('Missing manifest.json');
  }
  const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as Omit<Partial<BackupManifest>, 'formatVersion'> & { formatVersion?: unknown };
  if (raw.formatVersion === 1) {
    throw new Error('Unsupported legacy backup formatVersion 1 (AgentOS v2.0 requires formatVersion 2 with blob manifest)');
  }
  if (
    raw.formatVersion !== BACKUP_FORMAT_VERSION
    || typeof raw.id !== 'string'
    || !SNAPSHOT_ID_RE.test(raw.id)
    || typeof raw.createdAt !== 'number'
    || !Number.isInteger(raw.schemaVersion)
    || raw.applicationId !== APPLICATION_ID
    || raw.dbFilename !== BACKUP_DB_FILENAME
    || typeof raw.sizeBytes !== 'number'
    || raw.sizeBytes <= 0
    || typeof raw.sha256 !== 'string'
    || !BLOB_SHA256_RE.test(raw.sha256)
    || typeof raw.blobCount !== 'number'
    || !Number.isInteger(raw.blobCount)
    || raw.blobCount < 0
    || typeof raw.blobsTotalBytes !== 'number'
    || !Number.isInteger(raw.blobsTotalBytes)
    || raw.blobsTotalBytes < 0
    || !Array.isArray(raw.blobs)
  ) {
    throw new Error('Invalid or incompatible backup manifest');
  }
  if (raw.blobs.length !== raw.blobCount) {
    throw new Error(`Manifest blobCount mismatch (${raw.blobCount} !== ${raw.blobs.length})`);
  }
  const seen = new Set<string>();
  let sumBytes = 0;
  for (const item of raw.blobs) {
    if (
      !item
      || typeof item !== 'object'
      || typeof item.sha256 !== 'string'
      || !BLOB_SHA256_RE.test(item.sha256)
      || typeof item.sizeBytes !== 'number'
      || !Number.isInteger(item.sizeBytes)
      || item.sizeBytes < 0
      || typeof item.relPath !== 'string'
      || item.relPath !== blobRelativePath(item.sha256)
    ) {
      throw new Error('Invalid blob entry in backup manifest');
    }
    if (seen.has(item.sha256)) {
      throw new Error(`Duplicate blob entry in backup manifest: ${item.sha256}`);
    }
    seen.add(item.sha256);
    sumBytes += item.sizeBytes;
  }
  if (sumBytes !== raw.blobsTotalBytes) {
    throw new Error(`Manifest blobsTotalBytes mismatch (${raw.blobsTotalBytes} !== ${sumBytes})`);
  }
  return raw as BackupManifest;
}

function sameCanonicalPath(a: string, b: string): boolean {
  const ra = existsSync(a) ? realpathSync.native(a) : resolve(a);
  const rb = existsSync(b) ? realpathSync.native(b) : resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/**
 * Cross-platform SQLite + referenced `.blobs/` snapshot backup & isolated restore manager (v2.0 `formatVersion: 2`).
 * Uses `VACUUM INTO` for WAL-consistent live snapshots without locking out active readers,
 * and SHA-256 verifies every referenced archived blob during create, verify, and restore.
 */
export class BackupManager {
  private busy = false;

  constructor(private readonly dataDir: string, private readonly now: () => number = Date.now) {}

  get backupsRoot(): string {
    return join(this.dataDir, 'backups');
  }

  get restoresRoot(): string {
    return join(this.dataDir, 'restores');
  }

  private assertNotInMemory(): void {
    if (!this.dataDir || this.dataDir === ':memory:') {
      throw new CoreError(422, 'Backups are unavailable for in-memory SQLite storage');
    }
  }

  private resolveSnapshotDir(id: string): string {
    this.assertNotInMemory();
    if (!SNAPSHOT_ID_RE.test(id)) {
      throw new CoreError(404, `Backup snapshot not found: ${id}`);
    }
    const root = assertSafeDir(this.backupsRoot);
    const snapDir = join(root, id);
    if (!existsSync(snapDir)) {
      throw new CoreError(404, `Backup snapshot not found: ${id}`);
    }
    const info = lstatSync(snapDir);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new CoreError(404, `Backup snapshot is not a regular directory: ${id}`);
    }
    return snapDir;
  }

  list(): { directory: string; snapshots: BackupListItem[] } {
    this.assertNotInMemory();
    const root = assertSafeDir(this.backupsRoot);
    const entries = readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.isSymbolicLink() && SNAPSHOT_ID_RE.test(e.name))
      .sort((a, b) => b.name.localeCompare(a.name))
      .slice(0, 50);

    const snapshots: BackupListItem[] = entries.map((entry) => {
      try {
        const m = readManifestFile(join(root, entry.name));
        return {
          id: m.id,
          damaged: false,
          formatVersion: m.formatVersion,
          createdAt: m.createdAt,
          schemaVersion: m.schemaVersion,
          sizeBytes: m.sizeBytes,
          sha256: m.sha256,
          blobCount: m.blobCount,
          blobsTotalBytes: m.blobsTotalBytes,
        };
      } catch (err) {
        return {
          id: entry.name,
          damaged: true,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });

    return { directory: root, snapshots };
  }

  create(db: DatabaseSync): { manifest: BackupManifest; path: string } {
    this.assertNotInMemory();
    if (this.busy) {
      throw new CoreError(409, 'Another backup or restore operation is already in progress');
    }
    this.busy = true;
    const root = assertSafeDir(this.backupsRoot);
    const createdAt = this.now();
    const id = `${String(createdAt).padStart(13, '0')}-${randomUUID()}`;
    const stagingDir = join(root, `.tmp-${id}`);
    const finalDir = join(root, id);

    try {
      mkdirSync(stagingDir, { recursive: false, mode: 0o700 });
      const stagedDbPath = join(stagingDir, BACKUP_DB_FILENAME);
      // Forward slashes are accepted by SQLite on both Windows and POSIX.
      const vacuumTarget = escapeSqlStringLiteral(stagedDbPath.replace(/\\/g, '/'));
      db.exec(`VACUUM INTO '${vacuumTarget}'`);

      // Read referenced blobs from the snapshot-consistent staged DB (not live WAL)
      const snapDb = new DatabaseSync(stagedDbPath, { readOnly: true });
      let referencedShas: string[];
      try {
        referencedShas = queryReferencedBlobShas(snapDb);
      } finally {
        snapDb.close();
      }

      const blobs: BackupBlobEntry[] = [];
      let blobsTotalBytes = 0;
      for (const sha of referencedShas) {
        if (!BLOB_SHA256_RE.test(sha)) {
          throw new CoreError(500, `Database references malformed blob SHA-256: ${sha}`);
        }
        const relPath = blobRelativePath(sha);
        const srcPath = join(this.dataDir, 'blobs', sha.slice(0, 2), `${sha}.txt`);
        if (!existsSync(srcPath)) {
          throw new CoreError(500, `Referenced archived blob is missing from data directory: ${sha}`);
        }
        const srcStat = lstatSync(srcPath);
        if (!srcStat.isFile() || srcStat.isSymbolicLink()) {
          throw new CoreError(500, `Referenced archived blob must be a regular file: ${sha}`);
        }
        const buf = readFileSync(srcPath);
        const actualSha = createHash('sha256').update(buf).digest('hex');
        if (actualSha !== sha) {
          throw new CoreError(
            500,
            `blob_integrity_error: Referenced blob ${sha} failed SHA-256 check during backup (got ${actualSha})`,
            undefined,
            'blob_integrity_error',
          );
        }
        const dstPath = join(stagingDir, 'blobs', sha.slice(0, 2), `${sha}.txt`);
        mkdirSync(dirname(dstPath), { recursive: true, mode: 0o700 });
        writeFileSync(dstPath, buf, { mode: 0o600 });
        blobs.push({ sha256: sha, sizeBytes: buf.byteLength, relPath });
        blobsTotalBytes += buf.byteLength;
      }

      const { sha256, sizeBytes } = sha256File(stagedDbPath);
      const schemaVersion = readSchemaVersion(db);
      const manifest: BackupManifest = {
        formatVersion: BACKUP_FORMAT_VERSION,
        id,
        createdAt,
        schemaVersion,
        applicationId: APPLICATION_ID,
        dbFilename: BACKUP_DB_FILENAME,
        sizeBytes,
        sha256,
        blobCount: blobs.length,
        blobsTotalBytes,
        blobs,
      };
      writeFileSync(join(stagingDir, MANIFEST_FILENAME), `${JSON.stringify(manifest, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });

      renameSync(stagingDir, finalDir);
      return { manifest, path: finalDir };
    } catch (err) {
      try {
        rmSync(stagingDir, { recursive: true, force: true });
      } catch {
        // Ignore cleanup failure
      }
      if (err instanceof CoreError) throw err;
      throw new CoreError(500, `Failed to create backup: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.busy = false;
    }
  }

  verify(id: string): BackupVerifyResult {
    const snapDir = this.resolveSnapshotDir(id);
    try {
      const manifest = readManifestFile(snapDir);
      if (manifest.id !== id) {
        return { ok: false, id, path: snapDir, error: `Manifest id mismatch (${manifest.id} !== ${id})` };
      }
      const dbPath = join(snapDir, manifest.dbFilename);
      if (!existsSync(dbPath)) {
        return { ok: false, id, path: snapDir, manifest, error: `Missing database file: ${manifest.dbFilename}` };
      }
      const stat = lstatSync(dbPath);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        return { ok: false, id, path: snapDir, manifest, error: 'Snapshot database must be a regular file' };
      }
      const actual = sha256File(dbPath);
      if (actual.sizeBytes !== manifest.sizeBytes) {
        return {
          ok: false,
          id,
          path: snapDir,
          manifest,
          error: `Size mismatch: expected ${manifest.sizeBytes}, got ${actual.sizeBytes}`,
        };
      }
      if (actual.sha256 !== manifest.sha256) {
        return {
          ok: false,
          id,
          path: snapDir,
          manifest,
          error: 'SHA-256 checksum mismatch (backup file corrupted or tampered)',
        };
      }

      const checkDb = new DatabaseSync(dbPath, { readOnly: true });
      let integrity = 'unknown';
      let referencedShas: string[];
      try {
        const version = assertStorageSchema(checkDb);
        if (version !== manifest.schemaVersion) {
          return {
            ok: false,
            id,
            path: snapDir,
            manifest,
            error: `Schema version mismatch: manifest=${manifest.schemaVersion}, db=${version}`,
          };
        }
        const integrityRow = checkDb.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined;
        integrity = integrityRow?.integrity_check ?? 'unknown';
        if (integrity.toLowerCase() !== 'ok') {
          return {
            ok: false,
            id,
            path: snapDir,
            manifest,
            integrityCheck: integrity,
            error: `SQLite integrity_check failed: ${integrity}`,
          };
        }
        const fkRows = checkDb.prepare('PRAGMA foreign_key_check').all();
        if (fkRows.length > 0) {
          return {
            ok: false,
            id,
            path: snapDir,
            manifest,
            integrityCheck: integrity,
            foreignKeyViolations: fkRows.length,
            error: `SQLite foreign_key_check reported ${fkRows.length} violation(s)`,
          };
        }
        referencedShas = queryReferencedBlobShas(checkDb);
      } finally {
        checkDb.close();
      }

      const manifestShaSet = new Set(manifest.blobs.map((b) => b.sha256));
      for (const refSha of referencedShas) {
        if (!manifestShaSet.has(refSha)) {
          return {
            ok: false,
            id,
            path: snapDir,
            manifest,
            integrityCheck: integrity,
            foreignKeyViolations: 0,
            error: `Missing referenced blob in manifest: ${refSha}`,
          };
        }
      }

      for (const entry of manifest.blobs) {
        const blobPath = join(snapDir, 'blobs', entry.sha256.slice(0, 2), `${entry.sha256}.txt`);
        if (!existsSync(blobPath)) {
          return {
            ok: false,
            id,
            path: snapDir,
            manifest,
            integrityCheck: integrity,
            foreignKeyViolations: 0,
            error: `Missing backup blob file: ${entry.relPath}`,
          };
        }
        const bStat = lstatSync(blobPath);
        if (!bStat.isFile() || bStat.isSymbolicLink()) {
          return {
            ok: false,
            id,
            path: snapDir,
            manifest,
            integrityCheck: integrity,
            foreignKeyViolations: 0,
            error: `Backup blob must be a regular file: ${entry.relPath}`,
          };
        }
        const bActual = sha256File(blobPath);
        if (bActual.sizeBytes !== entry.sizeBytes) {
          return {
            ok: false,
            id,
            path: snapDir,
            manifest,
            integrityCheck: integrity,
            foreignKeyViolations: 0,
            error: `Blob size mismatch for ${entry.sha256}: expected ${entry.sizeBytes}, got ${bActual.sizeBytes}`,
          };
        }
        if (bActual.sha256 !== entry.sha256) {
          return {
            ok: false,
            id,
            path: snapDir,
            manifest,
            integrityCheck: integrity,
            foreignKeyViolations: 0,
            error: `Blob SHA-256 checksum mismatch for ${entry.sha256} (corrupted or tampered)`,
          };
        }
      }

      return {
        ok: true,
        id,
        path: snapDir,
        manifest,
        integrityCheck: integrity,
        foreignKeyViolations: 0,
        verifiedBlobs: manifest.blobs.length,
      };
    } catch (err) {
      return {
        ok: false,
        id,
        path: snapDir,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  restore(id: string, targetDir?: string): BackupRestoreResult {
    this.assertNotInMemory();
    if (this.busy) {
      throw new CoreError(409, 'Another backup or restore operation is already in progress');
    }
    this.busy = true;
    try {
      const verification = this.verify(id);
      if (!verification.ok || !verification.manifest) {
        throw new CoreError(422, `Backup verification failed: ${verification.error ?? 'corrupted snapshot'}`);
      }

      let destDir: string;
      if (targetDir && targetDir.trim()) {
        destDir = resolve(targetDir.trim());
        if (sameCanonicalPath(destDir, this.dataDir)) {
          throw new CoreError(409, 'Refusing to restore directly over the active data directory; choose an isolated target directory');
        }
        if (existsSync(destDir)) {
          const info = lstatSync(destDir);
          if (!info.isDirectory() || info.isSymbolicLink()) {
            throw new CoreError(409, `Restore target must be a regular empty directory: ${destDir}`);
          }
          if (readdirSync(destDir).length > 0) {
            throw new CoreError(409, `Refusing to overwrite non-empty restore target directory: ${destDir}`);
          }
        } else {
          mkdirSync(destDir, { recursive: true, mode: 0o700 });
        }
      } else {
        const restoresRoot = assertSafeDir(this.restoresRoot);
        destDir = join(restoresRoot, `${String(this.now()).padStart(13, '0')}-${randomUUID()}`);
        mkdirSync(destDir, { recursive: false, mode: 0o700 });
      }

      const srcDbPath = join(verification.path, verification.manifest.dbFilename);
      const dstDbPath = join(destDir, BACKUP_DB_FILENAME);
      copyFileSync(srcDbPath, dstDbPath);
      copyFileSync(join(verification.path, MANIFEST_FILENAME), join(destDir, 'restored-from-manifest.json'));

      const copied = sha256File(dstDbPath);
      if (copied.sha256 !== verification.manifest.sha256 || statSync(dstDbPath).size !== verification.manifest.sizeBytes) {
        rmSync(dstDbPath, { force: true });
        throw new CoreError(500, 'Post-copy SHA-256/size verification failed for database during restore');
      }

      for (const entry of verification.manifest.blobs) {
        const srcBlob = join(verification.path, 'blobs', entry.sha256.slice(0, 2), `${entry.sha256}.txt`);
        const dstBlob = join(destDir, 'blobs', entry.sha256.slice(0, 2), `${entry.sha256}.txt`);
        mkdirSync(dirname(dstBlob), { recursive: true, mode: 0o700 });
        copyFileSync(srcBlob, dstBlob);
        const copiedBlob = sha256File(dstBlob);
        if (copiedBlob.sha256 !== entry.sha256 || copiedBlob.sizeBytes !== entry.sizeBytes) {
          rmSync(dstBlob, { force: true });
          throw new CoreError(500, `Post-copy SHA-256 verification failed for blob ${entry.sha256} during restore`);
        }
      }

      return {
        id,
        restoredPath: destDir,
        dbPath: dstDbPath,
        restoredBlobs: verification.manifest.blobs.length,
        manifest: verification.manifest,
        instructions: `Inspect safely via: node dist/src/cli/main.js status --local --data-dir "${destDir}" (or stop active daemon and start with --data-dir "${destDir}")`,
      };
    } finally {
      this.busy = false;
    }
  }
}
