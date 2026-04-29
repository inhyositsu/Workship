// Task CRUD + lifecycle UI.
// v0.1 stubs — only list + new-form + create implemented so the skeleton
// is browsable. Detail page / action endpoints arrive in Phase 0.2.

const express = require('express');
const crypto = require('node:crypto');
const { db } = require('../db');
const { marked } = require('marked');
const dispatcher = require('../dispatcher');
const runtime = require('../worker_runtimes');
const {
  checkRequiredSiblings,
  buildMissingResponseBody,
} = require('../sibling_check');
const taskDependencies = require('../task_dependencies');
const { issueTaskTicket } = require('./admin_pty_ws');
const { classifyFailure } = require('../task_failure_classifier');
const { ACTIVE_TASK_STATUSES } = require('../task_status');
const { deleteTaskRecord } = require('../task_delete');

const router = express.Router();

router.get('/', (req, res) => {
  const rows = db.prepare(`
    SELECT id, title, status, role, mode, created_at,
           worker_backend, agent_backend_reported, agent_execution,
           agent_model, agent_effort, agent_runtime_reported_at
    FROM tasks ORDER BY created_at DESC
  `).all();
  res.render('tasks/list', { title: 'Tasks', rows });
});

router.get('/new', (req, res) => {
  const roles = db.prepare('SELECT name FROM roles ORDER BY name').all();
  const assets = db.prepare('SELECT name FROM assets ORDER BY name').all();
  const requestedMode = req.query?.mode === 'manual' ? 'manual' : 'implement';
  res.render('tasks/new', { title: '新增任務', roles, assets, requestedMode });
});

function parseReposFromForm(value) {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return null;
  }
}

function formArray(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function normalizeFindingEntries(value) {
  return parseJsonArray(value).map(normalizeHistoryFinding);
}

function normalizePrEntries(value) {
  return parseJsonArray(value).map(normalizeHistoryPr);
}

function safeHistoryText(value) {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return value.trim() || '""';
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  try {
    return JSON.stringify(value) || '[unserializable value]';
  } catch {
    return '[unserializable value]';
  }
}

function normalizeHistoryFinding(entry) {
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) return entry;
  const text = safeHistoryText(entry);
  return {
    body: text,
    title: text,
    repo: 'legacy data',
    severity: 'info',
    legacy_value: text,
  };
}

function normalizeHistoryPr(entry) {
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) return entry;
  const text = safeHistoryText(entry);
  return {
    repo: text,
    feature_branch: '-',
    commits: 0,
    pr_state: 'legacy data',
    pr_url: null,
    legacy_value: text,
  };
}

router.post('/', express.urlencoded({ extended: true }), (req, res) => {
  const title = (req.body?.title || '').trim();
  const role = (req.body?.role || '').trim();
  const mode = req.body?.mode === 'manual' ? 'manual' : 'implement';
  const reposText = req.body?.repos || '';
  const mountsRaw = req.body?.mounts || [];
  const planMd = (req.body?.plan_md || req.body?.plan || '').trim();
  if (!title || (mode !== 'manual' && !planMd)) {
    return res.status(400).send(mode === 'manual' ? 'title required' : 'title + plan required');
  }

  const repos = parseReposFromForm(reposText);
  if (!Array.isArray(repos)) {
    return res.status(400).send('repos 必須是 JSON array');
  }
  const mounts = Array.isArray(mountsRaw) ? mountsRaw : (mountsRaw ? [mountsRaw] : []);
  if (!runSiblingCheckUi(res, repos)) return;
  const dependsOnIds = taskDependencies.normalizeDependencyIds(req.body?.depends_on);
  const initialStatus = taskDependencies.initialStatusForDependencies(dependsOnIds, repos);
  const token = crypto.randomBytes(32).toString('hex');
  const now = Math.floor(Date.now() / 1000);
  const id = crypto.randomUUID();

  try {
    db.transaction(() => {
      db.prepare(`
        INSERT INTO tasks
          (id, user, title, role, repos_json, mounts_json, plan_md, status,
           token, token_expires_at, mode, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, 'workship', title, role,
        JSON.stringify(repos), JSON.stringify(mounts), planMd,
        initialStatus, token, now + 24 * 3600, mode, now, now,
      );
        const depResult = taskDependencies.insertDependencies(id, dependsOnIds);
        if (!depResult.ok) {
          const err = new Error(depResult.error);
          err.dep = depResult;
          throw err;
        }
    })();
  } catch (err) {
    if (err.dep) {
      return res.status(400).json({
        error: err.dep.error,
        depends_on: err.dep.dependsOnIds || [],
      });
    }
    throw err;
  }

  dispatcher.processQueue().catch((e) =>
    console.error('[tasks] create processQueue', e),
  );
  res.redirect(`/tasks/${id}`);
});

// Planner task dispatch form — UI counterpart to POST /api/admin/tasks/plan.
// Non-admin: trusted to localhost (same as /drafts/new).
router.get('/plan/new', (req, res) => {
  const roles = db.prepare('SELECT name FROM roles ORDER BY name').all();
  const mirrors = db.prepare('SELECT name FROM mirrors ORDER BY name').all();
  const assets = db.prepare('SELECT name FROM assets ORDER BY name').all();
  res.render('tasks/plan-new', {
    title: '派 Planner task', roles, mirrors, assets,
  });
});

router.post('/plan', express.urlencoded({ extended: true }), (req, res) => {
  const title = (req.body?.title || '').trim();
  const brief_md = (req.body?.brief_md || '').trim();
  const role = (req.body?.role || '').trim();
  // resources: form sends multi-value (checkboxes named "resources").
  // urlencoded parser gives a string when single, array when multi.
  let resources = req.body?.resources || [];
  if (typeof resources === 'string') resources = [resources];
  if (!title || !brief_md) return res.status(400).send('title + brief_md required');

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

  if (!runSiblingCheckUi(res, repos)) return;
  const dependsOnIds = taskDependencies.normalizeDependencyIds(req.body?.depends_on);
  const initialStatus = taskDependencies.initialStatusForDependencies(dependsOnIds, repos);
  const id = crypto.randomUUID();
  const token = crypto.randomBytes(32).toString('hex');
  const now = Math.floor(Date.now() / 1000);
  try {
    db.transaction(() => {
      db.prepare(`
        INSERT INTO tasks
          (id, user, title, role, repos_json, mounts_json, plan_md, status,
           token, token_expires_at, mode, brief_md, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, '', ?, ?, ?, 'plan', ?, ?, ?)
      `).run(
        id, 'workship', title, role,
        JSON.stringify(repos), JSON.stringify(mounts),
        initialStatus, token, now + 24 * 3600, brief_md, now, now,
      );
      const depResult = taskDependencies.insertDependencies(id, dependsOnIds);
      if (!depResult.ok) {
        const err = new Error(depResult.error);
        err.dep = depResult;
        throw err;
      }
    })();
  } catch (err) {
    if (err.dep) {
      return res.status(400).json({
        error: err.dep.error,
        depends_on: err.dep.dependsOnIds || [],
      });
    }
    throw err;
  }
  dispatcher.logEvent(id, 'plan-dispatched', {
    resources: { repos: repos.map(r => r.name), mounts, unknown },
    depends_on: dependsOnIds,
  });
  dispatcher.processQueue().catch(e =>
    console.error('[tasks] plan processQueue', e));
  res.redirect(`/tasks/${id}`);
});

const { execFileSync } = require('node:child_process');

function safeGit(args, opts = {}) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, ...opts });
  } catch (err) {
    return null;
  }
}

// Sibling-repo pre-dispatch check (UI variant). Parallels the admin_api
// helper — same 400 body contract, DB-declared required_siblings as source
// of truth. Returns true when safe to proceed, false when the response
// has already been written.
function runSiblingCheckUi(res, resolvedRepos) {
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

router.get('/:id', (req, res) => {
  const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).send('task not found');

  const isPlanner = t.mode === 'plan';

  // Planner tasks don't push branches, so skip the commit log enrichment
  // entirely (it would just scan empty rows).
  const prs = isPlanner ? [] : db.prepare(`
    SELECT tp.*, m.local_path, m.default_branch
    FROM task_prs tp LEFT JOIN mirrors m ON m.name = tp.repo
    WHERE tp.task_id = ?
  `).all(t.id).map((r) => {
    let log = null, diffstat = null, diff = null;
    if (r.local_path && r.feature_branch) {
      const base = r.default_branch || 'main';
      const range = `${base}..${r.feature_branch}`;
      log = safeGit(['-C', r.local_path, 'log', '--format=%h %an <%ae>  %s', range]);
      diffstat = safeGit(['-C', r.local_path, 'diff', '--stat', range]);
      diff = safeGit(['-C', r.local_path, 'diff', '--no-ext-diff', '--unified=3', range]);
    }
    return { ...r, log, diffstat, diff };
  });

  // Cross-link planner ↔ implementer tasks (one direction per row).
  const plannerTask = t.planner_task_id
    ? db.prepare('SELECT id, title, status FROM tasks WHERE id = ?').get(t.planner_task_id)
    : null;
  const implementerTasks = isPlanner
    ? db.prepare(
        'SELECT id, title, status FROM tasks WHERE planner_task_id = ? ORDER BY created_at DESC'
      ).all(t.id)
    : [];

  const events = db.prepare(
    'SELECT * FROM task_events WHERE task_id = ? ORDER BY timestamp DESC LIMIT 50'
  ).all(t.id);
  const dependencies = taskDependencies.dependencyStatus(t.id);
  const blocked_by = dependencies.filter(taskDependencies.isDependencyBlocked);
  const dependencyIdsText = dependencies.map((dep) => dep.id).join('\n');

  const findings = normalizeFindingEntries(t.findings_json);

  // Iteration history — every completed iteration snapshots into
  // task_iterations. Descending so newest on top; parse JSON cols.
  const iterRows = db.prepare(`
    SELECT iteration, feedback_md, summary_md, findings_json,
           reviewer_transcript_md, worker_transcript_md, prs_json, completed_at
    FROM task_iterations WHERE task_id = ? ORDER BY iteration DESC
  `).all(t.id);
  const revisionRows = db.prepare(`
    SELECT iteration, feedback_md, created_at
    FROM task_revisions WHERE task_id = ? ORDER BY iteration DESC
  `).all(t.id);
  const revisions = revisionRows.map((row) => ({
    iteration: row.iteration,
    feedback_md: row.feedback_md,
    feedback_html: row.feedback_md ? marked.parse(row.feedback_md) : null,
    created_at: row.created_at,
  }));
  const iterations = iterRows.map((row) => {
    const findingsArr = normalizeFindingEntries(row.findings_json);
    const prsArr = normalizePrEntries(row.prs_json);
    const isPlannerIteration = t.mode === 'plan';
    const summaryMd = row.summary_md || null;
    const workerTranscriptMd = row.worker_transcript_md || null;
    const reviewerTranscriptMd = row.reviewer_transcript_md || null;
    const workerLabel = isPlannerIteration ? 'Planner' : 'Worker';
    const workerHtml = workerTranscriptMd
      ? marked.parse(workerTranscriptMd)
      : summaryMd
        ? marked.parse(summaryMd)
        : null;
    const workerFallback = !isPlannerIteration && !workerTranscriptMd && !!summaryMd;
    return {
      iteration: row.iteration,
      feedback_md: row.feedback_md,
      feedback_html: row.feedback_md ? marked.parse(row.feedback_md) : null,
      summary_md: summaryMd,
      summary_html: summaryMd ? marked.parse(summaryMd) : null,
      findings: findingsArr,
      reviewer_transcript_md: reviewerTranscriptMd,
      reviewer_html: reviewerTranscriptMd
        ? marked.parse(reviewerTranscriptMd) : null,
      worker_transcript_md: workerTranscriptMd,
      worker_html: workerHtml,
      worker_fallback: workerFallback,
      prs: prsArr,
      feedback_present: Boolean(row.feedback_md),
      worker_present: Boolean(workerTranscriptMd || summaryMd),
      reviewer_present: Boolean(reviewerTranscriptMd),
      findings_present: findingsArr.length > 0,
      prs_present: prsArr.length > 0,
      worker_label: workerLabel,
      summary_label: isPlannerIteration ? 'PLAN.md' : '摘要',
      completed_at: row.completed_at,
      tiers: [
        {
          id: 'feedback',
          label: 'Feedback',
          html: row.feedback_md ? marked.parse(row.feedback_md) : null,
          present: Boolean(row.feedback_md),
        },
        {
          id: 'worker',
          label: workerLabel,
          html: workerHtml,
          present: Boolean(workerTranscriptMd || summaryMd),
          fallback: workerFallback,
        },
        {
          id: 'reviewer',
          label: 'Reviewer',
          html: reviewerTranscriptMd ? marked.parse(reviewerTranscriptMd) : null,
          present: Boolean(reviewerTranscriptMd),
        },
        {
          id: 'findings',
          label: 'Findings',
          findings: findingsArr,
          present: findingsArr.length > 0,
        },
        {
          id: 'branches',
          label: 'Branches / PR',
          prs: prsArr,
          present: prsArr.length > 0,
        },
      ],
    };
  });

  // Issue a short-lived PTY ticket for the Live Terminal WS (implementer +
  // active states only). Null in all other cases — view guards on it.
  const ptyTicket = (!isPlanner && t.vm_id
                     && ['dispatching', ...ACTIVE_TASK_STATUSES, 'manual-ready', 'review-failed'].includes(t.status))
    ? issueTaskTicket(t.id) : null;

  const secrets = require('../secrets');
  const fs = require('node:fs');
  const logPath = `${require('node:path').join(require('node:os').homedir(), '.workship/data/task-logs')}/${t.id}.log`;
  const hasLog = fs.existsSync(logPath);
  const reviewer_html = t.reviewer_transcript_md ? marked.parse(t.reviewer_transcript_md) : null;
  const plan_html = t.plan_md ? marked.parse(t.plan_md) : null;
  const brief_html = t.brief_md ? marked.parse(t.brief_md) : null;
  const failure = ['failed', 'review-failed'].includes(t.status)
    ? classifyFailure(t.error)
    : null;
  res.render('tasks/detail', {
    title: t.title,
    t,
    dependencies,
    blocked_by,
    dependencyIdsText,
    failure,
    prs,
    events,
    findings,
    revisions,
    iterations,
    hasLog,
    reviewer_html,
    plan_html,
    brief_html,
    plannerTask,
    implementerTasks,
    isPlanner,
    ptyTicket,
    patCacheSec: secrets.remainingSec(),
  });
});

router._historyUtils = {
  parseJsonArray,
  safeHistoryText,
  normalizeHistoryFinding,
  normalizeHistoryPr,
  normalizeFindingEntries,
  normalizePrEntries,
};

// Actions — Phase 0.4. Publish / rerun still stub (0.85).
// Each action calls dispatcher.transition() for the atomic FSM update.

function actionHandler(fromStates, toState, errorIfWrongState = '405 not allowed from current state') {
  return (req, res) => {
    const t = db.prepare('SELECT status FROM tasks WHERE id = ?').get(req.params.id);
    if (!t) return res.status(404).send('task not found');
    if (!fromStates.includes(t.status)) {
      return res.status(409).send(`${errorIfWrongState} (currently: ${t.status})`);
    }
    // Try each allowed from-state until one transition succeeds.
    // This handles races where status changed between the SELECT above
    // and the UPDATE inside transition().
    for (const from of fromStates) {
      if (dispatcher.transition(req.params.id, from, toState)) {
        return res.redirect(`/tasks/${req.params.id}`);
      }
    }
    res.status(409).send('task state changed; reload and retry');
  };
}


// queued → cancelled (還沒派工才能取消)
router.post('/:id/cancel',    actionHandler(['queued'], 'cancelled'));

// active → failed (硬中止;下輪 dispatcher 銷毀 VM)
router.post('/:id/abort',     actionHandler([...ACTIVE_TASK_STATUSES, 'manual-ready'], 'failed'));

router.post('/:id/finish-manual', actionHandler(['manual-ready'], 'done'));

// waiting-review → done (信任 user 的 GitHub merge;不打 GitHub API)
router.post('/:id/mark-done', express.urlencoded({ extended: false }), (req, res) => {
  const t = db.prepare('SELECT status FROM tasks WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).send('task not found');
  if (t.status !== 'waiting-review') {
    return res.status(409).send(`not markable from status=${t.status}`);
  }

  const repos = formArray(req.body?.repo);
  const mergeCommits = formArray(req.body?.merge_commit);
  const mergedAts = formArray(req.body?.merged_at);
  if (repos.length > 0) {
    const now = Math.floor(Date.now() / 1000);
    const upd = db.prepare(`
      UPDATE task_prs SET merge_commit = ?, merged_at = ?
      WHERE task_id = ? AND repo = ?
    `);
    db.transaction(() => {
      for (let i = 0; i < repos.length; i += 1) {
        const repo = String(repos[i] || '').trim();
        if (!repo) continue;
        const mergeCommit = String(mergeCommits[i] || '').trim() || null;
        const mergedAtRaw = mergedAts[i];
        const mergedAt = Number.isFinite(Number(mergedAtRaw))
          ? Math.floor(Number(mergedAtRaw))
          : now;
        upd.run(mergeCommit, mergedAt, req.params.id, repo);
      }
    })();
  }

  if (dispatcher.transition(req.params.id, 'waiting-review', 'done')) {
    dispatcher.logEvent(req.params.id, 'mark-done', {
      prs: repos.map((repo, i) => ({
        repo,
        merge_commit: String(mergeCommits[i] || '').trim() || null,
      })),
    });
    return res.redirect(`/tasks/${req.params.id}`);
  }
  res.status(409).send('task state changed; reload and retry');
});

// *-review / *-publish → rejecting → rejected (dispatcher 完成 VM 銷毀後)
router.post('/:id/reject', actionHandler(
  ['waiting-review', 'waiting-to-publish', 'publish-failed',
   'waiting-plan-review', 'review-failed'],
  'rejecting',
));

router.post('/:id/discard-ct', actionHandler(['review-failed'], 'failed'));

// Approve plan (UI form) — build implementer task from (edited) plan_md.
router.post('/:id/approve-plan', express.urlencoded({ extended: false }), (req, res) => {
  const planner = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!planner) return res.status(404).send('planner task not found');
  if (planner.mode !== 'plan' || planner.status !== 'waiting-plan-review') {
    return res.status(409).send(
      `not approvable (mode=${planner.mode}, status=${planner.status})`
    );
  }
  const plan_md = (req.body?.plan_md || '').trim();
  if (plan_md.length < 40) return res.status(400).send('plan_md too short');
  const repos = JSON.parse(planner.repos_json || '[]');
  const mounts = JSON.parse(planner.mounts_json || '[]');
  if (!runSiblingCheckUi(res, repos)) return;
  const dependsOnIds = taskDependencies.normalizeDependencyIds(req.body?.depends_on);
  const initialStatus = taskDependencies.initialStatusForDependencies(dependsOnIds, repos);
  const now = Math.floor(Date.now() / 1000);
  const token = crypto.randomBytes(32).toString('hex');
  const implId = crypto.randomUUID();
  try {
    db.transaction(() => {
      db.prepare(`
        INSERT INTO tasks
          (id, user, title, role, repos_json, mounts_json, plan_md, status,
           token, token_expires_at, mode, planner_task_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'implement', ?, ?, ?)
      `).run(
        implId, planner.user || 'workship', planner.title, planner.role || '',
        JSON.stringify(repos), JSON.stringify(mounts), plan_md,
        initialStatus, token, now + 24 * 3600, planner.id, now, now,
      );
      const depResult = taskDependencies.insertDependencies(implId, dependsOnIds);
      if (!depResult.ok) {
        const err = new Error(depResult.error);
        err.dep = depResult;
        throw err;
      }
      dispatcher.transition(planner.id, 'waiting-plan-review', 'done');
    })();
  } catch (err) {
    if (err.dep) {
      return res.status(400).json({
        error: err.dep.error,
        depends_on: err.dep.dependsOnIds || [],
      });
    }
    throw err;
  }
  dispatcher.logEvent(planner.id, 'plan-approved', {
    implementer_task_id: implId,
    depends_on: dependsOnIds,
  });
  dispatcher.processQueue().catch(e =>
    console.error('[tasks] approve-plan processQueue', e));
  res.redirect(`/tasks/${implId}`);
});

// Revise plan (UI form) — same planner task, iteration+1, feedback appended.
router.post('/:id/revise-plan', express.urlencoded({ extended: false }), (req, res) => {
  const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).send('task not found');
  if (t.mode !== 'plan' || t.status !== 'waiting-plan-review') {
    return res.status(409).send(
      `not revisable (mode=${t.mode}, status=${t.status})`
    );
  }
  const feedback = (req.body?.feedback_md || '').trim();
  if (!feedback) return res.status(400).send('feedback_md required');
  const now = Math.floor(Date.now() / 1000);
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
    console.error('[tasks] revise-plan processQueue', e));
  res.redirect(`/tasks/${t.id}`);
});

// Revise — same task + same feature_branch, iteration+1, appended feedback.
// Dispatcher will destroy the parked CT (if any) and spawn a fresh one;
// worker bootstrap detects existing branch on mirror and checks out.
router.post('/:id/revise', express.urlencoded({ extended: false }), (req, res) => {
  const id = req.params.id;
  const t = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  if (!t) return res.status(404).send('task not found');
  const allowed = ['waiting-review', 'waiting-to-publish', 'publish-failed', 'done'];
  if (!allowed.includes(t.status)) {
    return res.status(409).send(`not revisable from status=${t.status}`);
  }
  const feedback = (req.body?.feedback_md || '').trim();
  if (!feedback) return res.status(400).send('feedback_md required');
  const now = Math.floor(Date.now() / 1000);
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
        findings_json = NULL,
        reviewer_transcript_md = NULL,
        worker_transcript_md = NULL,
        error = NULL,
        completed_at = NULL,
        tmux_log_saved = 0,
        updated_at = ?
      WHERE id = ?
    `).run(nextIter, newToken, now + 24 * 3600, now, t.id);
  });
  tx();
  dispatcher.logEvent(id, 'revise', { iteration: nextIter, feedback_len: feedback.length });
  dispatcher.processQueue().catch(e => console.error('[tasks] revise processQueue', e));
  res.redirect(`/tasks/${id}`);
});

// Fork — new task branched off this task's feature_branch.
router.post('/:id/fork', express.urlencoded({ extended: false }), (req, res) => {
  const id = req.params.id;
  const parent = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  if (!parent) return res.status(404).send('parent task not found');
  const title = (req.body?.title || '').trim();
  const plan_md = (req.body?.plan_md || '').trim();
  if (!title || !plan_md) return res.status(400).send('title + plan_md required');
  const prs = db.prepare(
    'SELECT feature_branch FROM task_prs WHERE task_id = ?'
  ).all(parent.id);
  if (prs.length === 0) {
    return res.status(409).send('parent has no pushed feature_branch');
  }
  const newId = crypto.randomUUID();
  const token = crypto.randomBytes(32).toString('hex');
  const now = Math.floor(Date.now() / 1000);
  db.prepare(`
    INSERT INTO tasks
      (id, user, title, role, repos_json, mounts_json, plan_md, status,
       token, token_expires_at, parent_task_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)
  `).run(
    newId, parent.user || 'workship', title, parent.role || '',
    parent.repos_json || '[]', parent.mounts_json || '[]', plan_md,
    token, now + 24 * 3600, parent.id, now, now,
  );
  dispatcher.logEvent(newId, 'fork', { parent_task_id: parent.id });
  dispatcher.processQueue().catch(e => console.error('[tasks] fork processQueue', e));
  res.redirect(`/tasks/${newId}`);
});

// Publish to GitHub(Phase 0.85)— 要 PAT。PAT 可從 form 的 pat field,
// 或從上次 publish 留下的 memory cache(§10.1)。
const { publishTask } = require('../publish');
const secrets = require('../secrets');

router.post('/:id/publish', async (req, res) => {
  const task = db.prepare('SELECT status FROM tasks WHERE id = ?').get(req.params.id);
  if (!task) return res.status(404).send('task not found');
  if (!['waiting-to-publish', 'publish-failed'].includes(task.status)) {
    return res.status(409).send(
      `task 不在可發布狀態(current: ${task.status})`,
    );
  }

  const pat = (req.body && req.body.pat) || secrets.getPat();
  if (!pat) {
    return res.status(400).send('缺 GitHub PAT(上傳或從 form 填入)');
  }
  secrets.storePat(pat);   // cache 30min,之後的 fetch / publish 免重貼

  const fromState = task.status;
  if (!dispatcher.transition(req.params.id, fromState, 'publishing')) {
    return res.status(409).send('state transition blocked; reload and retry');
  }

  try {
    const results = await publishTask(req.params.id, pat);
    dispatcher.transition(req.params.id, 'publishing', 'waiting-review');
    dispatcher.logEvent(req.params.id, 'publish-done', { prs: results });
    res.redirect(`/tasks/${req.params.id}`);
  } catch (err) {
    console.error('[publish] failed:', err);
    if (err.status === 401 || err.status === 403) {
      secrets.clearPat();    // bad token → 立即清除 cache
    }
    dispatcher.transition(req.params.id, 'publishing', 'publish-failed', err.message);
    dispatcher.logEvent(req.params.id, 'publish-error', { message: err.message });
    res.redirect(`/tasks/${req.params.id}`);
  }
});

router.get('/:id/diff/:repo', (req, res) => {
  const tp = db.prepare(`
    SELECT tp.*, m.local_path, m.default_branch FROM task_prs tp
    LEFT JOIN mirrors m ON m.name = tp.repo
    WHERE tp.task_id = ? AND tp.repo = ?
  `).get(req.params.id, req.params.repo);
  if (!tp || !tp.local_path) return res.status(404).send('not found');
  const base = tp.default_branch || 'main';
  const diff = safeGit(['-C', tp.local_path, 'diff', `${base}..${tp.feature_branch}`]);
  res.type('text/plain; charset=utf-8').send(diff || '(no diff or mirror unavailable)');
});

router.post('/:id/tmux', async (req, res) => {
  const t = db.prepare('SELECT vm_id FROM tasks WHERE id = ?').get(req.params.id);
  if (!t || !t.vm_id) return res.status(409).send('task has no active CT');
  const text = (req.body && req.body.input) || '';
  const withEnter = req.body?.enter !== 'false';
  try {
    if (text.length > 0) {
      // -l: literal (don't interpret keywords like Enter). This avoids the
      // paste-buffer Enter-swallow bug claude Code has for multi-line input.
      await runtime.exec(t.vm_id, [
        'sudo', '-u', 'worker', 'tmux', 'send-keys', '-t', 'task', '-l', text]);
    }
    if (withEnter) {
      await runtime.exec(t.vm_id, [
        'sudo', '-u', 'worker', 'tmux', 'send-keys', '-t', 'task', 'Enter',
      ]);
    }
    res.redirect(`/tasks/${req.params.id}/tmux`);
  } catch (err) {
    console.error('[tmux POST]', err); res.status(500).type('text/plain').send(`send-keys failed: ${err.message}`);
  }
});

router.get('/:id/tmux.txt', async (req, res) => {
  const t = db.prepare('SELECT vm_id FROM tasks WHERE id = ?').get(req.params.id);
  if (!t || !t.vm_id) return res.status(409).type('text/plain').send('no active CT');
  try {
    const out = await runtime.exec(t.vm_id, [
      'sudo', '-u', 'worker', 'tmux', 'capture-pane', '-t', 'task', '-p', '-S', '-200',
    ]);
    res.type('text/plain; charset=utf-8').send(out);
  } catch (err) {
    res.status(500).type('text/plain').send(`capture failed: ${err.message}`);
  }
});

router.get('/:id/tmux', async (req, res) => {
  const t = db.prepare('SELECT id, title, status, vm_id FROM tasks WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).send('task not found');
  if (!t.vm_id) {
    return res.status(409).type('text/plain').send(
      `task has no active CT (status=${t.status})`
    );
  }
  let out;
  try {
    out = await runtime.exec(t.vm_id, [
      'sudo', '-u', 'worker', 'tmux', 'capture-pane',
      '-t', 'task', '-p', '-S', '-200',
    ]);
  } catch (err) {
    out = `tmux capture failed: ${err.message}`;
  }
  res.render('tasks/tmux', { title: `tmux · ${t.title}`, t, out });
});

router.get('/:id/log', (req, res) => {
  const fs = require('node:fs');
  const path = require('node:path');
  const os = require('node:os');
  const logPath = path.join(os.homedir(), '.workship/data/task-logs', `${req.params.id}.log`);
  if (!fs.existsSync(logPath)) return res.status(404).type('text/plain').send('no saved tmux log for this task');
  res.type('text/plain; charset=utf-8');
  fs.createReadStream(logPath).pipe(res);
});

// Debug-only: force status override. Skips state-machine validation.
router.post('/:id/force-status', express.urlencoded({ extended: false }), (req, res) => {
  const t = db.prepare('SELECT status FROM tasks WHERE id = ?').get(req.params.id);
  if (!t) return res.status(404).send('task not found');
  const newStatus = (req.body?.status || '').trim();
  if (!newStatus) return res.status(400).send('status required');
  const now = Math.floor(Date.now() / 1000);
  db.prepare(
    'UPDATE tasks SET status = ?, updated_at = ?, completed_at = NULL WHERE id = ?'
  ).run(newStatus, now, req.params.id);
  dispatcher.logEvent(req.params.id, 'force-status', {
    from: t.status, to: newStatus, warning: 'bypassed state machine',
  });
  res.redirect(`/tasks/${req.params.id}`);
});

router.post('/:id/delete', async (req, res) => {
  const result = await deleteTaskRecord(req.params.id);
  if (!result.ok) {
    if (result.status === 409) {
      return res.status(409).send(
        `不可刪除:task 狀態為 ${result.current}(非終端狀態)。請先「中止 / 拒絕」讓它進 failed / rejected,再刪除。`
      );
    }
    return res.status(result.status || 500).send(result.error || 'delete failed');
  }
  res.redirect('/tasks');
});

module.exports = router;
