const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const express = require('express');
const Database = require('better-sqlite3');

const ROOT = path.resolve(__dirname, '..');
const DB_PATH = path.join(ROOT, 'server', 'db.js');
const SETTINGS_PATH = path.join(ROOT, 'server', 'settings.js');
const UI_AUTH_PATH = path.join(ROOT, 'server', 'ui_auth.js');
const RUNTIME_PATH = path.join(ROOT, 'server', 'worker_runtimes', 'index.js');
const CRED_POOL_PATH = path.join(ROOT, 'server', 'credential_pool.js');
const CODEX_POOL_PATH = path.join(ROOT, 'server', 'codex_credential_pool.js');
const ENROLL_PATH = path.join(ROOT, 'server', 'credential_enrollment', 'index.js');
const AUTH_ROUTE_PATH = path.join(ROOT, 'server', 'routes', 'auth.js');
const SETUP_ROUTE_PATH = path.join(ROOT, 'server', 'routes', 'setup.js');
const SETUP_HELPER_PATH = path.join(ROOT, 'server', 'setup_readiness.js');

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

function freshDb() {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);`);
  db.exec(`CREATE TABLE tasks (id TEXT PRIMARY KEY);`);
  db.exec(fs.readFileSync(path.join(ROOT, 'server', 'migrations', '010-credential-pool.sql'), 'utf8'));
  db.exec(fs.readFileSync(path.join(ROOT, 'server', 'migrations', '018-codex-worker-backend.sql'), 'utf8'));
  db.exec(`
    ALTER TABLE credential_slots ADD COLUMN live_session_id TEXT;
    CREATE UNIQUE INDEX credential_slots_live_session_id_uniq
      ON credential_slots(live_session_id) WHERE live_session_id IS NOT NULL;
  `);
  db.exec(`
    ALTER TABLE codex_credential_slots ADD COLUMN live_session_id TEXT;
    CREATE UNIQUE INDEX codex_credential_slots_live_session_id_uniq
      ON codex_credential_slots(live_session_id) WHERE live_session_id IS NOT NULL;
  `);
  db.exec(fs.readFileSync(path.join(ROOT, 'server', 'migrations', '028-ui-auth.sql'), 'utf8'));
  db.exec(fs.readFileSync(path.join(ROOT, 'server', 'migrations', '032-credential-enrollment-sessions.sql'), 'utf8'));
  db.prepare("INSERT INTO settings (key, value) VALUES ('worker_runtime', 'docker')").run();
  db.prepare("INSERT INTO settings (key, value) VALUES ('workship_base_url', 'http://workship-web:3000')").run();
  db.prepare("INSERT INTO settings (key, value) VALUES ('worker_git_base_url', 'http://workship-git:9418')").run();
  db.prepare("INSERT INTO settings (key, value) VALUES ('docker_worker_image', 'workship-worker:local')").run();
  db.prepare("INSERT INTO settings (key, value) VALUES ('docker_network', 'workship_default')").run();
  db.prepare("INSERT INTO ui_users (id, username, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run('user-1', 'admin', 'scrypt$16384$8$1$YWJjZGVmZ2hpamtsbW5vcA==$dGVzdGhhc2g=', 'admin', 1, 1);
  db.prepare("UPDATE credential_slots SET status = 'idle' WHERE id = 1").run();
  db.prepare("UPDATE codex_credential_slots SET status = 'idle' WHERE id = 1").run();
  return db;
}

function installModules(db, runtimeStub = null) {
  preload(DB_PATH, { db, migrate: () => {}, DB_PATH: ':memory:' });
  delete require.cache[SETTINGS_PATH];
  preload(SETTINGS_PATH, require(SETTINGS_PATH));
  preload(RUNTIME_PATH, runtimeStub || {
    selectedRuntimeId: () => 'docker',
    selectedRuntime: () => ({ id: 'docker', label: 'Docker' }),
    capabilities: () => ({
      supportsTask: true,
      supportsLiveAgent: false,
      supportsMainAgent: true,
      supportsImplementer: true,
      supportsCredentialEnrollment: true,
      supportsPty: true,
      supportsRootfsWrite: false,
      supportsMounts: true,
      supportsExec: true,
    }),
    listRuntimes: () => [],
  });
  delete require.cache[CRED_POOL_PATH];
  delete require.cache[CODEX_POOL_PATH];
  delete require.cache[ENROLL_PATH];
  delete require.cache[UI_AUTH_PATH];
  delete require.cache[SETUP_HELPER_PATH];
  delete require.cache[AUTH_ROUTE_PATH];
  delete require.cache[SETUP_ROUTE_PATH];
  return {
    uiAuth: require(UI_AUTH_PATH),
    setupReadiness: require(SETUP_HELPER_PATH),
    authRoute: require(AUTH_ROUTE_PATH),
    setupRoute: require(SETUP_ROUTE_PATH),
  };
}

function request(baseUrl, method, pathname, { body, headers = {} } = {}) {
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
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function csrfFrom(html) {
  const match = html.match(/name="_csrf" value="([^"]+)"/);
  assert.ok(match, 'expected csrf token');
  return match[1];
}

function buildApp(mods) {
  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(ROOT, 'server', 'views'));
  app.locals.formatTime = (unix) => new Date(unix * 1000).toISOString();
  app.locals.statusLabel = {};
  app.locals.icon = require('../server/view_helpers/icon');
  app.locals.ui = require('../server/view_helpers/ui');
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use('/', mods.authRoute);
  app.use(mods.uiAuth.requireUiAuth);
  app.use(mods.uiAuth.csrfProtection);
  app.use('/setup', mods.setupRoute);
  app.get('/', (req, res) => res.status(200).send('dashboard'));
  return app;
}

function createSessionCookie(mods) {
  const session = mods.uiAuth.createSession('user-1', { ip: '127.0.0.1', user_agent: 'test' });
  return `workship_ui_session=${encodeURIComponent(session.token)}`;
}

test('getSetupState reports docker readiness and credential slot counts', () => {
  const db = freshDb();
  const mods = installModules(db);

  const state = mods.setupReadiness.getSetupState();

  assert.strictEqual(state.has_admin_user, true);
  assert.strictEqual(state.runtime.id, 'docker');
  assert.strictEqual(state.completed_at, null);
  assert.strictEqual(state.docker_socket_ack_at, null);
  assert.strictEqual(state.can_complete, false);
  assert.ok(state.blocking.some((item) => item.id === 'docker-socket-trust'));
  assert.strictEqual(state.blocking.filter((item) => item.id.includes('docker-socket')).length, 1);
  assert.ok(state.credential_checks.some((item) =>
    item.provider === 'claude' && item.counts.available === 1 && item.counts.empty === 9 && item.counts.total === 10
  ));
  assert.ok(state.credential_checks.some((item) =>
    item.provider === 'codex' && item.counts.available === 1 && item.counts.empty === 9 && item.counts.total === 10
  ));
});

test('getSetupState reports main-agent readiness and primary href for the ready path', () => {
  const db = freshDb();
  db.prepare("INSERT INTO settings (key, value) VALUES ('setup_completed_at', '1234567890')").run();
  db.prepare("INSERT INTO settings (key, value) VALUES ('setup_docker_socket_ack_at', '1234567890')").run();
  const mods = installModules(db);

  const state = mods.setupReadiness.getSetupState();

  assert.strictEqual(state.main_agent_readiness.supports_runtime, true);
  assert.strictEqual(state.main_agent_readiness.has_available_credentials, true);
  assert.strictEqual(state.main_agent_readiness.can_start, true);
  assert.strictEqual(state.main_agent_readiness.primary_href, '/main-agent/new');
  assert.strictEqual(state.main_agent_readiness.action_label, 'Open Main Agent');
  assert.match(state.main_agent_readiness.reason, /ready/i);
});

test('getSetupState points to credential enrollment when no credential slots are available', () => {
  const db = freshDb();
  db.prepare("UPDATE credential_slots SET status = 'busy'").run();
  db.prepare("UPDATE codex_credential_slots SET status = 'busy'").run();
  db.prepare("INSERT INTO settings (key, value) VALUES ('setup_completed_at', '1234567890')").run();
  db.prepare("INSERT INTO settings (key, value) VALUES ('setup_docker_socket_ack_at', '1234567890')").run();
  const mods = installModules(db);

  const state = mods.setupReadiness.getSetupState();

  assert.strictEqual(state.main_agent_readiness.supports_runtime, true);
  assert.strictEqual(state.main_agent_readiness.has_available_credentials, false);
  assert.strictEqual(state.main_agent_readiness.can_start, false);
  assert.strictEqual(state.main_agent_readiness.primary_href, '/credential-enrollments');
  assert.strictEqual(state.main_agent_readiness.action_label, 'Open credential enrollment');
  assert.match(state.main_agent_readiness.reason, /No available credential slots/i);
});

test('getSetupState points to runtime settings when Main Agent is unsupported', () => {
  const db = freshDb();
  db.prepare("INSERT INTO settings (key, value) VALUES ('setup_completed_at', '1234567890')").run();
  db.prepare("INSERT INTO settings (key, value) VALUES ('setup_docker_socket_ack_at', '1234567890')").run();
  const mods = installModules(db, {
    selectedRuntimeId: () => 'legacy',
    selectedRuntime: () => ({ id: 'legacy', label: 'Legacy Runtime' }),
    capabilities: () => ({
      supportsTask: true,
      supportsLiveAgent: false,
      supportsImplementer: true,
      supportsCredentialEnrollment: true,
      supportsPty: true,
      supportsRootfsWrite: false,
      supportsMounts: true,
      supportsExec: true,
      supportsMainAgent: false,
    }),
    listRuntimes: () => [],
  });

  const state = mods.setupReadiness.getSetupState();

  assert.strictEqual(state.main_agent_readiness.supports_runtime, false);
  assert.strictEqual(state.main_agent_readiness.has_available_credentials, true);
  assert.strictEqual(state.main_agent_readiness.can_start, false);
  assert.strictEqual(state.main_agent_readiness.primary_href, '/settings');
  assert.strictEqual(state.main_agent_readiness.action_label, 'Review runtime settings');
  assert.match(state.main_agent_readiness.reason, /does not support Main Agent sessions/i);
});

test('getSetupState treats empty credential slots as enrollable but not ready credentials', () => {
  const db = freshDb();
  db.prepare("INSERT INTO settings (key, value) VALUES ('setup_completed_at', '1234567890')").run();
  db.prepare("INSERT INTO settings (key, value) VALUES ('setup_docker_socket_ack_at', '1234567890')").run();
  db.prepare("UPDATE credential_slots SET status = 'empty' WHERE id = 1").run();
  db.prepare("UPDATE codex_credential_slots SET status = 'empty' WHERE id = 1").run();
  const mods = installModules(db);

  const state = mods.setupReadiness.getSetupState();

  assert.ok(state.credential_checks.some((item) =>
    item.provider === 'claude' && item.counts.available === 0 && item.counts.empty === 10
  ));
  assert.ok(state.credential_checks.some((item) =>
    item.provider === 'codex' && item.counts.available === 0 && item.counts.empty === 10
  ));
  assert.ok(state.warnings.some((item) => String(item.reason || '').includes('No available Claude credential slots are available')));
  assert.ok(state.warnings.some((item) => String(item.reason || '').includes('No available Codex credential slots are available')));
  assert.strictEqual(state.main_agent_readiness.has_available_credentials, false);
  assert.strictEqual(state.main_agent_readiness.can_start, false);
  assert.strictEqual(state.main_agent_readiness.primary_href, '/credential-enrollments');
});

test('setup route gates completion until docker socket trust is confirmed', async () => {
  const db = freshDb();
  const mods = installModules(db);
  const app = buildApp(mods);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const cookie = createSessionCookie(mods);

    const page = await request(baseUrl, 'GET', '/setup?lang=en', {
      headers: { Cookie: cookie },
    });
    assert.strictEqual(page.status, 200);
    assert.match(page.body, /credential enrollment/i);
    assert.doesNotMatch(page.body, /\/main-agent/);
    assert.match(page.body, /\/credential-enrollments/);
    assert.match(page.body, /\/setup\/docker-socket/);

    const csrf = csrfFrom(page.body);
    const blocked = await request(baseUrl, 'POST', '/setup/complete', {
      headers: { Cookie: cookie },
      body: new URLSearchParams({ _csrf: csrf }),
    });
    assert.strictEqual(blocked.status, 400);
    assert.strictEqual(db.prepare("SELECT value FROM settings WHERE key = 'setup_completed_at'").get(), undefined);

    const confirmPage = await request(baseUrl, 'GET', '/setup/docker-socket?lang=en', {
      headers: { Cookie: cookie },
    });
    assert.strictEqual(confirmPage.status, 200);
    assert.match(confirmPage.body, /Permission boundary/i);
    assert.match(confirmPage.body, /docker_socket_trust/);
    const confirmCsrf = csrfFrom(confirmPage.body);

    const missingAgreement = await request(baseUrl, 'POST', '/setup/docker-socket/confirm', {
      headers: { Cookie: cookie },
      body: new URLSearchParams({ _csrf: confirmCsrf }),
    });
    assert.strictEqual(missingAgreement.status, 400);
    assert.strictEqual(db.prepare("SELECT value FROM settings WHERE key = 'setup_docker_socket_ack_at'").get(), undefined);

    const confirm = await request(baseUrl, 'POST', '/setup/docker-socket/confirm', {
      headers: { Cookie: cookie },
      body: new URLSearchParams({ _csrf: confirmCsrf, docker_socket_trust: 'yes' }),
    });
    assert.strictEqual(confirm.status, 302);
    assert.ok(db.prepare("SELECT value FROM settings WHERE key = 'setup_docker_socket_ack_at'").get().value);

    const ackPage = await request(baseUrl, 'GET', '/setup', {
      headers: { Cookie: cookie },
    });
    const ackCsrf = csrfFrom(ackPage.body);
    const ready = await request(baseUrl, 'POST', '/setup/complete', {
      headers: { Cookie: cookie },
      body: new URLSearchParams({ _csrf: ackCsrf }),
    });
    assert.strictEqual(ready.status, 302);
    assert.ok(db.prepare("SELECT value FROM settings WHERE key = 'setup_completed_at'").get().value);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('setup and docker socket pages render one selected language at a time', async () => {
  const db = freshDb();
  const mods = installModules(db);
  const app = buildApp(mods);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const cookie = createSessionCookie(mods);

    const setupZh = await request(baseUrl, 'GET', '/setup?lang=zh-TW', {
      headers: { Cookie: cookie },
    });
    assert.strictEqual(setupZh.status, 200);
    assert.match(setupZh.body, /首次設定/);
    assert.doesNotMatch(setupZh.body, /First-run setup/);

    const setupEn = await request(baseUrl, 'GET', '/setup?lang=en', {
      headers: { Cookie: cookie },
    });
    assert.strictEqual(setupEn.status, 200);
    assert.match(setupEn.body, /First-run setup/);
    assert.doesNotMatch(setupEn.body, /首次設定/);

    const socketZh = await request(baseUrl, 'GET', '/setup/docker-socket?lang=zh-TW', {
      headers: { Cookie: cookie },
    });
    assert.strictEqual(socketZh.status, 200);
    assert.match(socketZh.body, /權限內容/);
    assert.doesNotMatch(socketZh.body, /Permission boundary/);

    const socketEn = await request(baseUrl, 'GET', '/setup/docker-socket?lang=en', {
      headers: { Cookie: cookie },
    });
    assert.strictEqual(socketEn.status, 200);
    assert.match(socketEn.body, /Permission boundary/);
    assert.doesNotMatch(socketEn.body, /權限內容/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('setup route redirects after completion unless debug mode is requested', async () => {
  const db = freshDb();
  db.prepare("INSERT INTO settings (key, value) VALUES ('setup_completed_at', '1234567890')").run();
  db.prepare("INSERT INTO settings (key, value) VALUES ('setup_docker_socket_ack_at', '1234567890')").run();
  const mods = installModules(db);
  const app = buildApp(mods);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const cookie = createSessionCookie(mods);

    const redirected = await request(baseUrl, 'GET', '/setup', {
      headers: { Cookie: cookie },
    });
    assert.strictEqual(redirected.status, 302);
    assert.strictEqual(redirected.headers.location, '/');

    const debug = await request(baseUrl, 'GET', '/setup?debug=1', {
      headers: { Cookie: cookie },
    });
    assert.strictEqual(debug.status, 200);
    assert.match(debug.body, /Setup has been marked complete|completed/i);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
