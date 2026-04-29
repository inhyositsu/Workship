const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const express = require('express');

const repoRoot = path.resolve(__dirname, '..');
const dbPath = path.join(repoRoot, 'server', 'db.js');
const operatorTokensPath = path.join(repoRoot, 'server', 'operator_tokens.js');
const operatorApiPath = path.join(repoRoot, 'server', 'routes', 'operator_api.js');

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

async function withServer(db, fn) {
  preload(dbPath, {
    db,
    migrate: () => {},
    DB_PATH: ':memory:',
  });
  delete require.cache[operatorTokensPath];
  delete require.cache[operatorApiPath];
  const operatorTokens = require(operatorTokensPath);
  const app = express();
  app.use(express.json());
  app.use('/api/operator', require(operatorApiPath));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  try {
    const port = server.address().port;
    return await fn({ operatorTokens, baseUrl: `http://127.0.0.1:${port}`, db });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('operator API returns session and capability matrix for a valid token', async () => {
  const db = freshDb();
  db._state.sessions.push({
    id: 'main-1',
    session_kind: 'main-agent',
    status: 'running',
    title: 'Main',
    backend: 'codex',
    user: 'alice',
    created_at: 1,
    updated_at: 2,
    ended_at: null,
    operator_token_hash: null,
    operator_token_expires_at: null,
    operator_token_revoked_at: null,
  });

  await withServer(db, async ({ operatorTokens, baseUrl }) => {
    const minted = operatorTokens.mintOperatorToken('main-1', 3600);
    const sessionRes = await fetch(`${baseUrl}/api/operator/session`, {
      headers: { Authorization: `Bearer ${minted.token}` },
    });
    assert.strictEqual(sessionRes.status, 200);
    const sessionBody = await sessionRes.json();
    assert.strictEqual(sessionBody.session.id, 'main-1');
    assert.strictEqual(sessionBody.session.session_kind, 'main-agent');
    assert.strictEqual(sessionBody.session.operator_token_expires_at, db._state.sessions[0].operator_token_expires_at);
    assert.ok(sessionBody.capabilities.read_session);
    assert.strictEqual(sessionBody.capabilities.publish, false);
    assert.strictEqual(sessionBody.capabilities.merge, false);
    assert.strictEqual(sessionBody.capabilities.github_pat, false);
    assert.strictEqual(sessionBody.capabilities.task_token, false);

    const capabilityRes = await fetch(`${baseUrl}/api/operator/capabilities`, {
      headers: { Authorization: `Bearer ${minted.token}` },
    });
    assert.strictEqual(capabilityRes.status, 200);
    const capabilityBody = await capabilityRes.json();
    assert.strictEqual(capabilityBody.session_id, 'main-1');
    assert.strictEqual(capabilityBody.capabilities.publish, false);
    assert.strictEqual(capabilityBody.capabilities.merge, false);
    assert.strictEqual(capabilityBody.capabilities.github_pat, false);
    assert.strictEqual(capabilityBody.capabilities.task_token, false);

    assert.ok(db._state.events.some((event) => event.kind === 'operator_token_use'));
  });
});

test('operator API records explicit session events and denies dangerous actions', async () => {
  const db = freshDb();
  db._state.sessions.push({
    id: 'main-2',
    session_kind: 'main-agent',
    status: 'running',
    title: 'Main',
    backend: 'codex',
    user: 'alice',
    created_at: 1,
    updated_at: 2,
    ended_at: null,
    operator_token_hash: null,
    operator_token_expires_at: null,
    operator_token_revoked_at: null,
  });

  await withServer(db, async ({ operatorTokens, baseUrl }) => {
    const minted = operatorTokens.mintOperatorToken('main-2', 3600);
    const eventRes = await fetch(`${baseUrl}/api/operator/session/events`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${minted.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        kind: 'helper_note',
        body_md: 'read repo state',
        payload: { step: 1, ok: true },
      }),
    });
    assert.strictEqual(eventRes.status, 201);
    assert.ok(db._state.events.some((event) => event.kind === 'helper_note'));

    const publishRes = await fetch(`${baseUrl}/api/operator/publish`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${minted.token}` },
    });
    assert.strictEqual(publishRes.status, 403);
    const publishBody = await publishRes.json();
    assert.match(publishBody.error, /not available through the operator token/);

    const mergeRes = await fetch(`${baseUrl}/api/operator/merge`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${minted.token}` },
    });
    assert.strictEqual(mergeRes.status, 403);
    const mergeBody = await mergeRes.json();
    assert.match(mergeBody.error, /not available through the operator token/);
  });
});

test('operator API rejects missing or revoked bearer tokens', async () => {
  const db = freshDb();
  db._state.sessions.push({
    id: 'main-3',
    session_kind: 'main-agent',
    status: 'running',
    title: 'Main',
    backend: 'codex',
    user: 'alice',
    created_at: 1,
    updated_at: 2,
    ended_at: null,
    operator_token_hash: null,
    operator_token_expires_at: null,
    operator_token_revoked_at: null,
  });

  await withServer(db, async ({ operatorTokens, baseUrl }) => {
    const minted = operatorTokens.mintOperatorToken('main-3', 3600);
    const missingRes = await fetch(`${baseUrl}/api/operator/session`);
    assert.strictEqual(missingRes.status, 401);

    operatorTokens.revokeOperatorToken('main-3', 'stop_requested');
    const revokedRes = await fetch(`${baseUrl}/api/operator/session`, {
      headers: { Authorization: `Bearer ${minted.token}` },
    });
    assert.strictEqual(revokedRes.status, 403);
    const revokedBody = await revokedRes.json();
    assert.strictEqual(revokedBody.reason, 'revoked');
  });
});
