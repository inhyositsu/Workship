// Skill library CRUD. Global scope — every worker bootstrap fetches the
// full list and writes each to ~/.claude/skills/<name>/SKILL.md.

const express = require('express');
const { db } = require('../db');

const router = express.Router();

router.get('/', (req, res) => {
  const rows = db.prepare(`
    SELECT id, name, updated_at FROM skills ORDER BY name
  `).all();
  res.render('skills/list', { title: '技能', rows });
});

router.get('/new', (req, res) => {
  res.render('skills/new', { title: '新增技能' });
});

router.post('/', (req, res) => {
  const { name, body_md } = req.body;
  if (!name || !body_md) return res.status(400).send('name + body required');
  const now = Math.floor(Date.now() / 1000);
  db.prepare(
    'INSERT INTO skills (name, body_md, updated_at) VALUES (?, ?, ?)'
  ).run(name.trim(), body_md, now);
  res.redirect('/skills');
});

router.get('/:id/edit', (req, res) => {
  const s = db.prepare('SELECT * FROM skills WHERE id = ?').get(req.params.id);
  if (!s) return res.status(404).send('skill not found');
  res.render('skills/edit', { title: `編輯 ${s.name}`, s });
});

router.post('/:id', (req, res) => {
  const s = db.prepare('SELECT id FROM skills WHERE id = ?').get(req.params.id);
  if (!s) return res.status(404).send('skill not found');
  const { name, body_md } = req.body;
  if (!name || !body_md) return res.status(400).send('name + body required');
  db.prepare(
    'UPDATE skills SET name=?, body_md=?, updated_at=? WHERE id=?'
  ).run(name.trim(), body_md, Math.floor(Date.now() / 1000), req.params.id);
  res.redirect(`/skills/${req.params.id}/edit`);
});

router.post('/:id/delete', (req, res) => {
  db.prepare('DELETE FROM skills WHERE id = ?').run(req.params.id);
  res.redirect('/skills');
});

module.exports = router;
