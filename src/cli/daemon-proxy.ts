import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { FeishuReceiveIdType } from '../channels/feishu/client.js';
import type { AcceptanceKind, AdapterKind, GoalBlueprintNodeInput } from '../domain/types.js';
import type { WorktreeGcConfig } from '../core/worktree-gc.js';
import type { DaemonClient } from './daemon-client.js';

export interface CliParsedValues {
  allow?: string[];
  id?: string;
  kind?: string;
  name?: string;
  bin?: string;
  args?: string;
  'env-refs'?: string;
  project?: string;
  harness?: string;
  agent?: string;
  instructions?: string;
  title?: string;
  desc?: string;
  paths?: string;
  'acceptance-kind'?: string;
  feedback?: string;
  category?: string;
  rationale?: string;
  out?: string;
  branch?: string;
  'auto-accept'?: boolean;
  'id-type'?: string;
  owner?: string;
  test?: boolean;
  force?: boolean;
  probe?: boolean;
  only?: string;
  timeout?: string;
  file?: string;
  variants?: string;
  'max-slots'?: string;
  wait?: boolean;
  'dry-run'?: boolean;
  all?: boolean;
  'include-review'?: boolean;
  auto?: string;
  'retention-hours'?: string;
  'interval-minutes'?: string;
  'orphan-cooldown'?: string;
  'warn-disk-mb'?: string;
  version?: string;
  resolver?: string;
  exclude?: string;
  include?: string;
  repeat?: string;
  split?: string;
  baseline?: string;
  candidate?: string;
  state?: string;
  priority?: string;
  mode?: string;
  run?: string;
  task?: string;
  goal?: string;
  node?: string;
  sha?: string;
  receipt?: string;
  'waiver-reason'?: string;
  reason?: string;
  'restore-previous'?: boolean;
  actor?: string;
}

export function parseWorktreeConfigPatch(values: CliParsedValues): Partial<WorktreeGcConfig> {
  const patch: Partial<WorktreeGcConfig> = {};
  if (values.auto !== undefined) {
    const v = values.auto.trim().toLowerCase();
    if (v === 'on' || v === 'true' || v === '1') patch.autoEnabled = true;
    else if (v === 'off' || v === 'false' || v === '0') patch.autoEnabled = false;
    else throw new Error('Invalid --auto value; expected on|off (or true|false)');
  }
  if (values['retention-hours'] !== undefined) patch.retentionHours = Number(values['retention-hours']);
  if (values['interval-minutes'] !== undefined) patch.intervalMinutes = Number(values['interval-minutes']);
  if (values['orphan-cooldown'] !== undefined) patch.orphanCooldownMinutes = Number(values['orphan-cooldown']);
  if (values['warn-disk-mb'] !== undefined) patch.warnDiskMb = Number(values['warn-disk-mb']);
  return patch;
}

/**
 * Executes a business CLI command by forwarding it over authenticated loopback HTTP
 * to the verified running AgentOS daemon, avoiding SQLite exclusive-lock contention.
 */
export async function dispatchViaDaemon(
  client: DaemonClient,
  positionals: string[],
  values: CliParsedValues,
): Promise<boolean> {
  const cmd = positionals[0];
  const sub = positionals[1];

  if (cmd === 'status') {
    const ov = await client.getJson<{
      info: { dataDir: string };
      projects: unknown[];
      harnesses: unknown[];
      agents: unknown[];
      pendingTodos: unknown[];
      feishu: unknown;
    }>('/api/v1/overview');
    console.log(JSON.stringify({
      via: 'daemon',
      origin: client.origin,
      pid: client.state.pid,
      dataDir: ov.info.dataDir,
      projects: ov.projects,
      harnesses: ov.harnesses,
      agents: ov.agents,
      pendingApprovals: ov.pendingTodos,
      feishu: ov.feishu,
    }, null, 2));
    return true;
  }

  if (cmd === 'init-presets') {
    const onlyIds = values.only ? values.only.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    const probeTimeout = values.timeout ? Number(values.timeout) : undefined;
    const reqTimeoutMs = values.probe ? Math.max(180_000, (probeTimeout ?? 60_000) * 4) : 60_000;
    const res = await client.postJson<{ items: unknown[]; harnesses: unknown[]; capabilities: unknown[] }>(
      '/api/v1/harnesses/init-presets',
      {
        forceUpdate: Boolean(values.force),
        runProbes: Boolean(values.probe),
        onlyIds,
        ...(probeTimeout !== undefined ? { timeoutMs: probeTimeout } : {}),
      },
      { timeoutMs: reqTimeoutMs },
    );
    console.log(JSON.stringify({ via: 'daemon', items: res.items }, null, 2));
    return true;
  }

  if (cmd === 'feishu' && sub === 'status') {
    const st = await client.getJson<{ feishu: { configured: boolean; bot?: unknown; [k: string]: unknown } }>(
      '/api/v1/channels/feishu/status',
    );
    if (!st.feishu?.configured) {
      throw new Error('Feishu channel is not configured on the running daemon');
    }
    const chatsRes = await client.getJson<{ chats: unknown[] }>('/api/v1/channels/feishu/chats');
    console.log(JSON.stringify({ via: 'daemon', ...st.feishu, chats: chatsRes.chats }, null, 2));
    return true;
  }

  if (cmd === 'feishu' && sub === 'bind') {
    const receiveId = positionals[2];
    if (!receiveId) {
      throw new Error('Usage: feishu bind <receiveId> [--id-type chat_id|open_id] [--owner <openId>] [--test]');
    }
    const receiveIdType = (values['id-type'] as FeishuReceiveIdType | undefined)
      ?? (receiveId.startsWith('ou_') ? 'open_id' : 'chat_id');
    const res = await client.postJson<Record<string, unknown>>('/api/v1/channels/feishu/target', {
      receiveId,
      receiveIdType,
      ownerOpenId: values.owner,
      testSend: Boolean(values.test),
    });
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'project' && sub === 'add') {
    const target = positionals[2];
    if (!target) throw new Error('Usage: project add <absPath> [--name <name>]');
    if (values.allow && values.allow.length > 0) {
      console.error(
        `Note: forwarding to running daemon (${client.origin}); project authorization uses the daemon's configured allowedRoots. Restart daemon with --allow if you need to add a new root.`,
      );
    }
    const res = await client.postJson<{ project: unknown }>('/api/v1/projects', {
      path: resolve(target),
      ...(values.name ? { name: values.name } : {}),
    });
    console.log(JSON.stringify(res.project, null, 2));
    return true;
  }

  if (cmd === 'harness' && sub === 'add') {
    if (!values.kind || !values.name || !values.bin) {
      throw new Error('Usage: harness add --kind <acp|proposal|fake> --name <name> --bin <binOrUrl>');
    }
    const res = await client.postJson<{ harness: unknown }>('/api/v1/harnesses', {
      ...(values.id ? { id: values.id } : {}),
      adapterKind: values.kind as AdapterKind,
      name: values.name,
      binOrUrl: values.bin,
      args: values.args ? values.args.split(',').filter(Boolean) : [],
      envRefs: values['env-refs'] ? values['env-refs'].split(',').filter(Boolean) : [],
    });
    console.log(JSON.stringify(res.harness, null, 2));
    return true;
  }

  if (cmd === 'harness' && sub === 'probe') {
    const harnessId = positionals[2];
    if (!harnessId) throw new Error('Usage: harness probe <harnessId> [--timeout <ms>]');
    const timeoutMs = values.timeout ? Number(values.timeout) : undefined;
    const res = await client.postJson<{ ok: boolean; report: { ok: boolean }; capabilities: unknown }>(
      `/api/v1/harnesses/${encodeURIComponent(harnessId)}/probe`,
      timeoutMs !== undefined ? { timeoutMs } : {},
      { timeoutMs: Math.max(150_000, (timeoutMs ?? 60_000) + 30_000) },
    );
    console.log(JSON.stringify(res, null, 2));
    if (!res.report?.ok) process.exitCode = 1;
    return true;
  }

  if (cmd === 'agent' && sub === 'add') {
    if (!values.project || !values.name || !values.harness) {
      throw new Error('Usage: agent add --project <id> --name <name> --harness <id>');
    }
    const res = await client.postJson<{ agent: unknown }>('/api/v1/agents', {
      projectId: values.project,
      name: values.name,
      defaultHarnessId: values.harness,
      instructions: values.instructions ?? '',
    });
    console.log(JSON.stringify(res.agent, null, 2));
    return true;
  }

  if (cmd === 'task' && sub === 'submit') {
    if (!values.project || !values.title || !values.desc) {
      throw new Error('Usage: task submit --project <id> --title <t> --desc <d>');
    }
    const res = await client.postJson<Record<string, unknown>>(
      '/api/v1/tasks',
      {
        projectId: values.project,
        title: values.title,
        description: values.desc,
        ...(values.harness ? { harnessId: values.harness } : {}),
        ...(values.agent ? { agentId: values.agent } : {}),
        ...(values.paths ? { paths: values.paths.split(',').filter(Boolean) } : {}),
        ...(values['acceptance-kind'] ? { acceptanceKind: values['acceptance-kind'] as AcceptanceKind } : {}),
      },
      { idempotencyKey: `cli-${randomUUID()}` },
    );
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'approval' && sub === 'list') {
    const res = await client.getJson<{ approvals: unknown[] }>('/api/v1/approvals');
    console.log(JSON.stringify(res.approvals, null, 2));
    return true;
  }

  if (cmd === 'approval' && sub === 'decide') {
    const [id, digest, decision] = [positionals[2], positionals[3], positionals[4]];
    if (!id || !digest || (decision !== 'approve' && decision !== 'reject')) {
      throw new Error('Usage: approval decide <id> <digest> <approve|reject>');
    }
    const res = await client.postJson<{ approval: unknown }>(
      `/api/v1/approvals/${encodeURIComponent(id)}/decide`,
      {
        digest,
        decision,
        decidedBy: 'cli-owner',
        ...(values.feedback ? { feedbackTag: values.feedback } : {}),
      },
    );
    console.log(JSON.stringify(res.approval, null, 2));
    return true;
  }

  if (cmd === 'run' && sub === 'diff') {
    const runId = positionals[2];
    if (!runId) throw new Error('Usage: run diff <runId>');
    const diff = await client.getJson<unknown>(`/api/v1/runs/${encodeURIComponent(runId)}/diff`);
    console.log(JSON.stringify(diff, null, 2));
    return true;
  }

  if (cmd === 'run' && sub === 'patch') {
    const runId = positionals[2];
    if (!runId) throw new Error('Usage: run patch <runId> [--out <file>]');
    const { text, headers } = await client.getTextWithHeaders(`/api/v1/runs/${encodeURIComponent(runId)}/patch`);
    if (values.out) {
      writeFileSync(values.out, text, 'utf8');
      console.log(JSON.stringify({
        via: 'daemon',
        written: values.out,
        runBase: headers.get('x-run-base'),
        treeSha: headers.get('x-tree-sha'),
      }, null, 2));
    } else {
      process.stdout.write(text);
    }
    return true;
  }

  if (cmd === 'run' && sub === 'apply-branch') {
    const runId = positionals[2];
    if (!runId) throw new Error('Usage: run apply-branch <runId> [--branch <name>] [--auto-accept]');
    const applied = await client.postJson<unknown>(
      `/api/v1/runs/${encodeURIComponent(runId)}/apply-branch`,
      {
        ...(values.branch ? { branchName: values.branch } : {}),
        autoAccept: Boolean(values['auto-accept']),
        decidedBy: 'cli-owner',
      },
    );
    console.log(JSON.stringify(applied, null, 2));
    return true;
  }

  if (cmd === 'eval' && sub === 'suite-create') {
    if (!values.project || !values.name || !values.file) {
      throw new Error('Usage: eval suite-create --project <id> --name <name> --file <cases.json>');
    }
    const rawSuiteJson = values.file === '-' ? readFileSync(0, 'utf8') : readFileSync(values.file, 'utf8');
    const parsed = JSON.parse(rawSuiteJson.replace(/^\uFEFF/, '')) as { description?: string; cases: unknown[] } | unknown[];
    const cases = Array.isArray(parsed) ? parsed : parsed.cases;
    const description = Array.isArray(parsed) ? '' : (parsed.description ?? '');
    const created = await client.postJson<unknown>('/api/v1/evals/suites', {
      projectId: values.project,
      name: values.name,
      description,
      cases,
    });
    console.log(JSON.stringify(created, null, 2));
    return true;
  }

  if (cmd === 'eval' && sub === 'run') {
    const suiteId = positionals[2];
    if (!suiteId || !values.variants) {
      throw new Error('Usage: eval run <suiteId> --variants h1,h2 [--max-slots 1|2] [--wait]');
    }
    const variants = values.variants
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((harnessId) => ({ label: harnessId, harnessId }));
    const started = await client.postJson<{ batch: { id: string } }>(
      `/api/v1/evals/suites/${encodeURIComponent(suiteId)}/run`,
      {
        variants,
        maxSlots: values['max-slots'] ? Number(values['max-slots']) : 1,
        repeatCount: values.repeat ? Number(values.repeat) : 1,
        splitFilter: (values.split as 'all' | 'development' | 'validation' | undefined) ?? 'all',
        createdBy: 'cli-owner',
      },
      { timeoutMs: 120_000 },
    );
    if (!values.wait) {
      console.log(JSON.stringify({ via: 'daemon', ...started }, null, 2));
      return true;
    }

    const waitTimeoutMs = values.timeout ? Number(values.timeout) : 15 * 60_000;
    const deadline = Date.now() + waitTimeoutMs;
    while (true) {
      const report = await client.getJson<{ batch: { state: string } }>(
        `/api/v1/evals/batches/${encodeURIComponent(started.batch.id)}`,
        { timeoutMs: 12 * 60_000 },
      );
      if (report.batch.state !== 'running') {
        console.log(JSON.stringify(report, null, 2));
        return true;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for eval batch ${started.batch.id} after ${waitTimeoutMs}ms`);
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  if (cmd === 'eval' && sub === 'compare') {
    const baseline = values.baseline ?? positionals[2];
    const candidate = values.candidate ?? positionals[3];
    if (!baseline || !candidate) {
      throw new Error('Usage: eval compare --baseline <batchId> --candidate <batchId>');
    }
    const qs = `baseline=${encodeURIComponent(baseline)}&candidate=${encodeURIComponent(candidate)}`;
    const res = await client.getJson<unknown>(`/api/v1/evals/compare?${qs}`, { timeoutMs: 120_000 });
    console.log(JSON.stringify(res, null, 2));
    return true;
  }

  if (cmd === 'eval' && sub === 'report') {
    const batchId = positionals[2];
    if (!batchId) throw new Error('Usage: eval report <batchId>');
    const report = await client.getJson<unknown>(
      `/api/v1/evals/batches/${encodeURIComponent(batchId)}`,
      { timeoutMs: 12 * 60_000 },
    );
    console.log(JSON.stringify(report, null, 2));
    return true;
  }

  if (cmd === 'eval' && sub === 'cancel') {
    const batchId = positionals[2];
    if (!batchId) throw new Error('Usage: eval cancel <batchId>');
    const res = await client.postJson<unknown>(`/api/v1/evals/batches/${encodeURIComponent(batchId)}/cancel`, {});
    console.log(JSON.stringify(res, null, 2));
    return true;
  }

  if (cmd === 'worktree' && (sub === 'status' || !sub)) {
    const res = await client.getJson<{ storage: unknown }>('/api/v1/system/storage');
    console.log(JSON.stringify({ via: 'daemon', ...((res.storage ?? {}) as object) }, null, 2));
    return true;
  }

  if (cmd === 'policy') {
    if (sub === 'list' || !sub) {
      const qs = new URLSearchParams();
      if (values.project) qs.set('project', values.project);
      if (values.state) qs.set('state', values.state);
      if (values.priority) qs.set('priority', values.priority);
      const q = qs.toString();
      const res = await client.getJson<Record<string, unknown>>(`/api/v1/policies${q ? `?${q}` : ''}`);
      console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
      return true;
    }
    if (sub === 'draft') {
      if (!values.project) {
        throw new Error('Usage: policy draft --project <id> [--mode ai|manual] [--run <id>] [--task <id>] [--harness <id>] [--file <rule.json>]');
      }
      const filePayload = values.file
        ? (JSON.parse(readFileSync(resolve(values.file), 'utf8')) as Record<string, unknown>)
        : {};
      const body: Record<string, unknown> = {
        ...filePayload,
        projectId: values.project,
        mode: values.mode ?? filePayload.mode ?? 'ai',
        createdBy: values.actor ?? 'cli-owner',
      };
      if (values.run) body.originRunId = values.run;
      if (values.task) body.originTaskId = values.task;
      if (values.goal) body.originGoalId = values.goal;
      if (values.node) body.originNodeId = values.node;
      if (values.harness) body.draftHarnessId = values.harness;
      if (values.priority) body.preferredPriority = values.priority;
      if (values.feedback) body.feedbackTag = values.feedback;
      if (values.desc) body.userNote = values.desc;
      const res = await client.postJson<Record<string, unknown>>('/api/v1/policies/draft', body, { timeoutMs: 180_000 });
      console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
      return true;
    }
    if (sub === 'counterfactual') {
      const ruleId = positionals[2];
      if (!ruleId) throw new Error('Usage: policy counterfactual <ruleId> [--run <runId>]');
      const body: Record<string, unknown> = { actor: values.actor ?? 'cli-owner' };
      if (values.run) body.runId = values.run;
      const res = await client.postJson<Record<string, unknown>>(
        `/api/v1/policies/${encodeURIComponent(ruleId)}/counterfactual`,
        body,
        { timeoutMs: 120_000 },
      );
      console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
      return true;
    }
    if (sub === 'activate') {
      const ruleId = positionals[2];
      if (!ruleId || !values.sha) {
        throw new Error('Usage: policy activate <ruleId> --sha <64hex> [--receipt <file.json> | --waiver-reason <text>]');
      }
      const body: Record<string, unknown> = {
        expectedRuleSha: values.sha,
        actor: values.actor ?? 'cli-owner',
      };
      if (values.receipt) body.replayReceipt = JSON.parse(readFileSync(resolve(values.receipt), 'utf8'));
      if (values['waiver-reason']) body.bootstrapWaiver = { enabled: true, reason: values['waiver-reason'] };
      const res = await client.postJson<Record<string, unknown>>(
        `/api/v1/policies/${encodeURIComponent(ruleId)}/activate`,
        body,
      );
      console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
      return true;
    }
    if (sub === 'rollback') {
      const ruleId = positionals[2];
      if (!ruleId || !values.reason) throw new Error('Usage: policy rollback <ruleId> --reason <text> [--restore-previous]');
      const res = await client.postJson<Record<string, unknown>>(
        `/api/v1/policies/${encodeURIComponent(ruleId)}/rollback`,
        { reason: values.reason, restorePrevious: Boolean(values['restore-previous']), actor: values.actor ?? 'cli-owner' },
      );
      console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
      return true;
    }
    if (sub === 'retire') {
      const ruleId = positionals[2];
      if (!ruleId || !values.reason) throw new Error('Usage: policy retire <ruleId> --reason <text>');
      const res = await client.postJson<Record<string, unknown>>(
        `/api/v1/policies/${encodeURIComponent(ruleId)}/retire`,
        { reason: values.reason, actor: values.actor ?? 'cli-owner' },
      );
      console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
      return true;
    }
    throw new Error('Usage: policy [list|draft|counterfactual|activate|rollback|retire]');
  }

  if (cmd === 'sandbox' && (sub === 'status' || !sub)) {
    const res = await client.getJson<Record<string, unknown>>('/api/v1/system/sandbox?refresh=1', { timeoutMs: 20_000 });
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'sandbox' && sub === 'gc') {
    const res = await client.postJson<Record<string, unknown>>(
      '/api/v1/system/sandbox/gc',
      { dryRun: Boolean(values['dry-run']) },
      { timeoutMs: 120_000 },
    );
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'worktree' && sub === 'gc') {
    const res = await client.postJson<{ result: unknown; storage: unknown }>(
      '/api/v1/system/worktrees/gc',
      {
        dryRun: Boolean(values['dry-run']),
        includeRetentionWindow: Boolean(values.all),
        includeReviewRequired: Boolean(values['include-review']),
      },
      { timeoutMs: 120_000 },
    );
    console.log(JSON.stringify({ via: 'daemon', ...((res.result ?? {}) as object) }, null, 2));
    return true;
  }

  if (cmd === 'worktree' && sub === 'config') {
    const patch = parseWorktreeConfigPatch(values);
    if (Object.keys(patch).length === 0) {
      const res = await client.getJson<{ storage: { config: unknown } }>('/api/v1/system/storage');
      console.log(JSON.stringify({ via: 'daemon', config: res.storage.config }, null, 2));
    } else {
      const res = await client.postJson<{ config: unknown }>('/api/v1/system/worktrees/config', patch);
      console.log(JSON.stringify({ via: 'daemon', config: res.config }, null, 2));
    }
    return true;
  }

  if (cmd === 'project' && sub === 'truth-get') {
    const projectId = positionals[2];
    if (!projectId) throw new Error('Usage: project truth-get <projectId>');
    const res = await client.getJson<Record<string, unknown>>(`/api/v1/projects/${encodeURIComponent(projectId)}/truth-profile`);
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'project' && sub === 'truth-set') {
    const projectId = positionals[2];
    if (!projectId || !values.version || !values.file) {
      throw new Error('Usage: project truth-set <projectId> --version <v> --file <profile.json|->');
    }
    const raw = values.file === '-' ? readFileSync(0, 'utf8') : readFileSync(values.file, 'utf8');
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as Record<string, unknown>;
    const res = await client.postJson<Record<string, unknown>>(
      `/api/v1/projects/${encodeURIComponent(projectId)}/truth-profile`,
      { ...parsed, version: Number(values.version) },
    );
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'run' && sub === 'verify') {
    const runId = positionals[2];
    if (!runId) throw new Error('Usage: run verify <runId>');
    const res = await client.postJson<Record<string, unknown>>(
      `/api/v1/runs/${encodeURIComponent(runId)}/verify`,
      {},
      { timeoutMs: 12 * 60_000 },
    );
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'digest') {
    const qs = values.project ? `?projectId=${encodeURIComponent(values.project)}` : '';
    const res = await client.getJson<{ digest: unknown }>(`/api/v1/digest${qs}`);
    console.log(JSON.stringify({ via: 'daemon', ...((res.digest ?? {}) as object) }, null, 2));
    return true;
  }

  if (cmd === 'task' && sub === 'accept-green') {
    const res = await client.postJson<Record<string, unknown>>('/api/v1/tasks/batch-accept-green', {
      ...(values.project ? { projectId: values.project } : {}),
      decidedBy: 'cli-owner',
      ...(values.feedback ? { feedbackTag: values.feedback } : {}),
    });
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'task' && sub === 'accept') {
    const taskId = positionals[2];
    const runId = values.run;
    if (!taskId || !runId) {
      throw new Error('Usage: task accept <taskId> --run <runId> [--category <cat>] [--rationale <text>] [--feedback <tag>]');
    }
    const adjudication = (values.category || values.rationale || values.feedback)
      ? {
          category: values.category ?? 'accepted_risk',
          rationale: values.rationale ?? values.feedback ?? 'Accepted via CLI',
          ...(values.feedback ? { feedbackTag: values.feedback } : {}),
        }
      : undefined;
    const res = await client.postJson<Record<string, unknown>>(
      `/api/v1/tasks/${encodeURIComponent(taskId)}/accept`,
      { runId, decidedBy: 'cli-owner', ...(adjudication ? { adjudication } : {}) },
    );
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'backup' && (sub === 'list' || !sub)) {
    const res = await client.getJson<Record<string, unknown>>('/api/v1/system/backups');
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'backup' && sub === 'create') {
    const res = await client.postJson<{ manifest: unknown; path: string }>(
      '/api/v1/system/backups',
      {},
      { timeoutMs: 120_000 },
    );
    console.log(JSON.stringify({ via: 'daemon', manifest: res.manifest, path: res.path }, null, 2));
    return true;
  }

  if (cmd === 'backup' && sub === 'verify') {
    const id = positionals[2];
    if (!id) throw new Error('Usage: backup verify <snapshotId>');
    const res = await client.postJson<Record<string, unknown>>(
      `/api/v1/system/backups/${encodeURIComponent(id)}/verify`,
      {},
      { timeoutMs: 120_000 },
    );
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'backup' && sub === 'restore') {
    const id = positionals[2];
    if (!id) throw new Error('Usage: backup restore <snapshotId> [--out <dir>]');
    const res = await client.postJson<Record<string, unknown>>(
      `/api/v1/system/backups/${encodeURIComponent(id)}/restore`,
      values.out ? { targetDir: resolve(values.out) } : {},
      { timeoutMs: 120_000 },
    );
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'goal' && (sub === 'list' || !sub)) {
    const qs = values.project ? `?project=${encodeURIComponent(values.project)}` : '';
    const res = await client.getJson<{ goals: unknown[] }>(`/api/v1/goals${qs}`);
    console.log(JSON.stringify({ via: 'daemon', goals: res.goals }, null, 2));
    return true;
  }

  if (cmd === 'goal' && sub === 'create') {
    if (!values.project || !values.title || !values.desc) {
      throw new Error('Usage: goal create --project <id> --title <t> --desc <d> [--harness <plannerId>] [--file <blueprint.json|->] [--max-slots <n>]');
    }
    let nodes: GoalBlueprintNodeInput[] | undefined;
    let fileBudget: Record<string, unknown> | undefined;
    if (values.file) {
      const raw = values.file === '-' ? readFileSync(0, 'utf8') : readFileSync(values.file, 'utf8');
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as unknown;
      if (Array.isArray(parsed)) {
        nodes = parsed as GoalBlueprintNodeInput[];
      } else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { nodes?: unknown }).nodes)) {
        nodes = (parsed as { nodes: GoalBlueprintNodeInput[] }).nodes;
        if ((parsed as { budget?: Record<string, unknown> }).budget) {
          fileBudget = (parsed as { budget: Record<string, unknown> }).budget;
        }
      } else {
        throw new Error('Blueprint file must be a JSON array of nodes or { nodes: [...] }');
      }
    }
    const budget = {
      ...(fileBudget ?? {}),
      ...(values['max-slots'] ? { goalMaxSlots: Number(values['max-slots']) } : {}),
    };
    const res = await client.postJson<Record<string, unknown>>(
      '/api/v1/goals',
      {
        projectId: values.project,
        title: values.title,
        objective: values.desc,
        ...(values.harness ? { plannerHarnessId: values.harness } : {}),
        ...(nodes ? { nodes } : {}),
        ...(Object.keys(budget).length > 0 ? { budget } : {}),
      },
      { timeoutMs: 180_000 },
    );
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'goal' && sub === 'plan') {
    const goalId = positionals[2];
    if (!goalId) throw new Error('Usage: goal plan <goalId> [--harness <id>] [--feedback <text>]');
    const res = await client.postJson<Record<string, unknown>>(
      `/api/v1/goals/${encodeURIComponent(goalId)}/plan`,
      {
        ...(values.harness ? { plannerHarnessId: values.harness } : {}),
        ...(values.feedback ? { feedback: values.feedback } : {}),
      },
      { timeoutMs: 180_000 },
    );
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'goal' && sub === 'approve') {
    const goalId = positionals[2];
    if (!goalId || !values.version) throw new Error('Usage: goal approve <goalId> --version <v>');
    const res = await client.postJson<Record<string, unknown>>(
      `/api/v1/goals/${encodeURIComponent(goalId)}/approve`,
      { version: Number(values.version) },
    );
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'goal' && sub === 'status') {
    const goalId = positionals[2];
    if (!goalId) throw new Error('Usage: goal status <goalId>');
    const res = await client.getJson<Record<string, unknown>>(
      `/api/v1/goals/${encodeURIComponent(goalId)}`,
    );
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'goal' && sub === 'stop') {
    const goalId = positionals[2];
    if (!goalId) throw new Error('Usage: goal stop <goalId>');
    const res = await client.postJson<Record<string, unknown>>(
      `/api/v1/goals/${encodeURIComponent(goalId)}/stop`,
      {},
    );
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'goal' && sub === 'confirm') {
    const goalId = positionals[2];
    const nodeId = positionals[3];
    if (!goalId || !nodeId) throw new Error('Usage: goal confirm <goalId> <nodeId> [--feedback <tag>]');
    const res = await client.postJson<Record<string, unknown>>(
      `/api/v1/goals/${encodeURIComponent(goalId)}/nodes/${encodeURIComponent(nodeId)}/confirm`,
      {
        decidedBy: 'cli-owner',
        ...(values.feedback ? { feedbackTag: values.feedback } : {}),
        ...(values.desc ? { artifactText: values.desc } : {}),
      },
    );
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'goal' && sub === 'resume') {
    const goalId = positionals[2];
    const nodeId = positionals[3];
    if (!goalId || !nodeId) throw new Error('Usage: goal resume <goalId> <nodeId> [--desc <instruction>]');
    const res = await client.postJson<Record<string, unknown>>(
      `/api/v1/goals/${encodeURIComponent(goalId)}/nodes/${encodeURIComponent(nodeId)}/resume`,
      { ...(values.desc ? { instruction: values.desc } : {}) },
    );
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'goal' && sub === 'diff') {
    const goalId = positionals[2];
    if (!goalId) throw new Error('Usage: goal diff <goalId>');
    const res = await client.getJson<Record<string, unknown>>(
      `/api/v1/goals/${encodeURIComponent(goalId)}/diff`,
    );
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'goal' && sub === 'patch') {
    const goalId = positionals[2];
    if (!goalId) throw new Error('Usage: goal patch <goalId> [--out <file>]');
    const { text } = await client.getTextWithHeaders(`/api/v1/goals/${encodeURIComponent(goalId)}/patch`);
    if (values.out) {
      writeFileSync(values.out, text, 'utf8');
      console.log(JSON.stringify({ via: 'daemon', savedTo: resolve(values.out) }, null, 2));
    } else {
      process.stdout.write(text);
    }
    return true;
  }

  if (cmd === 'goal' && sub === 'export') {
    const goalId = positionals[2];
    if (!goalId) throw new Error('Usage: goal export <goalId> [--out <file>]');
    const { text } = await client.getTextWithHeaders(`/api/v1/goals/${encodeURIComponent(goalId)}/summary.md`);
    if (values.out) {
      writeFileSync(values.out, text, 'utf8');
      console.log(JSON.stringify({ via: 'daemon', savedTo: resolve(values.out) }, null, 2));
    } else {
      process.stdout.write(text);
    }
    return true;
  }

  if (cmd === 'goal' && sub === 'apply-branch') {
    const goalId = positionals[2];
    if (!goalId) throw new Error('Usage: goal apply-branch <goalId> [--branch <name>]');
    const res = await client.postJson<Record<string, unknown>>(
      `/api/v1/goals/${encodeURIComponent(goalId)}/apply-branch`,
      { ...(values.branch ? { branchName: values.branch } : {}) },
    );
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'goal' && sub === 'reduce') {
    const goalId = positionals[2];
    if (!goalId) throw new Error('Usage: goal reduce <goalId> [--resolver <id>] [--exclude <k1,k2>] [--include <k1,k2>] [--desc <note>]');
    const splitCsv = (s?: string) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : undefined);
    const excludeNodeIds = splitCsv(values.exclude);
    const includeNodeIds = splitCsv(values.include);
    const resolverHarnessId = values.resolver ?? values.harness;
    const res = await client.postJson<Record<string, unknown>>(
      `/api/v1/goals/${encodeURIComponent(goalId)}/reduce`,
      {
        ...(resolverHarnessId ? { resolverHarnessId } : {}),
        ...(values.desc ? { instruction: values.desc } : {}),
        ...(excludeNodeIds?.length ? { excludeNodeIds } : {}),
        ...(includeNodeIds?.length ? { includeNodeIds } : {}),
      },
      { timeoutMs: 30 * 60_000 },
    );
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'goal' && sub === 'fix-truth') {
    const goalId = positionals[2];
    if (!goalId) throw new Error('Usage: goal fix-truth <goalId> [--harness <id>] [--desc <note>]');
    const harnessId = values.harness ?? values.resolver;
    const res = await client.postJson<Record<string, unknown>>(
      `/api/v1/goals/${encodeURIComponent(goalId)}/fix-truth`,
      {
        ...(harnessId ? { harnessId } : {}),
        ...(values.desc ? { instruction: values.desc } : {}),
      },
      { timeoutMs: 30 * 60_000 },
    );
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'goal' && sub === 'verify') {
    const goalId = positionals[2];
    if (!goalId) throw new Error('Usage: goal verify <goalId>');
    const res = await client.postJson<Record<string, unknown>>(
      `/api/v1/goals/${encodeURIComponent(goalId)}/verify`,
      {},
      { timeoutMs: 10 * 60_000 },
    );
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  if (cmd === 'goal' && sub === 'accept') {
    const goalId = positionals[2];
    if (!goalId) throw new Error('Usage: goal accept <goalId>');
    const res = await client.postJson<Record<string, unknown>>(
      `/api/v1/goals/${encodeURIComponent(goalId)}/accept`,
      { decidedBy: 'cli-owner' },
    );
    console.log(JSON.stringify({ via: 'daemon', ...res }, null, 2));
    return true;
  }

  return false;
}
