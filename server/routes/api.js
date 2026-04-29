// Worker ↔ Workship API(Phase 0.8).
//
// 所有 route 以 Bearer <TASK_TOKEN> 驗證,token 必須對應 tasks.token。
// 流程:
//   1. Worker CT 開機,bootstrap.sh 讀 /etc/workship-task.env 拿
//      WORKSHIP_URL / TASK_ID / TASK_TOKEN
//   2. GET /api/tasks/:id → Workship 組完整 payload(plan / role / repos
//      / mounts / callback)回給 worker
//   3. Worker 用 payload 跑實作、commit、push 回 Workship mirror
//   4. POST /api/tasks/:id/complete:帶 branches / summary / findings /
//      optional worker_transcript_md; Workship 存起來,狀態轉
//      waiting-to-publish
//   5. 之後使用者在 UI 上傳 PAT 按「發布到 GitHub」(Phase 0.85),才真正
//      把 branch push 到 GitHub + 開 draft PR + 塞 inline comments

const express = require('express');
const { execFileSync } = require('node:child_process');
const { db } = require('../db');
const dispatcher = require('../dispatcher');
const { getSetting } = require('../settings');
const agentBackends = require('../agent_backends');
const { classifyFailure } = require('../task_failure_classifier');
const {
  buildWorkerMirrorUrl,
  buildGitRewritesFromMirrorUrls,
} = require('../task_payload');
const { HEARTBEAT_STATUS_SET, isActiveTaskStatus } = require('../task_status');

const router = express.Router();
const TERMINAL_TASK_STATUSES = new Set([
  'done',
  'failed',
  'rejected',
  'cancelled',
  'dependency-failed',
]);

// ── Auth middleware: Bearer <TASK_TOKEN> 必須匹配 tasks.token ─────────
function auth(req, res, next) {
  const hdr = req.headers.authorization || '';
  const match = hdr.match(/^Bearer\s+(.+)$/);
  if (!match) return res.status(401).json({ error: 'missing bearer' });
  const token = match[1].trim();
  const task = db.prepare(
    'SELECT * FROM tasks WHERE token = ? AND id = ?'
  ).get(token, req.params.id);
  if (!task) return res.status(403).json({ error: 'invalid token for task' });
  req.task = task;
  next();
}

// ── helpers ───────────────────────────────────────────────────────────
function featureBranchFor(task) {
  return `task-${task.id.slice(0, 8)}`;
}

function nowSec() { return Math.floor(Date.now() / 1000); }

function normalizeOptionalRuntimeField(value, maxLen, fieldName) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  if (!text) return null;
  if (text.length > maxLen) {
    throw new Error(`${fieldName} too long`);
  }
  return text;
}

function runMirrorGit(localPath, args) {
  return execFileSync('git', ['-C', localPath, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
  }).trim();
}

function expectedReposForTask(task) {
  const expected = new Map();
  for (const r of JSON.parse(task.repos_json || '[]')) {
    if (!r || !r.name) continue;
    expected.set(r.name, r.feature_branch || featureBranchFor(task));
  }
  return expected;
}

function validateCompletedBranches(task, branches) {
  if (!Array.isArray(branches) || branches.length === 0) {
    return { error: 'branches must contain at least one pushed repo' };
  }

  const expected = expectedReposForTask(task);
  const normalized = [];

  for (const b of branches) {
    const repo = String(b?.repo || '').trim();
    const featureBranch = String(b?.feature_branch || '').trim();
    if (!repo || !featureBranch) {
      return { error: 'each branch must include repo and feature_branch' };
    }
    if (!/^[A-Za-z0-9._-]+$/.test(repo)) {
      return { error: `bad repo name: ${repo}` };
    }
    if (!/^[A-Za-z0-9._/-]+$/.test(featureBranch) || featureBranch.includes('..')) {
      return { error: `bad feature_branch: ${featureBranch}` };
    }

    const expectedBranch = expected.get(repo);
    if (!expectedBranch) {
      return { error: `repo not part of task resources: ${repo}` };
    }
    if (featureBranch !== expectedBranch) {
      return {
        error: `unexpected feature_branch for ${repo}: ${featureBranch} (expected ${expectedBranch})`,
      };
    }

    const mirror = db.prepare(
      'SELECT local_path, default_branch FROM mirrors WHERE name = ?'
    ).get(repo);
    if (!mirror?.local_path) {
      return { error: `mirror not found for repo: ${repo}` };
    }

    try {
      runMirrorGit(mirror.local_path, [
        'show-ref', '--verify', '--quiet', `refs/heads/${featureBranch}`,
      ]);
    } catch {
      return {
        error: `reported branch does not exist in Workship mirror: ${repo}/${featureBranch}`,
      };
    }

    const base = mirror.default_branch || 'main';
    let actualCommits = 0;
    try {
      actualCommits = Number(runMirrorGit(mirror.local_path, [
        'rev-list', '--count', `${base}..${featureBranch}`,
      ]));
    } catch (err) {
      return {
        error: `cannot count commits for ${repo}/${featureBranch}: ${err.message}`,
      };
    }
    if (!Number.isFinite(actualCommits) || actualCommits < 1) {
      return {
        error: `reported branch has no commits over ${base}: ${repo}/${featureBranch}`,
      };
    }

    normalized.push({ repo, feature_branch: featureBranch, commits: actualCommits });
  }

  return { branches: normalized };
}

// Build the payload worker fetches on boot.
function buildPayload(task) {
  const baseUrl = getSetting('workship_base_url', 'http://127.0.0.1:3000');
  const user = task.user || 'workship';
  const agentRuntime = agentBackends.runtimeForTask(task);

  const roleRow = db.prepare('SELECT * FROM roles WHERE name = ?').get(task.role);
  const role = roleRow
    ? { name: roleRow.name, prompt_md: roleRow.prompt_md }
    : { name: task.role, prompt_md: '' };

  // Fork: base_branch becomes parent's feature_branch (per-repo).
  const parentBranchByRepo = {};
  if (task.parent_task_id) {
    const rows = db.prepare(
      'SELECT repo, feature_branch FROM task_prs WHERE task_id = ?'
    ).all(task.parent_task_id);
    for (const r of rows) parentBranchByRepo[r.repo] = r.feature_branch;
  }

  const repos = JSON.parse(task.repos_json || '[]').map((r) => {
    const mirror = db.prepare(
      'SELECT * FROM mirrors WHERE name = ?'
    ).get(r.name);
    const parentBranch = parentBranchByRepo[r.name];
    return {
      name: r.name,
      workship_mirror_url:
        mirror ? buildWorkerMirrorUrl(baseUrl, mirror.name, getSetting) : null,
      base_branch: parentBranch || r.base_branch || mirror?.default_branch || 'main',
      feature_branch: r.feature_branch || featureBranchFor(task),
      // Revise: if this is iteration > 1, the branch already exists on
      // mirror from the previous iteration — worker checks out instead
      // of branching off base_branch.
      resume_existing_branch: (task.iteration || 1) > 1,
    };
  });

  const mounts = JSON.parse(task.mounts_json || '[]').map((m) => {
    const asset = db.prepare(
      'SELECT * FROM assets WHERE name = ?'
    ).get(m.name || m);
    // m can be a string (checkbox value) or {name, mount_point}
    const name = typeof m === 'string' ? m : m.name;
    const hostPath = asset?.host_path || null;
    const baseHost = baseUrl.replace(/^https?:\/\//, '').replace(/:.+$/, '');
    return {
      name,
      nfs_export: hostPath ? `${baseHost}:${hostPath}` : null,
      mount_point: (typeof m === 'object' && m.mount_point)
        ? m.mount_point
        : `/home/worker/Dev/${name}`,
      readonly: true,
    };
  }).filter((m) => m.nfs_export);

  // Build rewrite table so worker can resolve any GitHub URL (including
  // submodule references) via Workship mirrors instead of hitting GitHub.
  // One pair per known GitHub owner, both https and ssh form.
  const allMirrors = db.prepare('SELECT github_url FROM mirrors').all();
  const skills = db.prepare('SELECT name, body_md FROM skills ORDER BY name').all();

  const git_rewrites = buildGitRewritesFromMirrorUrls(allMirrors, baseUrl, getSetting);

  // Revision history — every /revise call appends to task_revisions.
  // Worker includes all prior feedback when building the plan prompt so
  // it sees what reviewers asked for across iterations.
  const revisions = db.prepare(`
    SELECT iteration, feedback_md, created_at
    FROM task_revisions WHERE task_id = ? ORDER BY iteration ASC
  `).all(task.id);

  return {
    task_id: task.id,
    user,
    title: task.title,
    mode: task.mode || 'implement',
    agent_backend: agentRuntime,
    brief: { body_md: task.brief_md || '' },
    iteration: task.iteration || 1,
    parent_task_id: task.parent_task_id || null,
    planner_task_id: task.planner_task_id || null,
    role,
    plan: { body_md: task.plan_md },
    revisions,
    repos,
    mounts,
    git_rewrites,
    skills,
    callback: {
      url: `${baseUrl}/api/tasks/${task.id}/complete`,
      header: `Authorization: Bearer ${task.token}`,
    },
    constraints: {
      timeout_minutes: 120,
    },
  };
}

// ── GET /api/tasks/:id — worker fetches payload on boot ───────────────
router.get('/tasks/:id', auth, (req, res) => {
  try {
    const payload = buildPayload(req.task);
    dispatcher.logEvent(req.task.id, 'payload-fetched', {
      repos: payload.repos.length,
      mounts: payload.mounts.length,
    });
    res.json(payload);
  } catch (err) {
    console.error('[api] payload build failed', err);
    res.status(500).json({ error: 'payload build failed', detail: err.message });
  }
});

// ── POST /api/tasks/:id/heartbeat — bumps updated_at,UI 顯示 "alive" ──
router.post('/tasks/:id/heartbeat', auth, (req, res) => {
  const requestedStatus = String(req.body?.status || '').trim();
  if (requestedStatus) {
    if (!HEARTBEAT_STATUS_SET.has(requestedStatus)) {
      return res.status(400).json({ error: 'bad active status' });
    }
    if (!isActiveTaskStatus(req.task.status) && req.task.status !== 'manual-ready') {
      return res.status(409).json({
        error: `task not active (current: ${req.task.status})`,
      });
    }
    if (requestedStatus !== req.task.status) {
      const ok = dispatcher.transition(req.task.id, req.task.status, requestedStatus);
      if (!ok) {
        return res.status(409).json({ error: 'state transition blocked' });
      }
    }
  }
  db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?')
    .run(nowSec(), req.task.id);
  res.json({ ok: true, status: requestedStatus || req.task.status });
});

// ── POST /api/tasks/:id/agent-runtime — worker reports runtime metadata ──
router.post('/tasks/:id/agent-runtime', express.json(), auth, (req, res) => {
  const task = req.task;
  if (TERMINAL_TASK_STATUSES.has(task.status)) {
    return res.status(409).json({
      error: `task is terminal (current: ${task.status})`,
    });
  }

  let backend;
  let execution = null;
  let model = null;
  let effort = null;
  let phase = 'bootstrap';
  try {
    backend = normalizeOptionalRuntimeField(req.body?.backend, 80, 'backend');
    if (!backend) {
      return res.status(400).json({ error: 'backend required' });
    }
    execution = normalizeOptionalRuntimeField(req.body?.execution, 120, 'execution');
    model = normalizeOptionalRuntimeField(req.body?.model, 160, 'model');
    effort = normalizeOptionalRuntimeField(req.body?.effort, 40, 'effort');
    phase = normalizeOptionalRuntimeField(req.body?.phase, 40, 'phase') || 'bootstrap';
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  const reportedAt = nowSec();
  db.prepare(`
    UPDATE tasks
    SET agent_backend_reported = ?,
        agent_execution = ?,
        agent_model = ?,
        agent_effort = ?,
        agent_runtime_reported_at = ?,
        updated_at = ?
    WHERE id = ?
  `).run(
    backend,
    execution,
    model,
    effort,
    reportedAt,
    reportedAt,
    task.id,
  );
  dispatcher.logEvent(task.id, 'agent-runtime', {
    backend,
    execution,
    model,
    effort,
    phase,
  });
  res.json({ ok: true, reported_at: reportedAt });
});

// ── POST /api/tasks/:id/complete ──────────────────────────────────────
// Worker 完工,回報已 push 的 branches + 執行摘要 + reviewer findings。
// Transition running → waiting-to-publish。
router.post('/tasks/:id/complete', auth, (req, res) => {
  const task = req.task;
  if (!isActiveTaskStatus(task.status)) {
    return res.status(409).json({
      error: `task not active (current: ${task.status})`,
    });
  }

  const { branches = [], summary_md = null, findings = [],
          reviewer_transcript_md = '', worker_transcript_md = null } = req.body || {};
  if (!reviewer_transcript_md || String(reviewer_transcript_md).trim().length < 40) {
    return res.status(400).json({
      error: 'reviewer_transcript_md required (must be non-empty, >=40 chars). Spawn Reviewer sub-agent first and pass its full output here.'
    });
  }
  let normalizedWorkerTranscript = null;
  try {
    normalizedWorkerTranscript = normalizeOptionalRuntimeField(
      worker_transcript_md,
      500000,
      'worker_transcript_md',
    );
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  if (!Array.isArray(branches)) {
    return res.status(400).json({ error: 'branches must be array' });
  }
  const verified = validateCompletedBranches(task, branches);
  if (verified.error) {
    dispatcher.logEvent(task.id, 'complete-rejected', { error: verified.error });
    return res.status(400).json({ error: verified.error });
  }

  const tx = db.transaction(() => {
    // Keep pr_url across revises — revise publishes into the same PR,
    // so the previous iteration's URL is still the live one until the
    // next publish explicitly confirms a new number (which in practice
    // won't happen because same branch ⇒ same PR).
    const stmt = db.prepare(`
      INSERT INTO task_prs (task_id, repo, feature_branch, commits, pr_url, pr_state)
      VALUES (?, ?, ?, ?, NULL, 'pushed')
      ON CONFLICT(task_id, repo) DO UPDATE SET
        feature_branch = excluded.feature_branch,
        commits = excluded.commits,
        pr_state = 'pushed'
    `);
    for (const b of verified.branches) {
      if (!b.repo || !b.feature_branch) continue;
      stmt.run(task.id, b.repo, b.feature_branch, b.commits ?? null);
    }
    const now = nowSec();
    db.prepare(`
      UPDATE tasks SET summary_md = ?, findings_json = ?, reviewer_transcript_md = ?, worker_transcript_md = ?, updated_at = ?
      WHERE id = ?
    `).run(summary_md, JSON.stringify(findings), reviewer_transcript_md, normalizedWorkerTranscript, now, task.id);

    // Snapshot this iteration's outputs so revise history is preserved.
    // Feedback that triggered this iteration lives in task_revisions;
    // look it up by iteration number.
    const iter = task.iteration || 1;
    const revRow = db.prepare(
      'SELECT feedback_md FROM task_revisions WHERE task_id = ? AND iteration = ?'
    ).get(task.id, iter);
    const prsRows = db.prepare(`
      SELECT repo, feature_branch, commits, pr_url, pr_state
      FROM task_prs WHERE task_id = ?
    `).all(task.id);
    db.prepare(`
      INSERT INTO task_iterations
        (task_id, iteration, feedback_md, summary_md, findings_json,
         reviewer_transcript_md, worker_transcript_md, prs_json, completed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(task_id, iteration) DO UPDATE SET
        feedback_md = excluded.feedback_md,
        summary_md = excluded.summary_md,
        findings_json = excluded.findings_json,
        reviewer_transcript_md = excluded.reviewer_transcript_md,
        worker_transcript_md = excluded.worker_transcript_md,
        prs_json = excluded.prs_json,
        completed_at = excluded.completed_at
    `).run(
      task.id, iter,
      revRow?.feedback_md || null,
      summary_md, JSON.stringify(findings), reviewer_transcript_md,
      normalizedWorkerTranscript,
      JSON.stringify(prsRows), now,
    );
  });

  try {
    tx();
  } catch (err) {
    console.error('[api] complete tx failed', err);
    return res.status(500).json({ error: err.message });
  }

  const ok = dispatcher.transition(task.id, task.status, 'waiting-to-publish');
  dispatcher.logEvent(task.id, 'worker-complete', {
    branches: verified.branches.length,
    findings: findings.length,
  });

  if (!ok) {
    return res.status(409).json({
      error: 'state transition blocked — task no longer active',
    });
  }
  res.json({ ok: true, next_state: 'waiting-to-publish' });
});

// ── POST /api/tasks/:id/plan-complete ─────────────────────────────────
// Planner CT 回報:plan.md 已寫好。無 branches / findings / reviewer,
// 因為 Planner 不碰 code 也不跑 reviewer sub-agent。
// Transition running → waiting-plan-review。
router.post('/tasks/:id/plan-complete', auth, (req, res) => {
  const task = req.task;
  if (task.mode !== 'plan') {
    return res.status(409).json({ error: `task mode=${task.mode}, not a planner task` });
  }
  if (!isActiveTaskStatus(task.status)) {
    return res.status(409).json({ error: `task not running (current: ${task.status})` });
  }
  const { plan_md, notes_md = null } = req.body || {};
  if (!plan_md || String(plan_md).trim().length < 100) {
    return res.status(400).json({
      error: 'plan_md required (>=100 chars). Planner must produce a substantive plan.',
    });
  }

  const now = nowSec();
  const iter = task.iteration || 1;
  const tx = db.transaction(() => {
    db.prepare(`
      UPDATE tasks SET plan_md = ?, summary_md = ?, updated_at = ?
      WHERE id = ?
    `).run(plan_md, notes_md, now, task.id);
    // Snapshot into task_iterations (reuse summary_md column to store the
    // plan_md of this iteration — mode='plan' rows only ever have plan
    // artifacts, no PRs/findings).
    const revRow = db.prepare(
      'SELECT feedback_md FROM task_revisions WHERE task_id = ? AND iteration = ?'
    ).get(task.id, iter);
    db.prepare(`
      INSERT INTO task_iterations
        (task_id, iteration, feedback_md, summary_md, findings_json,
         reviewer_transcript_md, prs_json, completed_at)
      VALUES (?, ?, ?, ?, NULL, NULL, NULL, ?)
      ON CONFLICT(task_id, iteration) DO UPDATE SET
        feedback_md = excluded.feedback_md,
        summary_md = excluded.summary_md,
        completed_at = excluded.completed_at
    `).run(task.id, iter, revRow?.feedback_md || null, plan_md, now);
  });
  try { tx(); } catch (err) {
    console.error('[api] plan-complete tx failed', err);
    return res.status(500).json({ error: err.message });
  }

  const ok = dispatcher.transition(task.id, task.status, 'waiting-plan-review');
  dispatcher.logEvent(task.id, 'plan-complete', { plan_len: plan_md.length });
  if (!ok) {
    return res.status(409).json({ error: 'state transition blocked — task no longer active' });
  }
  res.json({ ok: true, next_state: 'waiting-plan-review' });
});

// ── POST /api/tasks/:id/fail — worker 自我宣告失敗 ────────────────────
router.post('/tasks/:id/fail', auth, (req, res) => {
  const task = req.task;
  if (!isActiveTaskStatus(task.status)) {
    return res.status(409).json({
      error: `task not active (current: ${task.status})`,
    });
  }
  const error = (req.body && req.body.error) || 'worker reported fail';
  const holdCt = req.body && req.body.hold_ct === true;
  const phase = (req.body && req.body.phase) || null;
  const failure = classifyFailure(error);
  const nextStatus = holdCt ? 'review-failed' : 'failed';
  const ok = dispatcher.transition(task.id, task.status, nextStatus, String(error));
  dispatcher.logEvent(task.id, 'worker-fail', {
    error,
    phase,
    hold_ct: holdCt,
    failure_code: failure.code,
  });
  if (!ok) return res.status(409).json({ error: 'state transition blocked' });
  res.json({ ok: true, status: nextStatus, failure });
});

// ── Credential pool ──────────────────────────────────────────────────
// CT fetches the slot credentials assigned to its task on bootstrap. The
// dispatcher has already atomically checked out an idle slot (see
// server/credential_pool.js + server/dispatcher.js _processQueueImpl)
// before the CT was spawned, so a miss here is a server-side bug.
const credentialPool = require('../credential_pool');

router.get('/tasks/:id/credentials', auth, (req, res) => {
  const slot = credentialPool.getByTaskId(req.task.id);
  if (!slot || !slot.credentials_json) {
    return res.status(500).json({
      error: 'no credential slot checked out for this task — dispatcher bug?',
    });
  }
  res.type('application/json; charset=utf-8').send(slot.credentials_json);
});

// Writeback is no longer a separate CT-initiated endpoint. Rotation
// capture happens in dispatcher.pullCredentials, which reads the CT's
// /home/worker/.claude/.credentials.json right before destroy and writes
// it back into the slot. 410 here so any older worker image that still
// POSTs gets a clear signal (rather than a silent 404).
router.post('/tasks/:id/credentials', auth, (req, res) => {
  res.status(410).json({
    error: 'credential writeback moved to CT destroy pullback; this endpoint is retired',
  });
});

// ── Agent backend auth files ─────────────────────────────────────────
// Backend-neutral replacement for /credentials. The response is a small
// manifest of files the worker should write before launching the CLI.
router.get('/tasks/:id/agent-auth', auth, (req, res) => {
  try {
    const manifest = agentBackends.authFilesForTask(req.task);
    res.json(manifest);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
