// Credential pool — per-CT OAuth credential allocation.
//
// Replaces the single-file broker in server/credentials.js. Each row in
// credential_slots holds one independent Claude OAuth session; dispatcher
// checks one out per task so concurrent CTs never share a refreshToken
// (Anthropic rotates it on every refresh, single-use).
//
// All operations are synchronous (better-sqlite3). Writes run inside
// transactions; `checkout` specifically uses BEGIN IMMEDIATE to avoid a
// SELECT-then-UPDATE race between two concurrent dispatcher triggers.
//
// JSON shape (CT-native, pass-through):
//   { "claudeAiOauth": { "accessToken":..., "refreshToken":..., "expiresAt":..., ... } }

const { db: defaultDb } = require('./db');

// Tests can inject an in-memory better-sqlite3 Database via _setDbForTest.
// Production code always uses the module-level singleton from ./db.
let db = defaultDb;
function _setDbForTest(newDb) { db = newDb; }
function _restoreDb() { db = defaultDb; }

function nowSec() { return Math.floor(Date.now() / 1000); }

// Parse + structural validate a credentials JSON blob. Throws on any
// problem. Returns the parsed object (with its expiresAt surfaced).
function parseAndValidate(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('credentials JSON is empty');
  }
  let obj;
  try { obj = JSON.parse(raw); }
  catch (e) { throw new Error(`invalid JSON: ${e.message}`); }
  const oauth = obj && obj.claudeAiOauth;
  if (!oauth || typeof oauth !== 'object') {
    throw new Error('missing claudeAiOauth top-level key');
  }
  if (typeof oauth.refreshToken !== 'string' || !oauth.refreshToken) {
    throw new Error('missing claudeAiOauth.refreshToken');
  }
  return obj;
}

function expiresAtMsOf(obj) {
  const v = obj && obj.claudeAiOauth && obj.claudeAiOauth.expiresAt;
  return (typeof v === 'number' && v > 0) ? v : null;
}

// ── read -------------------------------------------------------------
function list() {
  return db.prepare(`
    SELECT id, status, task_id, live_session_id, credentials_json, expires_at,
           last_used_at, last_rotated_at, note, created_at, updated_at
    FROM credential_slots ORDER BY id ASC
  `).all();
}

function getByTaskId(taskId) {
  if (!taskId) return null;
  return db.prepare(`
    SELECT id, status, task_id, live_session_id, credentials_json, expires_at,
           last_used_at, last_rotated_at, note, created_at, updated_at
    FROM credential_slots WHERE task_id = ?
  `).get(taskId) || null;
}

function getByLiveSessionId(liveSessionId) {
  if (!liveSessionId) return null;
  return db.prepare(`
    SELECT id, status, task_id, live_session_id, credentials_json, expires_at,
           last_used_at, last_rotated_at, note, created_at, updated_at
    FROM credential_slots WHERE live_session_id = ?
  `).get(liveSessionId) || null;
}

function getById(slotId) {
  return db.prepare(`
    SELECT id, status, task_id, live_session_id, credentials_json, expires_at,
           last_used_at, last_rotated_at, note, created_at, updated_at
    FROM credential_slots WHERE id = ?
  `).get(slotId) || null;
}

function countIdle() {
  return db.prepare(
    `SELECT COUNT(*) AS c FROM credential_slots WHERE status = 'idle' AND task_id IS NULL AND live_session_id IS NULL`
  ).get().c;
}

// ── write ------------------------------------------------------------

// Atomic: grab one idle slot, mark it in-use, bind to taskId, return row.
// Returns null when no idle slot available. Concurrent callers are serialized
// by BEGIN IMMEDIATE: whoever hits the write lock first wins; the loser either
// picks a different slot on retry or sees no rows.
function checkout(taskId) {
  if (!taskId) throw new Error('checkout: taskId required');
  const tx = db.transaction(() => {
    const slot = db.prepare(`
      SELECT id FROM credential_slots
      WHERE status = 'idle' AND task_id IS NULL AND live_session_id IS NULL
      ORDER BY COALESCE(last_used_at, 0) ASC, id ASC
      LIMIT 1
    `).get();
    if (!slot) return null;
    const now = nowSec();
    const r = db.prepare(`
      UPDATE credential_slots
      SET status = 'in-use', task_id = ?, last_used_at = ?, updated_at = ?
      WHERE id = ? AND status = 'idle' AND task_id IS NULL AND live_session_id IS NULL
    `).run(taskId, now, now, slot.id);
    if (r.changes !== 1) return null;  // lost race; caller can retry next tick
    return getById(slot.id);
  });
  // better-sqlite3 transactions support an `immediate` variant that issues
  // BEGIN IMMEDIATE, acquiring the write lock up-front so concurrent writers
  // serialize cleanly instead of racing and one hitting SQLITE_BUSY.
  return tx.immediate();
}

function checkoutForLiveSession(liveSessionId) {
  if (!liveSessionId) throw new Error('checkoutForLiveSession: liveSessionId required');
  const tx = db.transaction(() => {
    const slot = db.prepare(`
      SELECT id FROM credential_slots
      WHERE status = 'idle' AND task_id IS NULL AND live_session_id IS NULL
      ORDER BY COALESCE(last_used_at, 0) ASC, id ASC
      LIMIT 1
    `).get();
    if (!slot) return null;
    const now = nowSec();
    const r = db.prepare(`
      UPDATE credential_slots
      SET status = 'in-use', live_session_id = ?, last_used_at = ?, updated_at = ?
      WHERE id = ? AND status = 'idle' AND task_id IS NULL AND live_session_id IS NULL
    `).run(liveSessionId, now, now, slot.id);
    if (r.changes !== 1) return null;  // lost race; caller can retry next tick
    return getById(slot.id);
  });
  return tx.immediate();
}

// Return slot to the pool. If newRawJson is provided and parses cleanly,
// rotate the slot's credentials (update expires_at + last_rotated_at).
// If it's provided but malformed, keep the previous credentials (the
// slot is still usable this way; a bad JSON blob shouldn't kill a slot).
function checkin(slotId, newRawJson = null) {
  const tx = db.transaction(() => {
    const slot = getById(slotId);
    if (!slot) throw new Error(`checkin: slot ${slotId} not found`);
    const now = nowSec();
    let credentialsJson = slot.credentials_json;
    let expiresAt = slot.expires_at;
    let lastRotatedAt = slot.last_rotated_at;
    if (newRawJson != null) {
      try {
        const obj = parseAndValidate(newRawJson);
        credentialsJson = newRawJson;
        const ex = expiresAtMsOf(obj);
        if (ex) expiresAt = ex;
        lastRotatedAt = now;
      } catch (e) {
        console.warn(`[credential_pool] checkin slot=${slotId}: kept prior credentials (${e.message})`);
      }
    }
    db.prepare(`
      UPDATE credential_slots
      SET status = 'idle', task_id = NULL, live_session_id = NULL,
          credentials_json = ?, expires_at = ?,
          last_rotated_at = ?, updated_at = ?
      WHERE id = ?
    `).run(credentialsJson, expiresAt, lastRotatedAt, now, slotId);
  });
  tx();
}

function checkinForLiveSession(liveSessionId, newRawJson = null) {
  if (!liveSessionId) throw new Error('checkinForLiveSession: liveSessionId required');
  const tx = db.transaction(() => {
    const slot = getByLiveSessionId(liveSessionId);
    if (!slot) throw new Error(`checkinForLiveSession: no slot for session ${liveSessionId}`);
    const now = nowSec();
    let credentialsJson = slot.credentials_json;
    let expiresAt = slot.expires_at;
    let lastRotatedAt = slot.last_rotated_at;
    if (newRawJson != null) {
      try {
        const obj = parseAndValidate(newRawJson);
        credentialsJson = newRawJson;
        const ex = expiresAtMsOf(obj);
        if (ex) expiresAt = ex;
        lastRotatedAt = now;
      } catch (e) {
        console.warn(`[credential_pool] checkinForLiveSession session=${liveSessionId}: kept prior credentials (${e.message})`);
      }
    }
    db.prepare(`
      UPDATE credential_slots
      SET status = 'idle', task_id = NULL, live_session_id = NULL,
          credentials_json = ?, expires_at = ?,
          last_rotated_at = ?, updated_at = ?
      WHERE id = ?
    `).run(credentialsJson, expiresAt, lastRotatedAt, now, slot.id);
  });
  tx();
}

// Mark a slot dead. By default refuses to clobber an in-use slot (would
// break the live CT's next /credentials fetch). Pass `force=true` to
// override — meaningful when the operator has verified the CT's
// credential is actually rejected by Anthropic (401 in worker logs) and
// wants to take it out of rotation immediately even though a task still
// holds it.
function markDead(slotId, reason, { force = false } = {}) {
  const slot = getById(slotId);
  if (!slot) throw new Error(`markDead: slot ${slotId} not found`);
  if (slot.status === 'in-use' && !force) {
    const holder = slot.task_id || `live session ${slot.live_session_id}`;
    throw new Error(
      `markDead: slot ${slotId} is in-use by ${holder}; ` +
      `release it first or pass force=true`
    );
  }
  const now = nowSec();
  db.prepare(`
    UPDATE credential_slots
    SET status = 'dead', task_id = NULL, note = ?, updated_at = ?
    WHERE id = ?
  `).run(reason || null, now, slotId);
}

// Write new credentials into a slot without changing its status/task_id.
// Used when a runtime needs to persist CT-side OAuth rotation while keeping
// ownership unchanged. Silently no-ops on malformed/empty input so a bad
// snapshot doesn't corrupt a working slot.
function rotateSlot(slotId, newRawJson) {
  if (newRawJson == null || newRawJson === '') return false;
  let obj;
  try { obj = parseAndValidate(newRawJson); }
  catch (e) {
    console.warn(`[credential_pool] rotateSlot slot=${slotId}: bad JSON ignored (${e.message})`);
    return false;
  }
  const now = nowSec();
  const expiresAt = expiresAtMsOf(obj);
  const r = db.prepare(`
    UPDATE credential_slots
    SET credentials_json = ?, expires_at = ?, last_rotated_at = ?, updated_at = ?
    WHERE id = ?
  `).run(newRawJson, expiresAt, now, now, slotId);
  return r.changes === 1;
}

// Admin-initiated: overwrite a slot's credentials from a user-supplied JSON
// blob. Only legal when slot is empty/dead/idle (never while in-use — admin
// should not silently pull the rug on a live task). Sets status='idle'.
function upsertSlot(slotId, rawJson) {
  const obj = parseAndValidate(rawJson);
  const now = nowSec();
  const expiresAt = expiresAtMsOf(obj);
  const tx = db.transaction(() => {
    const slot = getById(slotId);
    if (!slot) throw new Error(`upsertSlot: slot ${slotId} does not exist`);
    if (slot.status === 'in-use') {
      const holder = slot.task_id || `live session ${slot.live_session_id}`;
      throw new Error(`upsertSlot: slot ${slotId} is in-use by ${holder}; wait for slot release`);
    }
    db.prepare(`
      UPDATE credential_slots
      SET status = 'idle', task_id = NULL, live_session_id = NULL,
          credentials_json = ?, expires_at = ?,
          last_rotated_at = ?, note = NULL, updated_at = ?
      WHERE id = ?
    `).run(rawJson, expiresAt, now, now, slotId);
  });
  tx();
}

module.exports = {
  list, getByTaskId, getByLiveSessionId, getById, countIdle,
  checkout, checkoutForLiveSession,
  checkin, checkinForLiveSession, markDead, upsertSlot, rotateSlot,
  parseAndValidate, expiresAtMsOf,
  _setDbForTest, _restoreDb,
};
