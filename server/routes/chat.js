// Chat UI routes.
//
// GET  /chat        — render the single-page chat UI
// POST /chat/stream — SSE pass-through from the chosen LLM adapter.
//
// Trust model: same as every other UI route — localhost only (see
// CLAUDE.md §7). No admin token; no OAuth session pool involvement.

const express = require('express');
const llm = require('../llm');
const { PROVIDERS } = require('../llm');
const { getSetting } = require('../settings');
const { db } = require('../db');
const anthropicAgent = require('../agent/anthropic');
const ollamaAgent    = require('../agent/ollama');
const geminiAgent    = require('../agent/gemini');
const glmAgent       = require('../agent/glm');

const AGENT_PROVIDERS = new Set(['anthropic', 'ollama', 'gemini', 'glm']);

const router = express.Router();

router.get('/', (req, res) => {
  const providers   = llm.getProviders();
  const defaultProv = llm.getDefaultProvider();
  res.render('chat/index', {
    title:     '聊天',
    providers,
    defaultProvider: defaultProv,
  });
});

router.post('/stream', async (req, res) => {
  const { provider, model, messages, agent, conversation_id } = req.body || {};
  const providers = llm.getProviders();
  const known = new Set(providers.map(p => p.id));

  if (!provider || !known.has(provider)) {
    return res.status(400).json({ error: `unknown provider: ${provider}` });
  }
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'messages must be a non-empty array' });
  }
  const convId = Number(conversation_id);
  if (!Number.isInteger(convId) || convId <= 0) {
    return res.status(400).json({ error: 'conversation_id is required' });
  }
  const convRow = db.prepare('SELECT id FROM chat_conversations WHERE id = ?').get(convId);
  if (!convRow) {
    return res.status(400).json({ error: 'conversation_id not found' });
  }

  // Pre-insert the assistant row so partial streams always land somewhere.
  const insertInfo = db.prepare(
    'INSERT INTO chat_messages (conversation_id, role, content_json) VALUES (?, ?, ?)'
  ).run(convId, 'assistant', '[]');
  const assistantMessageId = insertInfo.lastInsertRowid;
  const serverEvents = [];
  let persistTimer = null;
  let persistDirty = false;
  let persistFlushing = false;

  const flushPersist = () => {
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
    if (!persistDirty || persistFlushing) return;
    persistFlushing = true;
    try {
      db.prepare('UPDATE chat_messages SET content_json = ? WHERE id = ?')
        .run(JSON.stringify(serverEvents), assistantMessageId);
      touchConversation(convId);
      persistDirty = false;
    } catch (_) { /* swallow — do not kill the stream on DB hiccup */ }
    persistFlushing = false;
  };

  // Final cleanup: if the stream ended (naturally or aborted) with no events
  // collected, delete the empty assistant row so the user doesn't see a
  // misleading blank bubble. Upstream (e.g. Ollama in thinking phase) may
  // take 5-10s before emitting the first token — if the client disconnects
  // before then, there's nothing to salvage, and "no reply" is clearer than
  // "empty reply".
  let finalized = false;
  const finalize = () => {
    if (finalized) return;
    finalized = true;
    flushPersist();
    if (serverEvents.length === 0) {
      try {
        db.prepare('DELETE FROM chat_messages WHERE id = ?').run(assistantMessageId);
      } catch (_) { /* ignore */ }
    }
  };
  const schedulePersist = () => {
    persistDirty = true;
    if (persistTimer) return;
    persistTimer = setTimeout(() => { persistTimer = null; flushPersist(); }, 400);
  };

  const pushEvent = (obj) => {
    if (typeof obj.delta === 'string') {
      const last = serverEvents[serverEvents.length - 1];
      if (last && last.type === 'text') last.text += obj.delta;
      else serverEvents.push({ type: 'text', text: obj.delta });
    } else if (typeof obj.thinking === 'string') {
      serverEvents.push({ type: 'thinking', text: obj.thinking });
    } else if (obj.tool_call) {
      serverEvents.push({
        type: 'tool_call',
        id: obj.tool_call.id,
        name: obj.tool_call.name,
        input: obj.tool_call.input,
      });
    } else if (obj.tool_result) {
      serverEvents.push({
        type: 'tool_result',
        id: obj.tool_result.id,
        preview: obj.tool_result.preview,
        error: obj.tool_result.error,
        truncated: obj.tool_result.truncated,
      });
    } else if (obj.error) {
      const msg = '\n[錯誤] ' + obj.error;
      const last = serverEvents[serverEvents.length - 1];
      if (last && last.type === 'text') last.text += msg;
      else serverEvents.push({ type: 'text', text: msg });
    }
  };

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  // Flush headers so the browser opens the stream immediately.
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  // Do NOT abort the upstream on client disconnect. If the user leaves the
  // page mid-stream (or the browser throttles a backgrounded tab), we want
  // the LLM to keep going so the full reply lands in DB. They come back,
  // loadConversation replays the row, and the answer is there. Cost is zero
  // for local Ollama and bounded for remote API models (at most one reply).
  // res.write() on a closed socket is swallowed by the try/catch in
  // recordAndWrite — no exception propagates into the generator.
  const controller = new AbortController();

  const recordAndWrite = (obj) => {
    try { pushEvent(obj); schedulePersist(); } catch (_) { /* ignore */ }
    try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch (_) { /* socket closed */ }
  };

  try {
    if (agent) {
      if (!AGENT_PROVIDERS.has(provider)) {
        throw new Error(`agent mode not supported for provider "${provider}" (supported: ${[...AGENT_PROVIDERS].join(', ')})`);
      }
      // Resolve provider config the same way llm.chat does.
      const meta = PROVIDERS[provider];
      const baseUrl = (getSetting(meta.baseUrlKey, '') || '').replace(/\/+$/, '');
      const apiKey  = meta.apiKeyKey ? (getSetting(meta.apiKeyKey, '') || '') : '';
      const effModel = model || (getSetting(meta.modelKey, '') || '');
      if (!baseUrl) throw new Error(`${provider} has no base URL configured`);
      if (meta.requiresKey && !apiKey) throw new Error(`${provider} has no API key configured`);
      if (!effModel) throw new Error(`${provider} has no model configured`);

      const agentFn = provider === 'anthropic' ? anthropicAgent.agentChat
        : provider === 'gemini' ? geminiAgent.agentChat
        : provider === 'glm' ? glmAgent.agentChat
        : ollamaAgent.agentChat;
      for await (const ev of agentFn({
        baseUrl, apiKey, model: effModel, messages, signal: controller.signal,
      })) {
        if (controller.signal.aborted) break;
        if (ev.text) recordAndWrite({ delta: ev.text });
        else if (ev.thinking)    recordAndWrite({ thinking: ev.thinking });
        else if (ev.tool_call)   recordAndWrite({ tool_call: ev.tool_call });
        else if (ev.tool_result) recordAndWrite({ tool_result: ev.tool_result });
      }
    } else {
      for await (const delta of llm.chat({
        provider,
        model,
        messages,
        signal: controller.signal,
      })) {
        if (controller.signal.aborted) break;
        recordAndWrite({ delta });
      }
    }
  } catch (err) {
    // If the controller was aborted, the "error" is really just the client
    // going away — do NOT pollute the persisted transcript with an abort
    // message. The real deltas we collected before abort are already in
    // serverEvents and will be flushed below.
    if (!controller.signal.aborted) {
      const msg = (err && (err.message || String(err))) || 'unknown error';
      try { recordAndWrite({ error: msg }); } catch { /* socket already closed */ }
    }
  } finally {
    try { finalize(); } catch (_) { /* ignore */ }
    try { res.write('data: [DONE]\n\n'); } catch { /* ignore */ }
    res.end();
  }
});

// ---------------------------------------------------------------------------
// Conversation history API
// ---------------------------------------------------------------------------

function rowToConversation(row) {
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    provider: row.provider,
    model: row.model,
    agent: !!row.agent,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function touchConversation(id) {
  db.prepare("UPDATE chat_conversations SET updated_at = datetime('now') WHERE id = ?").run(id);
}

router.get('/conversations', (req, res) => {
  const rows = db.prepare(
    'SELECT id, title, provider, model, agent, created_at, updated_at ' +
    'FROM chat_conversations ORDER BY updated_at DESC, id DESC LIMIT 500'
  ).all();
  res.json({ conversations: rows.map(rowToConversation) });
});

router.post('/conversations', (req, res) => {
  const { title, provider, model, agent } = req.body || {};
  const info = db.prepare(
    'INSERT INTO chat_conversations (title, provider, model, agent) VALUES (?, ?, ?, ?)'
  ).run(
    (title && String(title).trim()) || '新對話',
    provider || null,
    model || null,
    agent ? 1 : 0,
  );
  const row = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(info.lastInsertRowid);
  res.json(rowToConversation(row));
});

router.get('/conversations/:id', (req, res) => {
  const id = Number(req.params.id);
  const conv = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(id);
  if (!conv) return res.status(404).json({ error: 'not found' });
  const messages = db.prepare(
    'SELECT id, role, content_json, ts FROM chat_messages WHERE conversation_id = ? ORDER BY id'
  ).all(id).map(m => ({
    id: m.id,
    role: m.role,
    ts: m.ts,
    events: safeParse(m.content_json),
  }));
  res.json({ ...rowToConversation(conv), messages });
});

router.patch('/conversations/:id', (req, res) => {
  const id = Number(req.params.id);
  const { title, provider, model, agent } = req.body || {};
  const sets = [];
  const vals = [];
  if (title !== undefined)    { sets.push('title = ?');    vals.push(String(title)); }
  if (provider !== undefined) { sets.push('provider = ?'); vals.push(provider || null); }
  if (model !== undefined)    { sets.push('model = ?');    vals.push(model || null); }
  if (agent !== undefined)    { sets.push('agent = ?');    vals.push(agent ? 1 : 0); }
  if (!sets.length) return res.status(400).json({ error: 'no fields to update' });
  sets.push("updated_at = datetime('now')");
  const info = db.prepare(`UPDATE chat_conversations SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  if (info.changes === 0) return res.status(404).json({ error: 'not found' });
  const row = db.prepare('SELECT * FROM chat_conversations WHERE id = ?').get(id);
  res.json(rowToConversation(row));
});

router.delete('/conversations/:id', (req, res) => {
  const id = Number(req.params.id);
  db.prepare('DELETE FROM chat_messages WHERE conversation_id = ?').run(id);
  const info = db.prepare('DELETE FROM chat_conversations WHERE id = ?').run(id);
  if (info.changes === 0) return res.status(404).json({ error: 'not found' });
  res.status(204).end();
});

router.post('/conversations/:id/messages', (req, res) => {
  const id = Number(req.params.id);
  const conv = db.prepare('SELECT id FROM chat_conversations WHERE id = ?').get(id);
  if (!conv) return res.status(404).json({ error: 'not found' });
  const { role, events } = req.body || {};
  if (role !== 'user' && role !== 'assistant') {
    return res.status(400).json({ error: 'role must be user or assistant' });
  }
  if (!Array.isArray(events)) return res.status(400).json({ error: 'events must be an array' });
  const info = db.prepare(
    'INSERT INTO chat_messages (conversation_id, role, content_json) VALUES (?, ?, ?)'
  ).run(id, role, JSON.stringify(events));
  touchConversation(id);
  res.json({ id: info.lastInsertRowid });
});

function safeParse(s) {
  try { return JSON.parse(s); } catch { return []; }
}

module.exports = router;
