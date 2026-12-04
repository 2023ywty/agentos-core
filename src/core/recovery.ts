import type { EvidenceSource, TaskRunEventRow, TaskRunRow } from '../domain/types.js';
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
    lines.push(`- Last recorded error: ${errors[errors.length - 1]}`);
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
      storage.db.prepare(`
        UPDATE task_runs
        SET state = 'interrupted', ended_at = ?, error = ?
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

    return interruptedIds;
  });
}
