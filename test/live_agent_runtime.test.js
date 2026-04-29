// Focused tests for live-agent runtime lifecycle transitions.
// - create/list/get
// - start session success/failure
// - stop/discard behaviors

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const runtimePath = path.resolve(repoRoot, 'server', 'live_agent_runtime.js');
const dbPath = path.resolve(repoRoot, 'server', 'db.js');
const runtimeIndexPath = path.resolve(repoRoot, 'server', 'worker_runtimes', 'index.js');
const agentBackendPath = path.resolve(repoRoot, 'server', 'agent_backends', 'index.js');
const settingsPath = path.resolve(repoRoot, 'server', 'settings.js');
const operatorTokensPath = path.resolve(repoRoot, 'server', 'operator_tokens.js');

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

function freshDb() {
  const state = {
    sessions: [],
    events: [],
    settings: new Map(),
  };

  function clone(row) {
    return row ? { ...row } : null;
  }

  function findSession(id) {
    return state.sessions.find((row) => row.id === id) || null;
  }

  function updateSession(id, mutator) {
    const row = findSession(id);
    if (!row) return 0;
    mutator(row);
    return 1;
  }

  return {
    _state: state,
    pragma: () => {},
    exec: () => {},
    prepare(sql) {
      const normalized = String(sql || '').replace(/\s+/g, ' ').trim();
      if (normalized.startsWith('INSERT INTO live_agent_sessions')) {
        return {
          run: (id, user, title, backend, sessionKind, createdAt, updatedAt) => {
            state.sessions.push({
              id,
              user,
              title,
              backend,
              session_kind: sessionKind || 'live',
              status: 'starting',
              vm_id: null,
              slot_id: null,
              created_at: createdAt,
              updated_at: updatedAt,
              ended_at: null,
              error: null,
              operator_token_hash: null,
              operator_token_expires_at: null,
              operator_token_revoked_at: null,
            });
            return { changes: 1 };
          },
        };
      }
      if (normalized === 'SELECT * FROM live_agent_sessions WHERE id = ?') {
        return { get: (id) => clone(findSession(id)) };
      }
      if (normalized === 'SELECT * FROM live_agent_sessions ORDER BY created_at DESC, updated_at DESC') {
        return {
          all: () => state.sessions
            .slice()
            .sort((a, b) => (b.created_at - a.created_at) || (b.updated_at - a.updated_at))
            .map(clone),
        };
      }
      if (normalized.startsWith("UPDATE live_agent_sessions SET slot_id = ?, updated_at = ? WHERE id = ? AND status = 'starting'")) {
        return {
          run: (slotId, updatedAt, id) => ({
            changes: updateSession(id, (row) => {
              if (row.status !== 'starting') return;
              row.slot_id = slotId;
              row.updated_at = updatedAt;
            }),
          }),
        };
      }
      if (normalized.startsWith("UPDATE live_agent_sessions SET vm_id = ?, status = 'running', updated_at = ?, error = NULL WHERE id = ? AND status = 'starting'")) {
        return {
          run: (vmId, updatedAt, id) => ({
            changes: updateSession(id, (row) => {
              if (row.status !== 'starting') return;
              row.vm_id = vmId;
              row.status = 'running';
              row.updated_at = updatedAt;
              row.error = null;
            }),
          }),
        };
      }
      if (normalized.startsWith('UPDATE live_agent_sessions SET operator_token_hash = ?, operator_token_expires_at = ?, operator_token_revoked_at = NULL, updated_at = ? WHERE id = ? AND session_kind = \'main-agent\'')) {
        return {
          run: (hash, expiresAt, updatedAt, id) => ({
            changes: updateSession(id, (row) => {
              if (row.session_kind !== 'main-agent') return;
              row.operator_token_hash = hash;
              row.operator_token_expires_at = expiresAt;
              row.operator_token_revoked_at = null;
              row.updated_at = updatedAt;
            }),
          }),
        };
      }
      if (normalized.startsWith('UPDATE live_agent_sessions SET operator_token_revoked_at = COALESCE(operator_token_revoked_at, ?), updated_at = ? WHERE id = ? AND session_kind = \'main-agent\'')) {
        return {
          run: (revokedAt, updatedAt, id) => ({
            changes: updateSession(id, (row) => {
              if (row.session_kind !== 'main-agent') return;
              row.operator_token_revoked_at = row.operator_token_revoked_at ?? revokedAt;
              row.updated_at = updatedAt;
            }),
          }),
        };
      }
      if (normalized.startsWith("UPDATE live_agent_sessions SET status = 'failed', vm_id = NULL, error = ?, updated_at = ?, ended_at = ? WHERE id = ?")) {
        return {
          run: (error, updatedAt, endedAt, id) => ({
            changes: updateSession(id, (row) => {
              row.status = 'failed';
              row.vm_id = null;
              row.error = error;
              row.updated_at = updatedAt;
              row.ended_at = endedAt;
            }),
          }),
        };
      }
      if (normalized.startsWith('UPDATE live_agent_sessions SET status = ?, vm_id = ?, error = ?, ended_at = ?, updated_at = ? WHERE id = ?')) {
        return {
          run: (status, vmId, error, endedAt, updatedAt, id) => ({
            changes: updateSession(id, (row) => {
              row.status = status;
              row.vm_id = vmId;
              row.error = error;
              row.ended_at = endedAt;
              row.updated_at = updatedAt;
            }),
          }),
        };
      }
      if (normalized.startsWith("UPDATE live_agent_sessions SET status = 'failed', vm_id = ?, error = ?, updated_at = ?, ended_at = COALESCE(ended_at, ?) WHERE id = ?")) {
        return {
          run: (vmId, error, updatedAt, endedAt, id) => ({
            changes: updateSession(id, (row) => {
              row.status = 'failed';
              row.vm_id = vmId;
              row.error = error;
              row.updated_at = updatedAt;
              row.ended_at = row.ended_at ?? endedAt;
            }),
          }),
        };
      }
      if (normalized.startsWith('SELECT * FROM live_agent_sessions WHERE operator_token_hash = ? LIMIT 1')) {
        return {
          get: (hash) => clone(state.sessions.find((row) => row.operator_token_hash === hash) || null),
        };
      }
      if (normalized.startsWith("UPDATE live_agent_sessions SET status = 'stopping', updated_at = ? WHERE id = ? AND status NOT IN ('stopping', 'stopped', 'failed')")) {
        return {
          run: (updatedAt, id) => ({
            changes: updateSession(id, (row) => {
              if (['stopping', 'stopped', 'failed'].includes(row.status)) return;
              row.status = 'stopping';
              row.updated_at = updatedAt;
            }),
          }),
        };
      }
      if (normalized.startsWith('UPDATE live_agent_sessions SET status = \'stopped\' WHERE id = ?') || normalized.startsWith("UPDATE live_agent_sessions SET status='stopped' WHERE id=?")) {
        return {
          run: (id) => ({
            changes: updateSession(id, (row) => {
              row.status = 'stopped';
            }),
          }),
        };
      }
      if (normalized.startsWith('DELETE FROM live_agent_sessions WHERE id = ?')) {
        return {
          run: (id) => {
            const before = state.sessions.length;
            state.sessions = state.sessions.filter((row) => row.id !== id);
            return { changes: before === state.sessions.length ? 0 : 1 };
          },
        };
      }
      if (normalized.startsWith('INSERT INTO live_agent_session_events')) {
        return {
          run: (sessionId, kind, bodyMd, payloadJson, createdAt) => {
            if (!state.events) state.events = [];
            state.events.push({ session_id: sessionId, kind, body_md: bodyMd, payload_json: payloadJson, created_at: createdAt });
            return { changes: 1 };
          },
        };
      }
      if (normalized.startsWith("SELECT * FROM live_agent_sessions WHERE status IN ('starting', 'stopping', 'running')")) {
        return {
          all: () => state.sessions
            .filter((row) => ['starting', 'stopping', 'running'].includes(row.status))
            .map(clone),
        };
      }
      if (normalized.startsWith('SELECT value FROM settings WHERE key = ?')) {
        return {
          get: (key) => (state.settings.has(key) ? { value: state.settings.get(key) } : undefined),
        };
      }
      if (normalized.startsWith('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')) {
        return {
          run: (key, value) => {
            state.settings.set(key, value);
            return { changes: 1 };
          },
        };
      }
      throw new Error(`Unsupported SQL: ${normalized}`);
    },
  };
}

function setSessionFields(db, id, fields) {
  const row = db._state.sessions.find((item) => item.id === id);
  if (!row) throw new Error(`missing session ${id}`);
  Object.assign(row, fields);
}

function setupRuntime({
  db,
  checkoutResult = { backend: { id: 'codex' }, slot: { id: 1, credentials_json: '{"auth":"ok"}' } },
  spawnLiveAgent = async () => 301,
  spawnMainAgent = async () => 302,
  runtimeStop = async () => {},
  runtimeDestroy = async () => {},
  selectedRuntime = () => ({ id: 'pve' }),
  capabilities = (id) => ({
    supportsTask: true,
    supportsLiveAgent: true,
    supportsMainAgent: false,
    supportsPty: true,
    supportsRootfsWrite: true,
    supportsMounts: true,
    supportsExec: true,
    runtimeId: id,
  }),
  authFiles = [{ path: '/tmp/.auth', content: '{"auth":"ok"}', mode: '0600' }],
  backendRuntimeName = 'codex',
  checkinForLiveSession = () => {},
  listBackends = () => [{ id: 'codex', label: 'Codex', execution: 'agent-exec-pipeline', model_setting: null }],
  runtimeForTask = () => ({
    backend: 'codex',
    execution: 'agent-exec-pipeline',
    model: 'gpt-test',
    effort: 'medium',
  }),
}) {
  const calls = {
    checkout: 0,
    checkin: 0,
    spawn: 0,
    spawnMain: 0,
    stop: 0,
    destroy: 0,
  };
  preload(dbPath, { db, migrate: () => {}, DB_PATH: ':memory:' });
  preload(runtimeIndexPath, {
    selectedRuntime,
    capabilities,
    spawnLiveAgent: async (...args) => {
      calls.spawn += 1;
      return spawnLiveAgent(...args);
    },
    spawnMainAgent: async (...args) => {
      calls.spawnMain += 1;
      return spawnMainAgent(...args);
    },
    stop: async (...args) => {
      calls.stop += 1;
      return runtimeStop(...args);
    },
    destroy: async (...args) => {
      calls.destroy += 1;
      return runtimeDestroy(...args);
    },
  });
  preload(agentBackendPath, {
    listBackends,
    getBackend: (id) => {
      if (String(id || '').trim() === 'codex') {
        return { id: 'codex', execution: 'agent-exec-pipeline' };
      }
      if (String(id || '').trim() === 'claude') {
        return { id: 'claude', execution: 'claude-main' };
      }
      return null;
    },
    runtimeForTask,
    checkoutForLiveSession: (...args) => {
      calls.checkout += 1;
      return checkoutResult;
    },
    authFilesForLiveSession: () => ({ backend: backendRuntimeName, files: authFiles }),
    checkinForLiveSession: (...args) => {
      calls.checkin += 1;
      return checkinForLiveSession(...args);
    },
  });
  preload(settingsPath, {
    getSetting: (k, d) => (db._state.settings.has(k) ? db._state.settings.get(k) : d),
    setSetting: (k, v) => {
      db._state.settings.set(k, v);
    },
  });
  delete require.cache[operatorTokensPath];
  delete require.cache[runtimePath];
  const runtime = require(runtimePath);
  return { runtime, calls };
}

test('createSession + listSessions returns starting sessions', () => {
  const db = freshDb();
  const { runtime } = setupRuntime({ db });
  const row = runtime.createSession({ title: 'Test', backend: 'codex' });
  assert.strictEqual(row.status, 'starting');
  const rows = runtime.listSessions();
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].id, row.id);
});

test('startSession transitions to running and stores vm_id', async () => {
  const db = freshDb();
  const { runtime, calls } = setupRuntime({
    db,
    spawnLiveAgent: async () => 777,
  });
  const row = runtime.createSession({ title: 'Live', backend: 'codex' });
  const started = await runtime.startSession(row.id);
  assert.strictEqual(started.status, 'running');
  assert.strictEqual(started.vm_id, 777);
  assert.strictEqual(calls.spawn, 1);
});

test('startSession passes raw session id to live-agent tmux naming input', async () => {
  const db = freshDb();
  const captured = {};
  const { runtime } = setupRuntime({
    db,
    spawnLiveAgent: async (options) => {
      captured.id = options?.id;
      captured.sessionName = options?.sessionName;
      return 404;
    },
  });
  const row = runtime.createSession({ title: 'Naming', backend: 'codex' });
  await runtime.startSession(row.id);
  assert.strictEqual(captured.id, row.id);
  assert.strictEqual(captured.sessionName, row.id);
});

test('startSession passes live-agent env as plain object accepted by pve', async () => {
  const db = freshDb();
  const { runtime } = setupRuntime({
    db,
    spawnLiveAgent: async (options) => {
      assert.strictEqual(typeof options.env, 'object');
      assert.strictEqual(options.env.LIVE_AGENT_ID, options.id);
      assert.strictEqual(options.env.LIVE_AGENT_BACKEND, 'codex');
      return 405;
    },
  });
  const row = runtime.createSession({ title: 'Env object', backend: 'codex' });
  const started = await runtime.startSession(row.id);
  assert.strictEqual(started.status, 'running');
  assert.strictEqual(started.vm_id, 405);
});

test('startSession passes codex model and effort argv to live agent', async () => {
  const db = freshDb();
  const { runtime } = setupRuntime({
    db,
    spawnLiveAgent: async (options) => {
      assert.deepStrictEqual(options.backendCommand, [
        'codex',
        '-m',
        'gpt-5.5',
        '-c',
        'model_reasoning_effort="high"',
      ]);
      return 406;
    },
    runtimeForTask: () => ({
      backend: 'codex',
      execution: 'agent-exec-pipeline',
      model: 'gpt-5.5',
      effort: 'high',
    }),
  });
  const row = runtime.createSession({ title: 'Model effort', backend: 'codex' });
  const started = await runtime.startSession(row.id);
  assert.strictEqual(started.status, 'running');
});

test('startSession fails when no live credential slot is available', async () => {
  const db = freshDb();
  const { runtime } = setupRuntime({
    db,
    checkoutResult: null,
  });
  const row = runtime.createSession({ title: 'No slot', backend: 'codex' });
  const started = await runtime.startSession(row.id);
  assert.strictEqual(started.status, 'failed');
  assert.strictEqual(started.vm_id, null);
  assert.ok(started.error.includes('no live credential slot available'));
});

test('startSession rejects when selected runtime lacks live-agent capability', async () => {
  const db = freshDb();
  const { runtime, calls } = setupRuntime({
    db,
    selectedRuntime: () => ({ id: 'docker' }),
    capabilities: (id) => ({
      supportsTask: true,
      supportsLiveAgent: id !== 'docker',
      supportsPty: true,
      supportsRootfsWrite: true,
      supportsMounts: true,
      supportsExec: true,
    }),
  });
  const row = runtime.createSession({ title: 'No live', backend: 'codex' });
  const started = await runtime.startSession(row.id);
  assert.strictEqual(started.status, 'failed');
  assert.ok(started.error.includes('selected worker runtime "docker" does not support live agents'));
  assert.strictEqual(calls.spawn, 0);
});

test('startSession fails session when runtime lookup throws before checkout', async () => {
  const db = freshDb();
  const { runtime, calls } = setupRuntime({
    db,
    selectedRuntime: () => {
      throw new Error('registry unavailable');
    },
  });
  const row = runtime.createSession({ title: 'Lookup fail', backend: 'codex' });
  const started = await runtime.startSession(row.id);
  assert.strictEqual(started.status, 'failed');
  assert.ok(started.error.includes('worker runtime lookup failed: registry unavailable'));
  assert.strictEqual(calls.checkout, 0);
  assert.strictEqual(calls.spawn, 0);
});

test('startSession for main-agent sessions uses spawnMainAgent and main-agent env', async () => {
  const db = freshDb();
  const captured = {};
  const { runtime, calls } = setupRuntime({
    db,
    capabilities: () => ({
      supportsTask: true,
      supportsLiveAgent: true,
      supportsMainAgent: true,
      supportsPty: true,
      supportsRootfsWrite: true,
      supportsMounts: true,
      supportsExec: true,
    }),
    spawnMainAgent: async (options) => {
      captured.token = options.env.WORKSHIP_OPERATOR_TOKEN;
      assert.strictEqual(options.env.WORKSHIP_MAIN_AGENT_ID, options.id);
      assert.strictEqual(typeof options.env.WORKSHIP_OPERATOR_TOKEN, 'string');
      assert.ok(options.env.WORKSHIP_OPERATOR_TOKEN.length > 0);
      assert.strictEqual(options.helperBundle, 'workship-operator');
      assert.strictEqual(options.sessionName, options.id);
      return 808;
    },
  });
  const row = runtime.createSession({ title: 'Main', backend: 'codex', sessionKind: 'main-agent' });
  const started = await runtime.startSession(row.id);
  assert.strictEqual(started.status, 'running', started.error || 'no error');
  assert.strictEqual(started.vm_id, 808);
  assert.strictEqual(calls.spawnMain, 1);
  assert.strictEqual(calls.spawn, 0);
  assert.ok(captured.token);
  assert.strictEqual(db._state.sessions[0].operator_token_revoked_at, null);
  assert.ok(db._state.sessions[0].operator_token_hash);
  assert.notStrictEqual(db._state.sessions[0].operator_token_hash, captured.token);
});

test('startSession for codex main-agent sessions trusts worker workspaces', async () => {
  const db = freshDb();
  const captured = {};
  const { runtime } = setupRuntime({
    db,
    capabilities: () => ({
      supportsTask: true,
      supportsLiveAgent: true,
      supportsMainAgent: true,
      supportsPty: true,
      supportsRootfsWrite: true,
      supportsMounts: true,
      supportsExec: true,
    }),
    authFiles: [
      { path: '/home/worker/.codex/auth.json', content: '{"auth":"ok"}', mode: '0600' },
    ],
    backendRuntimeName: 'codex',
    spawnMainAgent: async (options) => {
      captured.options = options;
      return 810;
    },
  });

  const row = runtime.createSession({ title: 'Codex Main', backend: 'codex', sessionKind: 'main-agent' });
  const started = await runtime.startSession(row.id);

  assert.strictEqual(started.status, 'running', started.error || 'no error');
  assert.ok(captured.options.authFiles.some((f) => f.path === '/home/worker/.codex/auth.json'));
  const config = captured.options.authFiles.find((f) => f.path === '/home/worker/.codex/config.toml');
  assert.ok(config);
  assert.match(config.content, /\[projects."\/home\/worker"]/);
  assert.match(config.content, /\[projects."\/home\/worker\/Dev"]/);
  assert.match(config.content, /trust_level = "trusted"/);
});

test('startSession for claude main-agent sessions uses worker-like prep without role prompt', async () => {
  const db = freshDb();
  const captured = {};
  const { runtime } = setupRuntime({
    db,
    capabilities: () => ({
      supportsTask: true,
      supportsLiveAgent: true,
      supportsMainAgent: true,
      supportsPty: true,
      supportsRootfsWrite: true,
      supportsMounts: true,
      supportsExec: true,
    }),
    authFiles: [
      { path: '/home/worker/.claude/.credentials.json', content: '{"claudeAiOauth":{"refreshToken":"rt"}}', mode: '0600' },
    ],
    backendRuntimeName: 'claude',
    listBackends: () => [{ id: 'claude', label: 'Claude Code', execution: 'claude-main' }],
    runtimeForTask: () => ({
      backend: 'claude',
      execution: 'claude-main',
      model: 'medium',
      effort: 'medium',
    }),
    spawnMainAgent: async (options) => {
      captured.options = options;
      return 809;
    },
  });

  const row = runtime.createSession({ title: 'Claude Main', backend: 'claude', sessionKind: 'main-agent' });
  const started = await runtime.startSession(row.id);

  assert.strictEqual(started.status, 'running', started.error || 'no error');
  assert.ok(captured.options.authFiles.some((f) => f.path === '/home/worker/.claude/.credentials.json'));
  assert.ok(captured.options.authFiles.some((f) => f.path === '/home/worker/.claude/settings.json'));
  const profile = captured.options.authFiles.find((f) => f.path === '/home/worker/.claude.json');
  assert.ok(profile);
  const profileJson = JSON.parse(profile.content);
  assert.strictEqual(profileJson.hasCompletedOnboarding, true);
  assert.strictEqual(profileJson.projects['/home/worker'].hasTrustDialogAccepted, true);
  assert.strictEqual(profileJson.projects['/home/worker'].hasCompletedProjectOnboarding, true);
  assert.strictEqual(profileJson.projects['/home/worker/Dev'].hasTrustDialogAccepted, true);
  assert.strictEqual(profileJson.projects['/home/worker/Dev'].hasCompletedProjectOnboarding, true);
  assert.deepStrictEqual(
    captured.options.backendCommand,
    ['bash', '-lc', 'exec claude --dangerously-skip-permissions --effort medium'],
  );
  assert.ok(!captured.options.backendCommand.join(' ').includes('--append-system-prompt-file'));
});

test('stopSession revokes main-agent operator token before shutdown', async () => {
  const db = freshDb();
  const { runtime } = setupRuntime({ db });
  const row = runtime.createSession({ title: 'Main stop', backend: 'codex', sessionKind: 'main-agent' });
  setSessionFields(db, row.id, {
    status: 'running',
    vm_id: 812,
    slot_id: 1,
    operator_token_hash: 'sha256:tokenhash',
    operator_token_expires_at: Math.floor(Date.now() / 1000) + 1000,
    operator_token_revoked_at: null,
  });
  const stopped = await runtime.stopSession(row.id);
  assert.strictEqual(stopped.status, 'stopped');
  assert.strictEqual(stopped.vm_id, null);
  assert.ok(stopped.ended_at);
  assert.ok(db._state.sessions[0].operator_token_revoked_at);
  assert.ok(db._state.events.some((event) => event.kind === 'operator_token_revoked'));
});

test('stopSession on running session clears vm and terminal state', async () => {
  const db = freshDb();
  const { runtime, calls } = setupRuntime({ db });
  const now = Math.floor(Date.now() / 1000);
  const row = runtime.createSession({ title: 's', backend: 'codex' });
  setSessionFields(db, row.id, {
    status: 'running',
    vm_id: 812,
    slot_id: 1,
    created_at: now,
    updated_at: now,
  });
  const stopped = await runtime.stopSession(row.id);
  assert.strictEqual(stopped.status, 'stopped');
  assert.strictEqual(stopped.vm_id, null);
  assert.strictEqual(calls.stop, 1);
  assert.strictEqual(calls.destroy, 1);
  assert.ok(stopped.ended_at >= now);
});

test('deleteSession only allows terminal sessions', async () => {
  const db = freshDb();
  const { runtime } = setupRuntime({ db });
  const now = Math.floor(Date.now() / 1000);
  const row = runtime.createSession({ title: 'x', backend: 'codex' });
  setSessionFields(db, row.id, {
    status: 'running',
    created_at: now,
    updated_at: now,
  });
  await assert.rejects(
    async () => runtime.deleteSession(row.id),
    err => err && err.code === 'NOT_TERMINAL'
  );

  db.prepare("UPDATE live_agent_sessions SET status='stopped' WHERE id=?").run(row.id);
  const deleted = await runtime.deleteSession(row.id);
  assert.strictEqual(deleted, true);
});

test('deleteSession keeps row and does not release creds when destroy fails', async () => {
  const db = freshDb();
  const { runtime, calls } = setupRuntime({
    db,
    runtimeDestroy: async () => { throw new Error('destroy failed'); },
  });
  const now = Math.floor(Date.now() / 1000);
  const row = runtime.createSession({ title: 'x', backend: 'codex' });
  setSessionFields(db, row.id, {
    status: 'stopped',
    vm_id: 901,
    slot_id: 1,
    created_at: now,
    updated_at: now,
  });

  await assert.rejects(
    async () => runtime.deleteSession(row.id),
    (err) => err && err.message.includes('destroy failed'),
  );
  const session = runtime.getSession(row.id);
  assert.strictEqual(session.status, 'failed');
  assert.strictEqual(session.vm_id, 901);
  assert.ok(session.error.includes('delete failed:'));
  assert.ok(session.error.includes('destroy failed'));
  assert.strictEqual(calls.destroy, 1);
  assert.strictEqual(calls.checkin, 0);
});

test('deleteSession revokes main-agent operator token before removing row', async () => {
  const db = freshDb();
  const { runtime } = setupRuntime({ db });
  const row = runtime.createSession({ title: 'Delete main', backend: 'codex', sessionKind: 'main-agent' });
  setSessionFields(db, row.id, {
    status: 'stopped',
    vm_id: null,
    slot_id: 1,
    operator_token_hash: 'sha256:tokenhash',
    operator_token_expires_at: Math.floor(Date.now() / 1000) + 1000,
    operator_token_revoked_at: null,
  });
  const deleted = await runtime.deleteSession(row.id);
  assert.strictEqual(deleted, true);
  assert.strictEqual(db._state.sessions.length, 0);
  assert.ok(db._state.events.some((event) => event.kind === 'operator_token_revoked'));
});

test('recoverLiveAgentSessions revokes main-agent tokens on interrupted terminal cleanup', async () => {
  const db = freshDb();
  const { runtime } = setupRuntime({ db });
  const row = runtime.createSession({ title: 'Recover main', backend: 'codex', sessionKind: 'main-agent' });
  setSessionFields(db, row.id, {
    status: 'starting',
    vm_id: 991,
    slot_id: 1,
    operator_token_hash: 'sha256:tokenhash',
    operator_token_expires_at: Math.floor(Date.now() / 1000) + 1000,
    operator_token_revoked_at: null,
  });
  await runtime.recoverLiveAgentSessions();
  const session = runtime.getSession(row.id);
  assert.strictEqual(session.status, 'failed');
  assert.strictEqual(session.vm_id, null);
  assert.ok(session.operator_token_revoked_at);
  assert.ok(db._state.events.some((event) => event.kind === 'operator_token_revoked'));
});

test('getSession can fetch by id', () => {
  const db = freshDb();
  const { runtime } = setupRuntime({ db });
  const row = runtime.createSession({ title: 'Fetch', backend: 'codex' });
  const same = runtime.getSession(row.id);
  assert.strictEqual(same.id, row.id);
  assert.strictEqual(same.title, 'Fetch');
});
