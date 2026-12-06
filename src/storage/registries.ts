import { randomUUID } from 'node:crypto';
import { CoreError } from '../domain/errors.js';
import {
  currentEnvPlatform,
  type AdapterKind,
  type AgentProfile,
  type AgentRole,
  type AgentSkill,
  type EnvPlatform,
  type HarnessPolicy,
  type HarnessRevision,
  type MeasuredCapabilities,
  type ProjectRow,
  type ProjectTruthProfile,
  type VerifierSandboxPolicy,
} from '../domain/types.js';
import type { StorageDatabase } from './database.js';

export class ProjectRegistry {
  constructor(
    private readonly storage: StorageDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  register(canonicalRoot: string, name: string): ProjectRow {
    return this.storage.transaction(() => {
      const existing = this.storage.db
        .prepare("SELECT * FROM projects WHERE workspace_root = ? AND status = 'active'")
        .get(canonicalRoot) as ProjectRow | undefined;
      if (existing) return existing;
      const id = randomUUID();
      const ts = this.now();
      const row: ProjectRow = {
        id,
        slug: id,
        name: name.trim() || 'project',
        workspace_root: canonicalRoot,
        status: 'active',
        version: 1,
        truth_profile_json: '{}',
        created_at: ts,
        updated_at: ts,
      };
      this.storage.db.prepare(`
        INSERT INTO projects (id, slug, name, workspace_root, status, version, truth_profile_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(row.id, row.slug, row.name, row.workspace_root, row.status, row.version, row.truth_profile_json ?? '{}', row.created_at, row.updated_at);
      return row;
    });
  }

  get(id: string): ProjectRow {
    const row = this.storage.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as ProjectRow | undefined;
    if (!row || row.status !== 'active') {
      throw new CoreError(404, 'Project not found or archived', 'project_scope');
    }
    return row;
  }

  list(): ProjectRow[] {
    return this.storage.db
      .prepare("SELECT * FROM projects WHERE status = 'active' ORDER BY created_at ASC, id ASC")
      .all() as unknown as ProjectRow[];
  }

  rename(id: string, expectedVersion: number, name: string): ProjectRow {
    return this.storage.transaction(() => {
      const current = this.get(id);
      if (current.version !== expectedVersion) {
        throw new CoreError(409, 'Project version conflict; refresh and retry');
      }
      const trimmed = name.trim();
      if (!trimmed) throw new CoreError(422, 'Project name cannot be empty');
      const next: ProjectRow = {
        ...current,
        name: trimmed,
        version: current.version + 1,
        updated_at: this.now(),
      };
      this.storage.db
        .prepare('UPDATE projects SET name = ?, version = ?, updated_at = ? WHERE id = ?')
        .run(next.name, next.version, next.updated_at, id);
      return next;
    });
  }

  getTruthProfile(id: string): { project: ProjectRow; profile: ProjectTruthProfile } {
    const project = this.get(id);
    return { project, profile: parseProjectTruthProfile(project.truth_profile_json) };
  }

  updateTruthProfile(
    id: string,
    expectedVersion: number,
    profile: ProjectTruthProfile,
  ): { project: ProjectRow; profile: ProjectTruthProfile } {
    return this.storage.transaction(() => {
      const current = this.get(id);
      if (current.version !== expectedVersion) {
        throw new CoreError(409, 'Project version conflict; refresh and retry');
      }
      const normalized = parseProjectTruthProfile(JSON.stringify(profile));
      const serialized = JSON.stringify(normalized);
      const next: ProjectRow = {
        ...current,
        version: current.version + 1,
        truth_profile_json: serialized,
        updated_at: this.now(),
      };
      this.storage.db
        .prepare('UPDATE projects SET truth_profile_json = ?, version = ?, updated_at = ? WHERE id = ?')
        .run(serialized, next.version, next.updated_at, id);
      return { project: next, profile: normalized };
    });
  }
}

export const DEFAULT_PROTECTED_TEST_PATHS: readonly string[] = [
  'test/',
  'tests/',
  '__tests__/',
  '*.test.*',
  '*.spec.*',
];

export const MAX_BLIND_REVIEW_ROUNDS = 2;
export const SAFE_DOCKER_IMAGE_RE = /^[a-z0-9][a-z0-9._\/:@-]{0,200}$/i;

function clampFinite(raw: unknown, min: number, max: number, integer = true): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  const clamped = Math.max(min, Math.min(max, raw));
  return integer ? Math.trunc(clamped) : Math.round(clamped * 100) / 100;
}

export function normalizeVerifierSandboxPolicy(raw: unknown): VerifierSandboxPolicy | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const mode: VerifierSandboxPolicy['mode'] = obj.mode === 'container' ? 'container' : 'worktree';
  const rawImage = typeof obj.image === 'string' ? obj.image.trim() : '';
  const image = rawImage && SAFE_DOCKER_IMAGE_RE.test(rawImage) ? rawImage : undefined;
  const cpus = clampFinite(obj.cpus, 0.25, 16, false);
  const memoryMb = clampFinite(obj.memoryMb, 256, 32_768, true);
  const pidsLimit = clampFinite(obj.pidsLimit, 64, 4096, true);
  const tmpfsMb = clampFinite(obj.tmpfsMb, 32, 4096, true);
  return {
    mode,
    ...(image ? { image } : {}),
    ...(obj.mountLinkDirsReadOnly === true ? { mountLinkDirsReadOnly: true } : {}),
    ...(cpus !== undefined ? { cpus } : {}),
    ...(memoryMb !== undefined ? { memoryMb } : {}),
    ...(pidsLimit !== undefined ? { pidsLimit } : {}),
    ...(tmpfsMb !== undefined ? { tmpfsMb } : {}),
  };
}

export function normalizeBlindReviewPolicy(
  raw: unknown,
): NonNullable<ProjectTruthProfile['blindReview']> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  const enabled = obj.enabled === true;
  const trigger =
    obj.trigger === 'always' || obj.trigger === 'goal_only' || obj.trigger === 'sensitive_or_goal'
      ? obj.trigger
      : 'sensitive_or_goal';
  const reviewerHarnessId =
    typeof obj.reviewerHarnessId === 'string' && obj.reviewerHarnessId.trim().length > 0
      ? obj.reviewerHarnessId.trim()
      : null;
  const rawRounds = typeof obj.maxReviewRounds === 'number' && Number.isFinite(obj.maxReviewRounds)
    ? Math.trunc(obj.maxReviewRounds)
    : 1;
  const maxReviewRounds = Math.max(0, Math.min(MAX_BLIND_REVIEW_ROUNDS, rawRounds));
  return {
    enabled,
    trigger,
    ...(reviewerHarnessId ? { reviewerHarnessId } : { reviewerHarnessId: null }),
    maxReviewRounds,
  };
}

export function normalizeProtectedTestPaths(raw: unknown): string[] {
  if (raw === undefined) return [...DEFAULT_PROTECTED_TEST_PATHS];
  if (!Array.isArray(raw)) return [...DEFAULT_PROTECTED_TEST_PATHS];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const norm = item.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').trim();
    if (!norm || norm.includes('..') || norm.includes('\0') || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

export function parseProjectTruthProfile(raw?: string | null): ProjectTruthProfile {
  if (!raw) {
    return {
      checks: [],
      sensitivePaths: [],
      protectedTestPaths: [...DEFAULT_PROTECTED_TEST_PATHS],
      notifyMode: 'exception_only',
      allowBypassGreen: false,
    };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<ProjectTruthProfile> | null;
    const checks = Array.isArray(parsed?.checks) ? parsed.checks : [];
    const sensitivePaths = Array.isArray(parsed?.sensitivePaths)
      ? parsed.sensitivePaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).map((p) => p.trim())
      : [];
    const protectedTestPaths = normalizeProtectedTestPaths(parsed?.protectedTestPaths);
    const notifyMode = parsed?.notifyMode === 'all' ? 'all' : 'exception_only';
    const allowBypassGreen = Boolean(parsed?.allowBypassGreen);
    const blindReview = normalizeBlindReviewPolicy(parsed?.blindReview);
    const verifierSandbox = normalizeVerifierSandboxPolicy(parsed?.verifierSandbox);
    return {
      checks,
      sensitivePaths,
      protectedTestPaths,
      notifyMode,
      allowBypassGreen,
      ...(blindReview ? { blindReview } : {}),
      ...(verifierSandbox ? { verifierSandbox } : {}),
    };
  } catch {
    return {
      checks: [],
      sensitivePaths: [],
      protectedTestPaths: [...DEFAULT_PROTECTED_TEST_PATHS],
      notifyMode: 'exception_only',
      allowBypassGreen: false,
    };
  }
}

export interface HarnessInput {
  id?: string;
  adapterKind: AdapterKind;
  name: string;
  binOrUrl: string;
  args?: string[];
  envRefs?: string[];
  policy?: HarnessPolicy;
  enabled?: boolean;
}

export interface RecordCapabilityInput {
  harnessId: string;
  versionId: string;
  env: EnvPlatform;
  fsDelegate: boolean;
  directDiskWriteBypass?: boolean;
  terminalDelegate: boolean;
  sessionLoad: boolean;
  sessionResume: boolean;
  evidenceRef: string;
  measuredAt?: number;
}

interface RawHarnessRow {
  harness_id: string;
  adapter_kind: AdapterKind;
  version: number;
  enabled: number;
  name: string;
  bin_or_url: string;
  args_json: string;
  env_refs_json: string;
  policy_json: string;
  created_at: number;
}

function toHarnessRevision(row: RawHarnessRow): HarnessRevision {
  return {
    harnessId: row.harness_id,
    adapterKind: row.adapter_kind,
    version: row.version,
    enabled: Boolean(row.enabled),
    name: row.name,
    binOrUrl: row.bin_or_url,
    args: JSON.parse(row.args_json) as string[],
    envRefs: JSON.parse(row.env_refs_json) as string[],
    policy: JSON.parse(row.policy_json) as HarnessPolicy,
    createdAt: row.created_at,
  };
}

export class HarnessRegistry {
  constructor(
    private readonly storage: StorageDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  create(input: HarnessInput): HarnessRevision {
    const id = input.id ?? randomUUID();
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(id)) {
      throw new CoreError(422, 'Invalid harness id format', 'harness_scope');
    }
    const ts = this.now();
    const enabled = input.enabled ?? true;
    return this.storage.transaction(() => {
      this.storage.db.prepare(
        'INSERT INTO harnesses (id, adapter_kind, version, enabled, created_at) VALUES (?, ?, 1, ?, ?)',
      ).run(id, input.adapterKind, enabled ? 1 : 0, ts);
      this.storage.db.prepare(`
        INSERT INTO harness_revisions (harness_id, version, name, bin_or_url, args_json, env_refs_json, policy_json, created_at)
        VALUES (?, 1, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        input.name.trim(),
        input.binOrUrl.trim(),
        JSON.stringify(input.args ?? []),
        JSON.stringify(input.envRefs ?? []),
        JSON.stringify(input.policy ?? {}),
        ts,
      );
      return this.current(id);
    });
  }

  update(
    harnessId: string,
    expectedVersion: number,
    input: Partial<Omit<HarnessInput, 'id' | 'adapterKind'>>,
  ): HarnessRevision {
    return this.storage.transaction(() => {
      const prev = this.current(harnessId);
      if (prev.version !== expectedVersion) {
        throw new CoreError(409, 'Harness configuration version conflict', 'harness_scope');
      }
      const nextVersion = prev.version + 1;
      const ts = this.now();
      const enabled = input.enabled ?? prev.enabled;
      this.storage.db.prepare(`
        INSERT INTO harness_revisions (harness_id, version, name, bin_or_url, args_json, env_refs_json, policy_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        harnessId,
        nextVersion,
        (input.name ?? prev.name).trim(),
        (input.binOrUrl ?? prev.binOrUrl).trim(),
        JSON.stringify(input.args ?? prev.args),
        JSON.stringify(input.envRefs ?? prev.envRefs),
        JSON.stringify(input.policy ?? prev.policy),
        ts,
      );
      this.storage.db
        .prepare('UPDATE harnesses SET version = ?, enabled = ? WHERE id = ?')
        .run(nextVersion, enabled ? 1 : 0, harnessId);
      return this.revision(harnessId, nextVersion);
    });
  }

  current(harnessId: string): HarnessRevision {
    const row = this.storage.db.prepare(`
      SELECT r.harness_id, h.adapter_kind, r.version, h.enabled, r.name, r.bin_or_url,
             r.args_json, r.env_refs_json, r.policy_json, r.created_at
      FROM harnesses h
      JOIN harness_revisions r ON r.harness_id = h.id AND r.version = h.version
      WHERE h.id = ?
    `).get(harnessId) as RawHarnessRow | undefined;
    if (!row) throw new CoreError(404, `Harness not found: ${harnessId}`, 'harness_scope');
    return toHarnessRevision(row);
  }

  revision(harnessId: string, version: number): HarnessRevision {
    const row = this.storage.db.prepare(`
      SELECT r.harness_id, h.adapter_kind, r.version, h.enabled, r.name, r.bin_or_url,
             r.args_json, r.env_refs_json, r.policy_json, r.created_at
      FROM harnesses h
      JOIN harness_revisions r ON r.harness_id = h.id
      WHERE h.id = ? AND r.version = ?
    `).get(harnessId, version) as RawHarnessRow | undefined;
    if (!row) throw new CoreError(404, `Harness revision not found: ${harnessId}@v${version}`, 'harness_scope');
    return toHarnessRevision(row);
  }

  list(): HarnessRevision[] {
    const rows = this.storage.db.prepare(`
      SELECT r.harness_id, h.adapter_kind, r.version, h.enabled, r.name, r.bin_or_url,
             r.args_json, r.env_refs_json, r.policy_json, r.created_at
      FROM harnesses h
      JOIN harness_revisions r ON r.harness_id = h.id AND r.version = h.version
      ORDER BY h.created_at ASC, h.id ASC
    `).all() as unknown as RawHarnessRow[];
    return rows.map(toHarnessRevision);
  }

  recordCapabilities(input: RecordCapabilityInput): MeasuredCapabilities {
    const measuredAt = input.measuredAt ?? this.now();
    const directDiskWriteBypass = input.directDiskWriteBypass ?? !input.fsDelegate;
    this.storage.transaction(() => {
      this.current(input.harnessId);
      this.storage.db.prepare(`
        INSERT INTO harness_capabilities (
          harness_id, version_id, env, fs_delegate, direct_disk_write_bypass, terminal_delegate,
          session_load, session_resume, measured_at, evidence_ref
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(harness_id, version_id, env) DO UPDATE SET
          fs_delegate = excluded.fs_delegate,
          direct_disk_write_bypass = excluded.direct_disk_write_bypass,
          terminal_delegate = excluded.terminal_delegate,
          session_load = excluded.session_load,
          session_resume = excluded.session_resume,
          measured_at = excluded.measured_at,
          evidence_ref = excluded.evidence_ref
      `).run(
        input.harnessId,
        input.versionId,
        input.env,
        input.fsDelegate ? 1 : 0,
        directDiskWriteBypass ? 1 : 0,
        input.terminalDelegate ? 1 : 0,
        input.sessionLoad ? 1 : 0,
        input.sessionResume ? 1 : 0,
        measuredAt,
        input.evidenceRef,
      );
    });
    return this.lookupCapabilities(input.harnessId, input.versionId, input.env);
  }

  /**
   * Fail-closed capability lookup:
   * Missing row != full capabilities. Returns all false, directDiskWriteBypass=true, and measured=false.
   */
  lookupCapabilities(
    harnessId: string,
    versionId: string,
    env: EnvPlatform = currentEnvPlatform(),
  ): MeasuredCapabilities {
    const row = this.storage.db.prepare(`
      SELECT fs_delegate, direct_disk_write_bypass, terminal_delegate, session_load, session_resume, measured_at, evidence_ref
      FROM harness_capabilities
      WHERE harness_id = ? AND version_id = ? AND env = ?
    `).get(harnessId, versionId, env) as {
      fs_delegate: number;
      direct_disk_write_bypass: number;
      terminal_delegate: number;
      session_load: number;
      session_resume: number;
      measured_at: number;
      evidence_ref: string;
    } | undefined;
    if (!row) {
      return {
        harnessId,
        versionId,
        env,
        measured: false,
        fsDelegate: false,
        directDiskWriteBypass: true,
        terminalDelegate: false,
        sessionLoad: false,
        sessionResume: false,
        measuredAt: null,
        evidenceRef: null,
      };
    }
    return {
      harnessId,
      versionId,
      env,
      measured: true,
      fsDelegate: Boolean(row.fs_delegate),
      directDiskWriteBypass: Boolean(row.direct_disk_write_bypass),
      terminalDelegate: Boolean(row.terminal_delegate),
      sessionLoad: Boolean(row.session_load),
      sessionResume: Boolean(row.session_resume),
      measuredAt: row.measured_at,
      evidenceRef: row.evidence_ref,
    };
  }

  listCapabilities(harnessId?: string): MeasuredCapabilities[] {
    const rows = this.storage.db.prepare(`
      SELECT harness_id, version_id, env, fs_delegate, direct_disk_write_bypass, terminal_delegate,
             session_load, session_resume, measured_at, evidence_ref
      FROM harness_capabilities
      WHERE (? IS NULL OR harness_id = ?)
      ORDER BY measured_at DESC, harness_id ASC
    `).all(harnessId ?? null, harnessId ?? null) as Array<{
      harness_id: string;
      version_id: string;
      env: EnvPlatform;
      fs_delegate: number;
      direct_disk_write_bypass: number;
      terminal_delegate: number;
      session_load: number;
      session_resume: number;
      measured_at: number;
      evidence_ref: string;
    }>;
    return rows.map((row) => ({
      harnessId: row.harness_id,
      versionId: row.version_id,
      env: row.env,
      measured: true,
      fsDelegate: Boolean(row.fs_delegate),
      directDiskWriteBypass: Boolean(row.direct_disk_write_bypass),
      terminalDelegate: Boolean(row.terminal_delegate),
      sessionLoad: Boolean(row.session_load),
      sessionResume: Boolean(row.session_resume),
      measuredAt: row.measured_at,
      evidenceRef: row.evidence_ref,
    }));
  }
}

export interface AgentInput {
  projectId: string;
  role?: AgentRole;
  name: string;
  defaultHarnessId: string;
  instructions: string;
  requireApproval?: boolean;
  enabled?: boolean;
  skills?: AgentSkill[];
}

interface RawAgentRow {
  id: string;
  project_id: string;
  role: AgentRole;
  version: number;
  enabled: number;
  name: string;
  default_harness_id: string;
  instructions: string;
  require_approval: number;
  created_at: number;
}

export class AgentRegistry {
  constructor(
    private readonly storage: StorageDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  create(input: AgentInput): AgentProfile {
    const id = randomUUID();
    const role = input.role ?? 'developer';
    const requireApproval = input.requireApproval ?? false;
    const enabled = input.enabled ?? true;
    const skills = input.skills ?? [];
    if (skills.length > 12) throw new CoreError(422, 'An agent can bind at most 12 skills', 'skill_scope');
    const ts = this.now();

    return this.storage.transaction(() => {
      this.storage.db.prepare(
        'INSERT INTO agents (id, project_id, role, version, enabled, created_at) VALUES (?, ?, ?, 1, ?, ?)',
      ).run(id, input.projectId, role, enabled ? 1 : 0, ts);
      this.insertRevision(id, 1, input.name, input.defaultHarnessId, input.instructions, requireApproval, skills, ts);
      return this.current(id);
    });
  }

  update(
    agentId: string,
    expectedVersion: number,
    input: Omit<AgentInput, 'projectId' | 'role'>,
  ): AgentProfile {
    return this.storage.transaction(() => {
      const prev = this.current(agentId);
      if (prev.version !== expectedVersion) {
        throw new CoreError(409, 'Agent version conflict; refresh and retry', 'agent_scope');
      }
      const skills = input.skills ?? prev.skills;
      if (skills.length > 12) throw new CoreError(422, 'An agent can bind at most 12 skills', 'skill_scope');
      const nextVersion = prev.version + 1;
      const enabled = input.enabled ?? prev.enabled;
      const requireApproval = input.requireApproval ?? prev.requireApproval;
      const ts = this.now();
      this.insertRevision(
        agentId,
        nextVersion,
        input.name,
        input.defaultHarnessId,
        input.instructions,
        requireApproval,
        skills,
        ts,
      );
      this.storage.db
        .prepare('UPDATE agents SET version = ?, enabled = ? WHERE id = ?')
        .run(nextVersion, enabled ? 1 : 0, agentId);
      return this.revision(agentId, nextVersion);
    });
  }

  current(agentId: string): AgentProfile {
    const row = this.storage.db.prepare(`
      SELECT a.id, a.project_id, a.role, r.version, a.enabled, r.name,
             r.default_harness_id, r.instructions, r.require_approval, r.created_at
      FROM agents a
      JOIN agent_revisions r ON r.agent_id = a.id AND r.version = a.version
      WHERE a.id = ?
    `).get(agentId) as RawAgentRow | undefined;
    if (!row) throw new CoreError(404, `Agent not found: ${agentId}`, 'agent_scope');
    return this.hydrate(row);
  }

  revision(agentId: string, version: number): AgentProfile {
    const row = this.storage.db.prepare(`
      SELECT a.id, a.project_id, a.role, r.version, a.enabled, r.name,
             r.default_harness_id, r.instructions, r.require_approval, r.created_at
      FROM agents a
      JOIN agent_revisions r ON r.agent_id = a.id
      WHERE a.id = ? AND r.version = ?
    `).get(agentId, version) as RawAgentRow | undefined;
    if (!row) throw new CoreError(404, `Agent revision not found: ${agentId}@v${version}`, 'agent_scope');
    return this.hydrate(row);
  }

  select(agentId: string, expectedVersion: number, projectId: string): AgentProfile {
    const agent = this.current(agentId);
    if (agent.projectId !== projectId) {
      throw new CoreError(422, 'Agent does not belong to selected project', 'agent_scope');
    }
    if (agent.version !== expectedVersion) {
      throw new CoreError(409, 'Agent version updated; reselect before submitting', 'agent_scope');
    }
    if (!agent.enabled) {
      throw new CoreError(409, 'Agent is disabled', 'agent_scope');
    }
    return agent;
  }

  list(projectId?: string): AgentProfile[] {
    const rows = this.storage.db.prepare(`
      SELECT a.id, a.project_id, a.role, r.version, a.enabled, r.name,
             r.default_harness_id, r.instructions, r.require_approval, r.created_at
      FROM agents a
      JOIN agent_revisions r ON r.agent_id = a.id AND r.version = a.version
      WHERE (? IS NULL OR a.project_id = ?)
      ORDER BY a.created_at ASC, a.id ASC
    `).all(projectId ?? null, projectId ?? null) as unknown as RawAgentRow[];
    return rows.map((row) => this.hydrate(row));
  }

  private insertRevision(
    agentId: string,
    version: number,
    name: string,
    defaultHarnessId: string,
    instructions: string,
    requireApproval: boolean,
    skills: AgentSkill[],
    ts: number,
  ): void {
    this.storage.db.prepare(`
      INSERT INTO agent_revisions (agent_id, version, name, default_harness_id, instructions, require_approval, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(agentId, version, name.trim(), defaultHarnessId, instructions, requireApproval ? 1 : 0, ts);

    if (skills.length) {
      const stmt = this.storage.db.prepare(
        'INSERT INTO agent_skills (agent_id, version, ordinal, name, source, blob_sha, content) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      skills.forEach((skill, idx) => {
        stmt.run(agentId, version, idx, skill.name, skill.source, skill.blobSha, skill.content);
      });
    }
  }

  private hydrate(row: RawAgentRow): AgentProfile {
    const skills = this.storage.db.prepare(
      'SELECT name, source, blob_sha AS blobSha, content FROM agent_skills WHERE agent_id = ? AND version = ? ORDER BY ordinal ASC',
    ).all(row.id, row.version) as unknown as AgentSkill[];
    return {
      id: row.id,
      projectId: row.project_id,
      role: row.role,
      version: row.version,
      enabled: Boolean(row.enabled),
      name: row.name,
      defaultHarnessId: row.default_harness_id,
      instructions: row.instructions,
      requireApproval: Boolean(row.require_approval),
      skills,
      createdAt: row.created_at,
    };
  }
}
