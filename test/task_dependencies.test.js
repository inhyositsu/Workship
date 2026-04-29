// Integration and unit tests for task dependency feature set.
//
// Includes:
// - migration file existence
// - admin API create payload with depends_on
// - status behavior for dependency completion/failure transitions
// - cycle/self guard via task_dependencies helper
// - status API and dependency UI projection
//
// Run: node --test test/task_dependencies.test.js

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');
const ejs = require('ejs');

const repoRoot = path.resolve(__dirname, '..');
const db = new Database(':memory:');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE mirrors (
    name TEXT PRIMARY KEY,
    github_url TEXT,
    local_path TEXT,
    default_branch TEXT,
    required_siblings_json TEXT NOT NULL DEFAULT '[]'
  );
  CREATE TABLE assets (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE);
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    user TEXT,
    title TEXT,
    role TEXT,
    repos_json TEXT NOT NULL,
    mounts_json TEXT NOT NULL,
    plan_md TEXT,
    status TEXT NOT NULL,
    token TEXT,
    token_expires_at INTEGER,
    draft_id TEXT,
    parent_task_id TEXT,
    mode TEXT,
    brief_md TEXT,
    planner_task_id TEXT,
    iteration INTEGER DEFAULT 1,
    created_at INTEGER,
    updated_at INTEGER,
    completed_at INTEGER,
    vm_id INTEGER,
    summary_md TEXT,
    findings_json TEXT,
    worker_backend TEXT,
    agent_backend_reported TEXT,
    agent_execution TEXT,
    agent_model TEXT,
    agent_effort TEXT,
    agent_runtime_reported_at INTEGER,
    reviewer_transcript_md TEXT,
    error TEXT
  );
  CREATE TABLE task_dependencies (
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    depends_on_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (task_id, depends_on_task_id),
    CHECK (task_id <> depends_on_task_id)
  );
  CREATE TABLE task_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    type TEXT NOT NULL,
    payload_json TEXT
  );
  CREATE TABLE task_prs (
    task_id TEXT NOT NULL,
    repo TEXT NOT NULL,
    feature_branch TEXT,
    commits INTEGER,
    pr_url TEXT,
    pr_state TEXT,
    merge_commit TEXT,
    merged_at INTEGER,
    PRIMARY KEY (task_id, repo),
    FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
  );
  CREATE TABLE task_iterations (
    task_id TEXT NOT NULL,
    iteration INTEGER NOT NULL,
    feedback_md TEXT,
    completed_at INTEGER,
    summary_md TEXT,
    findings_json TEXT,
    prs_json TEXT,
    reviewer_transcript_md TEXT,
    worker_transcript_md TEXT
  );
  CREATE TABLE task_revisions (
    task_id TEXT NOT NULL,
    iteration INTEGER NOT NULL,
    feedback_md TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (task_id, iteration)
  );
  CREATE TABLE drafts (
    id TEXT PRIMARY KEY,
    user TEXT,
    title TEXT,
    role TEXT,
    repos_json TEXT,
    mounts_json TEXT,
    plan_md TEXT,
    created_at INTEGER,
    updated_at INTEGER
  );
`);

const ADMIN_TOKEN = 'test-admin-token';
db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('admin_token', ADMIN_TOKEN);

function preload(modPath, exports) {
  require.cache[modPath] = {
    id: modPath,
    filename: modPath,
    loaded: true,
    exports,
    children: [],
    paths: [],
  };
}

preload(path.resolve(repoRoot, 'server', 'db.js'), {
  db,
  migrate: () => {},
  DB_PATH: ':memory:',
});
preload(path.resolve(repoRoot, 'server', 'dispatcher.js'), {
  processQueue: async () => {},
  transition: () => true,
  logEvent: () => {},
});
preload(path.resolve(repoRoot, 'server', 'pve.js'), { pct: async () => '', destroy: async () => {} });
preload(path.resolve(repoRoot, 'server', 'credential_pool.js'), {
  list: () => [],
  getById: () => null,
  getByTaskId: () => null,
  upsertSlot: () => {},
  markDead: () => {},
  checkin: () => {},
});
preload(path.resolve(repoRoot, 'server', 'settings.js'), {
  getSetting: (k, d) => {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(k);
    return row ? row.value : d;
  },
  setSetting: (k, v) => {
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(k, v);
  },
});

const taskDependencies = require('../server/task_dependencies');
const adminApi = require('../server/routes/admin_api');
const taskRoutes = require('../server/routes/tasks');
const taskViews = path.resolve(repoRoot, 'server', 'views');
const ui = require('../server/view_helpers/ui');

const express = require('express');
const app = express();
app.use(express.json());
app.use('/api/admin', adminApi);

let server;
let baseUrl;
test.before(() => new Promise((resolve, reject) => {
  server = app.listen(0, '127.0.0.1', (err) => {
    if (err) return reject(err);
    const { port } = server.address();
    baseUrl = `http://127.0.0.1:${port}`;
    resolve();
  });
}));

test.after(() => new Promise((resolve) => server.close(resolve)));

function httpReq(method, pathname, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(`${baseUrl}${pathname}`, {
      method,
      headers: {
        Authorization: `Bearer ${ADMIN_TOKEN}`,
        'Content-Type': 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
    }, (res) => {
      let out = '';
      res.on('data', (c) => out += c);
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(out); } catch {}
        resolve({ status: res.statusCode, body: parsed, raw: out });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function createTask({
  id = crypto.randomUUID(),
  status = 'done',
  title = 'task',
  plan_md = 'plan',
  reposJson = '[]',
  mountsJson = '[]',
  mode = 'implement',
  now = Math.floor(Date.now() / 1000),
} = {}) {
  db.prepare(`
    INSERT INTO tasks
      (id, user, title, role, repos_json, mounts_json, plan_md, status,
       token, token_expires_at, mode, created_at, updated_at)
    VALUES (?, 'workship', ?, 'role', ?, ?, ?, ?, 'token', ?, ?, ?, ?)
  `).run(
    id, title, reposJson, mountsJson, plan_md, status,
    now + 24 * 3600, mode, now, now,
  );
  return id;
}

test('migration file exists and defines dependency materialization fields', () => {
  const migrationPath = path.resolve(repoRoot, 'server', 'migrations', '023-task-dependency-materialization.sql');
  const sql = fs.readFileSync(migrationPath, 'utf8');
  assert.ok(fs.existsSync(migrationPath), 'migration path exists');
  assert.ok(sql.includes('ALTER TABLE task_prs ADD COLUMN merge_commit'), 'merge_commit column');
  assert.ok(sql.includes('ALTER TABLE task_prs ADD COLUMN merged_at'), 'merged_at column');
});

test('POST /api/admin/tasks accepts depends_on', async () => {
  const dep = createTask({ status: 'done', title: 'done dep' });
  const r = await httpReq('POST', '/api/admin/tasks', {
    title: 'child',
    plan_md: 'do it',
    depends_on: [dep],
  });
  assert.strictEqual(r.status, 201, r.raw);
  const row = db.prepare('SELECT status FROM tasks WHERE id = ?').get(r.body.task_id);
  assert.ok(row, 'task should exist');
  assert.strictEqual(row.status, 'queued');
});

test('POST /api/admin/tasks initial status logic', async () => {
  const depDone = createTask({ status: 'done', title: 'dep done' });
  const depRunning = createTask({ status: 'running', title: 'dep running' });

  const r1 = await httpReq('POST', '/api/admin/tasks', {
    title: 'all done deps',
    plan_md: 'plan',
    depends_on: [depDone],
  });
  const s1 = db.prepare('SELECT status FROM tasks WHERE id = ?').get(r1.body.task_id);
  assert.strictEqual(s1.status, 'queued');

  const r2 = await httpReq('POST', '/api/admin/tasks', {
    title: 'non-done deps',
    plan_md: 'plan',
    depends_on: [depRunning],
  });
  const s2 = db.prepare('SELECT status FROM tasks WHERE id = ?').get(r2.body.task_id);
  assert.strictEqual(s2.status, 'waiting-dependencies');
});

test('POST /api/admin/tasks with no depends starts in queued', async () => {
  const r = await httpReq('POST', '/api/admin/tasks', {
    title: 'no deps',
    plan_md: 'plan',
  });
  const row = db.prepare('SELECT status FROM tasks WHERE id = ?').get(r.body.task_id);
  assert.strictEqual(r.status, 201, r.raw);
  assert.strictEqual(row.status, 'queued');
});

test('task dependency status API returns dependencies and blocked_by', async () => {
  const done = createTask({ status: 'done', title: 'done dep' });
  const running = createTask({ status: 'running', title: 'running dep' });
  const r = await httpReq('POST', '/api/admin/tasks', {
    title: 'status api',
    plan_md: 'plan',
    depends_on: [done, running],
  });
  const statusR = await httpReq('GET', `/api/admin/tasks/${r.body.task_id}/status`);
  assert.strictEqual(statusR.status, 200);
  assert.strictEqual(statusR.body.dependencies.length, 2);
  assert.strictEqual(statusR.body.blocked_by.length, 1);
  assert.strictEqual(statusR.body.blocked_by[0].id, running);
});

test('dependency dependency-failed transition when blocker fails', () => {
  const blocker = createTask({ status: 'running', title: 'blocker' });
  const child = createTask({ status: 'waiting-dependencies', title: 'child to block' });
  taskDependencies.insertDependencies(child, [blocker]);

  db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run('failed', blocker);
  const changed = taskDependencies.failBlockedByTerminalDependency();
  assert.ok(changed.includes(child), 'child should move to dependency-failed');
  const row = db.prepare('SELECT status FROM tasks WHERE id = ?').get(child);
  assert.strictEqual(row.status, 'dependency-failed');
});

test('dependency queued transition when blockers become done', () => {
  const blocker = createTask({ status: 'running', title: 'release blocker' });
  const child = createTask({ status: 'waiting-dependencies', title: 'child to release' });
  taskDependencies.insertDependencies(child, [blocker]);

  db.prepare('UPDATE tasks SET status = ? WHERE id = ?').run('done', blocker);
  const changed = taskDependencies.unblockWaitingDependencies();
  assert.ok(changed.includes(child), 'child should move to queued');
  const row = db.prepare('SELECT status FROM tasks WHERE id = ?').get(child);
  assert.strictEqual(row.status, 'queued');
});

test('task_dependencies helper validates self and cycle', () => {
  const self = crypto.randomUUID();
  const selfResult = taskDependencies.validateDependencies(self, [self]);
  assert.strictEqual(selfResult.ok, false);
  assert.strictEqual(selfResult.error, 'self_dependency');

  const a = createTask({ status: 'done', title: 'a' });
  const b = createTask({ status: 'done', title: 'b' });
  taskDependencies.insertDependencies(b, [a]);
  const cycleResult = taskDependencies.validateDependencies(a, [b]);
  assert.strictEqual(cycleResult.ok, false);
  assert.strictEqual(cycleResult.error, 'dependency_cycle');
});

test('task list and detail views expose dependency sections', async () => {
  const statusLabel = {
    queued: '排隊中',
    'waiting-dependencies': '等待依賴',
    'dependency-failed': '相依失敗',
    done: '已完成',
  };
  const formatTime = (unix) => new Date(unix * 1000).toLocaleString('zh-TW', { hour12: false });
  const listHtml = await ejs.renderFile(path.resolve(taskViews, 'tasks/list.ejs'), {
    title: 'Tasks',
    rows: [{
      id: 'abc',
      mode: 'implement',
      title: 'child',
      role: 'role',
      status: 'waiting-dependencies',
      created_at: Math.floor(Date.now() / 1000),
    }],
    statusLabel,
    ui,
    formatTime,
  }, { filename: path.resolve(taskViews, 'tasks/list.ejs') });
  assert.ok(listHtml.includes('status-waiting-dependencies'));

  const detailHtml = await ejs.renderFile(path.resolve(taskViews, 'tasks/detail.ejs'), {
    title: 'detail',
    t: {
      id: 'child-id',
      mode: 'implement',
      status: 'dependency-failed',
      role: 'role',
      worker_backend: 'default',
      vm_id: null,
      iteration: 1,
      title: 'child detail',
      created_at: Math.floor(Date.now() / 1000),
    },
    prs: [],
    events: [],
    findings: [],
    iterations: [],
    hasLog: false,
    reviewer_html: null,
    plan_html: null,
    brief_html: null,
    plannerTask: null,
    implementerTasks: [],
    isPlanner: false,
    ptyTicket: null,
    patCacheSec: 0,
    dependencies: [{ id: 'dep-1', title: 'dep-1', status: 'failed' }],
    blocked_by: [{ id: 'dep-1', title: 'dep-1', status: 'failed' }],
    statusLabel,
    ui,
    formatTime,
  }, { filename: path.resolve(taskViews, 'tasks/detail.ejs') });
  assert.ok(detailHtml.includes('相依'));
  assert.ok(detailHtml.includes('相依失敗'));
});

test('GET /api/admin/tasks/:id/status returns failure classification for failed tasks', async () => {
  const taskId = createTask({
    status: 'failed',
    title: 'failed task for classification',
    plan_md: 'plan',
  });
  db.prepare('UPDATE tasks SET error = ? WHERE id = ?')
    .run('model_context_window_tokens=Some(123456) context_length_exceeded', taskId);

  const statusR = await httpReq('GET', `/api/admin/tasks/${taskId}/status`);
  assert.strictEqual(statusR.status, 200, statusR.raw);
  assert.strictEqual(statusR.body.failure.code, 'context-window-exceeded');
  assert.strictEqual(statusR.body.failure.label, 'Context window exceeded');
  assert.strictEqual(statusR.body.failure.matched, true);
  assert.strictEqual(statusR.body.failure.severity, 'High');
  assert.ok(statusR.body.failure.advice.includes('Split the task into smaller slices.'));
});

test('task detail view renders safely when failure is null', async () => {
  const detailHtml = await ejs.renderFile(path.resolve(taskViews, 'tasks/detail.ejs'), {
    title: 'detail',
    t: {
      id: 'child-id',
      mode: 'implement',
      status: 'failed',
      role: 'role',
      worker_backend: 'default',
      vm_id: null,
      iteration: 1,
      title: 'child detail',
      created_at: Math.floor(Date.now() / 1000),
      error: null,
    },
    failure: null,
    prs: [],
    events: [],
    findings: [],
    iterations: [],
    hasLog: false,
    reviewer_html: null,
    plan_html: null,
    brief_html: null,
    plannerTask: null,
    implementerTasks: [],
    isPlanner: false,
    ptyTicket: null,
    patCacheSec: 0,
    dependencies: [],
    blocked_by: [],
    statusLabel: {
      dependencyFailed: '相依失敗',
      dependencyFailedDetail: '被阻塞任務',
    },
    ui,
    formatTime: (unix) => new Date(unix * 1000).toLocaleString('zh-TW', { hour12: false }),
  }, { filename: path.resolve(taskViews, 'tasks/detail.ejs') });
  assert.ok(detailHtml.includes('child detail'));
  assert.ok(!detailHtml.includes('Failure classification'));
});

test('task history utilities normalize malformed findings and PR snapshots', async () => {
  const {
    parseJsonArray,
    normalizeHistoryFinding,
    normalizeHistoryPr,
    normalizeFindingEntries,
    normalizePrEntries,
  } = taskRoutes._historyUtils;
  assert.deepStrictEqual(parseJsonArray('{not valid json'), []);
  assert.deepStrictEqual(normalizeFindingEntries('{not valid json'), []);
  assert.deepStrictEqual(normalizePrEntries('{not valid json'), []);

  const rawEntries = parseJsonArray('[null,"bad",123,{}]');
  const findings = rawEntries.map(normalizeHistoryFinding);
  const prs = rawEntries.map(normalizeHistoryPr);
  const currentFindings = normalizeFindingEntries('[null,"bad",123,{}]');

  assert.strictEqual(findings[0].body, 'null');
  assert.strictEqual(findings[1].body, 'bad');
  assert.strictEqual(findings[2].body, '123');
  assert.strictEqual(prs[0].repo, 'null');
  assert.strictEqual(prs[1].repo, 'bad');
  assert.strictEqual(prs[2].repo, '123');
  assert.strictEqual(currentFindings[0].body, 'null');
  assert.strictEqual(currentFindings[1].body, 'bad');
  assert.strictEqual(currentFindings[2].body, '123');

  const html = await ejs.renderFile(path.resolve(taskViews, 'tasks/detail.ejs'), {
    title: 'detail',
    t: {
      id: 'history-id',
      mode: 'implement',
      status: 'waiting-review',
      role: 'role',
      worker_backend: 'default',
      vm_id: null,
      iteration: 2,
      title: 'history detail',
      created_at: Math.floor(Date.now() / 1000),
    },
    prs: [],
    events: [],
    findings: currentFindings,
    revisions: [{
      iteration: 2,
      feedback_md: 'Revise feedback body',
      feedback_html: '<p>Revise feedback body</p>',
      created_at: Math.floor(Date.now() / 1000),
    }],
    iterations: [{
      iteration: 2,
      feedback_md: 'Feedback',
      summary_md: 'Summary',
      findings,
      reviewer_transcript_md: 'Reviewer transcript',
      worker_transcript_md: 'Worker transcript',
      prs,
      feedback_present: true,
      worker_present: true,
      reviewer_present: true,
      findings_present: true,
      prs_present: true,
      worker_label: 'Worker',
      summary_label: '摘要',
      completed_at: Math.floor(Date.now() / 1000),
      tiers: [
        { id: 'feedback', label: 'Feedback', html: '<p>Feedback</p>', present: true },
        { id: 'worker', label: 'Worker', html: '<p>Worker transcript</p>', present: true },
        { id: 'reviewer', label: 'Reviewer', html: '<p>Reviewer transcript</p>', present: true },
        { id: 'findings', label: 'Findings', findings, present: true },
        { id: 'branches', label: 'Branches / PR', prs, present: true },
      ],
    }],
    hasLog: false,
    reviewer_html: null,
    plan_html: null,
    brief_html: null,
    plannerTask: null,
    implementerTasks: [],
    isPlanner: false,
    ptyTicket: null,
    patCacheSec: 0,
    dependencies: [],
    blocked_by: [],
    statusLabel: {
      dependencyFailed: '相依失敗',
      dependencyFailedDetail: '被阻塞任務',
    },
    ui,
    formatTime: (unix) => new Date(unix * 1000).toLocaleString('zh-TW', { hour12: false }),
  }, { filename: path.resolve(taskViews, 'tasks/detail.ejs') });
  assert.match(html, /legacy data/);
  assert.match(html, /Revise requests/);
  assert.match(html, /Revise feedback body/);
  assert.match(html, /Reviewer transcript/);
  assert.match(html, /history detail/);
});
