import { randomUUID } from 'node:crypto';
import { Cron } from 'croner';
import { canonicalDigest } from '../domain/canonical-json.js';
import { CoreError } from '../domain/errors.js';
import type { AcceptanceKind, ScheduleRule } from '../domain/types.js';
import type { StorageDatabase } from '../storage/database.js';

export interface ScheduleTaskTemplate {
  projectId: string;
  title: string;
  description: string;
  acceptance: string;
  acceptanceKind?: AcceptanceKind;
  paths?: string[];
  agentId?: string;
  agentVersion?: number;
  harnessId?: string;
}

interface ScheduleRow {
  id: string;
  project_id: string;
  title: string;
  template_json: string;
  rule_json: string;
  request_key: string;
  request_digest: string;
  state: 'active' | 'paused' | 'completed';
  next_at: number | null;
  archived_at: number | null;
  created_at: number;
}

const GRACE_MS = 5_000;

export function computeNextRunAt(rule: ScheduleRule, now: number): number | null {
  if (rule.kind === 'once') {
    const parsed = Date.parse(rule.runAt);
    if (!Number.isFinite(parsed)) throw new CoreError(422, 'Invalid ISO timestamp for once schedule');
    return parsed;
  }
  if (rule.kind === 'interval') {
    if (!Number.isInteger(rule.everyMs) || rule.everyMs < 60_000 || rule.everyMs > 86_400_000) {
      throw new CoreError(422, 'Interval schedule must be between 60s and 24h');
    }
    return now + rule.everyMs;
  }
  try {
    new Intl.DateTimeFormat('en', { timeZone: rule.timezone });
    const nextDate = new Cron(rule.expression, { timezone: rule.timezone, paused: true }).nextRun(new Date(now));
    if (!nextDate) throw new Error('No next occurrence');
    return nextDate.getTime();
  } catch {
    throw new CoreError(422, 'Invalid cron expression or timezone');
  }
}

export class CronScheduler {
  constructor(
    private readonly storage: StorageDatabase,
    private readonly enqueueTask: (template: ScheduleTaskTemplate, idempotencyKey: string) => string,
    private readonly now: () => number = Date.now,
  ) {}

  create(template: ScheduleTaskTemplate, rule: ScheduleRule, requestKey: string): { id: string } {
    const digest = canonicalDigest({ template, rule });
    return this.storage.transaction(() => {
      const existing = this.storage.db
        .prepare('SELECT id, request_digest FROM schedules WHERE request_key = ?')
        .get(requestKey) as { id: string; request_digest: string } | undefined;
      if (existing) {
        if (existing.request_digest !== digest) {
          throw new CoreError(409, 'Idempotency key already used for a different schedule');
        }
        return { id: existing.id };
      }
      const ts = this.now();
      const first = computeNextRunAt(rule, ts);
      if (first === null || first <= ts) {
        throw new CoreError(422, 'First scheduled occurrence must be in the future');
      }
      const id = randomUUID();
      this.storage.db.prepare(`
        INSERT INTO schedules (id, project_id, title, template_json, rule_json, request_key, request_digest, state, next_at, archived_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, NULL, ?)
      `).run(id, template.projectId, template.title, JSON.stringify(template), JSON.stringify(rule), requestKey, digest, first, ts);
      return { id };
    });
  }

  list() {
    const rows = this.storage.db
      .prepare('SELECT * FROM schedules WHERE archived_at IS NULL ORDER BY created_at DESC LIMIT 100')
      .all() as unknown as ScheduleRow[];
    return rows.map((row) => ({
      id: row.id,
      projectId: row.project_id,
      title: row.title,
      state: row.state,
      nextAt: row.next_at,
      template: JSON.parse(row.template_json) as ScheduleTaskTemplate,
      rule: JSON.parse(row.rule_json) as ScheduleRule,
      firings: this.storage.db.prepare(`
        SELECT trigger_key, due_at, recorded_at, task_id, reason
        FROM schedule_firings
        WHERE schedule_id = ?
        ORDER BY recorded_at DESC LIMIT 10
      `).all(row.id),
    }));
  }

  action(id: string, op: 'pause' | 'resume' | 'run', requestKey: string): { id: string; taskId?: string | null; reason?: string | null } {
    return this.storage.transaction(() => {
      const row = this.getActive(id);
      const ts = this.now();
      if (op === 'run') {
        return this.fire(row, `manual:${requestKey}`, ts, ts);
      }
      if (op === 'pause') {
        if (row.state === 'active') {
          this.storage.db.prepare("UPDATE schedules SET state = 'paused', next_at = NULL WHERE id = ?").run(id);
        }
        return { id };
      }
      if (row.state === 'paused') {
        const rule = JSON.parse(row.rule_json) as ScheduleRule;
        const upcoming = computeNextRunAt(rule, ts);
        if (upcoming === null || upcoming <= ts) {
          this.fire(row, `auto:${upcoming ?? ts}`, upcoming ?? ts, ts, 'One-shot time already passed');
          this.storage.db.prepare("UPDATE schedules SET state = 'completed', next_at = NULL WHERE id = ?").run(id);
        } else {
          this.storage.db.prepare("UPDATE schedules SET state = 'active', next_at = ? WHERE id = ?").run(upcoming, id);
        }
      }
      return { id };
    });
  }

  private readLastTickAt(): number | null {
    const row = this.storage.db
      .prepare("SELECT value FROM runtime_state WHERE key = 'scheduler.last_tick_at'")
      .get() as { value: string } | undefined;
    if (!row) return null;
    const parsed = Number(row.value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  private writeLastTickAt(ts: number): void {
    this.storage.db.prepare(`
      INSERT INTO runtime_state (key, value, updated_at) VALUES ('scheduler.last_tick_at', ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(String(ts), ts);
  }

  tick(restarting: boolean): void {
    const ts = this.now();
    const lastTickAt = this.readLastTickAt();
    const due = this.storage.db
      .prepare("SELECT * FROM schedules WHERE archived_at IS NULL AND state = 'active' AND next_at <= ? ORDER BY next_at ASC")
      .all(ts) as unknown as ScheduleRow[];
    for (const row of due) {
      this.storage.transaction(() => {
        const rule = JSON.parse(row.rule_json) as ScheduleRule;
        const dueAt = row.next_at!;
        const overdue = ts - dueAt > GRACE_MS;
        const missedBeforeStop = restarting && lastTickAt !== null && dueAt <= lastTickAt;
        let skipReason: string | undefined;
        if (overdue || missedBeforeStop) {
          skipReason = rule.kind === 'once'
            ? 'Missed one-shot schedule while Core was stopped'
            : 'Missed interval/cron window while Core was stopped';
        }
        this.fire(row, `auto:${dueAt}`, dueAt, ts, skipReason);
        const upcoming = rule.kind === 'once' ? null : computeNextRunAt(rule, ts);
        this.storage.db
          .prepare('UPDATE schedules SET state = ?, next_at = ? WHERE id = ?')
          .run(upcoming === null ? 'completed' : 'active', upcoming, row.id);
      });
    }
    this.writeLastTickAt(ts);
  }

  private getActive(id: string): ScheduleRow {
    const row = this.storage.db
      .prepare('SELECT * FROM schedules WHERE id = ? AND archived_at IS NULL')
      .get(id) as ScheduleRow | undefined;
    if (!row) throw new CoreError(404, `Schedule not found: ${id}`);
    return row;
  }

  private fire(
    row: ScheduleRow,
    triggerKey: string,
    dueAt: number,
    recordedAt: number,
    skipReason?: string,
  ): { id: string; taskId: string | null; reason: string | null } {
    const existing = this.storage.db
      .prepare('SELECT task_id, reason FROM schedule_firings WHERE schedule_id = ? AND trigger_key = ?')
      .get(row.id, triggerKey) as { task_id: string | null; reason: string | null } | undefined;
    if (existing) {
      return { id: row.id, taskId: existing.task_id, reason: existing.reason };
    }

    let reason = skipReason ?? null;
    if (!reason) {
      const overlap = this.storage.db.prepare(`
        SELECT 1 FROM schedule_firings f
        JOIN tasks t ON t.id = f.task_id
        WHERE f.schedule_id = ? AND t.state IN ('queued', 'running', 'waiting_approval')
        LIMIT 1
      `).get(row.id);
      if (overlap) reason = 'Previous firing is still active; skipped';
    }

    let taskId: string | null = null;
    if (!reason) {
      const template = JSON.parse(row.template_json) as ScheduleTaskTemplate;
      try {
        taskId = this.enqueueTask(template, `schedule:${row.id}:${triggerKey}`);
      } catch (error) {
        if (!(error instanceof CoreError)) throw error;
        reason = error.message;
      }
    }

    this.storage.db.prepare(
      'INSERT INTO schedule_firings (schedule_id, trigger_key, due_at, recorded_at, task_id, reason) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(row.id, triggerKey, dueAt, recordedAt, taskId, reason);

    return { id: row.id, taskId, reason };
  }
}
