const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');
const { mkdtempSync } = require('node:fs');
const { execFileSync: execGit } = require('node:child_process');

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
`);
db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('admin_token', 'test-admin-token');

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
  transition: (taskId, from, to, error = null) => {
    const result = db.prepare('UPDATE tasks SET status = ?, error = ? WHERE id = ? AND status = ?')
      .run(to, error, taskId, from);
    return result.changes > 0;
  },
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
const gitMaterialization = require('../server/git_materialization');
const adminApi = require('../server/routes/admin_api');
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
        Authorization: 'Bearer test-admin-token',
        'Content-Type': 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
    }, (res) => {
      let out = '';
      res.on('data', (chunk) => out += chunk);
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
  repos_json,
  reposJson = '[]',
  mounts_json,
  mountsJson = '[]',
  mode = 'implement',
  now = Math.floor(Date.now() / 1000),
} = {}) {
  const resolvedReposJson = repos_json ?? reposJson;
  const resolvedMountsJson = mounts_json ?? mountsJson;
  db.prepare(`
    INSERT INTO tasks
      (id, user, title, role, repos_json, mounts_json, plan_md, status,
       token, token_expires_at, mode, created_at, updated_at)
    VALUES (?, 'workship', ?, 'role', ?, ?, ?, ?, 'token', ?, ?, ?, ?)
  `).run(
    id, title, resolvedReposJson, resolvedMountsJson, plan_md, status,
    now + 24 * 3600, mode, now, now,
  );
  return id;
}

function createMirrorWithHistory() {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'tws-mat-'));
  const work = path.join(tmp, 'work');
  const mirror = path.join(tmp, 'mirror.git');
  fs.mkdirSync(work, { recursive: true });
  execGit('git', ['init'], { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  execGit('git', ['config', 'user.name', 'Test User'], { cwd: work });
  execGit('git', ['config', 'user.email', 'test@example.com'], { cwd: work });
  execGit('git', ['checkout', '-B', 'main'], { cwd: work });

  fs.writeFileSync(path.join(work, 'a.txt'), 'one');
  execGit('git', ['add', 'a.txt'], { cwd: work });
  execGit('git', ['commit', '-m', 'base'], { cwd: work });
  const baseCommit = execGit('git', ['rev-parse', 'HEAD'], { cwd: work }).toString().trim();

  fs.writeFileSync(path.join(work, 'b.txt'), 'two');
  execGit('git', ['add', 'b.txt'], { cwd: work });
  execGit('git', ['commit', '-m', 'second'], { cwd: work });
  const secondCommit = execGit('git', ['rev-parse', 'HEAD'], { cwd: work }).toString().trim();

  execGit('git', ['checkout', '-b', 'feature'], { cwd: work });
  fs.writeFileSync(path.join(work, 'feature.txt'), 'feature');
  execGit('git', ['add', 'feature.txt'], { cwd: work });
  execGit('git', ['commit', '-m', 'feature'], { cwd: work });
  const featureCommit = execGit('git', ['rev-parse', 'HEAD'], { cwd: work }).toString().trim();
  execGit('git', ['checkout', 'main'], { cwd: work });

  execGit('git', ['clone', '--bare', '.', mirror], { cwd: work });
  return { mirror, baseCommit, secondCommit, featureCommit };
}

test('dependency not done blocks with waiting-task-done', () => {
  const dep = createTask({ status: 'running', title: 'running dep' });
  const child = createTask({ status: 'waiting-dependencies', title: 'child', repos_json: '[\"repo\"]' });
  taskDependencies.insertDependencies(child, [dep]);
  const deps = taskDependencies.dependencyStatus(child);
  assert.strictEqual(deps[0].reason, 'waiting-task-done');
  assert.strictEqual(deps[0].status, 'running');
});

test('dependency done without merge commit blocks with missing-merge-commit', () => {
  const dep = createTask({ status: 'done', title: 'merged dep', repos_json: '[\"repo-a\"]' });
  const child = createTask({
    status: 'waiting-dependencies',
    title: 'child',
    repos_json: '[{\"name\":\"repo-a\"}]',
  });
  db.prepare('INSERT INTO mirrors (name, local_path, default_branch) VALUES (?, ?, ?)').run('repo-a', '/tmp/nonexistent', 'main');
  db.prepare('INSERT INTO task_prs (task_id, repo, feature_branch, commits, pr_url, pr_state, merge_commit, merged_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(dep, 'repo-a', 'task-branch', 1, null, 'pushed', null, null);
  taskDependencies.insertDependencies(child, [dep]);
  const deps = taskDependencies.dependencyStatus(child);
  assert.strictEqual(deps[0].reason, 'missing-merge-commit');
  assert.strictEqual(deps[0].repos[0].materialized, false);
});

test('dependency done merge commit not on mirror main blocks with waiting-mirror-sync', () => {
  const { mirror, secondCommit, featureCommit } = createMirrorWithHistory();
  const dep = createTask({ status: 'done', title: 'done dep', repos_json: '[{\"name\":\"repo-b\"}]' });
  const child = createTask({
    status: 'waiting-dependencies',
    title: 'child',
    repos_json: '[{\"name\":\"repo-b\"}]',
  });
  db.prepare('INSERT INTO mirrors (name, local_path, default_branch) VALUES (?, ?, ?)').run('repo-b', mirror, 'main');
  db.prepare('INSERT INTO task_prs (task_id, repo, feature_branch, commits, pr_url, pr_state, merge_commit, merged_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(dep, 'repo-b', 'task-branch', 1, null, 'pushed', featureCommit, 1);
  taskDependencies.insertDependencies(child, [dep]);
  const deps = taskDependencies.dependencyStatus(child);
  assert.strictEqual(deps[0].repos[0].reason, 'waiting-mirror-sync');
});

test('dependency done and materialized unblocks waiting task', () => {
  const { mirror, secondCommit } = createMirrorWithHistory();
  const dep = createTask({ status: 'done', title: 'materialized dep', repos_json: '[{\"name\":\"repo-c\"}]' });
  const child = createTask({
    status: 'waiting-dependencies',
    title: 'child',
    repos_json: '[{\"name\":\"repo-c\"}]',
  });
  db.prepare('INSERT INTO mirrors (name, local_path, default_branch) VALUES (?, ?, ?)').run('repo-c', mirror, 'main');
  db.prepare('INSERT INTO task_prs (task_id, repo, feature_branch, commits, pr_url, pr_state, merge_commit, merged_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(dep, 'repo-c', 'task-branch', 1, null, 'pushed', secondCommit, 1);
  taskDependencies.insertDependencies(child, [dep]);
  const changed = taskDependencies.unblockWaitingDependencies();
  assert.deepStrictEqual(changed.includes(child), true);
  const row = db.prepare('SELECT status FROM tasks WHERE id = ?').get(child);
  assert.strictEqual(row.status, 'queued');
});

test('terminal failed dependency drives dependency-failed', () => {
  const blocker = createTask({ status: 'failed', title: 'blocked' });
  const child = createTask({ status: 'waiting-dependencies', title: 'child blocked' });
  taskDependencies.insertDependencies(child, [blocker]);
  const changed = taskDependencies.failBlockedByTerminalDependency();
  assert.ok(changed.includes(child));
  const row = db.prepare('SELECT status FROM tasks WHERE id = ?').get(child);
  assert.strictEqual(row.status, 'dependency-failed');
});

test('mark-done accepts merge commit payload per repo', async () => {
  const taskId = createTask({
    status: 'waiting-review',
    title: 'mark-done',
    repos_json: '[{\"name\":\"repo-d\"}]',
  });
  db.prepare('INSERT INTO task_prs (task_id, repo, feature_branch, commits, pr_url, pr_state) VALUES (?, ?, ?, ?, ?, ?)')
    .run(taskId, 'repo-d', 'task-branch', 1, null, 'published');

  const r = await httpReq('POST', `/api/admin/tasks/${taskId}/mark-done`, {
    prs: [{ repo: 'repo-d', merge_commit: 'abc123', merged_at: 1777000000 }],
  });
  assert.strictEqual(r.status, 200, r.raw);
  const row = db.prepare('SELECT merge_commit, merged_at FROM task_prs WHERE task_id = ? AND repo = ?')
    .get(taskId, 'repo-d');
  assert.strictEqual(row.merge_commit, 'abc123');
  assert.strictEqual(row.merged_at, 1777000000);
});

test('local-merge merges Workship Git Repo branch and marks task done', async () => {
  const { mirror, featureCommit } = createMirrorWithHistory();
  const taskId = createTask({
    status: 'waiting-to-publish',
    title: 'local merge',
    repos_json: '[{\"name\":\"repo-local\"}]',
  });
  db.prepare('INSERT INTO mirrors (name, local_path, default_branch) VALUES (?, ?, ?)')
    .run('repo-local', mirror, 'main');
  db.prepare('INSERT INTO task_prs (task_id, repo, feature_branch, commits, pr_url, pr_state) VALUES (?, ?, ?, ?, ?, ?)')
    .run(taskId, 'repo-local', 'feature', 1, null, 'pushed');

  const r = await httpReq('POST', `/api/admin/tasks/${taskId}/local-merge`, {
    repo: 'repo-local',
  });

  assert.strictEqual(r.status, 200, r.raw);
  assert.strictEqual(r.body.new_status, 'done');
  assert.strictEqual(r.body.results[0].repo, 'repo-local');
  assert.ok(r.body.results[0].merge_commit);
  const taskRow = db.prepare('SELECT status FROM tasks WHERE id = ?').get(taskId);
  assert.strictEqual(taskRow.status, 'done');
  const prRow = db.prepare('SELECT pr_state, merge_commit, merged_at FROM task_prs WHERE task_id = ? AND repo = ?')
    .get(taskId, 'repo-local');
  assert.strictEqual(prRow.pr_state, 'merged');
  assert.strictEqual(prRow.merge_commit, r.body.results[0].merge_commit);
  assert.ok(prRow.merged_at > 0);
  const materialized = gitMaterialization.isAncestor({
    mirrorPath: mirror,
    defaultBranch: 'main',
    commit: featureCommit,
  });
  assert.strictEqual(materialized.materialized, true);
});

test('status API returns dependency materialization details', async () => {
  const dep = createTask({ status: 'done', title: 'for status', repos_json: '[{\"name\":\"repo-e\"}]' });
  const child = createTask({
    status: 'waiting-dependencies',
    title: 'child status',
    repos_json: '[{\"name\":\"repo-e\"}]',
  });
  db.prepare('INSERT INTO task_prs (task_id, repo, feature_branch, commits, pr_url, pr_state, merge_commit, merged_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(dep, 'repo-e', 'task-branch', 1, null, 'pushed', null, null);
  taskDependencies.insertDependencies(child, [dep]);
  const statusR = await httpReq('GET', `/api/admin/tasks/${child}/status`);
  assert.strictEqual(statusR.status, 200);
  assert.ok(Array.isArray(statusR.body.blocked_by), 'blocked_by list');
  assert.ok(Array.isArray(statusR.body.prs), 'prs list');
  const depRow = statusR.body.blocked_by[0];
  assert.strictEqual(depRow.reason, 'missing-merge-commit');
  assert.strictEqual(depRow.repos[0].repo, 'repo-e');
  assert.strictEqual(depRow.repos[0].materialized, false);
  assert.ok('mirror_head' in depRow.repos[0]);
});

test('status API returns PR merge metadata', async () => {
  const taskId = createTask({
    status: 'done',
    title: 'merged status',
    repos_json: '[{\"name\":\"repo-status\"}]',
  });
  db.prepare('INSERT INTO mirrors (name, local_path, default_branch) VALUES (?, ?, ?)')
    .run('repo-status', '/tmp/nonexistent-status', 'main');
  db.prepare('INSERT INTO task_prs (task_id, repo, feature_branch, commits, pr_url, pr_state, merge_commit, merged_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(taskId, 'repo-status', 'task-status', 1, null, 'merged', 'merge-sha-status', 1777000999);

  const statusR = await httpReq('GET', `/api/admin/tasks/${taskId}/status`);
  assert.strictEqual(statusR.status, 200, statusR.raw);
  assert.strictEqual(statusR.body.prs[0].merge_commit, 'merge-sha-status');
  assert.strictEqual(statusR.body.prs[0].merged_at, 1777000999);
});

test('initial no-dependency status remains queued', () => {
  const id = createTask({
    status: 'queued',
    title: 'alone',
    repos_json: '[{\"name\":\"repo-f\"}]',
  });
  const s = taskDependencies.initialStatusForDependencies([], []);
  assert.strictEqual(s, 'queued');
  assert.ok(id);
});

test('git_materialization helper reports ancestor and non-ancestor', () => {
  const { mirror, baseCommit, featureCommit } = createMirrorWithHistory();
  const head = gitMaterialization.getMirrorHead({
    mirrorPath: mirror,
    defaultBranch: 'main',
  });
  assert.ok(typeof head === 'string' && head.length > 0);
  const good = gitMaterialization.isAncestor({
    mirrorPath: mirror,
    defaultBranch: 'main',
    commit: baseCommit,
  });
  const bad = gitMaterialization.isAncestor({
    mirrorPath: mirror,
    defaultBranch: 'main',
    commit: featureCommit,
  });
  assert.ok(good.materialized);
  assert.strictEqual(bad.materialized, false);
  assert.strictEqual(bad.reason, 'not_ancestor');
});
