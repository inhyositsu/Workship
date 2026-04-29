// Focused tests for task agent runtime metadata reporting.
// Covers:
// - worker callback success + terminal 409
// - admin status response shape
// - task list/detail render fallback vs reported metadata

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');
const express = require('express');
const ejs = require('ejs');

const repoRoot = path.resolve(__dirname, '..');
const dbPath = path.resolve(repoRoot, 'server', 'db.js');
const apiPath = path.resolve(repoRoot, 'server', 'routes', 'api.js');
const adminApiPath = path.resolve(repoRoot, 'server', 'routes', 'admin_api.js');
const dispatcherPath = path.resolve(repoRoot, 'server', 'dispatcher.js');
const settingsPath = path.resolve(repoRoot, 'server', 'settings.js');
const workerRuntimesPath = path.resolve(repoRoot, 'server', 'worker_runtimes', 'index.js');
const credentialPoolPath = path.resolve(repoRoot, 'server', 'credential_pool.js');
const codexCredentialPoolPath = path.resolve(repoRoot, 'server', 'codex_credential_pool.js');
const agentBackendsPath = path.resolve(repoRoot, 'server', 'agent_backends', 'index.js');
const taskPayloadPath = path.resolve(repoRoot, 'server', 'task_payload.js');
const taskDeletePath = path.resolve(repoRoot, 'server', 'task_delete.js');
const pipelineProjectPath = path.resolve(repoRoot, 'server', 'pipeline_project.js');
const siblingCheckPath = path.resolve(repoRoot, 'server', 'sibling_check.js');
const taskDependenciesPath = path.resolve(repoRoot, 'server', 'task_dependencies.js');
const taskFailureClassifierPath = path.resolve(repoRoot, 'server', 'task_failure_classifier.js');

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
    reviewer_transcript_md TEXT,
    error TEXT,
    agent_backend_reported TEXT,
    agent_execution TEXT,
    agent_model TEXT,
    agent_effort TEXT,
    agent_runtime_reported_at INTEGER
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
    PRIMARY KEY (task_id, repo)
  );
  CREATE TABLE task_dependencies (
    task_id TEXT NOT NULL,
    depends_on_task_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (task_id, depends_on_task_id)
  );
`);

const ADMIN_TOKEN = 'admin-token';
db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('admin_token', ADMIN_TOKEN);

function preload(modulePath, exportsObj) {
  require.cache[modulePath] = {
    id: modulePath,
    filename: modulePath,
    loaded: true,
    exports: exportsObj,
    children: [],
    paths: [],
  };
}

const dispatcherEvents = [];
preload(dbPath, { db, migrate: () => {}, DB_PATH: ':memory:' });
preload(dispatcherPath, {
  processQueue: async () => {},
  transition: () => true,
  logEvent: (...args) => dispatcherEvents.push(args),
});
preload(settingsPath, require(settingsPath));
preload(workerRuntimesPath, {
  listRuntimes: () => [],
  selectedRuntimeId: () => 'pve',
  selectedRuntime: () => ({ id: 'pve' }),
  capabilities: () => ({}),
  supportsLiveAgent: () => false,
  exec: async (_runtimeId, argv) => {
    if (argv[0] === 'test' && argv[1] === '-f') {
      if (argv[2] === '/tmp/workship-worker-done.json') return '';
      throw new Error('test -f failed');
    }
    if (argv[0] === 'head' && argv[1] === '-c' && argv[3] === '/tmp/workship-worker-done.json') {
      return '{"status":"done","summary":"ok","verification":["checked"]}';
    }
    throw new Error(`unexpected runtime exec: ${argv.join(' ')}`);
  },
});
preload(credentialPoolPath, {
  list: () => [],
  getById: () => null,
  getByTaskId: () => null,
  upsertSlot: () => {},
  markDead: () => {},
  checkin: () => {},
});
preload(codexCredentialPoolPath, {
  list: () => [],
  getById: () => null,
  getByTaskId: () => null,
  upsertSlot: () => {},
  markDead: () => {},
  checkin: () => {},
});
preload(agentBackendsPath, {
  runtimeForTask: (task) => ({
    backend: task.worker_backend || 'codex-interactive',
    label: 'Codex Interactive',
    execution: 'agent-exec-pipeline',
    model: 'gpt-5.4',
    effort: 'medium',
  }),
  authFilesForTask: () => ({ backend: 'codex', files: [] }),
  listBackends: () => [],
});
preload(taskPayloadPath, {
  buildWorkerMirrorUrl: () => '',
  buildGitRewritesFromMirrorUrls: () => [],
});
preload(taskDeletePath, { deleteTaskRecord: () => {} });
preload(pipelineProjectPath, {});
preload(siblingCheckPath, {
  checkRequiredSiblings: () => ({ ok: true }),
  buildMissingResponseBody: () => ({ error: 'missing_sibling_repos' }),
});
preload(taskDependenciesPath, {
  normalizeDependencyIds: () => [],
  initialStatusForDependencies: () => 'queued',
  insertDependencies: () => ({ ok: true }),
  validateDependencies: () => ({ ok: true }),
  dependencyStatus: () => [],
  isDependencyBlocked: () => false,
});
preload(taskFailureClassifierPath, {
  classifyFailure: (error) => ({ code: 'generic', label: 'Generic', matched: false, severity: 'Low', advice: error }),
});

const api = require('../server/routes/api');
const adminApi = require('../server/routes/admin_api');
const ui = require('../server/view_helpers/ui');
const detailView = path.resolve(repoRoot, 'server', 'views', 'tasks', 'detail.ejs');
const listView = path.resolve(repoRoot, 'server', 'views', 'tasks', 'list.ejs');

function createTask({
  status = 'running',
  title = 'task',
  token = 'task-token',
  worker_backend = 'codex-interactive',
  vm_id = null,
  agent_backend_reported = null,
  agent_execution = null,
  agent_model = null,
  agent_effort = null,
  agent_runtime_reported_at = null,
} = {}) {
  const id = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  db.prepare(`
    INSERT INTO tasks
      (id, user, title, role, repos_json, mounts_json, plan_md, status,
       token, token_expires_at, mode, created_at, updated_at, worker_backend,
       vm_id, agent_backend_reported, agent_execution, agent_model, agent_effort,
       agent_runtime_reported_at)
    VALUES (?, 'workship', ?, 'role', '[]', '[]', 'plan', ?, ?, ?, 'implement', ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    title,
    status,
    token,
    now + 3600,
    now,
    now,
    worker_backend,
    vm_id,
    agent_backend_reported,
    agent_execution,
    agent_model,
    agent_effort,
    agent_runtime_reported_at,
  );
  return { id, token, now };
}

function httpReq(baseUrl, method, pathname, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(`${baseUrl}${pathname}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, (res) => {
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, raw, body: parsed });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('worker callback stores runtime metadata and logs event', async () => {
  const task = createTask({ status: 'running' });
  const app = express();
  app.use('/api', api);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const r = await httpReq(baseUrl, 'POST', `/api/tasks/${task.id}/agent-runtime`, {
    backend: 'codex-interactive',
    label: 'Codex Interactive',
    execution: 'agent-exec-pipeline',
    model: 'gpt-5.4',
    effort: 'medium',
    phase: 'bootstrap',
  }, {
    Authorization: `Bearer ${task.token}`,
  });

  await new Promise((resolve) => server.close(resolve));

  assert.strictEqual(r.status, 200, r.raw);
  assert.ok(Number.isInteger(r.body.reported_at), r.raw);
  const row = db.prepare(`
    SELECT agent_backend_reported, agent_execution, agent_model, agent_effort,
           agent_runtime_reported_at
    FROM tasks WHERE id = ?
  `).get(task.id);
  assert.strictEqual(row.agent_backend_reported, 'codex-interactive');
  assert.strictEqual(row.agent_execution, 'agent-exec-pipeline');
  assert.strictEqual(row.agent_model, 'gpt-5.4');
  assert.strictEqual(row.agent_effort, 'medium');
  assert.strictEqual(row.agent_runtime_reported_at, r.body.reported_at);
  assert.deepStrictEqual(dispatcherEvents.at(-1), [task.id, 'agent-runtime', {
    backend: 'codex-interactive',
    execution: 'agent-exec-pipeline',
    model: 'gpt-5.4',
    effort: 'medium',
    phase: 'bootstrap',
  }]);
});

test('worker callback rejects terminal tasks with 409', async () => {
  const task = createTask({ status: 'done' });
  const app = express();
  app.use('/api', api);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const r = await httpReq(baseUrl, 'POST', `/api/tasks/${task.id}/agent-runtime`, {
    backend: 'codex-interactive',
  }, {
    Authorization: `Bearer ${task.token}`,
  });

  await new Promise((resolve) => server.close(resolve));

  assert.strictEqual(r.status, 409, r.raw);
  assert.match(r.raw, /task is terminal/);
});

test('admin status includes agent_runtime metadata', async () => {
  const task = createTask({
    status: 'running',
    worker_backend: 'codex-interactive',
    agent_backend_reported: 'codex-interactive',
    agent_execution: 'agent-exec-pipeline',
    agent_model: 'gpt-5.4',
    agent_effort: 'medium',
    agent_runtime_reported_at: 1770000000,
  });
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminApi);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const r = await httpReq(baseUrl, 'GET', `/api/admin/tasks/${task.id}/status`, null, {
    Authorization: `Bearer ${ADMIN_TOKEN}`,
  });

  await new Promise((resolve) => server.close(resolve));

  assert.strictEqual(r.status, 200, r.raw);
  assert.strictEqual(r.body.worker_backend, 'codex-interactive');
  assert.deepStrictEqual(r.body.agent_runtime, {
    backend: 'codex-interactive',
    execution: 'agent-exec-pipeline',
    model: 'gpt-5.4',
    effort: 'medium',
    reported_at: 1770000000,
  });
});

test('admin ct-file reads bounded active CT file', async () => {
  const task = createTask({
    status: 'coding',
    vm_id: 105,
  });
  const app = express();
  app.use(express.json());
  app.use('/api/admin', adminApi);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const r = await httpReq(
    baseUrl,
    'GET',
    `/api/admin/tasks/${task.id}/ct-file?path=%2Ftmp%2Fworkship-worker-done.json&max_bytes=128`,
    null,
    { Authorization: `Bearer ${ADMIN_TOKEN}` },
  );

  await new Promise((resolve) => server.close(resolve));

  assert.strictEqual(r.status, 200, r.raw);
  assert.strictEqual(r.raw, '{"status":"done","summary":"ok","verification":["checked"]}');
  assert.strictEqual(r.body.status, 'done');
});

test('task list and detail views render runtime fallback and metadata', async () => {
  const detailHtml = await ejs.renderFile(detailView, {
    title: 'task detail',
    ui,
    t: {
      id: 'task-1',
      title: 'runtime task',
      status: 'running',
      mode: 'implement',
      role: 'role',
      worker_backend: 'codex-interactive',
      vm_id: 101,
      iteration: 1,
      created_at: 1770000000,
      updated_at: 1770000100,
      agent_backend_reported: 'codex-interactive',
      agent_execution: 'agent-exec-pipeline',
      agent_model: 'gpt-5.4',
      agent_effort: 'medium',
      agent_runtime_reported_at: 1770000200,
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
    dependencies: [],
    blocked_by: [],
    formatTime: (unix) => new Date(unix * 1000).toLocaleString('zh-TW', { hour12: false }),
  }, { filename: detailView });

  const listHtml = await ejs.renderFile(listView, {
    title: 'Tasks',
    ui,
    rows: [{
      id: 'task-1',
      title: 'runtime task',
      status: 'running',
      mode: 'implement',
      role: 'role',
      worker_backend: 'codex-interactive',
      created_at: 1770000000,
      agent_runtime_reported_at: null,
    }, {
      id: 'task-2',
      title: 'reported task',
      status: 'running',
      mode: 'implement',
      role: 'role',
      worker_backend: 'codex-interactive',
      created_at: 1770000100,
      agent_backend_reported: 'codex-interactive',
      agent_execution: 'agent-exec-pipeline',
      agent_model: 'gpt-5.4',
      agent_effort: 'medium',
      agent_runtime_reported_at: 1770000200,
    }],
    formatTime: (unix) => new Date(unix * 1000).toLocaleString('zh-TW', { hour12: false }),
  }, { filename: listView });

  assert.match(detailHtml, /gpt-5\.4/);
  assert.match(detailHtml, /medium/);
  assert.match(listHtml, /codex-interactive/);
  assert.match(listHtml, /gpt-5\.4/);
  assert.match(listHtml, /medium/);
  assert.doesNotMatch(listHtml, /等待 runtime/);
});
