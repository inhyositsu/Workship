-- Main Agent operator token tracking and audit events.

ALTER TABLE live_agent_sessions ADD COLUMN operator_token_hash TEXT;
ALTER TABLE live_agent_sessions ADD COLUMN operator_token_expires_at INTEGER;
ALTER TABLE live_agent_sessions ADD COLUMN operator_token_revoked_at INTEGER;

CREATE INDEX IF NOT EXISTS idx_live_agent_sessions_operator_token_hash
  ON live_agent_sessions(operator_token_hash)
  WHERE operator_token_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_live_agent_sessions_operator_token_expires_at
  ON live_agent_sessions(operator_token_expires_at)
  WHERE operator_token_expires_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS live_agent_session_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  body_md TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_live_agent_session_events_session_id
  ON live_agent_session_events(session_id, created_at);
