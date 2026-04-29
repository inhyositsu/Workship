// NFS asset registry. See SPEC §12.

const express = require('express');
const { db } = require('../db');

const router = express.Router();

router.get('/', (req, res) => {
  const assets = db.prepare('SELECT * FROM assets ORDER BY name').all();
  res.render('assets/list', { title: 'Assets', assets });
});

router.post('/', (req, res) => {
  const { name, host_path } = req.body;
  if (!name || !host_path) return res.status(400).send('name, host_path required');
  db.prepare(
    'INSERT INTO assets (name, host_path) VALUES (?, ?)'
  ).run(name, host_path);
  res.redirect('/assets');
});

router.post('/:id/sync', (req, res) => {
  // TODO: execute ~/.workship/hooks/sync-<name>.sh; v0.7
  res.status(501).send('not implemented');
});

router.post('/:id/delete', (req, res) => {
  db.prepare('DELETE FROM assets WHERE id = ?').run(req.params.id);
  res.redirect('/assets');
});

module.exports = router;
