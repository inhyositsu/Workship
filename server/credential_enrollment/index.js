const crypto = require('node:crypto');
const { db } = require('../db');
const runtime = require('../worker_runtimes');
const { enrollmentTmuxSessionName } = require('./tmux');

const providers = {
  codex: require('./providers/codex'),
  claude: require('./providers/claude'),
};

const SESSION_TTL_SECONDS = 10 * 60;
const CLEANUP_INTERVAL_MS = 60 * 1000;
let cleanupHandle = null;
let cleanupInFlight = null;

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function normalizeId(raw) {
  return String(raw || '').trim();
}

function normalizeProviderId(raw) {
  return normalizeId(raw).toLowerCase();
}

function rowToSession(row) {
  if (!row) return null;
  return {
    id: row.id,
    user: row.user,
    provider: row.provider,
    target_slot_id: row.target_slot_id,
    status: row.status,
    runtime_id: row.runtime_id,
    error: row.error,
    imported_slot_id: row.imported_slot_id,
    created_at: row.created_at,
    updated_at: row.updated_at,
    expires_at: row.expires_at,
    ended_at: row.ended_at,
  };
}

function listProviders() {
  return Object.values(providers).map((provider) => ({
    id: provider.id,
    label: provider.label,
    authPath: provider.authPath,
    loginHint: provider.loginHint,
    helpMd: provider.helpMd,
  }));
}

function getProvider(id) {
  const provider = providers[normalizeProviderId(id)];
  if (!provider) {
    throw new Error(`unknown enrollment provider: ${id}`);
  }
  return provider;
}

function getSession(id) {
  if (!id) return null;
  return rowToSession(db.prepare(`
    SELECT id, user, provider, target_slot_id, status, runtime_id, error,
           imported_slot_id, created_at, updated_at, expires_at, ended_at
    FROM credential_enrollment_sessions
    WHERE id = ?
  `).get(id) || null);
}

function listSessions(filter = {}) {
  const limit = Number.isFinite(filter.limit) ? Math.max(1, filter.limit | 0) : 50;
  const provider = normalizeProviderId(filter.provider);
  const status = normalizeId(filter.status);
  const clauses = [];
  const params = [];
  if (provider) {
    clauses.push('provider = ?');
    params.push(provider);
  }
  if (status) {
    clauses.push('status = ?');
    params.push(status);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return db.prepare(`
    SELECT id, user, provider, target_slot_id, status, runtime_id, error,
           imported_slot_id, created_at, updated_at, expires_at, ended_at
    FROM credential_enrollment_sessions
    ${where}
    ORDER BY created_at DESC
    LIMIT ?
  `).all(...params, limit).map(rowToSession);
}

function createSession({ provider, targetSlotId = null, user = null }) {
  const resolved = getProvider(provider);
  const sessionId = crypto.randomUUID();
  const createdAt = nowSec();
  const expiresAt = createdAt + SESSION_TTL_SECONDS;
  let numericTargetSlotId = null;
  if (targetSlotId != null && String(targetSlotId).trim() !== '') {
    numericTargetSlotId = Number(targetSlotId);
    if (!Number.isInteger(numericTargetSlotId) || numericTargetSlotId <= 0) {
      throw new Error('target_slot_id must be a positive integer');
    }
  }
  db.prepare(`
    INSERT INTO credential_enrollment_sessions (
      id, user, provider, target_slot_id, status, runtime_id, error,
      imported_slot_id, created_at, updated_at, expires_at, ended_at
    ) VALUES (?, ?, ?, ?, 'starting', NULL, NULL, NULL, ?, ?, ?, NULL)
  `).run(sessionId, user || null, resolved.id, numericTargetSlotId, createdAt, createdAt, expiresAt);
  return getSession(sessionId);
}

function updateSession(id, fields) {
  const session = getSession(id);
  if (!session) throw new Error(`credential enrollment session not found: ${id}`);
  const next = {
    status: fields.status ?? session.status,
    runtime_id: Object.prototype.hasOwnProperty.call(fields, 'runtime_id')
      ? fields.runtime_id
      : session.runtime_id,
    error: Object.prototype.hasOwnProperty.call(fields, 'error') ? fields.error : session.error,
    imported_slot_id: Object.prototype.hasOwnProperty.call(fields, 'imported_slot_id')
      ? fields.imported_slot_id
      : session.imported_slot_id,
    ended_at: Object.prototype.hasOwnProperty.call(fields, 'ended_at')
      ? fields.ended_at
      : session.ended_at,
  };
  db.prepare(`
    UPDATE credential_enrollment_sessions
    SET status = ?, runtime_id = ?, error = ?, imported_slot_id = ?,
        updated_at = ?, ended_at = ?
    WHERE id = ?
  `).run(
    next.status,
    next.runtime_id,
    next.error,
    next.imported_slot_id,
    nowSec(),
    next.ended_at,
    id,
  );
  return getSession(id);
}

function updateSessionIfStatus(id, expectedStatus, fields) {
  const session = getSession(id);
  if (!session) throw new Error(`credential enrollment session not found: ${id}`);
  const next = {
    status: fields.status ?? session.status,
    runtime_id: Object.prototype.hasOwnProperty.call(fields, 'runtime_id')
      ? fields.runtime_id
      : session.runtime_id,
    error: Object.prototype.hasOwnProperty.call(fields, 'error') ? fields.error : session.error,
    imported_slot_id: Object.prototype.hasOwnProperty.call(fields, 'imported_slot_id')
      ? fields.imported_slot_id
      : session.imported_slot_id,
    ended_at: Object.prototype.hasOwnProperty.call(fields, 'ended_at')
      ? fields.ended_at
      : session.ended_at,
  };
  const result = db.prepare(`
    UPDATE credential_enrollment_sessions
    SET status = ?, runtime_id = ?, error = ?, imported_slot_id = ?,
        updated_at = ?, ended_at = ?
    WHERE id = ? AND status = ?
  `).run(
    next.status,
    next.runtime_id,
    next.error,
    next.imported_slot_id,
    nowSec(),
    next.ended_at,
    id,
    expectedStatus,
  );
  return result.changes ? getSession(id) : null;
}

function isMissingAuthFileError(err) {
  const message = String(err?.message || err);
  return err?.code === 'ENOENT'
    || /no such file or directory/i.test(message)
    || /not found/i.test(message)
    || /cannot find the file/i.test(message);
}

async function startSession(id) {
  const session = getSession(id);
  if (!session) throw new Error(`credential enrollment session not found: ${id}`);
  if (session.status !== 'starting') return session;
  const provider = getProvider(session.provider);
  let runtimeId;
  try {
    runtimeId = await runtime.spawnCredentialEnrollment({
      sessionId: session.id,
      providerId: provider.id,
      authPath: provider.authPath,
      loginHint: provider.loginHint,
      targetSlotId: session.target_slot_id,
      user: session.user,
    });
    const updated = updateSessionIfStatus(session.id, 'starting', {
      status: 'running',
      runtime_id: runtimeId,
      error: null,
    });
    if (updated) return updated;
    try {
      await runtime.destroy(runtimeId);
    } catch {}
    return getSession(session.id);
  } catch (err) {
    const current = getSession(session.id);
    if (!current || current.status !== 'starting') return current;
    return updateSession(session.id, {
      status: 'failed',
      error: `credential enrollment runtime failed: ${err.message || String(err)}`,
      ended_at: nowSec(),
    });
  }
}

function markTerminal(session, status, fields = {}) {
  return updateSession(session.id, {
    status,
    ...fields,
    ended_at: fields.ended_at ?? nowSec(),
  });
}

async function importSession(id, options = {}) {
  const session = getSession(id);
  if (!session) throw new Error(`credential enrollment session not found: ${id}`);
  if (session.status !== 'running') {
    throw new Error(`credential enrollment session ${id} is not running`);
  }
  const provider = getProvider(session.provider);
  updateSession(session.id, {
    status: 'importing',
    error: null,
  });
  try {
    const raw = await runtime.readFile(session.runtime_id, provider.authPath);
    try {
      provider.validate(raw);
    } catch (err) {
      return {
        session: updateSession(session.id, {
          status: 'running',
          error: 'credential validation failed; fix the login session and try again',
          ended_at: null,
        }),
        slot: null,
      };
    }
    let slot;
    try {
      slot = provider.importToSlot(raw, {
        targetSlotId: options.targetSlotId ?? session.target_slot_id,
      });
    } catch (err) {
      return {
        session: updateSession(session.id, {
          status: 'running',
          error: `credential import failed: ${String(err?.message || err)}`,
          ended_at: null,
        }),
        slot: null,
      };
    }
    let destroyError = null;
    try {
      await runtime.destroy(session.runtime_id);
    } catch (err) {
      destroyError = String(err?.message || err);
    }
    if (destroyError) {
      return {
        session: updateSession(session.id, {
          status: 'running',
          imported_slot_id: slot.id,
          error: `credential imported; runtime destroy failed: ${destroyError}`,
          ended_at: null,
        }),
        slot,
      };
    }
    return {
      session: markTerminal(getSession(session.id), 'imported', {
        imported_slot_id: slot.id,
        runtime_id: null,
        error: null,
      }),
      slot,
    };
  } catch (err) {
    const message = String(err?.message || err);
    if (isMissingAuthFileError(err)) {
      return {
        session: updateSession(session.id, {
          status: 'running',
          error: 'credential auth file not found yet; finish the login flow in the terminal and try again',
          ended_at: null,
        }),
        slot: null,
      };
    }
    const unrecoverable = /not running|cannot connect|is not running|container .* not found/i.test(message);
    return {
      session: updateSession(session.id, {
        status: unrecoverable ? 'failed' : 'running',
        error: unrecoverable
          ? `credential import failed: ${message}`
          : 'credential validation or import failed; fix the login session and try again',
        ended_at: unrecoverable ? nowSec() : null,
      }),
      slot: null,
    };
  }
}

async function captureEnrollmentPane(session) {
  if (!session?.runtime_id) return '';
  const sessionName = enrollmentTmuxSessionName(session.id);
  return runtime.exec(session.runtime_id, [
    'tmux',
    'capture-pane',
    '-t',
    sessionName,
    '-p',
    '-S',
    '-200',
  ]);
}

async function autoImportSession(id, options = {}) {
  const session = getSession(id);
  if (!session) throw new Error(`credential enrollment session not found: ${id}`);
  if (session.status !== 'running') {
    return { session, slot: null, imported: false };
  }
  const provider = getProvider(session.provider);
  try {
    const raw = await runtime.readFile(session.runtime_id, provider.authPath);
    provider.validate(raw);
    const slot = provider.importToSlot(raw, {
      targetSlotId: options.targetSlotId ?? session.target_slot_id,
    });
    let destroyError = null;
    try {
      await runtime.destroy(session.runtime_id);
    } catch (err) {
      destroyError = String(err?.message || err);
    }
    if (destroyError) {
      return {
        session: updateSession(session.id, {
          status: 'running',
          imported_slot_id: slot.id,
          error: `credential imported; runtime destroy failed: ${destroyError}`,
          ended_at: null,
        }),
        slot,
        imported: false,
      };
    }
    return {
      session: markTerminal(getSession(session.id), 'imported', {
        imported_slot_id: slot.id,
        runtime_id: null,
        error: null,
      }),
      slot,
      imported: true,
    };
  } catch (err) {
    if (isMissingAuthFileError(err)) {
      return { session: getSession(id), slot: null, imported: false };
    }
    return {
      session: updateSession(session.id, {
        status: 'running',
        error: `credential auto-import failed: ${String(err?.message || err)}`,
        ended_at: null,
      }),
      slot: null,
      imported: false,
    };
  }
}

async function refreshDeviceEnrollment(id) {
  let session = getSession(id);
  if (!session) throw new Error(`credential enrollment session not found: ${id}`);
  const provider = getProvider(session.provider);
  let pane = '';
  let deviceAuth = null;

  if (provider.supportsDeviceCode && session.status === 'running') {
    try {
      pane = await captureEnrollmentPane(session);
      if (typeof provider.parseDeviceAuth === 'function') {
        deviceAuth = provider.parseDeviceAuth(pane, session);
      }
    } catch (err) {
      deviceAuth = {
        ready: false,
        url: null,
        code: null,
        expires_at: null,
        error: `device auth output unavailable: ${String(err?.message || err)}`,
      };
    }

    const imported = await autoImportSession(session.id);
    session = imported.session;
  }

  return {
    session,
    device_auth: deviceAuth,
  };
}

async function submitEnrollmentText(id, text) {
  const session = getSession(id);
  if (!session) throw new Error(`credential enrollment session not found: ${id}`);
  if (session.status !== 'running') {
    throw new Error(`credential enrollment session ${id} is not running`);
  }
  const value = String(text || '').trim();
  if (!value) {
    throw new Error('enrollment text is required');
  }
  if (value.length > 8192) {
    throw new Error('enrollment text is too long');
  }
  const sessionName = enrollmentTmuxSessionName(session.id);
  const bufferName = `workship-enrollment-${session.id.slice(0, 8)}`;
  await runtime.exec(session.runtime_id, [
    'tmux',
    'set-buffer',
    '-b',
    bufferName,
    value,
  ]);
  try {
    await runtime.exec(session.runtime_id, [
      'tmux',
      'paste-buffer',
      '-t',
      sessionName,
      '-b',
      bufferName,
    ]);
  } finally {
    await runtime.exec(session.runtime_id, [
      'tmux',
      'delete-buffer',
      '-b',
      bufferName,
    ]).catch(() => {});
  }
  await runtime.exec(session.runtime_id, [
    'tmux',
    'send-keys',
    '-t',
    sessionName,
    'Enter',
  ]);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const imported = await autoImportSession(session.id);
    if (imported.imported || imported.session.status === 'imported') {
      return {
        session: imported.session,
        device_auth: null,
      };
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return refreshDeviceEnrollment(session.id);
}

async function destroyRuntimeIfPresent(session) {
  if (!session || !session.runtime_id) return true;
  try {
    await runtime.destroy(session.runtime_id);
    return true;
  } catch {
    return false;
  }
}

async function cancelSession(id) {
  const session = getSession(id);
  if (!session) throw new Error(`credential enrollment session not found: ${id}`);
  if (['imported', 'cancelled', 'failed', 'expired'].includes(session.status)) {
    return session;
  }
  const destroyed = await destroyRuntimeIfPresent(session);
  return updateSession(session.id, {
    status: 'cancelled',
    runtime_id: destroyed ? null : session.runtime_id,
    error: null,
    ended_at: nowSec(),
  });
}

async function cleanupTerminalSessionRuntimes() {
  const rows = db.prepare(`
    SELECT id, user, provider, target_slot_id, status, runtime_id, error,
           imported_slot_id, created_at, updated_at, expires_at, ended_at
    FROM credential_enrollment_sessions
    WHERE runtime_id IS NOT NULL
      AND status IN ('imported', 'cancelled', 'expired', 'failed')
  `).all().map(rowToSession);
  let count = 0;
  for (const session of rows) {
    const destroyed = await destroyRuntimeIfPresent(session);
    if (!destroyed) continue;
    db.prepare(`
      UPDATE credential_enrollment_sessions
      SET runtime_id = NULL, updated_at = ?
      WHERE id = ? AND runtime_id = ?
    `).run(nowSec(), session.id, session.runtime_id);
    count += 1;
  }
  return count;
}

async function cleanupOrphanEnrollmentRuntimes(now = nowSec()) {
  if (typeof runtime.listCredentialEnrollmentRuntimes !== 'function') return 0;
  let rows = [];
  try {
    rows = await runtime.listCredentialEnrollmentRuntimes();
  } catch (err) {
    console.warn('[credential-enrollment] runtime scan failed:', err.message || String(err));
    return 0;
  }

  let count = 0;
  for (const row of rows) {
    const runtimeId = String(row?.runtime_id || '').trim();
    const sessionId = String(row?.session_id || '').trim();
    if (!runtimeId || !sessionId) continue;

    const session = getSession(sessionId);
    const stillActive = session
      && ['starting', 'running', 'importing'].includes(session.status)
      && session.expires_at > now
      && session.created_at > now - SESSION_TTL_SECONDS;
    if (stillActive) continue;

    const destroyed = await destroyRuntimeIfPresent({ runtime_id: runtimeId });
    if (!destroyed) continue;

    if (session) {
      db.prepare(`
        UPDATE credential_enrollment_sessions
        SET runtime_id = CASE WHEN runtime_id = ? THEN NULL ELSE runtime_id END,
            status = CASE
              WHEN status IN ('starting', 'running', 'importing') THEN 'expired'
              ELSE status
            END,
            error = CASE
              WHEN status IN ('starting', 'running', 'importing') THEN ?
              ELSE error
            END,
            updated_at = ?,
            ended_at = CASE
              WHEN status IN ('starting', 'running', 'importing') THEN ?
              ELSE ended_at
            END
        WHERE id = ?
      `).run(
        runtimeId,
        'credential enrollment session expired after 10 minutes',
        now,
        now,
        session.id,
      );
    }
    count += 1;
  }
  return count;
}

async function cleanupExpiredSessions(now = nowSec()) {
  let count = await cleanupTerminalSessionRuntimes();
  const rows = db.prepare(`
    SELECT id, user, provider, target_slot_id, status, runtime_id, error,
           imported_slot_id, created_at, updated_at, expires_at, ended_at
    FROM credential_enrollment_sessions
    WHERE status IN ('starting', 'running', 'importing')
      AND (expires_at <= ? OR created_at <= ?)
  `).all(now, now - SESSION_TTL_SECONDS).map(rowToSession);
  for (const session of rows) {
    const destroyed = await destroyRuntimeIfPresent(session);
    db.prepare(`
      UPDATE credential_enrollment_sessions
      SET status = 'expired', runtime_id = ?, error = ?, updated_at = ?, ended_at = ?
      WHERE id = ?
    `).run(
      destroyed ? null : session.runtime_id,
      'credential enrollment session expired after 10 minutes',
      now,
      now,
      session.id,
    );
    count += 1;
  }
  count += await cleanupOrphanEnrollmentRuntimes(now);
  return count;
}

function runCleanupOnce() {
  if (cleanupInFlight) return cleanupInFlight;
  cleanupInFlight = cleanupExpiredSessions()
    .catch((err) => {
      console.error('[credential-enrollment] cleanup failed:', err.message || String(err));
    })
    .finally(() => {
      cleanupInFlight = null;
    });
  return cleanupInFlight;
}

function startCleanupLoop() {
  if (cleanupHandle) return;
  cleanupHandle = setInterval(runCleanupOnce, CLEANUP_INTERVAL_MS);
  cleanupHandle.unref?.();
  runCleanupOnce();
}

function stopCleanupLoop() {
  if (!cleanupHandle) return;
  clearInterval(cleanupHandle);
  cleanupHandle = null;
}

module.exports = {
  SESSION_TTL_SECONDS,
  CLEANUP_INTERVAL_MS,
  listProviders,
  getProvider,
  createSession,
  startSession,
  getSession,
  listSessions,
  importSession,
  refreshDeviceEnrollment,
  submitEnrollmentText,
  cancelSession,
  cleanupExpiredSessions,
  startCleanupLoop,
  stopCleanupLoop,
};
