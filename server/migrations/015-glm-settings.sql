-- Seed default settings keys for the GLM (z.ai) LLM provider.

INSERT OR IGNORE INTO settings (key, value) VALUES ('llm_glm_base_url', 'https://api.z.ai/api/paas/v4');
INSERT OR IGNORE INTO settings (key, value) VALUES ('llm_glm_api_key',  '');
INSERT OR IGNORE INTO settings (key, value) VALUES ('llm_glm_model',    'glm-4.6');
