-- gpt-5.3-codex-spark has a separate quota pool and can be exhausted while
-- regular Codex models are still available. Move existing default installs to
-- the standard worker model without overriding explicit user choices.
UPDATE settings
SET value = 'gpt-5.4'
WHERE key = 'worker_codex_model'
  AND value = 'gpt-5.3-codex-spark';

INSERT OR IGNORE INTO settings (key, value)
VALUES ('worker_codex_model', 'gpt-5.4');
