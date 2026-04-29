-- Record task-level agent runtime metadata reported by worker bootstrap.

ALTER TABLE tasks ADD COLUMN agent_backend_reported TEXT;
ALTER TABLE tasks ADD COLUMN agent_execution TEXT;
ALTER TABLE tasks ADD COLUMN agent_model TEXT;
ALTER TABLE tasks ADD COLUMN agent_effort TEXT;
ALTER TABLE tasks ADD COLUMN agent_runtime_reported_at INTEGER;
