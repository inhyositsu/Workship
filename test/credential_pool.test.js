// Unit tests for server/credential_pool.js — uses in-memory SQLite so
// tests don't touch the real data/workship.db. Applies migration 010's
// schema, exercises checkout/checkin/markDead/upsertSlot/rotateSlot.
//
// NOTE on concurrency coverage: better-sqlite3 is synchronous, so true
// in-process concurrency from a single test runner cannot be simulated —
// two sequential checkouts will always observe each other's UPDATE. The
// transactional safety claimed by credential_pool.checkout
// (BEGIN IMMEDIATE) therefore is not directly exercised here. The
// credential_slots_task_id_uniq UNIQUE index is the last line of defence
// and IS tested below ('task_id uniqueness'). To stress true concurrent
// CT dispatch, drive multiple node processes against a single DB file
// (out of scope for a unit test).
//
// Run: node --test test/credential_pool.test.js

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const Database = require('better-sqlite3');

const pool = require('../server/credential_pool');

const MIGRATION_SQL = fs.readFileSync(
  path.join(__dirname, '..', 'server', 'migrations', '010-credential-pool.sql'),
  'utf8',
);

// The migration references tasks(id); create a minimal stub tasks table so
// the FOREIGN KEY clause is satisfied by sqlite. (We don't actually insert
// matching rows — task_id is a free-form string in these tests.)
const TASKS_STUB = `
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY
  );
`;

function freshDb() {
  const d = new Database(':memory:');
  d.pragma('foreign_keys = ON');
  d.exec(TASKS_STUB);
  d.exec(MIGRATION_SQL);
  d.exec(`
    ALTER TABLE credential_slots ADD COLUMN live_session_id TEXT;
    CREATE UNIQUE INDEX credential_slots_live_session_id_uniq
      ON credential_slots(live_session_id) WHERE live_session_id IS NOT NULL;
  `);
  // Pre-insert stub task rows so FK credential_slots.task_id → tasks(id)
  // is satisfied for any checkout using these canned ids.
  const ins = d.prepare('INSERT OR IGNORE INTO tasks (id) VALUES (?)');
  for (const id of ['task-a', 'task-b', 'task-c', 'task-x', 'task-xyz', 'dup-task']) {
    ins.run(id);
  }
  return d;
}

const VALID_RAW = JSON.stringify({
  claudeAiOauth: {
    accessToken: 'at-xyz',
    refreshToken: 'rt-xyz',
    expiresAt: 9_999_999_999_000,
    scopes: ['user:inference'],
    subscriptionType: 'max',
  },
});

function seedSlot(d, id, raw = VALID_RAW) {
  pool._setDbForTest(d);
  pool.upsertSlot(id, raw);
}

// Insert a stub tasks row so FK credential_slots.task_id → tasks(id) holds.
function seedTask(d, taskId) {
  d.prepare('INSERT OR IGNORE INTO tasks (id) VALUES (?)').run(taskId);
}

test('migration pre-seeds 10 empty slots', () => {
  const d = freshDb();
  pool._setDbForTest(d);
  const rows = pool.list();
  assert.strictEqual(rows.length, 10);
  assert.ok(rows.every(r => r.status === 'empty'));
  assert.ok(rows.every(r => r.credentials_json === null));
});

test('upsertSlot validates JSON + flips empty→idle', () => {
  const d = freshDb();
  pool._setDbForTest(d);
  pool.upsertSlot(1, VALID_RAW);
  const row = pool.getById(1);
  assert.strictEqual(row.status, 'idle');
  assert.strictEqual(row.credentials_json, VALID_RAW);
  assert.strictEqual(row.expires_at, 9_999_999_999_000);
  assert.strictEqual(row.task_id, null);
});

test('upsertSlot rejects malformed JSON', () => {
  const d = freshDb();
  pool._setDbForTest(d);
  assert.throws(() => pool.upsertSlot(1, 'not json'), /invalid JSON/);
  assert.throws(() => pool.upsertSlot(1, '{}'), /claudeAiOauth/);
  assert.throws(
    () => pool.upsertSlot(1, JSON.stringify({ claudeAiOauth: {} })),
    /refreshToken/,
  );
});

test('upsertSlot refuses to overwrite in-use slot', () => {
  const d = freshDb();
  seedSlot(d, 1);
  const slot = pool.checkout('task-a');
  assert.strictEqual(slot.id, 1);
  assert.throws(() => pool.upsertSlot(1, VALID_RAW), /in-use/);
});

test('checkout returns null when no idle slot', () => {
  const d = freshDb();
  pool._setDbForTest(d);
  // all 10 rows are empty (never filled), so none idle
  assert.strictEqual(pool.checkout('task-x'), null);
});

test('checkout picks idle slot, marks in-use + binds task_id', () => {
  const d = freshDb();
  seedSlot(d, 3);
  const slot = pool.checkout('task-a');
  assert.strictEqual(slot.id, 3);
  assert.strictEqual(slot.status, 'in-use');
  assert.strictEqual(slot.task_id, 'task-a');
  assert.ok(slot.last_used_at > 0);
});

test('sequential checkouts on a populated pool pick different slots', () => {
  // Sequential, not concurrent (see top-of-file NOTE). This only verifies
  // that each UPDATE is observed by the next SELECT — a trivial requirement
  // that a naive implementation would also satisfy. The real race safety
  // lives in the UNIQUE index test below.
  const d = freshDb();
  seedSlot(d, 1);
  seedSlot(d, 2);
  const a = pool.checkout('task-a');
  const b = pool.checkout('task-b');
  assert.ok(a && b);
  assert.notStrictEqual(a.id, b.id);
  // Third request hits empty pool → null.
  assert.strictEqual(pool.checkout('task-c'), null);
});

test('checkout skips non-idle slots (in-use / empty / dead)', () => {
  // Race semantics proxy: even if SELECT ran before UPDATE elsewhere, the
  // WHERE clause on checkout's UPDATE (status='idle' AND task_id IS NULL)
  // must refuse to bind slots that changed state under it. Here we
  // pre-populate the pool with a mix and confirm only the idle one is
  // chosen, and once all idle are taken the next call returns null.
  const d = freshDb();
  seedSlot(d, 1);          // idle
  seedSlot(d, 2);          // idle → will be flipped manually
  seedSlot(d, 3);          // idle → will be flipped manually
  // Manually simulate: slot 2 already in-use by someone else, slot 3 dead.
  d.prepare(`INSERT OR IGNORE INTO tasks (id) VALUES ('other-task')`).run();
  d.prepare(`UPDATE credential_slots SET status = 'in-use', task_id = 'other-task' WHERE id = 2`).run();
  d.prepare(`UPDATE credential_slots SET status = 'dead' WHERE id = 3`).run();
  // Only slot 1 is legitimately idle.
  const picked = pool.checkout('task-a');
  assert.strictEqual(picked.id, 1);
  // Nothing else available.
  assert.strictEqual(pool.checkout('task-b'), null);
});

test('task_id uniqueness is enforced at SQL level', () => {
  const d = freshDb();
  seedSlot(d, 1);
  seedSlot(d, 2);
  pool.checkout('dup-task');
  // Forcibly try to bind the same task to a second slot — UNIQUE index
  // must reject.
  assert.throws(
    () => d.prepare(`UPDATE credential_slots SET task_id = ?, status = 'in-use' WHERE id = 2`)
           .run('dup-task'),
    /UNIQUE/,
  );
});

test('checkin returns slot to idle, rotates credentials when fresh JSON provided', () => {
  const d = freshDb();
  seedSlot(d, 1);
  const slot = pool.checkout('task-a');
  const newRaw = JSON.stringify({
    claudeAiOauth: {
      accessToken: 'at-new', refreshToken: 'rt-new',
      expiresAt: 9_999_999_999_999,
    },
  });
  pool.checkin(slot.id, newRaw);
  const after = pool.getById(1);
  assert.strictEqual(after.status, 'idle');
  assert.strictEqual(after.task_id, null);
  assert.strictEqual(after.credentials_json, newRaw);
  assert.strictEqual(after.expires_at, 9_999_999_999_999);
  assert.ok(after.last_rotated_at > 0);
});

test('checkin with null keeps previous credentials', () => {
  const d = freshDb();
  seedSlot(d, 1);
  const slot = pool.checkout('task-a');
  const prior = pool.getById(1).credentials_json;
  pool.checkin(slot.id, null);
  const after = pool.getById(1);
  assert.strictEqual(after.status, 'idle');
  assert.strictEqual(after.credentials_json, prior);
});

test('checkin with malformed JSON preserves previous credentials', () => {
  const d = freshDb();
  seedSlot(d, 1);
  const slot = pool.checkout('task-a');
  const prior = pool.getById(1).credentials_json;
  pool.checkin(slot.id, 'not json at all');
  const after = pool.getById(1);
  assert.strictEqual(after.status, 'idle');
  assert.strictEqual(after.credentials_json, prior);
});

test('markDead flips idle/empty slot', () => {
  const d = freshDb();
  seedSlot(d, 1);
  pool.markDead(1, 'test reason');
  const row = pool.getById(1);
  assert.strictEqual(row.status, 'dead');
  assert.strictEqual(row.note, 'test reason');
  assert.strictEqual(row.task_id, null);
});

test('markDead refuses in-use slot without force', () => {
  const d = freshDb();
  seedSlot(d, 1);
  pool.checkout('task-a');
  assert.throws(() => pool.markDead(1, 'reason'), /in-use/);
  const row = pool.getById(1);
  assert.strictEqual(row.status, 'in-use');
  assert.strictEqual(row.task_id, 'task-a');
});

test('markDead with force=true overrides in-use guard', () => {
  const d = freshDb();
  seedSlot(d, 1);
  pool.checkout('task-a');
  pool.markDead(1, 'forced', { force: true });
  const row = pool.getById(1);
  assert.strictEqual(row.status, 'dead');
  assert.strictEqual(row.task_id, null);
  assert.strictEqual(row.note, 'forced');
});

test('rotateSlot updates credentials without changing status/task_id', () => {
  const d = freshDb();
  seedSlot(d, 1);
  pool.checkout('task-a');
  const newRaw = JSON.stringify({
    claudeAiOauth: {
      accessToken: 'at-rot', refreshToken: 'rt-rot',
      expiresAt: 8_888_888_888_888,
    },
  });
  const ok = pool.rotateSlot(1, newRaw);
  assert.strictEqual(ok, true);
  const row = pool.getById(1);
  assert.strictEqual(row.status, 'in-use');        // unchanged
  assert.strictEqual(row.task_id, 'task-a');       // unchanged
  assert.strictEqual(row.credentials_json, newRaw);
  assert.strictEqual(row.expires_at, 8_888_888_888_888);
  assert.ok(row.last_rotated_at > 0);
});

test('rotateSlot silently no-ops on null / empty / malformed', () => {
  const d = freshDb();
  seedSlot(d, 1);
  pool.checkout('task-a');
  const before = pool.getById(1).credentials_json;
  assert.strictEqual(pool.rotateSlot(1, null), false);
  assert.strictEqual(pool.rotateSlot(1, ''), false);
  assert.strictEqual(pool.rotateSlot(1, 'garbage'), false);
  assert.strictEqual(pool.getById(1).credentials_json, before);
});

test('getByTaskId locates the slot bound to a task', () => {
  const d = freshDb();
  seedSlot(d, 5);
  pool.checkout('task-xyz');
  const row = pool.getByTaskId('task-xyz');
  assert.ok(row);
  assert.strictEqual(row.id, 5);
  assert.strictEqual(pool.getByTaskId('never-existed'), null);
});

test('countIdle reflects current pool state', () => {
  const d = freshDb();
  pool._setDbForTest(d);
  assert.strictEqual(pool.countIdle(), 0);
  seedSlot(d, 1);
  seedSlot(d, 2);
  assert.strictEqual(pool.countIdle(), 2);
  pool.checkout('task-a');
  assert.strictEqual(pool.countIdle(), 1);
});
