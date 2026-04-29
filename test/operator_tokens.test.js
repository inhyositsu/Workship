const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const operatorTokensPath = path.join(repoRoot, 'server', 'operator_tokens.js');
const dbPath = path.join(repoRoot, 'server', 'db.js');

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
  const state = { sessions: [], events: [] };

  function clone(row) {
    return row ? { ...row } : null;
  }

  function findSession(id) {
    return state.sessions.find((row) => row.id === id) || null;
  }

  return {
    _state: state,
    prepare(sql) {
      const normalized = String(sql || '').replace(/\s+/g, ' ').trim();
      if (normalized === 'SELECT * FROM live_agent_sessions WHERE id = ?') {
        return { get: (id) => clone(findSession(id)) };
      }
      if (normalized === 'SELECT * FROM live_agent_sessions WHERE operator_token_hash = ? LIMIT 1') {
        return { get: (hash) => clone(state.sessions.find((row) => row.operator_token_hash === hash) || null) };
      }
      if (normalized.startsWith('UPDATE live_agent_sessions SET operator_token_hash = ?, operator_token_expires_at = ?, operator_token_revoked_at = NULL, updated_at = ? WHERE id = ? AND session_kind = \'main-agent\'')) {
        return {
          run: (hash, expiresAt, updatedAt, id) => ({
            changes: (() => {
              const row = findSession(id);
              if (!row || row.session_kind !== 'main-agent') return 0;
              row.operator_token_hash = hash;
              row.operator_token_expires_at = expiresAt;
              row.operator_token_revoked_at = null;
              row.updated_at = updatedAt;
              return 1;
            })(),
          }),
        };
      }
      if (normalized.startsWith('UPDATE live_agent_sessions SET operator_token_revoked_at = COALESCE(operator_token_revoked_at, ?), updated_at = ? WHERE id = ? AND session_kind = \'main-agent\'')) {
        return {
          run: (revokedAt, updatedAt, id) => ({
            changes: (() => {
              const row = findSession(id);
              if (!row || row.session_kind !== 'main-agent') return 0;
              row.operator_token_revoked_at = row.operator_token_revoked_at ?? revokedAt;
              row.updated_at = updatedAt;
              return 1;
            })(),
          }),
        };
      }
      if (normalized.startsWith('INSERT INTO live_agent_session_events')) {
        return {
          run: (sessionId, kind, bodyMd, payloadJson, createdAt) => {
            state.events.push({ session_id: sessionId, kind, body_md: bodyMd, payload_json: payloadJson, created_at: createdAt });
            return { changes: 1 };
          },
        };
      }
      throw new Error(`Unsupported SQL: ${normalized}`);
    },
  };
}

function loadOperatorTokens(db) {
  preload(dbPath, {
    db,
    migrate: () => {},
    DB_PATH: ':memory:',
  });
  delete require.cache[operatorTokensPath];
  return require(operatorTokensPath);
}

test('mintOperatorToken stores only a hash and verify accepts the plaintext token', () => {
  const db = freshDb();
  db._state.sessions.push({
    id: 'main-1',
    session_kind: 'main-agent',
    status: 'running',
    updated_at: 1,
    created_at: 1,
  });
  const tokens = loadOperatorTokens(db);
  const minted = tokens.mintOperatorToken('main-1', 3600);
  assert.ok(minted.token);
  assert.ok(minted.expiresAt > Math.floor(Date.now() / 1000));
  assert.ok(db._state.sessions[0].operator_token_hash);
  assert.notStrictEqual(db._state.sessions[0].operator_token_hash, minted.token);
  assert.strictEqual(db._state.sessions[0].operator_token_revoked_at, null);

  const verified = tokens.verifyOperatorToken(minted.token);
  assert.strictEqual(verified.ok, true);
  assert.strictEqual(verified.session.id, 'main-1');
});

test('verifyOperatorToken rejects missing, invalid, expired, revoked, wrong-kind, and terminal tokens', () => {
  const db = freshDb();
  const tokens = loadOperatorTokens(db);
  assert.strictEqual(tokens.verifyOperatorToken('').reason, 'missing');
  assert.strictEqual(tokens.verifyOperatorToken('nobody').reason, 'invalid');

  db._state.sessions.push({
    id: 'main-2',
    session_kind: 'main-agent',
    status: 'running',
    operator_token_hash: tokens.hashOperatorToken('token-main-2'),
    operator_token_expires_at: Math.floor(Date.now() / 1000) - 1,
    operator_token_revoked_at: null,
    updated_at: 1,
    created_at: 1,
  });
  assert.strictEqual(tokens.verifyOperatorToken('token-main-2').reason, 'expired');

  db._state.sessions.push({
    id: 'main-3',
    session_kind: 'main-agent',
    status: 'running',
    operator_token_hash: tokens.hashOperatorToken('token-main-3'),
    operator_token_expires_at: Math.floor(Date.now() / 1000) + 1000,
    operator_token_revoked_at: Math.floor(Date.now() / 1000),
    updated_at: 1,
    created_at: 1,
  });
  assert.strictEqual(tokens.verifyOperatorToken('token-main-3').reason, 'revoked');

  db._state.sessions.push({
    id: 'live-1',
    session_kind: 'live',
    status: 'running',
    operator_token_hash: tokens.hashOperatorToken('token-live-1'),
    operator_token_expires_at: Math.floor(Date.now() / 1000) + 1000,
    operator_token_revoked_at: null,
    updated_at: 1,
    created_at: 1,
  });
  assert.strictEqual(tokens.verifyOperatorToken('token-live-1').reason, 'wrong_kind');

  db._state.sessions.push({
    id: 'main-4',
    session_kind: 'main-agent',
    status: 'failed',
    operator_token_hash: tokens.hashOperatorToken('token-main-4'),
    operator_token_expires_at: Math.floor(Date.now() / 1000) + 1000,
    operator_token_revoked_at: null,
    updated_at: 1,
    created_at: 1,
  });
  assert.strictEqual(tokens.verifyOperatorToken('token-main-4').reason, 'terminal');
});

test('revokeOperatorToken marks the session and records an audit event', () => {
  const db = freshDb();
  db._state.sessions.push({
    id: 'main-5',
    session_kind: 'main-agent',
    status: 'running',
    operator_token_hash: 'sha256:abc',
    operator_token_expires_at: Math.floor(Date.now() / 1000) + 1000,
    operator_token_revoked_at: null,
    updated_at: 1,
    created_at: 1,
  });
  const tokens = loadOperatorTokens(db);
  const revoked = tokens.revokeOperatorToken('main-5', 'stop_requested');
  assert.strictEqual(revoked.ok, true);
  assert.ok(db._state.sessions[0].operator_token_revoked_at);
  assert.ok(db._state.events.some((event) => event.kind === 'operator_token_revoked'));
});
