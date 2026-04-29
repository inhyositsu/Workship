// WebSocket PTY handler — bridges browser xterm.js ↔ worker CT tmux.
//
// Mounted via attachPtyWss(httpServer) from server/index.js. Paths:
//   /api/admin/tasks/<id>/pty?ticket=<t>  (task terminals)
//   /live-agents/<id>/pty?ticket=<t>      (live-agent terminals)
//   /credential-enrollments/<id>/pty?ticket=<t> (credential enrollment)
//
// Auth:
//   1. Short-lived per-task PTY ticket (created in routes/tasks.js on GET /:id,
//      one-shot, 60s TTL). Does NOT leak admin_token into HTML.
//   2. Fallback: Bearer admin_token passed via ?token=... (for future CLI use).
//
// Only implementer tasks in status=running|dispatching|review-failed get an
// upgrade; planner tasks have no tmux session, so we 403 them. Terminal tasks
// (done/failed/...) also 403.
//
// This handler is ORTHOGONAL to the existing polling endpoints:
//   GET /api/admin/tasks/:id/tmux  (capture-pane, used by Mac skill)
//   GET /tasks/:id/tmux            (HTML view)
// Neither is changed by this file.

const crypto = require('node:crypto');
const { db } = require('../db');
const runtime = require('../worker_runtimes');
const { ACTIVE_TASK_STATUSES } = require('../task_status');
const { getSetting, setSetting } = require('../settings');
const { enrollmentTmuxSessionName } = require('../credential_enrollment/tmux');

// ---- Ticket registry -------------------------------------------------------
// In-memory Map<ticket, { scope, id, expiresAt }>. One-shot: consumed on first
// upgrade attempt. Survives a server restart by... not surviving (user just
// reloads the detail page to get a new ticket).
const TICKET_TTL_MS = 60 * 1000;
const tickets = new Map();

function issueTicket(scope, id) {
  if (id === undefined) {
    id = scope;
    scope = 'task';
  }

  if (!scope || !id) return null;

  const ticket = crypto.randomBytes(32).toString('hex');
  tickets.set(ticket, { scope, id, expiresAt: Date.now() + TICKET_TTL_MS });
  return ticket;
}

function issueTaskTicket(taskId) {
  return issueTicket('task', taskId);
}

function issueLiveSessionTicket(sessionId) {
  return issueTicket('live', sessionId);
}

function issueEnrollmentTicket(sessionId) {
  return issueTicket('enrollment', sessionId);
}

function consumeTicket(ticket, scope) {
  const entry = tickets.get(ticket);
  if (!entry) return null;
  tickets.delete(ticket);
  if (entry.expiresAt < Date.now()) return null;
  if (scope && entry.scope !== scope) return null;
  return entry.id;
}

// Periodic sweep of expired tickets so the Map can't grow unbounded if a
// user keeps loading pages but never opens WS.
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of tickets) {
    if (v.expiresAt < now) tickets.delete(k);
  }
}, 5 * 60 * 1000).unref();

// ---- Admin token fallback (matches admin_api.getAdminToken) ----------------
function getAdminToken() {
  let t = getSetting('admin_token', '');
  if (!t) {
    t = crypto.randomBytes(32).toString('hex');
    setSetting('admin_token', t);
  }
  return t;
}

// ---- HTTP responses for pre-upgrade rejects --------------------------------
function writeHttpReject(socket, code, msg) {
  try {
    socket.write(`HTTP/1.1 ${code} ${msg}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch {}
  try { socket.destroy(); } catch {}
}

function liveSessionIdSuffix(rawId) {
  return String(rawId || '').replace(/[^a-zA-Z0-9-]/g, '').replace(/^(?:live-)+/, '').slice(0, 8);
}

function liveTmuxSessionName(sessionId, fallback) {
  const suffix = liveSessionIdSuffix(sessionId);
  return suffix ? `live-${suffix}` : fallback || 'live';
}

function buildPtyAttachSpec(row) {
  if (row._scope === 'live') {
    const isMainAgent = row.session_kind === 'main-agent';
    return {
      kind: 'live',
      sessionName: isMainAgent ? row.id : liveTmuxSessionName(row.id),
      user: 'worker',
      cols: 80,
      rows: 24,
      resizePolicy: 'client',
    };
  }
  if (row._scope === 'enrollment') {
    return {
      kind: 'enrollment',
      sessionName: enrollmentTmuxSessionName(row.id),
      user: 'worker',
      cols: 80,
      rows: 24,
      resizePolicy: 'client',
    };
  }
  return {
    kind: 'task',
    sessionName: 'task',
    user: 'worker',
    cols: 160,
    rows: 40,
    resizePolicy: 'client',
  };
}

// ---- WS server attachment --------------------------------------------------
const PTY_PATH_RE_TASK = /^\/api\/admin\/tasks\/([0-9a-f-]{36})\/pty$/i;
const PTY_PATH_RE_LIVE = /^\/live-agents\/([0-9a-f-]{36})\/pty$/i;
const PTY_PATH_RE_ENROLLMENT = /^\/credential-enrollments\/([0-9a-f-]{36})\/pty$/i;

function attachPtyWss(httpServer) {
  const WebSocket = require('ws');
  const wss = new WebSocket.Server({ noServer: true });

  httpServer.on('upgrade', (req, socket, head) => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      // Malformed URL — leave socket alone for other upgrade handlers
      // (there aren't any today, but don't close someone else's future WS).
      return;
    }
    const taskMatch = url.pathname.match(PTY_PATH_RE_TASK);
    const liveMatch = url.pathname.match(PTY_PATH_RE_LIVE);
    const enrollmentMatch = url.pathname.match(PTY_PATH_RE_ENROLLMENT);
    let scope = null;
    let targetId = null;
    if (taskMatch) {
      scope = 'task';
      targetId = taskMatch[1];
    } else if (liveMatch) {
      scope = 'live';
      targetId = liveMatch[1];
    } else if (enrollmentMatch) {
      scope = 'enrollment';
      targetId = enrollmentMatch[1];
    } else {
      return;
    }

    let runtimeCaps;
    try {
      runtimeCaps = runtime.capabilities(runtime.selectedRuntime().id);
    } catch (err) {
      return writeHttpReject(socket, 500, err.message || 'Internal Server Error');
    }
    if (!runtimeCaps.supportsPty) {
      return writeHttpReject(socket, 501, 'selected worker runtime does not support PTY attachment');
    }

    // Auth: try ticket first (one-shot), then admin_token fallback for tasks.
    let authed = false;
    const ticket = url.searchParams.get('ticket');
    if (ticket) {
      const ticketId = consumeTicket(ticket, scope);
      if (ticketId && ticketId === targetId) authed = true;
    }
    if (!authed && scope === 'task') {
      const token = url.searchParams.get('token');
      if (token && token === getAdminToken()) authed = true;
    }
    if (!authed) {
      return writeHttpReject(socket, 401, 'Unauthorized');
    }

    // State gate:
    // - task: implementer + active/preserved-review-fail + vm_id
    // - live-agent: running + vm_id
    // - enrollment: running + runtime_id
    let row = null;
    if (scope === 'task') {
      row = db.prepare(
        'SELECT id, vm_id, status, mode FROM tasks WHERE id = ?'
      ).get(targetId);
      if (!row) return writeHttpReject(socket, 404, 'Not Found');
      if (!['implement', 'manual'].includes(row.mode)) {
        return writeHttpReject(socket, 403, 'Forbidden');
      }
      if (!['dispatching', ...ACTIVE_TASK_STATUSES, 'manual-ready', 'review-failed'].includes(row.status)) {
        return writeHttpReject(socket, 403, 'Forbidden');
      }
      if (!row.vm_id) {
        return writeHttpReject(socket, 403, 'Forbidden');
      }
    } else if (scope === 'enrollment') {
      row = db.prepare(
        'SELECT id, runtime_id, status, provider FROM credential_enrollment_sessions WHERE id = ?'
      ).get(targetId);
      if (!row) return writeHttpReject(socket, 404, 'Not Found');
      if (row.status !== 'running') {
        return writeHttpReject(socket, 403, 'Forbidden');
      }
      if (!row.runtime_id) {
        return writeHttpReject(socket, 403, 'Forbidden');
      }
    } else {
      row = db.prepare(
        'SELECT id, vm_id, status, session_kind FROM live_agent_sessions WHERE id = ?'
      ).get(targetId);
      if (!row) return writeHttpReject(socket, 404, 'Not Found');
      if (row.status !== 'running') {
        return writeHttpReject(socket, 403, 'Forbidden');
      }
      if (!row.vm_id) {
        return writeHttpReject(socket, 403, 'Forbidden');
      }
    }
    row._scope = scope;
    row._ptyAttachSpec = buildPtyAttachSpec(row);

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, row);
    });
  });

  wss.on('connection', (ws, _req, row) => {
    // 30min idle timeout — any inbound message resets it.
    const IDLE_MS = 30 * 60 * 1000;
    let idleTimer = setTimeout(() => {
      try { ws.close(1001, 'idle timeout'); } catch {}
    }, IDLE_MS);
    let pty = null;
    let closed = false;
    const pendingWrites = [];
    let pendingResize = null;
    const runtimeInstanceId = row.vm_id || row.runtime_id;
    function bumpIdle() {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        try { ws.close(1001, 'idle timeout'); } catch {}
      }, IDLE_MS);
    }

    Promise.resolve(runtime.attachPty(runtimeInstanceId, row._ptyAttachSpec))
      .then((attachedPty) => {
        if (closed) {
          try { attachedPty.kill(); } catch {}
          return;
        }
        pty = attachedPty;

        pty.onData((d) => {
          if (ws.readyState === WebSocket.OPEN) {
            try { ws.send(d); } catch {}
          }
        });

        pty.onExit(() => {
          try { ws.close(1000, 'pty exited'); } catch {}
        });

        if (row._ptyAttachSpec.resizePolicy === 'client' && pendingResize) {
          try { pty.resize(pendingResize.cols, pendingResize.rows); } catch {}
        }
        while (pendingWrites.length > 0) {
          const item = pendingWrites.shift();
          try {
            if (item.binary) pty.write(item.value);
            else pty.write(item.value);
          } catch {}
        }
      })
      .catch((err) => {
        try { ws.close(1011, `pty spawn failed: ${err.message}`); } catch {}
      });

    ws.on('message', (msg, isBinary) => {
      bumpIdle();
      // Binary frames: always treat as keystrokes.
      if (isBinary) {
        const binary = Buffer.isBuffer(msg) ? msg : Buffer.from(msg);
        if (!pty) {
          pendingWrites.push({ binary: true, value: binary });
          return;
        }
        try { pty.write(binary); } catch {}
        return;
      }
      const text = msg.toString('utf8');
      if (text.length > 0 && text.charCodeAt(0) === 0x7b /* '{' */) {
        try {
          const obj = JSON.parse(text);
          if (obj && obj.type === 'resize'
              && Number.isFinite(obj.cols) && Number.isFinite(obj.rows)) {
            if (row._ptyAttachSpec.resizePolicy === 'client') {
              const cols = Math.max(1, obj.cols | 0);
              const rows = Math.max(1, obj.rows | 0);
              if (!pty) {
                pendingResize = { cols, rows };
                return;
              }
              try { pty.resize(cols, rows); } catch {}
            }
            return;
          }
          if (obj && obj.type === 'ping') {
            try {
              if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'pong' }));
            } catch {}
            return;
          }
          // Fall through: not a recognized control msg → treat as keystrokes
        } catch {
          // JSON parse failed → treat as keystrokes
        }
      }
      if (!pty) {
        pendingWrites.push({ binary: false, value: text });
        return;
      }
      try { pty.write(text); } catch {}
    });

    ws.on('close', () => {
      closed = true;
      clearTimeout(idleTimer);
      try { pty && pty.kill(); } catch {}
    });
    ws.on('error', () => {
      closed = true;
      clearTimeout(idleTimer);
      try { pty && pty.kill(); } catch {}
    });
  });

  return wss;
}

module.exports = {
  attachPtyWss,
  issueTicket,
  issueTaskTicket,
  issueLiveSessionTicket,
  issueEnrollmentTicket,
  buildPtyAttachSpec,
  liveTmuxSessionName,
  enrollmentTmuxSessionName,
};
