import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export const APPLICATION_ID = 0x414F5333; // AOS3

/**
 * Clean v2.x SQLite STRICT schema (Decision D3).
 * Legacy v1.x databases (`user_version` 1..6) fail closed with explicit rebuild instructions.
 * Additive upgrades `v200 -> v201 -> v202 -> v203` preserve existing v2.0 configs and history cleanly.
 */
export const SCHEMA_VERSION = 203;
export const LEGACY_MAX_SCHEMA_VERSION = 6;

const TASK_RUNS_DDL = `
  CREATE TABLE task_runs (
    id                       TEXT PRIMARY KEY NOT NULL,
    project_id               TEXT NOT NULL,
    task_id                  TEXT NOT NULL,
    session_id               TEXT NOT NULL,
    attempt_no               INTEGER NOT NULL CHECK (attempt_no > 0),
    run_base                 TEXT NOT NULL,
    parent_run_id            TEXT REFERENCES task_runs(id),
    fork_from_tree           TEXT,
    experiment_group_id      TEXT REFERENCES experiment_groups(id),
    harness_id               TEXT NOT NULL,
    harness_version          INTEGER NOT NULL,
    harness_bin_version      TEXT NOT NULL,
    state                    TEXT NOT NULL CHECK (state IN (
                               'queued','starting','running','waiting_approval',
                               'succeeded','failed','cancelled','interrupted')),
    instruction              TEXT NOT NULL,
    stop_requested           INTEGER NOT NULL DEFAULT 0 CHECK (stop_requested IN (0, 1)),
    interrupted              INTEGER NOT NULL DEFAULT 0 CHECK (interrupted IN (0, 1)),
    result_tree_sha          TEXT,
    summary                  TEXT,
    error                    TEXT,
    created_at               INTEGER NOT NULL,
    started_at               INTEGER,
    ended_at                 INTEGER,
    duration_ms              INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
    token_in                 INTEGER,
    token_out                INTEGER,
    token_source             TEXT CHECK (token_source IS NULL OR token_source IN ('provider-usage', 'context-delta', 'mixed')),
    prompt_cache_hit_tokens  INTEGER CHECK (prompt_cache_hit_tokens IS NULL OR prompt_cache_hit_tokens >= 0),
    prompt_cache_miss_tokens INTEGER CHECK (prompt_cache_miss_tokens IS NULL OR prompt_cache_miss_tokens >= 0),
    cache_write_tokens       INTEGER CHECK (cache_write_tokens IS NULL OR cache_write_tokens >= 0),
    cost_micro_usd           INTEGER,
    write_enforcement        TEXT CHECK (write_enforcement IS NULL OR write_enforcement IN ('client-fenced', 'container-isolated', 'worktree-only-unverified', 'readonly-proposal')),
    sandbox_tier             TEXT NOT NULL DEFAULT 'T0-worktree' CHECK (sandbox_tier IN ('T0-worktree', 'T1-container')),
    UNIQUE (task_id, attempt_no),
    UNIQUE (id, task_id, project_id),
    UNIQUE (id, experiment_group_id),
    FOREIGN KEY (task_id, project_id) REFERENCES tasks(id, project_id),
    FOREIGN KEY (session_id, project_id) REFERENCES sessions(id, project_id),
    FOREIGN KEY (harness_id, harness_version) REFERENCES harness_revisions(harness_id, version)
  ) STRICT;

  CREATE UNIQUE INDEX task_runs_active_per_session
    ON task_runs(session_id) WHERE state IN ('starting','running','waiting_approval');
  CREATE INDEX task_runs_by_state ON task_runs(state, created_at);
  CREATE INDEX task_runs_by_group ON task_runs(experiment_group_id, state);
`;

const RUN_TRUTH_VERDICTS_DDL = `
  CREATE TABLE run_truth_verdicts (
    run_id              TEXT PRIMARY KEY NOT NULL REFERENCES task_runs(id),
    task_id             TEXT NOT NULL REFERENCES tasks(id),
    project_id          TEXT NOT NULL REFERENCES projects(id),
    tree_sha            TEXT NOT NULL,
    verdict             TEXT NOT NULL CHECK (verdict IN ('green', 'amber', 'red')),
    passed_checks       INTEGER NOT NULL DEFAULT 0 CHECK (passed_checks >= 0),
    total_checks        INTEGER NOT NULL DEFAULT 0 CHECK (total_checks >= 0),
    reasons_json        TEXT NOT NULL CHECK (json_valid(reasons_json)),
    results_json        TEXT NOT NULL CHECK (json_valid(results_json)),
    verdict_digest      TEXT NOT NULL CHECK (length(verdict_digest) = 64),
    contract_digest     TEXT NOT NULL CHECK (length(contract_digest) = 64),
    evaluator_digest    TEXT NOT NULL CHECK (length(evaluator_digest) = 64),
    negative_scope_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(negative_scope_json)),
    blind_review_json   TEXT CHECK (blind_review_json IS NULL OR json_valid(blind_review_json)),
    duration_ms         INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
    notify_suppressed   INTEGER NOT NULL DEFAULT 0 CHECK (notify_suppressed IN (0, 1)),
    evaluated_at        INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX run_truth_verdicts_by_project ON run_truth_verdicts(project_id, verdict, evaluated_at);
`;

const RUN_ADJUDICATIONS_DDL = `
  CREATE TABLE run_adjudications (
    id                    TEXT PRIMARY KEY NOT NULL,
    project_id            TEXT NOT NULL REFERENCES projects(id),
    target_kind           TEXT NOT NULL CHECK (target_kind IN ('run', 'goal')),
    run_id                TEXT REFERENCES task_runs(id),
    task_id               TEXT REFERENCES tasks(id),
    goal_id               TEXT REFERENCES goals(id),
    node_id               TEXT,
    target_verdict        TEXT NOT NULL CHECK (target_verdict IN ('green', 'amber', 'red', 'unverified')),
    target_verdict_digest TEXT NOT NULL CHECK (length(target_verdict_digest) = 64),
    action                TEXT NOT NULL CHECK (action IN ('accept_delivery', 'confirm_node_artifact', 'accept_goal', 'manual_waiver')),
    category              TEXT NOT NULL CHECK (category IN ('process_violation', 'business_defect', 'accepted_risk')),
    dispositions_json     TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(dispositions_json)),
    known_limits          TEXT NOT NULL DEFAULT '',
    rationale             TEXT NOT NULL DEFAULT '',
    feedback_tag          TEXT,
    decided_by            TEXT NOT NULL,
    decided_at            INTEGER NOT NULL,
    CHECK ((target_kind = 'run' AND run_id IS NOT NULL) OR (target_kind = 'goal' AND goal_id IS NOT NULL))
  ) STRICT;
  CREATE INDEX run_adjudications_by_run ON run_adjudications(run_id, decided_at) WHERE run_id IS NOT NULL;
  CREATE INDEX run_adjudications_by_goal ON run_adjudications(goal_id, decided_at) WHERE goal_id IS NOT NULL;
  CREATE INDEX run_adjudications_by_project ON run_adjudications(project_id, decided_at);
  CREATE TRIGGER run_adjudications_no_update
    BEFORE UPDATE ON run_adjudications
  BEGIN
    SELECT RAISE(ABORT, 'run_adjudications is append-only');
  END;
  CREATE TRIGGER run_adjudications_no_delete
    BEFORE DELETE ON run_adjudications
  BEGIN
    SELECT RAISE(ABORT, 'run_adjudications is append-only');
  END;
`;

const EVAL_TABLES_DDL = `
  CREATE TABLE eval_cases (
    id              TEXT PRIMARY KEY NOT NULL,
    suite_id        TEXT NOT NULL REFERENCES eval_suites(id),
    ordinal         INTEGER NOT NULL CHECK (ordinal >= 0),
    title           TEXT NOT NULL,
    description     TEXT NOT NULL,
    acceptance      TEXT NOT NULL DEFAULT '',
    acceptance_kind TEXT NOT NULL CHECK (acceptance_kind IN ('byte-review', 'evidence-review')),
    split           TEXT NOT NULL DEFAULT 'development' CHECK (split IN ('development', 'validation')),
    paths_json      TEXT NOT NULL CHECK (json_valid(paths_json)),
    checks_json     TEXT NOT NULL CHECK (json_valid(checks_json)),
    created_at      INTEGER NOT NULL,
    UNIQUE (suite_id, ordinal)
  ) STRICT;
  CREATE INDEX eval_cases_by_suite ON eval_cases(suite_id, ordinal);

  CREATE TABLE eval_batches (
    id                TEXT PRIMARY KEY NOT NULL,
    suite_id          TEXT NOT NULL REFERENCES eval_suites(id),
    project_id        TEXT NOT NULL REFERENCES projects(id),
    base_sha          TEXT NOT NULL,
    variants_json     TEXT NOT NULL CHECK (json_valid(variants_json)),
    max_slots         INTEGER NOT NULL DEFAULT 1 CHECK (max_slots >= 1 AND max_slots <= 2),
    repeat_count      INTEGER NOT NULL DEFAULT 1 CHECK (repeat_count >= 1 AND repeat_count <= 5),
    split_filter      TEXT NOT NULL DEFAULT 'all' CHECK (split_filter IN ('all', 'development', 'validation')),
    evaluator_digest  TEXT NOT NULL CHECK (length(evaluator_digest) = 64),
    input_fingerprint TEXT NOT NULL CHECK (length(input_fingerprint) = 64),
    state             TEXT NOT NULL CHECK (state IN ('running', 'completed', 'cancelled')),
    created_by        TEXT NOT NULL,
    created_at        INTEGER NOT NULL,
    completed_at      INTEGER
  ) STRICT;
  CREATE INDEX eval_batches_by_suite ON eval_batches(suite_id, created_at);

  CREATE TABLE eval_batch_items (
    id                  TEXT PRIMARY KEY NOT NULL,
    batch_id            TEXT NOT NULL REFERENCES eval_batches(id),
    case_id             TEXT NOT NULL REFERENCES eval_cases(id),
    variant_index       INTEGER NOT NULL CHECK (variant_index >= 0),
    repeat_index        INTEGER NOT NULL DEFAULT 1 CHECK (repeat_index >= 1 AND repeat_index <= 5),
    variant_label       TEXT NOT NULL,
    task_id             TEXT NOT NULL REFERENCES tasks(id),
    experiment_group_id TEXT REFERENCES experiment_groups(id),
    run_id              TEXT NOT NULL UNIQUE REFERENCES task_runs(id),
    grade_state         TEXT NOT NULL CHECK (grade_state IN ('pending', 'passed', 'failed', 'error')),
    passed_checks       INTEGER NOT NULL DEFAULT 0 CHECK (passed_checks >= 0),
    total_checks        INTEGER NOT NULL DEFAULT 0 CHECK (total_checks >= 0),
    grade_json          TEXT CHECK (grade_json IS NULL OR json_valid(grade_json)),
    graded_at           INTEGER,
    grading_claimed_at  INTEGER,
    UNIQUE (batch_id, case_id, variant_index, repeat_index)
  ) STRICT;
  CREATE INDEX eval_batch_items_by_batch ON eval_batch_items(batch_id, case_id, variant_index, repeat_index);
`;

const POLICY_RULES_DDL = `
  CREATE TABLE policy_rules (
    id                         TEXT PRIMARY KEY NOT NULL,
    project_id                 TEXT NOT NULL REFERENCES projects(id),
    rule_key                   TEXT NOT NULL,
    version                    INTEGER NOT NULL CHECK (version >= 1),
    priority                   TEXT NOT NULL CHECK (priority IN ('P1', 'P2', 'P3', 'P4')),
    kind                       TEXT NOT NULL CHECK (kind IN ('hard_guard', 'truth_check', 'eval_case', 'soft_instruction_pr')),
    title                      TEXT NOT NULL,
    rationale                  TEXT NOT NULL DEFAULT '',
    state                      TEXT NOT NULL CHECK (state IN ('draft', 'active', 'stale_review', 'retired', 'rolled_back')),
    verification_state         TEXT NOT NULL CHECK (verification_state IN (
                                 'unverified_suggestion', 'counterfactual_verified', 'eval_verified', 'bootstrap_waived')),
    spec_json                  TEXT NOT NULL CHECK (json_valid(spec_json)),
    rule_sha                   TEXT NOT NULL CHECK (length(rule_sha) = 64),
    origin_kind                TEXT NOT NULL CHECK (origin_kind IN (
                                 'run_failure', 'approval_reject', 'adjudication', 'goal_node_failure', 'manual')),
    origin_run_id              TEXT REFERENCES task_runs(id),
    origin_task_id             TEXT REFERENCES tasks(id),
    origin_approval_id         TEXT REFERENCES approvals(id),
    origin_goal_id             TEXT REFERENCES goals(id),
    origin_node_id             TEXT,
    feedback_tag               TEXT,
    source_blob_shas_json      TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(source_blob_shas_json)),
    draft_mode                 TEXT NOT NULL CHECK (draft_mode IN ('ai', 'manual')),
    draft_harness_id           TEXT REFERENCES harnesses(id),
    draft_prompt_blob_sha      TEXT CHECK (draft_prompt_blob_sha IS NULL OR length(draft_prompt_blob_sha) = 64),
    draft_response_blob_sha    TEXT CHECK (draft_response_blob_sha IS NULL OR length(draft_response_blob_sha) = 64),
    compile_cost_micro_usd     INTEGER CHECK (compile_cost_micro_usd IS NULL OR compile_cost_micro_usd >= 0),
    est_save_per_hit_micro_usd INTEGER CHECK (est_save_per_hit_micro_usd IS NULL OR est_save_per_hit_micro_usd >= 0),
    counterfactual_json        TEXT CHECK (counterfactual_json IS NULL OR json_valid(counterfactual_json)),
    promotion_receipt_json     TEXT CHECK (promotion_receipt_json IS NULL OR json_valid(promotion_receipt_json)),
    materialized_case_id       TEXT REFERENCES eval_cases(id),
    previous_rule_id           TEXT REFERENCES policy_rules(id),
    received_on                INTEGER NOT NULL,
    valid_from                 INTEGER,
    released_at                INTEGER,
    release_tombstone          TEXT,
    stale_reason               TEXT,
    hit_count                  INTEGER NOT NULL DEFAULT 0 CHECK (hit_count >= 0),
    blocked_count              INTEGER NOT NULL DEFAULT 0 CHECK (blocked_count >= 0),
    human_override_count       INTEGER NOT NULL DEFAULT 0 CHECK (human_override_count >= 0),
    last_hit_at                INTEGER,
    created_by                 TEXT NOT NULL,
    approved_by                TEXT,
    created_at                 INTEGER NOT NULL,
    updated_at                 INTEGER NOT NULL,
    UNIQUE (project_id, rule_key, version),
    CHECK (
      (priority = 'P1' AND kind = 'hard_guard') OR
      (priority = 'P2' AND kind = 'truth_check') OR
      (priority = 'P3' AND kind = 'eval_case') OR
      (priority = 'P4' AND kind = 'soft_instruction_pr')
    )
  ) STRICT;
  CREATE UNIQUE INDEX policy_rules_one_active_per_key
    ON policy_rules(project_id, rule_key) WHERE state IN ('active', 'stale_review');
  CREATE INDEX policy_rules_by_project_state ON policy_rules(project_id, state, priority, updated_at);
  CREATE INDEX policy_rules_by_key ON policy_rules(project_id, rule_key, version);
`;

const POLICY_RULE_EVENTS_DDL = `
  CREATE TABLE policy_rule_events (
    id          TEXT PRIMARY KEY NOT NULL,
    rule_id     TEXT NOT NULL REFERENCES policy_rules(id),
    project_id  TEXT NOT NULL REFERENCES projects(id),
    rule_sha    TEXT NOT NULL CHECK (length(rule_sha) = 64),
    event_kind  TEXT NOT NULL CHECK (event_kind IN (
                  'drafted', 'edited', 'counterfactual', 'activated', 'rolled_back',
                  'retired', 'stale_flagged', 'guard_checked', 'guard_blocked',
                  'human_override', 'truth_checked', 'truth_failed',
                  'instruction_applied', 'eval_case_materialized')),
    target_kind TEXT CHECK (target_kind IS NULL OR target_kind IN ('run', 'goal', 'delivery', 'branch', 'rule')),
    run_id      TEXT REFERENCES task_runs(id),
    goal_id     TEXT REFERENCES goals(id),
    tree_sha    TEXT,
    accepted    INTEGER CHECK (accepted IS NULL OR accepted IN (0, 1)),
    checked_at  INTEGER NOT NULL,
    actor       TEXT NOT NULL,
    detail_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail_json))
  ) STRICT;
  CREATE INDEX policy_rule_events_by_rule ON policy_rule_events(rule_id, checked_at);
  CREATE INDEX policy_rule_events_attestation
    ON policy_rule_events(project_id, tree_sha, rule_id, rule_sha, accepted, checked_at)
    WHERE tree_sha IS NOT NULL AND accepted IS NOT NULL;
  CREATE INDEX policy_rule_events_by_run ON policy_rule_events(run_id, checked_at) WHERE run_id IS NOT NULL;
  CREATE TRIGGER policy_rule_events_no_update
    BEFORE UPDATE ON policy_rule_events
  BEGIN
    SELECT RAISE(ABORT, 'policy_rule_events is append-only');
  END;
  CREATE TRIGGER policy_rule_events_no_delete
    BEFORE DELETE ON policy_rule_events
  BEGIN
    SELECT RAISE(ABORT, 'policy_rule_events is append-only');
  END;
`;

export const SCHEMA_SQL = `
  CREATE TABLE projects (
    id                 TEXT PRIMARY KEY NOT NULL,
    slug               TEXT NOT NULL UNIQUE,
    name               TEXT NOT NULL,
    workspace_root     TEXT NOT NULL UNIQUE,
    status             TEXT NOT NULL CHECK (status IN ('active', 'archived')),
    version            INTEGER NOT NULL CHECK (version > 0),
    truth_profile_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(truth_profile_json)),
    created_at         INTEGER NOT NULL,
    updated_at         INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE harnesses (
    id           TEXT PRIMARY KEY NOT NULL,
    adapter_kind TEXT NOT NULL CHECK (adapter_kind IN ('acp', 'openhands', 'proposal', 'fake')),
    version      INTEGER NOT NULL CHECK (version >= 1),
    enabled      INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    created_at   INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE harness_revisions (
    harness_id    TEXT NOT NULL REFERENCES harnesses(id),
    version       INTEGER NOT NULL CHECK (version >= 1),
    name          TEXT NOT NULL,
    bin_or_url    TEXT NOT NULL,
    args_json     TEXT NOT NULL CHECK (json_valid(args_json)),
    env_refs_json TEXT NOT NULL CHECK (json_valid(env_refs_json)),
    policy_json   TEXT NOT NULL CHECK (json_valid(policy_json)),
    created_at    INTEGER NOT NULL,
    PRIMARY KEY (harness_id, version)
  ) STRICT;

  CREATE TABLE harness_capabilities (
    harness_id               TEXT NOT NULL REFERENCES harnesses(id),
    version_id               TEXT NOT NULL,
    env                      TEXT NOT NULL CHECK (env IN ('linux', 'win32', 'darwin')),
    fs_delegate              INTEGER NOT NULL CHECK (fs_delegate IN (0, 1)),
    direct_disk_write_bypass INTEGER NOT NULL DEFAULT 1 CHECK (direct_disk_write_bypass IN (0, 1)),
    terminal_delegate        INTEGER NOT NULL CHECK (terminal_delegate IN (0, 1)),
    session_load             INTEGER NOT NULL CHECK (session_load IN (0, 1)),
    session_resume           INTEGER NOT NULL CHECK (session_resume IN (0, 1)),
    measured_at              INTEGER NOT NULL,
    evidence_ref             TEXT NOT NULL,
    PRIMARY KEY (harness_id, version_id, env)
  ) STRICT;

  CREATE TABLE agents (
    id         TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL REFERENCES projects(id),
    role       TEXT NOT NULL CHECK (role IN ('developer', 'product', 'reviewer')),
    version    INTEGER NOT NULL CHECK (version >= 1),
    enabled    INTEGER NOT NULL CHECK (enabled IN (0, 1)),
    created_at INTEGER NOT NULL,
    UNIQUE (id, project_id)
  ) STRICT;
  CREATE INDEX agents_by_project ON agents(project_id, created_at);

  CREATE TABLE agent_revisions (
    agent_id           TEXT NOT NULL REFERENCES agents(id),
    version            INTEGER NOT NULL CHECK (version >= 1),
    name               TEXT NOT NULL,
    default_harness_id TEXT NOT NULL REFERENCES harnesses(id),
    instructions       TEXT NOT NULL,
    require_approval   INTEGER NOT NULL CHECK (require_approval IN (0, 1)),
    created_at         INTEGER NOT NULL,
    PRIMARY KEY (agent_id, version)
  ) STRICT;

  CREATE TABLE agent_skills (
    agent_id TEXT NOT NULL,
    version  INTEGER NOT NULL,
    ordinal  INTEGER NOT NULL CHECK (ordinal >= 0 AND ordinal < 12),
    name     TEXT NOT NULL,
    source   TEXT NOT NULL,
    blob_sha TEXT NOT NULL,
    content  TEXT NOT NULL,
    PRIMARY KEY (agent_id, version, ordinal),
    UNIQUE (agent_id, version, name),
    FOREIGN KEY (agent_id, version) REFERENCES agent_revisions(agent_id, version)
  ) STRICT;

  CREATE TABLE sessions (
    id                TEXT PRIMARY KEY NOT NULL,
    project_id        TEXT NOT NULL REFERENCES projects(id),
    harness_id        TEXT NOT NULL REFERENCES harnesses(id),
    agent_id          TEXT,
    agent_version     INTEGER,
    worktree_path     TEXT NOT NULL,
    native_session_id TEXT,
    status            TEXT NOT NULL CHECK (status IN ('open', 'closed')),
    created_at        INTEGER NOT NULL,
    UNIQUE (id, project_id),
    FOREIGN KEY (agent_id, agent_version) REFERENCES agent_revisions(agent_id, version)
  ) STRICT;
  CREATE INDEX sessions_by_project ON sessions(project_id, created_at);

  CREATE TABLE tasks (
    id              TEXT PRIMARY KEY NOT NULL,
    project_id      TEXT NOT NULL REFERENCES projects(id),
    session_id      TEXT,
    title           TEXT NOT NULL,
    description     TEXT NOT NULL,
    acceptance      TEXT NOT NULL,
    acceptance_kind TEXT NOT NULL CHECK (acceptance_kind IN ('byte-review', 'evidence-review')),
    approval_base   TEXT NOT NULL,
    state           TEXT NOT NULL CHECK (state IN (
                      'draft','queued','running','waiting_approval','blocked',
                      'review_required','completed','failed','cancelled')),
    version         INTEGER NOT NULL CHECK (version > 0),
    created_at      INTEGER NOT NULL,
    UNIQUE (id, project_id),
    FOREIGN KEY (session_id, project_id) REFERENCES sessions(id, project_id)
  ) STRICT;
  CREATE INDEX tasks_by_project ON tasks(project_id, state, created_at);

  CREATE TABLE task_scope (
    task_id    TEXT PRIMARY KEY NOT NULL REFERENCES tasks(id),
    paths_json TEXT NOT NULL CHECK (json_valid(paths_json))
  ) STRICT;

  CREATE TABLE experiment_groups (
    id             TEXT PRIMARY KEY NOT NULL,
    task_id        TEXT NOT NULL REFERENCES tasks(id),
    base_sha       TEXT NOT NULL,
    max_slots      INTEGER NOT NULL DEFAULT 1 CHECK (max_slots >= 1 AND max_slots <= 2),
    created_by     TEXT NOT NULL,
    created_at     INTEGER NOT NULL,
    winning_run_id TEXT,
    decided_at     INTEGER,
    FOREIGN KEY (winning_run_id, id) REFERENCES task_runs(id, experiment_group_id)
  ) STRICT;
  CREATE INDEX experiment_groups_by_task ON experiment_groups(task_id, created_at);

  ${TASK_RUNS_DDL}

  CREATE TABLE task_run_events (
    id                   TEXT PRIMARY KEY NOT NULL,
    run_id               TEXT NOT NULL REFERENCES task_runs(id),
    seq                  INTEGER NOT NULL CHECK (seq > 0),
    kind                 TEXT NOT NULL CHECK (kind IN (
                           'started','message','tool_call','tool_result',
                           'checkpoint','verification','terminal','error')),
    evidence_source      TEXT NOT NULL CHECK (evidence_source IN ('client-executed', 'agent-claimed')),
    tree_sha             TEXT,
    blob_sha             TEXT CHECK (blob_sha IS NULL OR length(blob_sha) = 64),
    payload_json         TEXT CHECK (payload_json IS NULL OR json_valid(payload_json)),
    ignored_touched_json TEXT CHECK (ignored_touched_json IS NULL OR json_valid(ignored_touched_json)),
    created_at           INTEGER NOT NULL,
    UNIQUE (run_id, seq)
  ) STRICT;
  CREATE INDEX task_run_events_by_run ON task_run_events(run_id, seq);
  CREATE INDEX task_run_events_by_blob ON task_run_events(blob_sha) WHERE blob_sha IS NOT NULL;

  CREATE TABLE resource_epochs (
    resource_key TEXT PRIMARY KEY NOT NULL,
    last_token   INTEGER NOT NULL CHECK (last_token >= 0)
  ) STRICT;

  CREATE TABLE resource_locks (
    resource_key  TEXT PRIMARY KEY NOT NULL,
    run_id        TEXT REFERENCES task_runs(id),
    fencing_token INTEGER NOT NULL,
    lease_until   INTEGER NOT NULL,
    state         TEXT NOT NULL CHECK (state IN ('held', 'suspended', 'free')),
    CHECK ((state = 'free') = (run_id IS NULL))
  ) STRICT;
  CREATE INDEX resource_locks_by_run ON resource_locks(run_id) WHERE run_id IS NOT NULL;

  CREATE TABLE approvals (
    id             TEXT PRIMARY KEY NOT NULL,
    run_id         TEXT NOT NULL REFERENCES task_runs(id),
    kind           TEXT NOT NULL CHECK (kind IN ('proposal_write', 'tool_call', 'delivery_accept')),
    seq            INTEGER NOT NULL CHECK (seq >= 1),
    subject_digest TEXT NOT NULL,
    approval_base  TEXT NOT NULL,
    proposal_json  TEXT CHECK (proposal_json IS NULL OR json_valid(proposal_json)),
    effect_class   TEXT NOT NULL CHECK (effect_class IN ('in-worktree', 'external-effect')),
    state          TEXT NOT NULL CHECK (state IN (
                     'pending','approved','consuming','consumed',
                     'rejected','expired','interrupted','failed')),
    expires_at     INTEGER NOT NULL,
    decided_at     INTEGER,
    decided_by     TEXT,
    feedback_tag   TEXT
  ) STRICT;

  CREATE UNIQUE INDEX approvals_one_per_run
    ON approvals (run_id, kind) WHERE kind IN ('proposal_write', 'delivery_accept');
  CREATE UNIQUE INDEX approvals_tool_call_once
    ON approvals (run_id, seq) WHERE kind = 'tool_call';
  CREATE INDEX approvals_due ON approvals(state, expires_at);

  CREATE TABLE artifacts (
    id         TEXT PRIMARY KEY NOT NULL,
    task_id    TEXT NOT NULL REFERENCES tasks(id),
    run_id     TEXT NOT NULL REFERENCES task_runs(id),
    kind       TEXT NOT NULL,
    ref        TEXT NOT NULL,
    title      TEXT NOT NULL,
    created_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX artifacts_by_run ON artifacts(run_id, created_at);

  CREATE TABLE events (
    seq            INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id       TEXT NOT NULL UNIQUE,
    type           TEXT NOT NULL,
    schema_version INTEGER NOT NULL CHECK (schema_version > 0),
    project_id     TEXT REFERENCES projects(id),
    task_id        TEXT,
    run_id         TEXT,
    payload_json   TEXT NOT NULL CHECK (json_valid(payload_json)),
    occurred_at    INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX events_by_project ON events(project_id, seq);

  CREATE TABLE outbox (
    event_seq    INTEGER PRIMARY KEY NOT NULL REFERENCES events(seq),
    delivered_at INTEGER
  ) STRICT;
  CREATE INDEX outbox_pending ON outbox(event_seq) WHERE delivered_at IS NULL;

  CREATE TABLE schedules (
    id             TEXT PRIMARY KEY NOT NULL,
    project_id     TEXT NOT NULL REFERENCES projects(id),
    title          TEXT NOT NULL,
    template_json  TEXT NOT NULL CHECK (json_valid(template_json)),
    rule_json      TEXT NOT NULL CHECK (json_valid(rule_json)),
    request_key    TEXT NOT NULL UNIQUE,
    request_digest TEXT NOT NULL,
    state          TEXT NOT NULL CHECK (state IN ('active', 'paused', 'completed')),
    next_at        INTEGER,
    archived_at    INTEGER,
    created_at     INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX schedules_due ON schedules(state, next_at) WHERE archived_at IS NULL;

  CREATE TABLE schedule_firings (
    schedule_id TEXT NOT NULL REFERENCES schedules(id),
    trigger_key TEXT NOT NULL,
    due_at      INTEGER NOT NULL,
    recorded_at INTEGER NOT NULL,
    task_id     TEXT REFERENCES tasks(id),
    reason      TEXT,
    PRIMARY KEY (schedule_id, trigger_key),
    CHECK ((task_id IS NOT NULL AND reason IS NULL) OR (task_id IS NULL AND reason IS NOT NULL))
  ) STRICT;

  CREATE TABLE idempotency_keys (
    request_key TEXT PRIMARY KEY NOT NULL,
    fingerprint TEXT NOT NULL,
    target_id   TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE security_audit (
    seq         INTEGER PRIMARY KEY AUTOINCREMENT,
    occurred_at INTEGER NOT NULL,
    source      TEXT NOT NULL CHECK (source IN ('http','websocket','cli','runtime')),
    operation   TEXT NOT NULL,
    reason      TEXT NOT NULL,
    request_id  TEXT,
    run_id      TEXT
  ) STRICT;

  CREATE TABLE runtime_state (
    key        TEXT PRIMARY KEY NOT NULL,
    value      TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;

  CREATE TABLE eval_suites (
    id          TEXT PRIMARY KEY NOT NULL,
    project_id  TEXT NOT NULL REFERENCES projects(id),
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    version     INTEGER NOT NULL CHECK (version > 0),
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL,
    UNIQUE (project_id, name)
  ) STRICT;
  CREATE INDEX eval_suites_by_project ON eval_suites(project_id, created_at);

${EVAL_TABLES_DDL}

${RUN_TRUTH_VERDICTS_DDL}

  CREATE TABLE goals (
    id                  TEXT PRIMARY KEY NOT NULL,
    project_id          TEXT NOT NULL REFERENCES projects(id),
    title               TEXT NOT NULL,
    objective           TEXT NOT NULL,
    base_sha            TEXT NOT NULL,
    state               TEXT NOT NULL CHECK (state IN (
                          'drafting','awaiting_approval','running','reducing',
                          'conflict_escalated','partial_failed','review_required',
                          'completed','halted_budget','cancelled')),
    planner_harness_id  TEXT REFERENCES harnesses(id),
    resolver_harness_id TEXT REFERENCES harnesses(id),
    budget_json         TEXT NOT NULL CHECK (json_valid(budget_json)),
    merged_tree_sha     TEXT,
    summary_markdown    TEXT,
    verdict             TEXT CHECK (verdict IS NULL OR verdict IN ('green','amber','red')),
    error               TEXT,
    version             INTEGER NOT NULL CHECK (version >= 1),
    dispatch_paused     INTEGER NOT NULL DEFAULT 0 CHECK (dispatch_paused IN (0, 1)),
    created_at          INTEGER NOT NULL,
    started_at          INTEGER,
    ended_at            INTEGER
  ) STRICT;
  CREATE INDEX goals_by_project ON goals(project_id, state, created_at);

  CREATE TABLE goal_nodes (
    id                  TEXT PRIMARY KEY NOT NULL,
    goal_id             TEXT NOT NULL REFERENCES goals(id),
    ordinal             INTEGER NOT NULL CHECK (ordinal >= 0),
    node_key            TEXT NOT NULL,
    title               TEXT NOT NULL,
    objective           TEXT NOT NULL,
    deliverable         TEXT NOT NULL DEFAULT '',
    output_mode         TEXT NOT NULL CHECK (output_mode IN ('workspace','artifact')),
    criticality         TEXT NOT NULL CHECK (criticality IN ('critical','optional')),
    context_mode        TEXT NOT NULL CHECK (context_mode IN ('isolated','upstream-summary','blind-diff')),
    harness_id          TEXT NOT NULL REFERENCES harnesses(id),
    fallback_harness_id TEXT REFERENCES harnesses(id),
    agent_id            TEXT,
    agent_version       INTEGER,
    acceptance_kind     TEXT NOT NULL CHECK (acceptance_kind IN ('evidence-review','byte-review')),
    scope_hints_json    TEXT NOT NULL CHECK (json_valid(scope_hints_json)),
    checks_json         TEXT NOT NULL CHECK (json_valid(checks_json)),
    task_id             TEXT REFERENCES tasks(id),
    latest_run_id       TEXT REFERENCES task_runs(id),
    state               TEXT NOT NULL CHECK (state IN (
                          'pending','ready','running','retrying','succeeded',
                          'degraded','failed','blocked','blocked_safety','skipped')),
    attempt_count       INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    rework_count        INTEGER NOT NULL DEFAULT 0 CHECK (rework_count >= 0),
    failure_category    TEXT CHECK (failure_category IS NULL OR failure_category IN (
                          'transient','truth_failed','conflict','safety_denied','budget_or_cancelled')),
    failure_detail      TEXT,
    artifact_text       TEXT,
    result_tree_sha     TEXT,
    created_at          INTEGER NOT NULL,
    started_at          INTEGER,
    ended_at            INTEGER,
    UNIQUE (goal_id, node_key),
    UNIQUE (goal_id, id),
    FOREIGN KEY (agent_id, agent_version) REFERENCES agent_revisions(agent_id, version)
  ) STRICT;
  CREATE INDEX goal_nodes_by_goal ON goal_nodes(goal_id, ordinal);
  CREATE INDEX goal_nodes_by_task ON goal_nodes(task_id) WHERE task_id IS NOT NULL;

  CREATE TABLE goal_node_edges (
    goal_id      TEXT NOT NULL REFERENCES goals(id),
    from_node_id TEXT NOT NULL,
    to_node_id   TEXT NOT NULL,
    PRIMARY KEY (goal_id, from_node_id, to_node_id),
    CHECK (from_node_id != to_node_id),
    FOREIGN KEY (goal_id, from_node_id) REFERENCES goal_nodes(goal_id, id),
    FOREIGN KEY (goal_id, to_node_id) REFERENCES goal_nodes(goal_id, id)
  ) STRICT;

  CREATE TABLE goal_merge_attempts (
    id                  TEXT PRIMARY KEY NOT NULL,
    goal_id             TEXT NOT NULL REFERENCES goals(id),
    round               INTEGER NOT NULL CHECK (round >= 1),
    strategy            TEXT NOT NULL CHECK (strategy IN ('deterministic','ai_resolve')),
    conflict_files_json TEXT NOT NULL CHECK (json_valid(conflict_files_json)),
    resolver_run_id     TEXT REFERENCES task_runs(id),
    result_tree_sha     TEXT,
    state               TEXT NOT NULL CHECK (state IN ('running','succeeded','conflict','failed')),
    interrupted         INTEGER NOT NULL DEFAULT 0 CHECK (interrupted IN (0, 1)),
    detail              TEXT,
    created_at          INTEGER NOT NULL,
    ended_at            INTEGER,
    duration_ms         INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
    UNIQUE (goal_id, round)
  ) STRICT;
${RUN_ADJUDICATIONS_DDL}
${POLICY_RULES_DDL}
${POLICY_RULE_EVENTS_DDL}
`;

export function readSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  return Number(row?.user_version ?? 0);
}

export function assertStorageIdentity(db: DatabaseSync): void {
  const row = db.prepare('PRAGMA application_id').get() as { application_id?: number } | undefined;
  if (Number(row?.application_id) !== APPLICATION_ID) {
    throw new Error('Database application_id does not match AgentOS Core');
  }
}

function legacyDatabaseError(version: number): Error {
  return new Error(
    `Legacy AgentOS v1.x SQLite database detected (schema user_version=${version}). `
    + `AgentOS v2.0 uses a clean single-version schema (v${SCHEMA_VERSION}) without v1->v2 migration. `
    + 'Save your project truth profile & harness pricing memo, stop the daemon, remove agentos.sqlite '
    + '(plus agentos.sqlite-wal/-shm and old v1 backups; keep .env), and restart to initialize a fresh v2.0 database.',
  );
}

const schemaObjectsSql =
  "SELECT name, type, sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY name";
let expectedSchemaCache: string[] | null = null;

function getExpectedSchemaObjects(): string[] {
  if (!expectedSchemaCache) {
    const ref = new DatabaseSync(':memory:');
    try {
      ref.exec(SCHEMA_SQL);
      expectedSchemaCache = ref.prepare(schemaObjectsSql).all().map((row) => JSON.stringify(row));
    } finally {
      ref.close();
    }
  }
  return expectedSchemaCache;
}

export function assertStorageSchema(db: DatabaseSync): number {
  assertStorageIdentity(db);
  const version = readSchemaVersion(db);
  if (Number.isInteger(version) && version >= 1 && version <= LEGACY_MAX_SCHEMA_VERSION) {
    throw legacyDatabaseError(version);
  }
  if (version !== SCHEMA_VERSION) {
    throw new Error(`Unsupported SQLite schema version: ${version} (expected ${SCHEMA_VERSION})`);
  }
  const expected = getExpectedSchemaObjects();
  const actual = new Set(db.prepare(schemaObjectsSql).all().map((row) => JSON.stringify(row)));
  if (expected.some((def) => !actual.has(def))) {
    throw new Error(`SQLite schema version ${version} is missing or has modified required objects`);
  }
  return version;
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function upgradeV200ToV201(db: DatabaseSync): void {
  assertStorageIdentity(db);
  db.exec('BEGIN IMMEDIATE');
  try {
    const existingRows = db.prepare(`
      SELECT run_id, task_id, project_id, tree_sha, verdict, passed_checks, total_checks,
             reasons_json, results_json, duration_ms, notify_suppressed, evaluated_at
      FROM run_truth_verdicts
    `).all() as Array<{
      run_id: string;
      task_id: string;
      project_id: string;
      tree_sha: string;
      verdict: string;
      passed_checks: number;
      total_checks: number;
      reasons_json: string;
      results_json: string;
      duration_ms: number;
      notify_suppressed: number;
      evaluated_at: number;
    }>;

    // `run_truth_verdicts` has zero incoming FKs; recreating from exact DDL keeps sqlite_schema byte-identical to fresh v201.
    db.exec('DROP TABLE run_truth_verdicts');
    db.exec(RUN_TRUTH_VERDICTS_DDL);

    const insertStmt = db.prepare(`
      INSERT INTO run_truth_verdicts (
        run_id, task_id, project_id, tree_sha, verdict, passed_checks, total_checks,
        reasons_json, results_json, verdict_digest, contract_digest, evaluator_digest,
        negative_scope_json, blind_review_json, duration_ms, notify_suppressed, evaluated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', NULL, ?, ?, ?)
    `);
    for (const r of existingRows) {
      const contractDigest = sha256Hex(`v200-backfill:contract:${r.task_id}`);
      const evaluatorDigest = sha256Hex(`v200-backfill:evaluator:${r.project_id}:${r.total_checks}`);
      const verdictDigest = sha256Hex(
        `v200-backfill:verdict:${r.run_id}:${r.tree_sha}:${r.verdict}:${r.reasons_json}:${r.results_json}`,
      );
      insertStmt.run(
        r.run_id,
        r.task_id,
        r.project_id,
        r.tree_sha,
        r.verdict,
        r.passed_checks,
        r.total_checks,
        r.reasons_json,
        r.results_json,
        verdictDigest,
        contractDigest,
        evaluatorDigest,
        r.duration_ms,
        r.notify_suppressed,
        r.evaluated_at,
      );
    }

    db.exec(RUN_ADJUDICATIONS_DDL);
    db.exec('PRAGMA user_version = 201');
    const fkIssues = db.prepare('PRAGMA foreign_key_check').all();
    if (fkIssues.length > 0) {
      throw new Error(`Foreign key check failed during v200->v201 upgrade (${fkIssues.length} violation(s))`);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

const TASK_RUNS_V201_COLS = `
  id, project_id, task_id, session_id, attempt_no, run_base,
  parent_run_id, fork_from_tree, experiment_group_id,
  harness_id, harness_version, harness_bin_version,
  state, instruction, stop_requested, interrupted,
  result_tree_sha, summary, error,
  created_at, started_at, ended_at, duration_ms,
  token_in, token_out, token_source,
  prompt_cache_hit_tokens, prompt_cache_miss_tokens, cache_write_tokens,
  cost_micro_usd, write_enforcement
`;

function upgradeV201ToV202(db: DatabaseSync): void {
  assertStorageIdentity(db);
  // Copy through a staging table WITHOUT `ALTER TABLE RENAME` so SQLite never rewrites
  // incoming FOREIGN KEY DDL strings across the 11 child tables referencing `task_runs`.
  const prevFkRow = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys?: number } | undefined;
  const restoreFkOn = Number(prevFkRow?.foreign_keys ?? 1) !== 0;
  db.exec('PRAGMA foreign_keys = OFF');
  let inTx = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    inTx = true;
    db.exec('DROP TABLE IF EXISTS _task_runs_v201_bak');
    db.exec(`CREATE TABLE _task_runs_v201_bak AS SELECT ${TASK_RUNS_V201_COLS} FROM task_runs`);
    db.exec('DROP TABLE task_runs');
    db.exec(TASK_RUNS_DDL);
    db.exec(`
      INSERT INTO task_runs (${TASK_RUNS_V201_COLS}, sandbox_tier)
      SELECT ${TASK_RUNS_V201_COLS}, 'T0-worktree' FROM _task_runs_v201_bak
    `);
    db.exec('DROP TABLE _task_runs_v201_bak');
    db.exec('PRAGMA user_version = 202');
    const fkIssues = db.prepare('PRAGMA foreign_key_check').all();
    if (fkIssues.length > 0) {
      throw new Error(`Foreign key check failed during v201->v202 upgrade (${fkIssues.length} violation(s))`);
    }
    db.exec('COMMIT');
    inTx = false;
  } catch (error) {
    if (inTx) db.exec('ROLLBACK');
    throw error;
  } finally {
    if (restoreFkOn) db.exec('PRAGMA foreign_keys = ON');
  }
}

function upgradeV202ToV203(db: DatabaseSync): void {
  assertStorageIdentity(db);
  // Staging double-copy WITHOUT `ALTER TABLE RENAME` so incoming FK DDL stays byte-identical to fresh v203.
  const prevFkRow = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys?: number } | undefined;
  const restoreFkOn = Number(prevFkRow?.foreign_keys ?? 1) !== 0;
  db.exec('PRAGMA foreign_keys = OFF');
  let inTx = false;
  try {
    db.exec('BEGIN IMMEDIATE');
    inTx = true;

    const oldCases = db.prepare(`
      SELECT id, suite_id, ordinal, title, description, acceptance, acceptance_kind, paths_json, checks_json, created_at
      FROM eval_cases
      ORDER BY suite_id ASC, ordinal ASC
    `).all() as Array<{
      id: string;
      suite_id: string;
      ordinal: number;
      title: string;
      description: string;
      acceptance: string;
      acceptance_kind: string;
      paths_json: string;
      checks_json: string;
      created_at: number;
    }>;

    const oldBatches = db.prepare(`
      SELECT id, suite_id, project_id, base_sha, variants_json, max_slots, state, created_by, created_at, completed_at
      FROM eval_batches
      ORDER BY created_at ASC
    `).all() as Array<{
      id: string;
      suite_id: string;
      project_id: string;
      base_sha: string;
      variants_json: string;
      max_slots: number;
      state: string;
      created_by: string;
      created_at: number;
      completed_at: number | null;
    }>;

    db.exec('DROP TABLE IF EXISTS _eval_batch_items_v202_bak');
    db.exec(`
      CREATE TABLE _eval_batch_items_v202_bak AS
      SELECT id, batch_id, case_id, variant_index, variant_label, task_id, experiment_group_id,
             run_id, grade_state, passed_checks, total_checks, grade_json, graded_at, grading_claimed_at
      FROM eval_batch_items
    `);

    db.exec('DROP TABLE eval_batch_items');
    db.exec('DROP TABLE eval_batches');
    db.exec('DROP TABLE eval_cases');
    db.exec(EVAL_TABLES_DDL);

    const insCase = db.prepare(`
      INSERT INTO eval_cases (
        id, suite_id, ordinal, title, description, acceptance, acceptance_kind, split, paths_json, checks_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'development', ?, ?, ?)
    `);
    const casesBySuite = new Map<string, typeof oldCases>();
    for (const c of oldCases) {
      insCase.run(
        c.id, c.suite_id, c.ordinal, c.title, c.description, c.acceptance, c.acceptance_kind,
        c.paths_json, c.checks_json, c.created_at,
      );
      const list = casesBySuite.get(c.suite_id) ?? [];
      list.push(c);
      casesBySuite.set(c.suite_id, list);
    }

    const insBatch = db.prepare(`
      INSERT INTO eval_batches (
        id, suite_id, project_id, base_sha, variants_json, max_slots,
        repeat_count, split_filter, evaluator_digest, input_fingerprint,
        state, created_by, created_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, 1, 'all', ?, ?, ?, ?, ?, ?)
    `);
    for (const b of oldBatches) {
      const suiteCases = casesBySuite.get(b.suite_id) ?? [];
      const evalDigest = sha256Hex(
        `v202-backfill:evaluator:${b.suite_id}:${suiteCases.map((c) => `${c.id}:${c.checks_json}`).join('|')}`,
      );
      const inputFingerprint = sha256Hex(
        `v202-backfill:input:${b.suite_id}:${b.base_sha}:1:all:${b.max_slots}:${evalDigest}:${suiteCases.map((c) => `${c.id}:${c.ordinal}:${c.paths_json}`).join('|')}`,
      );
      insBatch.run(
        b.id, b.suite_id, b.project_id, b.base_sha, b.variants_json, b.max_slots,
        evalDigest, inputFingerprint, b.state, b.created_by, b.created_at, b.completed_at,
      );
    }

    db.exec(`
      INSERT INTO eval_batch_items (
        id, batch_id, case_id, variant_index, repeat_index, variant_label, task_id,
        experiment_group_id, run_id, grade_state, passed_checks, total_checks,
        grade_json, graded_at, grading_claimed_at
      )
      SELECT id, batch_id, case_id, variant_index, 1, variant_label, task_id,
             experiment_group_id, run_id, grade_state, passed_checks, total_checks,
             grade_json, graded_at, grading_claimed_at
      FROM _eval_batch_items_v202_bak
    `);
    db.exec('DROP TABLE _eval_batch_items_v202_bak');

    db.exec(POLICY_RULES_DDL);
    db.exec(POLICY_RULE_EVENTS_DDL);
    db.exec('PRAGMA user_version = 203');

    const fkIssues = db.prepare('PRAGMA foreign_key_check').all();
    if (fkIssues.length > 0) {
      throw new Error(`Foreign key check failed during v202->v203 upgrade (${fkIssues.length} violation(s))`);
    }
    db.exec('COMMIT');
    inTx = false;
  } catch (error) {
    if (inTx) db.exec('ROLLBACK');
    throw error;
  } finally {
    if (restoreFkOn) db.exec('PRAGMA foreign_keys = ON');
  }
}

export function migrateSchema(db: DatabaseSync): void {
  let current = readSchemaVersion(db);
  if (!Number.isInteger(current) || current < 0) {
    throw new Error(`Unsupported SQLite schema version: ${current} (expected ${SCHEMA_VERSION})`);
  }
  if (current === 0) {
    const existing = db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
    const idRow = db.prepare('PRAGMA application_id').get() as { application_id?: number } | undefined;
    if (existing || Number(idRow?.application_id ?? 0) !== 0) {
      throw new Error('Refusing to initialize a non-empty foreign SQLite database');
    }
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(SCHEMA_SQL);
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      db.exec(`PRAGMA application_id = ${APPLICATION_ID}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return;
  }

  if (current === 200) {
    upgradeV200ToV201(db);
    current = 201;
  }
  if (current === 201) {
    upgradeV201ToV202(db);
    current = 202;
  }
  if (current === 202) {
    upgradeV202ToV203(db);
    current = 203;
  }

  assertStorageSchema(db);
}
