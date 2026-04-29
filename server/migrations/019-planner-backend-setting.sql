-- Planner backend selection.
--
-- Planner tasks used to be hard-wired to Claude Code because the bootstrap
-- only supported `claude -p --output-format json`. The worker bootstrap now
-- supports planner execution through the backend registry. This setting only
-- affects newly queued planner tasks; each task records the selected backend
-- in tasks.worker_backend at dispatch time.

INSERT OR IGNORE INTO settings (key, value) VALUES ('planner_backend', 'claude');
