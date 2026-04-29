-- Distinguish legacy live-agent sessions from browser Main Agent sessions.

ALTER TABLE live_agent_sessions ADD COLUMN session_kind TEXT NOT NULL DEFAULT 'live';

