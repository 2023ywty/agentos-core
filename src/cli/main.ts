import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { config as loadEnv } from 'dotenv';
import { startServer } from '../api/server.js';
import { ControlPlane } from '../core/control-plane.js';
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
    '  serve [--allow <root> ...] [--data-dir <dir>] [--port 8765] [--max-concurrent-runs 3] [--env-file .env]',
    '  status [--data-dir <dir>]',
    '  project add <absPath> [--allow <root> ...] [--name <name>] [--data-dir <dir>]',
    '  harness add --id <id> --kind <acp|proposal|fake> --name <name> --bin <binOrUrl> [--args a,b] [--env-refs KEY]',
    '  agent add --project <id> --name <name> --harness <id> [--instructions <text>]',
    '  task submit --project <id> --title <t> --desc <d> [--harness <id>] [--agent <id>] [--paths a,b] [--acceptance-kind byte-review|evidence-review]',
    '  approval list [--data-dir <dir>]',
    '  approval decide <id> <digest> <approve|reject> [--feedback <tag>]',
    '  run diff <runId> [--data-dir <dir>]',
    '  run patch <runId> [--out <file>] [--data-dir <dir>]',
    '  run apply-branch <runId> [--branch <name>] [--auto-accept] [--data-dir <dir>]',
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
    },
  });

  if (values.help || positionals.length === 0) {
    printHelp();
    return;
  }

  if (values['env-file']) {
    const res = loadEnv({ path: values['env-file'], quiet: true });
    if (res.error) throw res.error;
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

  if (cmd === 'serve') {
    const port = values.port ? Number(values.port) : 8765;
    const handle = await startServer(core, { port });
    console.log(`AgentOS Workbench: ${handle.origin}/#access=${handle.token}`);
    console.log(`Access Token: ${handle.token}`);
    console.log(`Data Dir: ${storage.directory}`);
    let closing = false;
    const shutdown = async () => {
      if (closing) return;
      closing = true;
      await handle.close();
      await core.shutdown();
      storage.close();
    };
    process.once('SIGINT', () => { void shutdown(); });
    process.once('SIGTERM', () => { void shutdown(); });
    return;
  }

  try {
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
