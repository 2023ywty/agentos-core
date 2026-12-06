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
import { createTimeoutError, RuntimeAdapterRegistry } from '../src/runtime/adapter.js';
import { FakeDeterministicAdapter } from '../src/runtime/fake-adapter.js';
import { normalizeOpenAiEndpoint, stripThinkingBlocks } from '../src/runtime/http-llm.js';
import { ProposalAdapter } from '../src/runtime/proposal-adapter.js';
import { openStorage } from '../src/storage/database.js';
import {
  APPLICATION_ID,
  assertStorageSchema,
  migrateSchema,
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
  it('initializes clean v202 schema (34 STRICT tables), rejects legacy v5 DBs, and enforces DAG edge invariants', () => {
    assert.equal(SCHEMA_VERSION, 202);
    const legacy = new DatabaseSync(':memory:');
    try {
      legacy.exec(`PRAGMA user_version = 5; PRAGMA application_id = ${APPLICATION_ID};`);
      assert.throws(() => migrateSchema(legacy), /Legacy AgentOS v1\.x/i);
    } finally {
      legacy.close();
    }

    const db = new DatabaseSync(':memory:');
    try {
      db.exec('PRAGMA foreign_keys = ON;');
      migrateSchema(db);
      assert.equal(assertStorageSchema(db), SCHEMA_VERSION);

      db.prepare(`
        INSERT INTO projects (id, slug, name, workspace_root, status, version, created_at, updated_at, truth_profile_json)
        VALUES ('p-v5', 'p-v5', 'Clean v200 Project', '/tmp/v200', 'active', 3, 1000, 1000, '{"notifyMode":"all"}')
      `).run();

      const countRow = db
        .prepare("SELECT COUNT(*) AS cnt FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .get() as { cnt: number };
      assert.equal(Number(countRow.cnt), 34);

      const proj = db.prepare('SELECT name, version, truth_profile_json FROM projects WHERE id = ?').get('p-v5') as {
        name: string;
        version: number;
        truth_profile_json: string;
      };
      assert.equal(proj.name, 'Clean v200 Project');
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
            summary: '# Auth Audit\n\nSECRET_TOKEN_ALPHA: auth invariant verified cleanly.',
            steps: [{ op: 'delay', ms: 40 }, { op: 'message', text: 'audit-a done' }],
          };
        }
        if (input.instruction.includes('[NODE:audit-b]')) {
          promptsByNode.set('audit-b', input.instruction);
          return {
            summary: '# Storage Audit\n\nSECRET_TOKEN_BETA: storage invariant verified cleanly.',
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

      // Feishu routine goal-child task.review_required spam is suppressed; only 1 Goal-level amber card is sent (v1.2-a)
      await feishu.flushOutbox();
      assert.equal(feishuMessages.length, 1, 'Expected 0 child task spam cards and exactly 1 Goal-level amber summary card');
      const cardJson = String(((feishuMessages[0] as { body?: { content?: string } }).body?.content) ?? '');
      assert.ok(cardJson.includes('目标待复核'), 'Expected the single Feishu card to be the Goal-level amber review card');
      assert.ok(!cardJson.includes('accept_delivery'), 'Child task review card must be suppressed');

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

      // Static asset & strict CSP audit on split goals modules
      for (const file of ['goals.js', 'goals-dag.js', 'goals-node-card.js', 'goals-delivery.js', 'goals-modals.js']) {
        const jsRes = await fetch(`${server.origin}/js/views/${file}`);
        assert.equal(jsRes.status, 200);
        assert.match(jsRes.headers.get('content-security-policy') ?? '', /style-src 'self'/);
        const src = readFileSync(join(process.cwd(), 'src', 'api', 'public', 'js', 'views', file), 'utf8');
        assert.ok(!/\.innerHTML\b/.test(src), `${file} must never assign/read .innerHTML`);
        assert.ok(!/\.outerHTML\b/.test(src), `${file} must never assign/read .outerHTML`);
        assert.ok(!/\.setAttribute\(\s*['"]style['"]/.test(src), `${file} must never set inline style attributes`);
        assert.ok(!/\.style\./.test(src), `${file} must never mutate element.style directly`);
      }

      // Single-task invariant: opt-bench retried twice under the SAME persistent task_id!
      const optRuns = storage.db
        .prepare('SELECT id, attempt_no FROM task_runs WHERE task_id = ? ORDER BY attempt_no ASC')
        .all(optNode.task_id!) as Array<{ id: string; attempt_no: number }>;
      assert.equal(optRuns.length, 2, 'Retries must append runs under the SAME persistent task_id');
      assert.deepEqual(optRuns.map((r) => r.attempt_no), [1, 2]);
    } finally {
      feishu.stop();
      await server.close();
      await core.shutdown();
      storage.close();
      await new Promise<void>((resolve) => mockFeishuServer.close(() => resolve()));
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
        summary: '# Recovery Report\n\nRecovered cleanly via safe allowlisted harness path.',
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

      // Verify retryNode appended guidance WITHOUT overwriting the original goal_nodes.objective!
      assert.equal(
        done.nodes.find((n) => n.node_key === 'gate-step')?.objective,
        'Attempt unsafe write',
        'retryNode must never overwrite original goal_nodes.objective',
      );
      // Verify single persistent task_id was reused across failed attempt + retry
      const gateTaskId = done.nodes.find((n) => n.node_key === 'gate-step')!.task_id!;
      const gateRunCount = (storage.db.prepare('SELECT COUNT(*) AS c FROM task_runs WHERE task_id = ?').get(gateTaskId) as { c: number }).c;
      assert.equal(Number(gateRunCount), 2);
    } finally {
      await core.shutdown();
      storage.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('v1.1-a2: syncs Workbench acceptDelivery & Fork-Run back to Goal, handles tiered audits, never gives fake green on critical skip, persists failed/timeout tokens & checkpoints, and supports streaming local OpenAI Proposal artifact reports', async () => {
    // 1. Unit checks for endpoint normalization, <think> stripping, timeout classification & optional isolation
    assert.equal(normalizeOpenAiEndpoint('http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434/v1/chat/completions');
    assert.equal(normalizeOpenAiEndpoint('http://127.0.0.1:11434/v1/'), 'http://127.0.0.1:11434/v1/chat/completions');
    assert.equal(normalizeOpenAiEndpoint('https://api.deepseek.com/responses'), 'https://api.deepseek.com/responses');
    assert.equal(stripThinkingBlocks('<think>secret reasoning\nline2</think>\n\n# Final Report\nok'), '# Final Report\nok');
    assert.equal(stripThinkingBlocks('Partial ok <think>cut off mid-thought'), 'Partial ok');

    // Timeout with an earlier advisory audit warning MUST classify as transient (NOT safety_denied)!
    assert.equal(
      classifyNodeFailure({
        runState: 'interrupted',
        errorText: 'ACP execution timed out after 300000ms',
        hardDenialCount: 0,
        advisoryAuditCount: 3,
        isTimeout: true,
        approvalRejectedOrExpired: false,
      }),
      'transient',
    );
    // Optional safety_denied MUST NEVER block critical downstream!
    const budget = normalizeGoalBudget({ maxWallMs: 0 }, 3);
    assert.equal(budget.maxWallMs, 0);
    const optHard = decideNodeFailureAction({
      criticality: 'optional',
      category: 'safety_denied',
      transientRetriesUsed: 0,
      reworkAttemptsUsed: 0,
      budget,
      hasFallbackHarness: false,
    });
    assert.equal(optHard.blockDownstream, false);
    const optAdvisory = decideNodeFailureAction({
      criticality: 'optional',
      category: 'safety_denied',
      advisoryAuditOnly: true,
      transientRetriesUsed: 0,
      reworkAttemptsUsed: 0,
      budget,
      hasFallbackHarness: false,
    });
    assert.equal(optAdvisory.kind, 'terminal');
    assert.equal(optAdvisory.nextNodeState, 'degraded');
    assert.equal(optAdvisory.blockDownstream, false);

    // 2. Mock local Ollama SSE server returning <think> block + >9000-char Markdown report + usage
    const longBody = '# Local Qwen3 Synthesis\n\n' + 'Section analysis line. '.repeat(450);
    assert.ok(longBody.length > 9_000);
    const mockOllama = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        assert.equal(req.url, '/v1/chat/completions');
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
        const writeFrame = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
        writeFrame({ choices: [{ delta: { reasoning_content: 'thinking...' } }] });
        writeFrame({ choices: [{ delta: { content: '<think>internal</think>\n' } }] });
        const mid = Math.floor(longBody.length / 2);
        writeFrame({ choices: [{ delta: { content: longBody.slice(0, mid) } }] });
        writeFrame({ choices: [{ delta: { content: longBody.slice(mid) } }] });
        writeFrame({ choices: [], usage: { prompt_tokens: 1500, completion_tokens: 900 } });
        res.write('data: [DONE]\n\n');
        res.end();
      });
    });
    await new Promise<void>((r) => mockOllama.listen(0, '127.0.0.1', r));
    const ollamaAddr = mockOllama.address();
    const ollamaBaseUrl = `http://127.0.0.1:${typeof ollamaAddr === 'object' && ollamaAddr ? ollamaAddr.port : 0}/v1`;

    const root = mkdtempSync(join(tmpdir(), 'agentos-goal-v11a2-'));
    const dataDir = join(root, 'data');
    const storage = openStorage(dataDir);
    const fake = new FakeDeterministicAdapter();
    const registry = new RuntimeAdapterRegistry();
    registry.register(fake);
    registry.register(new ProposalAdapter());
    const core = new ControlPlane(storage, registry, {
      allowedRoots: [root],
      maxConcurrentRuns: 3,
      autoStartTimer: false,
    });
    const server = await startServer(core, { port: 0 });
    const headers = {
      Authorization: `Bearer ${server.token}`,
      'Content-Type': 'application/json',
    };

    try {
      const repo = await initTempGitRepo(root);
      mkdirSync(join(repo, 'src'), { recursive: true });
      writeFileSync(join(repo, 'src', 'hello.ts'), 'export const hi = 1;\n', 'utf8');
      await runGit(repo, ['add', '.']);
      await runGit(repo, ['commit', '-m', 'add src']);
      const project = await core.registerProject(repo, 'v11a2-demo');
      core.updateProjectTruthProfile(project.id, project.version, {
        checks: [{ kind: 'no_ignored_touched' }],
      });

      core.harnesses.create({
        id: 'local-qwen-mock',
        adapterKind: 'proposal',
        name: 'Local Qwen Mock',
        binOrUrl: ollamaBaseUrl, // bare /v1 -> auto-normalized!
        policy: {
          model: 'qwen3.5-4b-q6',
          timeoutMs: 0,
          idleTimeoutMs: 10_000,
          stream: true,
          pricingTier: 'local',
          inputUsdPer1M: 0,
          outputUsdPer1M: 0,
          maxUpstreamChars: 2000,
        },
      });
      core.harnesses.create({
        id: 'paid-acp',
        adapterKind: 'fake',
        name: 'Paid ACP',
        binOrUrl: 'fake',
        policy: {
          pricingTier: 'paid',
          inputUsdPer1M: 2,
          outputUsdPer1M: 8,
          checkpointEveryToolCalls: 1,
        },
      });

      // Timeout injection + advisory audit warning on fake run
      const origRun = fake.run.bind(fake);
      let timeoutCalls = 0;
      fake.run = async (input) => {
        if (input.instruction.includes('[TEST:ADVISORY_CRIT]')) {
          input.onEvent({ kind: 'started', nativeSessionId: 'sess-adv' });
          input.onEvent({
            kind: 'policy_violation',
            operation: 'tool_call',
            denial: 'external_effect_denied',
            toolName: 'web_fetch',
            message: 'Autonomous web_fetch under externalEffectDefault=ask',
          });
          input.onEvent({ kind: 'usage', tokenIn: 10_000, tokenOut: 500, source: 'provider-usage' });
          return { summary: '# Advisory Audit Report\n\nFULL_ADVISORY_REPORT: 100% complete findings verified.', nativeSessionId: 'sess-adv' };
        }
        if (input.instruction.includes('[TEST:TIMEOUT_STEP]') && timeoutCalls === 0) {
          timeoutCalls += 1;
          input.onEvent({ kind: 'started', nativeSessionId: 'sess-to' });
          input.onEvent({ kind: 'usage', tokenIn: 50_000, tokenOut: 1_000, source: 'provider-usage' });
          writeFileSync(join(input.worktreePath, 'partial.txt'), 'half done\n', 'utf8');
          throw createTimeoutError('wall', 'ACP execution timed out after 300000ms (total wall-clock ceiling)', 'PARTIAL_TIMEOUT_SUMMARY');
        }
        return origRun(input);
      };
      fake.setHarnessScript('paid-acp', {
        summary: '# Resumed Node Report\n\nResumed and finished cleanly with verified repository output.',
        steps: [
          { op: 'usage', tokenIn: 5_000, tokenOut: 200, source: 'provider-usage' },
          { op: 'message', text: 'done' },
        ],
      });

      const created = await core.goals.createGoal({
        projectId: project.id,
        title: 'v1.1-a2 Full Recovery',
        objective: 'Exercise advisory Workbench accept, timeout interrupted + token save, and local streaming Proposal report.',
        budget: { goalMaxSlots: 2, maxWallMs: 0, maxTransientRetries: 0 },
        nodes: [
          {
            nodeKey: 'adv-node',
            title: 'Critical Advisory Audit Node',
            objective: 'Inspect docs [TEST:ADVISORY_CRIT]',
            outputMode: 'artifact',
            criticality: 'critical',
            harnessId: 'paid-acp',
          },
          {
            nodeKey: 'timeout-node',
            title: 'Timeout Node',
            objective: 'Long task [TEST:TIMEOUT_STEP]',
            outputMode: 'workspace',
            criticality: 'critical',
            dependsOn: ['adv-node'],
            harnessId: 'paid-acp',
          },
          {
            nodeKey: 'merge-report',
            title: 'Local Qwen Merge Report',
            objective: 'Synthesize upstream outputs into full Markdown',
            outputMode: 'artifact',
            criticality: 'critical',
            contextMode: 'upstream-summary',
            dependsOn: ['adv-node', 'timeout-node'],
            harnessId: 'local-qwen-mock',
            scopeHints: ['src', 'README.md'], // bare directory `src` MUST NOT throw 422!
          },
          {
            nodeKey: 'skip-crit',
            title: 'Critical Skipped Node',
            objective: 'Will be skipped to prove verdict=amber (no fake green)',
            outputMode: 'artifact',
            criticality: 'critical',
            dependsOn: ['merge-report'],
            harnessId: 'paid-acp',
          },
        ],
      });

      await core.goals.approveAndStart(created.goal.id, created.goal.version);
      const parked1 = await core.goals.waitForGoalSettled(created.goal.id, 15_000);
      const advNode = parked1.nodes.find((n) => n.node_key === 'adv-node')!;
      assert.equal(parked1.goal.state, 'partial_failed');
      assert.equal(advNode.state, 'blocked_safety');
      assert.equal(advNode.advisoryAuditOnly, true);
      assert.ok(advNode.artifact_text?.includes('FULL_ADVISORY_REPORT'));
      assert.equal(advNode.auditDetails.length, 1);
      // Verify pricing math: 10_000 * 2 + 500 * 8 = 24_000 micro-USD
      assert.equal(advNode.totalCostMicroUsd, 24_000);

      // Manually accept in WORKBENCH (`acceptDelivery`) -> MUST automatically wake Goal & run `timeout-node`!
      core.acceptDelivery(advNode.task_id!, advNode.latest_run_id!, 'owner');
      const parked2 = await core.goals.waitForGoalSettled(created.goal.id, 15_000);
      assert.equal(parked2.nodes.find((n) => n.node_key === 'adv-node')?.state, 'succeeded');

      const toNode = parked2.nodes.find((n) => n.node_key === 'timeout-node')!;
      assert.equal(toNode.state, 'failed'); // maxTransientRetries=0 so stops for inspection
      assert.equal(toNode.failure_category, 'transient');
      const toRun = core.getRun(toNode.latest_run_id!);
      assert.equal(toRun.state, 'interrupted', 'Timeout run must settle as interrupted, not failed!');
      assert.equal(toRun.token_in, 50_000, 'Timeout run must persist accumulated token_in!');
      assert.equal(toRun.token_out, 1_000);
      assert.equal(toRun.cost_micro_usd, 50_000 * 2 + 1_000 * 8);
      assert.ok(toRun.result_tree_sha, 'Timeout run must capture final timeout checkpoint snapshot!');
      assert.ok(toNode.checkpoints.length >= 1);
      assert.equal(toNode.runs[0]?.canResumeL2, true);

      // Recover `timeout-node` via REST L1/L2 `resume` endpoint!
      const resumeRes = await fetch(
        `${server.origin}/api/v1/goals/${created.goal.id}/nodes/${toNode.id}/resume`,
        { method: 'POST', headers, body: JSON.stringify({ instruction: 'Finish remaining lines' }) },
      );
      assert.equal(resumeRes.status, 200);
      const resumedBody = (await resumeRes.json()) as { level: 'L1' | 'L2'; newRunId: string };
      assert.equal(resumedBody.level, 'L2');

      // Wait for `timeout-node` + `merge-report` (local Ollama SSE with directory hint `src`) + `skip-crit`
      // Wait: also skip `skip-crit` BEFORE or verify after settling! Let's settle first, then test `skip` on a fresh goal or re-confirm `merge-report`!
      const doneAll = await core.goals.waitForGoalSettled(created.goal.id, 15_000);
      assert.equal(doneAll.goal.state, 'review_required');
      const mergeNode = doneAll.nodes.find((n) => n.node_key === 'merge-report')!;
      assert.equal(mergeNode.state, 'succeeded');
      assert.ok(!mergeNode.artifact_text!.includes('<think>'), 'Must strip <think> blocks');
      assert.ok(mergeNode.artifact_text!.length > 9_000, 'Must preserve >9000-char un-truncated report');
      assert.equal(mergeNode.tokenIn, 1500);
      assert.equal(mergeNode.tokenOut, 900);

      // Verify `/summary.md` downloads complete un-truncated Markdown (> 9000 chars)
      const mdRes = await fetch(`${server.origin}/api/v1/goals/${created.goal.id}/summary.md`, { headers });
      assert.equal(mdRes.status, 200);
      const mdText = await mdRes.text();
      assert.ok(mdText.length > 9_000);
      assert.ok(mdText.includes('# Local Qwen3 Synthesis'));

      // Skip critical node `skip-crit` -> Goal verdict MUST drop to `amber` (NO fake green!)
      const skipNodeTarget = doneAll.nodes.find((n) => n.node_key === 'skip-crit')!;
      const skipRes = await fetch(
        `${server.origin}/api/v1/goals/${created.goal.id}/nodes/${skipNodeTarget.id}/skip`,
        { method: 'POST', headers, body: JSON.stringify({}) },
      );
      assert.equal(skipRes.status, 200);
      const afterSkip = await core.goals.waitForGoalSettled(created.goal.id, 10_000);
      assert.equal(afterSkip.goal.verdict, 'amber', 'Skipped critical node must downgrade verdict to amber, never fake green');

      // Confirm artifact via REST `/confirm` with custom edited summary -> restores `succeeded` & `green`!
      const confRes = await fetch(
        `${server.origin}/api/v1/goals/${created.goal.id}/nodes/${skipNodeTarget.id}/confirm`,
        { method: 'POST', headers, body: JSON.stringify({ artifactText: '# Owner Confirmed Summary\n\nOwner confirmed manual summary with verified output.', markAs: 'succeeded' }) },
      );
      assert.equal(confRes.status, 200);
      const afterConf = await core.goals.waitForGoalSettled(created.goal.id, 10_000);
      assert.equal(afterConf.nodes.find((n) => n.node_key === 'skip-crit')?.state, 'succeeded');
      assert.equal(afterConf.goal.verdict, 'green');

      // Verify GET /api/v1/session returns 200 with auth and 401 without auth
      assert.equal((await fetch(`${server.origin}/api/v1/session`, { headers })).status, 200);
      assert.equal((await fetch(`${server.origin}/api/v1/session`)).status, 401);
    } finally {
      await server.close();
      await core.shutdown();
      storage.close();
      await new Promise<void>((r) => mockOllama.close(() => r()));
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
