-- Planner-specific Codex model.
--
-- Planner and implementer/reviewer workloads have different latency and
-- reasoning-depth tradeoffs. Keep worker_codex_model for implementation
-- phases, and let planner Codex tasks use a separate model.

INSERT OR IGNORE INTO settings (key, value) VALUES ('planner_codex_model', 'gpt-5.5');
