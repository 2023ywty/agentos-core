import { randomUUID } from 'node:crypto';
import type { DenialReason } from '../domain/errors.js';
import type { AuditEntryRow } from '../domain/types.js';
import type { StorageDatabase } from './database.js';

export type AuditSource = AuditEntryRow['source'];
const MAX_AUDIT_ROWS = 2000;

export class SecurityAudit {
  constructor(
    private readonly storage: StorageDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  denied(
    source: AuditSource,
    operation: string,
    reason: DenialReason,
    correlation?: { requestId?: string; runId?: string },
  ): void {
    try {
      this.storage.transaction(() => {
        const res = this.storage.db.prepare(
          'INSERT INTO security_audit (occurred_at, source, operation, reason, request_id, run_id) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(
          this.now(),
          source,
          operation,
          reason,
          correlation?.requestId ?? null,
          correlation?.runId ?? null,
        );
        const cutoff = Number(res.lastInsertRowid) - MAX_AUDIT_ROWS;
        if (cutoff > 0) {
          this.storage.db.prepare('DELETE FROM security_audit WHERE seq <= ?').run(cutoff);
        }
      });
    } catch {
      // Audit failure must never crash callers
    }
  }

  list(limit = 50): AuditEntryRow[] {
    const capped = Math.max(1, Math.min(200, Math.trunc(limit)));
    return this.storage.db
      .prepare('SELECT * FROM security_audit ORDER BY seq DESC LIMIT ?')
      .all(capped) as unknown as AuditEntryRow[];
  }
}

const OUTBOX_EVENT_TYPES = new Set([
  'run.failed',
  'run.interrupted',
  'task.review_required',
  'task.completed',
  'approval.requested',
  'approval.expired',
  'experiment.decided',
  'goal.awaiting_approval',
  'goal.partial_failed',
  'goal.conflict_escalated',
  'goal.halted_budget',
  'goal.review_required',
  'goal.completed',
]);

export interface DomainEventInput {
  type: string;
  projectId?: string | null;
  taskId?: string | null;
  runId?: string | null;
  payload?: Record<string, unknown>;
}

export class EventLedger {
  constructor(
    private readonly storage: StorageDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  emit(input: DomainEventInput): number {
    const eventId = randomUUID();
    const res = this.storage.db.prepare(`
      INSERT INTO events (event_id, type, schema_version, project_id, task_id, run_id, payload_json, occurred_at)
      VALUES (?, ?, 1, ?, ?, ?, ?, ?)
    `).run(
      eventId,
      input.type,
      input.projectId ?? null,
      input.taskId ?? null,
      input.runId ?? null,
      JSON.stringify(input.payload ?? {}),
      this.now(),
    );
    const seq = Number(res.lastInsertRowid);
    if (OUTBOX_EVENT_TYPES.has(input.type)) {
      this.storage.db.prepare('INSERT INTO outbox (event_seq, delivered_at) VALUES (?, NULL)').run(seq);
    }
    return seq;
  }

  bounds(): { oldest: number; latest: number } {
    const row = this.storage.db.prepare(`
      SELECT
        (SELECT seq FROM events ORDER BY seq ASC LIMIT 1) AS oldest,
        (SELECT seq FROM events ORDER BY seq DESC LIMIT 1) AS latest
    `).get() as { oldest: number | null; latest: number | null } | undefined;
    return {
      oldest: Number(row?.oldest ?? 0),
      latest: Number(row?.latest ?? 0),
    };
  }

  listAfter(after: number, limit = 100, projectIds: string[] = []) {
    const { oldest, latest } = this.bounds();
    if (after > latest || (after > 0 && oldest > after + 1)) {
      return { events: [], cursor: latest, latest, resyncRequired: true };
    }
    const capped = Math.max(1, Math.min(200, limit));
    const rows = this.storage.db.prepare(`
      SELECT seq, event_id, type, schema_version, project_id, task_id, run_id, payload_json, occurred_at
      FROM events
      WHERE seq > ? AND (? = 0 OR project_id IN (SELECT value FROM json_each(?)))
      ORDER BY seq ASC
      LIMIT ?
    `).all(after, projectIds.length, JSON.stringify(projectIds), capped) as Array<{
      seq: number;
      event_id: string;
      type: string;
      schema_version: number;
      project_id: string | null;
      task_id: string | null;
      run_id: string | null;
      payload_json: string;
      occurred_at: number;
    }>;
    const cursor = rows.length === capped ? Number(rows[rows.length - 1]!.seq) : latest;
    return { events: rows, cursor, latest, resyncRequired: false };
  }
}
