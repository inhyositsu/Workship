const express = require('express');
const { db } = require('../db');
const uiAuth = require('../ui_auth');
const uiLanguage = require('../ui_language');

const router = express.Router();

const failures = new Map();
const secondFactorFailures = new Map();
const MAX_FAILURES = 5;
const WINDOW_MS = 15 * 60 * 1000;
const LOCK_MS = 15 * 60 * 1000;
const SECOND_FACTOR_MAX_FAILURES = 8;
const SECOND_FACTOR_LOCK_MS = 5 * 60 * 1000;

function authKey(req, username) {
  return `${String(req.ip || req.socket?.remoteAddress || '')}:${String(username || '').toLowerCase()}`;
}

function secondFactorKey(req, userId) {
  return `${String(req.ip || req.socket?.remoteAddress || '')}:${String(userId || '')}`;
}

function isLocked(req, username) {
  const entry = failures.get(authKey(req, username));
  return entry?.lockedUntil && entry.lockedUntil > Date.now();
}

function noteFailure(req, username) {
  const key = authKey(req, username);
  const now = Date.now();
  const entry = failures.get(key) || { count: 0, firstAt: now, lockedUntil: 0 };
  if (now - entry.firstAt > WINDOW_MS) {
    entry.count = 0;
    entry.firstAt = now;
    entry.lockedUntil = 0;
  }
  entry.count += 1;
  if (entry.count >= MAX_FAILURES) entry.lockedUntil = now + LOCK_MS;
  failures.set(key, entry);
}

function clearFailures(req, username) {
  failures.delete(authKey(req, username));
}

function isSecondFactorLocked(req, userId) {
  const entry = secondFactorFailures.get(secondFactorKey(req, userId));
  return entry?.lockedUntil && entry.lockedUntil > Date.now();
}

function noteSecondFactorFailure(req, userId) {
  const key = secondFactorKey(req, userId);
  const now = Date.now();
  const entry = secondFactorFailures.get(key) || { count: 0, firstAt: now, lockedUntil: 0 };
  if (now - entry.firstAt > WINDOW_MS) {
    entry.count = 0;
    entry.firstAt = now;
    entry.lockedUntil = 0;
  }
  entry.count += 1;
  if (entry.count >= SECOND_FACTOR_MAX_FAILURES) entry.lockedUntil = now + SECOND_FACTOR_LOCK_MS;
  secondFactorFailures.set(key, entry);
}

function clearSecondFactorFailures(req, userId) {
  secondFactorFailures.delete(secondFactorKey(req, userId));
}

function safeNext(req) {
  const next = String(req.body?.next || req.query?.next || '/');
  if (!next.startsWith('/') || next.startsWith('//')) return '/';
  if (next.startsWith('/login')) return '/';
  return next;
}

function userCount() {
  return uiAuth.countUsers();
}

function renderLogin(req, res, status = 200, error = '') {
  const setup = userCount() === 0;
  const lang = uiLanguage.languageFromRequest(req, res);
  return res.status(status).render('auth/login', {
    title: setup
      ? uiLanguage.pick(lang, '建立 Workship 管理員', 'Setup Workship Admin')
      : uiLanguage.pick(lang, '登入', 'Login'),
    setup,
    lang,
    error,
    next: safeNext(req),
    csrfToken: uiAuth.issuePublicCsrfToken(req, res),
  });
}

function renderLanguageSelect(req, res, status = 200, error = '') {
  return res.status(status).render('auth/language', {
    title: 'Choose language',
    error,
    next: safeNext(req),
    csrfToken: uiAuth.issuePublicCsrfToken(req, res),
  });
}

function loginUser(req, res, user, redirectPath = null) {
  const session = uiAuth.createSession(user.id, uiAuth.getReqMeta(req));
  uiAuth.setSessionCookie(req, res, session.token);
  db.prepare('UPDATE ui_users SET last_login_at = ?, updated_at = ? WHERE id = ?')
    .run(Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000), user.id);
  uiAuth.recordAuthEvent(user.id, 'login_success', uiAuth.getReqMeta(req));
  clearFailures(req, user.username);
  return res.redirect(redirectPath || safeNext(req));
}

function renderSecondFactor(req, res, status = 200, error = '') {
  const token = uiAuth.getSecondFactorCookieToken(req);
  const challenge = uiAuth.getSecondFactorChallenge(token);
  if (!challenge) {
    uiAuth.clearSecondFactorCookie(res);
    return res.redirect('/login');
  }
  return res.status(status).render('auth/totp_challenge', {
    title: 'Two-factor verification',
    error,
    next: safeNext(req) || challenge.next_path || '/',
    csrfToken: uiAuth.issuePublicCsrfToken(req, res),
  });
}

function accountView(req, overrides = {}) {
  const events = overrides.events || db.prepare(`
    SELECT kind, ip, user_agent, details_json, created_at
    FROM ui_auth_events
    WHERE user_id = ?
    ORDER BY id DESC
    LIMIT 20
  `).all(req.currentUser.id);
  return {
    title: 'Account',
    user: req.currentUser,
    events,
    error: '',
    ok: '',
    enrollment: uiAuth.getPendingTotpEnrollment(req.currentUser.id),
    recoveryCodes: [],
    totpState: uiAuth.getTotpState(req.currentUser.id),
    ...overrides,
  };
}

router.get('/login', (req, res) => {
  const user = uiAuth.getUserBySessionToken(uiAuth.getCookieToken(req));
  if (user && userCount() > 0) return res.redirect(safeNext(req));
  if (userCount() === 0 && !uiLanguage.hasLanguageCookie(req) && !uiLanguage.normalizeLang(req.query?.lang)) {
    return renderLanguageSelect(req, res);
  }
  return renderLogin(req, res);
});

router.post('/login/language', uiAuth.csrfProtection, (req, res) => {
  if (userCount() > 0) return res.redirect('/login');
  const lang = uiLanguage.normalizeLang(req.body?.lang);
  if (!lang) return renderLanguageSelect(req, res, 400, 'Choose English or Traditional Chinese.');
  uiLanguage.setLanguageCookie(req, res, lang);
  const next = safeNext(req);
  return res.redirect(`/login?next=${encodeURIComponent(next)}`);
});

router.post('/login', uiAuth.csrfProtection, (req, res) => {
  const username = String(req.body?.username || '').trim();
  const password = String(req.body?.password || '');

  if (userCount() === 0) {
    const lang = uiLanguage.languageFromRequest(req, res);
    if (!/^[A-Za-z0-9._-]{3,64}$/.test(username)) {
      return renderLogin(req, res, 400, uiLanguage.pick(lang, '帳號必須是 3-64 個英文字母、數字、點、底線或連字號。', 'Username must be 3-64 letters, numbers, dots, underscores, or dashes.'));
    }
    if (!password) {
      return renderLogin(req, res, 400, uiLanguage.pick(lang, '請輸入密碼。', 'Password required.'));
    }
    try {
      const user = uiAuth.createUiUser(username, password, 'admin');
      uiAuth.recordAuthEvent(user.id, 'setup_admin', uiAuth.getReqMeta(req), { username });
      return loginUser(req, res, user, '/setup');
    } catch {
      return renderLogin(req, res, 400, uiLanguage.pick(lang, '建立管理員失敗。', 'Failed to create admin.'));
    }
  }

  if (isLocked(req, username)) {
    uiAuth.recordAuthEvent(null, 'login_locked', uiAuth.getReqMeta(req), { username });
    return renderLogin(req, res, 429, 'login failed');
  }

  const user = db.prepare('SELECT * FROM ui_users WHERE username = ?').get(username);
  if (!user || user.disabled || !uiAuth.verifyPassword(password, user.password_hash)) {
    noteFailure(req, username);
    uiAuth.recordAuthEvent(user?.id || null, 'login_failed', uiAuth.getReqMeta(req), { username });
    return renderLogin(req, res, 401, 'login failed');
  }

  if (uiAuth.userHasTotp(user.id)) {
    const next = safeNext(req);
    const challenge = uiAuth.createSecondFactorChallenge(user.id, next, uiAuth.getReqMeta(req));
    uiAuth.setSecondFactorCookie(req, res, challenge.token);
    uiAuth.recordAuthEvent(user.id, 'login_2fa_required', uiAuth.getReqMeta(req));
    clearFailures(req, user.username);
    return res.redirect(`/login/2fa?next=${encodeURIComponent(next)}`);
  }

  return loginUser(req, res, user);
});

router.get('/login/2fa', (req, res) => renderSecondFactor(req, res));

router.post('/login/2fa', uiAuth.csrfProtection, (req, res) => {
  const token = uiAuth.getSecondFactorCookieToken(req);
  const challenge = uiAuth.getSecondFactorChallenge(token);
  if (!challenge) {
    uiAuth.clearSecondFactorCookie(res);
    return res.redirect('/login');
  }
  if (isSecondFactorLocked(req, challenge.user_id)) {
    uiAuth.recordAuthEvent(challenge.user_id, 'login_2fa_failed', uiAuth.getReqMeta(req), { reason: 'locked' });
    return renderSecondFactor(req, res, 429, 'verification failed');
  }
  const code = String(req.body?.token || '');
  if (!uiAuth.verifyTotpOrRecovery(challenge.user_id, code, uiAuth.getReqMeta(req))) {
    noteSecondFactorFailure(req, challenge.user_id);
    uiAuth.recordAuthEvent(challenge.user_id, 'login_2fa_failed', uiAuth.getReqMeta(req));
    return renderSecondFactor(req, res, 401, 'verification failed');
  }
  const user = {
    id: challenge.user_id,
    username: challenge.username,
    role: challenge.role,
    disabled: challenge.disabled,
  };
  uiAuth.completeSecondFactorLogin(req, res, challenge, user);
  uiAuth.recordAuthEvent(user.id, 'login_2fa_success', uiAuth.getReqMeta(req));
  uiAuth.recordAuthEvent(user.id, 'login_success', uiAuth.getReqMeta(req));
  clearSecondFactorFailures(req, user.id);
  return res.redirect(safeNext(req) || challenge.next_path || '/');
});

router.post('/logout', uiAuth.requireUiAuth, uiAuth.csrfProtection, (req, res) => {
  uiAuth.destroySession(uiAuth.getCookieToken(req));
  uiAuth.clearSessionCookie(res);
  uiAuth.recordAuthEvent(req.currentUser.id, 'logout', uiAuth.getReqMeta(req));
  res.redirect('/login');
});

router.get('/account', uiAuth.requireUiAuth, (req, res) => {
  res.render('auth/account', accountView(req));
});

router.post('/account/password', uiAuth.requireUiAuth, uiAuth.csrfProtection, (req, res) => {
  const current = String(req.body?.current_password || '');
  const next = String(req.body?.new_password || '');
  const user = db.prepare('SELECT * FROM ui_users WHERE id = ?').get(req.currentUser.id);
  if (!user || !uiAuth.verifyPassword(current, user.password_hash)) {
    return res.status(400).render('auth/account', accountView(req, { events: [], error: 'password change failed' }));
  }
  if (!next) {
    return res.status(400).render('auth/account', accountView(req, { events: [], error: 'new password required' }));
  }
  const now = Math.floor(Date.now() / 1000);
  db.prepare('UPDATE ui_users SET password_hash = ?, updated_at = ? WHERE id = ?')
    .run(uiAuth.hashPassword(next), now, user.id);
  uiAuth.recordAuthEvent(user.id, 'password_changed', uiAuth.getReqMeta(req));
  res.render('auth/account', accountView(req, { events: [], ok: 'password updated' }));
});

router.post('/account/totp/start', uiAuth.requireUiAuth, uiAuth.csrfProtection, (req, res) => {
  if (uiAuth.userHasTotp(req.currentUser.id)) {
    return res.status(400).render('auth/account', accountView(req, {
      events: [],
      error: 'two-factor is already enabled',
    }));
  }
  let enrollment;
  try {
    enrollment = uiAuth.createTotpEnrollment(req.currentUser.id, String(req.body?.secret_b32 || ''));
  } catch {
    return res.status(400).render('auth/account', accountView(req, {
      events: [],
      error: 'invalid authenticator secret',
    }));
  }
  uiAuth.recordAuthEvent(req.currentUser.id, 'totp_enrollment_started', uiAuth.getReqMeta(req));
  res.render('auth/account', accountView(req, {
    events: [],
    enrollment,
    ok: 'two-factor enrollment started',
  }));
});

router.post('/account/totp/enable', uiAuth.requireUiAuth, uiAuth.csrfProtection, (req, res) => {
  const result = uiAuth.enableTotp(
    req.currentUser.id,
    String(req.body?.current_password || ''),
    String(req.body?.token || ''),
    uiAuth.getReqMeta(req),
  );
  if (!result.ok) {
    const error = result.reason === 'password'
      ? 'current password is incorrect'
      : result.reason === 'missing-enrollment'
        ? 'two-factor setup has expired; start setup again'
        : 'authenticator code does not match this secret';
    return res.status(400).render('auth/account', accountView(req, {
      events: [],
      error,
      enrollment: uiAuth.getPendingTotpEnrollment(req.currentUser.id),
    }));
  }
  return res.render('auth/account', accountView(req, {
    events: [],
    ok: 'two-factor enabled',
    recoveryCodes: result.recovery_codes || [],
  }));
});

router.post('/account/totp/disable', uiAuth.requireUiAuth, uiAuth.csrfProtection, (req, res) => {
  const ok = uiAuth.disableTotp(
    req.currentUser.id,
    String(req.body?.current_password || ''),
    String(req.body?.token || ''),
    uiAuth.getReqMeta(req),
  );
  if (!ok) {
    return res.status(400).render('auth/account', accountView(req, {
      events: [],
      error: 'two-factor disable failed',
    }));
  }
  return res.render('auth/account', accountView(req, {
    events: [],
    ok: 'two-factor disabled',
  }));
});

router.post('/account/totp/recovery-codes', uiAuth.requireUiAuth, uiAuth.csrfProtection, (req, res) => {
  const codes = uiAuth.regenerateRecoveryCodes(
    req.currentUser.id,
    String(req.body?.current_password || ''),
    String(req.body?.token || ''),
    uiAuth.getReqMeta(req),
  );
  if (codes.length === 0) {
    return res.status(400).render('auth/account', accountView(req, {
      events: [],
      error: 'recovery code regeneration failed',
    }));
  }
  return res.render('auth/account', accountView(req, {
    events: [],
    ok: 'recovery codes regenerated',
    recoveryCodes: codes,
  }));
});

module.exports = router;
