// Integration tests for the sibling-repo pre-dispatch validator wired
// into the admin_api dispatch entry points.
//
// Validator mechanism (since migration 017): a per-mirror declaration
// stored as `mirrors.required_siblings_json`. When a mirror is the
// primary for a task, every name in that JSON array must also appear in
// the task's resolved resources. No build-file scanning, no heuristics.
//
// Test plan:
//   - Set up an in-memory DB with the production-shaped mirrors row
//     including required_siblings_json.
//   - Boot a throwaway Express app mounting the real admin_api router
//     with require.cache pre-populated so it uses our DB.
//   - Verify:
//       POST /tasks           — primary declares siblings, resources missing → 400
//       POST /tasks           — primary declares siblings, all present → 201
//       POST /tasks           — primary declares [], no enforcement → 201
//       POST /drafts/:id/dispatch — same two cases
//       POST /tasks           — no resources at all → falls through, 201
//
// Run: node --test test/admin_api_dispatch_validator.test.js

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const Database = require('better-sqlite3');

// ---- require.cache injection (must happen before admin_api is loaded) ----

const DB_MODULE_PATH = path.resolve(__dirname, '..', 'server', 'db.js');
const DISPATCHER_PATH = path.resolve(__dirname, '..', 'server', 'dispatcher.js');
const PVE_PATH = path.resolve(__dirname, '..', 'server', 'pve.js');
const CREDPOOL_PATH = path.resolve(__dirname, '..', 'server', 'credential_pool.js');
const SETTINGS_PATH = path.resolve(__dirname, '..', 'server', 'settings.js');

const db = new Database(':memory:');
db.pragma('foreign_keys = ON');

// Minimal schema — only what admin_api touches on dispatch paths, with
// the `required_siblings_json` column from migration 017.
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
    name TEXT UNIQUE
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
  CREATE TABLE drafts (
    id TEXT PRIMARY KEY,
    user TEXT, title TEXT, role TEXT,
    repos_json TEXT, mounts_json TEXT, plan_md TEXT,
    created_at INTEGER, updated_at INTEGER
  );
  CREATE TABLE task_prs (
    task_id TEXT, repo TEXT, feature_branch TEXT,
    commits TEXT, pr_url TEXT, pr_state TEXT
  );
  CREATE TABLE task_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT, kind TEXT, payload TEXT, created_at INTEGER
  );
  CREATE TABLE task_revisions (
    task_id TEXT, iteration INTEGER, feedback_md TEXT, created_at INTEGER
  );
  CREATE TABLE task_dependencies (
    task_id TEXT NOT NULL,
    depends_on_task_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (task_id, depends_on_task_id),
    CHECK (task_id <> depends_on_task_id)
  );
  CREATE INDEX idx_task_dependencies_depends_on
    ON task_dependencies(depends_on_task_id);
`);

const ADMIN_TOKEN = 'test-admin-token';
db.prepare("INSERT INTO settings (key, value) VALUES ('admin_token', ?)").run(ADMIN_TOKEN);

// Seed mirrors: Primary declares ExampleResources + ExamplePackets as required.
// The siblings themselves declare nothing (so using them as primary is
// unconstrained — mirrors NoDeps represents that case).
db.prepare(`INSERT INTO mirrors
  (name, github_url, local_path, default_branch, required_siblings_json)
  VALUES (?, '', '/fake/Primary.git', 'main', ?)`
).run('Primary', JSON.stringify(['ExampleResources', 'ExamplePackets']));
db.prepare(`INSERT INTO mirrors
  (name, github_url, local_path, default_branch, required_siblings_json)
  VALUES (?, '', '/fake/ExampleResources.git', 'main', '[]')`).run('ExampleResources');
db.prepare(`INSERT INTO mirrors
  (name, github_url, local_path, default_branch, required_siblings_json)
  VALUES (?, '', '/fake/ExamplePackets.git', 'main', '[]')`).run('ExamplePackets');
db.prepare(`INSERT INTO mirrors
  (name, github_url, local_path, default_branch, required_siblings_json)
  VALUES (?, '', '/fake/NoDeps.git', 'main', '[]')`).run('NoDeps');

function preload(modPath, exports) {
  require.cache[modPath] = {
    id: modPath, filename: modPath, loaded: true,
    exports, children: [], paths: [],
  };
}

preload(DB_MODULE_PATH, { db, migrate: () => {}, DB_PATH: ':memory:' });
preload(DISPATCHER_PATH, {
  processQueue: async () => {},
  transition: () => true,
  logEvent: () => {},
});
preload(PVE_PATH, { pct: async () => '', destroy: async () => {} });
preload(CREDPOOL_PATH, {
  list: () => [], getById: () => null, getByTaskId: () => null,
  upsertSlot: () => {}, markDead: () => {}, checkin: () => {},
  _setDbForTest: () => {},
});
preload(SETTINGS_PATH, {
  getSetting: (k, d) => {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(k);
    return row ? row.value : d;
  },
  setSetting: (k, v) => {
    db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(k, v);
  },
});

// ---- now it is safe to load the router --------------------------------

const express = require('express');
const http = require('node:http');
const adminApi = require('../server/routes/admin_api');

const app = express();
app.use(express.json());
app.use('/api/admin', adminApi);

let server;
let baseUrl;
test.before(() => new Promise((resolve) => {
  server = app.listen(0, '127.0.0.1', () => {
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
        'Authorization': `Bearer ${ADMIN_TOKEN}`,
        'Content-Type': 'application/json',
        ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
      },
    }, (res) => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(buf); } catch {}
        resolve({ status: res.statusCode, body: parsed, raw: buf });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// ---- tests -----------------------------------------------------------

test('POST /tasks — primary with declared siblings, resources missing → 400', async () => {
  const before = db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n;
  const r = await httpReq('POST', '/api/admin/tasks', {
    title: 't', plan_md: 'p', resources: ['Primary'],
  });
  assert.strictEqual(r.status, 400, `body=${r.raw}`);
  assert.strictEqual(r.body.error, 'missing_sibling_repos');
  assert.strictEqual(r.body.primary, 'Primary');
  assert.deepStrictEqual(r.body.missing.sort(), ['ExamplePackets', 'ExampleResources']);
  assert.deepStrictEqual(r.body.required.sort(), ['ExamplePackets', 'ExampleResources']);
  assert.ok(r.body.hint);
  const after = db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n;
  assert.strictEqual(after, before, 'no task row should be created on 400');
});

test('POST /tasks — primary with declared siblings, all present → 201', async () => {
  const r = await httpReq('POST', '/api/admin/tasks', {
    title: 't2', plan_md: 'plan2',
    resources: ['Primary', 'ExampleResources', 'ExamplePackets'],
  });
  assert.strictEqual(r.status, 201, `body=${r.raw}`);
  assert.ok(r.body.task_id);
  assert.deepStrictEqual(r.body.classified.repos.sort(),
    ['Primary', 'ExamplePackets', 'ExampleResources']);
});

test('POST /tasks — primary with no declared siblings → 201 (no enforcement)', async () => {
  const r = await httpReq('POST', '/api/admin/tasks', {
    title: 't3', plan_md: 'plan3', resources: ['NoDeps'],
  });
  assert.strictEqual(r.status, 201, `body=${r.raw}`);
  assert.ok(r.body.task_id);
});

test('POST /drafts/:id/dispatch — missing siblings → 400', async () => {
  const draftId = 'draft-1';
  const now = Math.floor(Date.now() / 1000);
  db.prepare(`INSERT INTO drafts
    (id, user, title, role, repos_json, mounts_json, plan_md, created_at, updated_at)
    VALUES (?, 'test', 'dt', '', ?, '[]', 'plan-d', ?, ?)`).run(
      draftId,
      JSON.stringify([{ name: 'Primary', base_branch: 'main' }]),
      now, now,
    );
  const r = await httpReq('POST', `/api/admin/drafts/${draftId}/dispatch`, {});
  assert.strictEqual(r.status, 400, `body=${r.raw}`);
  assert.strictEqual(r.body.error, 'missing_sibling_repos');
  assert.deepStrictEqual(r.body.missing.sort(),
    ['ExamplePackets', 'ExampleResources']);
});

test('POST /drafts/:id/dispatch — complete siblings → 201', async () => {
  const draftId = 'draft-2';
  const now = Math.floor(Date.now() / 1000);
  db.prepare(`INSERT INTO drafts
    (id, user, title, role, repos_json, mounts_json, plan_md, created_at, updated_at)
    VALUES (?, 'test', 'dt', '', ?, '[]', 'plan-d2', ?, ?)`).run(
      draftId,
      JSON.stringify([
        { name: 'Primary', base_branch: 'main' },
        { name: 'ExampleResources', base_branch: 'main' },
        { name: 'ExamplePackets', base_branch: 'main' },
      ]),
      now, now,
    );
  const r = await httpReq('POST', `/api/admin/drafts/${draftId}/dispatch`, {});
  assert.strictEqual(r.status, 201, `body=${r.raw}`);
  assert.ok(r.body.task_id);
});

test('POST /tasks — no resources at all → 201 (validator inert)', async () => {
  // Legacy path: no resources means nothing to enforce. Must not 400.
  const r = await httpReq('POST', '/api/admin/tasks', {
    title: 'no-res', plan_md: 'still fine',
  });
  assert.strictEqual(r.status, 201, `body=${r.raw}`);
});

// ---- GET /mirrors/:name/required-siblings ----

test('GET required-siblings: existing mirror with declarations', async () => {
  const r = await httpReq('GET', '/api/admin/mirrors/Primary/required-siblings');
  assert.strictEqual(r.status, 200, `body=${r.raw}`);
  assert.deepStrictEqual(r.body, {
    name: 'Primary',
    required_siblings: ['ExampleResources', 'ExamplePackets'],
  });
});

test('GET required-siblings: existing mirror with empty declarations', async () => {
  const r = await httpReq('GET', '/api/admin/mirrors/ExampleResources/required-siblings');
  assert.strictEqual(r.status, 200, `body=${r.raw}`);
  assert.deepStrictEqual(r.body, { name: 'ExampleResources', required_siblings: [] });
});

test('GET required-siblings: unknown mirror → 404', async () => {
  const r = await httpReq('GET', '/api/admin/mirrors/Ghost/required-siblings');
  assert.strictEqual(r.status, 404, `body=${r.raw}`);
});

// ---- POST /mirrors/:name/required-siblings (patch API) ----

function getRequired(name) {
  const row = db.prepare('SELECT required_siblings_json FROM mirrors WHERE name = ?').get(name);
  return JSON.parse(row.required_siblings_json);
}
function setRequired(name, arr) {
  db.prepare('UPDATE mirrors SET required_siblings_json = ? WHERE name = ?')
    .run(JSON.stringify(arr), name);
}

test('patch: add existing mirror → 200, declared', async () => {
  setRequired('NoDeps', []);
  const r = await httpReq('POST', '/api/admin/mirrors/NoDeps/required-siblings', {
    add: ['ExampleResources'],
  });
  assert.strictEqual(r.status, 200, `body=${r.raw}`);
  assert.deepStrictEqual(r.body, { name: 'NoDeps', required_siblings: ['ExampleResources'] });
  assert.deepStrictEqual(getRequired('NoDeps'), ['ExampleResources']);
});

test('patch: add non-existent mirror → 400 unknown_siblings, no mutation', async () => {
  setRequired('NoDeps', ['ExampleResources']);
  const r = await httpReq('POST', '/api/admin/mirrors/NoDeps/required-siblings', {
    add: ['GhostRepo', 'ExamplePackets'],
  });
  assert.strictEqual(r.status, 400, `body=${r.raw}`);
  assert.strictEqual(r.body.error, 'unknown_siblings');
  assert.deepStrictEqual(r.body.unknown, ['GhostRepo']);
  // State untouched — atomic failure.
  assert.deepStrictEqual(getRequired('NoDeps'), ['ExampleResources']);
});

test('patch: add self → 400 self_reference', async () => {
  const r = await httpReq('POST', '/api/admin/mirrors/Primary/required-siblings', {
    add: ['Primary'],
  });
  assert.strictEqual(r.status, 400, `body=${r.raw}`);
  assert.strictEqual(r.body.error, 'self_reference');
});

test('patch: bad charset in add → 400 unknown_siblings', async () => {
  const r = await httpReq('POST', '/api/admin/mirrors/NoDeps/required-siblings', {
    add: ['../evil', 'ExampleResources'],
  });
  assert.strictEqual(r.status, 400, `body=${r.raw}`);
  assert.strictEqual(r.body.error, 'unknown_siblings');
  assert.ok(r.body.unknown.includes('../evil'));
});

test('patch: remove present + absent → 200, only present dropped', async () => {
  setRequired('NoDeps', ['ExampleResources', 'ExamplePackets']);
  const r = await httpReq('POST', '/api/admin/mirrors/NoDeps/required-siblings', {
    remove: ['ExampleResources', 'NotThere'],
  });
  assert.strictEqual(r.status, 200, `body=${r.raw}`);
  assert.deepStrictEqual(r.body.required_siblings, ['ExamplePackets']);
  assert.deepStrictEqual(getRequired('NoDeps'), ['ExamplePackets']);
});

test('patch: add + remove combined, idempotent re-add', async () => {
  setRequired('NoDeps', ['ExampleResources']);
  const r = await httpReq('POST', '/api/admin/mirrors/NoDeps/required-siblings', {
    add: ['ExampleResources', 'ExamplePackets'],  // ExampleResources already there
    remove: ['ExampleResources'],               // removed before re-add
  });
  assert.strictEqual(r.status, 200, `body=${r.raw}`);
  // After remove → [], then add → [ExampleResources, ExamplePackets]
  assert.deepStrictEqual(r.body.required_siblings, ['ExampleResources', 'ExamplePackets']);
});

test('patch: empty body → 400 empty_patch', async () => {
  const r = await httpReq('POST', '/api/admin/mirrors/NoDeps/required-siblings', {});
  assert.strictEqual(r.status, 400, `body=${r.raw}`);
  assert.strictEqual(r.body.error, 'empty patch');
});

test('patch: unknown primary → 404', async () => {
  const r = await httpReq('POST', '/api/admin/mirrors/Ghost/required-siblings', {
    add: ['Primary'],
  });
  assert.strictEqual(r.status, 404, `body=${r.raw}`);
});

test('patch: bad primary charset → 400', async () => {
  const r = await httpReq('POST', '/api/admin/mirrors/..%2Fevil/required-siblings', {
    add: ['Primary'],
  });
  // express decodes %2F to / then routes it; but `../evil` in path is caught
  // by our charset check if it reaches the handler.
  assert.ok([400, 404].includes(r.status), `body=${r.raw}`);
});
