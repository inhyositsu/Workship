-- Live agent foundation schema.
--
-- Tracks long-lived interactive sessions (future runtime and web-console
-- layers) separately from task rows, while keeping task checkout path
-- unchanged.

CREATE TABLE live_agent_sessions (
  id TEXT PRIMARY KEY,
  user TEXT,
  title TEXT,
  backend TEXT NOT NULL,
  status TEXT NOT NULL,
  vm_id INTEGER,
  slot_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  ended_at INTEGER,
  error TEXT
);

CREATE INDEX idx_live_agent_sessions_status ON live_agent_sessions(status);
CREATE INDEX idx_live_agent_sessions_backend ON live_agent_sessions(backend);

ALTER TABLE credential_slots ADD COLUMN live_session_id TEXT;
ALTER TABLE codex_credential_slots ADD COLUMN live_session_id TEXT;

CREATE UNIQUE INDEX credential_slots_live_session_id_uniq
  ON credential_slots(live_session_id) WHERE live_session_id IS NOT NULL;

CREATE UNIQUE INDEX codex_credential_slots_live_session_id_uniq
  ON codex_credential_slots(live_session_id) WHERE live_session_id IS NOT NULL;
