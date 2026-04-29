// Drafts = reusable task templates. Submitting a draft clones its content
// into a new row in `tasks` with status='queued' and a fresh TASK_TOKEN;
// the draft itself is never consumed.

const express = require('express');
const crypto = require('node:crypto');
const { db } = require('../db');
const dispatcher = require('../dispatcher');

const router = express.Router();

router.get('/', (req, res) => {
  const rows = db.prepare(`
    SELECT id, title, role, updated_at
    FROM drafts ORDER BY updated_at DESC
  `).all();
  res.render('drafts/list', { title: '草稿', rows });
});

router.get('/new', (req, res) => {
  const roles = db.prepare('SELECT name FROM roles ORDER BY name').all();
  const assets = db.prepare('SELECT id, name FROM assets ORDER BY name').all();
  res.render('drafts/new', { title: '新增草稿', roles, assets });
});

router.post('/', (req, res) => {
  const { title, role, repos, plan, mounts = [] } = req.body;
  if (!title || !plan) {
    return res.status(400).send('title, plan required');
  }
  const id = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  db.prepare(`
    INSERT INTO drafts
      (id, user, title, role, repos_json, mounts_json, plan_md,
       created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, 'workship', title, role || '',
    JSON.stringify(typeof repos === "string" ? (repos.trim() ? JSON.parse(repos) : []) : (repos ?? [])),
    JSON.stringify(Array.isArray(mounts) ? mounts : [mounts]),
    plan, now, now,
  );
  res.redirect(`/drafts/${id}`);
});

router.get('/:id', (req, res) => {
  const d = db.prepare('SELECT * FROM drafts WHERE id = ?').get(req.params.id);
  if (!d) return res.status(404).send('draft not found');
  const recent = db.prepare(`
    SELECT id, status, created_at FROM tasks
    WHERE draft_id = ? ORDER BY created_at DESC LIMIT 20
  `).all(d.id);
  res.render('drafts/detail', { title: d.title, d, recent });
});

router.get('/:id/edit', (req, res) => {
  const d = db.prepare('SELECT * FROM drafts WHERE id = ?').get(req.params.id);
  if (!d) return res.status(404).send('draft not found');
  const roles = db.prepare('SELECT name FROM roles ORDER BY name').all();
  const assets = db.prepare('SELECT id, name FROM assets ORDER BY name').all();
  res.render('drafts/edit', { title: `編輯 ${d.title}`, d, roles, assets });
});

router.post('/:id', (req, res) => {
  const d = db.prepare('SELECT id FROM drafts WHERE id = ?').get(req.params.id);
  if (!d) return res.status(404).send('draft not found');
  const { title, role, resources = [], plan } = req.body;
  if (!title || !plan) {
    return res.status(400).send('title, plan required');
  }
  const names = Array.isArray(resources) ? resources : [resources];
  const { repos, mounts } = classifyResources(names);
  db.prepare(`
    UPDATE drafts SET title=?, role=?, repos_json=?, mounts_json=?, plan_md=?, updated_at=?
    WHERE id=?
  `).run(
    title, role || '',
    JSON.stringify(repos),
    JSON.stringify(mounts),
    plan, Math.floor(Date.now() / 1000), req.params.id,
  );
  res.redirect(`/drafts/${req.params.id}`);
});

router.post('/:id/delete', (req, res) => {
  db.prepare('DELETE FROM drafts WHERE id = ?').run(req.params.id);
  res.redirect('/drafts');
});

// Submit: clone draft → new task (status=queued), assign fresh TASK_TOKEN,
// return task id so user lands on the live task page.
router.post('/:id/submit', (req, res) => {
  const d = db.prepare('SELECT * FROM drafts WHERE id = ?').get(req.params.id);
  if (!d) return res.status(404).send('draft not found');
  const taskId = crypto.randomUUID();
  const token = crypto.randomBytes(32).toString('hex');
  const now = Math.floor(Date.now() / 1000);
  const ttl = 24 * 3600;
  db.prepare(`
    INSERT INTO tasks
      (id, user, title, role, repos_json, mounts_json, plan_md, status,
       token, token_expires_at, draft_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)
  `).run(
    taskId, d.user, d.title, d.role,
    d.repos_json, d.mounts_json, d.plan_md,
    token, now + ttl, d.id, now, now,
  );
  // Kick dispatcher immediately so queued → dispatching doesn't wait for
  // the next 10s tick. Fire-and-forget; dispatcher handles its own errors.
  dispatcher.processQueue().catch((e) =>
    console.error('[drafts] immediate processQueue failed', e),
  );
  res.redirect(`/tasks/${taskId}`);
});

module.exports = router;
