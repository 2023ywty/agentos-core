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
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CoreError } from '../domain/errors.js';
import type { BackupManifest } from '../domain/types.js';
import { APPLICATION_ID, assertStorageSchema, readSchemaVersion } from './schema.js';

const SNAPSHOT_ID_RE = /^\d{13}-[a-f0-9-]{36}$/;
const BACKUP_DB_FILENAME = 'agentos.sqlite';
const MANIFEST_FILENAME = 'manifest.json';

export interface BackupListItem {
  id: string;
  damaged: boolean;
  error?: string;
  createdAt?: number;
  schemaVersion?: number;
  sizeBytes?: number;
  sha256?: string;
}

export interface BackupVerifyResult {
  ok: boolean;
  id: string;
  path: string;
  manifest?: BackupManifest;
  integrityCheck?: string;
  foreignKeyViolations?: number;
  error?: string;
}

export interface BackupRestoreResult {
  id: string;
  restoredPath: string;
  dbPath: string;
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

function readManifestFile(snapshotDir: string): BackupManifest {
  const manifestPath = join(snapshotDir, MANIFEST_FILENAME);
  if (!existsSync(manifestPath)) {
    throw new Error('Missing manifest.json');
  }
  const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<BackupManifest>;
  if (
    raw.formatVersion !== 1
    || typeof raw.id !== 'string'
    || !SNAPSHOT_ID_RE.test(raw.id)
    || typeof raw.createdAt !== 'number'
    || !Number.isInteger(raw.schemaVersion)
    || raw.applicationId !== APPLICATION_ID
    || raw.dbFilename !== BACKUP_DB_FILENAME
    || typeof raw.sizeBytes !== 'number'
    || raw.sizeBytes <= 0
    || typeof raw.sha256 !== 'string'
    || !/^[a-f0-9]{64}$/.test(raw.sha256)
  ) {
    throw new Error('Invalid or incompatible backup manifest');
  }
  return raw as BackupManifest;
}

function sameCanonicalPath(a: string, b: string): boolean {
  const ra = existsSync(a) ? realpathSync.native(a) : resolve(a);
  const rb = existsSync(b) ? realpathSync.native(b) : resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/**
 * Cross-platform SQLite snapshot backup & isolated restore manager (works natively on Windows & POSIX).
 * Uses `VACUUM INTO` for WAL-consistent live snapshots without locking out active readers.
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
          createdAt: m.createdAt,
          schemaVersion: m.schemaVersion,
          sizeBytes: m.sizeBytes,
          sha256: m.sha256,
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

      const { sha256, sizeBytes } = sha256File(stagedDbPath);
      const schemaVersion = readSchemaVersion(db);
      const manifest: BackupManifest = {
        formatVersion: 1,
        id,
        createdAt,
        schemaVersion,
        applicationId: APPLICATION_ID,
        dbFilename: BACKUP_DB_FILENAME,
        sizeBytes,
        sha256,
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
        const integrity = integrityRow?.integrity_check ?? 'unknown';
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
        return {
          ok: true,
          id,
          path: snapDir,
          manifest,
          integrityCheck: integrity,
          foreignKeyViolations: 0,
        };
      } finally {
        checkDb.close();
      }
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
      if (copied.sha256 !== verification.manifest.sha256) {
        rmSync(dstDbPath, { force: true });
        throw new CoreError(500, 'Post-copy SHA-256 verification failed during restore');
      }
      if (statSync(dstDbPath).size !== verification.manifest.sizeBytes) {
        rmSync(dstDbPath, { force: true });
        throw new CoreError(500, 'Post-copy size verification failed during restore');
      }

      return {
        id,
        restoredPath: destDir,
        dbPath: dstDbPath,
        manifest: verification.manifest,
        instructions: `Inspect safely via: node dist/src/cli/main.js status --local --data-dir "${destDir}" (or stop active daemon and start with --data-dir "${destDir}")`,
      };
    } finally {
      this.busy = false;
    }
  }
}
