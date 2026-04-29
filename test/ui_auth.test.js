// Workship browser UI auth integration tests.
//
// Run: node --test test/ui_auth.test.js

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const express = require('express');
const Database = require('better-sqlite3');

const ROOT = path.resolve(__dirname, '..');
const DB_MODULE_PATH = path.join(ROOT, 'server', 'db.js');
const SETTINGS_PATH = path.join(ROOT, 'server', 'settings.js');
const DISPATCHER_PATH = path.join(ROOT, 'server', 'dispatcher.js');
const PVE_PATH = path.join(ROOT, 'server', 'pve.js');
const CREDPOOL_PATH = path.join(ROOT, 'server', 'credential_pool.js');
const CODEX_CREDPOOL_PATH = path.join(ROOT, 'server', 'codex_credential_pool.js');
const AGENT_BACKENDS_PATH = path.join(ROOT, 'server', 'agent_backends', 'index.js');
const WORKER_RUNTIMES_PATH = path.join(ROOT, 'server', 'worker_runtimes', 'index.js');

const db = new Database(':memory:');
db.pragma('foreign_keys = ON');
db.exec(`
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE mirrors (
    name TEXT PRIMARY KEY,
    github_url TEXT,
    local_path TEXT,
    default_branch TEXT,
    last_fetched_at INTEGER,
    required_siblings_json TEXT NOT NULL DEFAULT '[]'
  );
  CREATE TABLE assets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE,
    host_path TEXT,
    size_bytes INTEGER,
    last_synced_at INTEGER
  );
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    user TEXT, title TEXT, role TEXT,
    repos_json TEXT, mounts_json TEXT, plan_md TEXT, status TEXT,
    token TEXT, token_expires_at INTEGER,
    draft_id TEXT, parent_task_id TEXT, mode TEXT, brief_md TEXT,
    planner_task_id TEXT, iteration INTEGER DEFAULT 1,
    created_at INTEGER, updated_at INTEGER, completed_at INTEGER,
    vm_id INTEGER, summary_md TEXT, findings_json TEXT,
    reviewer_transcript_md TEXT, error TEXT
  );
`);
db.exec(fs.readFileSync(path.join(ROOT, 'server', 'migrations', '027-project-pipeline-management.sql'), 'utf8'));
db.exec(fs.readFileSync(path.join(ROOT, 'server', 'migrations', '028-ui-auth.sql'), 'utf8'));
db.exec(fs.readFileSync(path.join(ROOT, 'server', 'migrations', '029-ui-totp.sql'), 'utf8'));
db.exec(fs.readFileSync(path.join(ROOT, 'server', 'migrations', '032-credential-enrollment-sessions.sql'), 'utf8'));
db.prepare("INSERT INTO settings (key, value) VALUES ('admin_token', 'test-admin-token')").run();
db.prepare(`
  INSERT INTO tasks
    (id, user, title, role, repos_json, mounts_json, plan_md, status, token, token_expires_at, mode, created_at, updated_at)
  VALUES ('task-auth-1', 'test', 'Worker Task', '', '[]', '[]', 'plan', 'running', 'task-token-1', ?, 'implement', ?, ?)
`).run(Math.floor(Date.now() / 1000) + 3600, Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000));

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

preload(DB_MODULE_PATH, { db, migrate: () => {}, DB_PATH: ':memory:' });
preload(SETTINGS_PATH, {
  getSetting: (k, d) => {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(k);
    return row ? row.value : d;
  },
  setSetting: (k, v) => {
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(k, v);
  },
});
preload(DISPATCHER_PATH, {
  processQueue: async () => {},
  transition: () => true,
  logEvent: () => {},
});
preload(PVE_PATH, { pct: async () => '', destroy: async () => {} });
preload(CREDPOOL_PATH, {
  list: () => [],
  getById: () => null,
  getByTaskId: () => null,
  parseAndValidate: (raw) => JSON.parse(raw),
  upsertSlot: () => {},
  markDead: () => {},
  checkin: () => {},
});
preload(CODEX_CREDPOOL_PATH, {
  list: () => [],
  getById: () => null,
  getByTaskId: () => null,
  parseAndValidate: (raw) => JSON.parse(raw),
  upsertSlot: () => {},
  markDead: () => {},
  checkin: () => {},
});
preload(WORKER_RUNTIMES_PATH, {
  selectedRuntimeId: () => 'docker',
  selectedRuntime: () => ({ id: 'docker' }),
  capabilities: () => ({ supportsPty: true, supportsCredentialEnrollment: true }),
  spawnCredentialEnrollment: async () => 'docker:enroll',
  readFile: async () => '',
  destroy: async () => {},
});
preload(AGENT_BACKENDS_PATH, {
  listBackends: () => [],
  getBackend: () => null,
});

const uiAuth = require('../server/ui_auth');
const authRoute = require('../server/routes/auth');
const projectsRoute = require('../server/routes/projects');
const adminApiRoute = require('../server/routes/admin_api');
const workerApiRoute = require('../server/routes/api');
const credentialEnrollmentsRoute = require('../server/routes/credential_enrollments');

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(ROOT, 'server', 'views'));
app.locals.formatTime = (unix) => new Date(unix * 1000).toISOString();
app.locals.statusLabel = {};
app.locals.icon = require('../server/view_helpers/icon');
app.locals.ui = require('../server/view_helpers/ui');
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use('/', authRoute);
app.use('/api/admin', adminApiRoute);
app.use('/api', workerApiRoute);
app.use(uiAuth.requireUiAuth);
app.use(uiAuth.csrfProtection);
app.use('/projects', projectsRoute);
app.use('/credential-enrollments', credentialEnrollmentsRoute);
app.post('/mutate', (req, res) => {
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('mutated', '1')").run();
  res.status(204).end();
});
app.get('/tasks', (req, res) => res.status(200).send('tasks rendered'));

let server;
let baseUrl;

test.before(() => new Promise((resolve) => {
  server = app.listen(0, '127.0.0.1', () => {
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    resolve();
  });
}));

test.after(() => new Promise((resolve) => server.close(resolve)));

function request(method, pathname, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body instanceof URLSearchParams
      ? body.toString()
      : body
        ? JSON.stringify(body)
        : null;
    const req = http.request(`${baseUrl}${pathname}`, {
      method,
      headers: {
        ...(payload ? {
          'Content-Type': body instanceof URLSearchParams ? 'application/x-www-form-urlencoded' : 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        } : {}),
        ...headers,
      },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => text += chunk);
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: text,
      }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function form(values) {
  return new URLSearchParams(values);
}

function cookieFrom(res) {
  return (res.headers['set-cookie'] || []).map((v) => v.split(';')[0]).join('; ');
}

function csrfFrom(html) {
  const match = html.match(/name="_csrf" value="([^"]+)"/);
  assert.ok(match, 'page should render a csrf token');
  return match[1];
}

function mockCookieResponse() {
  const headers = {};
  return {
    setHeader(name, value) {
      headers[String(name).toLowerCase()] = value;
    },
    getHeader(name) {
      return headers[String(name).toLowerCase()];
    },
    headers,
  };
}

async function loginCsrf(next = '/projects') {
  let page = await request('GET', `/login?next=${encodeURIComponent(next)}`);
  assert.strictEqual(page.status, 200);
  if (page.body.includes('/login/language')) {
    const choose = await request('POST', '/login/language', {
      headers: { Cookie: cookieFrom(page) },
      body: form({ _csrf: csrfFrom(page.body), lang: 'zh-TW', next }),
    });
    assert.strictEqual(choose.status, 302);
    page = await request('GET', choose.headers.location, {
      headers: { Cookie: cookieFrom(choose) },
    });
    assert.strictEqual(page.status, 200);
  }
  return {
    csrf: csrfFrom(page.body),
    cookie: cookieFrom(page),
    body: page.body,
  };
}

async function login(username = 'admin', password = 'very-long-test-password', next = '/projects') {
  const setup = await loginCsrf(next);
  return request('POST', '/login', {
    headers: { Cookie: setup.cookie },
    body: form({ _csrf: setup.csrf, username, password, next }),
  });
}

test('hashPassword and verifyPassword use scrypt encoded hashes', () => {
  const encoded = uiAuth.hashPassword('correct horse battery staple');
  assert.match(encoded, /^scrypt\$16384\$8\$1\$/);
  assert.strictEqual(uiAuth.verifyPassword('correct horse battery staple', encoded), true);
  assert.strictEqual(uiAuth.verifyPassword('wrong', encoded), false);
});

test('GET /tasks redirects unauthenticated browser users to login', async () => {
  const res = await request('GET', '/tasks');
  assert.strictEqual(res.status, 302);
  assert.match(res.headers.location, /^\/login\?next=%2Ftasks/);
});

test('setup login creates first admin and returns HttpOnly session cookie', async () => {
  const language = await request('GET', '/login?next=%2Fprojects');
  assert.strictEqual(language.status, 200);
  assert.match(language.body, /Choose language/);
  assert.match(language.body, /繁體中文/);

  const setup = await loginCsrf('/projects');
  assert.match(setup.body, /name="_csrf" value="[^"]+"/);
  assert.match(setup.body, /建立 Workship 管理員/);

  const forged = await request('POST', '/login', {
    headers: { Cookie: setup.cookie },
    body: form({
      username: 'admin',
      password: 'very-long-test-password',
      next: '/projects',
    }),
  });
  assert.strictEqual(forged.status, 403);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM ui_users').get().n, 0);

  const res = await request('POST', '/login', {
    headers: { Cookie: setup.cookie },
    body: form({
      _csrf: setup.csrf,
      username: 'admin',
      password: 'very-long-test-password',
      next: '/projects',
    }),
  });
  assert.strictEqual(res.status, 302);
  assert.strictEqual(res.headers.location, '/setup');
  assert.match(String(res.headers['set-cookie']), /workship_ui_session=/);
  assert.match(String(res.headers['set-cookie']), /HttpOnly/);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM ui_users').get().n, 1);
});

test('public login csrf tokens survive ui_auth module reloads', () => {
  const res = mockCookieResponse();
  const token = uiAuth.issuePublicCsrfToken({ secure: true }, res);
  const cookie = cookieFrom({ headers: { 'set-cookie': [res.getHeader('set-cookie')] } });

  delete require.cache[require.resolve('../server/ui_auth')];
  const freshUiAuth = require('../server/ui_auth');

  let passed = false;
  freshUiAuth.csrfProtection({
    method: 'POST',
    body: { _csrf: token },
    headers: { cookie },
    originalUrl: '/login',
  }, {
    status(code) {
      assert.fail(`csrf rejected with status ${code}`);
    },
  }, () => {
    passed = true;
  });
  assert.strictEqual(passed, true);
});

test('public login csrf accepts matching nonce among duplicate cookies', () => {
  const res = mockCookieResponse();
  const token = uiAuth.issuePublicCsrfToken({ secure: true }, res);
  const cookie = cookieFrom({ headers: { 'set-cookie': [res.getHeader('set-cookie')] } });
  const stale = 'workship_ui_login_csrf=stale-nonce';

  for (const header of [`${stale}; ${cookie}`, `${cookie}; ${stale}`]) {
    let passed = false;
    uiAuth.csrfProtection({
      method: 'POST',
      body: { _csrf: token },
      headers: { cookie: header },
      originalUrl: '/login',
    }, {
      status(code) {
        assert.fail(`csrf rejected with status ${code}`);
      },
    }, () => {
      passed = true;
    });
    assert.strictEqual(passed, true);
  }
});

test('authenticated GET /projects renders and UI POST CSRF is enforced', async () => {
  const loginRes = await login();
  const cookie = cookieFrom(loginRes);
  const page = await request('GET', '/projects', { headers: { Cookie: cookie } });
  assert.strictEqual(page.status, 200);
  assert.match(page.body, /新增專案/);
  const csrf = csrfFrom(page.body);

  const forged = await request('POST', '/mutate', {
    headers: { Cookie: cookie },
    body: form({ ok: '1' }),
  });
  assert.strictEqual(forged.status, 403);
  assert.strictEqual(db.prepare("SELECT value FROM settings WHERE key = 'mutated'").get(), undefined);

  const valid = await request('POST', '/mutate', {
    headers: { Cookie: cookie },
    body: form({ _csrf: csrf }),
  });
  assert.strictEqual(valid.status, 204);
  assert.strictEqual(db.prepare("SELECT value FROM settings WHERE key = 'mutated'").get().value, '1');
});

test('credential enrollment routes remain behind UI auth and CSRF', async () => {
  const loginRes = await login();
  const cookie = cookieFrom(loginRes);
  const page = await request('GET', '/credential-enrollments', { headers: { Cookie: cookie } });
  assert.strictEqual(page.status, 200);
  assert.match(page.body, /開啟登入憑證專用的終端機/);

  const forged = await request('POST', '/credential-enrollments', {
    headers: { Cookie: cookie },
    body: form({ provider: 'codex' }),
  });
  assert.strictEqual(forged.status, 403);
});

test('credential enrollment detail auto-polls until the terminal is ready', async () => {
  const now = Math.floor(Date.now() / 1000);
  db.prepare(`
    INSERT OR REPLACE INTO credential_enrollment_sessions
      (id, user, provider, target_slot_id, status, runtime_id, error,
       imported_slot_id, created_at, updated_at, expires_at, ended_at)
    VALUES (?, ?, ?, NULL, 'starting', NULL, NULL, NULL, ?, ?, ?, NULL)
  `).run('719d86e2-c9ee-48d5-a065-49dd4b1b1be1', 'user-1', 'codex', now, now, now + 3600);

  const loginRes = await login();
  const cookie = cookieFrom(loginRes);
  const page = await request('GET', '/credential-enrollments/719d86e2-c9ee-48d5-a065-49dd4b1b1be1', {
    headers: { Cookie: cookie },
  });
  assert.strictEqual(page.status, 200);
  assert.match(page.body, /data-status-url="\/credential-enrollments\/719d86e2-c9ee-48d5-a065-49dd4b1b1be1\/status"/);
  assert.match(page.body, /credential-enrollment-detail\.js/);
  assert.match(page.body, /ready 後會自動顯示 terminal/);

  db.prepare(`
    UPDATE credential_enrollment_sessions
    SET status = 'running', runtime_id = 'docker:workship-enroll-719d86e2', updated_at = ?
    WHERE id = ?
  `).run(now + 1, '719d86e2-c9ee-48d5-a065-49dd4b1b1be1');

  const status = await request('GET', '/credential-enrollments/719d86e2-c9ee-48d5-a065-49dd4b1b1be1/status', {
    headers: { Cookie: cookie },
  });
  assert.strictEqual(status.status, 200);
  const payload = JSON.parse(status.body);
  assert.strictEqual(payload.session.status, 'running');
  assert.strictEqual(payload.terminal.ready, true);
  assert.match(payload.terminal.ticket, /^[0-9a-f]{64}$/);
  assert.strictEqual(payload.terminal.ws_path, '/credential-enrollments/719d86e2-c9ee-48d5-a065-49dd4b1b1be1/pty');
});

test('/api/admin and /api/tasks keep Bearer auth separate from UI cookies', async () => {
  const loginRes = await login();
  const cookie = cookieFrom(loginRes);

  const admin = await request('GET', '/api/admin/mirrors', { headers: { Cookie: cookie } });
  assert.strictEqual(admin.status, 401);
  assert.match(admin.body, /invalid admin token/);

  const worker = await request('GET', '/api/tasks/task-auth-1', { headers: { Cookie: cookie } });
  assert.strictEqual(worker.status, 401);
  assert.match(worker.body, /missing bearer/);
});

test('logout revokes session and clears cookie', async () => {
  const loginRes = await login();
  const cookie = cookieFrom(loginRes);
  const page = await request('GET', '/projects', { headers: { Cookie: cookie } });
  const csrf = csrfFrom(page.body);

  const out = await request('POST', '/logout', {
    headers: { Cookie: cookie },
    body: form({ _csrf: csrf }),
  });
  assert.strictEqual(out.status, 302);
  assert.match(String(out.headers['set-cookie']), /Max-Age=0/);

  const again = await request('GET', '/projects', { headers: { Cookie: cookie } });
  assert.strictEqual(again.status, 302);
  assert.match(again.headers.location, /^\/login/);
});

test('repeated login failures trigger basic lockout', async () => {
  for (let i = 0; i < 5; i += 1) {
    const setup = await loginCsrf('/projects');
    const bad = await request('POST', '/login', {
      headers: { Cookie: setup.cookie },
      body: form({ _csrf: setup.csrf, username: 'admin', password: `wrong-password-${i}`, next: '/projects' }),
    });
    assert.strictEqual(bad.status, 401);
  }

  const setup = await loginCsrf('/projects');
  const locked = await request('POST', '/login', {
    headers: { Cookie: setup.cookie },
    body: form({ _csrf: setup.csrf, username: 'admin', password: 'very-long-test-password', next: '/projects' }),
  });
  assert.strictEqual(locked.status, 429);
});
