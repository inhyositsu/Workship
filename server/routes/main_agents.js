const express = require('express');
const mainAgentRuntime = require('../main_agent_runtime');
const liveAgentRuntime = require('../live_agent_runtime');
const workerRuntimes = require('../worker_runtimes');
const agentBackends = require('../agent_backends');
const { getSetupState } = require('../setup_readiness');
const { issueLiveSessionTicket } = require('./admin_pty_ws');

const router = express.Router();

function selectedRuntimeInfo() {
  try {
    const runtime = workerRuntimes.selectedRuntime();
    const capabilities = workerRuntimes.capabilities(runtime.id);
    return {
      id: runtime.id,
      label: runtime.label || runtime.id || 'unknown',
      capabilities,
      selected: true,
    };
  } catch (err) {
    return {
      id: '',
      label: 'unknown',
      capabilities: {},
      selected: true,
      error: err?.message || String(err),
    };
  }
}

function runtimeOptions() {
  return workerRuntimes.listRuntimes().map((runtime) => ({
    ...runtime,
    supportsMainAgent: Boolean(runtime.capabilities?.supportsMainAgent),
  }));
}

function backendOptions(selectedId = '') {
  const backends = liveAgentRuntime.listBackends();
  return backends.map((backend) => {
    const idle = agentBackends.countIdle(backend.id);
    const available = idle > 0;
    return {
      ...backend,
      idle,
      available,
      selected: backend.id === selectedId,
      disabled: !available,
      disabledReason: available ? '' : 'no idle credential slots available',
    };
  });
}

function preferredBackendId(backends, rawBackend) {
  const explicit = String(rawBackend || '').trim().toLowerCase();
  if (explicit) return explicit;
  const firstAvailable = backends.find((backend) => backend.available);
  return firstAvailable?.id || backends[0]?.id || '';
}

function computeLaunchGate(setupState, backends) {
  const runtime = selectedRuntimeInfo();
  const runtimeSupports = Boolean(runtime.capabilities?.supportsMainAgent);
  const availableBackends = backends.filter((backend) => backend.available);
  const backendReady = availableBackends.length > 0;
  const readiness = setupState?.main_agent_readiness || {};
  const canCreate = Boolean(readiness.can_start) && runtimeSupports && backendReady;
  let blockedReason = readiness.reason || '';
  let blockedHref = readiness.primary_href || '/setup';
  let blockedLabel = readiness.action_label || 'Open setup';

  if (readiness.can_start && !backendReady) {
    blockedReason = 'no backend credential slots are available';
    blockedHref = '/credential-enrollments';
    blockedLabel = 'Open credential enrollment';
  } else if (!readiness.can_start && readiness.primary_href === '/setup') {
    blockedLabel = 'Review setup';
  }

  return {
    runtime,
    runtimeSupports,
    backendReady,
    blockedReason,
    blockedHref,
    blockedLabel,
    canCreate,
  };
}

function renderNew(req, res, status = 200, error = '') {
  const setupState = getSetupState();
  const runtime = selectedRuntimeInfo();
  const runtimes = runtimeOptions();
  const backends = backendOptions(String(req.body?.backend || req.query?.backend || '').trim());
  const selectedBackendId = preferredBackendId(backends, req.body?.backend || req.query?.backend);
  backends.forEach((backend) => {
    backend.selected = backend.id === selectedBackendId;
  });
  const launchGate = computeLaunchGate(setupState, backends);
  return res.status(status).render('main_agents/new', {
    title: 'Main Agent',
    runtime,
    runtimes,
    backends,
    setupState,
    launchGate,
    error,
  });
}

router.get('/', (req, res) => {
  const setupState = getSetupState();
  const rows = mainAgentRuntime.listSessions();
  const runningRows = rows.filter((row) => row.status === 'running');
  const activeRow = runningRows[0] || rows.find((row) => row.status === 'starting') || null;
  const runtime = selectedRuntimeInfo();
  const backends = backendOptions();
  const availableBackends = backends.filter((backend) => backend.available).length;
  const launchGate = computeLaunchGate(setupState, backends);
  res.render('main_agents/list', {
    title: 'Main Agent',
    rows,
    runningRows,
    activeRow,
    runtime,
    availableBackends,
    runtimeSupportsMainAgent: Boolean(runtime.capabilities?.supportsMainAgent),
    setupState,
    launchGate,
  });
});

router.get('/new', (req, res) => renderNew(req, res));

router.post('/', express.urlencoded({ extended: true }), async (req, res) => {
  const runtime = selectedRuntimeInfo();
  if (!runtime.capabilities?.supportsMainAgent) {
    return renderNew(req, res, 409, `selected runtime "${runtime.label}" does not support Main Agent sessions`);
  }

  const backends = backendOptions(String(req.body?.backend || '').trim());
  const backendId = preferredBackendId(backends, req.body?.backend);
  const backend = backends.find((item) => item.id === backendId);
  if (!backend) {
    return renderNew(req, res, 400, 'backend required');
  }
  if (!backend.available) {
    return renderNew(req, res, 409, `${backend.label} has no idle credential slots available`);
  }

  const title = String(req.body?.title || '').trim() || 'Main Agent';
  let session;
  try {
    session = mainAgentRuntime.createSession({
      title,
      backend: backend.id,
      user: req.currentUser?.id || null,
    });
  } catch (err) {
    return renderNew(req, res, 400, err.message || String(err));
  }

  res.redirect(`/main-agent/${session.id}`);
  mainAgentRuntime.startSession(session.id).catch((err) => {
    console.error('[main-agent] start session failed:', err);
  });
});

router.get('/:id', (req, res) => {
  const session = mainAgentRuntime.getSession(req.params.id);
  if (!session) return res.status(404).send('main-agent session not found');
  const runtime = selectedRuntimeInfo();
  const ptyTicket = (session.status === 'running' && runtime.capabilities?.supportsPty)
    ? issueLiveSessionTicket(session.id)
    : null;
  res.render('main_agents/detail', {
    title: `${session.title || 'Main Agent'} · 詳情`,
    session,
    ptyTicket,
    runtime,
  });
});

router.post('/:id/stop', async (req, res) => {
  const updated = await mainAgentRuntime.stopSession(req.params.id);
  if (!updated) return res.status(404).send('main-agent session not found');
  res.redirect(`/main-agent/${req.params.id}`);
});

async function discardSession(req, res) {
  try {
    await mainAgentRuntime.deleteSession(req.params.id);
    return res.redirect('/main-agent');
  } catch (err) {
    if (err.code === 'NOT_TERMINAL') {
      return res.status(409).send('session not terminal');
    }
    throw err;
  }
}

router.post('/:id/discard', discardSession);
router.post('/:id/delete', discardSession);

module.exports = router;
