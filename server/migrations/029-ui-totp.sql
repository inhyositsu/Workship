CREATE TABLE IF NOT EXISTS ui_totp_settings (
  user_id TEXT PRIMARY KEY REFERENCES ui_users(id) ON DELETE CASCADE,
  secret_b32 TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  pending INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  enabled_at INTEGER,
  last_used_step INTEGER
);

CREATE TABLE IF NOT EXISTS ui_totp_recovery_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES ui_users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL UNIQUE,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_ui_totp_recovery_user
  ON ui_totp_recovery_codes(user_id);

CREATE TABLE IF NOT EXISTS ui_second_factor_challenges (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES ui_users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  next_path TEXT NOT NULL DEFAULT '/',
  ip TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_ui_second_factor_challenges_user
  ON ui_second_factor_challenges(user_id);
CREATE INDEX IF NOT EXISTS idx_ui_second_factor_challenges_expires
  ON ui_second_factor_challenges(expires_at);
