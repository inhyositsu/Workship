-- Seed the agent system prompt into settings so it's editable from /settings.
-- Empty value means "use the default baked into server/agent/tools.js".
INSERT OR IGNORE INTO settings (key, value) VALUES ('agent_system_prompt', '');
