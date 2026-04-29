// Admin HTTP API — external callers (e.g. Mac claude) dispatch tasks
// and poll status via Bearer <admin_token>. Token lives in settings
// table (auto-generated on first run if missing).
//
// Path prefix: /api/admin/*
// Endpoints:
//   GET  /api/admin/drafts/:id              — draft row (for Mac pre-dispatch sync)
//   POST /api/admin/drafts/:id/dispatch     — dispatch existing draft
//   POST /api/admin/tasks                   — one-shot task (no draft)
//   GET  /api/admin/tasks/:id/status        — status + summary + prs
//   POST /api/admin/tasks/:id/reject        — trigger reject
//   POST /api/admin/tasks/:id/publish-done  — Mac finished pushing + opening PRs
//   POST /api/admin/tasks/:id/local-merge   — merge Workship Git Repo branch locally
//   POST /api/admin/tasks/:id/mark-done     — waiting-review → done (after merge)
//   POST /api/admin/tasks/:id/revise        — reopen same task + branch with feedback
//   POST /api/admin/tasks/:id/repair-worker-marker — salvage CT branch and requeue
//   POST /api/admin/tasks/:id/fork          — new task based off this task's branch
//   GET  /api/admin/mirrors                 — list mirrors (for Mac pre-dispatch push)
//   GET  /api/admin/tasks/:id/diff/:repo    — plain text diff
//   GET  /api/admin/tasks/:id/ct-file       — read a bounded file from active CT

const express = require('express');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { db } = require('../db');
const dispatcher = require('../dispatcher');
const runtime = require('../worker_runtimes');
const { getSetting, setSetting } = require('../settings');
const credentialPool = require('../credential_pool');
const codexCredentialPool = require('../codex_credential_pool');
const agentBackends = require('../agent_backends');
const taskDependencies = require('../task_dependencies');
const { classifyFailure } = require('../task_failure_classifier');
const pipelineProject = require('../pipeline_project');
const { deleteTaskRecord } = require('../task_delete');
const gitMaterialization = require('../git_materialization');
const {
  checkRequiredSiblings,
  buildMissingResponseBody,
} = require('../sibling_check');

const router = express.Router();

// ---- auth -----------------------------------------------------------
function getAdminToken() {
  let t = getSetting('admin_token', '');
  if (!t) {
    t = crypto.randomBytes(32).toString('hex');
    setSetting('admin_token', t);
    console.log('[admin-api] auto-generated admin_token (see /settings UI)');
  }
  return t;
}

router.use((req, res, next) => {
  const h = req.headers['authorization'] || '';
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (!m || m[1] !== getAdminToken()) {
    return res.status(401).json({ error: 'invalid admin token' });
  }
  next();
});

// ---- helpers --------------------------------------------------------
function nowSec() { return Math.floor(Date.now() / 1000); }

function newTaskRow({
  title, role, repos, mounts = [], plan_md,
  user = 'workship', draft_id = null, parent_task_id = null,
  mode = 'implement', brief_md = null, planner_task_id = null,
  status = 'queued',
}) {
  const id = crypto.randomUUID();
  const token = crypto.randomBytes(32).toString('hex');
  const now = nowSec();
  const ttl = 24 * 3600;
  db.prepare(`
    INSERT INTO tasks
      (id, user, title, role, repos_json, mounts_json, plan_md, status,
       token, token_expires_at, draft_id, parent_task_id, mode, brief_md,
       planner_task_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, user, title, role || '',
    typeof repos === 'string' ? repos : JSON.stringify(repos ?? []),
    typeof mounts === 'string' ? mounts : JSON.stringify(mounts),
    plan_md, status, token, now + ttl, draft_id, parent_task_id,
    mode, brief_md, planner_task_id, now, now,
  );
  return id;
}

function respondDependencyError(res, dependencyResult, action = 'operation') {
  if (!dependencyResult || dependencyResult.ok) return;
  return res.status(400).json({
    error: dependencyResult.error,
    depends_on: dependencyResult.dependsOnIds || [],
    action,
    detail: dependencyResult.detail || dependencyResult.missing || dependencyResult.unknown || null,
  });
}

// Shared: classify `resources: [name]` against mirrors/assets tables.
// Returns { repos, mounts, unknown }. Used by both /tasks and /tasks/plan.
function classifyResources(resources) {
  const repos = [];
  const mounts = [];
  const unknown = [];
  for (const n of resources) {
    const m = db.prepare('SELECT name, default_branch FROM mirrors WHERE name = ?').get(n);
    if (m) { repos.push({ name: m.name, base_branch: m.default_branch || 'main' }); continue; }
    const a = db.prepare('SELECT name FROM assets WHERE name = ?').get(n);
    if (a) { mounts.push(a.name); continue; }
    unknown.push(n);
  }
  return { repos, mounts, unknown };
}

function safeGit(args) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  } catch { return null; }
}

function parseJsonArray(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function runtimeExecText(vmId, args) {
  return await runtime.exec(vmId, args);
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function normalizeCtFilePath(rawPath) {
  const filePath = String(rawPath || '');
  if (!filePath) return { ok: false, error: 'path_required' };
  if (!filePath.startsWith('/')) return { ok: false, error: 'path_must_be_absolute' };
  if (filePath.includes('\0')) return { ok: false, error: 'path_contains_nul' };
  if (filePath.length > 4096) return { ok: false, error: 'path_too_long' };
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(filePath)) {
    return { ok: false, error: 'path_contains_control_char' };
  }
  return { ok: true, path: filePath };
}

function normalizeCtFileLimit(rawLimit) {
  const fallback = 64 * 1024;
  const max = 1024 * 1024;
  const parsed = Number(rawLimit);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(Math.floor(parsed), max);
}

// Pre-dispatch sibling-repo check. Reads the primary mirror's declared
// required_siblings_json (migration 017) and requires every entry to
// appear in `resolvedRepos`. On miss, writes a 400 missing_sibling_repos
// body and returns false.
//
// `resolvedRepos` is `{name,base_branch}[]` (classifyResources output) OR a
// plain string[] (legacy repos_json path). Element 0 is primary. If the
// primary mirror is unknown, the upstream unknown-resources check has
// already rejected the request — this helper just no-ops in that case.
function runSiblingCheck(res, resolvedRepos) {
  const names = (Array.isArray(resolvedRepos) ? resolvedRepos : [])
    .map(r => (typeof r === 'string' ? r : r && r.name))
    .filter(Boolean);
  const result = checkRequiredSiblings({
    resolvedRepoNames: names,
    getMirror: (name) => db.prepare(
      'SELECT required_siblings_json FROM mirrors WHERE name = ?'
    ).get(name),
  });
  if (result.ok) return true;
  res.status(400).json(buildMissingResponseBody(result));
  return false;
}

// ---- endpoints ------------------------------------------------------

// (a0) Read draft row — Mac needs repos_json before dispatch to sync mirrors.
router.get('/drafts/:id', (req, res) => {
  const d = db.prepare('SELECT * FROM drafts WHERE id = ?').get(req.params.id);
  if (!d) return res.status(404).json({ error: 'draft not found' });
  res.json(d);
});

// (a) Dispatch existing draft
router.post('/drafts/:id/dispatch', (req, res) => {
  const d = db.prepare('SELECT * FROM drafts WHERE id = ?').get(req.params.id);
  if (!d) return res.status(404).json({ error: 'draft not found' });
  // Sibling-repo pre-dispatch check. repos_json is {name,base_branch}[];
  // treat element 0 as primary.
  let draftRepos = [];
  try { draftRepos = JSON.parse(d.repos_json || '[]'); } catch {}
  if (!runSiblingCheck(res, draftRepos)) return;
  const task_id = newTaskRow({
    title: d.title, role: d.role,
    repos: d.repos_json, mounts: d.mounts_json, plan_md: d.plan_md,
    user: d.user, draft_id: d.id,
  });
  dispatcher.processQueue().catch(e =>
    console.error('[admin-api] processQueue', e));
  res.status(201).json({
    task_id,
    status_url: `/api/admin/tasks/${task_id}/status`,
    ui_url: `/tasks/${task_id}`,
  });
});

// (b) Inline one-shot task. Accepts unified `resources: ["name1","name2"]`
//     (system classifies against mirrors/assets tables) — and falls back to
//     legacy `repos` + `mounts` if `resources` not given.
router.post('/tasks', (req, res) => {
  const {
    title, role, resources, repos, mounts, plan_md, user, depends_on, mode,
  } = req.body || {};
  const taskMode = mode === 'manual' ? 'manual' : 'implement';
  if (!title || (taskMode !== 'manual' && !plan_md)) {
    return res.status(400).json({
      error: taskMode === 'manual' ? 'title required' : 'title, plan_md required',
    });
  }
  let resolvedRepos = repos ?? [];
  let resolvedMounts = mounts ?? [];
  let unknown = [];
  if (Array.isArray(resources) && resources.length > 0) {
    const c = classifyResources(resources);
    resolvedRepos = c.repos;
    resolvedMounts = c.mounts;
    unknown = c.unknown;
    if (resolvedRepos.length === 0 && resolvedMounts.length === 0) {
      return res.status(400).json({
        error: 'no valid resources',
        unknown,
        hint: 'register mirror/asset first, or fix names',
      });
    }
  }
  if (!runSiblingCheck(res, resolvedRepos)) return;

  const dependsOnIds = taskDependencies.normalizeDependencyIds(depends_on);
  const initialStatus = taskDependencies.initialStatusForDependencies(dependsOnIds, resolvedRepos);
  let task_id;
  const tx = db.transaction(() => {
    task_id = newTaskRow({
      title,
      role,
      repos: resolvedRepos,
      mounts: resolvedMounts,
      plan_md: plan_md || '',
      user,
      mode: taskMode,
      status: initialStatus,
    });
    const depResult = taskDependencies.insertDependencies(task_id, dependsOnIds);
    if (!depResult.ok) {
      const err = new Error(depResult.error);
      err.dep = depResult;
      throw err;
    }
  });
  try {
    tx();
  } catch (err) {
    if (err.dep) {
      return respondDependencyError(res, err.dep, 'create task');
    }
    throw err;
  }

  dispatcher.processQueue().catch(e =>
    console.error('[admin-api] processQueue', e));
  res.status(201).json({
    task_id,
    status_url: `/api/admin/tasks/${task_id}/status`,
    ui_url: `/tasks/${task_id}`,
    classified: {
      repos: resolvedRepos.map(r => r.name || r),
      mounts: resolvedMounts,
      unknown,
    },
    mode: taskMode,
  });
});

router.get('/worker-runtimes', (req, res) => {
  const runtimes = runtime.listRuntimes();
  res.json({
    selected: runtime.selectedRuntimeId(),
    runtimes,
  });
});

// (c) Status polling
router.get('/tasks/:id/status', (req, res) => {
  const t = db.prepare(`
    SELECT id, status, vm_id, summary_md, findings_json, error,
           mode, worker_backend, agent_backend_reported, agent_execution, agent_model,
           agent_effort, agent_runtime_reported_at,
           brief_md, plan_md, planner_task_id, iteration, parent_task_id,
           created_at, updated_at, completed_at
    FROM tasks WHERE id = ?
  `).get(req.params.id);
  if (!t) return res.status(404).json({ error: 'task not found' });
  const prs = db.prepare(`
    SELECT tp.repo, tp.feature_branch, tp.commits, tp.pr_url, tp.pr_state,
           tp.merge_commit, tp.merged_at,
           m.github_url, m.local_path AS mirror_local_path,
           m.default_branch
    FROM task_prs tp
    LEFT JOIN mirrors m ON m.name = tp.repo
    WHERE tp.task_id = ?
  `).all(t.id);
  let findings = [];
  try { findings = JSON.parse(t.findings_json || '[]'); } catch {}
  const dependencies = taskDependencies.dependencyStatus(req.params.id);
  const blocked_by = dependencies.filter(taskDependencies.isDependencyBlocked);
  const failure = ['failed', 'review-failed'].includes(t.status)
    ? classifyFailure(t.error)
    : null;
  res.json({
    ...t,
    agent_runtime: t.agent_runtime_reported_at
      ? {
          backend: t.agent_backend_reported || null,
          execution: t.agent_execution || null,
          model: t.agent_model || null,
          effort: t.agent_effort || null,
          reported_at: t.agent_runtime_reported_at,
        }
      : null,
    findings_json: undefined,
    findings,
    prs,
    dependencies,
    blocked_by,
    failure,
  });
});

// (d) Trigger reject
router.post('/tasks/:id/reject', (req, res) => {
  const t = db.prepare('SELECT status FROM tasks WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).json({ error: 'task not found' });
  const allowed = ['waiting-review', 'waiting-to-publish', 'publish-failed',
                   'waiting-plan-review', 'review-failed'];
  if (!allowed.includes(t.status)) {
    return res.status(409).json({
      error: `not rejectable from status=${t.status}`, allowed,
    });
  }
  for (const from of allowed) {
    if (dispatcher.transition(req.params.id, from, 'rejecting')) {
      return res.json({ ok: true, new_status: 'rejecting' });
    }
  }
  res.status(409).json({ error: 'state changed; retry' });
});

// Explicitly discard a preserved reviewer-failed CT. This moves the task to
// normal failed; dispatcher cleanup then pulls logs/credentials and destroys CT.
router.post('/tasks/:id/discard-ct', (req, res) => {
  const t = db.prepare('SELECT status, vm_id FROM tasks WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).json({ error: 'task not found' });
  if (t.status !== 'review-failed') {
    return res.status(409).json({
      error: `not discardable from status=${t.status}`,
      allowed: ['review-failed'],
    });
  }
  if (dispatcher.transition(req.params.id, 'review-failed', 'failed', 'review-failed CT discarded by user')) {
    dispatcher.logEvent(req.params.id, 'review-failed-discard-ct', { vm_id: t.vm_id });
    return res.json({ ok: true, new_status: 'failed' });
  }
  res.status(409).json({ error: 'state changed; retry' });
});

// (d2) Mac reports publish complete — records pr_url per repo and
//      transitions waiting-to-publish → waiting-review.
//      Body: { prs: [{ repo, pr_url, pr_number }] }
router.post('/tasks/:id/publish-done', express.json(), (req, res) => {
  const t = db.prepare('SELECT status FROM tasks WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).json({ error: 'task not found' });
  const allowed = ['waiting-to-publish', 'publish-failed', 'publishing'];
  if (!allowed.includes(t.status)) {
    return res.status(409).json({
      error: `not publishable from status=${t.status}`, allowed,
    });
  }
  const prs = Array.isArray(req.body?.prs) ? req.body.prs : [];
  if (prs.length === 0) {
    return res.status(400).json({ error: 'prs[] required' });
  }
  const upd = db.prepare(`
    UPDATE task_prs SET pr_url = ?, pr_state = 'published'
    WHERE task_id = ? AND repo = ?
  `);
  const tx = db.transaction(() => {
    for (const p of prs) {
      if (!p.repo || !p.pr_url) continue;
      upd.run(p.pr_url, req.params.id, p.repo);
    }
  });
  tx();
  for (const from of allowed) {
    if (dispatcher.transition(req.params.id, from, 'waiting-review')) {
      dispatcher.logEvent(req.params.id, 'publish-done', { prs });
      return res.json({ ok: true, new_status: 'waiting-review' });
    }
  }
  res.status(409).json({ error: 'state changed; retry' });
});

// (d3) Mac reports PRs merged — transitions waiting-review → done.
router.post('/tasks/:id/mark-done', (req, res) => {
  const t = db.prepare('SELECT status FROM tasks WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).json({ error: 'task not found' });
  if (t.status !== 'waiting-review') {
    return res.status(409).json({
      error: `not markable from status=${t.status}`, allowed: ['waiting-review'],
    });
  }
  const prs = Array.isArray(req.body?.prs) ? req.body.prs : [];
  if (prs.length > 0) {
    const now = nowSec();
    const upd = db.prepare(`
      UPDATE task_prs SET merge_commit = ?, merged_at = ?
      WHERE task_id = ? AND repo = ?
    `);
    const tx = db.transaction(() => {
      for (const p of prs) {
        if (!p || !p.repo || !Object.prototype.hasOwnProperty.call(p, 'merge_commit')) {
          continue;
        }
        const mergedAtRaw = p.merged_at;
        const mergedAt = Number.isFinite(Number(mergedAtRaw))
          ? Math.floor(Number(mergedAtRaw))
          : now;
        upd.run(p.merge_commit ?? null, mergedAt, req.params.id, p.repo);
      }
    });
    tx();
  }
  if (dispatcher.transition(req.params.id, 'waiting-review', 'done')) {
    dispatcher.logEvent(req.params.id, 'mark-done', {
      prs: prs.map((p) => ({
        repo: p?.repo || null,
        merge_commit: p?.merge_commit || null,
      })),
    });
    return res.json({ ok: true, new_status: 'done' });
  }
  res.status(409).json({ error: 'state changed; retry' });
});

// Merge task branches directly inside Workship Git Repos. This is the local
// Docker path for repos whose source of truth is the built-in Git server rather
// than GitHub PRs.
router.post('/tasks/:id/local-merge', (req, res) => {
  const t = db.prepare('SELECT id, title, status FROM tasks WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).json({ error: 'task not found' });
  const allowed = ['waiting-to-publish', 'publish-failed', 'waiting-review'];
  if (!allowed.includes(t.status)) {
    return res.status(409).json({
      error: `not locally mergeable from status=${t.status}`,
      allowed,
    });
  }

  const requestedRepo = String(req.body?.repo || '').trim();
  const rows = db.prepare(`
    SELECT tp.repo, tp.feature_branch, m.local_path, m.default_branch
    FROM task_prs tp
    LEFT JOIN mirrors m ON m.name = tp.repo
    WHERE tp.task_id = ?
      ${requestedRepo ? 'AND tp.repo = ?' : ''}
    ORDER BY tp.repo
  `).all(...(requestedRepo ? [req.params.id, requestedRepo] : [req.params.id]));

  if (rows.length === 0) {
    return res.status(404).json({
      error: requestedRepo ? `no branch for repo ${requestedRepo}` : 'no task branches to merge',
    });
  }

  const results = [];
  for (const row of rows) {
    if (!row.local_path) {
      return res.status(409).json({
        error: `Git Repo ${row.repo} missing local_path`,
        repo: row.repo,
      });
    }
    if (!row.feature_branch) {
      return res.status(409).json({
        error: `Git Repo ${row.repo} missing feature_branch`,
        repo: row.repo,
      });
    }
    try {
      const merged = gitMaterialization.localMergeBranch({
        mirrorPath: row.local_path,
        featureBranch: row.feature_branch,
        defaultBranch: row.default_branch || req.body?.target_branch || 'main',
        message: req.body?.message || `[workship] ${t.title}`,
      });
      results.push({
        repo: row.repo,
        feature_branch: row.feature_branch,
        target_branch: merged.target_branch,
        merge_commit: merged.merge_commit,
        merged_at: nowSec(),
      });
    } catch (err) {
      dispatcher.logEvent(req.params.id, 'local-merge-failed', {
        repo: row.repo,
        feature_branch: row.feature_branch,
        message: err.message,
      });
      return res.status(409).json({
        error: 'local merge failed',
        repo: row.repo,
        feature_branch: row.feature_branch,
        message: err.message,
        merged: results,
      });
    }
  }

  const upd = db.prepare(`
    UPDATE task_prs SET pr_state = 'merged', merge_commit = ?, merged_at = ?
    WHERE task_id = ? AND repo = ?
  `);
  const tx = db.transaction(() => {
    for (const r of results) {
      upd.run(r.merge_commit, r.merged_at, req.params.id, r.repo);
    }
  });
  tx();

  for (const from of allowed) {
    if (dispatcher.transition(req.params.id, from, 'done')) {
      dispatcher.logEvent(req.params.id, 'local-merge', { results });
      taskDependencies.unblockWaitingDependencies();
      return res.json({ ok: true, new_status: 'done', results });
    }
  }
  res.status(409).json({ error: 'state changed; retry', results });
});

// Manual empty task is complete. Dispatcher cleanup will pull back the
// checked-out auth slot and destroy the runtime.
router.post('/tasks/:id/finish-manual', (req, res) => {
  const t = db.prepare('SELECT status FROM tasks WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).json({ error: 'task not found' });
  if (t.status !== 'manual-ready') {
    return res.status(409).json({
      error: `not finishable from status=${t.status}`,
      allowed: ['manual-ready'],
    });
  }
  if (dispatcher.transition(req.params.id, 'manual-ready', 'done')) {
    dispatcher.logEvent(req.params.id, 'finish-manual', {});
    return res.json({ ok: true, new_status: 'done' });
  }
  res.status(409).json({ error: 'state changed; retry' });
});

// (d5) Revise — reopen same task on same feature_branch with feedback.
//      From waiting-review / waiting-to-publish / publish-failed: bump
//      iteration, append feedback to task_revisions, clear results, go
//      back through revising → queued. Dispatcher destroys the parked CT
//      (if any), spawns a fresh one, and the worker bootstrap detects
//      the existing feature_branch on mirror and checks it out (not -b).
router.post('/tasks/:id/revise', express.json(), (req, res) => {
  const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).json({ error: 'task not found' });
  const allowed = ['waiting-review', 'waiting-to-publish', 'publish-failed', 'done'];
  if (!allowed.includes(t.status)) {
    return res.status(409).json({
      error: `not revisable from status=${t.status}`, allowed,
    });
  }
  const feedback = (req.body && req.body.feedback_md || '').trim();
  if (!feedback) {
    return res.status(400).json({ error: 'feedback_md required' });
  }
  const now = nowSec();
  const nextIter = (t.iteration || 1) + 1;
  const tx = db.transaction(() => {
    db.prepare(`
      INSERT INTO task_revisions (task_id, iteration, feedback_md, created_at)
      VALUES (?, ?, ?, ?)
    `).run(t.id, nextIter, feedback, now);
    // Fresh token so old worker CT (if any) can't callback against the
    // new iteration by accident.
    const newToken = crypto.randomBytes(32).toString('hex');
    db.prepare(`
      UPDATE tasks SET
        status = 'revising',
        iteration = ?,
        token = ?,
        token_expires_at = ?,
        summary_md = NULL,
        worker_transcript_md = NULL,
        findings_json = NULL,
        reviewer_transcript_md = NULL,
        error = NULL,
        completed_at = NULL,
        tmux_log_saved = 0,
        updated_at = ?
      WHERE id = ?
    `).run(nextIter, newToken, now + 24 * 3600, now, t.id);
  });
  tx();
  dispatcher.logEvent(t.id, 'revise', { iteration: nextIter, feedback_len: feedback.length });
  dispatcher.processQueue().catch(e => console.error('[admin-api] revise processQueue', e));
  res.json({ ok: true, new_status: 'revising', iteration: nextIter });
});

// Repair an interactive implementer task whose worker marker was written in
// the CT, but agent-run was interrupted before reviewer/push/complete.
// This preserves worker commits by pushing CT branches to the Workship mirror,
// records a recovery revision, then requeues the same task so a fresh CT can
// run the normal worker/reviewer/complete pipeline from that branch.
//
// If the task failed before the agent started, there is no CT or worker marker
// to salvage. For that infrastructure-only failure class, repair just records
// a recovery revision and requeues the same task.
router.post('/tasks/:id/repair-worker-marker', express.json(), async (req, res) => {
  const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).json({ error: 'task not found' });
  const allowed = ['running', 'coding', 'reviewing', 'review-failed'];
  const bootstrapFailedBeforeAgent = t.status === 'failed'
    && !t.vm_id
    && String(t.error || '').includes('bootstrap failed before agent start');
  if (bootstrapFailedBeforeAgent) {
    const now = nowSec();
    const nextIter = (t.iteration || 1) + 1;
    const feedback = ((req.body && req.body.feedback_md) || '').trim()
      || [
        'Recovery repair: previous run failed during Workship bootstrap before the agent started.',
        'The infrastructure issue has been fixed. Re-run the same task from the existing feature branch',
        'when present, then execute the normal worker/reviewer/complete flow.',
      ].join(' ');
    const newToken = crypto.randomBytes(32).toString('hex');
    const tx = db.transaction(() => {
      db.prepare(`
        INSERT INTO task_revisions (task_id, iteration, feedback_md, created_at)
        VALUES (?, ?, ?, ?)
      `).run(t.id, nextIter, feedback, now);
      db.prepare(`
        UPDATE tasks SET
          status = 'revising',
          iteration = ?,
          token = ?,
          token_expires_at = ?,
          summary_md = NULL,
          worker_transcript_md = NULL,
          findings_json = NULL,
          reviewer_transcript_md = NULL,
          error = NULL,
          completed_at = NULL,
          tmux_log_saved = 0,
          updated_at = ?
        WHERE id = ?
      `).run(nextIter, newToken, now + 24 * 3600, now, t.id);
    });
    tx();
    dispatcher.logEvent(t.id, 'repair-bootstrap-failed-before-agent', {
      from_status: t.status,
      iteration: nextIter,
      feedback_len: feedback.length,
    });
    dispatcher.processQueue().catch(e =>
      console.error('[admin-api] repair-bootstrap processQueue', e));
    return res.json({
      ok: true,
      new_status: 'revising',
      iteration: nextIter,
      repaired: 'bootstrap-failed-before-agent',
    });
  }
  if (!allowed.includes(t.status)) {
    return res.status(409).json({
      error: `not repairable from status=${t.status}`,
      allowed: [...allowed, 'failed when error contains "bootstrap failed before agent start" and vm_id is null'],
    });
  }
  if (!t.vm_id) {
    return res.status(409).json({ error: 'task has no active CT to repair' });
  }

  let marker;
  try {
    const markerText = await runtimeExecText(t.vm_id, [
      'bash', '-lc',
      'cat /tmp/workship-worker-done.json',
    ]);
    marker = JSON.parse(markerText);
  } catch (err) {
    return res.status(409).json({
      error: 'worker done marker missing or invalid',
      detail: err.message,
    });
  }
  if (marker?.status !== 'done') {
    return res.status(409).json({
      error: `worker marker status is ${marker?.status || '<missing>'}`,
    });
  }

  try {
    await runtimeExecText(t.vm_id, [
      'bash', '-lc',
      'test -s /tmp/workship-worker-delivery.md',
    ]);
  } catch (err) {
    return res.status(409).json({
      error: 'worker delivery file missing or empty',
      detail: err.message,
    });
  }

  const repos = parseJsonArray(t.repos_json);
  const prRows = db.prepare(`
    SELECT repo, feature_branch FROM task_prs WHERE task_id = ?
  `).all(t.id);
  const branchByRepo = new Map(prRows.map(r => [r.repo, r.feature_branch]));
  const salvaged = [];
  for (const repoEntry of repos) {
    const repo = typeof repoEntry === 'string' ? repoEntry : repoEntry?.name;
    if (!repo) continue;
    const base = (typeof repoEntry === 'object' && repoEntry?.base_branch) || 'main';
    const branch = branchByRepo.get(repo);
    if (!branch) continue;
    const path = `/home/worker/Dev/${repo}`;
    const quotedPath = shellQuote(path);
    const quotedBranch = shellQuote(branch);
    const quotedBaseRef = shellQuote(`origin/${base}`);
    const quotedRemoteBranch = shellQuote(`origin/${branch}`);
    let result;
    try {
      await runtimeExecText(t.vm_id, [
        'sudo', '-u', 'worker', 'bash', '-lc',
        `cd ${quotedPath} && test "$(git branch --show-current)" = ${quotedBranch} && test -z "$(git status --porcelain)"`,
      ]);
      await runtimeExecText(t.vm_id, [
        'sudo', '-u', 'worker', 'bash', '-lc',
        `cd ${quotedPath} && git push -u origin ${quotedBranch}`,
      ]);
      const info = await runtimeExecText(t.vm_id, [
        'sudo', '-u', 'worker', 'bash', '-lc',
        `cd ${quotedPath} && git rev-list --count ${quotedBaseRef}..${quotedBranch} && git rev-parse ${quotedBranch} && git rev-parse ${quotedRemoteBranch}`,
      ]);
      const [countLine, localSha, remoteSha] = info.trim().split(/\n+/);
      const commits = Number(countLine || 0);
      result = { repo, branch, base, commits, localSha, remoteSha };
      salvaged.push(result);
      db.prepare(`
        INSERT INTO task_prs (task_id, repo, feature_branch, commits, pr_url, pr_state)
        VALUES (?, ?, ?, ?, NULL, 'pushed')
        ON CONFLICT(task_id, repo) DO UPDATE SET
          feature_branch = excluded.feature_branch,
          commits = excluded.commits,
          pr_state = 'pushed',
          pr_url = NULL
      `).run(t.id, repo, branch, commits);
    } catch (err) {
      dispatcher.logEvent(t.id, 'repair-worker-marker-failed', {
        repo, branch, message: err.message,
      });
      return res.status(500).json({
        error: `failed to salvage ${repo}/${branch}`,
        detail: err.message,
        salvaged,
      });
    }
  }

  if (salvaged.length === 0) {
    return res.status(409).json({
      error: 'no feature branches found to salvage',
    });
  }

  const now = nowSec();
  const nextIter = (t.iteration || 1) + 1;
  const feedback = ((req.body && req.body.feedback_md) || '').trim()
    || [
      'Recovery repair: previous interactive worker CT wrote /tmp/workship-worker-done.json',
      'and /tmp/workship-worker-delivery.md, but agent-run was interrupted before reviewer/complete.',
      'The Workship repair endpoint pushed the CT feature branch back to the mirror.',
      'Continue from the existing branch, do not discard the salvaged commits, rerun verification,',
      'write the standard worker marker files, and let Workship run the normal reviewer/complete flow.',
    ].join(' ');
  const newToken = crypto.randomBytes(32).toString('hex');
  const tx = db.transaction(() => {
    db.prepare(`
      INSERT INTO task_revisions (task_id, iteration, feedback_md, created_at)
      VALUES (?, ?, ?, ?)
    `).run(t.id, nextIter, feedback, now);
    db.prepare(`
      UPDATE tasks SET
        status = 'revising',
        iteration = ?,
        token = ?,
        token_expires_at = ?,
        summary_md = NULL,
        worker_transcript_md = NULL,
        findings_json = NULL,
        reviewer_transcript_md = NULL,
        error = NULL,
        completed_at = NULL,
        tmux_log_saved = 0,
        updated_at = ?
      WHERE id = ?
    `).run(nextIter, newToken, now + 24 * 3600, now, t.id);
  });
  tx();
  dispatcher.logEvent(t.id, 'repair-worker-marker', {
    from_status: t.status,
    vm_id: t.vm_id,
    iteration: nextIter,
    salvaged,
  });
  dispatcher.processQueue().catch(e =>
    console.error('[admin-api] repair-worker-marker processQueue', e));
  res.json({
    ok: true,
    new_status: 'revising',
    iteration: nextIter,
    salvaged,
  });
});

// (d6) Fork — new task that branches off this task's feature_branch.
//      Allowed from any status that has a feature_branch (done is the
//      common case: landed PR + want follow-up work off the merged
//      commits). New task gets its own feature_branch; parent unchanged.
router.post('/tasks/:id/fork', express.json(), (req, res) => {
  const parent = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!parent) return res.status(404).json({ error: 'parent task not found' });
  const { title, plan_md, role } = req.body || {};
  if (!title || !plan_md) {
    return res.status(400).json({ error: 'title, plan_md required' });
  }
  // Parent must have pushed branches (otherwise there's nothing to fork off)
  const prs = db.prepare(
    'SELECT repo, feature_branch FROM task_prs WHERE task_id = ?'
  ).all(parent.id);
  if (prs.length === 0) {
    return res.status(409).json({
      error: 'parent has no feature_branch on any mirror yet',
    });
  }
  const task_id = newTaskRow({
    title, role: role || parent.role,
    repos: parent.repos_json, mounts: parent.mounts_json, plan_md,
    user: parent.user, parent_task_id: parent.id,
  });
  dispatcher.processQueue().catch(e =>
    console.error('[admin-api] fork processQueue', e));
  res.status(201).json({
    task_id,
    parent_task_id: parent.id,
    status_url: `/api/admin/tasks/${task_id}/status`,
    ui_url: `/tasks/${task_id}`,
  });
});

// (p1) Dispatch a Planner task. Planner CT reads brief + repos (read-only
//      on mirrors via git.js gate), writes PLAN.md, callbacks /plan-complete.
//      Body: { title, brief_md, role?, resources? }
router.post('/tasks/plan', (req, res) => {
  const { title, brief_md, role, resources, user, depends_on } = req.body || {};
  if (!title || !brief_md) {
    return res.status(400).json({ error: 'title, brief_md required' });
  }
  let repos = [];
  let mounts = [];
  let unknown = [];
  if (Array.isArray(resources) && resources.length > 0) {
    const c = classifyResources(resources);
    repos = c.repos; mounts = c.mounts; unknown = c.unknown;
  }
  // Planner with no repos is legal (pure idea → plan) but unusual; warn
  // via the classified response rather than erroring.
  if (!runSiblingCheck(res, repos)) return;
  const dependsOnIds = taskDependencies.normalizeDependencyIds(depends_on);
  const initialStatus = taskDependencies.initialStatusForDependencies(dependsOnIds, repos);
  let task_id;
  const tx = db.transaction(() => {
    task_id = newTaskRow({
      title, role, repos, mounts,
      plan_md: '', brief_md, mode: 'plan', user,
      status: initialStatus,
    });
    const depResult = taskDependencies.insertDependencies(task_id, dependsOnIds);
    if (!depResult.ok) {
      const err = new Error(depResult.error);
      err.dep = depResult;
      throw err;
    }
  });
  try {
    tx();
  } catch (err) {
    if (err.dep) {
      return respondDependencyError(res, err.dep, 'plan');
    }
    return res.status(500).json({ error: err.message });
  }
  dispatcher.processQueue().catch(e =>
    console.error('[admin-api] plan processQueue', e));
  res.status(201).json({
    task_id,
    mode: 'plan',
    status_url: `/api/admin/tasks/${task_id}/status`,
    ui_url: `/tasks/${task_id}`,
    classified: {
      repos: repos.map(r => r.name),
      mounts,
      unknown,
    },
    depends_on: dependsOnIds,
  });
});

// (p2) Approve plan — create new implementer task from the planner's output.
//      Body: { plan_md, title?, role?, resources? }
//        plan_md: the (possibly edited) plan to hand to implementer
//        title/role/resources: optional override; default copied from planner
router.post('/tasks/:id/approve-plan', (req, res) => {
  const planner = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!planner) return res.status(404).json({ error: 'planner task not found' });
  if (planner.mode !== 'plan') {
    return res.status(409).json({ error: `task mode=${planner.mode}, not a planner task` });
  }
  if (planner.status !== 'waiting-plan-review') {
    return res.status(409).json({
      error: `not approvable from status=${planner.status}`,
      allowed: ['waiting-plan-review'],
    });
  }
  const { plan_md, title, role, resources, depends_on } = req.body || {};
  if (!plan_md || String(plan_md).trim().length < 40) {
    return res.status(400).json({ error: 'plan_md required (>=40 chars)' });
  }
  let repos, mounts;
  let unknown = [];
  if (Array.isArray(resources) && resources.length > 0) {
    const c = classifyResources(resources);
    repos = c.repos; mounts = c.mounts; unknown = c.unknown;
  } else {
    // copy planner's resources verbatim
    repos = JSON.parse(planner.repos_json || '[]');
    mounts = JSON.parse(planner.mounts_json || '[]');
  }
  if (!runSiblingCheck(res, repos)) return;
  const dependsOnIds = taskDependencies.normalizeDependencyIds(depends_on);
  const initialStatus = taskDependencies.initialStatusForDependencies(dependsOnIds, repos);
  let implId;
  const tx = db.transaction(() => {
    implId = newTaskRow({
      title: title || planner.title,
      role: role || planner.role,
      repos, mounts, plan_md,
      user: planner.user,
      mode: 'implement',
      planner_task_id: planner.id,
      status: initialStatus,
    });
    const depResult = taskDependencies.insertDependencies(implId, dependsOnIds);
    if (!depResult.ok) {
      const err = new Error(depResult.error);
      err.dep = depResult;
      throw err;
    }
    if (!dispatcher.transition(planner.id, 'waiting-plan-review', 'done')) {
      const err = new Error('state changed');
      err.code = 'state_changed';
      throw err;
    }
  });
  try { tx(); } catch (err) {
    if (err.dep) return respondDependencyError(res, err.dep, 'approve-plan');
    if (err.code === 'state_changed') return res.status(409).json({ error: 'state changed; retry' });
    console.error('[admin-api] approve-plan tx failed', err);
    return res.status(500).json({ error: err.message });
  }
  dispatcher.logEvent(planner.id, 'plan-approved', { implementer_task_id: implId });
  dispatcher.processQueue().catch(e =>
    console.error('[admin-api] approve-plan processQueue', e));
  res.status(201).json({
    planner_task_id: planner.id,
    implementer_task_id: implId,
    status_url: `/api/admin/tasks/${implId}/status`,
    ui_url: `/tasks/${implId}`,
    classified: { repos: repos.map(r => r.name || r), mounts, unknown },
    depends_on: dependsOnIds,
  });
});

// (p3) Revise plan — re-run the planner CT with feedback appended.
//      Body: { feedback_md }
router.post('/tasks/:id/revise-plan', (req, res) => {
  const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).json({ error: 'task not found' });
  if (t.mode !== 'plan') {
    return res.status(409).json({ error: `task mode=${t.mode}, not a planner task` });
  }
  if (t.status !== 'waiting-plan-review') {
    return res.status(409).json({
      error: `not revisable from status=${t.status}`,
      allowed: ['waiting-plan-review'],
    });
  }
  const feedback = ((req.body && req.body.feedback_md) || '').trim();
  if (!feedback) return res.status(400).json({ error: 'feedback_md required' });
  const now = nowSec();
  const nextIter = (t.iteration || 1) + 1;
  const tx = db.transaction(() => {
    db.prepare(`
      INSERT INTO task_revisions (task_id, iteration, feedback_md, created_at)
      VALUES (?, ?, ?, ?)
    `).run(t.id, nextIter, feedback, now);
    const newToken = crypto.randomBytes(32).toString('hex');
    db.prepare(`
      UPDATE tasks SET
        status = 'revising',
        iteration = ?,
        token = ?,
        token_expires_at = ?,
        summary_md = NULL,
        worker_transcript_md = NULL,
        error = NULL,
        completed_at = NULL,
        tmux_log_saved = 0,
        updated_at = ?
      WHERE id = ?
    `).run(nextIter, newToken, now + 24 * 3600, now, t.id);
  });
  tx();
  dispatcher.logEvent(t.id, 'revise-plan', { iteration: nextIter, feedback_len: feedback.length });
  dispatcher.processQueue().catch(e =>
    console.error('[admin-api] revise-plan processQueue', e));
  res.json({ ok: true, new_status: 'revising', iteration: nextIter });
});

// ── Project / pipeline management API ──────────────────────────────
//
// These endpoints store pipeline bookkeeping in Workship itself instead of
// writing tracker files into product repos. Main sessions should use this API
// as the source of truth for project progress, task lists, attempts, events,
// review/revise/publish metadata, and next actions.

router.get('/projects', (req, res) => {
  res.json(pipelineProject.listProjects());
});

router.post('/projects', (req, res) => {
  try {
    res.status(201).json(pipelineProject.createProject(req.body || {}));
  } catch (err) {
    return pipelineProject.errorResponse(res, err);
  }
});

router.get('/projects/:project/pipelines', (req, res) => {
  try {
    res.json(pipelineProject.listPipelines(req.params.project));
  } catch (err) {
    return pipelineProject.errorResponse(res, err);
  }
});

router.post('/projects/:project/pipelines', (req, res) => {
  try {
    res.status(201).json(
      pipelineProject.createPipeline(req.params.project, req.body || {})
    );
  } catch (err) {
    return pipelineProject.errorResponse(res, err);
  }
});

router.get('/pipelines/:pipeline/tasks', (req, res) => {
  try {
    res.json(pipelineProject.listTasks(req.params.pipeline, {
      status: req.query.status,
    }));
  } catch (err) {
    return pipelineProject.errorResponse(res, err);
  }
});

router.post('/pipelines/:pipeline/tasks', (req, res) => {
  try {
    res.status(201).json(
      pipelineProject.createPipelineTask(req.params.pipeline, req.body || {})
    );
  } catch (err) {
    return pipelineProject.errorResponse(res, err);
  }
});

router.post('/pipelines/:pipeline/tasks/import', (req, res) => {
  try {
    const tasks = Array.isArray(req.body?.tasks) ? req.body.tasks : req.body;
    res.status(201).json({
      tasks: pipelineProject.importPipelineTasks(req.params.pipeline, tasks),
    });
  } catch (err) {
    return pipelineProject.errorResponse(res, err);
  }
});

router.get('/pipelines/:pipeline/next-actions', (req, res) => {
  try {
    res.json(pipelineProject.nextActions(req.params.pipeline));
  } catch (err) {
    return pipelineProject.errorResponse(res, err);
  }
});

router.get('/pipelines/:pipeline', (req, res) => {
  try {
    const pipeline = pipelineProject.resolvePipeline(req.params.pipeline);
    if (!pipeline) return res.status(404).json({ error: 'pipeline not found' });
    res.json(pipelineProject.publicPipeline(pipeline));
  } catch (err) {
    return pipelineProject.errorResponse(res, err);
  }
});

router.patch('/pipelines/:pipeline', (req, res) => {
  try {
    res.json(pipelineProject.updatePipeline(req.params.pipeline, req.body || {}));
  } catch (err) {
    return pipelineProject.errorResponse(res, err);
  }
});

router.delete('/pipelines/:pipeline', (req, res) => {
  try {
    res.json(pipelineProject.deletePipeline(req.params.pipeline));
  } catch (err) {
    return pipelineProject.errorResponse(res, err);
  }
});

router.get('/pipeline-tasks/:task', (req, res) => {
  try {
    const task = pipelineProject.resolveTask(req.params.task);
    if (!task) return res.status(404).json({ error: 'pipeline task not found' });
    res.json(pipelineProject.publicTask(task));
  } catch (err) {
    return pipelineProject.errorResponse(res, err);
  }
});

router.patch('/pipeline-tasks/:task', (req, res) => {
  try {
    res.json(pipelineProject.updatePipelineTask(req.params.task, req.body || {}));
  } catch (err) {
    return pipelineProject.errorResponse(res, err);
  }
});

router.get('/pipeline-tasks/:task/events', (req, res) => {
  try {
    res.json(pipelineProject.listEvents(req.params.task));
  } catch (err) {
    return pipelineProject.errorResponse(res, err);
  }
});

router.post('/pipeline-tasks/:task/events', (req, res) => {
  try {
    res.status(201).json(pipelineProject.addEvent(
      req.params.task,
      req.body?.kind,
      req.body?.body_md || '',
      req.body?.payload || {},
    ));
  } catch (err) {
    return pipelineProject.errorResponse(res, err);
  }
});

router.post('/pipeline-tasks/:task/link-workship-task', (req, res) => {
  const workshipTaskId = req.body?.workship_task_id || req.body?.task_id;
  if (!workshipTaskId) {
    return res.status(400).json({ error: 'workship_task_id required' });
  }
  try {
    res.json(pipelineProject.linkWorkshipTask(req.params.task, workshipTaskId, {
      attempt_no: req.body?.attempt_no,
      relation: req.body?.relation,
    }));
  } catch (err) {
    return pipelineProject.errorResponse(res, err);
  }
});

// (dbg) Force set status — debug-only affordance. Skips all state-machine
//       validation; caller must know what they're doing. Useful for
//       testing Revise/Approve flows without re-dispatching fresh tasks.
//       Body: { status }
router.post('/tasks/:id/force-status', (req, res) => {
  const t = db.prepare('SELECT status FROM tasks WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).json({ error: 'task not found' });
  const newStatus = (req.body?.status || '').trim();
  if (!newStatus) return res.status(400).json({ error: 'status required' });
  const now = nowSec();
  db.prepare(
    'UPDATE tasks SET status = ?, updated_at = ?, completed_at = NULL WHERE id = ?'
  ).run(newStatus, now, req.params.id);
  dispatcher.logEvent(req.params.id, 'force-status', {
    from: t.status, to: newStatus, warning: 'bypassed state machine',
  });
  res.json({ ok: true, from: t.status, to: newStatus });
});

// (d4) Mirror list — Mac reads this before dispatch to know where to
//      push the latest main of each resource (so worker doesn't clone
//      a stale mirror). No credentials involved server-side.
router.get('/mirrors', (req, res) => {
  const rows = db.prepare(`
    SELECT name, github_url, local_path, default_branch, last_fetched_at,
           required_siblings_json
    FROM mirrors ORDER BY name
  `).all().map(r => ({
    ...r,
    required_siblings: (() => {
      try { const a = JSON.parse(r.required_siblings_json || '[]');
        return Array.isArray(a) ? a : []; } catch { return []; }
    })(),
  }));
  res.json(rows);
});

// (d4b) Read a single mirror's required_siblings. Symmetric with the
//       POST patch endpoint below. 404 when mirror unknown.
router.get('/mirrors/:name/required-siblings', (req, res) => {
  const name = req.params.name;
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    return res.status(400).json({ error: 'bad mirror name' });
  }
  const row = db.prepare(
    'SELECT required_siblings_json FROM mirrors WHERE name = ?'
  ).get(name);
  if (!row) return res.status(404).json({ error: 'mirror not found' });
  let siblings = [];
  try {
    const parsed = JSON.parse(row.required_siblings_json || '[]');
    if (Array.isArray(parsed)) siblings = parsed.filter(s => typeof s === 'string');
  } catch {}
  res.json({ name, required_siblings: siblings });
});

// (d5) Edit a mirror's required_siblings in one atomic call.
//      Body: { add?: string[], remove?: string[] } — either or both.
//      Rules (fail fast before any mutation):
//        - :name mirror must exist                     → 404
//        - every entry in `add` must be an existing    → 400 { error, unknown: [] }
//          mirror (prevents declaring a dep on a
//          ghost repo that'll never resolve at dispatch)
//        - a mirror can't declare itself as required   → 400
//      `remove` is idempotent: unknown / already-absent names are no-ops.
//      Response: { name, required_siblings: [...] } — post-update state.
router.post('/mirrors/:name/required-siblings', (req, res) => {
  const name = req.params.name;
  if (!/^[A-Za-z0-9._-]+$/.test(name)) {
    return res.status(400).json({ error: 'bad mirror name' });
  }
  const mirror = db.prepare(
    'SELECT required_siblings_json FROM mirrors WHERE name = ?'
  ).get(name);
  if (!mirror) return res.status(404).json({ error: 'mirror not found' });

  const body = req.body || {};
  const add = Array.isArray(body.add) ? body.add : [];
  const remove = Array.isArray(body.remove) ? body.remove : [];
  if (add.length === 0 && remove.length === 0) {
    return res.status(400).json({
      error: 'empty patch',
      hint: 'provide add[] and/or remove[]',
    });
  }

  // Reject self-reference up front — no mutation, no partial state.
  if (add.includes(name)) {
    return res.status(400).json({
      error: 'self_reference',
      hint: `mirror "${name}" cannot declare itself as a required sibling`,
    });
  }

  // Validate that every add target is a real mirror. Charset is checked
  // implicitly by the WHERE (non-matching names return no row).
  const unknown = [];
  for (const s of add) {
    if (typeof s !== 'string' || !/^[A-Za-z0-9._-]+$/.test(s)) {
      unknown.push(String(s));
      continue;
    }
    const row = db.prepare('SELECT 1 FROM mirrors WHERE name = ?').get(s);
    if (!row) unknown.push(s);
  }
  if (unknown.length > 0) {
    return res.status(400).json({
      error: 'unknown_siblings',
      unknown,
      hint: 'register the mirror first (POST /mirrors), then retry',
    });
  }

  // Apply patch: start from current, add ∪, remove ∖. Preserve insertion
  // order of original + new entries (set-union, not alphabetical).
  let current = [];
  try {
    const parsed = JSON.parse(mirror.required_siblings_json || '[]');
    if (Array.isArray(parsed)) current = parsed.filter(s => typeof s === 'string');
  } catch {}
  const removeSet = new Set(remove.filter(s => typeof s === 'string'));
  const next = current.filter(s => !removeSet.has(s));
  const present = new Set(next);
  for (const s of add) {
    if (!present.has(s)) { next.push(s); present.add(s); }
  }

  db.prepare('UPDATE mirrors SET required_siblings_json = ? WHERE name = ?')
    .run(JSON.stringify(next), name);
  res.json({ name, required_siblings: next });
});

// (e) Diff as plain text
router.get('/tasks/:id/diff/:repo', (req, res) => {
  const tp = db.prepare(`
    SELECT tp.*, m.local_path, m.default_branch FROM task_prs tp
    LEFT JOIN mirrors m ON m.name = tp.repo
    WHERE tp.task_id = ? AND tp.repo = ?
  `).get(req.params.id, req.params.repo);
  if (!tp || !tp.local_path) return res.status(404).json({ error: 'not found' });
  const base = tp.default_branch || 'main';
  const diff = safeGit(['-C', tp.local_path, 'diff', `${base}..${tp.feature_branch}`]);
  res.type('text/plain; charset=utf-8').send(diff || '');
});

// (f) Live tmux capture from the worker CT. For polling "what is claude
// doing right now". Returns plain text (whatever tmux capture-pane prints).
router.post('/tasks/:id/tmux', express.json(), async (req, res) => {
  const t = db.prepare('SELECT vm_id FROM tasks WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).json({ error: 'task not found' });
  if (!t.vm_id) return res.status(409).json({ error: 'no active CT' });
  const text = (req.body && req.body.input) || '';
  const withEnter = req.body?.enter !== false;
  try {
    if (text.length > 0) {
      await runtime.exec(t.vm_id, [
        'sudo', '-u', 'worker', 'tmux', 'send-keys', '-t', 'task', '-l', text]);
    }
    if (withEnter) {
      await runtime.exec(t.vm_id, [
        'sudo', '-u', 'worker', 'tmux', 'send-keys', '-t', 'task', 'Enter',
      ]);
    }
    res.json({ ok: true, sent: text, enter: withEnter });
  } catch (err) {
    res.status(500).json({ error: 'send-keys failed', message: err.message });
  }
});

router.get('/tasks/:id/tmux', async (req, res) => {
  const t = db.prepare('SELECT vm_id, status FROM tasks WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).json({ error: 'task not found' });
  if (!t.vm_id) {
    return res.status(409).type('text/plain').send(
      `task has no active CT (status=${t.status})`
    );
  }
  try {
    // -p = print to stdout; -S -200 = include 200 lines of scrollback
    const out = await runtime.exec(t.vm_id, [
      'sudo', '-u', 'worker', 'tmux', 'capture-pane', '-t', 'task', '-p', '-S', '-200',
    ]);
    res.type('text/plain; charset=utf-8').send(out);
  } catch (err) {
    res.status(500).type('text/plain').send(
      `tmux capture failed: ${err.message}`
    );
  }
});

router.get('/tasks/:id/ct-file', async (req, res) => {
  const t = db.prepare('SELECT vm_id, status FROM tasks WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).json({ error: 'task not found' });
  if (!t.vm_id) {
    return res.status(409).json({
      error: 'no active CT',
      status: t.status,
    });
  }

  const normalizedPath = normalizeCtFilePath(req.query.path);
  if (!normalizedPath.ok) {
    return res.status(400).json({ error: normalizedPath.error });
  }

  const maxBytes = normalizeCtFileLimit(req.query.max_bytes);
  try {
    await runtime.exec(t.vm_id, ['test', '-f', normalizedPath.path]);
  } catch (err) {
    return res.status(404).json({
      error: 'ct_file_not_found',
      path: normalizedPath.path,
      message: err.message,
    });
  }

  try {
    const out = await runtime.exec(t.vm_id, [
      'head', '-c', String(maxBytes), normalizedPath.path,
    ]);
    res.set('X-Workship-CT-Path', normalizedPath.path);
    res.set('X-Workship-Max-Bytes', String(maxBytes));
    res.type('text/plain; charset=utf-8').send(out);
  } catch (err) {
    res.status(500).json({
      error: 'ct_file_read_failed',
      path: normalizedPath.path,
      message: err.message,
    });
  }
});

router.get('/tasks/:id/log', (req, res) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const logPath = path.join(os.homedir(), '.workship/data/task-logs', `${req.params.id}.log`);
  if (!fs.existsSync(logPath)) return res.status(404).type('text/plain').send('no saved tmux log');
  res.type('text/plain; charset=utf-8');
  fs.createReadStream(logPath).pipe(res);
});

router.delete('/tasks/:id', async (req, res) => {
  const result = await deleteTaskRecord(req.params.id, { logger: console });
  if (!result.ok) {
    return res.status(result.status || 500).json({
      error: result.error || 'delete failed',
      current: result.current,
      hint: result.hint,
    });
  }
  res.json({ ok: true });
});

// ── Credential pool admin API ───────────────────────────────────────
// Slot rows are returned with credentials_json stripped — a Bearer-
// admin client still shouldn't round-trip token bodies over the wire.
function publicSlot(row) {
  return {
    id: row.id,
    status: row.status,
    task_id: row.task_id,
    expires_at: row.expires_at,
    last_used_at: row.last_used_at,
    last_rotated_at: row.last_rotated_at,
    note: row.note,
    has_credentials: !!row.credentials_json,
  };
}

function publicCodexSlot(row) {
  return {
    id: row.id,
    status: row.status,
    task_id: row.task_id,
    last_used_at: row.last_used_at,
    last_rotated_at: row.last_rotated_at,
    note: row.note,
    has_credentials: !!row.auth_json,
  };
}

router.get('/agent-backends', (req, res) => {
  res.json(agentBackends.listBackends());
});

router.get('/credentials', (req, res) => {
  res.json(credentialPool.list().map(publicSlot));
});

// Body: full credentials JSON object (the contents of `.credentials.json`).
router.post('/credentials/:id', (req, res) => {
  const slotId = Number(req.params.id);
  if (!Number.isInteger(slotId)) return res.status(400).json({ error: 'bad slot id' });
  if (!req.body || typeof req.body !== 'object') {
    return res.status(400).json({ error: 'body must be credentials JSON object' });
  }
  try {
    credentialPool.upsertSlot(slotId, JSON.stringify(req.body));
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  const row = credentialPool.getById(slotId);
  res.json(publicSlot(row));
});

// Body: { reason?, force? }
// force=true bypasses the in-use guard; use only when the operator has
// confirmed the slot's credential is dead server-side (401) and wants
// to take it out of rotation even though a task still holds it.
router.post('/credentials/:id/dead', (req, res) => {
  const slotId = Number(req.params.id);
  if (!Number.isInteger(slotId)) return res.status(400).json({ error: 'bad slot id' });
  const reason = (req.body && req.body.reason) || 'admin-marked';
  const force = !!(req.body && req.body.force);
  try {
    credentialPool.markDead(slotId, reason, { force });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  const row = credentialPool.getById(slotId);
  res.json(publicSlot(row));
});

// ── Codex credential pool admin API ─────────────────────────────────
router.get('/codex-credentials', (req, res) => {
  res.json(codexCredentialPool.list().map(publicCodexSlot));
});

router.post('/codex-credentials/:id', (req, res) => {
  const slotId = Number(req.params.id);
  if (!Number.isInteger(slotId)) return res.status(400).json({ error: 'bad slot id' });
  if (!req.body || typeof req.body !== 'object') {
    return res.status(400).json({ error: 'body must be Codex auth.json object' });
  }
  try {
    codexCredentialPool.upsertSlot(slotId, JSON.stringify(req.body));
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  const row = codexCredentialPool.getById(slotId);
  res.json(publicCodexSlot(row));
});

router.post('/codex-credentials/:id/dead', (req, res) => {
  const slotId = Number(req.params.id);
  if (!Number.isInteger(slotId)) return res.status(400).json({ error: 'bad slot id' });
  const reason = (req.body && req.body.reason) || 'admin-marked';
  const force = !!(req.body && req.body.force);
  try {
    codexCredentialPool.markDead(slotId, reason, { force });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  const row = codexCredentialPool.getById(slotId);
  res.json(publicCodexSlot(row));
});

router.use((req, res) => {
  res.status(404).json({
    error: 'admin endpoint not found',
    path: req.originalUrl || req.url,
  });
});

module.exports = router;
