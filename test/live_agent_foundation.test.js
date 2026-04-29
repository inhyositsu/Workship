// Unit tests for Live Agent foundation primitives (live session credential
// reservation + backend registry helpers). This slice is schema + pool
// contract only; no runtime/spawn/UI behavior.

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const Database = require('better-sqlite3');

const repoRoot = path.resolve(__dirname, '..');
const CLAUDE_MIGRATION = fs.readFileSync(
  path.join(repoRoot, 'server', 'migrations', '010-credential-pool.sql'),
  'utf8',
);
const CODEX_MIGRATION = fs.readFileSync(
  path.join(repoRoot, 'server', 'migrations', '018-codex-worker-backend.sql'),
  'utf8',
);
const FOUNDATION_MIGRATION = fs.readFileSync(
  path.join(repoRoot, 'server', 'migrations', '022-live-agent-foundation.sql'),
  'utf8',
);
const MAIN_AGENT_MIGRATION = fs.readFileSync(
  path.join(repoRoot, 'server', 'migrations', '033-main-agent-session-kind.sql'),
  'utf8',
);

const TASKS_STUB = `
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY
  );
`;
const SETTINGS_STUB = `
  CREATE TABLE settings (
    key TEXT PRIMARY KEY,
    value TEXT
  );
`;

const credentialPool = require('../server/credential_pool');
const codexPool = require('../server/codex_credential_pool');
const agentBackends = require('../server/agent_backends');

const CLAUDE_VALID = JSON.stringify({
  claudeAiOauth: {
    accessToken: 'at-live',
    refreshToken: 'rt-live',
    expiresAt: 9_999_999_999_999,
  },
});
const CLAUDE_UPDATED = JSON.stringify({
  claudeAiOauth: {
    accessToken: 'at-live2',
    refreshToken: 'rt-live2',
    expiresAt: 9_999_999_999_998,
  },
});

const CODEX_VALID = JSON.stringify({
  auth_mode: 'chatgpt',
  tokens: { refresh_token: 'rt-live' },
});
const CODEX_UPDATED = JSON.stringify({
  auth_mode: 'chatgpt',
  tokens: { refresh_token: 'rt-live2' },
});

function freshDb() {
  const d = new Database(':memory:');
  d.pragma('foreign_keys = ON');
  d.exec(SETTINGS_STUB);
  d.exec(TASKS_STUB);
  d.exec(CLAUDE_MIGRATION);
  d.exec(CODEX_MIGRATION);
  d.exec(FOUNDATION_MIGRATION);
  d.exec(MAIN_AGENT_MIGRATION);
  const seedTask = d.prepare('INSERT OR IGNORE INTO tasks (id) VALUES (?)');
  for (const t of [
    'task-1',
    'task-2',
    'task-3',
    'task-live',
    'task-live-2',
  ]) seedTask.run(t);
  return d;
}

function bindDb(d) {
  credentialPool._setDbForTest(d);
  codexPool._setDbForTest(d);
}

function hasColumn(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((r) => r.name === column);
}

const POOLS = [
  {
    name: 'claude',
    module: credentialPool,
    valid: CLAUDE_VALID,
    updated: CLAUDE_UPDATED,
    file: '/home/worker/.claude/.credentials.json',
    getSlot: 'credentials_json',
  },
  {
    name: 'codex',
    module: codexPool,
    valid: CODEX_VALID,
    updated: CODEX_UPDATED,
    file: '/home/worker/.codex/auth.json',
    getSlot: 'auth_json',
  },
];

test('migration 022 defines live agent session metadata and live_session_id on both pools', () => {
  const d = freshDb();
  const liveAgentTable = d.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='live_agent_sessions'"
  ).get();
  assert.ok(liveAgentTable, 'live_agent_sessions table should exist');
  assert.ok(hasColumn(d, 'credential_slots', 'live_session_id'), 'credential_slots.live_session_id should exist');
  assert.ok(hasColumn(d, 'codex_credential_slots', 'live_session_id'), 'codex_credential_slots.live_session_id should exist');
  assert.ok(hasColumn(d, 'live_agent_sessions', 'session_kind'), 'live_agent_sessions.session_kind should exist');
  const indexes = d.prepare(
    "SELECT name FROM pragma_index_list('credential_slots') UNION SELECT name FROM pragma_index_list('codex_credential_slots')"
  ).all().map((r) => r.name);
  assert.ok(indexes.includes('credential_slots_live_session_id_uniq'));
  assert.ok(indexes.includes('codex_credential_slots_live_session_id_uniq'));
});

for (const fixture of POOLS) {
  test(`${fixture.name}: live checkout cannot collide with task checkout`, () => {
    const d = freshDb();
    bindDb(d);

    fixture.module.upsertSlot(1, fixture.valid);
    const live = fixture.module.checkoutForLiveSession('live-collision');
    assert.ok(live, 'live session should get a slot');
    assert.strictEqual(live.id, 1);
    assert.strictEqual(fixture.module.checkout('task-live'), null);
  });

  test(`${fixture.name}: task checkout cannot take a live-bound only available slot`, () => {
    const d = freshDb();
    bindDb(d);

    fixture.module.upsertSlot(1, fixture.valid);
    const live = fixture.module.checkoutForLiveSession('live-exclusive');
    assert.strictEqual(live.id, 1);
    assert.strictEqual(fixture.module.checkout('task-1'), null);
  });

  test(`${fixture.name}: task can still use a different slot when live session is bound`, () => {
    const d = freshDb();
    bindDb(d);
    fixture.module.upsertSlot(1, fixture.valid);
    fixture.module.upsertSlot(2, fixture.valid);

    const live = fixture.module.checkoutForLiveSession('live-collision-2');
    const taskSlot = fixture.module.checkout('task-live-2');
    assert.ok(live);
    assert.ok(taskSlot);
    assert.notStrictEqual(taskSlot.id, live.id);
    assert.strictEqual(taskSlot.id, live.id === 1 ? 2 : 1);
  });

  test(`${fixture.name}: live checkin releases and clears live_session_id`, () => {
    const d = freshDb();
    bindDb(d);

    fixture.module.upsertSlot(1, fixture.valid);
    fixture.module.checkoutForLiveSession('live-release');
    fixture.module.checkinForLiveSession('live-release', fixture.updated);
    const row = fixture.module.getById(1);
    assert.strictEqual(row.status, 'idle');
    assert.strictEqual(row.task_id, null);
    assert.strictEqual(row.live_session_id, null);
    assert.strictEqual(row[fixture.getSlot], fixture.updated);
  });
}

test('agent_backends can expose auth files and manage live-session slot lifecycle for both backends', () => {
  const d = freshDb();
  bindDb(d);

  const liveSessionId = 'live-backend';
  const fixtureByBackend = {
    claude: POOLS[0],
    codex: POOLS[1],
  };

  for (const backendId of ['claude', 'codex']) {
    const fixture = fixtureByBackend[backendId];
    fixture.module.upsertSlot(1, fixture.valid);
    const got = agentBackends.checkoutForLiveSession(backendId, `${liveSessionId}-${backendId}`);
    assert.ok(got, 'live checkout should get slot');
    assert.strictEqual(got.backend.id, backendId);

    const manifest = agentBackends.authFilesForLiveSession(
      backendId,
      `${liveSessionId}-${backendId}`,
    );
    assert.strictEqual(manifest.backend, backendId);
    assert.deepStrictEqual(manifest.files[0].path, fixture.file);
    assert.strictEqual(manifest.files[0].content, fixture.valid);

    const rotated = agentBackends.rotateForLiveSession(
      backendId,
      `${liveSessionId}-${backendId}`,
      fixture.updated,
    );
    assert.ok(rotated?.ok, 'rotate should apply while session is held');

    const checkedIn = agentBackends.checkinForLiveSession(
      backendId,
      `${liveSessionId}-${backendId}`,
    );
    assert.ok(checkedIn.slot);
    const refreshed = fixture.module.getById(1);
    assert.strictEqual(refreshed.status, 'idle');
    assert.strictEqual(refreshed.live_session_id, null);
    assert.strictEqual(refreshed[fixture.getSlot], fixture.updated);
  }

  const claudeRow = credentialPool.getById(1);
  const codexRow = codexPool.getById(1);
  assert.ok(claudeRow);
  assert.ok(codexRow);
  assert.strictEqual(claudeRow.status, 'idle');
  assert.strictEqual(codexRow.status, 'idle');
});
