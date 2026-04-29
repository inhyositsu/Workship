// Live agent runtime manager.
//
// Scope:
// - own table: live_agent_sessions
// - checkout/checkin from agent_backends credential pools
// - start/stop/discard for long-lived interactive sessions
// - status transitions: starting -> running -> stopping -> stopped / failed
//
// This module intentionally does not share task pool state/machine.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { db } = require('./db');
const agentBackends = require('./agent_backends');
const runtime = require('./worker_runtimes');
const { getSetting } = require('./settings');
const operatorTokens = require('./operator_tokens');

function nowSec() { return Math.floor(Date.now() / 1000); }

function mapStatusRows(rows) { return rows || []; }

function listBackends() {
  return agentBackends.listBackends();
}

function shellQuote(value) {
  const s = String(value);
  if (s === '') return "''";
  if (/^[A-Za-z0-9_./:@=+-]+$/.test(s)) return s;
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

function normalizeBackendId(raw) {
  const explicit = String(raw || '').trim().toLowerCase();
  const known = new Set(agentBackends.listBackends().map((b) => b.id));
  if (explicit && known.has(explicit)) return explicit;
  const configured = String(getSetting('live_agent_backend', 'codex') || 'codex').trim().toLowerCase();
  return known.has(configured) ? configured : (known.has('codex') ? 'codex' : Array.from(known)[0] || null);
}

function cmdForBackend(backendId) {
  const backend = agentBackends.getBackend(backendId);
  if (!backend) return ['bash'];
  const runtime = agentBackends.runtimeForTask({
    worker_backend: backend.id,
    mode: 'implement',
  });
  if (backend.execution === 'agent-exec-pipeline' || backend.execution === 'agent-interactive-worker-pipeline') {
    const args = ['codex'];
    if (runtime.model) args.push('-m', runtime.model);
    if (runtime.effort) args.push('-c', `model_reasoning_effort="${runtime.effort}"`);
    return args;
  }
  if (backend.execution === 'claude-main') {
    const args = ['claude'];
    args.push('--dangerously-skip-permissions');
    if (runtime.effort) args.push('--effort', runtime.effort);
    return ['bash', '-lc', `exec ${args.map(shellQuote).join(' ')}`];
  }
  return [backend.execution || 'bash'];
}

function readWorkerClaudeSettings() {
  const p = path.join(__dirname, '..', 'scripts', 'worker-claude-settings.json');
  return fs.readFileSync(p, 'utf8');
}

function codexTrustedWorkspaceConfig() {
  return [
    '[projects."/home/worker"]',
    'trust_level = "trusted"',
    '',
    '[projects."/home/worker/Dev"]',
    'trust_level = "trusted"',
    '',
  ].join('\n');
}

function claudeTrustedProjectState() {
  return {
    allowedTools: [],
    mcpContextUris: [],
    mcpServers: {},
    enabledMcpjsonServers: [],
    disabledMcpjsonServers: [],
    hasTrustDialogAccepted: true,
    projectOnboardingSeenCount: 5,
    hasClaudeMdExternalIncludesApproved: false,
    hasClaudeMdExternalIncludesWarningShown: false,
    hasCompletedProjectOnboarding: true,
  };
}

function claudeFirstRunProfile() {
  return `${JSON.stringify({
    numStartups: 1,
    installMethod: 'workship',
    autoUpdates: false,
    hasCompletedOnboarding: true,
    lastOnboardingVersion: 'workship',
    firstStartTime: new Date(0).toISOString(),
    tipsHistory: {},
    projects: {
      '/home/worker': claudeTrustedProjectState(),
      '/home/worker/Dev': claudeTrustedProjectState(),
    },
  }, null, 2)}\n`;
}

function workerLikeMainAgentFiles(session, manifest) {
  const files = [...(manifest.files || [])];
  if (normalizeSessionKind(session.session_kind) !== 'main-agent') return files;
  if (String(session.backend || '').startsWith('codex')) {
    files.push({
      path: '/home/worker/.codex/config.toml',
      mode: '0600',
      content: codexTrustedWorkspaceConfig(),
    });
    return files;
  }
  if (session.backend !== 'claude') return files;

  // Match worker-bootstrap's Claude environment prep, but do not install
  // role prompts or send any default prompt. The profile file suppresses
  // interactive first-run onboarding (theme/style) for ephemeral sessions.
  files.push({
    path: '/home/worker/.claude/settings.json',
    mode: '0600',
    content: readWorkerClaudeSettings(),
  });
  files.push({
    path: '/home/worker/.claude.json',
    mode: '0600',
    content: claudeFirstRunProfile(),
  });
  return files;
}

function getSession(id) {
  return db.prepare('SELECT * FROM live_agent_sessions WHERE id = ?').get(id);
}

function listSessions() {
  return db.prepare(`
    SELECT * FROM live_agent_sessions
    ORDER BY created_at DESC, updated_at DESC
  `).all();
}

function normalizeSessionKind(raw) {
  return String(raw || 'live').trim() === 'main-agent' ? 'main-agent' : 'live';
}

function createSession({ title, backend = null, user = 'workship', sessionKind = 'live' }) {
  const id = crypto.randomUUID();
  const backendId = normalizeBackendId(backend);
  const normalizedSessionKind = normalizeSessionKind(sessionKind);
  if (!backendId) {
    const err = new Error('no live backend available');
    err.code = 'NO_BACKEND';
    throw err;
  }
  const now = nowSec();
  db.prepare(`
    INSERT INTO live_agent_sessions
      (id, user, title, backend, session_kind, status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'starting', ?, ?)
  `).run(id, user, String(title || '').trim(), backendId, normalizedSessionKind, now, now);
  return getSession(id);
}

function failSession(id, message) {
  try {
    operatorTokens.revokeOperatorToken(id, 'failed');
  } catch {}
  const now = nowSec();
  db.prepare(`
    UPDATE live_agent_sessions
    SET status = 'failed', vm_id = NULL, error = ?, updated_at = ?, ended_at = ?
    WHERE id = ?
  `).run(message, now, now, id);
  return getSession(id);
}

async function releaseCredentials(sessionId, backendId) {
  if (!sessionId || !backendId) return;
  try {
    agentBackends.checkinForLiveSession(backendId, sessionId);
  } catch (err) {
    // best-effort; a stale session may already be released by stop.
  }
}

async function stopContainer(vmId) {
  if (!vmId) return;
  let stopErr = null;
  try { await runtime.stop(vmId); } catch (err) {
    stopErr = err;
  }
  try { await runtime.destroy(vmId); } catch (err) {
    const details = stopErr ? `stop error: ${stopErr.message}; ` : '';
    throw new Error(`${details}destroy vm failed (${vmId}): ${err.message}`);
  }
  if (stopErr) {
    throw new Error(`stop vm failed (${vmId}): ${stopErr.message}`);
  }
}

async function startSession(id) {
  const session = getSession(id);
  if (!session) return null;
  if (session.status !== 'starting') return session;

  let selectedRuntime;
  let caps;
  try {
    selectedRuntime = runtime.selectedRuntime();
    caps = runtime.capabilities(selectedRuntime.id);
  } catch (err) {
    return failSession(id, `worker runtime lookup failed: ${err.message}`);
  }

  if (normalizeSessionKind(session.session_kind) === 'main-agent' && !caps.supportsMainAgent) {
    return failSession(id, `selected worker runtime "${selectedRuntime.id}" does not support main agent sessions`);
  }
  if (normalizeSessionKind(session.session_kind) === 'live' && !caps.supportsLiveAgent) {
    return failSession(id, `selected worker runtime "${selectedRuntime.id}" does not support live agents`);
  }

  let checkout;
  try {
    checkout = agentBackends.checkoutForLiveSession(session.backend, session.id);
  } catch (err) {
    return failSession(id, `credential checkout failed: ${err.message}`);
  }
  if (!checkout) {
    return failSession(id, `no live credential slot available for ${session.backend}`);
  }

  // Keep slot binding in row as soon as assignment succeeds.
  db.prepare(`
    UPDATE live_agent_sessions SET slot_id = ?, updated_at = ?
    WHERE id = ? AND status = 'starting'
  `).run(checkout.slot.id, nowSec(), session.id);

  let manifest;
  try {
    manifest = agentBackends.authFilesForLiveSession(session.backend, session.id);
  } catch (err) {
    await releaseCredentials(session.id, session.backend);
    return failSession(id, `auth file manifest unavailable: ${err.message}`);
  }

  const sessionName = session.id;
  const isMainAgent = normalizeSessionKind(session.session_kind) === 'main-agent';
  let operatorToken = null;
  if (isMainAgent) {
    try {
      operatorToken = operatorTokens.mintOperatorToken(session.id);
      operatorTokens.recordOperatorEvent(session.id, 'operator_token_minted', '', {
        expires_at: operatorToken.expiresAt,
      });
    } catch (err) {
      await releaseCredentials(session.id, session.backend);
      return failSession(id, `operator token mint failed: ${err.message}`);
    }
  }
  const env = isMainAgent
    ? {
      WORKSHIP_URL: getSetting('workship_base_url', 'http://127.0.0.1:3000'),
      WORKSHIP_MAIN_AGENT_ID: session.id,
      WORKSHIP_OPERATOR_TOKEN: operatorToken ? operatorToken.token : '',
    }
    : {
      WORKSHIP_URL: getSetting('workship_base_url', 'http://127.0.0.1:3000'),
      LIVE_AGENT_ID: session.id,
      LIVE_AGENT_BACKEND: session.backend,
    };
  const spawnSpec = {
    id: session.id,
    env,
    authFiles: workerLikeMainAgentFiles(session, manifest),
    backendCommand: cmdForBackend(session.backend),
    sessionName,
    helperBundle: isMainAgent ? 'workship-operator' : undefined,
  };

  let vmId;
  try {
    if (isMainAgent) {
      vmId = await runtime.spawnMainAgent(spawnSpec);
    } else {
      vmId = await runtime.spawnLiveAgent(spawnSpec);
    }

    const updated = db.prepare(`
      UPDATE live_agent_sessions
      SET vm_id = ?, status = 'running', updated_at = ?, error = NULL
      WHERE id = ? AND status = 'starting'
    `).run(vmId, nowSec(), session.id);

    if (!updated.changes) {
      // start raced with stop/discard; do not overwrite later status.
      try { operatorTokens.revokeOperatorToken(session.id, 'start_raced_with_stop'); } catch {}
      await stopContainer(vmId);
      await releaseCredentials(session.id, session.backend);
      return getSession(session.id);
    }
    return getSession(session.id);
  } catch (err) {
    if (vmId) {
      try { await stopContainer(vmId); } catch {}
    }
    await releaseCredentials(session.id, session.backend);
    return failSession(id, `spawn failed: ${err.message}`);
  }
}

async function stopSession(id) {
  const session = getSession(id);
  if (!session) return null;
  if (['stopped', 'failed'].includes(session.status)) return session;
  try {
    operatorTokens.revokeOperatorToken(id, 'stop_requested');
  } catch {}

  db.prepare(`
    UPDATE live_agent_sessions
    SET status = 'stopping', updated_at = ?
    WHERE id = ? AND status NOT IN ('stopping', 'stopped', 'failed')
  `).run(nowSec(), id);

  const afterMark = getSession(id);
  if (!afterMark || ['stopped', 'failed'].includes(afterMark.status)) {
    return afterMark;
  }

  let finalStatus = 'stopped';
  let finalError = null;
  let vmId = afterMark.vm_id;
  let canReleaseCredential = false;

  if (afterMark.vm_id) {
    try {
      await stopContainer(afterMark.vm_id);
      vmId = null;
      canReleaseCredential = true;
    } catch (err) {
      finalStatus = 'failed';
      finalError = `stop failed: ${err.message}`;
      canReleaseCredential = false;
    }
  }

  const now = nowSec();
  db.prepare(`
    UPDATE live_agent_sessions
    SET status = ?, vm_id = ?, error = ?, ended_at = ?, updated_at = ?
    WHERE id = ?
  `).run(finalStatus, vmId, finalError, now, now, id);

  if (canReleaseCredential) {
    await releaseCredentials(id, afterMark.backend);
  }
  return getSession(id);
}

async function deleteSession(id) {
  const session = getSession(id);
  if (!session) return null;
  if (!['stopped', 'failed'].includes(session.status)) {
    const e = new Error('session not terminal');
    e.code = 'NOT_TERMINAL';
    throw e;
  }
  try {
    operatorTokens.revokeOperatorToken(id, 'delete_requested');
  } catch {}
  if (session.vm_id) {
    try {
      await stopContainer(session.vm_id);
    } catch (err) {
      const now = nowSec();
      const nextError = [session.error, `delete failed: ${err.message}`]
        .filter(Boolean)
        .join('; ');
      db.prepare(`
        UPDATE live_agent_sessions
        SET status = 'failed', vm_id = ?, error = ?, updated_at = ?, ended_at = COALESCE(ended_at, ?)
        WHERE id = ?
      `).run(session.vm_id, nextError, now, now, id);
      throw err;
    }
  }
  await releaseCredentials(session.id, session.backend);
  db.prepare('DELETE FROM live_agent_sessions WHERE id = ?').run(id);
  return true;
}

async function recoverLiveAgentSessions() {
  const rows = db.prepare(`
    SELECT * FROM live_agent_sessions
    WHERE status IN ('starting', 'stopping', 'running')
  `).all();
  for (const row of rows) {
    if (row.status === 'running') {
      // Keep running rows; best effort attach recovery is enough.
      continue;
    }
    try {
      operatorTokens.revokeOperatorToken(row.id, 'recovered_terminal_session');
    } catch {}
    if (row.vm_id) {
      try { await stopContainer(row.vm_id); } catch {}
    }
    await releaseCredentials(row.id, row.backend);
    const now = nowSec();
    db.prepare(`
      UPDATE live_agent_sessions
      SET status = 'failed', vm_id = NULL, error = ?, updated_at = ?, ended_at = ?
      WHERE id = ?
    `).run('recovered from interrupted lifecycle', now, now, row.id);
  }
}

module.exports = {
  createSession,
  listSessions,
  getSession,
  startSession,
  stopSession,
  deleteSession,
  listBackends,
  recoverLiveAgentSessions,
};
