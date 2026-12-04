import type { EffectClass, EvidenceSource, HarnessRevision } from '../domain/types.js';
import { safeWriteTextFile } from '../workspace/scope-guard.js';
import type { ProposedEdit, RuntimeAdapter, RuntimeRunInput, RuntimeRunOutput } from './adapter.js';

export type FakeStep =
  | { op: 'message'; text: string }
  | { op: 'write_file'; path: string; content: string; evidenceSource?: EvidenceSource }
  | { op: 'proposal'; edits: ProposedEdit[]; summary: string }
  | { op: 'tool_approval'; toolName: string; args: unknown; effectClass: EffectClass; onDeny?: 'abort' | 'continue' }
  | { op: 'verification'; command: string; exitCode: number; output: string; evidenceSource: EvidenceSource }
  | { op: 'usage'; tokenIn: number; tokenOut: number; costMicroUsd?: number; source?: 'provider-usage' | 'context-delta' }
  | { op: 'delay'; ms: number }
  | { op: 'fail'; message: string };

export interface FakeScript {
  version?: string;
  nativeSessionId?: string;
  summary?: string;
  steps: FakeStep[];
}

export class FakeDeterministicAdapter implements RuntimeAdapter {
  readonly kind = 'fake' as const;
  private readonly scripts = new Map<string, FakeScript | ((input: RuntimeRunInput) => FakeScript)>();
  private defaultScript: FakeScript = {
    version: 'fake-1.0.0',
    summary: 'Fake run completed',
    steps: [{ op: 'message', text: 'ok' }],
  };

  setDefaultScript(script: FakeScript): void {
    this.defaultScript = script;
  }

  setHarnessScript(harnessId: string, script: FakeScript | ((input: RuntimeRunInput) => FakeScript)): void {
    this.scripts.set(harnessId, script);
  }

  async probeBinaryVersion(revision: HarnessRevision): Promise<string> {
    const entry = this.scripts.get(revision.harnessId);
    if (entry && typeof entry !== 'function' && entry.version) return entry.version;
    return this.defaultScript.version ?? 'fake-1.0.0';
  }

  async run(input: RuntimeRunInput): Promise<RuntimeRunOutput> {
    const raw = this.scripts.get(input.harnessRevision.harnessId);
    const script = typeof raw === 'function' ? raw(input) : (raw ?? this.defaultScript);
    const nativeSessionId = script.nativeSessionId ?? input.nativeSessionId ?? `fake-sess-${input.runId.slice(0, 8)}`;
    input.onEvent({ kind: 'started', nativeSessionId });

    let permSeq = 0;
    let proposedEdits: ProposedEdit[] | undefined;
    let summary = script.summary ?? 'Fake run completed';

    for (let i = 0; i < script.steps.length; i += 1) {
      input.signal.throwIfAborted();
      const step = script.steps[i]!;
      switch (step.op) {
        case 'message':
          input.onEvent({ kind: 'message', textDelta: step.text, evidenceSource: 'agent-claimed' });
          break;
        case 'write_file': {
          const source = step.evidenceSource ?? 'client-executed';
          const callId = `fake-write-${i}`;
          input.onEvent({
            kind: 'tool_call',
            callId,
            toolName: 'fs/write_text_file',
            args: { path: step.path },
            effectClass: 'in-worktree',
            evidenceSource: source,
          });
          input.permissions.assertWriteFence();
          await safeWriteTextFile(input.worktreePath, step.path, step.content);
          input.onEvent({
            kind: 'tool_result',
            callId,
            exitCode: 0,
            outputSummary: `wrote ${step.path}`,
            evidenceSource: source,
          });
          break;
        }
        case 'proposal':
          proposedEdits = step.edits;
          summary = step.summary;
          input.onEvent({ kind: 'proposal', edits: step.edits, summary: step.summary });
          break;
        case 'tool_approval': {
          permSeq += 1;
          const verdict = await input.permissions.requestToolApproval({
            seq: permSeq,
            toolName: step.toolName,
            canonicalArgs: step.args,
            effectClass: step.effectClass,
          });
          if (verdict !== 'allow' && (step.onDeny ?? 'abort') === 'abort') {
            throw new Error(`Tool call denied: ${step.toolName}`);
          }
          break;
        }
        case 'verification':
          input.onEvent({
            kind: 'verification',
            command: step.command,
            exitCode: step.exitCode,
            outputSummary: step.output,
            evidenceSource: step.evidenceSource,
          });
          break;
        case 'usage':
          input.onEvent({
            kind: 'usage',
            tokenIn: step.tokenIn,
            tokenOut: step.tokenOut,
            costMicroUsd: step.costMicroUsd,
            source: step.source ?? 'provider-usage',
          });
          break;
        case 'delay':
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(resolve, step.ms);
            const onAbort = () => {
              clearTimeout(t);
              reject(input.signal.reason instanceof Error ? input.signal.reason : new Error('Aborted'));
            };
            if (input.signal.aborted) onAbort();
            else input.signal.addEventListener('abort', onAbort, { once: true });
          });
          break;
        case 'fail':
          throw new Error(step.message);
      }
    }

    return { summary, nativeSessionId, proposedEdits };
  }
}
