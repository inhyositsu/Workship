// Settings — key/value store backed by `settings` table.
// v0.1 only exposes form; save path not wired until Phase 0.4.

const express = require('express');
const { db } = require('../db');
const agentBackends = require('../agent_backends');
const workerRuntimes = require('../worker_runtimes');

const router = express.Router();
const HIDDEN_SETTING_KEYS = new Set(['_csrf', 'ui_public_csrf_secret']);

router.get('/ollama-models', async (req, res) => {
  try {
    const base = (db.prepare("SELECT value FROM settings WHERE key='llm_ollama_base_url'").get()?.value || '').replace(/\/+$/, '');
    if (!base) return res.status(400).json({ error: 'llm_ollama_base_url not configured' });
    const r = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) return res.status(r.status).json({ error: `ollama ${r.status}` });
    const body = await r.json();
    const EMBED_RE = /embed|bge-m3/i;
    const models = (body.models || [])
      .map(m => m.name)
      .filter(n => !EMBED_RE.test(n))
      .sort();
    res.json({ models });
  } catch (err) {
    res.status(502).json({ error: err.message || String(err) });
  }
});

router.get('/anthropic-models', async (req, res) => {
  try {
    const base = (db.prepare("SELECT value FROM settings WHERE key='llm_anthropic_base_url'").get()?.value || '').replace(/\/+$/, '');
    const key  = db.prepare("SELECT value FROM settings WHERE key='llm_anthropic_api_key'").get()?.value || '';
    if (!base) return res.status(400).json({ error: 'llm_anthropic_base_url not configured' });
    if (!key)  return res.status(400).json({ error: 'llm_anthropic_api_key not configured' });
    const r = await fetch(`${base}/v1/models?limit=1000`, {
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      return res.status(r.status).json({ error: `anthropic ${r.status}: ${t.slice(0, 300)}` });
    }
    const body = await r.json();
    const models = (body.data || []).map(m => m.id).filter(Boolean).sort();
    res.json({ models });
  } catch (err) {
    res.status(502).json({ error: err.message || String(err) });
  }
});

router.get('/openai-models', async (req, res) => {
  try {
    const base = (db.prepare("SELECT value FROM settings WHERE key='llm_openai_base_url'").get()?.value || '').replace(/\/+$/, '');
    const key  = db.prepare("SELECT value FROM settings WHERE key='llm_openai_api_key'").get()?.value || '';
    if (!base) return res.status(400).json({ error: 'llm_openai_base_url not configured' });
    const headers = { 'content-type': 'application/json' };
    if (key) headers['authorization'] = `Bearer ${key}`;
    const r = await fetch(`${base}/v1/models`, {
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      return res.status(r.status).json({ error: `openai ${r.status}: ${t.slice(0, 300)}` });
    }
    const body = await r.json();
    const models = (body.data || []).map(m => m.id).filter(Boolean).sort();
    res.json({ models });
  } catch (err) {
    res.status(502).json({ error: err.message || String(err) });
  }
});

router.get('/glm-models', async (req, res) => {
  try {
    const base = (db.prepare("SELECT value FROM settings WHERE key='llm_glm_base_url'").get()?.value || '').replace(/\/+$/, '');
    const key  = db.prepare("SELECT value FROM settings WHERE key='llm_glm_api_key'").get()?.value || '';
    if (!base) return res.status(400).json({ error: 'llm_glm_base_url not configured' });
    if (!key)  return res.status(400).json({ error: 'llm_glm_api_key not configured' });
    const r = await fetch(`${base}/models`, {
      headers: { 'authorization': `Bearer ${key}` },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      return res.status(r.status).json({ error: `glm ${r.status}: ${t.slice(0, 300)}` });
    }
    const body = await r.json();
    const EMBED_RE = /embed|embedding/i;
    const models = (body.data || [])
      .map(m => m.id)
      .filter(Boolean)
      .filter(id => !EMBED_RE.test(id))
      .sort();
    res.json({ models });
  } catch (err) {
    res.status(502).json({ error: err.message || String(err) });
  }
});

router.get('/gemini-models', async (req, res) => {
  try {
    const base = (db.prepare("SELECT value FROM settings WHERE key='llm_gemini_base_url'").get()?.value || '').replace(/\/+$/, '');
    const key  = db.prepare("SELECT value FROM settings WHERE key='llm_gemini_api_key'").get()?.value || '';
    if (!base) return res.status(400).json({ error: 'llm_gemini_base_url not configured' });
    if (!key)  return res.status(400).json({ error: 'llm_gemini_api_key not configured' });
    const r = await fetch(`${base}/v1beta/models?pageSize=200`, {
      headers: { 'x-goog-api-key': key },
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      return res.status(r.status).json({ error: `gemini ${r.status}: ${t.slice(0, 300)}` });
    }
    const body = await r.json();
    const models = (body.models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => (m.name || '').replace(/^models\//, ''))
      .filter(Boolean)
      .sort();
    res.json({ models });
  } catch (err) {
    res.status(502).json({ error: err.message || String(err) });
  }
});

router.get('/agent-system-prompt-default', (req, res) => {
  const { getDefaultAgentSystemPrompt } = require('../agent/tools');
  res.json({ prompt: getDefaultAgentSystemPrompt() });
});

router.get('/', (req, res) => {
  const rows = db.prepare('SELECT key, value FROM settings ORDER BY key').all();
  const map = Object.fromEntries(
    rows
      .filter(r => !HIDDEN_SETTING_KEYS.has(r.key))
      .map(r => [r.key, r.value])
  );
  const workerBackends = agentBackends.listBackends();
  const workerRuntimesList = workerRuntimes.listRuntimes();
  const plannerBackends = workerBackends.filter((b) =>
    b.execution === 'claude-main' || b.execution === 'agent-exec-pipeline'
  );
  res.render('settings/form', {
    title: 'Settings',
    settings: map,
    workerBackends,
    workerRuntimes: workerRuntimesList,
    plannerBackends,
  });
});

router.post('/', (req, res) => {
  const stmt = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ' +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  const tx = db.transaction((body) => {
    for (const [k, v] of Object.entries(body)) {
      if (HIDDEN_SETTING_KEYS.has(k)) continue;
      stmt.run(k, String(v));
    }
  });
  tx(req.body);
  res.redirect('/settings');
});


// Regenerate admin API token (invalidates existing curl clients).
const crypto = require('node:crypto');
router.post('/admin-token/regenerate', (req, res) => {
  const t = crypto.randomBytes(32).toString('hex');
  db.prepare(
    "INSERT INTO settings (key, value) VALUES ('admin_token', ?) " +
    "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).run(t);
  res.redirect('/settings');
});

module.exports = router;
