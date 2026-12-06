import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { CoreError } from '../domain/errors.js';
import { isPathWithin } from '../workspace/git-ledger.js';

const BLOCK_SIZE = 512;
const DEFAULT_MAX_BYTES = 256 * 1024 * 1024; // 256 MiB
const DEFAULT_MAX_FILES = 25_000;

export interface PackTarOptions {
  exclude?: ReadonlySet<string>;
  uid?: number;
  gid?: number;
  maxBytes?: number;
  maxFiles?: number;
}

export interface ExtractTarOptions {
  preserveTopEntries?: ReadonlySet<string>;
  maxBytes?: number;
  maxFiles?: number;
  /** Replace existing non-preserved entries in `targetDir` after full validation (default true). */
  cleanTarget?: boolean;
}

export interface ExtractTarResult {
  filesExtracted: number;
  bytesExtracted: number;
  skippedInternalSymlinks: string[];
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const safe = Math.max(0, Math.trunc(value));
  const str = safe.toString(8).padStart(length - 1, '0');
  const trimmed = str.length >= length ? str.slice(-(length - 1)) : str;
  buf.write(trimmed, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function writeChecksum(header: Buffer): void {
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < BLOCK_SIZE; i += 1) sum += header[i]!;
  const oct = sum.toString(8).padStart(6, '0');
  header.write(oct, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
}

function readString(buf: Buffer, offset: number, length: number): string {
  const slice = buf.subarray(offset, offset + length);
  const nul = slice.indexOf(0);
  const end = nul >= 0 ? nul : slice.length;
  return slice.subarray(0, end).toString('utf8');
}

function readTarNumber(buf: Buffer, offset: number, length: number): number {
  const first = buf[offset]!;
  // GNU base-256 extension (high bit set)
  if ((first & 0x80) !== 0) {
    let val = first & 0x7f;
    for (let i = 1; i < length; i += 1) {
      val = val * 256 + buf[offset + i]!;
    }
    return val;
  }
  const raw = readString(buf, offset, length).trim();
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 8);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new CoreError(422, `Invalid octal header field in tar archive: ${raw}`, 'file_scope');
  }
  return parsed;
}

function isZeroBlock(buf: Buffer, offset: number): boolean {
  const end = Math.min(buf.length, offset + BLOCK_SIZE);
  for (let i = offset; i < end; i += 1) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

function verifyChecksum(header: Buffer): boolean {
  const expected = readTarNumber(header, 148, 8);
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < BLOCK_SIZE; i += 1) {
    const b = i >= 148 && i < 156 ? 0x20 : header[i]!;
    unsignedSum += b;
    signedSum += b > 127 ? b - 256 : b;
  }
  return expected === unsignedSum || expected === signedSum;
}

function encodePaxRecord(key: string, value: string): Buffer {
  const body = ` ${key}=${value}\n`;
  const bodyBytes = Buffer.byteLength(body, 'utf8');
  let totalLen = bodyBytes + String(bodyBytes).length;
  while (String(totalLen).length + bodyBytes !== totalLen) {
    totalLen = String(totalLen).length + bodyBytes;
  }
  return Buffer.from(`${totalLen}${body}`, 'utf8');
}

function buildHeader(input: {
  name: string;
  mode: number;
  uid: number;
  gid: number;
  size: number;
  mtimeSec: number;
  typeflag: string;
}): Buffer {
  const header = Buffer.alloc(BLOCK_SIZE, 0);
  const nameBuf = Buffer.from(input.name, 'utf8');
  nameBuf.subarray(0, 100).copy(header, 0);
  writeOctal(header, 100, 8, input.mode & 0o7777);
  writeOctal(header, 108, 8, input.uid);
  writeOctal(header, 116, 8, input.gid);
  writeOctal(header, 124, 12, input.size);
  writeOctal(header, 136, 12, input.mtimeSec);
  header.write(input.typeflag.charAt(0), 156, 1, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  header.write('agent', 265, 5, 'ascii');
  header.write('agent', 297, 5, 'ascii');
  writeChecksum(header);
  return header;
}

function padToBlock(len: number): Buffer | null {
  const rem = len % BLOCK_SIZE;
  return rem === 0 ? null : Buffer.alloc(BLOCK_SIZE - rem, 0);
}

function appendEntry(
  chunks: Buffer[],
  input: { name: string; mode: number; uid: number; gid: number; mtimeSec: number; typeflag: '0' | '5'; data?: Buffer },
): void {
  const data = input.data ?? Buffer.alloc(0);
  const nameBytes = Buffer.byteLength(input.name, 'utf8');
  const needsPax = nameBytes > 99 || /[^\x20-\x7e]/.test(input.name) || data.length >= 0o77777777777;
  if (needsPax) {
    const paxParts = [encodePaxRecord('path', input.name)];
    if (data.length >= 0o77777777777) {
      paxParts.push(encodePaxRecord('size', String(data.length)));
    }
    const paxBuf = Buffer.concat(paxParts);
    const paxName = `PaxHeader/${nameBytes}`.slice(0, 99);
    chunks.push(buildHeader({
      name: paxName,
      mode: 0o644,
      uid: input.uid,
      gid: input.gid,
      size: paxBuf.length,
      mtimeSec: input.mtimeSec,
      typeflag: 'x',
    }));
    chunks.push(paxBuf);
    const padPax = padToBlock(paxBuf.length);
    if (padPax) chunks.push(padPax);
  }

  const fallbackName = nameBytes <= 100
    ? input.name
    : Buffer.from(input.name, 'utf8').subarray(0, 99).toString('utf8');
  chunks.push(buildHeader({
    name: fallbackName,
    mode: input.mode,
    uid: input.uid,
    gid: input.gid,
    size: data.length,
    mtimeSec: input.mtimeSec,
    typeflag: input.typeflag,
  }));
  if (data.length > 0) {
    chunks.push(data);
    const pad = padToBlock(data.length);
    if (pad) chunks.push(pad);
  }
}

/**
 * Deterministically packs a host directory into a POSIX ustar/PAX tar Buffer owned by `uid:gid` (default 1000:1000).
 * Skips symlinks/junctions and any excluded top-level or segment names (e.g. `.git`).
 */
export function packDirectoryToTar(rootDir: string, options: PackTarOptions = {}): Buffer {
  const exclude = options.exclude ?? new Set(['.git']);
  const uid = options.uid ?? 1000;
  const gid = options.gid ?? 1000;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let totalFiles = 0;

  const walk = (absDir: string, relPrefix: string): void => {
    const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (exclude.has(entry.name)) continue;
      if (entry.name.includes('\0') || entry.name === '.' || entry.name === '..') continue;
      const absPath = join(absDir, entry.name);
      const st = lstatSync(absPath);
      if (st.isSymbolicLink()) continue; // Never dereference or export host symlinks/junctions into container
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const mtimeSec = Math.floor(st.mtimeMs / 1000);

      if (st.isDirectory()) {
        totalFiles += 1;
        if (totalFiles > maxFiles) {
          throw new CoreError(422, `Workspace exceeds tar entry limit (${maxFiles})`, 'file_scope');
        }
        appendEntry(chunks, {
          name: `${rel}/`,
          mode: 0o755,
          uid,
          gid,
          mtimeSec,
          typeflag: '5',
        });
        walk(absPath, rel);
      } else if (st.isFile()) {
        totalFiles += 1;
        totalBytes += st.size;
        if (totalFiles > maxFiles) {
          throw new CoreError(422, `Workspace exceeds tar entry limit (${maxFiles})`, 'file_scope');
        }
        if (totalBytes > maxBytes) {
          throw new CoreError(422, `Workspace exceeds tar byte limit (${maxBytes} bytes)`, 'file_scope');
        }
        const data = readFileSync(absPath);
        const execBit = (st.mode & 0o111) !== 0;
        appendEntry(chunks, {
          name: rel,
          mode: execBit ? 0o755 : 0o644,
          uid,
          gid,
          mtimeSec,
          typeflag: '0',
          data,
        });
      }
    }
  };

  walk(resolve(rootDir), '');
  chunks.push(Buffer.alloc(BLOCK_SIZE * 2, 0));
  return Buffer.concat(chunks);
}

function parsePaxHeaders(buf: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  let offset = 0;
  while (offset < buf.length) {
    const spaceIdx = buf.indexOf(0x20, offset);
    if (spaceIdx <= offset) break;
    const lenStr = buf.subarray(offset, spaceIdx).toString('ascii');
    const recLen = Number.parseInt(lenStr, 10);
    if (!Number.isFinite(recLen) || recLen <= 0 || offset + recLen > buf.length) break;
    const rec = buf.subarray(spaceIdx + 1, offset + recLen).toString('utf8');
    const trimmed = rec.endsWith('\n') ? rec.slice(0, -1) : rec;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx > 0) {
      out[trimmed.slice(0, eqIdx)] = trimmed.slice(eqIdx + 1);
    }
    offset += recLen;
  }
  return out;
}

function normalizeAndValidateTarPath(raw: string): string | null {
  if (raw.includes('\0')) {
    throw new CoreError(422, 'Tar archive contains NUL byte in entry path', 'file_scope');
  }
  if (raw.includes('\\')) {
    throw new CoreError(422, `Tar archive contains disallowed backslash path: ${raw}`, 'file_scope');
  }
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) {
    throw new CoreError(422, `Tar archive contains disallowed absolute path: ${raw}`, 'file_scope');
  }
  let cleaned = raw;
  while (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
  cleaned = cleaned.replace(/\/+$/, '');
  if (cleaned === '' || cleaned === '.') return null;
  const parts = cleaned.split('/');
  for (const seg of parts) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new CoreError(422, `Tar archive contains unsafe path segment: ${raw}`, 'file_scope');
    }
  }
  return cleaned;
}

interface ValidatedEntry {
  kind: 'dir' | 'file';
  rel: string;
  mode: number;
  data?: Buffer;
}

/**
 * Validates the ENTIRE tar archive BEFORE touching `targetDir`, rejecting tar-slip, absolute paths,
 * hardlinks, device nodes/FIFOs, external symlinks, and oversized payloads.
 * Preserves host `preserveTopEntries` (default `{ '.git' }`) while mirroring container deletions.
 */
export function extractTarSafely(
  tarBuf: Buffer,
  targetDir: string,
  options: ExtractTarOptions = {},
): ExtractTarResult {
  const preserve = options.preserveTopEntries ?? new Set(['.git']);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const cleanTarget = options.cleanTarget !== false;
  const absRoot = resolve(targetDir);

  const validated: ValidatedEntry[] = [];
  const skippedInternalSymlinks: string[] = [];
  let totalBytes = 0;
  let totalFiles = 0;

  let offset = 0;
  let globalPax: Record<string, string> = {};
  let nextPax: Record<string, string> | null = null;
  let nextLongName: string | null = null;
  let nextLongLink: string | null = null;

  while (offset + BLOCK_SIZE <= tarBuf.length) {
    if (isZeroBlock(tarBuf, offset)) {
      offset += BLOCK_SIZE;
      continue;
    }
    const header = tarBuf.subarray(offset, offset + BLOCK_SIZE);
    if (!verifyChecksum(header)) {
      throw new CoreError(422, `Corrupt tar header checksum at offset ${offset}`, 'file_scope');
    }

    const typeByte = header[156]!;
    const typeflag = typeByte === 0 ? '0' : String.fromCharCode(typeByte);
    const rawName = readString(header, 0, 100);
    const prefix = readString(header, 345, 155);
    const mode = readTarNumber(header, 100, 8);
    let size = readTarNumber(header, 124, 12);
    const rawLink = readString(header, 157, 100);

    if (nextPax?.size !== undefined) {
      const paxSize = Number.parseInt(nextPax.size, 10);
      if (!Number.isFinite(paxSize) || paxSize < 0) {
        throw new CoreError(422, `Invalid PAX size header: ${nextPax.size}`, 'file_scope');
      }
      size = paxSize;
    }

    const dataStart = offset + BLOCK_SIZE;
    const dataEnd = dataStart + size;
    if (dataEnd > tarBuf.length) {
      throw new CoreError(422, `Truncated tar entry at offset ${offset} (expected ${size} bytes)`, 'file_scope');
    }
    const data = tarBuf.subarray(dataStart, dataEnd);
    const padded = Math.ceil(size / BLOCK_SIZE) * BLOCK_SIZE;
    offset = dataStart + padded;

    if (typeflag === 'x' || typeflag === 'X') {
      nextPax = parsePaxHeaders(data);
      continue;
    }
    if (typeflag === 'g') {
      globalPax = { ...globalPax, ...parsePaxHeaders(data) };
      continue;
    }
    if (typeflag === 'L') {
      nextLongName = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (typeflag === 'K') {
      nextLongLink = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }

    const combinedName =
      nextLongName
      ?? nextPax?.path
      ?? globalPax.path
      ?? (prefix ? `${prefix}/${rawName}` : rawName);
    const combinedLink = nextLongLink ?? nextPax?.linkpath ?? rawLink;
    nextPax = null;
    nextLongName = null;
    nextLongLink = null;

    const rel = normalizeAndValidateTarPath(combinedName);
    if (!rel) continue;

    const topSeg = rel.split('/')[0]!;
    if (preserve.has(topSeg)) {
      continue; // Never overwrite or touch preserved host metadata such as `.git`
    }

    const dstAbs = resolve(absRoot, rel);
    if (!isPathWithin(absRoot, dstAbs)) {
      throw new CoreError(422, `Tar entry escapes target workspace: ${rel}`, 'file_scope');
    }

    if (typeflag === '1') {
      throw new CoreError(422, `Tar archive contains disallowed hardlink: ${rel} -> ${combinedLink}`, 'file_scope');
    }
    if (typeflag === '3' || typeflag === '4' || typeflag === '6') {
      throw new CoreError(422, `Tar archive contains disallowed device/FIFO node: ${rel}`, 'file_scope');
    }
    if (typeflag === '2') {
      if (
        !combinedLink
        || combinedLink.includes('\0')
        || combinedLink.includes('\\')
        || combinedLink.startsWith('/')
        || /^[A-Za-z]:/.test(combinedLink)
      ) {
        throw new CoreError(422, `Tar archive contains disallowed external symlink: ${rel} -> ${combinedLink}`, 'file_scope');
      }
      const parentPosix = posix.dirname(rel);
      const resolvedLink = posix.normalize(parentPosix === '.' ? combinedLink : posix.join(parentPosix, combinedLink));
      if (resolvedLink === '..' || resolvedLink.startsWith('../') || resolvedLink.startsWith('/')) {
        throw new CoreError(422, `Tar symlink escapes workspace boundary: ${rel} -> ${combinedLink}`, 'file_scope');
      }
      // Skip harmless internal relative symlinks so non-admin Windows hosts never fail with EPERM.
      skippedInternalSymlinks.push(rel);
      continue;
    }

    if (typeflag === '5') {
      totalFiles += 1;
      if (totalFiles > maxFiles) {
        throw new CoreError(422, `Tar archive exceeds entry limit (${maxFiles})`, 'file_scope');
      }
      validated.push({ kind: 'dir', rel, mode: mode || 0o755 });
    } else if (typeflag === '0') {
      totalFiles += 1;
      totalBytes += data.length;
      if (totalFiles > maxFiles) {
        throw new CoreError(422, `Tar archive exceeds entry limit (${maxFiles})`, 'file_scope');
      }
      if (totalBytes > maxBytes) {
        throw new CoreError(422, `Tar archive exceeds byte limit (${maxBytes} bytes)`, 'file_scope');
      }
      validated.push({ kind: 'file', rel, mode: mode || 0o644, data });
    }
  }

  mkdirSync(absRoot, { recursive: true });
  if (cleanTarget) {
    for (const entry of readdirSync(absRoot, { withFileTypes: true })) {
      if (preserve.has(entry.name)) continue;
      rmSync(join(absRoot, entry.name), { recursive: true, force: true });
    }
  }

  let filesExtracted = 0;
  for (const item of validated) {
    const dstAbs = resolve(absRoot, item.rel);
    if (item.kind === 'dir') {
      mkdirSync(dstAbs, { recursive: true });
    } else {
      mkdirSync(dirname(dstAbs), { recursive: true });
      writeFileSync(dstAbs, item.data!);
      filesExtracted += 1;
    }
  }

  return { filesExtracted, bytesExtracted: totalBytes, skippedInternalSymlinks };
}
