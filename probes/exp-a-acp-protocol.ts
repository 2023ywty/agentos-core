import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { config as loadEnv } from 'dotenv';
import { probeAcpBinary } from '../src/runtime/capability-prober.js';

async function main(): Promise<void> {
  loadEnv({ path: join(process.cwd(), '.env'), quiet: true });
  const { values } = parseArgs({
    options: {
      harness: { type: 'string' },
      cmd: { type: 'string' },
      args: { type: 'string' },
      'env-refs': { type: 'string' },
      model: { type: 'string' },
    },
  });

  if (!values.harness || !values.cmd) {
    console.log('Usage: npm.cmd run probe:acp -- --harness <id> --cmd <binary> [--args a,b] [--env-refs KEY] [--model model]');
    return;
  }

  const report = await probeAcpBinary({
    harnessId: values.harness,
    command: values.cmd,
    args: values.args ? values.args.split(',').filter(Boolean) : [],
    envRefs: values['env-refs'] ? values['env-refs'].split(',').filter(Boolean) : [],
    wantedModel: values.model,
    artifactDir: join(process.cwd(), 'probes', 'artifacts'),
  });
  console.log(JSON.stringify(report, null, 2));
  console.log('\n--- SQL INSERT ---\n' + report.sqlInsert);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
