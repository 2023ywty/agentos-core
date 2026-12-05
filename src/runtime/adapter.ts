import { isAbsolute } from 'node:path';
import { CoreError, type DenialReason } from '../domain/errors.js';
import type {
  AcceptanceKind,
  AdapterKind,
  EffectClass,
  EvidenceSource,
  HarnessRevision,
  MeasuredCapabilities,
} from '../domain/types.js';
import { isPathWithin } from '../workspace/git-ledger.js';

export interface ProposedEdit {
  path: string;
  content: string;
}

export type RuntimeStreamEvent =
  | { kind: 'started'; nativeSessionId?: string }
  | { kind: 'message'; textDelta: string; evidenceSource?: EvidenceSource }
  | {
      kind: 'tool_call';
      callId: string;
      toolName: string;
      args: unknown;
      effectClass: EffectClass;
      evidenceSource: EvidenceSource;
      withinScope?: boolean;
    }
  | {
      kind: 'tool_result';
      callId: string;
      exitCode?: number;
      outputSummary: string;
      evidenceSource: EvidenceSource;
    }
  | { kind: 'verification'; command: string; exitCode: number; outputSummary: string; evidenceSource: EvidenceSource }
  | { kind: 'usage'; tokenIn: number; tokenOut: number; costMicroUsd?: number; source: 'provider-usage' | 'context-delta' }
  | { kind: 'proposal'; edits: ProposedEdit[]; summary: string }
  | {
      kind: 'policy_violation';
      operation: string;
      denial: DenialReason;
      toolName: string;
      callId?: string;
      message: string;
    };

export interface PermissionBridge {
  requestToolApproval(input: {
    seq: number;
    toolName: string;
    canonicalArgs: unknown;
    effectClass: EffectClass;
  }): Promise<'allow' | 'deny'>;
  assertWriteFence(): void;
}

export interface RuntimeRunInput {
  runId: string;
  worktreePath: string;
  acceptanceKind: AcceptanceKind;
  instruction: string;
  agentInstructions: string;
  skills: { name: string; content: string }[];
  allowedPaths: string[];
  nativeSessionId: string | null;
  resumeMode: 'fresh' | 'session_load' | 'session_resume';
  harnessRevision: HarnessRevision;
  capabilities: MeasuredCapabilities;
  permissions: PermissionBridge;
  onEvent: (event: RuntimeStreamEvent) => void;
  signal: AbortSignal;
}

export interface RuntimeRunOutput {
  summary: string;
  nativeSessionId: string | null;
  proposedEdits?: ProposedEdit[];
}

export interface RuntimeAdapter {
  readonly kind: AdapterKind;
  probeBinaryVersion(revision: HarnessRevision): Promise<string>;
  run(input: RuntimeRunInput): Promise<RuntimeRunOutput>;
}

export class RuntimeAdapterRegistry {
  private readonly adapters = new Map<AdapterKind, RuntimeAdapter>();

  register(adapter: RuntimeAdapter): void {
    this.adapters.set(adapter.kind, adapter);
  }

  get(kind: AdapterKind): RuntimeAdapter {
    const found = this.adapters.get(kind);
    if (!found) {
      throw new CoreError(422, `No RuntimeAdapter registered for kind: ${kind}`, 'harness_scope');
    }
    return found;
  }

  listKinds(): AdapterKind[] {
    return [...this.adapters.keys()];
  }
}

const EXTERNAL_COMMAND_PATTERNS = [
  /\bgit\s+(push|remote|fetch|pull|clone|submodule)\b/i,
  /\b(npm|pnpm|yarn)\s+(publish|login|adduser|whoami)\b/i,
  /\b(curl|wget|ssh|scp|rsync|nc|ncat|telnet|ftp|sftp)\b/i,
  /\b(Invoke-WebRequest|Invoke-RestMethod|Start-BitsTransfer)\b/i,
  /\bdocker\s+(push|login|run)\b/i,
  /\b(gh|glab)\s+(pr|issue|release|api)\b/i,
  /\b(rm\s+-rf\s+\/|Remove-Item\s+.*-Recurse\s+.*[A-Za-z]:\\)/i,
];

const EXTERNAL_TOOL_NAMES = new Set([
  'web_search',
  'fetch',
  'http_request',
  'send_message',
  'git_push',
  'publish',
  'deploy',
]);

/**
 * Classifies a tool invocation by whether its side effects can escape the isolated worktree.
 * Conservative fail-closed heuristic: unknown network/external actions map to 'external-effect'.
 */
export function classifyEffectClass(
  toolName: string,
  args: unknown,
  worktreePath: string,
): EffectClass {
  const lowerName = toolName.toLowerCase();
  if (EXTERNAL_TOOL_NAMES.has(lowerName) || /(web|http|fetch|push|publish|send|mail|slack|feishu)/i.test(lowerName)) {
    return 'external-effect';
  }

  const serialized = typeof args === 'string' ? args : JSON.stringify(args ?? {});
  if (args && typeof args === 'object' && (args as { sandbox_permissions?: unknown }).sandbox_permissions === 'danger-full-access') {
    return 'external-effect';
  }
  if (/(command|cmd|shell|bash|pwsh|exec|terminal)/i.test(lowerName)) {
    if (EXTERNAL_COMMAND_PATTERNS.some((re) => re.test(serialized))) {
      return 'external-effect';
    }
  }

  if (args && typeof args === 'object') {
    const candidatePath =
      (args as { path?: unknown; file_path?: unknown; cwd?: unknown }).path ??
      (args as { file_path?: unknown }).file_path ??
      (args as { cwd?: unknown }).cwd;
    if (typeof candidatePath === 'string' && isAbsolute(candidatePath)) {
      if (!isPathWithin(worktreePath, candidatePath)) {
        return 'external-effect';
      }
    }
  }

  return 'in-worktree';
}
