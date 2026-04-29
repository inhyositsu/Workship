-- Agent runtime effort settings.
-- Model and effort are intentionally separate because Codex/Claude expose
-- reasoning depth as a runtime option, not as part of the model id.

INSERT OR IGNORE INTO settings (key, value) VALUES ('worker_claude_effort', 'medium');
INSERT OR IGNORE INTO settings (key, value) VALUES ('planner_claude_effort', 'medium');
INSERT OR IGNORE INTO settings (key, value) VALUES ('worker_codex_effort', 'medium');
INSERT OR IGNORE INTO settings (key, value) VALUES ('planner_codex_effort', 'medium');
