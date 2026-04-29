const express = require('express');
const operatorTokens = require('../operator_tokens');

const router = express.Router();

function bearerToken(req) {
  const header = req.headers.authorization || '';
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : '';
}

function operatorSessionShape(session) {
  if (!session) return null;
  return {
    id: session.id,
    user: session.user || null,
    title: session.title || '',
    backend: session.backend,
    session_kind: session.session_kind,
    status: session.status,
    created_at: session.created_at,
    updated_at: session.updated_at,
    ended_at: session.ended_at || null,
    operator_token_expires_at: session.operator_token_expires_at || null,
    operator_token_revoked_at: session.operator_token_revoked_at || null,
  };
}

function capabilityMatrix() {
  return {
    read_session: true,
    record_event: true,
    publish: false,
    merge: false,
    github_pat: false,
    task_token: false,
    task_dispatch: false,
    mirror_write: false,
    settings_write: false,
    credential_pool_write: false,
  };
}

function auth(req, res, next) {
  const token = bearerToken(req);
  if (!token) {
    return res.status(401).json({ error: 'missing operator bearer token' });
  }

  const result = operatorTokens.verifyOperatorToken(token);
  if (!result.ok) {
    return res.status(403).json({ error: 'invalid operator token', reason: result.reason });
  }

  req.operatorSession = result.session;
  try {
    operatorTokens.recordOperatorEvent(result.session.id, 'operator_token_use', '', {
      method: req.method,
      path: req.originalUrl || req.url,
    });
  } catch {}
  next();
}

router.use(auth);

router.get('/session', (req, res) => {
  res.json({
    session: operatorSessionShape(req.operatorSession),
    capabilities: capabilityMatrix(),
  });
});

router.get('/capabilities', (req, res) => {
  res.json({
    session_id: req.operatorSession.id,
    session_kind: req.operatorSession.session_kind,
    capabilities: capabilityMatrix(),
  });
});

router.post('/session/events', (req, res) => {
  const { kind, body_md, payload } = req.body || {};
  try {
    operatorTokens.recordOperatorEvent(req.operatorSession.id, kind, body_md, payload);
  } catch (err) {
    const status = err.code === 'BODY_TOO_LONG' || err.code === 'INVALID_KIND' || err.code === 'INVALID_PAYLOAD' || err.code === 'PAYLOAD_TOO_LARGE'
      ? 400
      : 500;
    return res.status(status).json({ error: err.message || String(err) });
  }
  res.status(201).json({ ok: true });
});

function denyDangerousAction(req, res, action) {
  try {
    operatorTokens.recordOperatorEvent(req.operatorSession.id, `operator_${action}_denied`, '', {
      method: req.method,
      path: req.originalUrl || req.url,
    });
  } catch {}
  return res.status(403).json({
    error: `${action} is not available through the operator token`,
  });
}

router.post('/publish', (req, res) => denyDangerousAction(req, res, 'publish'));
router.post('/merge', (req, res) => denyDangerousAction(req, res, 'merge'));

module.exports = router;
