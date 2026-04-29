// Log tail UI. v0.1 stub — returns last N task_events across all tasks.

const express = require('express');
const { db } = require('../db');

const router = express.Router();

router.get('/', (req, res) => {
  const events = db.prepare(`
    SELECT e.*, t.title AS task_title
    FROM task_events e
    LEFT JOIN tasks t ON t.id = e.task_id
    ORDER BY e.timestamp DESC
    LIMIT 200
  `).all();
  res.render('logs/list', { title: 'Logs', events });
});

module.exports = router;
