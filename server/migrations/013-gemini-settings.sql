-- Seed default settings keys for the Gemini LLM provider.

INSERT OR IGNORE INTO settings (key, value) VALUES ('llm_gemini_base_url', 'https://generativelanguage.googleapis.com');
INSERT OR IGNORE INTO settings (key, value) VALUES ('llm_gemini_api_key',  '');
INSERT OR IGNORE INTO settings (key, value) VALUES ('llm_gemini_model',    'gemini-2.5-flash');
