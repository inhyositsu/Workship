// Codex credential pool — per-CT auth.json allocation.
//
// Mirrors credential_pool.js but stores Codex CLI's ~/.codex/auth.json.
// Each slot is an independent ChatGPT login/session or API-key auth file.
// The worker receives the raw JSON and writes it to /home/worker/.codex/auth.json.

const { db: defaultDb } = require('./db');

let db = defaultDb;
function _setDbForTest(newDb) { db = newDb; }
function _restoreDb() { db = defaultDb; }

function nowSec() { return Math.floor(Date.now() / 1000); }

function parseAndValidate(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error('auth JSON is empty');
  }
  let obj;
  try { obj = JSON.parse(raw); }
  catch (e) { throw new Error(`invalid JSON: ${e.message}`); }

  const mode = obj && obj.auth_mode;
  if (typeof mode !== 'string' || !mode) {
    throw new Error('missing auth_mode');
  }

  const hasChatGptTokens = obj.tokens &&
    typeof obj.tokens === 'object' &&
    typeof obj.tokens.refresh_token === 'string' &&
    obj.tokens.refresh_token;
  const hasApiKey = typeof obj.OPENAI_API_KEY === 'string' && obj.OPENAI_API_KEY;
  const hasApiKeyObject = obj.OPENAI_API_KEY &&
    typeof obj.OPENAI_API_KEY === 'object' &&
    Object.keys(obj.OPENAI_API_KEY).length > 0;

  if (!hasChatGptTokens && !hasApiKey && !hasApiKeyObject) {
    throw new Error('missing tokens.refresh_token or OPENAI_API_KEY');
  }
  return obj;
}

function list() {
  return db.prepare(`
    SELECT id, status, task_id, live_session_id, auth_json,
           last_used_at, last_rotated_at, note, created_at, updated_at
    FROM codex_credential_slots ORDER BY id ASC
  `).all();
}

function getByTaskId(taskId) {
  if (!taskId) return null;
  return db.prepare(`
    SELECT id, status, task_id, live_session_id, auth_json,
           last_used_at, last_rotated_at, note, created_at, updated_at
    FROM codex_credential_slots WHERE task_id = ?
  `).get(taskId) || null;
}

function getByLiveSessionId(liveSessionId) {
  if (!liveSessionId) return null;
  return db.prepare(`
    SELECT id, status, task_id, live_session_id, auth_json,
           last_used_at, last_rotated_at, note, created_at, updated_at
    FROM codex_credential_slots WHERE live_session_id = ?
  `).get(liveSessionId) || null;
}

function getById(slotId) {
  return db.prepare(`
    SELECT id, status, task_id, live_session_id, auth_json,
           last_used_at, last_rotated_at, note, created_at, updated_at
    FROM codex_credential_slots WHERE id = ?
  `).get(slotId) || null;
}

function countIdle() {
  return db.prepare(
    `SELECT COUNT(*) AS c FROM codex_credential_slots WHERE status = 'idle' AND task_id IS NULL AND live_session_id IS NULL`
  ).get().c;
}

function checkout(taskId) {
  if (!taskId) throw new Error('checkout: taskId required');
  const tx = db.transaction(() => {
    const slot = db.prepare(`
      SELECT id FROM codex_credential_slots
      WHERE status = 'idle' AND task_id IS NULL AND live_session_id IS NULL
      ORDER BY COALESCE(last_used_at, 0) ASC, id ASC
      LIMIT 1
    `).get();
    if (!slot) return null;
    const now = nowSec();
    const r = db.prepare(`
      UPDATE codex_credential_slots
      SET status = 'in-use', task_id = ?, last_used_at = ?, updated_at = ?
      WHERE id = ? AND status = 'idle' AND task_id IS NULL AND live_session_id IS NULL
    `).run(taskId, now, now, slot.id);
    if (r.changes !== 1) return null;
    return getById(slot.id);
  });
  return tx.immediate();
}

function checkoutForLiveSession(liveSessionId) {
  if (!liveSessionId) throw new Error('checkoutForLiveSession: liveSessionId required');
  const tx = db.transaction(() => {
    const slot = db.prepare(`
      SELECT id FROM codex_credential_slots
      WHERE status = 'idle' AND task_id IS NULL AND live_session_id IS NULL
      ORDER BY COALESCE(last_used_at, 0) ASC, id ASC
      LIMIT 1
    `).get();
    if (!slot) return null;
    const now = nowSec();
    const r = db.prepare(`
      UPDATE codex_credential_slots
      SET status = 'in-use', live_session_id = ?, last_used_at = ?, updated_at = ?
      WHERE id = ? AND status = 'idle' AND task_id IS NULL AND live_session_id IS NULL
    `).run(liveSessionId, now, now, slot.id);
    if (r.changes !== 1) return null;
    return getById(slot.id);
  });
  return tx.immediate();
}

function checkin(slotId, newRawJson = null) {
  const tx = db.transaction(() => {
    const slot = getById(slotId);
    if (!slot) throw new Error(`checkin: slot ${slotId} not found`);
    const now = nowSec();
    let authJson = slot.auth_json;
    let lastRotatedAt = slot.last_rotated_at;
    if (newRawJson != null) {
      try {
        parseAndValidate(newRawJson);
        authJson = newRawJson;
        lastRotatedAt = now;
      } catch (e) {
        console.warn(`[codex_credential_pool] checkin slot=${slotId}: kept prior auth (${e.message})`);
      }
    }
    db.prepare(`
      UPDATE codex_credential_slots
      SET status = 'idle', task_id = NULL, live_session_id = NULL,
          auth_json = ?, last_rotated_at = ?, updated_at = ?
      WHERE id = ?
    `).run(authJson, lastRotatedAt, now, slotId);
  });
  tx();
}

function checkinForLiveSession(liveSessionId, newRawJson = null) {
  if (!liveSessionId) throw new Error('checkinForLiveSession: liveSessionId required');
  const tx = db.transaction(() => {
    const slot = getByLiveSessionId(liveSessionId);
    if (!slot) throw new Error(`checkinForLiveSession: no slot for session ${liveSessionId}`);
    const now = nowSec();
    let authJson = slot.auth_json;
    let lastRotatedAt = slot.last_rotated_at;
    if (newRawJson != null) {
      try {
        parseAndValidate(newRawJson);
        authJson = newRawJson;
        lastRotatedAt = now;
      } catch (e) {
        console.warn(`[codex_credential_pool] checkinForLiveSession session=${liveSessionId}: kept prior auth (${e.message})`);
      }
    }
    db.prepare(`
      UPDATE codex_credential_slots
      SET status = 'idle', task_id = NULL, live_session_id = NULL,
          auth_json = ?, last_rotated_at = ?, updated_at = ?
      WHERE id = ?
    `).run(authJson, lastRotatedAt, now, slot.id);
  });
  tx();
}

function rotateSlot(slotId, newRawJson) {
  if (newRawJson == null || newRawJson === '') return false;
  try { parseAndValidate(newRawJson); }
  catch (e) {
    console.warn(`[codex_credential_pool] rotateSlot slot=${slotId}: bad JSON ignored (${e.message})`);
    return false;
  }
  const now = nowSec();
  const r = db.prepare(`
    UPDATE codex_credential_slots
    SET auth_json = ?, last_rotated_at = ?, updated_at = ?
    WHERE id = ?
  `).run(newRawJson, now, now, slotId);
  return r.changes === 1;
}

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
    UPDATE codex_credential_slots
    SET status = 'dead', task_id = NULL, note = ?, updated_at = ?
    WHERE id = ?
  `).run(reason || null, now, slotId);
}

function upsertSlot(slotId, rawJson) {
  parseAndValidate(rawJson);
  const now = nowSec();
  const tx = db.transaction(() => {
    const slot = getById(slotId);
    if (!slot) throw new Error(`upsertSlot: slot ${slotId} does not exist`);
    if (slot.status === 'in-use') {
      const holder = slot.task_id || `live session ${slot.live_session_id}`;
      throw new Error(`upsertSlot: slot ${slotId} is in-use by ${holder}; wait for slot release`);
    }
    db.prepare(`
      UPDATE codex_credential_slots
      SET status = 'idle', task_id = NULL, live_session_id = NULL,
          auth_json = ?, last_rotated_at = ?, note = NULL, updated_at = ?
      WHERE id = ?
    `).run(rawJson, now, now, slotId);
  });
  tx();
}

module.exports = {
  list, getByTaskId, getByLiveSessionId, getById, countIdle,
  checkout, checkoutForLiveSession,
  checkin, checkinForLiveSession, markDead, upsertSlot, rotateSlot,
  parseAndValidate,
  _setDbForTest, _restoreDb,
};
