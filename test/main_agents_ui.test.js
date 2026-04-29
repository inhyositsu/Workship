const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const Database = require('better-sqlite3');

const ROOT = path.resolve(__dirname, '..');
const DB_PATH = path.join(ROOT, 'server', 'db.js');
const MAIN_RUNTIME_PATH = path.join(ROOT, 'server', 'main_agent_runtime.js');
const LIVE_RUNTIME_PATH = path.join(ROOT, 'server', 'live_agent_runtime.js');
const AGENT_BACKENDS_PATH = path.join(ROOT, 'server', 'agent_backends', 'index.js');
const WORKER_RUNTIMES_PATH = path.join(ROOT, 'server', 'worker_runtimes', 'index.js');
const SETUP_HELPER_PATH = path.join(ROOT, 'server', 'setup_readiness.js');
const ADMIN_PTY_PATH = path.join(ROOT, 'server', 'routes', 'admin_pty_ws.js');
const ROUTE_PATH = path.join(ROOT, 'server', 'routes', 'main_agents.js');
const LIVE_ROUTE_PATH = path.join(ROOT, 'server', 'routes', 'live_agents.js');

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
  db.exec(`
    CREATE TABLE live_agent_sessions (
      id TEXT PRIMARY KEY,
      user TEXT,
      title TEXT,
      backend TEXT,
      session_kind TEXT NOT NULL DEFAULT 'live',
      status TEXT,
      vm_id TEXT,
      slot_id TEXT,
      error TEXT,
      created_at INTEGER,
      updated_at INTEGER,
      ended_at INTEGER
    );
  `);
  return db;
}

function request(baseUrl, method, pathname, { body = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? new URLSearchParams(body).toString() : null;
    const req = http.request(`${baseUrl}${pathname}`, {
      method,
      headers: {
        ...(payload ? {
          'Content-Type': 'application/x-www-form-urlencoded',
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

test('main-agent routes render console UI, reuse main-agent runtime, and keep legacy live-agents working', async () => {
  const db = freshDb();
  db.prepare(`
    INSERT INTO live_agent_sessions
      (id, user, title, backend, session_kind, status, vm_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('main-1', 'user-1', 'Primary Main', 'codex', 'main-agent', 'running', 'vm-1', 1, 2);
  db.prepare(`
    INSERT INTO live_agent_sessions
      (id, user, title, backend, session_kind, status, vm_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('live-1', 'user-1', 'Legacy Live', 'claude', 'live', 'running', 'vm-2', 1, 2);

  const mainCalls = { create: [], list: 0, get: [], start: [], stop: [], delete: [] };
  const liveCalls = { listBackends: 0 };
  preload(DB_PATH, { db, migrate: () => {}, DB_PATH: ':memory:' });
  preload(AGENT_BACKENDS_PATH, {
    countIdle: (backendId) => (backendId === 'codex' ? 2 : 1),
    listBackends: () => [
      { id: 'codex', label: 'Codex CLI', execution: 'agent-exec-pipeline' },
      { id: 'claude', label: 'Claude Code', execution: 'claude-main' },
    ],
  });
  preload(MAIN_RUNTIME_PATH, {
    createSession: (spec) => {
      mainCalls.create.push(spec);
      return { id: 'main-created', session_kind: 'main-agent', title: spec.title, backend: spec.backend, status: 'starting' };
    },
    listSessions: () => {
      mainCalls.list += 1;
      return [
        { id: 'main-1', session_kind: 'main-agent', title: 'Primary Main', backend: 'codex', status: 'running', vm_id: 'vm-1', created_at: 1, updated_at: 2 },
      ];
    },
    getSession: (id) => {
      mainCalls.get.push(id);
      if (id === 'main-1') {
        return { id, session_kind: 'main-agent', title: 'Primary Main', backend: 'codex', status: 'running', vm_id: 'vm-1', created_at: 1, updated_at: 2, error: null };
      }
      if (id === 'main-failed') {
        return { id, session_kind: 'main-agent', title: 'Failed Main', backend: 'codex', status: 'failed', vm_id: null, created_at: 1, updated_at: 2, error: 'boom' };
      }
      return null;
    },
    startSession: async (id) => {
      mainCalls.start.push(id);
      return { id, status: 'running' };
    },
    stopSession: async (id) => {
      mainCalls.stop.push(id);
      return { id, status: 'stopped' };
    },
    deleteSession: async (id) => {
      mainCalls.delete.push(id);
      return true;
    },
  });
  preload(LIVE_RUNTIME_PATH, {
    listBackends: () => {
      liveCalls.listBackends += 1;
      return [
        { id: 'codex', label: 'Codex CLI', execution: 'agent-exec-pipeline' },
        { id: 'claude', label: 'Claude Code', execution: 'claude-main' },
      ];
    },
    getSession: (id) => {
      if (id === 'live-1') {
        return { id, session_kind: 'live', title: 'Legacy Live', backend: 'claude', status: 'running', vm_id: 'vm-2', created_at: 1, updated_at: 2 };
      }
      return null;
    },
  });
  preload(WORKER_RUNTIMES_PATH, {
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
    listRuntimes: () => [
      { id: 'docker', label: 'Docker', capabilities: { supportsMainAgent: true }, selected: true },
      { id: 'pve', label: 'PVE', capabilities: { supportsMainAgent: false }, selected: false },
    ],
  });
  preload(SETUP_HELPER_PATH, {
    getSetupState: () => ({
      main_agent_readiness: {
        supports_runtime: true,
        has_available_credentials: true,
        available_credentials: 20,
        can_start: true,
        primary_href: '/main-agent/new',
        action_label: 'Open Main Agent',
        reason: 'Setup is ready for a Main Agent session.',
      },
    }),
  });
  preload(ADMIN_PTY_PATH, {
    issueLiveSessionTicket: (id) => `ticket-${id}`,
    attachPtyWss: () => {},
  });
  delete require.cache[ROUTE_PATH];
  delete require.cache[LIVE_ROUTE_PATH];

  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(ROOT, 'server', 'views'));
  app.locals.formatTime = (unix) => `t${unix}`;
  app.locals.icon = require('../server/view_helpers/icon');
  app.locals.ui = require('../server/view_helpers/ui');
  app.use(express.urlencoded({ extended: true }));
  app.use('/main-agent', require(ROUTE_PATH));
  app.use('/live-agents', require(LIVE_ROUTE_PATH));

  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const list = await request(baseUrl, 'GET', '/main-agent');
    assert.strictEqual(list.status, 200);
    assert.match(list.body, /Main Agent/);
    assert.match(list.body, /Primary Main/);
    assert.ok(mainCalls.list >= 1);

    const newPage = await request(baseUrl, 'GET', '/main-agent/new');
    assert.strictEqual(newPage.status, 200);
    assert.match(newPage.body, /Start Main Agent/);
    assert.match(newPage.body, /Docker/);
    assert.match(newPage.body, /Setup is ready for a Main Agent session/i);

    const created = await request(baseUrl, 'POST', '/main-agent', {
      body: { title: 'Browser Main', backend: 'codex' },
    });
    assert.strictEqual(created.status, 302);
    assert.strictEqual(created.headers.location, '/main-agent/main-created');
    assert.strictEqual(mainCalls.create.length, 1);
    assert.deepStrictEqual(mainCalls.create[0], {
      title: 'Browser Main',
      backend: 'codex',
      user: null,
    });
    assert.deepStrictEqual(mainCalls.start, ['main-created']);

    const detail = await request(baseUrl, 'GET', '/main-agent/main-1');
    assert.strictEqual(detail.status, 200);
    assert.match(detail.body, /Main Agent · Primary Main/);
    assert.match(detail.body, /\/live-agents\/main-1\/pty/);
    assert.ok(mainCalls.get.includes('main-1'));

    const stopped = await request(baseUrl, 'POST', '/main-agent/main-1/stop');
    assert.strictEqual(stopped.status, 302);
    assert.strictEqual(stopped.headers.location, '/main-agent/main-1');
    assert.deepStrictEqual(mainCalls.stop, ['main-1']);

    const deleted = await request(baseUrl, 'POST', '/main-agent/main-failed/discard');
    assert.strictEqual(deleted.status, 302);
    assert.strictEqual(deleted.headers.location, '/main-agent');
    assert.deepStrictEqual(mainCalls.delete, ['main-failed']);

    const legacy = await request(baseUrl, 'GET', '/live-agents');
    assert.strictEqual(legacy.status, 200);
    assert.match(legacy.body, /Live Agent/);
    assert.match(legacy.body, /Legacy Live/);

    const legacyNew = await request(baseUrl, 'GET', '/live-agents/new');
    assert.strictEqual(legacyNew.status, 200);
    assert.match(legacyNew.body, /新增 Live Agent/);
    assert.ok(liveCalls.listBackends >= 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('main-agent new and list surfaces setup guidance when blocked', async () => {
  const db = freshDb();
  preload(DB_PATH, { db, migrate: () => {}, DB_PATH: ':memory:' });
  preload(AGENT_BACKENDS_PATH, {
    countIdle: () => 0,
    listBackends: () => [
      { id: 'codex', label: 'Codex CLI', execution: 'agent-exec-pipeline' },
    ],
  });
  preload(SETUP_HELPER_PATH, {
    getSetupState: () => ({
      main_agent_readiness: {
        supports_runtime: false,
        has_available_credentials: false,
        available_credentials: 0,
        can_start: false,
        primary_href: '/credential-enrollments',
        action_label: 'Open credential enrollment',
        reason: 'Selected runtime does not support Main Agent sessions.',
      },
    }),
  });
  preload(MAIN_RUNTIME_PATH, {
    createSession: () => { throw new Error('not expected'); },
    listSessions: () => [],
    getSession: () => null,
    startSession: async () => ({}),
    stopSession: async () => null,
    deleteSession: async () => true,
  });
  preload(LIVE_RUNTIME_PATH, {
    listBackends: () => [
      { id: 'codex', label: 'Codex CLI', execution: 'agent-exec-pipeline' },
    ],
    getSession: () => null,
  });
  preload(WORKER_RUNTIMES_PATH, {
    selectedRuntimeId: () => 'legacy',
    selectedRuntime: () => ({ id: 'legacy', label: 'Legacy Runtime' }),
    capabilities: () => ({
      supportsTask: true,
      supportsLiveAgent: false,
      supportsMainAgent: false,
      supportsImplementer: true,
      supportsCredentialEnrollment: true,
      supportsPty: true,
      supportsRootfsWrite: false,
      supportsMounts: true,
      supportsExec: true,
    }),
    listRuntimes: () => [
      { id: 'legacy', label: 'Legacy Runtime', capabilities: { supportsMainAgent: false }, selected: true },
    ],
  });
  preload(ADMIN_PTY_PATH, {
    issueLiveSessionTicket: () => null,
    attachPtyWss: () => {},
  });
  delete require.cache[ROUTE_PATH];
  delete require.cache[LIVE_ROUTE_PATH];

  const app = express();
  app.set('view engine', 'ejs');
  app.set('views', path.join(ROOT, 'server', 'views'));
  app.locals.formatTime = (unix) => `t${unix}`;
  app.locals.icon = require('../server/view_helpers/icon');
  app.locals.ui = require('../server/view_helpers/ui');
  app.use(express.urlencoded({ extended: true }));
  app.use('/main-agent', require(ROUTE_PATH));

  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const list = await request(baseUrl, 'GET', '/main-agent');
    assert.strictEqual(list.status, 200);
    assert.match(list.body, /Selected runtime does not support Main Agent sessions/);
    assert.match(list.body, /\/credential-enrollments/);
    assert.match(list.body, /Open credential enrollment/);

    const newPage = await request(baseUrl, 'GET', '/main-agent/new');
    assert.strictEqual(newPage.status, 200);
    assert.match(newPage.body, /Selected runtime does not support Main Agent sessions/);
    assert.match(newPage.body, /Review runtime settings|Open credential enrollment/);
    assert.match(newPage.body, /\/credential-enrollments/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
