-- Codex worker backend support.
--
-- `settings.worker_backend` controls new implementer tasks only. Planner
-- tasks stay on Claude for now because their one-shot JSON contract is
-- Claude-specific.
--
-- `tasks.worker_backend` records the backend chosen at dispatch time so
-- cleanup/pullback uses the same credential pool even if settings change
-- while a task is running.

ALTER TABLE tasks ADD COLUMN worker_backend TEXT;

INSERT OR IGNORE INTO settings (key, value) VALUES ('worker_backend', 'claude');
INSERT OR IGNORE INTO settings (key, value) VALUES ('worker_codex_model', 'gpt-5.3-codex-spark');

CREATE TABLE codex_credential_slots (
  id INTEGER PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'empty', -- 'empty' | 'idle' | 'in-use' | 'dead'
  task_id TEXT,
  auth_json TEXT,
  last_used_at INTEGER,
  last_rotated_at INTEGER,
  note TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE SET NULL
);

CREATE UNIQUE INDEX codex_credential_slots_task_id_uniq
  ON codex_credential_slots(task_id) WHERE task_id IS NOT NULL;

INSERT INTO codex_credential_slots (id, status, created_at, updated_at)
SELECT n, 'empty', strftime('%s','now'), strftime('%s','now')
FROM (SELECT 1 AS n UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5
      UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9 UNION SELECT 10);
