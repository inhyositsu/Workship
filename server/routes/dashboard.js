const express = require('express');
const { db } = require('../db');
const { getSetupState } = require('../setup_readiness');

const router = express.Router();

router.get('/', (req, res) => {
  const setupState = getSetupState();
  const counts = db.prepare(`
    SELECT status, COUNT(*) AS n
    FROM tasks
    GROUP BY status
  `).all();

  const totalTasks = db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n;
  const activeWorkers = db.prepare(`
    SELECT id, title, status, mode, role, vm_id, worker_backend, updated_at
    FROM tasks
    WHERE vm_id IS NOT NULL
      AND status IN ('dispatching', 'running', 'coding', 'reviewing', 'publishing', 'review-failed')
    ORDER BY updated_at DESC
    LIMIT 6
  `).all();
  const queueDepth = db.prepare(`
    SELECT COUNT(*) AS n
    FROM tasks
    WHERE status IN ('queued', 'dispatching', 'waiting-dependencies')
  `).get().n;
  const waitingReview = db.prepare(`
    SELECT COUNT(*) AS n
    FROM tasks
    WHERE status IN ('waiting-to-publish', 'waiting-review', 'waiting-plan-review')
  `).get().n;
  const completedToday = db.prepare(`
    SELECT COUNT(*) AS n
    FROM tasks
    WHERE status = 'done'
      AND completed_at >= strftime('%s', 'now', 'start of day')
  `).get().n;
  const recent = db.prepare(`
    SELECT
      t.id,
      t.title,
      t.status,
      t.mode,
      t.iteration,
      t.repos_json,
      t.updated_at,
      (
        SELECT tp.repo || ' · ' || COALESCE(NULLIF(tp.feature_branch, ''), '—')
        FROM task_prs tp
        WHERE tp.task_id = t.id
        ORDER BY tp.repo
        LIMIT 1
      ) AS repo_branch,
      (
        SELECT SUM(COALESCE(tp.commits, 0))
        FROM task_prs tp
        WHERE tp.task_id = t.id
      ) AS commit_count
    FROM tasks t
    ORDER BY t.updated_at DESC
    LIMIT 10
  `).all();

  const recentActivity = db.prepare(`
    SELECT e.task_id, e.type, e.timestamp, e.payload_json, t.title, t.status
    FROM task_events e
    LEFT JOIN tasks t ON t.id = e.task_id
    ORDER BY e.timestamp DESC, e.id DESC
    LIMIT 8
  `).all();

  res.render('dashboard', {
    title: 'Workship',
    counts,
    totalTasks,
    activeWorkers,
    queueDepth,
    waitingReview,
    completedToday,
    recent,
    recentActivity,
    setupState,
  });
});

module.exports = router;
