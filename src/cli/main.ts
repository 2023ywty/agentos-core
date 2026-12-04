import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { config as loadEnv } from 'dotenv';
import { startServer } from '../api/server.js';
import type { FeishuReceiveIdType } from '../channels/feishu/client.js';
import { FeishuChannelService } from '../channels/feishu/service.js';
import { ControlPlane } from '../core/control-plane.js';
import { initDomesticPresets } from '../core/presets.js';
import type { AcceptanceKind, AdapterKind } from '../domain/types.js';
import { AcpAdapter } from '../runtime/acp-adapter.js';
import { RuntimeAdapterRegistry } from '../runtime/adapter.js';
import { FakeDeterministicAdapter } from '../runtime/fake-adapter.js';
import { ProposalAdapter } from '../runtime/proposal-adapter.js';
import { openStorage } from '../storage/database.js';

function createDefaultRegistry(): RuntimeAdapterRegistry {
  const registry = new RuntimeAdapterRegistry();
  registry.register(new AcpAdapter());
  registry.register(new ProposalAdapter());
  registry.register(new FakeDeterministicAdapter());
  return registry;
}

function defaultDataDir(): string {
  return join(homedir(), '.local', 'share', 'agentos-core');
}

function printHelp(): void {
  console.log([
    'agentos-core CLI (v0.1)',
    '',
    'Commands:',
    '  serve [--allow <root> ...] [--data-dir <dir>] [--port 8765] [--max-concurrent-runs 3] [--env-file .env] [--no-feishu]',
    '  status [--data-dir <dir>]',
    '  init-presets [--force] [--probe] [--only id1,id2] [--data-dir <dir>] [--env-file .env]',
    '  feishu status [--env-file .env] [--data-dir <dir>]',
    '  feishu bind <receiveId> [--id-type chat_id|open_id] [--owner <openId>] [--test] [--env-file .env] [--data-dir <dir>]',
    '  project add <absPath> [--allow <root> ...] [--name <name>] [--data-dir <dir>]',
    '  harness add --id <id> --kind <acp|proposal|fake> --name <name> --bin <binOrUrl> [--args a,b] [--env-refs KEY]',
    '  harness probe <harnessId> [--timeout <ms>] [--data-dir <dir>] [--env-file .env]',
    '  agent add --project <id> --name <name> --harness <id> [--instructions <text>]',
    '  task submit --project <id> --title <t> --desc <d> [--harness <id>] [--agent <id>] [--paths a,b] [--acceptance-kind byte-review|evidence-review]',
    '  approval list [--data-dir <dir>]',
    '  approval decide <id> <digest> <approve|reject> [--feedback <tag>]',
    '  run diff <runId> [--data-dir <dir>]',
    '  run patch <runId> [--out <file>] [--data-dir <dir>]',
    '  run apply-branch <runId> [--branch <name>] [--auto-accept] [--data-dir <dir>]',
    '  eval suite-create --project <id> --name <name> --file <cases.json> [--data-dir <dir>]',
    '  eval run <suiteId> --variants h1,h2 [--max-slots 1|2] [--wait] [--data-dir <dir>]',
    '  eval report <batchId> [--data-dir <dir>]',
    '  eval cancel <batchId> [--data-dir <dir>]',
  ].join('\n'));
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      'data-dir': { type: 'string' },
      'env-file': { type: 'string' },
      allow: { type: 'string', multiple: true },
      port: { type: 'string' },
      'max-concurrent-runs': { type: 'string' },
      id: { type: 'string' },
      kind: { type: 'string' },
      name: { type: 'string' },
      bin: { type: 'string' },
      args: { type: 'string' },
      'env-refs': { type: 'string' },
      project: { type: 'string' },
      harness: { type: 'string' },
      agent: { type: 'string' },
      instructions: { type: 'string' },
      title: { type: 'string' },
      desc: { type: 'string' },
      paths: { type: 'string' },
      'acceptance-kind': { type: 'string' },
      feedback: { type: 'string' },
      out: { type: 'string' },
      branch: { type: 'string' },
      'auto-accept': { type: 'boolean' },
      'no-feishu': { type: 'boolean' },
      'id-type': { type: 'string' },
      owner: { type: 'string' },
      test: { type: 'boolean' },
      force: { type: 'boolean' },
      probe: { type: 'boolean' },
      only: { type: 'string' },
      timeout: { type: 'string' },
      file: { type: 'string' },
      variants: { type: 'string' },
      'max-slots': { type: 'string' },
      wait: { type: 'boolean' },
    },
  });

  if (values.help || positionals.length === 0) {
    printHelp();
    return;
  }

  if (values['env-file']) {
    const res = loadEnv({ path: values['env-file'], quiet: true });
    if (res.error) throw res.error;
  } else {
    const defaultEnv = join(process.cwd(), '.env');
    if (existsSync(defaultEnv)) loadEnv({ path: defaultEnv, quiet: true });
  }

  const dataDir = values['data-dir'] ?? defaultDataDir();
  const allowedRoots = values.allow ?? [];
  const cmd = positionals[0];
  const sub = positionals[1];

  const storage = openStorage(dataDir);
  const core = new ControlPlane(storage, createDefaultRegistry(), {
    allowedRoots,
    maxConcurrentRuns: values['max-concurrent-runs'] ? Number(values['max-concurrent-runs']) : 3,
    autoStartTimer: cmd === 'serve',
  });

  const createFeishuFromEnv = (enableLongConn: boolean): FeishuChannelService | undefined => {
    if (values['no-feishu']) return undefined;
    const appId = process.env.FEISHU_APP_ID?.trim();
    const appSecret = process.env.FEISHU_APP_SECRET?.trim();
    if (!appId || !appSecret) return undefined;
    return new FeishuChannelService(core, {
      appId,
      appSecret,
      verificationToken: process.env.FEISHU_VERIFICATION_TOKEN?.trim() || undefined,
      encryptKey: process.env.FEISHU_ENCRYPT_KEY?.trim() || undefined,
      allowedOpenIds: (process.env.FEISHU_ALLOWED_OPEN_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
      defaultReceiveId: process.env.FEISHU_RECEIVE_ID?.trim() || undefined,
      defaultReceiveIdType: (process.env.FEISHU_RECEIVE_ID_TYPE?.trim() as FeishuReceiveIdType | undefined) || undefined,
      enableLongConn,
    });
  };

  if (cmd === 'serve') {
    const port = values.port ? Number(values.port) : 8765;
    const feishu = createFeishuFromEnv(true);
    if (feishu) {
      await feishu.start();
    }
    const handle = await startServer(core, { port, feishu });
    console.log(`AgentOS Workbench: ${handle.origin}/#access=${handle.token}`);
    console.log(`Access Token: ${handle.token}`);
    console.log(`Data Dir: ${storage.directory}`);
    if (feishu) {
      const st = feishu.getStatus();
      console.log(`Feishu Channel: ${st.bot?.appName ?? 'configured'} | LongConn=${st.longConn.state} | Target=${st.target ? `${st.target.receiveIdType}:${st.target.receiveId}` : 'unbound (send /bind to bot)'}`);
    }
    let closing = false;
    const shutdown = async () => {
      if (closing) return;
      closing = true;
      feishu?.stop();
      await handle.close();
      await core.shutdown();
      storage.close();
    };
    process.once('SIGINT', () => { void shutdown(); });
    process.once('SIGTERM', () => { void shutdown(); });
    return;
  }

  try {
    if (cmd === 'init-presets') {
      const onlyIds = values.only ? values.only.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
      const result = await initDomesticPresets(core, {
        toolsRoot: process.cwd(),
        forceUpdate: Boolean(values.force),
        runProbes: Boolean(values.probe),
        onlyIds,
        timeoutMs: values.timeout ? Number(values.timeout) : undefined,
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }

    if (cmd === 'feishu' && sub === 'status') {
      const feishu = createFeishuFromEnv(false);
      if (!feishu) throw new Error('FEISHU_APP_ID / FEISHU_APP_SECRET not configured');
      const bot = await feishu.client.getBotInfo();
      const chats = await feishu.listChats();
      console.log(JSON.stringify({ ...feishu.getStatus(), bot, chats }, null, 2));
      return;
    }

    if (cmd === 'feishu' && sub === 'bind') {
      const receiveId = positionals[2];
      if (!receiveId) throw new Error('Usage: feishu bind <receiveId> [--id-type chat_id|open_id] [--owner <openId>] [--test]');
      const feishu = createFeishuFromEnv(false);
      if (!feishu) throw new Error('FEISHU_APP_ID / FEISHU_APP_SECRET not configured');
      const receiveIdType = (values['id-type'] as FeishuReceiveIdType | undefined)
        ?? (receiveId.startsWith('ou_') ? 'open_id' : 'chat_id');
      const target = feishu.setTarget({ receiveId, receiveIdType, ownerOpenId: values.owner });
      const testRes = values.test ? await feishu.sendTestNotification() : undefined;
      const flushed = await feishu.flushOutbox();
      console.log(JSON.stringify({ target, testRes, flushed }, null, 2));
      return;
    }
    if (cmd === 'status') {
      console.log(JSON.stringify({
        dataDir: storage.directory,
        projects: core.projects.list(),
        harnesses: core.harnesses.list(),
        agents: core.agents.list(),
        pendingApprovals: core.listPendingTodos(),
      }, null, 2));
      return;
    }

    if (cmd === 'project' && sub === 'add') {
      const target = positionals[2];
      if (!target) throw new Error('Usage: project add <absPath> --allow <root>');
      const project = await core.registerProject(target, values.name);
      console.log(JSON.stringify(project, null, 2));
      return;
    }

    if (cmd === 'harness' && sub === 'add') {
      if (!values.kind || !values.name || !values.bin) {
        throw new Error('Usage: harness add --kind <acp|proposal|fake> --name <name> --bin <binOrUrl>');
      }
      const harness = core.harnesses.create({
        id: values.id,
        adapterKind: values.kind as AdapterKind,
        name: values.name,
        binOrUrl: values.bin,
        args: values.args ? values.args.split(',').filter(Boolean) : [],
        envRefs: values['env-refs'] ? values['env-refs'].split(',').filter(Boolean) : [],
      });
      console.log(JSON.stringify(harness, null, 2));
      return;
    }

    if (cmd === 'harness' && sub === 'probe') {
      const harnessId = positionals[2];
      if (!harnessId) throw new Error('Usage: harness probe <harnessId> [--timeout <ms>]');
      const result = await core.probeHarnessCapabilities(harnessId, {
        timeoutMs: values.timeout ? Number(values.timeout) : undefined,
      });
      console.log(JSON.stringify(result, null, 2));
      if (!result.report.ok) process.exitCode = 1;
      return;
    }

    if (cmd === 'agent' && sub === 'add') {
      if (!values.project || !values.name || !values.harness) {
        throw new Error('Usage: agent add --project <id> --name <name> --harness <id>');
      }
      const agent = core.agents.create({
        projectId: values.project,
        name: values.name,
        defaultHarnessId: values.harness,
        instructions: values.instructions ?? '',
      });
      console.log(JSON.stringify(agent, null, 2));
      return;
    }

    if (cmd === 'task' && sub === 'submit') {
      if (!values.project || !values.title || !values.desc) {
        throw new Error('Usage: task submit --project <id> --title <t> --desc <d>');
      }
      const res = await core.submitTask({
        projectId: values.project,
        title: values.title,
        description: values.desc,
        harnessId: values.harness,
        agentId: values.agent,
        paths: values.paths ? values.paths.split(',').filter(Boolean) : undefined,
        acceptanceKind: values['acceptance-kind'] as AcceptanceKind | undefined,
      }, `cli-${randomUUID()}`);
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (cmd === 'approval' && sub === 'list') {
      console.log(JSON.stringify(core.listPendingTodos(), null, 2));
      return;
    }

    if (cmd === 'approval' && sub === 'decide') {
      const [id, digest, decision] = [positionals[2], positionals[3], positionals[4]];
      if (!id || !digest || (decision !== 'approve' && decision !== 'reject')) {
        throw new Error('Usage: approval decide <id> <digest> <approve|reject>');
      }
      const row = core.decideApproval(id, digest, decision, 'cli-owner', values.feedback);
      console.log(JSON.stringify(row, null, 2));
      return;
    }

    if (cmd === 'run' && sub === 'diff') {
      const runId = positionals[2];
      if (!runId) throw new Error('Usage: run diff <runId>');
      console.log(JSON.stringify(await core.getRunDiff(runId), null, 2));
      return;
    }

    if (cmd === 'run' && sub === 'patch') {
      const runId = positionals[2];
      if (!runId) throw new Error('Usage: run patch <runId> [--out <file>]');
      const exported = await core.exportRunPatch(runId);
      if (values.out) {
        writeFileSync(values.out, exported.patch, 'utf8');
        console.log(JSON.stringify({ written: values.out, runBase: exported.runBase, treeSha: exported.treeSha, changedFiles: exported.changedFiles }, null, 2));
      } else {
        process.stdout.write(exported.patch);
      }
      return;
    }

    if (cmd === 'run' && sub === 'apply-branch') {
      const runId = positionals[2];
      if (!runId) throw new Error('Usage: run apply-branch <runId> [--branch <name>] [--auto-accept]');
      const applied = await core.applyRunToBranch(runId, {
        branchName: values.branch,
        autoAccept: Boolean(values['auto-accept']),
      });
      console.log(JSON.stringify(applied, null, 2));
      return;
    }

    if (cmd === 'eval' && sub === 'suite-create') {
      if (!values.project || !values.name || !values.file) {
        throw new Error('Usage: eval suite-create --project <id> --name <name> --file <cases.json>');
      }
      const parsed = JSON.parse(readFileSync(values.file, 'utf8')) as { description?: string; cases: unknown[] } | unknown[];
      const cases = Array.isArray(parsed) ? parsed : parsed.cases;
      const description = Array.isArray(parsed) ? '' : (parsed.description ?? '');
      const created = core.evals.createSuite({
        projectId: values.project,
        name: values.name,
        description,
        cases: cases as Parameters<typeof core.evals.createSuite>[0]['cases'],
      });
      console.log(JSON.stringify(created, null, 2));
      return;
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
      const started = await core.evals.runBatch(suiteId, {
        variants,
        maxSlots: values['max-slots'] ? Number(values['max-slots']) : 1,
        createdBy: 'cli-owner',
      });
      if (values.wait) {
        await core.waitForIdle(180_000);
        const report = await core.evals.getBatchReport(started.batch.id);
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(JSON.stringify(started, null, 2));
      }
      return;
    }

    if (cmd === 'eval' && sub === 'report') {
      const batchId = positionals[2];
      if (!batchId) throw new Error('Usage: eval report <batchId>');
      console.log(JSON.stringify(await core.evals.getBatchReport(batchId), null, 2));
      return;
    }

    if (cmd === 'eval' && sub === 'cancel') {
      const batchId = positionals[2];
      if (!batchId) throw new Error('Usage: eval cancel <batchId>');
      console.log(JSON.stringify(core.evals.cancelBatch(batchId, 'cli-owner'), null, 2));
      return;
    }

    throw new Error(`Unknown command: ${positionals.join(' ')}`);
  } finally {
    await core.shutdown();
    storage.close();
  }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
