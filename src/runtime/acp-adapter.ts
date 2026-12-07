import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, posix, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { CoreError } from '../domain/errors.js';
import { normalizePathForKey } from '../domain/resource-key.js';
import type { HarnessRevision } from '../domain/types.js';
import { resolveHarnessContainerSpec } from '../sandbox/index.js';
import { isPathWithin } from '../workspace/git-ledger.js';
import { checkPathScope, safeWriteTextFile } from '../workspace/scope-guard.js';
import {
  classifyEffectClass,
  createTimeoutError,
  type ProposedEdit,
  type RuntimeAdapter,
  type RuntimeRunInput,
  type RuntimeRunOutput,
} from './adapter.js';
import {
  buildChildEnv,
  killProcessTree,
  probeCommandVersion,
  spawnSupervised,
} from './process-supervisor.js';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number | string;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcNotification {
  jsonrpc: '2.0';
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number | string;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface ManagedTerminal {
  id: string;
  command: string;
  output: string;
  truncated: boolean;
  exitCode: number | null;
  exited: Promise<number>;
  kill: () => Promise<void>;
}

const DEFAULT_TIMEOUT_MS = 30 * 60_000;
const DEFAULT_IDLE_TIMEOUT_MS = 3 * 60_000;
const MAX_PARTIAL_SUMMARY_CHARS = 32_000;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_TERMINAL_OUTPUT_CHARS = 256 * 1024;

function toRelativeWorktreePath(worktreePath: string, rawPath: string, posixRoot?: string): string {
  if (posixRoot) {
    const normRoot = posix.normalize(posixRoot).replace(/\/+$/, '') || '/';
    const cleaned = rawPath.replace(/\\/g, '/');
    const abs = cleaned.startsWith('/') ? posix.normalize(cleaned) : posix.normalize(posix.join(normRoot, cleaned));
    if (abs !== normRoot && !abs.startsWith(`${normRoot}/`)) {
      throw new CoreError(422, `Path escapes container workspace boundary: ${rawPath}`, 'file_scope');
    }
    return abs === normRoot ? '' : abs.slice(normRoot.length + 1);
  }
  const normRoot = normalizePathForKey(worktreePath);
  const abs = isAbsolute(rawPath) ? resolve(rawPath) : resolve(worktreePath, rawPath);
  const normAbs = normalizePathForKey(abs);
  if (normAbs !== normRoot && !normAbs.startsWith(normRoot + '/')) {
    if (!isPathWithin(worktreePath, abs)) {
      throw new CoreError(422, `Path escapes worktree boundary: ${rawPath}`, 'file_scope');
    }
  }
  const rel = normAbs === normRoot
    ? ''
    : normAbs.startsWith(normRoot + '/')
      ? normAbs.slice(normRoot.length + 1)
      : relative(worktreePath, abs).replace(/\\/g, '/');
  return rel;
}

export function matchAcpConfigOptionValue(
  configOptions: unknown[],
  configId: string,
  wantedValue: string,
): string | null {
  const target = (
    configOptions.find((opt) => opt && typeof opt === 'object' && (opt as { id?: string }).id === configId)
    ?? configOptions.find((opt) => opt && typeof opt === 'object' && (opt as { category?: string }).category === configId)
  ) as { options?: unknown[] } | undefined;
  if (!target || !Array.isArray(target.options)) return null;

  const flat: Array<{ value: string; name?: string }> = [];
  for (const item of target.options) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as { value?: string; name?: string; options?: unknown[] };
    if (typeof obj.value === 'string') {
      flat.push({ value: obj.value, name: obj.name });
    } else if (Array.isArray(obj.options)) {
      for (const child of obj.options) {
        if (child && typeof child === 'object' && typeof (child as { value?: string }).value === 'string') {
          flat.push({ value: (child as { value: string }).value, name: (child as { name?: string }).name });
        }
      }
    }
  }
  const exact = flat.find((o) => o.value === wantedValue || o.name === wantedValue);
  if (exact) return exact.value;
  const lower = wantedValue.toLowerCase();
  const ci = flat.find((o) => o.value.toLowerCase() === lower || o.name?.toLowerCase() === lower);
  if (ci) return ci.value;
  const suffix = flat.find((o) => o.value.includes(`"${wantedValue}"`) || o.value.endsWith(`/${wantedValue}`));
  return suffix?.value ?? null;
}

export function matchAcpModelOptionValue(configOptions: unknown[], wantedModel: string): string | null {
  return matchAcpConfigOptionValue(configOptions, 'model', wantedModel);
}

export async function applyAcpSessionConfigOptions(
  initialConfigOptions: unknown[],
  wantedModel: string | undefined,
  extraOptions: Record<string, string> | undefined,
  setConfig: (configId: string, value: string) => Promise<{ configOptions?: unknown[] } | unknown>,
): Promise<unknown[]> {
  let current = initialConfigOptions;
  const ordered: Array<[string, string]> = [];
  if (wantedModel?.trim()) ordered.push(['model', wantedModel.trim()]);
  if (extraOptions && typeof extraOptions === 'object') {
    for (const [key, rawVal] of Object.entries(extraOptions)) {
      const k = key.trim();
      if (!k || (k === 'model' && wantedModel?.trim()) || typeof rawVal !== 'string' || !rawVal.trim()) continue;
      ordered.push([k, rawVal.trim()]);
    }
  }
  for (const [configId, wanted] of ordered) {
    const optObj = (
      current.find((opt) => opt && typeof opt === 'object' && (opt as { id?: string }).id === configId)
      ?? current.find((opt) => opt && typeof opt === 'object' && (opt as { category?: string }).category === configId)
    ) as { id?: string } | undefined;
    const matched = matchAcpConfigOptionValue(current, configId, wanted);
    if (!matched) continue;
    const res = await setConfig(optObj?.id ?? configId, matched).catch(() => null);
    if (res && typeof res === 'object' && Array.isArray((res as { configOptions?: unknown[] }).configOptions)) {
      current = (res as { configOptions: unknown[] }).configOptions;
    }
  }
  return current;
}

function buildComposedPrompt(input: RuntimeRunInput): string {
  const sections: string[] = [];
  if (input.agentInstructions.trim()) {
    sections.push(`# Agent Instructions\n${input.agentInstructions.trim()}`);
  }
  if (input.skills.length) {
    const skillText = input.skills
      .map((s) => `## Skill: ${s.name}\n${s.content.trim()}`)
      .join('\n\n');
    sections.push(`# Bound Skills\n${skillText}`);
  }
  if (input.allowedPaths.length) {
    const label = input.acceptanceKind === 'byte-review'
      ? 'Strictly Permitted Files (Hard Allowlist)'
      : 'Suggested Scope Paths (Advisory)';
    sections.push(`# ${label}\n${input.allowedPaths.map((p) => `- ${p}`).join('\n')}`);
  }
  sections.push(`# Task\n${input.instruction}`);
  return sections.join('\n\n');
}

export class AcpAdapter implements RuntimeAdapter {
  readonly kind = 'acp' as const;

  async probeBinaryVersion(revision: HarnessRevision): Promise<string> {
    const env = buildChildEnv(revision.envRefs);
    return probeCommandVersion(revision.binOrUrl, env);
  }

  async run(input: RuntimeRunInput): Promise<RuntimeRunOutput> {
    input.signal.throwIfAborted();
    if (
      input.acceptanceKind === 'byte-review' &&
      (!input.capabilities.measured || !input.capabilities.fsDelegate || input.capabilities.directDiskWriteBypass)
    ) {
      throw new CoreError(
        409,
        `ACP capability gate blocked byte-review on ${input.harnessRevision.harnessId}@${input.capabilities.versionId} (${input.capabilities.env}): requires measured=1, fs_delegate=1, and direct_disk_write_bypass=0.`,
        !input.capabilities.measured ? 'capability_unmeasured' : 'capability_gate_blocked',
      );
    }
    const lease = input.sandboxLease;
    const isT1 = lease?.tier === 'T1-container';
    const effectiveCwd = isT1 ? lease.workspacePath : input.worktreePath;
    const posixRoot = isT1 ? lease.workspacePath : undefined;
    const effectOpts = posixRoot ? { posixRoot } : undefined;
    const env = buildChildEnv(input.harnessRevision.envRefs);
    env.CODEBUDDY_SKIP_GIT_BASH_CHECK = '1';
    const rawTimeout = input.harnessRevision.policy.timeoutMs;
    const timeoutMs = rawTimeout === 0 ? 0 : (rawTimeout ?? DEFAULT_TIMEOUT_MS);
    const rawIdle = input.harnessRevision.policy.idleTimeoutMs;
    const idleTimeoutMs = rawIdle === 0
      ? 0
      : (rawIdle ?? (timeoutMs > 0 ? Math.min(DEFAULT_IDLE_TIMEOUT_MS, timeoutMs) : DEFAULT_IDLE_TIMEOUT_MS));
    const maxBytes = input.harnessRevision.policy.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const child = isT1
      ? (() => {
          const spec = resolveHarnessContainerSpec(input.harnessRevision);
          return lease.spawnProcess(spec.command, spec.args, {
            envRefs: input.harnessRevision.envRefs,
            extraEnv: { CODEBUDDY_SKIP_GIT_BASH_CHECK: '1' },
            cwd: effectiveCwd,
          });
        })()
      : spawnSupervised(input.harnessRevision.binOrUrl, input.harnessRevision.args, {
          cwd: input.worktreePath,
          env,
        });

    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
    const terminals = new Map<string, ManagedTerminal>();
    const proposalBuffer = new Map<string, string>();
    const knownToolCalls = new Map<string, { toolName: string; rawInput: unknown }>();
    const permissionRequestedToolCallIds = new Set<string>();
    const unrequestedExternalToolCalls = new Map<string, { toolName: string; rawInput: unknown }>();
    const textChunks: string[] = [];
    let lastContextUsed = 0;
    let nextId = 1;
    let permSeq = 0;
    let totalBytes = 0;
    let nativeSessionId: string | null = input.nativeSessionId;
    let closed = false;

    const sendRaw = (frame: JsonRpcRequest | JsonRpcNotification | JsonRpcResponse): void => {
      if (closed || !child.stdin || child.stdin.destroyed) return;
      child.stdin.write(JSON.stringify(frame) + '\n', 'utf8');
    };

    const call = <T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> => {
      return new Promise<T>((resolveCall, rejectCall) => {
        if (closed) {
          rejectCall(new Error(`ACP process already closed before calling ${method}`));
          return;
        }
        const id = nextId++;
        pending.set(id, {
          resolve: (val) => resolveCall(val as T),
          reject: rejectCall,
        });
        sendRaw({ jsonrpc: '2.0', id, method, params });
      });
    };

    const cleanupTerminals = async (): Promise<void> => {
      await Promise.allSettled([...terminals.values()].map((t) => t.kill()));
      terminals.clear();
    };

    const attachPartialSummary = (reason: Error): Error => {
      const partial = textChunks.join('').trim();
      if (partial) {
        (reason as Error & { partialSummary?: string }).partialSummary = partial.slice(0, MAX_PARTIAL_SUMMARY_CHARS);
      }
      return reason;
    };

    const failAll = (reason: Error): void => {
      const enriched = attachPartialSummary(reason);
      for (const { reject } of pending.values()) reject(enriched);
      pending.clear();
    };

    let idleTimer: NodeJS.Timeout | undefined;
    let awaitingHumanApproval = 0;

    const pauseIdleTimer = (): void => {
      if (idleTimer) {
        clearTimeout(idleTimer);
        idleTimer = undefined;
      }
    };

    const resetIdleTimer = (): void => {
      pauseIdleTimer();
      if (closed || awaitingHumanApproval > 0 || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return;
      idleTimer = setTimeout(() => {
        void cleanupTerminals();
        void killProcessTree(child);
        failAll(createTimeoutError('idle', `ACP execution idle timed out after ${idleTimeoutMs}ms without activity`));
      }, idleTimeoutMs);
      idleTimer.unref();
    };

    const requestApprovalWithIdlePause = async (req: {
      seq: number;
      toolName: string;
      canonicalArgs: unknown;
      effectClass: 'in-worktree' | 'external-effect';
    }): Promise<'allow' | 'deny'> => {
      awaitingHumanApproval += 1;
      pauseIdleTimer();
      try {
        return await input.permissions.requestToolApproval(req);
      } finally {
        awaitingHumanApproval = Math.max(0, awaitingHumanApproval - 1);
        resetIdleTimer();
      }
    };

    const recordAutonomousExternalEffect = (toolCallId: string, toolName: string): void => {
      const extPolicy = input.harnessRevision.policy.externalEffectDefault ?? 'deny';
      const msg = `Autonomous external-effect tool call "${toolName}" bypassed session/request_permission (externalEffectDefault=${extPolicy})`;
      input.onEvent({
        kind: 'policy_violation',
        operation: 'tool_call',
        denial: 'external_effect_denied',
        toolName,
        callId: toolCallId,
        message: msg,
      });
      if (extPolicy === 'deny') {
        if (nativeSessionId) {
          sendRaw({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: nativeSessionId } });
        }
        void cleanupTerminals();
        void killProcessTree(child);
        failAll(new CoreError(403, msg, 'external_effect_denied'));
      }
    };

    const abortHandler = (): void => {
      if (nativeSessionId) {
        sendRaw({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: nativeSessionId } });
      }
      void cleanupTerminals();
      void killProcessTree(child);
      failAll(input.signal.reason instanceof Error ? input.signal.reason : new Error('Run aborted'));
    };
    input.signal.addEventListener('abort', abortHandler, { once: true });

    const timeoutTimer = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
          void cleanupTerminals();
          void killProcessTree(child);
          failAll(createTimeoutError('wall', `ACP execution timed out after ${timeoutMs}ms (total wall-clock ceiling)`));
        }, timeoutMs)
      : undefined;
    timeoutTimer?.unref();
    resetIdleTimer();

    const handleServerRequest = async (req: JsonRpcRequest): Promise<void> => {
      const params = req.params ?? {};
      try {
        switch (req.method) {
          case 'session/request_permission': {
            permSeq += 1;
            const toolCall = (params.toolCall ?? {}) as Record<string, unknown>;
            const toolCallId = typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : '';
            if (toolCallId) {
              permissionRequestedToolCallIds.add(toolCallId);
              unrequestedExternalToolCalls.delete(toolCallId);
            }
            const cached = toolCallId ? knownToolCalls.get(toolCallId) : undefined;
            const toolName = String(toolCall.title ?? cached?.toolName ?? toolCall.kind ?? toolCall.name ?? 'tool_call');
            const toolArgs = toolCall.rawInput ?? toolCall.arguments ?? cached?.rawInput ?? params;
            const effectClass = classifyEffectClass(toolName, toolArgs, input.worktreePath, effectOpts);
            const options = Array.isArray(params.options)
              ? (params.options as Array<{ optionId?: string; kind?: string }>)
              : [];

            let decision: 'allow' | 'deny';
            if (
              effectClass === 'in-worktree' &&
              input.harnessRevision.policy.autoApproveInWorktree === true
            ) {
              decision = 'allow';
            } else if (
              effectClass === 'external-effect' &&
              (input.harnessRevision.policy.externalEffectDefault ?? 'deny') === 'deny'
            ) {
              decision = 'deny';
              input.onEvent({
                kind: 'policy_violation',
                operation: 'request_permission',
                denial: 'external_effect_denied',
                toolName,
                callId: toolCallId || undefined,
                message: `Denied external-effect tool "${toolName}" per externalEffectDefault=deny`,
              });
            } else {
              decision = await requestApprovalWithIdlePause({
                seq: permSeq,
                toolName,
                canonicalArgs: toolArgs,
                effectClass,
              });
            }

            if (decision === 'allow') {
              // Strictly prefer allow_once over allow_always so one approval never silently broadens scope!
              const allowOpt =
                options.find((o) => o.kind === 'allow_once') ??
                options.find((o) => o.kind?.startsWith('allow')) ??
                options[0];
              sendRaw({
                jsonrpc: '2.0',
                id: req.id,
                result: {
                  outcome: allowOpt?.optionId
                    ? { outcome: 'selected', optionId: allowOpt.optionId }
                    : { outcome: 'selected', optionId: 'allow_once' },
                },
              });
            } else {
              const rejectOpt =
                options.find((o) => o.kind === 'reject_once') ??
                options.find((o) => o.kind?.startsWith('reject'));
              sendRaw({
                jsonrpc: '2.0',
                id: req.id,
                result: {
                  outcome: rejectOpt?.optionId
                    ? { outcome: 'selected', optionId: rejectOpt.optionId }
                    : { outcome: 'cancelled' },
                },
              });
            }
            return;
          }

          case 'fs/read_text_file': {
            const rawPath = String(params.path ?? '');
            const rel = toRelativeWorktreePath(input.worktreePath, rawPath, posixRoot);
            const callId = `fs-read-${req.id}`;
            input.onEvent({
              kind: 'tool_call',
              callId,
              toolName: 'fs/read_text_file',
              args: { path: rel },
              effectClass: 'in-worktree',
              evidenceSource: 'client-executed',
            });
            const content = isT1
              ? await lease.readFile(rel)
              : await readFile(resolve(input.worktreePath, rel), 'utf8');
            input.onEvent({
              kind: 'tool_result',
              callId,
              exitCode: 0,
              outputSummary: `read ${Buffer.byteLength(content, 'utf8')} bytes from ${rel}`,
              evidenceSource: 'client-executed',
            });
            sendRaw({ jsonrpc: '2.0', id: req.id, result: { content } });
            return;
          }

          case 'fs/write_text_file': {
            const rawPath = String(params.path ?? '');
            const content = String(params.content ?? '');
            const rel = toRelativeWorktreePath(input.worktreePath, rawPath, posixRoot);
            const scopeCheck = checkPathScope(rel, input.allowedPaths, input.acceptanceKind);
            const callId = `fs-write-${req.id}`;
            input.onEvent({
              kind: 'tool_call',
              callId,
              toolName: 'fs/write_text_file',
              args: { path: scopeCheck.normalized, bytes: Buffer.byteLength(content, 'utf8') },
              effectClass: 'in-worktree',
              evidenceSource: 'client-executed',
              withinScope: scopeCheck.withinScope,
            });
            input.permissions.assertWriteFence();
            if (input.acceptanceKind === 'byte-review') {
              // Proposal mode: intercept write as proposal without mutating disk before approval
              proposalBuffer.set(scopeCheck.normalized, content);
              input.onEvent({
                kind: 'tool_result',
                callId,
                exitCode: 0,
                outputSummary: `buffered proposal edit for ${scopeCheck.normalized}`,
                evidenceSource: 'client-executed',
              });
              sendRaw({ jsonrpc: '2.0', id: req.id, result: {} });
              return;
            }
            if (isT1) {
              await lease.writeFile(scopeCheck.normalized, content);
            } else {
              await safeWriteTextFile(input.worktreePath, scopeCheck.normalized, content);
            }
            input.onEvent({
              kind: 'tool_result',
              callId,
              exitCode: 0,
              outputSummary: `wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${scopeCheck.normalized}`,
              evidenceSource: 'client-executed',
            });
            sendRaw({ jsonrpc: '2.0', id: req.id, result: {} });
            return;
          }

          case 'terminal/create': {
            const command = String(params.command ?? '');
            const cmdArgs = Array.isArray(params.args) ? params.args.map(String) : [];
            const fullCmd = [command, ...cmdArgs].join(' ').trim();
            const effectClass = classifyEffectClass('terminal/create', fullCmd, input.worktreePath, effectOpts);
            const callId = `term-${req.id}`;
            input.onEvent({
              kind: 'tool_call',
              callId,
              toolName: 'terminal/create',
              args: { command, args: cmdArgs },
              effectClass,
              evidenceSource: 'client-executed',
            });
            if (effectClass === 'external-effect') {
              const policyDefault = input.harnessRevision.policy.externalEffectDefault ?? 'deny';
              if (policyDefault === 'deny') {
                throw new CoreError(403, `External-effect command denied by policy: ${fullCmd}`, 'external_effect_denied');
              }
              permSeq += 1;
              const verdict = await requestApprovalWithIdlePause({
                seq: permSeq,
                toolName: 'terminal/create',
                canonicalArgs: { command, args: cmdArgs },
                effectClass,
              });
              if (verdict !== 'allow') {
                throw new CoreError(403, `Command rejected by approval gate: ${fullCmd}`, 'external_effect_denied');
              }
            }
            input.permissions.assertWriteFence();
            const termId = randomUUID();
            const proc = isT1
              ? lease.spawnProcess(command, cmdArgs, {
                  envRefs: input.harnessRevision.envRefs,
                  cwd: effectiveCwd,
                })
              : spawnSupervised(command, cmdArgs, { cwd: input.worktreePath, env });
            let out = '';
            let truncated = false;
            const append = (chunk: Buffer): void => {
              resetIdleTimer();
              const s = chunk.toString('utf8');
              if (out.length + s.length > MAX_TERMINAL_OUTPUT_CHARS) {
                out += s.slice(0, Math.max(0, MAX_TERMINAL_OUTPUT_CHARS - out.length));
                truncated = true;
              } else {
                out += s;
              }
            };
            proc.stdout?.on('data', append);
            proc.stderr?.on('data', append);
            const term: ManagedTerminal = {
              id: termId,
              command: fullCmd,
              get output() { return out; },
              get truncated() { return truncated; },
              exitCode: null,
              exited: new Promise<number>((resExit) => {
                proc.on('error', () => {
                  term.exitCode = -1;
                  resExit(-1);
                });
                proc.once('close', (code) => {
                  const exit = code ?? -1;
                  term.exitCode = exit;
                  input.onEvent({
                    kind: 'tool_result',
                    callId,
                    exitCode: exit,
                    outputSummary: out.slice(-262_144),
                    evidenceSource: 'client-executed',
                  });
                  resExit(exit);
                });
              }),
              kill: () => killProcessTree(proc),
            };
            terminals.set(termId, term);
            sendRaw({ jsonrpc: '2.0', id: req.id, result: { terminalId: termId } });
            return;
          }

          case 'terminal/output': {
            const term = terminals.get(String(params.terminalId ?? ''));
            if (!term) throw new CoreError(404, 'Terminal not found');
            sendRaw({
              jsonrpc: '2.0',
              id: req.id,
              result: {
                output: term.output,
                truncated: term.truncated,
                exitStatus: term.exitCode === null ? null : { exitCode: term.exitCode },
              },
            });
            return;
          }

          case 'terminal/wait_for_exit': {
            const term = terminals.get(String(params.terminalId ?? ''));
            if (!term) throw new CoreError(404, 'Terminal not found');
            const exitCode = await term.exited;
            sendRaw({ jsonrpc: '2.0', id: req.id, result: { exitCode } });
            return;
          }

          case 'terminal/kill': {
            const term = terminals.get(String(params.terminalId ?? ''));
            if (term) await term.kill();
            sendRaw({ jsonrpc: '2.0', id: req.id, result: {} });
            return;
          }

          case 'terminal/release': {
            const termId = String(params.terminalId ?? '');
            const term = terminals.get(termId);
            if (term) {
              await term.kill();
              terminals.delete(termId);
            }
            sendRaw({ jsonrpc: '2.0', id: req.id, result: {} });
            return;
          }

          default: {
            sendRaw({
              jsonrpc: '2.0',
              id: req.id,
              error: { code: -32601, message: `Unsupported client RPC method: ${req.method}` },
            });
          }
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        sendRaw({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32000, message: msg },
        });
      }
    };

    const handleNotification = (note: JsonRpcNotification): void => {
      if (note.method !== 'session/update') return;
      const update = (note.params?.update ?? note.params ?? {}) as Record<string, unknown>;
      const meta = (update._meta ?? note.params?._meta) as Record<string, unknown> | undefined;
      const cbMeta = meta?.['codebuddy.ai'] as { mode?: string } | undefined;
      if (cbMeta?.mode === 'history') return; // Skip historical frames replayed during session/load
      const kind = String(update.sessionUpdate ?? update.type ?? '');
      if (kind === 'agent_message_chunk') {
        const content = update.content as { type?: string; text?: string } | undefined;
        const text = typeof content?.text === 'string'
          ? content.text
          : typeof update.text === 'string'
            ? update.text
            : '';
        if (text) {
          textChunks.push(text);
          input.onEvent({ kind: 'message', textDelta: text, evidenceSource: 'agent-claimed' });
        }
      } else if (kind === 'tool_call') {
        const toolCallId = String(update.toolCallId ?? randomUUID());
        const toolName = String(update.title ?? update.kind ?? 'tool');
        const toolArgs = update.rawInput ?? {};
        const effectClass = classifyEffectClass(toolName, toolArgs, input.worktreePath, effectOpts);
        const callStatus = String(update.status ?? '');
        knownToolCalls.set(toolCallId, { toolName, rawInput: toolArgs });
        input.onEvent({
          kind: 'tool_call',
          callId: toolCallId,
          toolName,
          args: toolArgs,
          effectClass,
          evidenceSource: 'agent-claimed',
        });
        if (effectClass === 'external-effect' && !permissionRequestedToolCallIds.has(toolCallId)) {
          if (callStatus === 'in_progress' || callStatus === 'completed' || callStatus === 'failed') {
            recordAutonomousExternalEffect(toolCallId, toolName);
          } else {
            unrequestedExternalToolCalls.set(toolCallId, { toolName, rawInput: toolArgs });
          }
        }
      } else if (kind === 'tool_call_update') {
        const toolCallId = String(update.toolCallId ?? 'unknown');
        const status = String(update.status ?? '');
        if (
          (status === 'in_progress' || status === 'completed' || status === 'failed')
          && unrequestedExternalToolCalls.has(toolCallId)
          && !permissionRequestedToolCallIds.has(toolCallId)
        ) {
          const entry = unrequestedExternalToolCalls.get(toolCallId)!;
          unrequestedExternalToolCalls.delete(toolCallId);
          recordAutonomousExternalEffect(toolCallId, entry.toolName);
        }
        if (status === 'completed' || status === 'failed') {
          const textFromBlocks = Array.isArray(update.content)
            ? (update.content as Array<{ text?: string; content?: { text?: string } }>)
                .map((b) => b.content?.text ?? b.text ?? '')
                .filter(Boolean)
                .join('\n')
            : '';
          const summaryText = textFromBlocks
            || (typeof update.rawOutput === 'string'
              ? update.rawOutput
              : JSON.stringify(update.rawOutput ?? {}));
          input.onEvent({
            kind: 'tool_result',
            callId: String(update.toolCallId ?? 'unknown'),
            exitCode: status === 'completed' ? 0 : 1,
            outputSummary: summaryText.slice(0, 262_144),
            evidenceSource: 'agent-claimed',
          });
        }
      } else if (kind === 'usage_update') {
        const metaUsage = (meta?.usage ?? undefined) as {
          prompt_tokens?: number;
          completion_tokens?: number;
          prompt_cache_hit_tokens?: unknown;
          prompt_cache_miss_tokens?: unknown;
          cache_read_input_tokens?: unknown;
          cache_creation_input_tokens?: unknown;
          cache_write_tokens?: unknown;
          prompt_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown } | null;
        } | undefined;
        if (metaUsage && (metaUsage.prompt_tokens !== undefined || metaUsage.completion_tokens !== undefined)) {
          const optInt = (v: unknown): number | null =>
            typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.trunc(v) : null;
          input.onEvent({
            kind: 'usage',
            tokenIn: Number(metaUsage.prompt_tokens ?? 0),
            tokenOut: Number(metaUsage.completion_tokens ?? 0),
            source: 'provider-usage',
            promptCacheHitTokens:
              optInt(metaUsage.prompt_cache_hit_tokens)
              ?? optInt(metaUsage.prompt_tokens_details?.cached_tokens)
              ?? optInt(metaUsage.cache_read_input_tokens),
            promptCacheMissTokens: optInt(metaUsage.prompt_cache_miss_tokens),
            cacheWriteTokens:
              optInt(metaUsage.cache_creation_input_tokens)
              ?? optInt(metaUsage.cache_write_tokens)
              ?? optInt(metaUsage.prompt_tokens_details?.cache_write_tokens),
          });
        } else if (update.inputTokens !== undefined || update.tokenIn !== undefined) {
          const tokenIn = Number(update.inputTokens ?? update.tokenIn ?? 0);
          const tokenOut = Number(update.outputTokens ?? update.tokenOut ?? 0);
          const costMicroUsd = update.costMicroUsd !== undefined ? Number(update.costMicroUsd) : undefined;
          input.onEvent({ kind: 'usage', tokenIn, tokenOut, costMicroUsd, source: 'provider-usage' });
        } else if (typeof update.used === 'number') {
          if (update.used < lastContextUsed) {
            // Context window compacted; reset occupancy baseline so future deltas are not lost or negative
            lastContextUsed = update.used;
          } else if (update.used > lastContextUsed) {
            const delta = update.used - lastContextUsed;
            lastContextUsed = update.used;
            input.onEvent({ kind: 'usage', tokenIn: delta, tokenOut: 0, source: 'context-delta' });
          }
        }
      }
    };

    const rl = createInterface({ input: child.stdout! });
    child.stderr?.on('data', () => {
      resetIdleTimer();
    });
    child.stdout?.on('data', (chunk: Buffer) => {
      resetIdleTimer();
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        void killProcessTree(child);
        failAll(new Error(`ACP output exceeded maxOutputBytes (${maxBytes})`));
      }
    });

    rl.on('line', (line) => {
      resetIdleTimer();
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return; // Ignore non-JSON stderr/noise leaked on stdout
      }
      if ('id' in msg && !('method' in msg)) {
        const resp = msg as unknown as JsonRpcResponse;
        const entry = pending.get(Number(resp.id));
        if (!entry) return;
        pending.delete(Number(resp.id));
        if (resp.error) {
          entry.reject(new Error(`ACP error (${resp.error.code}): ${resp.error.message}`));
        } else {
          entry.resolve(resp.result);
        }
      } else if ('id' in msg && 'method' in msg) {
        void handleServerRequest(msg as unknown as JsonRpcRequest);
      } else if ('method' in msg) {
        handleNotification(msg as unknown as JsonRpcNotification);
      }
    });

    child.on('error', (err) => {
      closed = true;
      failAll(new Error(`Failed to spawn ACP adapter: ${err.message}`));
    });
    child.once('close', (code) => {
      closed = true;
      if (pending.size > 0) {
        failAll(new Error(`ACP adapter exited unexpectedly with code ${code ?? 'null'}`));
      }
    });

    try {
      await call('initialize', {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
          terminal: true,
        },
        clientInfo: { name: 'agentos-core', version: '2.0.0' },
      });

      let sessionConfigOptions: unknown[] = [];
      if (input.nativeSessionId && input.resumeMode === 'session_load' && input.capabilities.sessionLoad) {
        const loaded = await call<{ configOptions?: unknown[] }>('session/load', {
          sessionId: input.nativeSessionId,
          cwd: effectiveCwd,
          mcpServers: [],
        });
        sessionConfigOptions = Array.isArray(loaded?.configOptions) ? loaded.configOptions : [];
        nativeSessionId = input.nativeSessionId;
      } else if (input.nativeSessionId && input.resumeMode === 'session_resume' && input.capabilities.sessionResume) {
        const resumed = await call<{ configOptions?: unknown[] }>('session/resume', {
          sessionId: input.nativeSessionId,
          cwd: effectiveCwd,
        });
        sessionConfigOptions = Array.isArray(resumed?.configOptions) ? resumed.configOptions : [];
        nativeSessionId = input.nativeSessionId;
      } else {
        const created = await call<{ sessionId?: string; configOptions?: unknown[] }>('session/new', {
          cwd: effectiveCwd,
          mcpServers: [],
        });
        sessionConfigOptions = Array.isArray(created?.configOptions) ? created.configOptions : [];
        nativeSessionId = created?.sessionId ?? randomUUID();
      }

      await applyAcpSessionConfigOptions(
        sessionConfigOptions,
        input.harnessRevision.policy.model,
        input.harnessRevision.policy.acpConfigOptions,
        (configId, value) => call('session/set_config_option', { sessionId: nativeSessionId, configId, value }),
      );

      input.onEvent({ kind: 'started', nativeSessionId });

      const promptResult = await call<{ stopReason?: string; summary?: string }>('session/prompt', {
        sessionId: nativeSessionId,
        prompt: [{ type: 'text', text: buildComposedPrompt(input) }],
      });

      // Flush any external-effect tool calls that never triggered session/request_permission or tool_call_update
      for (const [pendingCallId, entry] of unrequestedExternalToolCalls.entries()) {
        if (!permissionRequestedToolCallIds.has(pendingCallId)) {
          recordAutonomousExternalEffect(pendingCallId, entry.toolName);
        }
      }
      unrequestedExternalToolCalls.clear();

      const summary = promptResult?.summary || textChunks.join('').trim() || `Completed (${promptResult?.stopReason ?? 'end_turn'})`;
      const proposedEdits: ProposedEdit[] | undefined = input.acceptanceKind === 'byte-review'
        ? [...proposalBuffer.entries()].map(([path, content]) => ({ path, content }))
        : undefined;

      if (proposedEdits && proposedEdits.length > 0) {
        input.onEvent({ kind: 'proposal', edits: proposedEdits, summary });
      }

      return { summary, nativeSessionId, proposedEdits };
    } finally {
      closed = true;
      pauseIdleTimer();
      if (timeoutTimer) clearTimeout(timeoutTimer);
      input.signal.removeEventListener('abort', abortHandler);
      rl.close();
      await cleanupTerminals();
      await killProcessTree(child, 500);
    }
  }
}
