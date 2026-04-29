// Workship browser UI TOTP integration tests.
//
// Run: node --test test/ui_totp.test.js

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const express = require('express');
const Database = require('better-sqlite3');

const ROOT = path.resolve(__dirname, '..');
const DB_MODULE_PATH = path.join(ROOT, 'server', 'db.js');

const db = new Database(':memory:');
db.pragma('foreign_keys = ON');
db.exec(fs.readFileSync(path.join(ROOT, 'server', 'migrations', '028-ui-auth.sql'), 'utf8'));
db.exec(fs.readFileSync(path.join(ROOT, 'server', 'migrations', '029-ui-totp.sql'), 'utf8'));

require.cache[DB_MODULE_PATH] = {
  id: DB_MODULE_PATH,
  filename: DB_MODULE_PATH,
  loaded: true,
  exports: { db, migrate: () => {}, DB_PATH: ':memory:' },
  children: [],
  paths: [],
};

const uiAuth = require('../server/ui_auth');
const authRoute = require('../server/routes/auth');

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.join(ROOT, 'server', 'views'));
app.locals.formatTime = (unix) => new Date(unix * 1000).toISOString();
app.use(express.urlencoded({ extended: true }));
app.use('/', authRoute);
app.get('/protected', uiAuth.requireUiAuth, (req, res) => res.status(200).send('protected'));

let server;
let baseUrl;

test.before(() => new Promise((resolve) => {
  server = app.listen(0, '127.0.0.1', () => {
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    resolve();
  });
}));

test.after(() => new Promise((resolve) => server.close(resolve)));

function request(method, pathname, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body instanceof URLSearchParams ? body.toString() : null;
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
      res.on('data', (chunk) => text += chunk);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function form(values) {
  return new URLSearchParams(values);
}

function cookieFrom(res) {
  return (res.headers['set-cookie'] || []).map((v) => v.split(';')[0]).join('; ');
}

function mergeCookies(...cookies) {
  const jar = new Map();
  for (const cookie of cookies) {
    for (const part of String(cookie || '').split(';')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const idx = trimmed.indexOf('=');
      if (idx > 0) jar.set(trimmed.slice(0, idx), trimmed.slice(idx + 1));
    }
  }
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function csrfFrom(html) {
  const match = html.match(/name="_csrf" value="([^"]+)"/);
  assert.ok(match, 'page should render a csrf token');
  return match[1];
}

function recoveryCodesFrom(html) {
  return [...html.matchAll(/<code>([A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4})<\/code>/g)]
    .map((m) => m[1]);
}

async function loginCsrf(next = '/protected') {
  const page = await request('GET', `/login?next=${encodeURIComponent(next)}`);
  assert.strictEqual(page.status, 200);
  return { csrf: csrfFrom(page.body), cookie: cookieFrom(page), body: page.body };
}

async function passwordLogin(username = 'admin', password = 'very-long-test-password', next = '/protected') {
  const setup = await loginCsrf(next);
  const res = await request('POST', '/login', {
    headers: { Cookie: setup.cookie },
    body: form({ _csrf: setup.csrf, username, password, next }),
  });
  return { res, csrfCookie: setup.cookie };
}

test('generateTotp matches RFC 6238 SHA1 vector', () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.strictEqual(uiAuth.generateTotp(secret, 59, 30, 8), '94287082');
  assert.strictEqual(uiAuth.normalizeTotpSecret('gez dgnbv gy3tqojq'), 'GEZDGNBVGY3TQOJQ');
  assert.match(uiAuth.otpauthUri({ issuer: 'Workship', accountName: 'admin', secretB32: secret }), /^otpauth:\/\/totp\//);
});

test('TOTP enrollment, challenge login, recovery, regeneration, and disable flow', async () => {
  const setup = await passwordLogin();
  assert.strictEqual(setup.res.status, 302);
  let sessionCookie = cookieFrom(setup.res);
  assert.match(sessionCookie, /workship_ui_session=/);

  let account = await request('GET', '/account', { headers: { Cookie: sessionCookie } });
  const start = await request('POST', '/account/totp/start', {
    headers: { Cookie: sessionCookie },
    body: form({ _csrf: csrfFrom(account.body) }),
  });
  assert.strictEqual(start.status, 200);
  assert.match(start.body, /otpauth:\/\/totp\//);
  assert.strictEqual(uiAuth.userHasTotp(db.prepare("SELECT id FROM ui_users WHERE username = 'admin'").get().id), false);

  const userId = db.prepare("SELECT id FROM ui_users WHERE username = 'admin'").get().id;
  const pending = db.prepare('SELECT secret_b32 FROM ui_totp_settings WHERE user_id = ? AND pending = 1').get(userId);
  const pendingCode = uiAuth.generateTotp(pending.secret_b32);
  const badEnable = await request('POST', '/account/totp/enable', {
    headers: { Cookie: sessionCookie },
    body: form({ _csrf: csrfFrom(start.body), current_password: 'wrong', token: pendingCode }),
  });
  assert.strictEqual(badEnable.status, 400);
  assert.strictEqual(uiAuth.userHasTotp(userId), false);

  const enabled = await request('POST', '/account/totp/enable', {
    headers: { Cookie: sessionCookie },
    body: form({ _csrf: csrfFrom(badEnable.body), current_password: 'very-long-test-password', token: pendingCode }),
  });
  assert.strictEqual(enabled.status, 200);
  assert.strictEqual(uiAuth.userHasTotp(userId), true);
  let recoveryCodes = recoveryCodesFrom(enabled.body);
  assert.strictEqual(recoveryCodes.length, 10);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM ui_totp_recovery_codes WHERE user_id = ? AND used_at IS NULL').get(userId).n, 10);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT code_hash FROM ui_totp_recovery_codes').all()), new RegExp(recoveryCodes[0]));

  const sessionsBefore2fa = db.prepare('SELECT COUNT(*) AS n FROM ui_sessions').get().n;
  const firstStep = await passwordLogin('admin', 'very-long-test-password', '/protected');
  assert.strictEqual(firstStep.res.status, 302);
  assert.match(firstStep.res.headers.location, /^\/login\/2fa\?next=/);
  assert.match(String(firstStep.res.headers['set-cookie']), /workship_ui_2fa=/);
  assert.doesNotMatch(String(firstStep.res.headers['set-cookie']), /workship_ui_session=/);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM ui_sessions').get().n, sessionsBefore2fa);

  let secondFactorCookie = mergeCookies(firstStep.csrfCookie, cookieFrom(firstStep.res));
  const challengePage = await request('GET', firstStep.res.headers.location, { headers: { Cookie: secondFactorCookie } });
  assert.strictEqual(challengePage.status, 200);
  secondFactorCookie = mergeCookies(secondFactorCookie, cookieFrom(challengePage));

  const badTotp = await request('POST', '/login/2fa', {
    headers: { Cookie: secondFactorCookie },
    body: form({ _csrf: csrfFrom(challengePage.body), token: '000000', next: '/protected' }),
  });
  assert.strictEqual(badTotp.status, 401);
  secondFactorCookie = mergeCookies(secondFactorCookie, cookieFrom(badTotp));

  const activeSecret = db.prepare('SELECT secret_b32 FROM ui_totp_settings WHERE user_id = ? AND enabled = 1').get(userId).secret_b32;
  const activeCode = uiAuth.generateTotp(activeSecret);
  const goodTotp = await request('POST', '/login/2fa', {
    headers: { Cookie: secondFactorCookie },
    body: form({ _csrf: csrfFrom(badTotp.body), token: activeCode, next: '/protected' }),
  });
  assert.strictEqual(goodTotp.status, 302);
  assert.strictEqual(goodTotp.headers.location, '/protected');
  assert.match(String(goodTotp.headers['set-cookie']), /workship_ui_session=/);
  sessionCookie = cookieFrom(goodTotp);

  const replayStep = await passwordLogin('admin', 'very-long-test-password', '/protected');
  const replayCookie = mergeCookies(replayStep.csrfCookie, cookieFrom(replayStep.res));
  const replayPage = await request('GET', replayStep.res.headers.location, { headers: { Cookie: replayCookie } });
  const replay = await request('POST', '/login/2fa', {
    headers: { Cookie: mergeCookies(replayCookie, cookieFrom(replayPage)) },
    body: form({ _csrf: csrfFrom(replayPage.body), token: activeCode, next: '/protected' }),
  });
  assert.strictEqual(replay.status, 401);

  const recoveryStep = await passwordLogin('admin', 'very-long-test-password', '/protected');
  const recoveryCookie = mergeCookies(recoveryStep.csrfCookie, cookieFrom(recoveryStep.res));
  const recoveryPage = await request('GET', recoveryStep.res.headers.location, { headers: { Cookie: recoveryCookie } });
  const recoveryLogin = await request('POST', '/login/2fa', {
    headers: { Cookie: mergeCookies(recoveryCookie, cookieFrom(recoveryPage)) },
    body: form({ _csrf: csrfFrom(recoveryPage.body), token: recoveryCodes[0], next: '/protected' }),
  });
  assert.strictEqual(recoveryLogin.status, 302);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM ui_totp_recovery_codes WHERE user_id = ? AND used_at IS NOT NULL').get(userId).n, 1);

  const reusedRecoveryStep = await passwordLogin('admin', 'very-long-test-password', '/protected');
  const reusedRecoveryCookie = mergeCookies(reusedRecoveryStep.csrfCookie, cookieFrom(reusedRecoveryStep.res));
  const reusedRecoveryPage = await request('GET', reusedRecoveryStep.res.headers.location, { headers: { Cookie: reusedRecoveryCookie } });
  const reusedRecovery = await request('POST', '/login/2fa', {
    headers: { Cookie: mergeCookies(reusedRecoveryCookie, cookieFrom(reusedRecoveryPage)) },
    body: form({ _csrf: csrfFrom(reusedRecoveryPage.body), token: recoveryCodes[0], next: '/protected' }),
  });
  assert.strictEqual(reusedRecovery.status, 401);

  account = await request('GET', '/account', { headers: { Cookie: sessionCookie } });
  const regenerated = await request('POST', '/account/totp/recovery-codes', {
    headers: { Cookie: sessionCookie },
    body: form({
      _csrf: csrfFrom(account.body),
      current_password: 'very-long-test-password',
      token: recoveryCodes[1],
    }),
  });
  assert.strictEqual(regenerated.status, 200);
  recoveryCodes = recoveryCodesFrom(regenerated.body);
  assert.strictEqual(recoveryCodes.length, 10);

  const disabled = await request('POST', '/account/totp/disable', {
    headers: { Cookie: sessionCookie },
    body: form({
      _csrf: csrfFrom(regenerated.body),
      current_password: 'very-long-test-password',
      token: recoveryCodes[0],
    }),
  });
  assert.strictEqual(disabled.status, 200);
  assert.strictEqual(uiAuth.userHasTotp(userId), false);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM ui_totp_recovery_codes WHERE user_id = ?').get(userId).n, 0);
});

test('TOTP enrollment accepts an existing Base32 authenticator secret', async () => {
  const setup = await passwordLogin();
  assert.strictEqual(setup.res.status, 302);
  const sessionCookie = cookieFrom(setup.res);

  const account = await request('GET', '/account', { headers: { Cookie: sessionCookie } });
  const providedSecret = 'gez dgnbv gy3tqojq gezdgnbvgy3tqojq';
  const start = await request('POST', '/account/totp/start', {
    headers: { Cookie: sessionCookie },
    body: form({ _csrf: csrfFrom(account.body), secret_b32: providedSecret }),
  });
  assert.strictEqual(start.status, 200);
  assert.match(start.body, /GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ/);

  const userId = db.prepare("SELECT id FROM ui_users WHERE username = 'admin'").get().id;
  const pending = db.prepare('SELECT secret_b32 FROM ui_totp_settings WHERE user_id = ? AND pending = 1').get(userId);
  assert.strictEqual(pending.secret_b32, 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');

  const enabled = await request('POST', '/account/totp/enable', {
    headers: { Cookie: sessionCookie },
    body: form({
      _csrf: csrfFrom(start.body),
      current_password: 'very-long-test-password',
      token: uiAuth.generateTotp(pending.secret_b32),
    }),
  });
  assert.strictEqual(enabled.status, 200);
  assert.strictEqual(uiAuth.userHasTotp(userId), true);
});

test('TOTP enrollment accepts otpauth URI and keeps setup visible after bad token', async () => {
  const existing = db.prepare("SELECT id FROM ui_users WHERE username = 'admin'").get();
  if (existing) {
    db.prepare('DELETE FROM ui_totp_recovery_codes WHERE user_id = ?').run(existing.id);
    db.prepare('DELETE FROM ui_totp_settings WHERE user_id = ?').run(existing.id);
  }

  const setup = await passwordLogin();
  assert.strictEqual(setup.res.status, 302);
  const sessionCookie = cookieFrom(setup.res);

  const account = await request('GET', '/account', { headers: { Cookie: sessionCookie } });
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  const uri = `otpauth://totp/Custom:admin?secret=${secret}&issuer=Custom`;
  const start = await request('POST', '/account/totp/start', {
    headers: { Cookie: sessionCookie },
    body: form({ _csrf: csrfFrom(account.body), secret_b32: uri }),
  });
  assert.strictEqual(start.status, 200);
  assert.match(start.body, new RegExp(secret));

  const badEnable = await request('POST', '/account/totp/enable', {
    headers: { Cookie: sessionCookie },
    body: form({
      _csrf: csrfFrom(start.body),
      current_password: 'very-long-test-password',
      token: '000000',
    }),
  });
  assert.strictEqual(badEnable.status, 400);
  assert.match(badEnable.body, /authenticator code does not match this secret/);
  assert.match(badEnable.body, new RegExp(secret));
  assert.match(badEnable.body, /Authenticator setup/);
});
