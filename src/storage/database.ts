import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isAsyncFunction } from 'node:util/types';
import { migrateSchema } from './schema.js';

export const DATABASE_FILE = 'agentos.sqlite';
export const LOCK_FILE = 'storage-lock.sqlite';

type SyncOp<T> = () => T & (T extends PromiseLike<unknown> ? never : unknown);

export interface StorageDatabase {
  readonly directory: string;
  readonly db: DatabaseSync;
  transaction<T>(op: SyncOp<T>): T;
  close(): void;
}

function ensurePrivateFile(filePath: string): void {
  try {
    closeSync(openSync(filePath, 'wx', 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const info = lstatSync(filePath);
  if (!info.isFile() || info.nlink !== 1) {
    throw new Error(`Database or lock must be an unlinked regular file: ${filePath}`);
  }
  if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
    throw new Error(`Database or lock must be private (0600) on POSIX: ${filePath}`);
  }
}

function wrapDatabase(directory: string, db: DatabaseSync, lock?: DatabaseSync): StorageDatabase {
  let closed = false;
  let txDepth = 0;

  return {
    directory,
    db,
    transaction<T>(op: SyncOp<T>): T {
      if (closed) throw new Error('Storage database is closed');
      if (isAsyncFunction(op)) {
        throw new Error('SQLite transaction callback must be synchronous');
      }
      const savepoint = txDepth > 0 ? `sp_${txDepth}` : null;
      db.exec(savepoint ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
      txDepth += 1;
      try {
        const result = op();
        if (result && typeof (result as { then?: unknown }).then === 'function') {
          throw new Error('SQLite transaction callback returned a Promise');
        }
        txDepth -= 1;
        db.exec(savepoint ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT');
        return result;
      } catch (error) {
        txDepth -= 1;
        try {
          db.exec(savepoint ? `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}` : 'ROLLBACK');
        } catch {
          // Ignore rollback failure if connection already rolled back
        }
        throw error;
      }
    },
    close(): void {
      if (closed) return;
      closed = true;
      try {
        db.close();
      } finally {
        if (lock) {
          try {
            lock.exec('ROLLBACK');
          } catch {
            // Ignore
          }
          lock.close();
        }
      }
    },
  };
}

export function openMemoryStorage(directory = ':memory:'): StorageDatabase {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  migrateSchema(db);
  return wrapDatabase(directory, db);
}

export function openStorage(directory: string): StorageDatabase {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const canonical = realpathSync.native(directory);
  if (process.platform !== 'win32') {
    const dirInfo = lstatSync(canonical);
    if ((dirInfo.mode & 0o022) !== 0) {
      throw new Error('Data directory must not be group/world writable');
    }
  }

  const lockPath = join(canonical, LOCK_FILE);
  ensurePrivateFile(lockPath);
  const lock = new DatabaseSync(lockPath);
  try {
    lock.exec('PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE');
  } catch (error) {
    lock.close();
    if ((error as { errcode?: number }).errcode === 5) {
      let holderHint = ' (run "daemon status" to inspect)';
      try {
        const statePath = join(canonical, 'daemon-state.json');
        if (existsSync(statePath)) {
          const st = JSON.parse(readFileSync(statePath, 'utf8')) as { pid?: number; origin?: string };
          if (typeof st.pid === 'number') {
            holderHint = ` (held by daemon pid=${st.pid}${st.origin ? `, origin=${st.origin}` : ''}; run "daemon status" or omit --local to auto-proxy)`;
          }
        }
      } catch {
        // Ignore unreadable state file when formatting lock hint
      }
      throw new Error(`Data directory is already locked by another AgentOS instance${holderHint}`, { cause: error });
    }
    throw error;
  }

  let db: DatabaseSync | undefined;
  try {
    const dbPath = join(canonical, DATABASE_FILE);
    ensurePrivateFile(dbPath);
    db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = FULL;
    `);
    migrateSchema(db);
    const journal = db.prepare('PRAGMA journal_mode = WAL').get() as { journal_mode?: string } | undefined;
    if (journal?.journal_mode?.toLowerCase() !== 'wal') {
      throw new Error('Failed to enable SQLite WAL mode');
    }
    return wrapDatabase(canonical, db, lock);
  } catch (error) {
    try {
      db?.close();
    } catch {
      // Ignore
    }
    try {
      lock.exec('ROLLBACK');
    } catch {
      // Ignore
    }
    lock.close();
    throw error;
  }
}
