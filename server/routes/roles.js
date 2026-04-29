// Role prompt management. Each role = (name, markdown).
// Workship does not parse markdown content; it's opaque text.

const express = require('express');
const { db } = require('../db');

const router = express.Router();

router.get('/', (req, res) => {
  const roles = db.prepare(
    'SELECT name, updated_at, LENGTH(prompt_md) AS size FROM roles ORDER BY name'
  ).all();
  res.render('roles/list', { title: 'Roles', roles });
});

router.get('/new', (req, res) => {
  res.render('roles/edit', { title: 'New Role', role: null });
});

router.get('/:name/edit', (req, res) => {
  const role = db.prepare('SELECT * FROM roles WHERE name = ?').get(req.params.name);
  if (!role) return res.status(404).send('role not found');
  res.render('roles/edit', { title: `Role: ${role.name}`, role });
});

router.post('/', (req, res) => {
  const { name, prompt_md } = req.body;
  if (!name || !prompt_md) return res.status(400).send('name, prompt_md required');
  const now = Math.floor(Date.now() / 1000);
  db.prepare(`
    INSERT INTO roles (name, prompt_md, updated_at) VALUES (?, ?, ?)
    ON CONFLICT (name) DO UPDATE SET prompt_md = excluded.prompt_md,
                                      updated_at = excluded.updated_at
  `).run(name, prompt_md, now);
  res.redirect('/roles');
});

router.post('/:name', (req, res) => {
  const { prompt_md } = req.body;
  const now = Math.floor(Date.now() / 1000);
  db.prepare(
    'UPDATE roles SET prompt_md = ?, updated_at = ? WHERE name = ?'
  ).run(prompt_md, now, req.params.name);
  res.redirect('/roles');
});

router.post('/:name/delete', (req, res) => {
  db.prepare('DELETE FROM roles WHERE name = ?').run(req.params.name);
  res.redirect('/roles');
});

module.exports = router;
