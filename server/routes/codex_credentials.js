// /codex-credentials — Admin UI for the Codex CLI auth pool.

const express = require('express');
const pool = require('../codex_credential_pool');
const enrollment = require('../credential_enrollment');
const {
  ACTIVE_ENROLLMENT_STATUSES,
  sanitizeReturnTo,
  withReturnTo,
  enrollmentPagePath,
  buildEnrollmentView,
} = require('../credential_enrollment/view_model');

const router = express.Router();
const ROUTE_BASE = '/codex-credentials';

async function startSessionInBackground(session) {
  if (!session || session.status !== 'starting') return;
  enrollment.startSession(session.id).catch((err) => {
    console.error('[codex-credentials] enrollment start failed:', err);
  });
}

function latestCodexSession() {
  return enrollment.listSessions({ provider: 'codex', limit: 1 })[0] || null;
}

function createCodexSession(req) {
  return enrollment.createSession({
    provider: 'codex',
    user: req.currentUser?.id || null,
  });
}

async function ensureCodexSession(req) {
  await enrollment.cleanupExpiredSessions();
  const requestedId = String(req.query.enrollment_id || '').trim();
  if (requestedId) {
    const requested = enrollment.getSession(requestedId);
    if (requested && requested.provider === 'codex') {
      await startSessionInBackground(requested);
      return requested;
    }
  }
  const latest = latestCodexSession();
  const shouldReuse = latest && (
    ACTIVE_ENROLLMENT_STATUSES.has(latest.status)
    || latest.status === 'imported'
  );
  const session = shouldReuse ? latest : createCodexSession(req);
  await startSessionInBackground(session);
  return session;
}

router.get('/', async (req, res) => {
  const returnTo = sanitizeReturnTo(req.query.return_to);
  const provider = enrollment.getProvider('codex');
  const slots = pool.list();
  const session = await ensureCodexSession(req);
  let state = { session, device_auth: null };
  if (session.status === 'running') {
    try {
      state = await enrollment.refreshDeviceEnrollment(session.id);
    } catch (err) {
      state = {
        session,
        device_auth: {
          ready: false,
          url: null,
          code: null,
          expires_at: null,
          error: String(err?.message || err),
        },
      };
    }
  }
  res.render('codex_credentials/enroll', {
    title: 'Codex Credentials',
    enrollmentView: buildEnrollmentView({
      provider,
      routeBase: ROUTE_BASE,
      session: state.session,
      deviceAuth: state.device_auth,
      returnTo,
      manualHref: withReturnTo('/codex-credentials/manual', returnTo),
      slots,
    }),
  });
});

router.get('/status/:id', async (req, res) => {
  await enrollment.cleanupExpiredSessions();
  const session = enrollment.getSession(req.params.id);
  if (!session || session.provider !== 'codex') {
    return res.status(404).json({ error: 'Codex credential enrollment session not found' });
  }
  if (session.status === 'starting') {
    await startSessionInBackground(session);
    return res.json({ session, device_auth: null });
  }
  try {
    const state = await enrollment.refreshDeviceEnrollment(session.id);
    return res.json(state);
  } catch (err) {
    return res.status(500).json({ error: String(err?.message || err) });
  }
});

router.post('/restart', async (req, res) => {
  const returnTo = sanitizeReturnTo(req.body?.return_to);
  await enrollment.cleanupExpiredSessions();
  const current = latestCodexSession();
  if (current && ACTIVE_ENROLLMENT_STATUSES.has(current.status)) {
    await enrollment.cancelSession(current.id);
  }
  const session = createCodexSession(req);
  await startSessionInBackground(session);
  res.redirect(withReturnTo('/codex-credentials', returnTo));
});

router.post('/:id/cancel', async (req, res) => {
  const returnTo = sanitizeReturnTo(req.body?.return_to);
  await enrollment.cleanupExpiredSessions();
  const session = enrollment.getSession(req.params.id);
  if (!session || session.provider !== 'codex') {
    return res.status(404).send('Codex credential enrollment session not found');
  }
  await enrollment.cancelSession(session.id);
  res.redirect(enrollmentPagePath(ROUTE_BASE, session.id, returnTo));
});

router.get('/manual', (req, res) => {
  const returnTo = sanitizeReturnTo(req.query.return_to);
  const slots = pool.list();
  res.render('codex_credentials/manual', {
    title: 'Codex Credentials · Manual Setup',
    returnTo,
    simplifiedHref: withReturnTo('/codex-credentials', returnTo),
    slots,
    idleCount: slots.filter(s => s.status === 'idle').length,
    inUseCount: slots.filter(s => s.status === 'in-use').length,
    emptyCount: slots.filter(s => s.status === 'empty').length,
    deadCount: slots.filter(s => s.status === 'dead').length,
  });
});

router.post('/:id', express.urlencoded({ extended: false, limit: '128kb' }), (req, res) => {
  const slotId = Number(req.params.id);
  if (!Number.isInteger(slotId)) return res.status(400).send('bad slot id');
  const raw = (req.body?.auth_json || '').trim();
  if (!raw) return res.status(400).send('auth_json required');
  try {
    pool.upsertSlot(slotId, raw);
  } catch (err) {
    return res.status(400).send(`slot ${slotId} upsert failed: ${err.message}`);
  }
  res.redirect('/codex-credentials/manual');
});

router.post('/:id/dead', express.urlencoded({ extended: false }), (req, res) => {
  const slotId = Number(req.params.id);
  if (!Number.isInteger(slotId)) return res.status(400).send('bad slot id');
  const reason = (req.body?.reason || 'admin-marked dead').trim();
  const force = req.body?.force === '1' || req.body?.force === 'true';
  try {
    pool.markDead(slotId, reason, { force });
  } catch (err) {
    return res.status(400).send(`slot ${slotId} markDead failed: ${err.message}`);
  }
  res.redirect('/codex-credentials/manual');
});

module.exports = router;
