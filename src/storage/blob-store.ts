import { createHash, randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { BlobIntegrityError, CoreError } from '../domain/errors.js';

export const BLOB_SHA256_RE = /^[a-f0-9]{64}$/;
const SHARD_DIR_RE = /^[a-f0-9]{2}$/;
const BLOB_FILE_RE = /^([a-f0-9]{64})\.txt$/;

export interface BlobPutResult {
  sha256: string;
  bytes: number;
  created: boolean;
}

export interface BlobEntryInfo {
  sha256: string;
  bytes: number;
  mtimeMs: number;
}

export interface BlobStats {
  totalCount: number;
  totalBytes: number;
  orphanCount: number;
  orphanBytes: number;
}

export interface BlobGcOptions {
  minAgeMs: number;
  now: number;
  dryRun?: boolean;
}

export interface BlobGcResult {
  candidateCount: number;
  removedCount: number;
  reclaimedBytes: number;
  skippedCount: number;
  errors: Array<{ sha256: string; message: string }>;
}

/**
 * Thin content-addressed raw trajectory blob storage SPI (v2.0-a).
 * Layout on disk: `<dataDir>/blobs/<sha256[0..2]>/<sha256>.txt`.
 * Every read re-computes SHA-256 and throws `BlobIntegrityError` on tampering.
 */
export interface BlobStore {
  readonly rootDir: string | null;
  putText(content: string): BlobPutResult;
  getText(sha256: string): string;
  has(sha256: string): boolean;
  pathFor(sha256: string): string | null;
  listEntries(): BlobEntryInfo[];
  stats(referencedShas: ReadonlySet<string>): BlobStats;
  gcOrphans(referencedShas: ReadonlySet<string>, options: BlobGcOptions): BlobGcResult;
}

export function isValidBlobSha(sha256: string): boolean {
  return BLOB_SHA256_RE.test(sha256);
}

export function blobRelativePath(sha256: string): string {
  assertValidSha(sha256);
  return `blobs/${sha256.slice(0, 2)}/${sha256}.txt`;
}

function assertValidSha(sha256: string): void {
  if (!BLOB_SHA256_RE.test(sha256)) {
    throw new CoreError(422, `Invalid blob SHA-256 identifier: ${sha256}`);
  }
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function computeBlobStats(entries: readonly BlobEntryInfo[], referencedShas: ReadonlySet<string>): BlobStats {
  let totalBytes = 0;
  let orphanCount = 0;
  let orphanBytes = 0;
  for (const e of entries) {
    totalBytes += e.bytes;
    if (!referencedShas.has(e.sha256)) {
      orphanCount += 1;
      orphanBytes += e.bytes;
    }
  }
  return { totalCount: entries.length, totalBytes, orphanCount, orphanBytes };
}

export class FileBlobStore implements BlobStore {
  readonly rootDir: string;

  constructor(dataDir: string) {
    this.rootDir = join(dataDir, 'blobs');
  }

  pathFor(sha256: string): string {
    assertValidSha(sha256);
    return join(this.rootDir, sha256.slice(0, 2), `${sha256}.txt`);
  }

  has(sha256: string): boolean {
    if (!isValidBlobSha(sha256)) return false;
    const p = this.pathFor(sha256);
    if (!existsSync(p)) return false;
    try {
      const st = lstatSync(p);
      return st.isFile() && !st.isSymbolicLink();
    } catch {
      return false;
    }
  }

  private assertRegularDir(dirPath: string): void {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
    const st = lstatSync(dirPath);
    if (!st.isDirectory() || st.isSymbolicLink()) {
      throw new CoreError(409, `Blob directory must be a regular directory: ${dirPath}`);
    }
  }

  private readAndVerifyFile(filePath: string, expectedSha: string): Buffer {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new BlobIntegrityError(`Blob entry must be a regular non-symlink file: ${expectedSha}`);
    }
    const buf = readFileSync(filePath);
    const actual = sha256Buffer(buf);
    if (actual !== expectedSha) {
      throw new BlobIntegrityError(
        `SHA-256 mismatch for blob ${expectedSha}: got ${actual} (${buf.byteLength} bytes)`,
      );
    }
    return buf;
  }

  putText(content: string): BlobPutResult {
    const buf = Buffer.from(content, 'utf8');
    const sha256 = sha256Buffer(buf);
    const shardDir = join(this.rootDir, sha256.slice(0, 2));
    const targetPath = join(shardDir, `${sha256}.txt`);

    if (existsSync(targetPath)) {
      this.readAndVerifyFile(targetPath, sha256);
      return { sha256, bytes: buf.byteLength, created: false };
    }

    this.assertRegularDir(this.rootDir);
    this.assertRegularDir(shardDir);

    const tmpPath = join(shardDir, `.tmp-${sha256.slice(0, 12)}-${randomUUID()}`);
    writeFileSync(tmpPath, buf, { mode: 0o600 });
    try {
      renameSync(tmpPath, targetPath);
      return { sha256, bytes: buf.byteLength, created: true };
    } catch (err) {
      try {
        rmSync(tmpPath, { force: true });
      } catch {
        // Ignore tmp cleanup error
      }
      if (existsSync(targetPath)) {
        this.readAndVerifyFile(targetPath, sha256);
        return { sha256, bytes: buf.byteLength, created: false };
      }
      throw err;
    }
  }

  getText(sha256: string): string {
    assertValidSha(sha256);
    const targetPath = this.pathFor(sha256);
    if (!existsSync(targetPath)) {
      throw new CoreError(404, `Archived blob not found: ${sha256}`);
    }
    const buf = this.readAndVerifyFile(targetPath, sha256);
    return buf.toString('utf8');
  }

  listEntries(): BlobEntryInfo[] {
    if (!existsSync(this.rootDir)) return [];
    const rootSt = lstatSync(this.rootDir);
    if (!rootSt.isDirectory() || rootSt.isSymbolicLink()) return [];

    const out: BlobEntryInfo[] = [];
    let shards;
    try {
      shards = readdirSync(this.rootDir, { withFileTypes: true });
    } catch {
      return [];
    }
    for (const shard of shards) {
      if (!shard.isDirectory() || shard.isSymbolicLink() || !SHARD_DIR_RE.test(shard.name)) continue;
      const shardPath = join(this.rootDir, shard.name);
      let files;
      try {
        files = readdirSync(shardPath, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const file of files) {
        if (!file.isFile() || file.isSymbolicLink()) continue;
        const m = BLOB_FILE_RE.exec(file.name);
        if (!m) continue;
        const sha = m[1]!;
        if (sha.slice(0, 2) !== shard.name) continue;
        try {
          const st = lstatSync(join(shardPath, file.name));
          if (!st.isFile() || st.isSymbolicLink()) continue;
          out.push({ sha256: sha, bytes: st.size, mtimeMs: Math.floor(st.mtimeMs) });
        } catch {
          // Ignore transient unlink race
        }
      }
    }
    return out;
  }

  stats(referencedShas: ReadonlySet<string>): BlobStats {
    return computeBlobStats(this.listEntries(), referencedShas);
  }

  gcOrphans(referencedShas: ReadonlySet<string>, options: BlobGcOptions): BlobGcResult {
    const entries = this.listEntries();
    const minAgeMs = Math.max(0, options.minAgeMs);
    const dryRun = Boolean(options.dryRun);
    const candidates: BlobEntryInfo[] = [];
    let skippedCount = 0;

    for (const e of entries) {
      if (referencedShas.has(e.sha256)) {
        skippedCount += 1;
        continue;
      }
      const ageMs = Math.max(0, options.now - e.mtimeMs);
      if (ageMs < minAgeMs) {
        skippedCount += 1;
        continue;
      }
      candidates.push(e);
    }

    if (dryRun) {
      return {
        candidateCount: candidates.length,
        removedCount: 0,
        reclaimedBytes: candidates.reduce((acc, e) => acc + e.bytes, 0),
        skippedCount,
        errors: [],
      };
    }

    let removedCount = 0;
    let reclaimedBytes = 0;
    const errors: Array<{ sha256: string; message: string }> = [];
    const touchedShards = new Set<string>();

    for (const e of candidates) {
      const targetPath = this.pathFor(e.sha256);
      try {
        rmSync(targetPath, { force: true });
        removedCount += 1;
        reclaimedBytes += e.bytes;
        touchedShards.add(join(this.rootDir, e.sha256.slice(0, 2)));
      } catch (err) {
        errors.push({ sha256: e.sha256, message: err instanceof Error ? err.message : String(err) });
      }
    }

    for (const shardDir of touchedShards) {
      try {
        if (readdirSync(shardDir).length === 0) {
          rmdirSync(shardDir);
        }
      } catch {
        // Non-empty or transient race
      }
    }

    return {
      candidateCount: candidates.length,
      removedCount,
      reclaimedBytes,
      skippedCount,
      errors,
    };
  }
}

export class MemoryBlobStore implements BlobStore {
  readonly rootDir: null = null;
  private readonly items = new Map<string, { buf: Buffer; mtimeMs: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  pathFor(_sha256: string): null {
    return null;
  }

  has(sha256: string): boolean {
    return isValidBlobSha(sha256) && this.items.has(sha256);
  }

  putText(content: string): BlobPutResult {
    const buf = Buffer.from(content, 'utf8');
    const sha256 = sha256Buffer(buf);
    const existing = this.items.get(sha256);
    if (existing) {
      const actual = sha256Buffer(existing.buf);
      if (actual !== sha256) {
        throw new BlobIntegrityError(`SHA-256 mismatch for in-memory blob ${sha256}: got ${actual}`);
      }
      return { sha256, bytes: buf.byteLength, created: false };
    }
    this.items.set(sha256, { buf, mtimeMs: this.now() });
    return { sha256, bytes: buf.byteLength, created: true };
  }

  getText(sha256: string): string {
    assertValidSha(sha256);
    const entry = this.items.get(sha256);
    if (!entry) {
      throw new CoreError(404, `Archived blob not found: ${sha256}`);
    }
    const actual = sha256Buffer(entry.buf);
    if (actual !== sha256) {
      throw new BlobIntegrityError(`SHA-256 mismatch for blob ${sha256}: got ${actual}`);
    }
    return entry.buf.toString('utf8');
  }

  listEntries(): BlobEntryInfo[] {
    return [...this.items.entries()].map(([sha256, v]) => ({
      sha256,
      bytes: v.buf.byteLength,
      mtimeMs: v.mtimeMs,
    }));
  }

  stats(referencedShas: ReadonlySet<string>): BlobStats {
    return computeBlobStats(this.listEntries(), referencedShas);
  }

  gcOrphans(referencedShas: ReadonlySet<string>, options: BlobGcOptions): BlobGcResult {
    const minAgeMs = Math.max(0, options.minAgeMs);
    const dryRun = Boolean(options.dryRun);
    let candidateCount = 0;
    let removedCount = 0;
    let reclaimedBytes = 0;
    let skippedCount = 0;

    for (const [sha256, entry] of [...this.items.entries()]) {
      if (referencedShas.has(sha256) || Math.max(0, options.now - entry.mtimeMs) < minAgeMs) {
        skippedCount += 1;
        continue;
      }
      candidateCount += 1;
      reclaimedBytes += entry.buf.byteLength;
      if (!dryRun) {
        this.items.delete(sha256);
        removedCount += 1;
      }
    }

    return { candidateCount, removedCount, reclaimedBytes, skippedCount, errors: [] };
  }
}

export function createBlobStore(dataDir: string, now: () => number = Date.now): BlobStore {
  if (!dataDir || dataDir === ':memory:') {
    return new MemoryBlobStore(now);
  }
  return new FileBlobStore(dataDir);
}
