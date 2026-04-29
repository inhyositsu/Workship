-- Workship-owned project / pipeline management.
--
-- This moves pipeline bookkeeping out of product git repos. Product repos keep
-- code and product docs; Workship stores task lists, status history, attempts,
-- review/revise/publish metadata, and next actions.

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pipelines (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  default_target_repo TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(project_id, key)
);

CREATE INDEX IF NOT EXISTS idx_pipelines_project
  ON pipelines(project_id);

CREATE TABLE IF NOT EXISTS pipeline_tasks (
  id TEXT PRIMARY KEY,
  pipeline_id TEXT NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'planned',
  scope_md TEXT NOT NULL DEFAULT '',
  plan_md TEXT NOT NULL DEFAULT '',
  plan_path TEXT NOT NULL DEFAULT '',
  target_repo TEXT NOT NULL DEFAULT '',
  workship_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
  feature_branch TEXT NOT NULL DEFAULT '',
  pr_url TEXT NOT NULL DEFAULT '',
  pr_number INTEGER,
  merge_commit TEXT NOT NULL DEFAULT '',
  merged_at INTEGER,
  dependencies_json TEXT NOT NULL DEFAULT '[]',
  acceptance_json TEXT NOT NULL DEFAULT '[]',
  findings_json TEXT NOT NULL DEFAULT '[]',
  revise_iteration INTEGER NOT NULL DEFAULT 0,
  next_action TEXT NOT NULL DEFAULT '',
  blocking_reason TEXT NOT NULL DEFAULT '',
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(pipeline_id, key)
);

CREATE INDEX IF NOT EXISTS idx_pipeline_tasks_pipeline_status
  ON pipeline_tasks(pipeline_id, status, key);

CREATE INDEX IF NOT EXISTS idx_pipeline_tasks_workship_task
  ON pipeline_tasks(workship_task_id);

CREATE TABLE IF NOT EXISTS pipeline_task_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pipeline_task_id TEXT NOT NULL REFERENCES pipeline_tasks(id) ON DELETE CASCADE,
  workship_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  attempt_no INTEGER NOT NULL,
  relation TEXT NOT NULL DEFAULT 'implementation',
  created_at INTEGER NOT NULL,
  UNIQUE(pipeline_task_id, workship_task_id),
  UNIQUE(pipeline_task_id, attempt_no)
);

CREATE INDEX IF NOT EXISTS idx_pipeline_task_attempts_workship_task
  ON pipeline_task_attempts(workship_task_id);

CREATE TABLE IF NOT EXISTS pipeline_task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pipeline_task_id TEXT NOT NULL REFERENCES pipeline_tasks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  body_md TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pipeline_task_events_task
  ON pipeline_task_events(pipeline_task_id, created_at);
