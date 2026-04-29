const express = require('express');
const enrollment = require('../credential_enrollment');
const runtime = require('../worker_runtimes');
const { issueEnrollmentTicket } = require('./admin_pty_ws');

const router = express.Router();

function providerPublicPath(provider) {
  return provider.publicSlotPath || (provider.id === 'codex' ? '/codex-credentials' : '/credentials');
}

function parseTargetSlotId(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error('target_slot_id must be a positive integer');
  }
  return parsed;
}

function enrollmentTerminalState(session) {
  const caps = runtime.capabilities(runtime.selectedRuntimeId());
  const ready = session.status === 'running' && session.runtime_id && caps.supportsPty;
  return {
    ready: Boolean(ready),
    supports_pty: Boolean(caps.supportsPty),
    ticket: ready ? issueEnrollmentTicket(session.id) : null,
    ws_path: `/credential-enrollments/${session.id}/pty`,
  };
}

router.get('/', async (req, res) => {
  await enrollment.cleanupExpiredSessions();
  res.render('credential_enrollments/list', {
    title: 'Credential Enrollments',
    providers: enrollment.listProviders(),
    sessions: enrollment.listSessions({ limit: 25 }),
  });
});

router.post('/', async (req, res) => {
  await enrollment.cleanupExpiredSessions();
  const providerId = String(req.body?.provider || '').trim();
  if (!providerId) return res.status(400).send('provider required');
  let targetSlotId = null;
  try {
    targetSlotId = parseTargetSlotId(req.body?.target_slot_id);
  } catch (err) {
    return res.status(400).send(err.message || String(err));
  }
  let session;
  try {
    session = enrollment.createSession({
      provider: providerId,
      targetSlotId,
      user: req.currentUser?.id || null,
    });
  } catch (err) {
    return res.status(400).send(err.message || String(err));
  }
  res.redirect(`/credential-enrollments/${session.id}`);
  enrollment.startSession(session.id).catch((err) => {
    console.error('[credential-enrollments] start failed:', err);
  });
});

router.get('/:id', async (req, res) => {
  await enrollment.cleanupExpiredSessions();
  const session = enrollment.getSession(req.params.id);
  if (!session) return res.status(404).send('credential enrollment session not found');
  const provider = enrollment.getProvider(session.provider);
  const terminal = enrollmentTerminalState(session);
  res.render('credential_enrollments/detail', {
    title: `${provider.label} credential enrollment`,
    session,
    provider,
    ptyTicket: terminal.ticket,
    terminal,
    providerPublicPath: providerPublicPath(provider),
  });
});

router.get('/:id/status', async (req, res) => {
  await enrollment.cleanupExpiredSessions();
  const session = enrollment.getSession(req.params.id);
  if (!session) return res.status(404).json({ error: 'credential enrollment session not found' });
  const terminal = enrollmentTerminalState(session);
  return res.json({
    session: {
      id: session.id,
      provider: session.provider,
      target_slot_id: session.target_slot_id,
      status: session.status,
      runtime_id: session.runtime_id,
      error: session.error,
      imported_slot_id: session.imported_slot_id,
      updated_at: session.updated_at,
      ended_at: session.ended_at,
    },
    terminal,
  });
});

router.post('/:id/import', async (req, res) => {
  await enrollment.cleanupExpiredSessions();
  const session = enrollment.getSession(req.params.id);
  if (!session) return res.status(404).send('credential enrollment session not found');
  let targetSlotId = null;
  try {
    targetSlotId = parseTargetSlotId(req.body?.target_slot_id);
  } catch (err) {
    return res.status(400).send(err.message || String(err));
  }
  const provider = enrollment.getProvider(session.provider);
  let result;
  try {
    result = await enrollment.importSession(session.id, { targetSlotId });
  } catch (err) {
    return res.status(400).send(err.message || String(err));
  }
  if (!result.slot) {
    const current = enrollment.getSession(session.id);
    const terminal = enrollmentTerminalState(current);
    return res.status(400).render('credential_enrollments/detail', {
      title: `${provider.label} credential enrollment`,
      session: current,
      provider,
      ptyTicket: terminal.ticket,
      terminal,
      providerPublicPath: providerPublicPath(provider),
    });
  }
  if (result.session.status !== 'imported') {
    const terminal = enrollmentTerminalState(result.session);
    return res.status(500).render('credential_enrollments/detail', {
      title: `${provider.label} credential enrollment`,
      session: result.session,
      provider,
      ptyTicket: terminal.ticket,
      terminal,
      providerPublicPath: providerPublicPath(provider),
    });
  }
  return res.redirect(providerPublicPath(provider));
});

router.post('/:id/cancel', async (req, res) => {
  await enrollment.cleanupExpiredSessions();
  const session = enrollment.getSession(req.params.id);
  if (!session) return res.status(404).send('credential enrollment session not found');
  await enrollment.cancelSession(session.id);
  res.redirect(`/credential-enrollments/${session.id}`);
});

module.exports = router;
