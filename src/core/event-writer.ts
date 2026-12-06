import { randomUUID } from 'node:crypto';
import type { EvidenceSource, RunEventKind } from '../domain/types.js';
import type { BlobStore } from '../storage/blob-store.js';
import type { StorageDatabase } from '../storage/database.js';

export const DEFAULT_BLOB_ARCHIVE_THRESHOLD_BYTES = 4096; // 4 KiB UTF-8
export const DEFAULT_BLOB_PREVIEW_MAX_CHARS = 320;
export const DEFAULT_SSE_COALESCE_WINDOW_MS = 250;
export const DEFAULT_SSE_COALESCE_MAX_BYTES = 32 * 1024; // 32 KiB UTF-8

export interface RunEventWriterOptions {
  archiveThresholdBytes?: number;
  previewMaxChars?: number;
  coalesceWindowMs?: number;
  coalesceMaxBytes?: number;
}

interface PendingMessageBuffer {
  evidenceSource: EvidenceSource;
  chunks: string[];
  bytes: number;
  chunksMerged: number;
  timer?: NodeJS.Timeout;
}

const ARCHIVABLE_FIELD_BY_KIND: Partial<Record<RunEventKind, string>> = {
  message: 'text',
  tool_result: 'outputSummary',
  terminal: 'summary',
  verification: 'outputSummary',
  error: 'partialSummary',
};

/**
 * Coalesces high-frequency SSE `message` delta chunks and offloads payloads > 4 KiB (UTF-8)
 * to content-addressed `BlobStore` (`<dataDir>/blobs/<aa>/<sha256>.txt`), keeping SQLite lean
 * while preserving unedited raw trajectories for downstream replay & PolicyCompiler.
 */
export class RunEventWriter {
  private readonly buffers = new Map<string, PendingMessageBuffer>();
  private readonly archiveThresholdBytes: number;
  private readonly previewMaxChars: number;
  private readonly coalesceWindowMs: number;
  private readonly coalesceMaxBytes: number;

  constructor(
    private readonly storage: StorageDatabase,
    private readonly blobs: BlobStore,
    private readonly now: () => number,
    options: RunEventWriterOptions = {},
  ) {
    this.archiveThresholdBytes = Math.max(
      128,
      Math.trunc(options.archiveThresholdBytes ?? DEFAULT_BLOB_ARCHIVE_THRESHOLD_BYTES),
    );
    this.previewMaxChars = Math.max(
      32,
      Math.trunc(options.previewMaxChars ?? DEFAULT_BLOB_PREVIEW_MAX_CHARS),
    );
    this.coalesceWindowMs = Math.max(
      0,
      Math.trunc(options.coalesceWindowMs ?? DEFAULT_SSE_COALESCE_WINDOW_MS),
    );
    this.coalesceMaxBytes = Math.max(
      512,
      Math.trunc(options.coalesceMaxBytes ?? DEFAULT_SSE_COALESCE_MAX_BYTES),
    );
  }

  private queryNextSeq(runId: string): number {
    const row = this.storage.db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM task_run_events WHERE run_id = ?')
      .get(runId) as { m: number };
    return Number(row.m) + 1;
  }

  private insertRow(
    runId: string,
    kind: RunEventKind,
    evidenceSource: EvidenceSource,
    payload: Record<string, unknown>,
    options: { treeSha?: string | null; ignoredTouched?: string[] | null } = {},
  ): number {
    let blobSha: string | null = null;
    let storedPayload: Record<string, unknown> = payload;

    const candidateField = ARCHIVABLE_FIELD_BY_KIND[kind];
    if (candidateField && typeof payload[candidateField] === 'string') {
      const rawText = payload[candidateField] as string;
      const rawBytes = Buffer.byteLength(rawText, 'utf8');
      if (rawBytes > this.archiveThresholdBytes) {
        const put = this.blobs.putText(rawText);
        blobSha = put.sha256;
        const rest: Record<string, unknown> = { ...payload };
        delete rest[candidateField];
        storedPayload = {
          ...rest,
          archived: true,
          blobSha: put.sha256,
          bytes: put.bytes,
          preview: rawText.slice(0, this.previewMaxChars),
          field: candidateField,
        };
      }
    }

    const seq = this.queryNextSeq(runId);
    this.storage.db.prepare(`
      INSERT INTO task_run_events (
        id, run_id, seq, kind, evidence_source, tree_sha, blob_sha, payload_json, ignored_touched_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      randomUUID(),
      runId,
      seq,
      kind,
      evidenceSource,
      options.treeSha ?? null,
      blobSha,
      JSON.stringify(storedPayload),
      options.ignoredTouched ? JSON.stringify(options.ignoredTouched) : null,
      this.now(),
    );
    return seq;
  }

  /**
   * Buffers sequential `message` text deltas for the same `(runId, evidenceSource)` pair
   * and flushes on byte threshold, timer window, source switch, or before any non-message event.
   */
  appendMessageDelta(runId: string, evidenceSource: EvidenceSource, textDelta: string): void {
    if (!textDelta) return;
    if (this.coalesceWindowMs === 0) {
      this.insertRow(runId, 'message', evidenceSource, { text: textDelta });
      return;
    }

    const existing = this.buffers.get(runId);
    if (existing && existing.evidenceSource !== evidenceSource) {
      this.flush(runId);
    }

    const deltaBytes = Buffer.byteLength(textDelta, 'utf8');
    let buf = this.buffers.get(runId);
    if (!buf) {
      buf = {
        evidenceSource,
        chunks: [textDelta],
        bytes: deltaBytes,
        chunksMerged: 1,
      };
      this.buffers.set(runId, buf);
    } else {
      buf.chunks.push(textDelta);
      buf.bytes += deltaBytes;
      buf.chunksMerged += 1;
    }

    if (buf.bytes >= this.coalesceMaxBytes) {
      this.flush(runId);
      return;
    }

    if (!buf.timer) {
      buf.timer = setTimeout(() => {
        try {
          this.flush(runId);
        } catch {
          // Ignore flush race if database was closed during shutdown
        }
      }, this.coalesceWindowMs);
      buf.timer.unref();
    }
  }

  /**
   * Synchronously flushes any buffered SSE deltas for `runId` before inserting a structured event,
   * preserving exact causal event ordering in `task_run_events`.
   */
  append(
    runId: string,
    kind: RunEventKind,
    evidenceSource: EvidenceSource,
    payload: Record<string, unknown>,
    options: { treeSha?: string | null; ignoredTouched?: string[] | null } = {},
  ): number {
    this.flush(runId);
    return this.insertRow(runId, kind, evidenceSource, payload, options);
  }

  /** Flushes buffered deltas first so checkpoint `seq` values stay strictly monotonic. */
  nextSeq(runId: string): number {
    this.flush(runId);
    return this.queryNextSeq(runId);
  }

  flush(runId: string): void {
    const buf = this.buffers.get(runId);
    if (!buf) return;
    this.buffers.delete(runId);
    if (buf.timer) {
      clearTimeout(buf.timer);
      buf.timer = undefined;
    }
    if (buf.chunks.length === 0) return;
    const text = buf.chunks.join('');
    this.insertRow(runId, 'message', buf.evidenceSource, {
      text,
      ...(buf.chunksMerged > 1 ? { chunksMerged: buf.chunksMerged } : {}),
    });
  }

  flushAll(): void {
    for (const runId of [...this.buffers.keys()]) {
      try {
        this.flush(runId);
      } catch {
        // Best-effort during shutdown
      }
    }
  }

  dispose(): void {
    for (const buf of this.buffers.values()) {
      if (buf.timer) clearTimeout(buf.timer);
    }
    this.buffers.clear();
  }
}
