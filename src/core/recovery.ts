import type { EvidenceSource, TaskRunEventRow, TaskRunRow } from '../domain/types.js';
import { sanitizeErrorForAgent } from '../runtime/log-rotator.js';
import type { EventLedger } from '../storage/audit.js';
import type { StorageDatabase } from '../storage/database.js';
import type { ResourceLockManager } from '../storage/locks.js';

export interface CheckpointAnchor {
  seq: number;
  treeSha: string;
  ckptCommitSha: string;
  refName: string;
}

export interface DeterministicRunSummary {
  runId: string;
  modifiedFiles: string[];
  commands: Array<{ command: string; exitCode: number | null; evidenceSource: EvidenceSource }>;
  latestCheckpoint: CheckpointAnchor | null;
  pendingApprovals: Array<{ id: string; kind: string; seq: number }>;
  errors: string[];
  continuationPrompt: string;
}

/**
 * Deterministically reconstructs progress from persisted `task_run_events` and `approvals`.
 * Never relies on LLM self-report for state transitions.
 */
export function buildDeterministicRunSummary(
  storage: StorageDatabase,
  runId: string,
): DeterministicRunSummary {
  const events = storage.db
    .prepare('SELECT * FROM task_run_events WHERE run_id = ? ORDER BY seq ASC')
    .all(runId) as unknown as TaskRunEventRow[];

  const modifiedSet = new Set<string>();
  const commands: DeterministicRunSummary['commands'] = [];
  const callMap = new Map<string, { command: string; evidenceSource: EvidenceSource }>();
  const errors: string[] = [];
  let latestCheckpoint: CheckpointAnchor | null = null;

  for (const ev of events) {
    const payload = ev.payload_json ? (JSON.parse(ev.payload_json) as Record<string, unknown>) : {};
    if (ev.kind === 'tool_call') {
      const toolName = String(payload.toolName ?? '');
      const args = (payload.args ?? {}) as Record<string, unknown>;
      if (toolName === 'fs/write_text_file' && typeof args.path === 'string') {
        modifiedSet.add(args.path);
      }
      if ((toolName === 'terminal/create' || /command|shell|bash|exec/i.test(toolName)) && typeof payload.callId === 'string') {
        const cmd = typeof args.command === 'string'
          ? [args.command, ...(Array.isArray(args.args) ? args.args.map(String) : [])].join(' ').trim()
          : JSON.stringify(args).slice(0, 160);
        callMap.set(payload.callId, { command: cmd, evidenceSource: ev.evidence_source });
      }
    } else if (ev.kind === 'tool_result') {
      const callId = typeof payload.callId === 'string' ? payload.callId : '';
      const entry = callMap.get(callId);
      if (entry) {
        commands.push({
          command: entry.command,
          exitCode: typeof payload.exitCode === 'number' ? payload.exitCode : null,
          evidenceSource: ev.evidence_source,
        });
        callMap.delete(callId);
      }
    } else if (ev.kind === 'verification') {
      commands.push({
        command: String(payload.command ?? 'verification'),
        exitCode: typeof payload.exitCode === 'number' ? payload.exitCode : null,
        evidenceSource: ev.evidence_source,
      });
    } else if (ev.kind === 'checkpoint' && ev.tree_sha) {
      latestCheckpoint = {
        seq: ev.seq,
        treeSha: ev.tree_sha,
        ckptCommitSha: String(payload.ckptCommitSha ?? ''),
        refName: String(payload.refName ?? ''),
      };
    } else if (ev.kind === 'error') {
      errors.push(String(payload.message ?? 'unknown error'));
    }
  }

  for (const unfinished of callMap.values()) {
    commands.push({
      command: unfinished.command,
      exitCode: null,
      evidenceSource: unfinished.evidenceSource,
    });
  }

  const pendingApprovals = storage.db
    .prepare("SELECT id, kind, seq FROM approvals WHERE run_id = ? AND state IN ('pending', 'interrupted') ORDER BY seq ASC")
    .all(runId) as Array<{ id: string; kind: string; seq: number }>;

  const modifiedFiles = [...modifiedSet].sort();
  const lines: string[] = [
    `# Deterministic Continuation Summary (from interrupted run ${runId})`,
    latestCheckpoint
      ? `- Restored checkpoint: ${latestCheckpoint.refName} (tree ${latestCheckpoint.treeSha.slice(0, 12)})`
      : '- No prior checkpoint recorded; starting from base worktree.',
    `- Modified files recorded: ${modifiedFiles.length ? modifiedFiles.join(', ') : '(none recorded)'}`,
    `- Commands executed: ${
      commands.length
        ? commands.map((c) => `${c.command} [exit=${c.exitCode ?? 'unfinished'}, source=${c.evidenceSource}]`).join('; ')
        : '(none)'
    }`,
  ];
  if (pendingApprovals.length) {
    lines.push(
      `- Unresolved approvals at interruption: ${pendingApprovals.map((a) => `${a.kind}#${a.seq}`).join(', ')}`,
    );
  }
  if (errors.length) {
    lines.push(`- Last recorded error: ${sanitizeErrorForAgent(errors[errors.length - 1]!, 320)}`);
  }
  lines.push('- Continue from the restored worktree state without redoing completed edits.');

  return {
    runId,
    modifiedFiles,
    commands,
    latestCheckpoint,
    pendingApprovals,
    errors,
    continuationPrompt: lines.join('\n'),
  };
}

/**
 * Reconciles orphaned in-flight runs after an unclean Core restart:
 * marks them interrupted, releases stale locks into 'free', and marks in-flight tool_call
 * approvals interrupted while preserving checkpoints so L1/L2 continuation can resume cleanly.
 */
export function reconcileOnBoot(
  storage: StorageDatabase,
  locks: ResourceLockManager,
  events: EventLedger,
  now: () => number = Date.now,
): string[] {
  return storage.transaction(() => {
    const orphans = storage.db.prepare(`
      SELECT * FROM task_runs
      WHERE state IN ('starting', 'running')
         OR (state = 'waiting_approval' AND EXISTS (
              SELECT 1 FROM approvals a WHERE a.run_id = task_runs.id AND a.kind = 'tool_call' AND a.state = 'pending'
            ))
    `).all() as unknown as TaskRunRow[];

    const interruptedIds: string[] = [];
    const ts = now();

    for (const run of orphans) {
      // Never backfill `duration_ms` with restart wall time (downtime must not pollute latency metrics).
      storage.db.prepare(`
        UPDATE task_runs
        SET state = 'interrupted', interrupted = 1, ended_at = ?, duration_ms = NULL, error = ?
        WHERE id = ?
      `).run(ts, 'Core restarted while run was in-flight; ready for L1/L2 continuation.', run.id);

      storage.db.prepare(`
        UPDATE approvals
        SET state = 'interrupted'
        WHERE run_id = ? AND state IN ('consuming', 'pending') AND kind = 'tool_call'
      `).run(run.id);

      storage.db.prepare(`
        UPDATE approvals
        SET state = 'interrupted'
        WHERE run_id = ? AND state = 'consuming'
      `).run(run.id);

      storage.db.prepare(`
        UPDATE tasks
        SET state = 'blocked', version = version + 1
        WHERE id = ?
      `).run(run.task_id);

      locks.releaseAllForRun(run.id);

      events.emit({
        type: 'run.interrupted',
        projectId: run.project_id,
        taskId: run.task_id,
        runId: run.id,
        payload: { reason: 'boot_reconcile' },
      });

      interruptedIds.push(run.id);
    }

    // Reconcile Eval Bench state after unclean restart:
    // 1. Release all orphaned in-flight grading claims (no in-memory grader survived restart).
    storage.db.prepare(`
      UPDATE eval_batch_items
      SET grading_claimed_at = NULL
      WHERE grade_state = 'pending' AND grading_claimed_at IS NOT NULL
    `).run();

    // 2. Finalize any `running` eval batch whose runs were all cancelled or that has zero pending items left.
    const runningBatches = storage.db
      .prepare("SELECT id, project_id, suite_id FROM eval_batches WHERE state = 'running'")
      .all() as Array<{ id: string; project_id: string; suite_id: string }>;
    for (const b of runningBatches) {
      const pendingItems = storage.db.prepare(`
        SELECT i.id, r.state AS run_state
        FROM eval_batch_items i
        JOIN task_runs r ON r.id = i.run_id
        WHERE i.batch_id = ? AND i.grade_state = 'pending'
      `).all(b.id) as Array<{ id: string; run_state: string }>;

      if (pendingItems.length === 0) {
        const hasGradedPassOrFail = Boolean(storage.db.prepare(
          "SELECT 1 FROM eval_batch_items WHERE batch_id = ? AND grade_state IN ('passed', 'failed') LIMIT 1",
        ).get(b.id));
        const finalState = hasGradedPassOrFail ? 'completed' : 'cancelled';
        storage.db.prepare(
          "UPDATE eval_batches SET state = ?, completed_at = ? WHERE id = ? AND state = 'running'",
        ).run(finalState, ts, b.id);
        continue;
      }

      if (pendingItems.every((i) => i.run_state === 'cancelled')) {
        for (const item of pendingItems) {
          storage.db.prepare(`
            UPDATE eval_batch_items
            SET grade_state = 'error', passed_checks = 0, grade_json = ?, graded_at = ?, grading_claimed_at = NULL
            WHERE id = ? AND grade_state = 'pending'
          `).run(JSON.stringify({ error: 'Run cancelled (reconciled on boot)', checks: [] }), ts, item.id);
        }
        storage.db.prepare(
          "UPDATE eval_batches SET state = 'cancelled', completed_at = ? WHERE id = ? AND state = 'running'",
        ).run(ts, b.id);
        events.emit({
          type: 'eval.batch_cancelled',
          projectId: b.project_id,
          payload: { batchId: b.id, suiteId: b.suite_id, stoppedRuns: 0, decidedBy: 'boot_reconcile' },
        });
      }
    }

    // Reconcile orphaned Goal Reduce passes after unclean Core restart (v1.2-a):
    // mark dangling `running` merge attempts failed and move `reducing` goals to `conflict_escalated`
    // so owners can trigger a clean manual re-merge without getting stuck permanently in `reducing`.
    const runningAttempts = storage.db
      .prepare("SELECT id, detail FROM goal_merge_attempts WHERE state = 'running'")
      .all() as Array<{ id: string; detail: string | null }>;
    for (const att of runningAttempts) {
      let nextDetail: Record<string, unknown> = {
        phase: 'boot_reconcile',
        message: 'Core restarted during reduce; safe to re-run reduce.',
      };
      if (att.detail) {
        try {
          const parsed = JSON.parse(att.detail) as Record<string, unknown>;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            nextDetail = { ...parsed, phase: 'boot_reconcile', message: 'Core restarted during reduce; safe to re-run reduce.' };
          }
        } catch {
          // ignore non-JSON detail
        }
      }
      storage.db.prepare(
        "UPDATE goal_merge_attempts SET state = 'failed', interrupted = 1, ended_at = ?, duration_ms = NULL, detail = ? WHERE id = ? AND state = 'running'",
      ).run(ts, JSON.stringify(nextDetail), att.id);
    }

    const reducingGoals = storage.db
      .prepare("SELECT id, project_id FROM goals WHERE state = 'reducing'")
      .all() as Array<{ id: string; project_id: string }>;
    for (const g of reducingGoals) {
      const msg = 'Core restarted during reduce; click Re-merge to retry.';
      storage.db.prepare(`
        UPDATE goals
        SET state = 'conflict_escalated', error = ?, verdict = 'red', ended_at = ?, version = version + 1
        WHERE id = ? AND state = 'reducing'
      `).run(msg, ts, g.id);
      events.emit({
        type: 'goal.conflict_escalated',
        projectId: g.project_id,
        payload: { goalId: g.id, reason: 'boot_reconcile', conflictFiles: [], message: msg },
      });
    }

    return interruptedIds;
  });
}
