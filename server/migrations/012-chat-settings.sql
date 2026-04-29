-- Seed default settings keys for the chat / LLM provider feature.
-- These rows make the keys show up in /settings automatically; values
-- default to sensible endpoints where possible, and empty strings where
-- the user must fill in (API keys, model names for providers we don't
-- want to presume).
--
-- INSERT OR IGNORE so rerunning / upgrading never clobbers a user
-- value that was already set.

INSERT OR IGNORE INTO settings (key, value) VALUES ('llm_default_provider',    'anthropic');
INSERT OR IGNORE INTO settings (key, value) VALUES ('llm_anthropic_base_url',  'https://api.anthropic.com');
INSERT OR IGNORE INTO settings (key, value) VALUES ('llm_anthropic_api_key',   '');
INSERT OR IGNORE INTO settings (key, value) VALUES ('llm_anthropic_model',     'claude-sonnet-4-6');
INSERT OR IGNORE INTO settings (key, value) VALUES ('llm_openai_base_url',     '');
INSERT OR IGNORE INTO settings (key, value) VALUES ('llm_openai_api_key',      '');
INSERT OR IGNORE INTO settings (key, value) VALUES ('llm_openai_model',        '');
INSERT OR IGNORE INTO settings (key, value) VALUES ('llm_ollama_base_url',     'http://127.0.0.1:11434');
INSERT OR IGNORE INTO settings (key, value) VALUES ('llm_ollama_model',        'llama3.2');
