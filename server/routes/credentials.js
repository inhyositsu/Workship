// /credentials — Admin UI for the Claude OAuth credential pool.
//
// List of N slots (migration 010 pre-seeds 10) with:
//   - per-slot upload form: paste the full `.credentials.json` content,
//     submit → pool.upsertSlot (parses + validates + flips to idle).
//   - "mark dead" button for slots that are silently rejecting auth (caller
//     observes 401 in worker logs, flips the slot so dispatcher won't hand
//     it out again).
//
// Trust: UI routes (non-/api/*) are localhost-only (Workship binds
// 127.0.0.1 via SSH tunnel; see server/index.js + SPEC §4) — same trust
// level as /mirrors, /assets etc.

const express = require('express');
const credentialPool = require('../credential_pool');
const enrollment = require('../credential_enrollment');
const {
  ACTIVE_ENROLLMENT_STATUSES,
  sanitizeReturnTo,
  withReturnTo,
  enrollmentPagePath,
  buildEnrollmentView,
} = require('../credential_enrollment/view_model');

const router = express.Router();
const ROUTE_BASE = '/credentials';

async function startSessionInBackground(session) {
  if (!session || session.status !== 'starting') return;
  enrollment.startSession(session.id).catch((err) => {
    console.error('[credentials] enrollment start failed:', err);
  });
}

function latestClaudeSession() {
  return enrollment.listSessions({ provider: 'claude', limit: 1 })[0] || null;
}

function createClaudeSession(req) {
  return enrollment.createSession({
    provider: 'claude',
    user: req.currentUser?.id || null,
  });
}

async function ensureClaudeSession(req) {
  await enrollment.cleanupExpiredSessions();
  const requestedId = String(req.query.enrollment_id || '').trim();
  if (requestedId) {
    const requested = enrollment.getSession(requestedId);
    if (requested && requested.provider === 'claude') {
      await startSessionInBackground(requested);
      return requested;
    }
  }
  const latest = latestClaudeSession();
  const shouldReuse = latest && (
    ACTIVE_ENROLLMENT_STATUSES.has(latest.status)
    || latest.status === 'imported'
  );
  const session = shouldReuse ? latest : createClaudeSession(req);
  await startSessionInBackground(session);
  return session;
}

router.get('/', async (req, res) => {
  const returnTo = sanitizeReturnTo(req.query.return_to);
  const provider = enrollment.getProvider('claude');
  const slots = credentialPool.list();
  const session = await ensureClaudeSession(req);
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
          requires_token: true,
          token_prompt: false,
          error: String(err?.message || err),
        },
      };
    }
  }
  res.render('credentials/enroll', {
    title: 'Claude Credentials',
    enrollmentView: buildEnrollmentView({
      provider,
      routeBase: ROUTE_BASE,
      session: state.session,
      deviceAuth: state.device_auth,
      returnTo,
      manualHref: withReturnTo('/credentials/manual', returnTo),
      slots,
      tokenUrl: `${ROUTE_BASE}/submit-token/${state.session.id}`,
    }),
  });
});

router.get('/status/:id', async (req, res) => {
  await enrollment.cleanupExpiredSessions();
  const session = enrollment.getSession(req.params.id);
  if (!session || session.provider !== 'claude') {
    return res.status(404).json({ error: 'Claude credential enrollment session not found' });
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

router.post('/submit-token/:id', express.urlencoded({ extended: false, limit: '16kb' }), async (req, res) => {
  await enrollment.cleanupExpiredSessions();
  const session = enrollment.getSession(req.params.id);
  if (!session || session.provider !== 'claude') {
    return res.status(404).json({ error: 'Claude credential enrollment session not found' });
  }
  const token = String(req.body?.token || '').trim();
  try {
    const state = await enrollment.submitEnrollmentText(session.id, token);
    return res.json(state);
  } catch (err) {
    return res.status(400).json({ error: String(err?.message || err) });
  }
});

router.post('/restart', async (req, res) => {
  const returnTo = sanitizeReturnTo(req.body?.return_to);
  await enrollment.cleanupExpiredSessions();
  const current = latestClaudeSession();
  if (current && ACTIVE_ENROLLMENT_STATUSES.has(current.status)) {
    await enrollment.cancelSession(current.id);
  }
  const session = createClaudeSession(req);
  await startSessionInBackground(session);
  res.redirect(withReturnTo('/credentials', returnTo));
});

router.post('/:id/cancel', async (req, res) => {
  const returnTo = sanitizeReturnTo(req.body?.return_to);
  await enrollment.cleanupExpiredSessions();
  const session = enrollment.getSession(req.params.id);
  if (!session || session.provider !== 'claude') {
    return res.status(404).send('Claude credential enrollment session not found');
  }
  await enrollment.cancelSession(session.id);
  res.redirect(enrollmentPagePath(ROUTE_BASE, session.id, returnTo));
});

router.get('/manual', (req, res) => {
  const returnTo = sanitizeReturnTo(req.query.return_to);
  const slots = credentialPool.list();
  res.render('credentials/list', {
    title: 'Claude Credentials · Manual Setup',
    returnTo,
    simplifiedHref: withReturnTo('/credentials', returnTo),
    slots,
    idleCount: slots.filter(s => s.status === 'idle').length,
    inUseCount: slots.filter(s => s.status === 'in-use').length,
    emptyCount: slots.filter(s => s.status === 'empty').length,
    deadCount: slots.filter(s => s.status === 'dead').length,
  });
});

// Upload / overwrite credentials for a slot.
// Body (urlencoded): { credentials_json: "<raw JSON text>" }
router.post('/:id', express.urlencoded({ extended: false, limit: '64kb' }), (req, res) => {
  const slotId = Number(req.params.id);
  if (!Number.isInteger(slotId)) return res.status(400).send('bad slot id');
  const raw = (req.body?.credentials_json || '').trim();
  if (!raw) return res.status(400).send('credentials_json required');
  try {
    credentialPool.upsertSlot(slotId, raw);
  } catch (err) {
    return res.status(400).send(`slot ${slotId} upsert failed: ${err.message}`);
  }
  res.redirect('/credentials/manual');
});

// Mark a slot dead (e.g. operator observed 401 from CT claude).
// Body (urlencoded): { reason?, force? } — force='1' bypasses the
// in-use guard (only when operator has confirmed the slot is truly
// broken even though a task still holds it).
router.post('/:id/dead', express.urlencoded({ extended: false }), (req, res) => {
  const slotId = Number(req.params.id);
  if (!Number.isInteger(slotId)) return res.status(400).send('bad slot id');
  const reason = (req.body?.reason || 'admin-marked dead').trim();
  const force = req.body?.force === '1' || req.body?.force === 'true';
  try {
    credentialPool.markDead(slotId, reason, { force });
  } catch (err) {
    return res.status(400).send(`slot ${slotId} markDead failed: ${err.message}`);
  }
  res.redirect('/credentials/manual');
});

module.exports = router;
