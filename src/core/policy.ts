import type { AcceptanceKind, TaskRunRow } from '../domain/types.js';
import type { StorageDatabase } from '../storage/database.js';
import { pathsIntersect } from '../workspace/scope-guard.js';

export interface QueuedCandidate extends TaskRunRow {
  row_id: number;
  acceptance_kind: AcceptanceKind;
  scope_paths_json: string | null;
  harness_enabled: number;
  agent_enabled: number | null;
  group_max_slots: number | null;
}

export interface PolicySelectionContext {
  activeGlobalRuns: Map<string, { groupId: string | null }>;
  maxConcurrentRuns: number;
  now: number;
}

export class SchedulingPolicy {
  constructor(private readonly storage: StorageDatabase) {}

  /**
   * Checks whether an additional run can be admitted within the global concurrency budget
   * and (if part of an experiment group) within that group's slot cap (default 1, max 2)
   * so an N-way Fork-Run can never starve ordinary tasks.
   */
  canAdmitSlot(
    activeGlobalRuns: Map<string, { groupId: string | null }>,
    maxConcurrentRuns: number,
    candidateGroupId: string | null,
    groupMaxSlots: number | null,
  ): boolean {
    if (activeGlobalRuns.size >= maxConcurrentRuns) return false;
    if (candidateGroupId) {
      const cap = Math.max(1, Math.min(2, groupMaxSlots ?? 1));
      let activeInGroup = 0;
      for (const entry of activeGlobalRuns.values()) {
        if (entry.groupId === candidateGroupId) activeInGroup += 1;
      }
      if (activeInGroup >= cap) return false;
    }
    return true;
  }

  /**
   * Selects the next runnable candidate respecting:
   * 1) Approved proposal_write approvals ready to apply (priority)
   * 2) Harness & Agent enabled checks
   * 3) Session serialization (including suspended locks!)
   * 4) Experiment group slot quota
   * 5) Proposal-mode path intersection mutual exclusion
   */
  pickNext(ctx: PolicySelectionContext): { kind: 'apply_proposal'; run: TaskRunRow; approvalId: string } | { kind: 'execute'; run: QueuedCandidate } | null {
    if (ctx.activeGlobalRuns.size >= ctx.maxConcurrentRuns) return null;

    // 1. Priority: approved proposal_write ready to apply
    const approved = this.storage.db.prepare(`
      SELECT a.id AS approval_id, r.*
      FROM approvals a
      JOIN task_runs r ON r.id = a.run_id
      WHERE a.kind = 'proposal_write'
        AND a.state = 'approved'
        AND a.expires_at > ?
        AND r.state = 'waiting_approval'
      ORDER BY a.decided_at ASC, a.id ASC
      LIMIT 1
    `).get(ctx.now) as (TaskRunRow & { approval_id: string }) | undefined;
    if (approved) {
      const { approval_id, ...run } = approved;
      return { kind: 'apply_proposal', run, approvalId: approval_id };
    }

    // 2. Keyset-paginated FIFO scan across the ENTIRE queue (never silently starves past batch size)
    const activeProposalScopes = this.storage.db.prepare(`
      SELECT r.project_id, ts.paths_json
      FROM task_runs r
      JOIN tasks t ON t.id = r.task_id
      JOIN task_scope ts ON ts.task_id = t.id
      WHERE t.acceptance_kind = 'byte-review'
        AND r.state IN ('starting', 'running', 'waiting_approval')
    `).all() as Array<{ project_id: string; paths_json: string }>;

    const batchSize = 64;
    const scanStmt = this.storage.db.prepare(`
      SELECT r.rowid AS row_id, r.*, t.acceptance_kind, ts.paths_json AS scope_paths_json,
             h.enabled AS harness_enabled,
             ag.enabled AS agent_enabled,
             eg.max_slots AS group_max_slots
      FROM task_runs r
      JOIN tasks t ON t.id = r.task_id
      LEFT JOIN task_scope ts ON ts.task_id = t.id
      JOIN harnesses h ON h.id = r.harness_id
      JOIN sessions s ON s.id = r.session_id
      LEFT JOIN agents ag ON ag.id = s.agent_id
      LEFT JOIN experiment_groups eg ON eg.id = r.experiment_group_id
      WHERE r.state = 'queued'
        AND h.enabled = 1
        AND COALESCE(ag.enabled, 1) = 1
        AND NOT EXISTS (
          SELECT 1 FROM task_runs a
          WHERE a.session_id = r.session_id AND a.state IN ('starting', 'running', 'waiting_approval')
        )
        AND NOT EXISTS (
          SELECT 1 FROM resource_locks l
          WHERE l.resource_key = ('session:' || r.session_id)
            AND l.state IN ('held', 'suspended')
            AND l.lease_until > ?
        )
        AND (r.created_at > ? OR (r.created_at = ? AND r.rowid > ?))
      ORDER BY r.created_at ASC, r.rowid ASC
      LIMIT ?
    `);

    let cursorCreatedAt = -1;
    let cursorRowId = -1;

    while (true) {
      const batch = scanStmt.all(
        ctx.now,
        cursorCreatedAt,
        cursorCreatedAt,
        cursorRowId,
        batchSize,
      ) as unknown as QueuedCandidate[];

      if (!batch.length) return null;

      for (const candidate of batch) {
        if (!this.canAdmitSlot(ctx.activeGlobalRuns, ctx.maxConcurrentRuns, candidate.experiment_group_id, candidate.group_max_slots)) {
          continue;
        }

        // Proposal-only path intersection mutex
        if (candidate.acceptance_kind === 'byte-review' && candidate.scope_paths_json) {
          const candidatePaths = JSON.parse(candidate.scope_paths_json) as string[];
          let conflict = false;
          for (const active of activeProposalScopes) {
            if (active.project_id !== candidate.project_id) continue;
            const activePaths = JSON.parse(active.paths_json) as string[];
            if (pathsIntersect(candidatePaths, activePaths)) {
              conflict = true;
              break;
            }
          }
          if (conflict) continue;
        }

        return { kind: 'execute', run: candidate };
      }

      if (batch.length < batchSize) return null;
      const last = batch[batch.length - 1]!;
      cursorCreatedAt = last.created_at;
      cursorRowId = last.row_id;
    }
  }
}
