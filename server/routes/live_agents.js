// Live-Agent runtime UI routes.
//
// UI flow:
// - GET /live-agents            list
// - GET /live-agents/new        form
// - POST /live-agents           create + auto-start
// - GET /live-agents/:id        detail
// - POST /live-agents/:id/stop   stop session
// - POST /live-agents/:id/discard delete terminal session

const express = require('express');
const { db } = require('../db');
const runtime = require('../live_agent_runtime');
const {
  issueLiveSessionTicket,
} = require('./admin_pty_ws');

const router = express.Router();

router.get('/', (req, res) => {
  const rows = db.prepare(`
    SELECT id, title, backend, status, vm_id, created_at, updated_at, ended_at, error
    FROM live_agent_sessions
    ORDER BY created_at DESC
  `).all();
  res.render('live_agents/list', { title: 'Live Agents', rows });
});

router.get('/new', (req, res) => {
  const backends = runtime.listBackends().map((b) => ({
    ...b,
    selected: b.id === (req.query.backend || '').trim(),
  }));
  res.render('live_agents/new', { title: '新增 Live Agent', backends });
});

router.post('/', express.urlencoded({ extended: true }), async (req, res) => {
  const title = String(req.body?.title || '').trim() || 'Live Agent';
  const backend = String(req.body?.backend || '').trim() || null;
  let session;
  try {
    session = runtime.createSession({
      title,
      backend,
    });
  } catch (err) {
    return res.status(400).send(err.message || String(err));
  }
  res.redirect(`/live-agents/${session.id}`);
  runtime.startSession(session.id).catch((err) => {
    console.error('[live-agents] start session failed:', err);
  });
});

router.get('/:id', async (req, res) => {
  const s = runtime.getSession(req.params.id);
  if (!s) return res.status(404).send('live-agent session not found');
  const ptyTicket = (s.status === 'running') ? issueLiveSessionTicket(s.id) : null;
  res.render('live_agents/detail', {
    title: `${s.title || 'Live Agent'} · 詳情`,
    s,
    ptyTicket,
  });
});

router.post('/:id/stop', async (req, res) => {
  const updated = await runtime.stopSession(req.params.id);
  if (!updated) return res.status(404).send('live-agent session not found');
  res.redirect(`/live-agents/${req.params.id}`);
});

async function discardSession(req, res) {
  try {
    await runtime.deleteSession(req.params.id);
    return res.redirect('/live-agents');
  } catch (err) {
    if (err.code === 'NOT_TERMINAL') {
      return res.status(409).send('session not terminal');
    }
    throw err;
  }
}

router.post('/:id/discard', discardSession);

router.post('/:id/delete', discardSession);

module.exports = router;
