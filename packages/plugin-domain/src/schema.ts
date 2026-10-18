export const SCHEMA_VERSION = 9

/**
 * Row versions guard project/profile edits; `archived_at` retires a project's
 * intake without touching its history. Profile `revision` stays bound to runs.
 */
export const MIGRATION_V9 = `
ALTER TABLE projects ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE projects ADD COLUMN archived_at TEXT;
ALTER TABLE profiles ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
`

/** Historical references stay separate from execution dependencies. */
export const MIGRATION_V8 = `
ALTER TABLE issues ADD COLUMN related_issues_json TEXT NOT NULL DEFAULT '[]';
`

/**
 * `boundaryMode` is no longer a profile configuration input: DSH always runs
 * native-tools and CLI harnesses always run trusted-host. Strip it from the
 * current profile config only; `profile_revisions` history stays untouched.
 */
export const MIGRATION_V7 = `
UPDATE profiles SET config_json = json_remove(config_json, '$.boundaryMode')
WHERE json_type(config_json, '$.boundaryMode') IS NOT NULL;
`

/** ALLMIND no longer applies deliveries; the main agent marks them applied. */
export const MIGRATION_V6 = `
ALTER TABLE issues ADD COLUMN applied_at TEXT;
ALTER TABLE issues ADD COLUMN applied_revision TEXT;
ALTER TABLE evaluations ADD COLUMN evaluator_ref TEXT;

UPDATE issues SET
  applied_at = (SELECT a.updated_at FROM applications a
    WHERE a.issue_id = issues.id AND a.delivery_id = issues.accepted_delivery_id AND a.status = 'applied'
    ORDER BY a.updated_at DESC LIMIT 1),
  applied_revision = (SELECT CASE WHEN p.kind = 'git' THEN a.result_target ELSE NULL END
    FROM applications a JOIN projects p ON p.id = a.project_id
    WHERE a.issue_id = issues.id AND a.delivery_id = issues.accepted_delivery_id AND a.status = 'applied'
    ORDER BY a.updated_at DESC LIMIT 1)
WHERE status = 'accepted' AND accepted_delivery_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM applications a WHERE a.issue_id = issues.id AND a.delivery_id = issues.accepted_delivery_id AND a.status = 'applied');
`

/** Read-only reference paths and issue attachments carried into each run. */
export const MIGRATION_V5 = `
ALTER TABLE issues ADD COLUMN references_json TEXT NOT NULL DEFAULT '[]';
CREATE TABLE issue_attachments (
  issue_id TEXT NOT NULL REFERENCES issues(id),
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  bytes BLOB NOT NULL,
  PRIMARY KEY (issue_id, name)
) STRICT;
`

/** Existing full harness configuration was never recorded; do not fabricate it. */
export const MIGRATION_V4 = `
ALTER TABLE issues ADD COLUMN access_mode TEXT NOT NULL DEFAULT 'workspace-write';
ALTER TABLE issues ADD COLUMN attendance TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE issues ADD COLUMN isolation_requirement TEXT NOT NULL DEFAULT 'trusted-host';
ALTER TABLE profile_revisions ADD COLUMN harness_id TEXT;
ALTER TABLE profile_revisions ADD COLUMN config_json TEXT;
ALTER TABLE runs ADD COLUMN execution_snapshot TEXT;
ALTER TABLE runs ADD COLUMN input_binding TEXT;
CREATE TABLE storage_settings (id INTEGER PRIMARY KEY CHECK (id = 1), policy_json TEXT NOT NULL) STRICT;
CREATE TABLE storage_reservations (
  run_id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  remaining_bytes INTEGER NOT NULL,
  execution_base_bytes INTEGER NOT NULL DEFAULT 0,
  artifact_ready INTEGER NOT NULL DEFAULT 0,
  published INTEGER NOT NULL DEFAULT 0,
  operation_exit_confirmed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
) STRICT;
`

export const DEFAULT_HARNESS_ID = 'dsh-acp-0.1.7'

export const MIGRATION_V3 = `
ALTER TABLE profiles ADD COLUMN harness_id TEXT NOT NULL DEFAULT '${DEFAULT_HARNESS_ID}';
ALTER TABLE profiles ADD COLUMN config_json TEXT NOT NULL DEFAULT '{}';

UPDATE profiles SET config_json = json_object(
  'providerRef', provider_ref,
  'modelId', model_id,
  'reasoningEffort', reasoning_effort
);
`

export const MIGRATION_V2 = `
ALTER TABLE issues ADD COLUMN owned_paths TEXT NOT NULL DEFAULT '[]';
ALTER TABLE issues ADD COLUMN read_only_paths TEXT NOT NULL DEFAULT '[]';

CREATE TABLE scheduler_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version INTEGER NOT NULL,
  global_max_active INTEGER NOT NULL,
  profile_limits TEXT NOT NULL,
  provider_limits TEXT NOT NULL
) STRICT;
INSERT INTO scheduler_settings VALUES (1, 1, 4, '{}', '{}');

CREATE TABLE project_dispatch (
  project_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  paused INTEGER NOT NULL,
  environment_code TEXT,
  environment_diagnostic TEXT,
  environment_created_at TEXT
) STRICT;
INSERT INTO project_dispatch (project_id, version, paused)
  SELECT id, 1, 0 FROM projects;

CREATE TABLE scheduler_cursor (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  project_id TEXT,
  profile_id TEXT
) STRICT;
INSERT INTO scheduler_cursor (id) VALUES (1);

CREATE TABLE run_checkpoints (
  id TEXT PRIMARY KEY,
  issue_id TEXT NOT NULL,
  run_id TEXT NOT NULL UNIQUE,
  base_ref TEXT,
  manifest_sha256 TEXT NOT NULL,
  files TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
`

export const MIGRATION_V1 = `
CREATE TABLE projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  root_path TEXT NOT NULL,
  target_branch TEXT,
  verification_command TEXT,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE profiles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  avatar_preset_id TEXT NOT NULL,
  provider_ref TEXT NOT NULL,
  model_id TEXT NOT NULL,
  reasoning_effort TEXT,
  revision INTEGER NOT NULL,
  disabled INTEGER NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE profile_revisions (
  profile_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  provider_ref TEXT NOT NULL,
  model_id TEXT NOT NULL,
  reasoning_effort TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (profile_id, revision)
) STRICT;

CREATE TABLE issues (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  acceptance_criteria TEXT NOT NULL,
  dispatch_mode TEXT NOT NULL,
  dispatch_profile_id TEXT,
  requester_ref TEXT NOT NULL,
  client_request_id TEXT,
  status TEXT NOT NULL,
  version INTEGER NOT NULL,
  generation INTEGER NOT NULL,
  current_run_id TEXT,
  accepted_delivery_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE UNIQUE INDEX issues_client_request
  ON issues(project_id, requester_ref, client_request_id)
  WHERE client_request_id IS NOT NULL;

CREATE INDEX issues_project_status_created
  ON issues(project_id, status, created_at, id);

CREATE TABLE issue_dependencies (
  issue_id TEXT NOT NULL,
  depends_on TEXT NOT NULL,
  PRIMARY KEY (issue_id, depends_on)
) STRICT;

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  issue_id TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  status TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  profile_revision INTEGER NOT NULL,
  provider_ref TEXT NOT NULL,
  model_id TEXT NOT NULL,
  reasoning_effort TEXT,
  session_id TEXT,
  workspace_path TEXT NOT NULL,
  base_ref TEXT,
  generation INTEGER NOT NULL,
  claimed_by TEXT,
  started_at TEXT,
  ended_at TEXT,
  UNIQUE (issue_id, attempt)
) STRICT;

CREATE UNIQUE INDEX runs_one_live
  ON runs(issue_id)
  WHERE status IN ('starting', 'running', 'needs_input', 'cancelling');

CREATE INDEX runs_profile ON runs(profile_id, profile_revision);

CREATE TABLE deliveries (
  id TEXT PRIMARY KEY,
  issue_id TEXT NOT NULL,
  run_id TEXT NOT NULL UNIQUE,
  profile_id TEXT NOT NULL,
  profile_revision INTEGER NOT NULL,
  summary TEXT NOT NULL,
  final_response TEXT,
  files TEXT NOT NULL,
  evidence TEXT NOT NULL,
  manifest_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE evaluations (
  id TEXT PRIMARY KEY,
  issue_id TEXT NOT NULL,
  delivery_id TEXT,
  run_id TEXT NOT NULL,
  profile_id TEXT NOT NULL,
  profile_revision INTEGER NOT NULL,
  score INTEGER NOT NULL,
  comment TEXT NOT NULL,
  revision INTEGER NOT NULL,
  active INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  CHECK (score >= 1 AND score <= 5)
) STRICT;

CREATE UNIQUE INDEX evaluations_one_active
  ON evaluations(issue_id)
  WHERE active = 1;

CREATE TABLE applications (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  issue_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  status TEXT NOT NULL,
  expected_target TEXT,
  result_target TEXT,
  diagnostic TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE application_evidence (
  application_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  kind TEXT NOT NULL,
  label TEXT NOT NULL,
  outcome TEXT NOT NULL,
  detail TEXT,
  PRIMARY KEY (application_id, ordinal)
) STRICT;

CREATE TABLE comments (
  id TEXT PRIMARY KEY,
  issue_id TEXT NOT NULL,
  text TEXT NOT NULL,
  author TEXT NOT NULL,
  delivered INTEGER NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE questions (
  id TEXT PRIMARY KEY,
  issue_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  items TEXT NOT NULL,
  answers TEXT,
  created_at TEXT NOT NULL,
  answered_at TEXT
) STRICT;

CREATE TABLE run_messages (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  text TEXT NOT NULL,
  delivered INTEGER NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE events (
  sequence INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  issue_id TEXT,
  run_id TEXT,
  type TEXT NOT NULL,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX events_project_sequence ON events(project_id, sequence);

CREATE TABLE idempotency (
  actor_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  key TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (actor_id, project_id, operation, key)
) STRICT;
`
