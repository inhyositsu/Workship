const crypto = require('node:crypto');
const { db } = require('./db');

const COOKIE_NAME = 'workship_ui_session';
const LOGIN_CSRF_COOKIE_NAME = 'workship_ui_login_csrf';
const SECOND_FACTOR_COOKIE_NAME = 'workship_ui_2fa';
const SESSION_TTL_SECONDS = Math.max(60, Number(process.env.WORKSHIP_UI_SESSION_TTL_SECONDS || 7 * 24 * 3600));
const LOGIN_CSRF_TTL_SECONDS = 60 * 60;
const SECOND_FACTOR_TTL_SECONDS = 5 * 60;
const SCRYPT = Object.freeze({ N: 16384, r: 8, p: 1, keylen: 64 });
const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const PUBLIC_CSRF_SECRET_SETTING = 'ui_public_csrf_secret';
let publicCsrfSecretCache = null;
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function base64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function hashRecoveryCode(code) {
  return crypto.createHash('sha256').update(normalizeRecoveryCode(code)).digest('hex');
}

function hashPassword(password, salt = crypto.randomBytes(16)) {
  const saltBuf = Buffer.isBuffer(salt) ? salt : Buffer.from(String(salt), 'base64');
  const hash = crypto.scryptSync(String(password), saltBuf, SCRYPT.keylen, {
    N: SCRYPT.N,
    r: SCRYPT.r,
    p: SCRYPT.p,
  });
  return [
    'scrypt',
    String(SCRYPT.N),
    String(SCRYPT.r),
    String(SCRYPT.p),
    saltBuf.toString('base64'),
    hash.toString('base64'),
  ].join('$');
}

function verifyPassword(password, encodedHash) {
  const parts = String(encodedHash || '').split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, nText, rText, pText, saltB64, hashB64] = parts;
  const expected = Buffer.from(hashB64, 'base64');
  if (expected.length === 0) return false;
  let actual;
  try {
    actual = crypto.scryptSync(String(password), Buffer.from(saltB64, 'base64'), expected.length, {
      N: Number(nText),
      r: Number(rText),
      p: Number(pText),
    });
  } catch {
    return false;
  }
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  }
  return out;
}

function getCookieValues(header, name) {
  const values = [];
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    if (key !== name) continue;
    values.push(decodeURIComponent(part.slice(idx + 1).trim()));
  }
  return values;
}

function getCookieNames(header) {
  const counts = {};
  for (const part of String(header || '').split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    if (!key) continue;
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of Buffer.from(buf)) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function normalizeTotpSecret(secretB32) {
  let source = String(secretB32 || '').trim();
  if (/^otpauth:\/\//i.test(source)) {
    try {
      source = new URL(source).searchParams.get('secret') || '';
    } catch {
      source = '';
    }
  }
  const normalized = source.replace(/[\s=-]/g, '').toUpperCase();
  if (!normalized || /[^A-Z2-7]/.test(normalized)) throw new Error('invalid TOTP secret');
  return normalized;
}

function base32Decode(secretB32) {
  const normalized = normalizeTotpSecret(secretB32);
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of normalized) {
    value = (value << 5) | BASE32_ALPHABET.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function generateTotpSecret() {
  return base32Encode(crypto.randomBytes(20));
}

function generateTotp(secretB32, timeSec = Date.now() / 1000, stepSeconds = 30, digits = 6) {
  const counter = Math.floor(Number(timeSec) / stepSeconds);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac('sha1', base32Decode(secretB32)).update(msg).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const code = (
    ((digest[offset] & 0x7f) << 24)
    | ((digest[offset + 1] & 0xff) << 16)
    | ((digest[offset + 2] & 0xff) << 8)
    | (digest[offset + 3] & 0xff)
  ) % (10 ** digits);
  return String(code).padStart(digits, '0');
}

function otpauthUri({ issuer = 'Workship', accountName, secretB32 }) {
  const secret = normalizeTotpSecret(secretB32);
  const label = `${issuer}:${String(accountName || 'admin')}`;
  const params = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: '6',
    period: '30',
  });
  return `otpauth://totp/${encodeURIComponent(label)}?${params.toString()}`;
}

function serializeCookie(name, value, attrs = {}) {
  const chunks = [`${name}=${encodeURIComponent(value)}`];
  if (attrs.maxAge !== undefined) chunks.push(`Max-Age=${Math.max(0, Math.floor(attrs.maxAge))}`);
  chunks.push('Path=/');
  chunks.push('HttpOnly');
  chunks.push('SameSite=Lax');
  if (attrs.secure) chunks.push('Secure');
  return chunks.join('; ');
}

function getReqMeta(req) {
  return {
    ip: String(req?.ip || req?.socket?.remoteAddress || ''),
    user_agent: String(req?.headers?.['user-agent'] || ''),
  };
}

function setSessionCookie(req, res, token, ttl = SESSION_TTL_SECONDS) {
  res.setHeader('Set-Cookie', serializeCookie(COOKIE_NAME, token, {
    maxAge: ttl,
    secure: process.env.WORKSHIP_COOKIE_SECURE === '1' || Boolean(req.secure),
  }));
}

function setSecondFactorCookie(req, res, token, ttlSeconds = SECOND_FACTOR_TTL_SECONDS) {
  setCookie(res, serializeCookie(SECOND_FACTOR_COOKIE_NAME, token, {
    maxAge: ttlSeconds,
    secure: process.env.WORKSHIP_COOKIE_SECURE === '1' || Boolean(req.secure),
  }));
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', serializeCookie(COOKIE_NAME, '', { maxAge: 0 }));
}

function clearSecondFactorCookie(res) {
  setCookie(res, serializeCookie(SECOND_FACTOR_COOKIE_NAME, '', { maxAge: 0 }));
}

function getCookieToken(req) {
  return parseCookies(req.headers.cookie || '')[COOKIE_NAME] || '';
}

function getSecondFactorCookieToken(req) {
  return parseCookies(req.headers.cookie || '')[SECOND_FACTOR_COOKIE_NAME] || '';
}

function setCookie(res, cookie) {
  const prior = res.getHeader('Set-Cookie');
  if (!prior) return res.setHeader('Set-Cookie', cookie);
  if (Array.isArray(prior)) return res.setHeader('Set-Cookie', [...prior, cookie]);
  return res.setHeader('Set-Cookie', [prior, cookie]);
}

function createSession(userId, reqMeta = {}) {
  const id = crypto.randomUUID();
  const token = base64url(crypto.randomBytes(32));
  const csrfSecret = base64url(crypto.randomBytes(32));
  const created = nowSec();
  const expires = created + SESSION_TTL_SECONDS;
  db.prepare(`
    INSERT INTO ui_sessions
      (id, user_id, token_hash, csrf_secret, user_agent, ip, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    userId,
    hashToken(token),
    csrfSecret,
    String(reqMeta.user_agent || '').slice(0, 512),
    String(reqMeta.ip || '').slice(0, 128),
    created,
    expires,
  );
  return { id, token, expires_at: expires };
}

function createSecondFactorChallenge(userId, nextPath, reqMeta = {}) {
  const id = crypto.randomUUID();
  const token = base64url(crypto.randomBytes(32));
  const created = nowSec();
  const expires = created + SECOND_FACTOR_TTL_SECONDS;
  db.prepare('DELETE FROM ui_second_factor_challenges WHERE user_id = ? AND (consumed_at IS NOT NULL OR expires_at <= ?)')
    .run(userId, created);
  db.prepare(`
    INSERT INTO ui_second_factor_challenges
      (id, user_id, token_hash, next_path, ip, user_agent, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    userId,
    hashToken(token),
    String(nextPath || '/'),
    String(reqMeta.ip || '').slice(0, 128),
    String(reqMeta.user_agent || '').slice(0, 512),
    created,
    expires,
  );
  return { id, token, expires_at: expires };
}

function getSecondFactorChallenge(token) {
  if (!token) return null;
  const row = db.prepare(`
    SELECT c.*, u.username, u.role, u.disabled
    FROM ui_second_factor_challenges c
    JOIN ui_users u ON u.id = c.user_id
    WHERE c.token_hash = ?
  `).get(hashToken(token));
  if (!row || row.consumed_at || row.expires_at <= nowSec() || row.disabled) return null;
  return row;
}

function consumeSecondFactorChallenge(token) {
  if (!token) return;
  db.prepare('UPDATE ui_second_factor_challenges SET consumed_at = ? WHERE token_hash = ? AND consumed_at IS NULL')
    .run(nowSec(), hashToken(token));
}

function completeSecondFactorLogin(req, res, challenge, user) {
  const session = createSession(user.id, getReqMeta(req));
  setSessionCookie(req, res, session.token);
  consumeSecondFactorChallenge(getSecondFactorCookieToken(req));
  clearSecondFactorCookie(res);
  const now = nowSec();
  db.prepare('UPDATE ui_users SET last_login_at = ?, updated_at = ? WHERE id = ?')
    .run(now, now, user.id);
}

function destroySession(token) {
  if (!token) return;
  db.prepare('UPDATE ui_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL')
    .run(nowSec(), hashToken(token));
}

function getSessionByToken(token) {
  if (!token) return null;
  const row = db.prepare(`
    SELECT s.*, u.username, u.role, u.disabled
    FROM ui_sessions s
    JOIN ui_users u ON u.id = s.user_id
    WHERE s.token_hash = ?
  `).get(hashToken(token));
  if (!row) return null;
  if (row.revoked_at || row.expires_at <= nowSec() || row.disabled) return null;
  return row;
}

function getUserBySessionToken(token) {
  const row = getSessionByToken(token);
  if (!row) return null;
  return {
    id: row.user_id,
    username: row.username,
    role: row.role,
    disabled: row.disabled,
    session_id: row.id,
  };
}

function getTotpSetting(userId, { pending = false } = {}) {
  return db.prepare('SELECT * FROM ui_totp_settings WHERE user_id = ? AND pending = ?')
    .get(userId, pending ? 1 : 0);
}

function matchTotpStep(setting, token, { window = 1, nowSec: currentSec = nowSec(), consume = true } = {}) {
  const value = String(token || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(value) || !setting) return false;
  const currentStep = Math.floor(Number(currentSec) / 30);
  for (let offset = -Math.max(0, Number(window)); offset <= Math.max(0, Number(window)); offset += 1) {
    const step = currentStep + offset;
    if (setting.last_used_step !== null && setting.last_used_step !== undefined && step <= Number(setting.last_used_step)) continue;
    const expected = generateTotp(setting.secret_b32, step * 30);
    if (timingSafeStringEqual(value, expected)) {
      if (consume) {
        db.prepare('UPDATE ui_totp_settings SET last_used_step = ? WHERE user_id = ? AND pending = ?')
          .run(step, setting.user_id, setting.pending ? 1 : 0);
      }
      return true;
    }
  }
  return false;
}

function verifyTotp(userId, token, options = {}) {
  const setting = getTotpSetting(userId, { pending: false });
  if (!setting || !setting.enabled) return false;
  return matchTotpStep(setting, token, options);
}

function normalizeRecoveryCode(code) {
  return String(code || '').replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

function formatRecoveryCode(raw = crypto.randomBytes(9).toString('base64url').replace(/[^A-Za-z0-9]/g, '').toUpperCase()) {
  const text = raw.padEnd(12, '0').slice(0, 12);
  return `${text.slice(0, 4)}-${text.slice(4, 8)}-${text.slice(8, 12)}`;
}

function replaceRecoveryCodes(userId) {
  const created = nowSec();
  const codes = Array.from({ length: 10 }, () => formatRecoveryCode());
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM ui_totp_recovery_codes WHERE user_id = ?').run(userId);
    const insert = db.prepare(`
      INSERT INTO ui_totp_recovery_codes (id, user_id, code_hash, created_at)
      VALUES (?, ?, ?, ?)
    `);
    for (const code of codes) insert.run(crypto.randomUUID(), userId, hashRecoveryCode(code), created);
  });
  tx();
  return codes;
}

function consumeRecoveryCode(userId, code, reqMeta = {}) {
  const normalized = normalizeRecoveryCode(code);
  if (normalized.length < 10) return false;
  const now = nowSec();
  const result = db.prepare(`
    UPDATE ui_totp_recovery_codes
    SET used_at = ?
    WHERE user_id = ? AND code_hash = ? AND used_at IS NULL
  `).run(now, userId, hashRecoveryCode(normalized));
  if (result.changes === 1) {
    recordAuthEvent(userId, 'recovery_code_used', reqMeta);
    return true;
  }
  return false;
}

function verifyPasswordForUser(userId, password) {
  const user = db.prepare('SELECT * FROM ui_users WHERE id = ?').get(userId);
  return Boolean(user && !user.disabled && verifyPassword(password, user.password_hash));
}

function createTotpEnrollment(userId, secretB32 = '') {
  const user = db.prepare('SELECT username FROM ui_users WHERE id = ?').get(userId);
  const secret = secretB32 ? normalizeTotpSecret(secretB32) : generateTotpSecret();
  if (base32Decode(secret).length < 10) throw new Error('TOTP secret is too short');
  const created = nowSec();
  db.prepare(`
    INSERT INTO ui_totp_settings (user_id, secret_b32, enabled, pending, created_at, enabled_at, last_used_step)
    VALUES (?, ?, 0, 1, ?, NULL, NULL)
    ON CONFLICT(user_id) DO UPDATE SET
      secret_b32 = excluded.secret_b32,
      enabled = 0,
      pending = 1,
      created_at = excluded.created_at,
      enabled_at = NULL,
      last_used_step = NULL
  `).run(userId, secret, created);
  return {
    secret_b32: secret,
    otpauth_uri: otpauthUri({ issuer: 'Workship', accountName: user?.username || userId, secretB32: secret }),
    recovery_codes: [],
  };
}

function getPendingTotpEnrollment(userId) {
  const setting = getTotpSetting(userId, { pending: true });
  if (!setting) return null;
  const user = db.prepare('SELECT username FROM ui_users WHERE id = ?').get(userId);
  return {
    secret_b32: setting.secret_b32,
    otpauth_uri: otpauthUri({ issuer: 'Workship', accountName: user?.username || userId, secretB32: setting.secret_b32 }),
    recovery_codes: [],
  };
}

function enableTotp(userId, password, tokenOrRecovery, reqMeta = {}) {
  if (!verifyPasswordForUser(userId, password)) return { ok: false, reason: 'password' };
  const setting = getTotpSetting(userId, { pending: true });
  if (!setting) return { ok: false, reason: 'missing-enrollment' };
  if (!matchTotpStep(setting, tokenOrRecovery, { window: 1, consume: false })) return { ok: false, reason: 'token' };
  const codes = replaceRecoveryCodes(userId);
  const now = nowSec();
  db.prepare(`
    UPDATE ui_totp_settings
    SET enabled = 1, pending = 0, enabled_at = ?, last_used_step = NULL
    WHERE user_id = ? AND pending = 1
  `).run(now, userId);
  recordAuthEvent(userId, 'totp_enabled', reqMeta);
  return { ok: true, recovery_codes: codes };
}

function verifyTotpOrRecovery(userId, tokenOrRecovery, reqMeta = {}) {
  return verifyTotp(userId, tokenOrRecovery) || consumeRecoveryCode(userId, tokenOrRecovery, reqMeta);
}

function disableTotp(userId, password, tokenOrRecovery, reqMeta = {}) {
  if (!verifyPasswordForUser(userId, password)) return false;
  if (!verifyTotpOrRecovery(userId, tokenOrRecovery, reqMeta)) return false;
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM ui_totp_recovery_codes WHERE user_id = ?').run(userId);
    db.prepare('DELETE FROM ui_totp_settings WHERE user_id = ?').run(userId);
  });
  tx();
  recordAuthEvent(userId, 'totp_disabled', reqMeta);
  return true;
}

function regenerateRecoveryCodes(userId, password, tokenOrRecovery, reqMeta = {}) {
  if (!verifyPasswordForUser(userId, password)) return [];
  if (!verifyTotpOrRecovery(userId, tokenOrRecovery, reqMeta)) return [];
  const codes = replaceRecoveryCodes(userId);
  recordAuthEvent(userId, 'totp_recovery_regenerated', reqMeta);
  return codes;
}

function userHasTotp(userId) {
  const row = getTotpSetting(userId, { pending: false });
  return Boolean(row && row.enabled);
}

function getTotpState(userId) {
  const row = db.prepare('SELECT enabled, pending, created_at, enabled_at FROM ui_totp_settings WHERE user_id = ?').get(userId);
  if (!row) return { status: 'disabled' };
  return {
    status: row.enabled ? 'enabled' : 'pending',
    created_at: row.created_at,
    enabled_at: row.enabled_at,
  };
}

function loginRedirect(req) {
  const original = req.originalUrl || req.url || '/';
  return `/login?next=${encodeURIComponent(original)}`;
}

function requireUiAuth(req, res, next) {
  const token = getCookieToken(req);
  const session = getSessionByToken(token);
  if (!session) {
    if (token) clearSessionCookie(res);
    if (req.method === 'GET' || req.method === 'HEAD') return res.redirect(302, loginRedirect(req));
    return res.status(401).send('login required');
  }

  req.uiSession = session;
  req.currentUser = {
    id: session.user_id,
    username: session.username,
    role: session.role,
    disabled: session.disabled,
  };
  res.locals.currentUser = req.currentUser;
  res.locals.csrfToken = issueCsrfToken(req);
  return next();
}

function csrfDigest(session) {
  return crypto
    .createHmac('sha256', session.csrf_secret)
    .update(session.id)
    .digest('base64url');
}

function publicCsrfDigest(nonce) {
  return crypto
    .createHmac('sha256', getPublicCsrfSecret())
    .update(String(nonce))
    .digest('base64url');
}

function getPublicCsrfSecret() {
  if (publicCsrfSecretCache) return publicCsrfSecretCache;
  const existing = db.prepare('SELECT value FROM settings WHERE key = ?').get(PUBLIC_CSRF_SECRET_SETTING)?.value;
  if (existing) {
    publicCsrfSecretCache = Buffer.from(existing, 'base64url');
    return publicCsrfSecretCache;
  }

  const created = base64url(crypto.randomBytes(32));
  db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)')
    .run(PUBLIC_CSRF_SECRET_SETTING, created);
  const stored = db.prepare('SELECT value FROM settings WHERE key = ?').get(PUBLIC_CSRF_SECRET_SETTING)?.value || created;
  publicCsrfSecretCache = Buffer.from(stored, 'base64url');
  return publicCsrfSecretCache;
}

function issueCsrfToken(req) {
  if (!req.uiSession) return '';
  return `${req.uiSession.id}.${csrfDigest(req.uiSession)}`;
}

function issuePublicCsrfToken(req, res) {
  const nonce = base64url(crypto.randomBytes(32));
  setCookie(res, serializeCookie(LOGIN_CSRF_COOKIE_NAME, nonce, {
    maxAge: LOGIN_CSRF_TTL_SECONDS,
    secure: process.env.WORKSHIP_COOKIE_SECURE === '1' || Boolean(req.secure),
  }));
  return `${nonce}.${publicCsrfDigest(nonce)}`;
}

function timingSafeStringEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function debugHash(value) {
  if (!value) return '';
  return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
}

function validatePublicCsrfToken(req, token) {
  const parts = String(token || '').split('.');
  const [nonce, digest, extra] = parts;
  const cookieValues = getCookieValues(req.headers.cookie || '', LOGIN_CSRF_COOKIE_NAME);
  const debug = {
    public: true,
    token_present: Boolean(token),
    token_parts: parts.length,
    token_length: String(token || '').length,
    nonce_hash: debugHash(nonce),
    digest_length: String(digest || '').length,
    cookie_names: getCookieNames(req.headers.cookie || ''),
    login_csrf_cookie_count: cookieValues.length,
    login_csrf_cookie_hashes: cookieValues.map(debugHash),
    nonce_in_cookie: false,
    digest_matches: false,
  };
  if (!nonce || !digest || extra !== undefined) return { valid: false, debug };
  const nonceInCookie = cookieValues.some((value) => timingSafeStringEqual(value, nonce));
  debug.nonce_in_cookie = nonceInCookie;
  if (!nonceInCookie) return { valid: false, debug };
  debug.digest_matches = timingSafeStringEqual(`${nonce}.${digest}`, `${nonce}.${publicCsrfDigest(nonce)}`);
  return { valid: debug.digest_matches, debug };
}

function csrfRejectDebug(req, token, validation) {
  const bodyKeys = req.body && typeof req.body === 'object' ? Object.keys(req.body).sort() : [];
  return {
    path: req.originalUrl || req.url,
    method: req.method,
    ip: String(req.ip || req.socket?.remoteAddress || ''),
    secure: Boolean(req.secure),
    protocol: req.protocol,
    host: String(req.headers.host || ''),
    origin: String(req.headers.origin || ''),
    referer: String(req.headers.referer || ''),
    content_type: String(req.headers['content-type'] || ''),
    body_keys: bodyKeys,
    has_ui_session: Boolean(req.uiSession),
    token_present: Boolean(token),
    token_length: String(token || '').length,
    token_hash: debugHash(token),
    validation,
  };
}

function csrfProtection(req, res, next) {
  if (!UNSAFE_METHODS.has(req.method)) return next();
  const token = String(req.body?._csrf || req.headers['x-csrf-token'] || '');
  let valid = false;
  let validation = {};
  if (req.uiSession) {
    valid = timingSafeStringEqual(token, issueCsrfToken(req));
    validation = {
      public: false,
      expected_session_id: req.uiSession.id,
      token_session_id: String(token || '').split('.')[0] || '',
      token_parts: String(token || '').split('.').length,
    };
  } else {
    const publicValidation = validatePublicCsrfToken(req, token);
    valid = publicValidation.valid;
    validation = publicValidation.debug;
  }
  if (!valid) {
    const debug = csrfRejectDebug(req, token, validation);
    console.warn('[ui-auth] csrf rejected', JSON.stringify(debug));
    recordAuthEvent(req.currentUser?.id || null, 'csrf_rejected', getReqMeta(req), debug);
    return res.status(403).send('invalid csrf token');
  }
  return next();
}

function recordAuthEvent(userId, kind, reqMeta = {}, details = {}) {
  db.prepare(`
    INSERT INTO ui_auth_events (user_id, kind, ip, user_agent, details_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    userId || null,
    String(kind),
    String(reqMeta.ip || '').slice(0, 128),
    String(reqMeta.user_agent || '').slice(0, 512),
    JSON.stringify(details || {}),
    nowSec(),
  );
}

function createUiUser(username, password, role = 'admin') {
  const now = nowSec();
  const id = crypto.randomUUID();
  db.prepare(`
    INSERT INTO ui_users (id, username, password_hash, role, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(id, String(username).trim(), hashPassword(password), role, now, now);
  return db.prepare('SELECT id, username, role, disabled FROM ui_users WHERE id = ?').get(id);
}

function countUsers() {
  return db.prepare('SELECT COUNT(*) AS n FROM ui_users').get().n;
}

function bootstrapUserFromEnv() {
  const username = process.env.WORKSHIP_BOOTSTRAP_UI_USER;
  const password = process.env.WORKSHIP_BOOTSTRAP_UI_PASSWORD;
  if (!username || !password || countUsers() !== 0) return false;
  const user = createUiUser(username, password, 'admin');
  recordAuthEvent(user.id, 'bootstrap_env', {}, { username: user.username });
  console.log('[ui-auth] bootstrapped first UI admin from WORKSHIP_BOOTSTRAP_UI_USER');
  return true;
}

module.exports = {
  COOKIE_NAME,
  SECOND_FACTOR_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  SECOND_FACTOR_TTL_SECONDS,
  hashPassword,
  verifyPassword,
  generateTotpSecret,
  normalizeTotpSecret,
  generateTotp,
  verifyTotp,
  otpauthUri,
  createTotpEnrollment,
  getPendingTotpEnrollment,
  enableTotp,
  disableTotp,
  regenerateRecoveryCodes,
  userHasTotp,
  getTotpState,
  createSecondFactorChallenge,
  getSecondFactorChallenge,
  consumeSecondFactorChallenge,
  setSecondFactorCookie,
  clearSecondFactorCookie,
  getSecondFactorCookieToken,
  completeSecondFactorLogin,
  consumeRecoveryCode,
  verifyTotpOrRecovery,
  createSession,
  destroySession,
  getUserBySessionToken,
  requireUiAuth,
  csrfProtection,
  issueCsrfToken,
  issuePublicCsrfToken,
  recordAuthEvent,
  createUiUser,
  countUsers,
  getReqMeta,
  getCookieToken,
  setSessionCookie,
  clearSessionCookie,
  bootstrapUserFromEnv,
};
