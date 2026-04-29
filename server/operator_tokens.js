const crypto = require('node:crypto');
const { db } = require('./db');

const DEFAULT_OPERATOR_TOKEN_TTL_SEC = 8 * 3600;
const MAX_EVENT_KIND_LEN = 80;
const MAX_BODY_MD_LEN = 16 * 1024;
const MAX_PAYLOAD_JSON_LEN = 16 * 1024;
const TERMINAL_SESSION_STATUSES = new Set(['stopped', 'failed']);

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function normalizeToken(token) {
  return String(token || '').trim();
}

function hashOperatorToken(token) {
  const normalized = normalizeToken(token);
  if (!normalized) return '';
  return `sha256:${crypto.createHash('sha256').update(normalized).digest('hex')}`;
}

function getSessionById(sessionId) {
  return db.prepare('SELECT * FROM live_agent_sessions WHERE id = ?').get(sessionId);
}

function getSessionByTokenHash(tokenHash) {
  return db.prepare('SELECT * FROM live_agent_sessions WHERE operator_token_hash = ? LIMIT 1').get(tokenHash);
}

function mintOperatorToken(sessionId, ttlSec = DEFAULT_OPERATOR_TOKEN_TTL_SEC) {
  const session = getSessionById(sessionId);
  if (!session) {
    const err = new Error('operator token session not found');
    err.code = 'NOT_FOUND';
    throw err;
  }
  if (session.session_kind !== 'main-agent') {
    const err = new Error('operator token requires a main-agent session');
    err.code = 'BAD_SESSION_KIND';
    throw err;
  }
  if (TERMINAL_SESSION_STATUSES.has(session.status)) {
    const err = new Error('operator token requires an active session');
    err.code = 'TERMINAL_SESSION';
    throw err;
  }

  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = nowSec() + Math.max(1, Math.floor(Number(ttlSec) || 0));
  db.prepare(`
    UPDATE live_agent_sessions
    SET operator_token_hash = ?,
        operator_token_expires_at = ?,
        operator_token_revoked_at = NULL,
        updated_at = ?
    WHERE id = ? AND session_kind = 'main-agent'
  `).run(hashOperatorToken(token), expiresAt, nowSec(), sessionId);
  return { token, expiresAt };
}

function verifyOperatorToken(token) {
  const normalized = normalizeToken(token);
  if (!normalized) {
    return { ok: false, reason: 'missing' };
  }

  const tokenHash = hashOperatorToken(normalized);
  const session = getSessionByTokenHash(tokenHash);
  if (!session) {
    return { ok: false, reason: 'invalid' };
  }
  if (session.session_kind !== 'main-agent') {
    return { ok: false, reason: 'wrong_kind' };
  }
  if (TERMINAL_SESSION_STATUSES.has(session.status)) {
    return { ok: false, reason: 'terminal' };
  }
  if (session.operator_token_revoked_at) {
    return { ok: false, reason: 'revoked' };
  }
  if (Number(session.operator_token_expires_at || 0) <= nowSec()) {
    return { ok: false, reason: 'expired' };
  }

  return { ok: true, reason: 'ok', session };
}

function revokeOperatorToken(sessionId, reason = '') {
  const now = nowSec();
  const session = getSessionById(sessionId);
  if (!session || session.session_kind !== 'main-agent') return { ok: false, reason: 'not_main_agent' };
  const alreadyRevoked = Boolean(session.operator_token_revoked_at);
  db.prepare(`
    UPDATE live_agent_sessions
    SET operator_token_revoked_at = COALESCE(operator_token_revoked_at, ?),
        updated_at = ?
    WHERE id = ? AND session_kind = 'main-agent'
  `).run(now, now, sessionId);
  if (reason && !alreadyRevoked) {
    try {
      recordOperatorEvent(sessionId, 'operator_token_revoked', reason, { reason });
    } catch {}
  }
  return { ok: true, reason: 'ok' };
}

function normalizeEventKind(kind) {
  const text = String(kind || '').trim().toLowerCase();
  if (!text) {
    const err = new Error('event kind required');
    err.code = 'INVALID_KIND';
    throw err;
  }
  if (text.length > MAX_EVENT_KIND_LEN) {
    const err = new Error('event kind too long');
    err.code = 'INVALID_KIND';
    throw err;
  }
  if (!/^[a-z0-9][a-z0-9_.:-]*$/.test(text)) {
    const err = new Error('event kind has invalid characters');
    err.code = 'INVALID_KIND';
    throw err;
  }
  return text;
}

function normalizeBodyMd(bodyMd) {
  const text = String(bodyMd || '');
  if (text.length > MAX_BODY_MD_LEN) {
    const err = new Error('body_md too long');
    err.code = 'BODY_TOO_LONG';
    throw err;
  }
  return text;
}

function normalizePayload(payload) {
  if (payload === undefined) return {};
  if (payload === null) return {};
  if (typeof payload !== 'object' || Array.isArray(payload)) {
    const err = new Error('payload must be an object');
    err.code = 'INVALID_PAYLOAD';
    throw err;
  }
  return payload;
}

function recordOperatorEvent(sessionId, kind, bodyMd = '', payload = {}) {
  const session = getSessionById(sessionId);
  if (!session) {
    const err = new Error('operator session not found');
    err.code = 'NOT_FOUND';
    throw err;
  }
  if (session.session_kind !== 'main-agent') {
    const err = new Error('operator events require a main-agent session');
    err.code = 'BAD_SESSION_KIND';
    throw err;
  }

  const normalizedKind = normalizeEventKind(kind);
  const normalizedBodyMd = normalizeBodyMd(bodyMd);
  const normalizedPayload = normalizePayload(payload);
  const payloadJson = JSON.stringify(normalizedPayload);
  if (payloadJson.length > MAX_PAYLOAD_JSON_LEN) {
    const err = new Error('payload too large');
    err.code = 'PAYLOAD_TOO_LARGE';
    throw err;
  }

  const createdAt = nowSec();
  db.prepare(`
    INSERT INTO live_agent_session_events
      (session_id, kind, body_md, payload_json, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(sessionId, normalizedKind, normalizedBodyMd, payloadJson, createdAt);
  return { ok: true, created_at: createdAt };
}

module.exports = {
  DEFAULT_OPERATOR_TOKEN_TTL_SEC,
  hashOperatorToken,
  mintOperatorToken,
  verifyOperatorToken,
  revokeOperatorToken,
  recordOperatorEvent,
};
