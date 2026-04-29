const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const Database = require('better-sqlite3');

const repoRoot = path.resolve(__dirname, '..');
const DB_PATH = path.join(repoRoot, 'server', 'db.js');
const RUNTIME_PATH = path.join(repoRoot, 'server', 'worker_runtimes', 'index.js');
const CRED_POOL_PATH = path.join(repoRoot, 'server', 'credential_pool.js');
const CODEX_POOL_PATH = path.join(repoRoot, 'server', 'codex_credential_pool.js');
const CODEX_PROVIDER_PATH = path.join(repoRoot, 'server', 'credential_enrollment', 'providers', 'codex.js');
const CLAUDE_PROVIDER_PATH = path.join(repoRoot, 'server', 'credential_enrollment', 'providers', 'claude.js');
const ENROLL_PATH = path.join(repoRoot, 'server', 'credential_enrollment', 'index.js');

const TASKS_STUB = `CREATE TABLE tasks (id TEXT PRIMARY KEY);`;
const MIGRATION_010 = fs.readFileSync(path.join(repoRoot, 'server', 'migrations', '010-credential-pool.sql'), 'utf8');
const MIGRATION_018 = fs.readFileSync(path.join(repoRoot, 'server', 'migrations', '018-codex-worker-backend.sql'), 'utf8');
const MIGRATION_032 = fs.readFileSync(path.join(repoRoot, 'server', 'migrations', '032-credential-enrollment-sessions.sql'), 'utf8');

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

function resetEnrollmentModules() {
  for (const mod of [RUNTIME_PATH, CRED_POOL_PATH, CODEX_POOL_PATH, CODEX_PROVIDER_PATH, CLAUDE_PROVIDER_PATH, ENROLL_PATH]) {
    delete require.cache[mod];
  }
}

function freshDb() {
  const d = new Database(':memory:');
  d.pragma('foreign_keys = ON');
  d.exec(TASKS_STUB);
  d.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);`);
  d.exec(MIGRATION_010);
  d.exec(`
    ALTER TABLE credential_slots ADD COLUMN live_session_id TEXT;
    CREATE UNIQUE INDEX credential_slots_live_session_id_uniq
      ON credential_slots(live_session_id) WHERE live_session_id IS NOT NULL;
  `);
  d.exec(MIGRATION_018);
  d.exec(`
    ALTER TABLE codex_credential_slots ADD COLUMN live_session_id TEXT;
    CREATE UNIQUE INDEX codex_credential_slots_live_session_id_uniq
      ON codex_credential_slots(live_session_id) WHERE live_session_id IS NOT NULL;
  `);
  d.exec(MIGRATION_032);
  const taskIds = [];
  for (let i = 1; i <= 10; i += 1) {
    taskIds.push(`busy-${i}`);
  }
  const taskInsert = d.prepare('INSERT INTO tasks (id) VALUES (?)');
  for (const id of taskIds) taskInsert.run(id);
  return d;
}

function loadEnrollment(runtimeStub, db) {
  resetEnrollmentModules();
  preload(DB_PATH, { db, migrate: () => {}, DB_PATH: ':memory:' });
  preload(RUNTIME_PATH, runtimeStub);
  return require(ENROLL_PATH);
}

const CODEX_RAW = JSON.stringify({
  auth_mode: 'chatgpt',
  tokens: { refresh_token: 'codex-refresh-token' },
});

const CLAUDE_RAW = JSON.stringify({
  claudeAiOauth: {
    accessToken: 'claude-access-token',
    refreshToken: 'claude-refresh-token',
  },
});

test('provider registry exposes Codex and Claude enrollment metadata', () => {
  const enrollment = loadEnrollment({
    selectedRuntimeId: () => 'docker',
    capabilities: () => ({ supportsCredentialEnrollment: true, supportsPty: true }),
    spawnCredentialEnrollment: async () => 'docker:enroll-1',
    readFile: async () => CODEX_RAW,
    destroy: async () => {},
  }, freshDb());

  const providers = enrollment.listProviders();
  assert.deepStrictEqual(providers.map((p) => p.id).sort(), ['claude', 'codex']);
  assert.strictEqual(enrollment.getProvider('codex').authPath, '/home/worker/.codex/auth.json');
  assert.strictEqual(enrollment.getProvider('claude').authPath, '/home/worker/.claude/.credentials.json');
  assert.strictEqual(enrollment.getProvider('codex').enrollmentUi.requiresCode, true);
  assert.strictEqual(enrollment.getProvider('claude').enrollmentUi.requiresToken, true);
  assert.strictEqual(enrollment.SESSION_TTL_SECONDS, 10 * 60);
});

test('Claude provider reconstructs auth URLs wrapped by tmux capture', () => {
  const enrollment = loadEnrollment({
    selectedRuntimeId: () => 'docker',
    capabilities: () => ({ supportsCredentialEnrollment: true, supportsPty: true }),
    spawnCredentialEnrollment: async () => 'docker:enroll-1',
    readFile: async () => CLAUDE_RAW,
    destroy: async () => {},
  }, freshDb());

  const wrappedOutput = [
    'Open the following URL in your browser:',
    'https://claude.com/cai/oauth/authorize?code=t',
    'his-is-the-rest-of-the-code&state=abc123',
    'Paste the authorization token here:',
  ].join('\n');

  const parsed = enrollment.getProvider('claude').parseDeviceAuth(wrappedOutput);
  assert.strictEqual(parsed.ready, true);
  assert.strictEqual(
    parsed.url,
    'https://claude.com/cai/oauth/authorize?code=this-is-the-rest-of-the-code&state=abc123',
  );
});

test('Claude provider reconstructs auth URLs from actual tmux hard wraps', () => {
  const enrollment = loadEnrollment({
    selectedRuntimeId: () => 'docker',
    capabilities: () => ({ supportsCredentialEnrollment: true, supportsPty: true }),
    spawnCredentialEnrollment: async () => 'docker:enroll-1',
    readFile: async () => CLAUDE_RAW,
    destroy: async () => {},
  }, freshDb());

  const tmuxOutput = [
    'Opening browser to sign in...',
    "If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=t",
    'rue&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code&redirect_u',
    'ri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=org%3Acreat',
    'e_api_key+user%3Aprofile+user%3Ainference+user%3Asessions%3Aclaude_code+user%3Am',
    'cp_servers+user%3Afile_upload&code_challenge=MRdYRYdxRW9qMcyb4NbqWI1SaS5lLCCERBd',
    '6rZ9Ye3Q&code_challenge_method=S256&state=XlAI7mKdKt0r5ssBVnJ7dS8eFN5GCpSuaouNYF',
    'EgJjQ',
  ].join('\n');

  const parsed = enrollment.getProvider('claude').parseDeviceAuth(tmuxOutput);
  assert.strictEqual(parsed.ready, true);
  assert.strictEqual(
    parsed.url,
    'https://claude.com/cai/oauth/authorize?code=true&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&scope=org%3Acreate_api_key+user%3Aprofile+user%3Ainference+user%3Asessions%3Aclaude_code+user%3Amcp_servers+user%3Afile_upload&code_challenge=MRdYRYdxRW9qMcyb4NbqWI1SaS5lLCCERBd6rZ9Ye3Q&code_challenge_method=S256&state=XlAI7mKdKt0r5ssBVnJ7dS8eFN5GCpSuaouNYFEgJjQ',
  );
});

test('startSession/importSession imports into both pools and destroys the runtime on success', async () => {
  const calls = { readFile: [], destroy: [] };
  const db = freshDb();
  const enrollment = loadEnrollment({
    selectedRuntimeId: () => 'docker',
    capabilities: () => ({ supportsCredentialEnrollment: true, supportsPty: true }),
    spawnCredentialEnrollment: async ({ providerId }) => `docker:enroll-${providerId}`,
    readFile: async (runtimeId, filePath) => {
      calls.readFile.push([runtimeId, filePath]);
      if (filePath.includes('/.codex/')) return CODEX_RAW;
      if (filePath.includes('/.claude/')) return CLAUDE_RAW;
      throw new Error(`unexpected path ${filePath}`);
    },
    destroy: async (runtimeId) => { calls.destroy.push(runtimeId); },
  }, db);

  const codexSession = enrollment.createSession({ provider: 'codex', user: 'alice' });
  const claudeSession = enrollment.createSession({ provider: 'claude', user: 'alice' });
  await enrollment.startSession(codexSession.id);
  await enrollment.startSession(claudeSession.id);

  const codexResult = await enrollment.importSession(codexSession.id);
  const claudeResult = await enrollment.importSession(claudeSession.id);

  assert.strictEqual(codexResult.session.status, 'imported');
  assert.strictEqual(codexResult.session.imported_slot_id, 1);
  assert.strictEqual(codexResult.session.runtime_id, null);
  assert.strictEqual(claudeResult.session.status, 'imported');
  assert.strictEqual(claudeResult.session.imported_slot_id, 1);
  assert.strictEqual(claudeResult.session.runtime_id, null);
  assert.strictEqual(db.prepare('SELECT status FROM codex_credential_slots WHERE id = 1').get().status, 'idle');
  assert.strictEqual(db.prepare('SELECT status FROM credential_slots WHERE id = 1').get().status, 'idle');
  assert.deepStrictEqual(calls.destroy, ['docker:enroll-codex', 'docker:enroll-claude']);
  assert.strictEqual(calls.readFile.length, 2);
});

test('importSession keeps the runtime when the target slot is in-use', async () => {
  const db = freshDb();
  const enrollment = loadEnrollment({
    selectedRuntimeId: () => 'docker',
    capabilities: () => ({ supportsCredentialEnrollment: true, supportsPty: true }),
    spawnCredentialEnrollment: async () => 'docker:enroll-keep',
    readFile: async () => CLAUDE_RAW,
    destroy: async () => {
      throw new Error('should not destroy on slot failure');
    },
  }, db);

  db.prepare(`UPDATE credential_slots SET status = 'in-use', task_id = 'busy-1' WHERE id = 1`).run();
  const session = enrollment.createSession({ provider: 'claude', targetSlotId: 1 });
  await enrollment.startSession(session.id);
  const result = await enrollment.importSession(session.id, { targetSlotId: 1 });

  assert.strictEqual(result.session.status, 'running');
  assert.match(result.session.error, /credential import failed:/);
  assert.strictEqual(enrollment.getSession(session.id).runtime_id, 'docker:enroll-keep');
});

test('importSession keeps the session running when the auth file is missing', async () => {
  const db = freshDb();
  const destroyCalls = [];
  const enrollment = loadEnrollment({
    selectedRuntimeId: () => 'docker',
    capabilities: () => ({ supportsCredentialEnrollment: true, supportsPty: true }),
    spawnCredentialEnrollment: async () => 'docker:enroll-missing',
    readFile: async () => {
      const err = new Error('ENOENT: no such file or directory, open /home/worker/.codex/auth.json');
      err.code = 'ENOENT';
      throw err;
    },
    destroy: async (runtimeId) => { destroyCalls.push(runtimeId); },
  }, db);

  const session = enrollment.createSession({ provider: 'codex' });
  await enrollment.startSession(session.id);
  const result = await enrollment.importSession(session.id);

  assert.strictEqual(result.session.status, 'running');
  assert.match(result.session.error, /auth file not found yet/);
  assert.strictEqual(result.slot, null);
  assert.deepStrictEqual(destroyCalls, []);
});

test('importSession does not mark the session imported when runtime destroy fails', async () => {
  const db = freshDb();
  const enrollment = loadEnrollment({
    selectedRuntimeId: () => 'docker',
    capabilities: () => ({ supportsCredentialEnrollment: true, supportsPty: true }),
    spawnCredentialEnrollment: async () => 'docker:enroll-destroy-fail',
    readFile: async () => CODEX_RAW,
    destroy: async () => {
      throw new Error('destroy failed');
    },
  }, db);

  const session = enrollment.createSession({ provider: 'codex' });
  await enrollment.startSession(session.id);
  const result = await enrollment.importSession(session.id);

  assert.strictEqual(result.session.status, 'running');
  assert.strictEqual(result.session.imported_slot_id, 1);
  assert.match(result.session.error, /runtime destroy failed: destroy failed/);
  assert.strictEqual(enrollment.getSession(session.id).status, 'running');
});

test('cleanupExpiredSessions marks expired sessions and destroys their runtime', async () => {
  const destroyCalls = [];
  const db = freshDb();
  const enrollment = loadEnrollment({
    selectedRuntimeId: () => 'docker',
    capabilities: () => ({ supportsCredentialEnrollment: true, supportsPty: true }),
    spawnCredentialEnrollment: async () => 'docker:enroll-expire',
    readFile: async () => CODEX_RAW,
    destroy: async (runtimeId) => { destroyCalls.push(runtimeId); },
  }, db);

  const session = enrollment.createSession({ provider: 'codex' });
  db.prepare(`
    UPDATE credential_enrollment_sessions
    SET status = 'running', runtime_id = ?, expires_at = ?, updated_at = ?
    WHERE id = ?
  `).run('docker:enroll-expire', Math.floor(Date.now() / 1000) - 10, Math.floor(Date.now() / 1000) - 10, session.id);

  const cleaned = await enrollment.cleanupExpiredSessions();
  const updated = enrollment.getSession(session.id);

  assert.strictEqual(cleaned, 1);
  assert.strictEqual(updated.status, 'expired');
  assert.strictEqual(updated.ended_at > 0, true);
  assert.deepStrictEqual(destroyCalls, ['docker:enroll-expire']);
});

test('cleanupExpiredSessions enforces the hard 10 minute lifetime for older sessions', async () => {
  const destroyCalls = [];
  const db = freshDb();
  const enrollment = loadEnrollment({
    selectedRuntimeId: () => 'docker',
    capabilities: () => ({ supportsCredentialEnrollment: true, supportsPty: true }),
    spawnCredentialEnrollment: async () => 'docker:enroll-old-ttl',
    readFile: async () => CODEX_RAW,
    destroy: async (runtimeId) => { destroyCalls.push(runtimeId); },
  }, db);

  const now = Math.floor(Date.now() / 1000);
  const session = enrollment.createSession({ provider: 'codex' });
  db.prepare(`
    UPDATE credential_enrollment_sessions
    SET status = 'running', runtime_id = ?, created_at = ?, expires_at = ?, updated_at = ?
    WHERE id = ?
  `).run('docker:enroll-old-ttl', now - (11 * 60), now + (49 * 60), now - (11 * 60), session.id);

  const cleaned = await enrollment.cleanupExpiredSessions(now);
  const updated = enrollment.getSession(session.id);

  assert.strictEqual(cleaned, 1);
  assert.strictEqual(updated.status, 'expired');
  assert.deepStrictEqual(destroyCalls, ['docker:enroll-old-ttl']);
});

test('cleanupExpiredSessions also removes stale terminal enrollment runtimes', async () => {
  const destroyCalls = [];
  const db = freshDb();
  const enrollment = loadEnrollment({
    selectedRuntimeId: () => 'docker',
    capabilities: () => ({ supportsCredentialEnrollment: true, supportsPty: true }),
    spawnCredentialEnrollment: async () => 'docker:enroll-stale',
    readFile: async () => CODEX_RAW,
    destroy: async (runtimeId) => { destroyCalls.push(runtimeId); },
  }, db);

  const session = enrollment.createSession({ provider: 'codex' });
  db.prepare(`
    UPDATE credential_enrollment_sessions
    SET status = 'imported', runtime_id = ?, imported_slot_id = 1, ended_at = ?, updated_at = ?
    WHERE id = ?
  `).run('docker:enroll-stale', Math.floor(Date.now() / 1000), Math.floor(Date.now() / 1000), session.id);

  const cleaned = await enrollment.cleanupExpiredSessions();
  const updated = enrollment.getSession(session.id);

  assert.strictEqual(cleaned, 1);
  assert.strictEqual(updated.status, 'imported');
  assert.strictEqual(updated.runtime_id, null);
  assert.deepStrictEqual(destroyCalls, ['docker:enroll-stale']);
});

test('cleanupExpiredSessions removes Docker enrollment runtimes that are no longer active in DB', async () => {
  const destroyCalls = [];
  const db = freshDb();
  const now = Math.floor(Date.now() / 1000);
  const enrollment = loadEnrollment({
    selectedRuntimeId: () => 'docker',
    capabilities: () => ({ supportsCredentialEnrollment: true, supportsPty: true }),
    spawnCredentialEnrollment: async () => 'docker:unused',
    readFile: async () => CODEX_RAW,
    destroy: async (runtimeId) => { destroyCalls.push(runtimeId); },
    listCredentialEnrollmentRuntimes: async () => [
      { runtime_id: 'docker:workship-enroll-active', session_id: 'active-session' },
      { runtime_id: 'docker:workship-enroll-done', session_id: 'done-session' },
      { runtime_id: 'docker:workship-enroll-missing', session_id: 'missing-session' },
      { runtime_id: 'docker:workship-enroll-expired', session_id: 'expired-session' },
    ],
  }, db);

  db.prepare(`
    INSERT INTO credential_enrollment_sessions (
      id, user, provider, target_slot_id, status, runtime_id, error,
      imported_slot_id, created_at, updated_at, expires_at, ended_at
    ) VALUES
      ('active-session', NULL, 'codex', NULL, 'running', 'docker:workship-enroll-active', NULL,
       NULL, ?, ?, ?, NULL),
      ('done-session', NULL, 'codex', NULL, 'imported', NULL, NULL,
       1, ?, ?, ?, ?),
      ('expired-session', NULL, 'codex', NULL, 'expired', NULL, NULL,
       NULL, ?, ?, ?, NULL)
  `).run(
    now,
    now,
    now + 300,
    now - 700,
    now - 700,
    now - 100,
    now - 600,
    now - 700,
    now - 700,
    now - 100,
  );

  const cleaned = await enrollment.cleanupExpiredSessions(now);
  const active = enrollment.getSession('active-session');
  const done = enrollment.getSession('done-session');
  const expired = enrollment.getSession('expired-session');

  assert.strictEqual(cleaned, 3);
  assert.deepStrictEqual(destroyCalls, [
    'docker:workship-enroll-done',
    'docker:workship-enroll-missing',
    'docker:workship-enroll-expired',
  ]);
  assert.strictEqual(active.status, 'running');
  assert.strictEqual(active.runtime_id, 'docker:workship-enroll-active');
  assert.strictEqual(done.status, 'imported');
  assert.strictEqual(done.runtime_id, null);
  assert.strictEqual(expired.status, 'expired');
  assert.strictEqual(expired.runtime_id, null);
});

test('startSession does not resurrect a cancelled session when spawn resolves late', async () => {
  const destroyCalls = [];
  let resolveSpawn;
  const db = freshDb();
  const enrollment = loadEnrollment({
    selectedRuntimeId: () => 'docker',
    capabilities: () => ({ supportsCredentialEnrollment: true, supportsPty: true }),
    spawnCredentialEnrollment: async () => new Promise((resolve) => {
      resolveSpawn = resolve;
    }),
    readFile: async () => CODEX_RAW,
    destroy: async (runtimeId) => { destroyCalls.push(runtimeId); },
  }, db);

  const session = enrollment.createSession({ provider: 'codex' });
  const startPromise = enrollment.startSession(session.id);
  const cancelled = await enrollment.cancelSession(session.id);
  resolveSpawn('docker:enroll-cancel-race');
  const started = await startPromise;
  const finalSession = enrollment.getSession(session.id);

  assert.strictEqual(cancelled.status, 'cancelled');
  assert.strictEqual(started.status, 'cancelled');
  assert.strictEqual(finalSession.status, 'cancelled');
  assert.strictEqual(finalSession.runtime_id, null);
  assert.deepStrictEqual(destroyCalls, ['docker:enroll-cancel-race']);
});
