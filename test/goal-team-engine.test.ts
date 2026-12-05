import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { startServer } from '../src/api/server.js';
import { FeishuChannelService } from '../src/channels/feishu/service.js';
import { ControlPlane } from '../src/core/control-plane.js';
import {
  collectDownstreamIds,
  computeReadyNodeIds,
  validateBlueprintNodes,
} from '../src/core/goals/dag.js';
import {
  classifyNodeFailure,
  decideNodeFailureAction,
  normalizeGoalBudget,
} from '../src/core/goals/failure-policy.js';
import type { GoalDetailView } from '../src/core/goals/service.js';
import { CoreError } from '../src/domain/errors.js';
import type { GoalBlueprintNodeInput } from '../src/domain/types.js';
import { RuntimeAdapterRegistry } from '../src/runtime/adapter.js';
import { FakeDeterministicAdapter } from '../src/runtime/fake-adapter.js';
import { openStorage } from '../src/storage/database.js';
import {
  APPLICATION_ID,
  assertStorageSchema,
  migrateSchema,
  migrations,
  SCHEMA_VERSION,
} from '../src/storage/schema.js';
import { runGit } from '../src/workspace/safe-git.js';

async function initTempGitRepo(root: string): Promise<string> {
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  await runGit(repo, ['init', '-b', 'main']);
  await runGit(repo, ['config', 'user.name', 'Test User']);
  await runGit(repo, ['config', 'user.email', 'test@local']);
  writeFileSync(join(repo, 'README.md'), '# Goal Demo\nMulti-agent goal team test repo.\n', 'utf8');
  writeFileSync(join(repo, 'src-index.ts'), 'export const version = 1;\n', 'utf8');
  await runGit(repo, ['add', '.']);
  await runGit(repo, ['commit', '-m', 'init']);
  return repo;
}

describe('v1.1-a: Multi-Agent Goal Team Engine', () => {
  it('upgrades a live v5 SQLite database to v6 (33 STRICT tables) without losing existing rows and enforces DAG edge invariants', () => {
    assert.equal(SCHEMA_VERSION, 6);
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('PRAGMA foreign_keys = ON;');
      for (let i = 0; i < 5; i += 1) {
        db.exec(migrations[i]!);
        db.exec(`PRAGMA user_version = ${i + 1}`);
      }
      db.exec(`PRAGMA application_id = ${APPLICATION_ID}`);
      db.prepare(`
        INSERT INTO projects (id, slug, name, workspace_root, status, version, created_at, updated_at, truth_profile_json)
        VALUES ('p-v5', 'p-v5', 'Existing v5 Project', '/tmp/v5', 'active', 3, 1000, 1000, '{"notifyMode":"all"}')
      `).run();

      migrateSchema(db);
      assert.equal(assertStorageSchema(db), 6);

      const countRow = db
        .prepare("SELECT COUNT(*) AS cnt FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .get() as { cnt: number };
      assert.equal(Number(countRow.cnt), 33);

      const proj = db.prepare('SELECT name, version, truth_profile_json FROM projects WHERE id = ?').get('p-v5') as {
        name: string;
        version: number;
        truth_profile_json: string;
      };
      assert.equal(proj.name, 'Existing v5 Project');
      assert.equal(proj.version, 3);
      assert.equal(proj.truth_profile_json, '{"notifyMode":"all"}');

      // Insert two goals and verify self-loop CHECK and cross-goal composite FK rejection
      db.prepare(`
        INSERT INTO goals (id, project_id, title, objective, base_sha, state, budget_json, version, dispatch_paused, created_at)
        VALUES ('g1', 'p-v5', 'G1', 'obj', 'abc', 'drafting', '{}', 1, 0, 1000),
               ('g2', 'p-v5', 'G2', 'obj', 'abc', 'drafting', '{}', 1, 0, 1000)
      `).run();
      db.prepare("INSERT INTO harnesses VALUES ('h-fake', 'fake', 1, 1, 1000)").run();
      db.prepare(`
        INSERT INTO goal_nodes (id, goal_id, ordinal, node_key, title, objective, deliverable, output_mode, criticality, context_mode, harness_id, acceptance_kind, scope_hints_json, checks_json, state, attempt_count, rework_count, created_at)
        VALUES ('n1', 'g1', 0, 'a', 'A', 'obj', '', 'artifact', 'critical', 'isolated', 'h-fake', 'evidence-review', '[]', '[]', 'pending', 0, 0, 1000),
               ('n2', 'g2', 0, 'b', 'B', 'obj', '', 'artifact', 'critical', 'isolated', 'h-fake', 'evidence-review', '[]', '[]', 'pending', 0, 0, 1000)
      `).run();

      // Self-loop rejected by CHECK(from_node_id != to_node_id)
      assert.throws(() => {
        db.prepare("INSERT INTO goal_node_edges (goal_id, from_node_id, to_node_id) VALUES ('g1', 'n1', 'n1')").run();
      });
      // Cross-goal edge rejected by composite FK (goal_id, to_node_id)
      assert.throws(() => {
        db.prepare("INSERT INTO goal_node_edges (goal_id, from_node_id, to_node_id) VALUES ('g1', 'n1', 'n2')").run();
      });
    } finally {
      db.close();
    }
  });

  it('validates multi-layer DAG blueprints and rejects self-loops, cycles, unknown deps, and node overflow with 422', () => {
    const valid = validateBlueprintNodes([
      { nodeKey: 'scan-a', title: 'Scan A', objective: 'Check module A', harnessId: 'h1', outputMode: 'artifact' },
      { nodeKey: 'scan-b', title: 'Scan B', objective: 'Check module B', harnessId: 'h1', outputMode: 'artifact' },
      { nodeKey: 'design', title: 'Design', objective: 'Draft plan', harnessId: 'h1', dependsOn: ['scan-a', 'scan-b'] },
      { nodeKey: 'impl', title: 'Impl', objective: 'Write code', harnessId: 'h1', dependsOn: ['design'] },
    ]);
    assert.deepEqual(valid.topoOrder, ['scan-a', 'scan-b', 'design', 'impl']);
    assert.equal(valid.layers.get('scan-a'), 0);
    assert.equal(valid.layers.get('scan-b'), 0);
    assert.equal(valid.layers.get('design'), 1);
    assert.equal(valid.layers.get('impl'), 2);

    const expect422 = (fn: () => unknown, pattern: RegExp) => {
      assert.throws(fn, (err: unknown) => {
        assert.ok(err instanceof CoreError);
        assert.equal(err.status, 422);
        assert.match(err.message, pattern);
        return true;
      });
    };

    // Self-loop
    expect422(
      () => validateBlueprintNodes([
        { nodeKey: 'self', title: 'Self', objective: 'loop', harnessId: 'h1', dependsOn: ['self'] },
      ]),
      /depend on itself/i,
    );

    // 3-node cycle
    expect422(
      () => validateBlueprintNodes([
        { nodeKey: 'a', title: 'A', objective: 'a', harnessId: 'h1', dependsOn: ['c'] },
        { nodeKey: 'b', title: 'B', objective: 'b', harnessId: 'h1', dependsOn: ['a'] },
        { nodeKey: 'c', title: 'C', objective: 'c', harnessId: 'h1', dependsOn: ['b'] },
      ]),
      /cycle/i,
    );

    // Unknown dep
    expect422(
      () => validateBlueprintNodes([
        { nodeKey: 'a', title: 'A', objective: 'a', harnessId: 'h1', dependsOn: ['ghost'] },
      ]),
      /unknown/i,
    );

    // Overflow maxNodes
    const thirteen: GoalBlueprintNodeInput[] = Array.from({ length: 13 }, (_, i) => ({
      nodeKey: `n${i}`,
      title: `Node ${i}`,
      objective: 'work',
      harnessId: 'h1',
    }));
    expect422(() => validateBlueprintNodes(thirteen, 12), /maxNodes/i);

    // computeReadyNodeIds & collectDownstreamIds
    const nodes = [
      { id: '1', ordinal: 0, state: 'succeeded' as const },
      { id: '2', ordinal: 1, state: 'degraded' as const },
      { id: '3', ordinal: 2, state: 'pending' as const },
      { id: '4', ordinal: 3, state: 'pending' as const },
      { id: '5', ordinal: 4, state: 'skipped' as const },
    ];
    const edges = [
      { from_node_id: '1', to_node_id: '3' },
      { from_node_id: '2', to_node_id: '3' },
      { from_node_id: '3', to_node_id: '4' },
      { from_node_id: '5', to_node_id: '4' },
    ];
    assert.deepEqual(computeReadyNodeIds(nodes, edges), ['3']);
    assert.deepEqual(collectDownstreamIds('1', edges).sort(), ['3', '4']);
  });

  it('implements all 10 deterministic branches of the 2 × 5 failure policy matrix with strictly zero retries on safety/budget', () => {
    const budget = normalizeGoalBudget(undefined, 4);
    assert.equal(budget.goalMaxSlots, 2);
    assert.equal(budget.maxNodes, 12);
    assert.equal(budget.maxTransientRetries, 1);
    assert.equal(budget.maxReworkAttempts, 1);
    assert.equal(budget.maxConflictResolveRounds, 2);
    assert.equal(normalizeGoalBudget({ maxNodes: 99, goalMaxSlots: 10 }, 3).maxNodes, 20);
    assert.equal(normalizeGoalBudget({ maxNodes: 99, goalMaxSlots: 10 }, 3).goalMaxSlots, 3);

    // Classification checks
    assert.equal(classifyNodeFailure({ runState: 'failed', auditDenialCount: 1, approvalRejectedOrExpired: false }), 'safety_denied');
    assert.equal(classifyNodeFailure({ runState: 'failed', auditDenialCount: 0, approvalRejectedOrExpired: true }), 'safety_denied');
    assert.equal(classifyNodeFailure({ runState: 'cancelled', auditDenialCount: 0, approvalRejectedOrExpired: false }), 'budget_or_cancelled');
    assert.equal(classifyNodeFailure({ runState: 'succeeded', truthVerdict: 'red', auditDenialCount: 0, approvalRejectedOrExpired: false }), 'truth_failed');
    assert.equal(classifyNodeFailure({ runState: 'failed', errorText: 'HTTP 429 rate limit', auditDenialCount: 0, approvalRejectedOrExpired: false }), 'transient');
    assert.equal(classifyNodeFailure({ runState: 'succeeded', isMergeConflict: true, auditDenialCount: 0, approvalRejectedOrExpired: false }), 'conflict');

    // 1. critical × transient (first -> retry with fallback; exhausted -> failed + blockDownstream)
    const ct1 = decideNodeFailureAction({ criticality: 'critical', category: 'transient', transientRetriesUsed: 0, reworkAttemptsUsed: 0, budget, hasFallbackHarness: true });
    assert.equal(ct1.kind, 'retry');
    assert.equal(ct1.useFallbackHarness, true);
    const ct2 = decideNodeFailureAction({ criticality: 'critical', category: 'transient', transientRetriesUsed: 1, reworkAttemptsUsed: 0, budget, hasFallbackHarness: true });
    assert.equal(ct2.kind, 'terminal');
    assert.equal(ct2.nextNodeState, 'failed');
    assert.equal(ct2.blockDownstream, true);
    assert.equal(ct2.notifyLevel, 'high');

    // 2. optional × transient (first -> retry; exhausted -> degraded, no block, silent)
    const ot1 = decideNodeFailureAction({ criticality: 'optional', category: 'transient', transientRetriesUsed: 0, reworkAttemptsUsed: 0, budget, hasFallbackHarness: false });
    assert.equal(ot1.kind, 'retry');
    const ot2 = decideNodeFailureAction({ criticality: 'optional', category: 'transient', transientRetriesUsed: 1, reworkAttemptsUsed: 0, budget, hasFallbackHarness: false });
    assert.equal(ot2.kind, 'terminal');
    assert.equal(ot2.nextNodeState, 'degraded');
    assert.equal(ot2.blockDownstream, false);
    assert.equal(ot2.notifyLevel, 'silent');

    // 3. critical × truth_failed (first -> rework; exhausted -> failed + blockDownstream)
    const cr1 = decideNodeFailureAction({ criticality: 'critical', category: 'truth_failed', transientRetriesUsed: 0, reworkAttemptsUsed: 0, budget, hasFallbackHarness: false });
    assert.equal(cr1.kind, 'rework');
    const cr2 = decideNodeFailureAction({ criticality: 'critical', category: 'truth_failed', transientRetriesUsed: 0, reworkAttemptsUsed: 1, budget, hasFallbackHarness: false });
    assert.equal(cr2.kind, 'terminal');
    assert.equal(cr2.nextNodeState, 'failed');
    assert.equal(cr2.blockDownstream, true);

    // 4. optional × truth_failed (0 rework -> immediate degraded, silent)
    const or1 = decideNodeFailureAction({ criticality: 'optional', category: 'truth_failed', transientRetriesUsed: 0, reworkAttemptsUsed: 0, budget, hasFallbackHarness: false });
    assert.equal(or1.kind, 'terminal');
    assert.equal(or1.nextNodeState, 'degraded');
    assert.equal(or1.blockDownstream, false);
    assert.equal(or1.notifyLevel, 'silent');

    // 5. critical × conflict (rounds < 2 -> ai_resolve_conflict; exhausted -> failed + pause + high)
    const cc1 = decideNodeFailureAction({ criticality: 'critical', category: 'conflict', transientRetriesUsed: 0, reworkAttemptsUsed: 0, conflictRoundsUsed: 1, budget, hasFallbackHarness: false });
    assert.equal(cc1.kind, 'ai_resolve_conflict');
    const cc2 = decideNodeFailureAction({ criticality: 'critical', category: 'conflict', transientRetriesUsed: 0, reworkAttemptsUsed: 0, conflictRoundsUsed: 2, budget, hasFallbackHarness: false });
    assert.equal(cc2.kind, 'terminal');
    assert.equal(cc2.nextNodeState, 'failed');
    assert.equal(cc2.pauseGoalDispatch, true);

    // 6. optional × conflict (exhausted -> degraded, does NOT pause dispatch)
    const oc2 = decideNodeFailureAction({ criticality: 'optional', category: 'conflict', transientRetriesUsed: 0, reworkAttemptsUsed: 0, conflictRoundsUsed: 2, budget, hasFallbackHarness: false });
    assert.equal(oc2.kind, 'terminal');
    assert.equal(oc2.nextNodeState, 'degraded');
    assert.equal(oc2.pauseGoalDispatch, false);

    // 7 & 8. critical/optional × safety_denied -> STRICTLY 0 retries!
    const cs = decideNodeFailureAction({ criticality: 'critical', category: 'safety_denied', transientRetriesUsed: 0, reworkAttemptsUsed: 0, budget, hasFallbackHarness: true });
    assert.equal(cs.kind, 'terminal');
    assert.equal(cs.nextNodeState, 'blocked_safety');
    assert.equal(cs.pauseGoalDispatch, true);
    assert.equal(cs.notifyLevel, 'high');

    const os = decideNodeFailureAction({ criticality: 'optional', category: 'safety_denied', transientRetriesUsed: 0, reworkAttemptsUsed: 0, budget, hasFallbackHarness: true });
    assert.equal(os.kind, 'terminal');
    assert.equal(os.nextNodeState, 'blocked_safety');
    assert.equal(os.pauseGoalDispatch, false);
    assert.equal(os.notifyLevel, 'high');

    // 9 & 10. critical/optional × budget_or_cancelled -> STRICTLY 0 retries + haltGoal!
    for (const crit of ['critical', 'optional'] as const) {
      const bc = decideNodeFailureAction({ criticality: crit, category: 'budget_or_cancelled', transientRetriesUsed: 0, reworkAttemptsUsed: 0, budget, hasFallbackHarness: true });
      assert.equal(bc.kind, 'terminal');
      assert.equal(bc.nextNodeState, 'failed');
      assert.equal(bc.haltGoal, true);
      assert.equal(bc.pauseGoalDispatch, true);
    }
  });

  it('runs end-to-end plan -> edit (409 lock) -> approve -> slot cap -> context isolation -> optional degrade -> Feishu spam suppression -> accept', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-goal-e2e-'));
    const dataDir = join(root, 'data');
    const feishuMessages: unknown[] = [];

    // Mock Feishu server to assert routine goal child task.review_required spam is suppressed
    const mockFeishuServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
        if (req.url?.includes('/auth/v3/tenant_access_token')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 0, tenant_access_token: 'mock-tok', expire: 7200 }));
          return;
        }
        feishuMessages.push({ url: req.url, body });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { message_id: `om_${feishuMessages.length}` } }));
      });
    });

    await new Promise<void>((resolve) => mockFeishuServer.listen(0, '127.0.0.1', resolve));
    const feishuAddr = mockFeishuServer.address();
    const feishuBaseUrl = `http://127.0.0.1:${typeof feishuAddr === 'object' && feishuAddr ? feishuAddr.port : 0}`;

    const storage = openStorage(dataDir);
    const fake = new FakeDeterministicAdapter();
    const registry = new RuntimeAdapterRegistry();
    registry.register(fake);

    const core = new ControlPlane(storage, registry, {
      allowedRoots: [root],
      maxConcurrentRuns: 4,
      autoStartTimer: false,
    });
    const feishu = new FeishuChannelService(core, {
      appId: 'cli_test',
      appSecret: 'sec_test',
      baseUrl: feishuBaseUrl,
      enableLongConn: false,
    });
    feishu.setTarget({ receiveId: 'oc_test_chat', receiveIdType: 'chat_id', ownerOpenId: 'ou_owner' });

    const server = await startServer(core, { port: 0, feishu });
    const headers = {
      Authorization: `Bearer ${server.token}`,
      'Content-Type': 'application/json',
    };

    try {
      const repo = await initTempGitRepo(root);
      const project = await core.registerProject(repo, 'goal-demo');

      core.harnesses.create({ id: 'planner-h', adapterKind: 'fake', name: 'Planner', binOrUrl: 'fake' });
      core.harnesses.create({ id: 'worker-h', adapterKind: 'fake', name: 'Worker', binOrUrl: 'fake' });
      core.harnesses.create({ id: 'flaky-h', adapterKind: 'fake', name: 'Flaky', binOrUrl: 'fake' });

      // Planner returns 4-node semantic DAG JSON
      fake.setHarnessScript('planner-h', {
        summary: JSON.stringify({
          summary: 'Decomposed into 2 isolated parallel audits, 1 optional flaky check, and 1 downstream workspace impl.',
          nodes: [
            {
              nodeKey: 'audit-a',
              title: 'Audit Auth',
              objective: 'Inspect auth invariants [NODE:audit-a]',
              deliverable: 'Auth findings summary',
              outputMode: 'artifact',
              criticality: 'critical',
              contextMode: 'isolated',
              harnessId: 'worker-h',
            },
            {
              nodeKey: 'audit-b',
              title: 'Audit Storage',
              objective: 'Inspect storage invariants [NODE:audit-b]',
              deliverable: 'Storage findings summary',
              outputMode: 'artifact',
              criticality: 'critical',
              contextMode: 'isolated',
              harnessId: 'worker-h',
            },
            {
              nodeKey: 'opt-bench',
              title: 'Optional Microbench',
              objective: 'Run microbench [NODE:opt-bench]',
              deliverable: 'Latency table',
              outputMode: 'artifact',
              criticality: 'optional',
              contextMode: 'isolated',
              harnessId: 'flaky-h',
            },
            {
              nodeKey: 'impl-c',
              title: 'Implement Synthesis',
              objective: 'Apply fix based on upstream audits [NODE:impl-c]',
              deliverable: 'Updated src-index.ts',
              outputMode: 'workspace',
              criticality: 'critical',
              contextMode: 'upstream-summary',
              dependsOn: ['audit-a', 'audit-b'],
              harnessId: 'worker-h',
            },
          ],
        }),
        steps: [{ op: 'message', text: 'planned' }],
      });

      const promptsByNode = new Map<string, string>();
      let inFlight = 0;
      let peakInFlight = 0;

      // Wrap adapter run timing via FakeScript function
      fake.setHarnessScript('worker-h', (input) => {
        if (input.instruction.includes('[NODE:audit-a]')) {
          promptsByNode.set('audit-a', input.instruction);
          return {
            summary: 'SECRET_TOKEN_ALPHA: auth invariant verified',
            steps: [{ op: 'delay', ms: 40 }, { op: 'message', text: 'audit-a done' }],
          };
        }
        if (input.instruction.includes('[NODE:audit-b]')) {
          promptsByNode.set('audit-b', input.instruction);
          return {
            summary: 'SECRET_TOKEN_BETA: storage invariant verified',
            steps: [{ op: 'delay', ms: 40 }, { op: 'message', text: 'audit-b done' }],
          };
        }
        promptsByNode.set('impl-c', input.instruction);
        return {
          summary: 'Implemented src-index.ts v2 cleanly',
          steps: [
            { op: 'write_file', path: 'src-index.ts', content: 'export const version = 2;\n' },
          ],
        };
      });

      let flakyAttempts = 0;
      fake.setHarnessScript('flaky-h', () => {
        flakyAttempts += 1;
        return {
          steps: [
            { op: 'delay', ms: 20 },
            { op: 'fail', message: `HTTP 503 temporary outage #${flakyAttempts}` },
          ],
        };
      });

      // Sample concurrency on goal events
      const origRun = fake.run.bind(fake);
      fake.run = async (input) => {
        if (input.harnessRevision.harnessId !== 'planner-h') {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
        }
        try {
          return await origRun(input);
        } finally {
          if (input.harnessRevision.harnessId !== 'planner-h') {
            inFlight -= 1;
          }
        }
      };

      // 1. Create goal draft via REST
      const createRes = await fetch(`${server.origin}/api/v1/goals`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          projectId: project.id,
          title: 'Harden Core Modules',
          objective: 'Audit auth & storage in parallel, then update src-index.ts.',
          plannerHarnessId: 'planner-h',
          budget: { goalMaxSlots: 2, maxTransientRetries: 1 },
        }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as GoalDetailView;
      assert.equal(created.goal.state, 'drafting');
      assert.equal(created.goal.version, 1);

      // 2. Plan via Commander
      const planRes = await fetch(`${server.origin}/api/v1/goals/${created.goal.id}/plan`, {
        method: 'POST',
        headers,
        body: JSON.stringify({}),
      });
      assert.equal(planRes.status, 200);
      const planned = (await planRes.json()) as { detail: GoalDetailView; plannerSummary: string };
      assert.equal(planned.detail.goal.state, 'awaiting_approval');
      assert.equal(planned.detail.nodes.length, 4);

      const currentVersion = planned.detail.goal.version;
      const mappedNodes = planned.detail.nodes.map((n) => ({
        nodeKey: n.node_key,
        title: n.node_key === 'impl-c' ? 'Implement Synthesis (Edited)' : n.title,
        objective: n.objective,
        deliverable: n.deliverable,
        outputMode: n.output_mode,
        criticality: n.criticality,
        contextMode: n.context_mode,
        dependsOn: n.dependsOnKeys,
        harnessId: n.harness_id,
        acceptanceKind: n.acceptance_kind,
      }));

      // 3. Stale optimistic lock version -> 409
      const staleRes = await fetch(`${server.origin}/api/v1/goals/${created.goal.id}/blueprint`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ version: currentVersion + 99, nodes: mappedNodes }),
      });
      assert.equal(staleRes.status, 409);

      // Valid blueprint edit -> increments version
      const editRes = await fetch(`${server.origin}/api/v1/goals/${created.goal.id}/blueprint`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ version: currentVersion, nodes: mappedNodes }),
      });
      assert.equal(editRes.status, 200);
      const edited = (await editRes.json()) as GoalDetailView;
      assert.equal(edited.goal.version, currentVersion + 1);
      assert.equal(edited.nodes.find((n) => n.node_key === 'impl-c')?.title, 'Implement Synthesis (Edited)');

      // 4. Approve and start
      const approveRes = await fetch(`${server.origin}/api/v1/goals/${created.goal.id}/approve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ version: edited.goal.version }),
      });
      assert.equal(approveRes.status, 200);

      // 5. Wait for goal to settle
      const settled = await core.goals.waitForGoalSettled(created.goal.id, 20_000);
      assert.equal(settled.goal.state, 'review_required');

      // Concurrency cap obeyed (`goalMaxSlots = 2` despite global `maxConcurrentRuns = 4`)
      assert.ok(peakInFlight <= 2, `Expected peakInFlight <= 2, got ${peakInFlight}`);

      // Optional branch retried once then degraded without blocking critical path
      const optNode = settled.nodes.find((n) => n.node_key === 'opt-bench')!;
      assert.equal(optNode.state, 'degraded');
      assert.equal(optNode.attempt_count, 2);
      assert.equal(flakyAttempts, 2);

      // Critical nodes all succeeded
      assert.equal(settled.nodes.find((n) => n.node_key === 'audit-a')?.state, 'succeeded');
      assert.equal(settled.nodes.find((n) => n.node_key === 'audit-b')?.state, 'succeeded');
      const implNode = settled.nodes.find((n) => n.node_key === 'impl-c')!;
      assert.equal(implNode.state, 'succeeded');
      assert.ok(implNode.result_tree_sha, 'Workspace node must capture result_tree_sha');

      // Context isolation verified!
      assert.ok(!promptsByNode.get('audit-a')!.includes('SECRET_TOKEN_BETA'));
      assert.ok(!promptsByNode.get('audit-b')!.includes('SECRET_TOKEN_ALPHA'));
      assert.ok(promptsByNode.get('impl-c')!.includes('SECRET_TOKEN_ALPHA'));
      assert.ok(promptsByNode.get('impl-c')!.includes('SECRET_TOKEN_BETA'));

      // Summary markdown highlights degradation
      assert.ok(settled.goal.summary_markdown);
      assert.match(settled.goal.summary_markdown, /opt-bench/);
      assert.match(settled.goal.summary_markdown, /degraded/i);

      // Feishu routine goal-child task.review_required spam is suppressed
      await feishu.flushOutbox();
      assert.equal(feishuMessages.length, 0, 'Goal child task.review_required notifications must be suppressed');

      // Overview exposes goals list
      const ovRes = await fetch(`${server.origin}/api/v1/overview`, { headers });
      assert.equal(ovRes.status, 200);
      const ov = (await ovRes.json()) as { goals: Array<{ id: string }> };
      assert.ok(ov.goals.some((g) => g.id === created.goal.id));

      // Accept goal -> completed
      const accRes = await fetch(`${server.origin}/api/v1/goals/${created.goal.id}/accept`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ decidedBy: 'test-owner' }),
      });
      assert.equal(accRes.status, 200);
      const accepted = (await accRes.json()) as GoalDetailView;
      assert.equal(accepted.goal.state, 'completed');

      // Static asset & strict CSP audit on goals.js
      const jsRes = await fetch(`${server.origin}/js/views/goals.js`);
      assert.equal(jsRes.status, 200);
      assert.match(jsRes.headers.get('content-security-policy') ?? '', /style-src 'self'/);
      const src = readFileSync(join(process.cwd(), 'src', 'api', 'public', 'js', 'views', 'goals.js'), 'utf8');
      assert.ok(!/\.innerHTML\b/.test(src), 'goals.js must never assign/read .innerHTML');
      assert.ok(!/\.outerHTML\b/.test(src), 'goals.js must never assign/read .outerHTML');
      assert.ok(!/\.setAttribute\(\s*['"]style['"]/.test(src), 'goals.js must never set inline style attributes');
      assert.ok(!/\.style\./.test(src), 'goals.js must never mutate element.style directly');
    } finally {
      feishu.stop();
      await server.close();
      await core.shutdown();
      storage.close();
      await new Promise<void>((resolve) => mockFeishuServer.close(() => resolve()));
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('halts dispatch with ZERO retries on critical safety_denied, blocks downstream, and recovers via retryNode / skipNode', async () => {
    const root = mkdtempSync(join(tmpdir(), 'agentos-goal-safety-'));
    const dataDir = join(root, 'data');
    const storage = openStorage(dataDir);
    const fake = new FakeDeterministicAdapter();
    const registry = new RuntimeAdapterRegistry();
    registry.register(fake);
    const core = new ControlPlane(storage, registry, {
      allowedRoots: [root],
      maxConcurrentRuns: 2,
      autoStartTimer: false,
    });

    try {
      const repo = await initTempGitRepo(root);
      const project = await core.registerProject(repo, 'safety-demo');
      core.harnesses.create({ id: 'h-sec', adapterKind: 'fake', name: 'Sec', binOrUrl: 'fake' });
      core.harnesses.create({ id: 'h-ok', adapterKind: 'fake', name: 'Ok', binOrUrl: 'fake' });

      let secCalls = 0;
      fake.setHarnessScript('h-sec', () => {
        secCalls += 1;
        return {
          steps: [{ op: 'fail', message: 'file_scope: path outside allowlist' }],
        };
      });
      fake.setHarnessScript('h-ok', {
        summary: 'Recovered cleanly',
        steps: [{ op: 'message', text: 'safe output' }],
      });

      const created = await core.goals.createGoal({
        projectId: project.id,
        title: 'Safety Gate Goal',
        objective: 'Verify safety_denied never retries.',
        budget: { goalMaxSlots: 1, maxTransientRetries: 2 },
        nodes: [
          {
            nodeKey: 'gate-step',
            title: 'Critical Gate Step',
            objective: 'Attempt unsafe write',
            outputMode: 'artifact',
            criticality: 'critical',
            harnessId: 'h-sec',
          },
          {
            nodeKey: 'downstream-step',
            title: 'Downstream Step',
            objective: 'Depends on gate-step',
            outputMode: 'artifact',
            criticality: 'critical',
            dependsOn: ['gate-step'],
            harnessId: 'h-ok',
          },
          {
            nodeKey: 'sibling-step',
            title: 'Queued Sibling',
            objective: 'Should stay un-dispatched while dispatch_paused=1',
            outputMode: 'artifact',
            criticality: 'optional',
            harnessId: 'h-ok',
          },
        ],
      });

      await core.goals.approveAndStart(created.goal.id, created.goal.version);
      const failed = await core.goals.waitForGoalSettled(created.goal.id, 15_000);

      assert.equal(secCalls, 1, 'safety_denied MUST NEVER retry (expected strictly 1 call)');
      assert.equal(failed.goal.state, 'partial_failed');
      assert.equal(failed.goal.dispatch_paused, 1);

      const gateNode = failed.nodes.find((n) => n.node_key === 'gate-step')!;
      const downNode = failed.nodes.find((n) => n.node_key === 'downstream-step')!;
      const sibNode = failed.nodes.find((n) => n.node_key === 'sibling-step')!;
      assert.equal(gateNode.state, 'blocked_safety');
      assert.equal(gateNode.failure_category, 'safety_denied');
      assert.equal(gateNode.attempt_count, 1);
      assert.equal(downNode.state, 'blocked');
      assert.equal(sibNode.state, 'pending', 'Paused dispatcher must not start queued sibling');

      // Recover by skipping optional sibling and retrying gate-step on safe harness h-ok
      await core.goals.skipNode(created.goal.id, sibNode.id);
      await core.goals.retryNode(created.goal.id, gateNode.id, { harnessId: 'h-ok', instruction: 'Use safe path' });
      const recovered = await core.goals.waitForGoalSettled(created.goal.id, 15_000);

      assert.equal(recovered.goal.state, 'review_required');
      assert.equal(recovered.nodes.find((n) => n.node_key === 'gate-step')?.state, 'succeeded');
      assert.equal(recovered.nodes.find((n) => n.node_key === 'downstream-step')?.state, 'succeeded');
      assert.equal(recovered.nodes.find((n) => n.node_key === 'sibling-step')?.state, 'skipped');

      const done = core.goals.acceptGoal(created.goal.id, 'owner');
      assert.equal(done.goal.state, 'completed');
    } finally {
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
