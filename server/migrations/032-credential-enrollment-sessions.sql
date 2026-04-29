-- Browser-based credential enrollment sessions.
--
-- Each session is an ephemeral runtime where the user runs the provider's
-- official login CLI, then Workship imports the provider auth file into the
-- existing credential pool.

CREATE TABLE IF NOT EXISTS credential_enrollment_sessions (
  id TEXT PRIMARY KEY,
  user TEXT,
  provider TEXT NOT NULL,
  target_slot_id INTEGER,
  status TEXT NOT NULL CHECK (status IN (
    'starting', 'running', 'importing', 'imported',
    'cancelling', 'cancelled', 'failed', 'expired'
  )),
  runtime_id TEXT,
  error TEXT,
  imported_slot_id INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ended_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_credential_enrollment_sessions_provider
  ON credential_enrollment_sessions(provider);

CREATE INDEX IF NOT EXISTS idx_credential_enrollment_sessions_status
  ON credential_enrollment_sessions(status);

CREATE INDEX IF NOT EXISTS idx_credential_enrollment_sessions_expires
  ON credential_enrollment_sessions(expires_at);

CREATE INDEX IF NOT EXISTS idx_credential_enrollment_sessions_runtime
  ON credential_enrollment_sessions(runtime_id)
  WHERE runtime_id IS NOT NULL;
