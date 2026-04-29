// Dispatcher loop — periodic tick that owns VM lifecycle.
//
// Source of truth: docs/SPEC.md §9 (v0.2). Four responsibilities per tick:
//   1. Pool management — spawn VMs for queued tasks when slot free.
//   2. VM destruction — terminal/rejecting states lose their VMs.
//   3. VM stop — non-busy intermediate states get their VMs shut down
//      (disk preserved; see SPEC §6.1).
//   4. Heartbeat timeout — running tasks stuck silent too long → failed.
//
// Publish / Reject GitHub I/O is intentionally NOT here: those need the
// user-provided PAT (SPEC §10), which lives only in the route request
// cycle. Dispatcher only handles the VM-side consequences.

const crypto = require('node:crypto');
const { db } = require('./db');
const runtime = require('./worker_runtimes');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const taskDependencies = require('./task_dependencies');

const TASK_LOG_DIR = path.join(os.homedir(), '.workship/data/task-logs');
fs.mkdirSync(TASK_LOG_DIR, { recursive: true });

// Best-effort pull /home/worker/task-tmux.log out of a CT before destroy.
// On failure: log warning, don't block destroy (log loss acceptable vs
// leaking CTs)。
// Best-effort pull the active backend's auth file out of a CT before
// destroy, then hand the slot back to that backend's pool. If the CLI
// refreshed auth mid-task, this is the only chance to capture it before
// the rootfs vanishes.
//
// Pool semantics (see server/agent_backends):
//   - No slot bound to this task (legacy / pre-pool task) → return silently.
//   - CT file read OK + non-empty → checkin with the fresh raw JSON. Pool
//     validates it; bad JSON keeps the prior credentials.
//   - CT file missing / exec fails → checkin with null so the slot still
//     returns to idle, carrying the previous credentials forward.
const agentBackends = require('./agent_backends');
const { activeTaskStatusSqlList } = require('./task_status');
const { getSetting } = require('./settings');

// Read the CT's current backend auth file while it is still running.
// parkVMs uses this before runtime.stop(), then checks the slot in only after
// the CT is stopped. That preserves OAuth rotations without making the same
// slot available while a parked CT is still alive.
async function readCredentialsRaw(ctid, taskId) {
  const task = db.prepare('SELECT id, mode, worker_backend FROM tasks WHERE id = ?').get(taskId);
  if (!task) return null;
  const backend = agentBackends.backendForExistingTask(task);
  if (!backend) return null;
  try {
    const out = await runtime.readFile(ctid, backend.harvestPath);
    if (!out || !out.trim()) return { backend, raw: null };
    return { backend, raw: out };
  } catch (err) {
    const m = (err.message || '').toLowerCase();
    if (!(m.includes('not running') || m.includes('does not exist') ||
          m.includes('no such file'))) {
      console.warn(`[dispatcher] read credentials failed for ${taskId.slice(0,8)}:`, err.message);
    }
    return { backend, raw: null };
  }
}

async function pullCredentials(ctid, taskId) {
  const task = db.prepare('SELECT id, mode, worker_backend FROM tasks WHERE id = ?').get(taskId);
  if (!task) return;
  const backend = agentBackends.backendForExistingTask(task);
  if (!backend) return;
  let raw = null;
  try {
    const out = await runtime.readFile(ctid, backend.harvestPath);
    if (out && out.trim()) raw = out;
  } catch (err) {
    const m = (err.message || '').toLowerCase();
    if (!(m.includes('not running') || m.includes('does not exist') ||
          m.includes('no such file'))) {
      console.warn(`[dispatcher] pull credentials failed for ${taskId.slice(0,8)}:`, err.message);
    }
  }
  try {
    const result = agentBackends.checkinForTask(taskId, raw);
    if (!result) return;
    logEvent(taskId, 'credentials-pullback', {
      backend: result.backend.id,
      slot_id: result.slot.id,
      updated: raw != null,
    });
    if (raw) {
      console.log(`[dispatcher] checked in ${result.backend.id} slot ${result.slot.id} from ${taskId.slice(0,8)} (rotated)`);
    }
  } catch (err) {
    console.warn(`[dispatcher] checkin credentials failed:`, err.message);
    logEvent(taskId, 'error', { where: 'credentials-checkin', backend: backend.id, message: err.message });
  }
}

async function pullTmuxLog(ctid, taskId) {
  const row = db.prepare('SELECT tmux_log_saved FROM tasks WHERE id = ?').get(taskId);
  if (row && row.tmux_log_saved) return;
  try {
    const out = await runtime.exec(ctid, ['tail', '-c', '16777216', '/home/worker/task-tmux.log']);
    const logPath = path.join(TASK_LOG_DIR, `${taskId}.log`);
    fs.writeFileSync(logPath, out);
    db.prepare('UPDATE tasks SET tmux_log_saved = 1 WHERE id = ?').run(taskId);
    console.log(`[dispatcher] saved tmux log for ${taskId.slice(0,8)} (${out.length} bytes)`);
    logEvent(taskId, 'tmux-log-saved', { bytes: out.length, truncated_to_bytes: 16777216 });
  } catch (err) {
    const m = (err.message || '').toLowerCase();
    if (m.includes('not running') || m.includes('does not exist')) {
      logEvent(taskId, 'tmux-log-save-skipped', { reason: err.message });
      return;
    }
    console.warn(`[dispatcher] pull tmux log failed for ${taskId.slice(0,8)}:`, err.message);
    logEvent(taskId, 'tmux-log-save-failed', { message: err.message });
  }
}

async function pullAgentRawLogs(ctid, taskId) {
  for (const phase of ['planner', 'worker', 'reviewer']) {
    const remotePath = `/home/worker/agent-${phase}-raw.log`;
    try {
      const out = await runtime.exec(ctid, ['tail', '-c', '16777216', remotePath]);
      const logPath = path.join(TASK_LOG_DIR, `${taskId}.${phase}.raw.log`);
      fs.writeFileSync(logPath, out);
      logEvent(taskId, 'agent-raw-log-saved', {
        phase,
        bytes: out.length,
        truncated_to_bytes: 16777216,
      });
    } catch (err) {
      const m = (err.message || '').toLowerCase();
      if (m.includes('no such file') || m.includes('not running') || m.includes('does not exist')) {
        continue;
      }
      console.warn(`[dispatcher] pull ${phase} raw log failed for ${taskId.slice(0,8)}:`, err.message);
      logEvent(taskId, 'agent-raw-log-save-failed', { phase, message: err.message });
    }
  }
}
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const pExecFile = promisify(execFile);

// Delete feature branches from Workship mirrors when a task is rejected.
// Removes the branch ref only; reflog may keep commits reachable until
// `git gc --prune`. Runs best-effort — failures are logged, not raised,
// since rejecting a task shouldn't get stuck on stale branch refs.
async function deleteRejectedBranches(taskId) {
  const rows = db.prepare(`
    SELECT tp.repo, tp.feature_branch, m.local_path
    FROM task_prs tp
    LEFT JOIN mirrors m ON m.name = tp.repo
    WHERE tp.task_id = ?
  `).all(taskId);
  for (const r of rows) {
    if (!r.local_path || !r.feature_branch) continue;
    try {
      await pExecFile('git', ['-C', r.local_path, 'branch', '-D', r.feature_branch]);
      logEvent(taskId, 'branch-deleted', { repo: r.repo, branch: r.feature_branch });
    } catch (err) {
      console.warn(`[dispatcher] branch delete failed ${r.repo}:${r.feature_branch}`, err.message);
      logEvent(taskId, 'error', {
        where: 'branch-delete', repo: r.repo, branch: r.feature_branch,
        message: (err.stderr || err.message || '').toString().trim(),
      });
    }
  }
  // Clear task_prs rows so the (now-gone) branches don't linger in UI
  db.prepare('DELETE FROM task_prs WHERE task_id = ?').run(taskId);
}

const TICK_MS = 10_000;
const DEFAULT_TIMEOUT_MIN = 120;

function now() { return Math.floor(Date.now() / 1000); }

function logEvent(taskId, type, payload) {
  db.prepare(`
    INSERT INTO task_events (task_id, timestamp, type, payload_json)
    VALUES (?, ?, ?, ?)
  `).run(taskId, now(), type, payload ? JSON.stringify(payload) : null);
}

// Atomic state transition guarded by current status. Returns true if
// the row was updated (i.e. state really was `from` at the time).
function transition(taskId, from, to, errorMsg = null) {
  const result = db.prepare(`
    UPDATE tasks SET status = ?, updated_at = ?, error = ?
    WHERE id = ? AND status = ?
  `).run(to, now(), errorMsg, taskId, from);
  if (result.changes) {
    logEvent(taskId, 'state-change', { from, to, error: errorMsg });
    console.log(`[dispatcher] ${taskId.slice(0,8)}  ${from} → ${to}${errorMsg ? ` (${errorMsg})` : ''}`);
    return true;
  }
  return false;
}

function generateToken() {
  return crypto.randomBytes(32).toString('hex');
}

// ── Phase 1: spawn queued ────────────────────────────────────────────
// Serialize processQueue so concurrent triggers (multiple submits /
// immediate dispatch + tick) can't clone the same template CT in parallel
// — Proxmox locks the template during clone and later callers fail
// with 'CT is locked (disk)'.
let _processQueueInFlight = null;
async function _processQueueImpl() {
  taskDependencies.failBlockedByTerminalDependency();
  taskDependencies.unblockWaitingDependencies();

  // Concurrency is bounded by the selected backend's credential pool —
  // one idle slot per spawnable CT. The legacy `pool_size` setting was removed in
  // migration 011 (was silently capping to 2 after upgrade).
  const next = db.prepare(`
    SELECT * FROM tasks WHERE status = 'queued'
    ORDER BY created_at ASC LIMIT 1
  `).get();
  if (!next) return;

  if (!transition(next.id, 'queued', 'dispatching')) return;

  // Atomically grab a backend credential slot before we commit to spawning.
  // Manual tasks also receive login auth so the empty tmux can run the
  // selected CLI interactively, and the slot is checked in on task cleanup.
  let checkout = null;
  try {
    checkout = agentBackends.checkoutForTask(next);
  } catch (err) {
    transition(next.id, 'dispatching', 'failed', `backend: ${err.message}`);
    return;
  }
  if (!checkout) {
    const backendId = agentBackends.chooseBackendId(next);
    transition(next.id, 'dispatching', 'queued');
    logEvent(next.id, 'credentials-no-slot', {
      backend: backendId,
      idle: agentBackends.countIdle(backendId),
    });
    return;
  }

  // Mint a per-task opaque token if one hasn't been set yet.
  let token = next.token;
  if (!token) {
    token = generateToken();
    const expires = now() + 24 * 3600;
    db.prepare(
      'UPDATE tasks SET token = ?, token_expires_at = ? WHERE id = ?'
    ).run(token, expires, next.id);
    next.token = token;
  }

  try {
    const selectedRuntime = runtime.selectedRuntime();
    const runtimeCaps = runtime.capabilities(selectedRuntime.id);
    if (!runtimeCaps.supportsTask) {
      throw new Error(`selected worker runtime "${selectedRuntime.id}" does not support task spawning`);
    }
    const runtimeId = await runtime.spawnTask(next);
    db.prepare(
      'UPDATE tasks SET vm_id = ?, started_at = ? WHERE id = ?'
    ).run(runtimeId, now(), next.id);
    logEvent(next.id, 'vm-spawned', {
      vm_id: runtimeId,
      backend: checkout?.backend?.id || null,
      slot_id: checkout?.slot?.id || null,
    });
    transition(next.id, 'dispatching', 'running');
  } catch (err) {
    console.error('[dispatcher] spawn failed', next.id, err);
    // Spawn failed → release the slot so it's not stuck in-use forever.
    if (checkout) {
      try { checkout.backend.pool.checkin(checkout.slot.id, null); }
      catch (e) { console.warn('[dispatcher] rollback checkin failed:', e.message); }
    }
    transition(next.id, 'dispatching', 'failed', `spawn: ${err.message}`);
  }
}

// ── Phase 2: destroy VMs for terminal / rejecting states ─────────────
async function cleanupVMs() {
  const rows = db.prepare(`
    SELECT * FROM tasks
    WHERE status IN ('done','rejected','failed','cancelled','dependency-failed','rejecting','revising')
      AND (vm_id IS NOT NULL OR status = 'revising')
  `).all();
  for (const t of rows) {
    try {
      if (t.vm_id) {
        await pullCredentials(t.vm_id, t.id);
        await pullTmuxLog(t.vm_id, t.id);
        await pullAgentRawLogs(t.vm_id, t.id);
        await runtime.destroy(t.vm_id);
        logEvent(t.id, 'vm-destroyed', { vm_id: t.vm_id });
      }
      // Revise keeps `token` alive (regenerated by /revise) and
      // `completed_at` nulled (set again after next round).
      const keepToken = t.status === 'revising';
      db.prepare(`
        UPDATE tasks SET
          vm_id = NULL
          ${keepToken ? '' : ', token = NULL'}
          , tmux_log_saved = ${keepToken ? '0' : 'tmux_log_saved'}
          , completed_at = ${keepToken ? 'NULL' : 'COALESCE(completed_at, ?)'}
        WHERE id = ?
      `).run(...(keepToken ? [t.id] : [now(), t.id]));
      if (t.status === 'rejecting') {
        await deleteRejectedBranches(t.id);
        transition(t.id, 'rejecting', 'rejected');
      }
      if (t.status === 'revising') {
        transition(t.id, 'revising', 'queued');
      }
    } catch (err) {
      console.error('[dispatcher] destroy failed', t.id, err);
      logEvent(t.id, 'error', { where: 'destroy', message: err.message });
    }
  }
}

// ── Phase 3: shut down VMs for stopped-state tasks (idempotent) ──────
// Before stopping, read credentials and logs — `pct exec` fails on a stopped
// CT, so this is the last chance to capture CT-side OAuth rotation. The
// credential slot is checked in only after stop succeeds, so parked CTs no
// longer consume scarce agent auth slots.
async function parkVMs() {
  const rows = db.prepare(`
    SELECT * FROM tasks
    WHERE vm_id IS NOT NULL
      AND status IN ('waiting-to-publish', 'publishing',
                     'publish-failed', 'waiting-review',
                     'waiting-plan-review')
  `).all();
  for (const t of rows) {
    try {
      if (!(await runtime.isRunning(t.vm_id))) {
        // Backfill for tasks parked before this release: the CT is already
        // stopped, so auth cannot be read anymore. Check in with null to keep
        // the last stored slot content and free the scarce credential slot.
        const result = agentBackends.checkinForTask(t.id, null);
        if (result) {
          logEvent(t.id, 'credentials-parked-release', {
            backend: result.backend.id,
            slot_id: result.slot.id,
            updated: false,
            stopped_ct: true,
          });
          console.log(`[dispatcher] released ${result.backend.id} slot ${result.slot.id} from already parked ${t.id.slice(0,8)}`);
        }
        continue;
      }
      const credentials = await readCredentialsRaw(t.vm_id, t.id);
      await pullTmuxLog(t.vm_id, t.id);
      await pullAgentRawLogs(t.vm_id, t.id);
      await runtime.stop(t.vm_id);
      const result = agentBackends.checkinForTask(t.id, credentials?.raw ?? null);
      if (result) {
        logEvent(t.id, 'credentials-parked-release', {
          backend: result.backend.id,
          slot_id: result.slot.id,
          updated: !!credentials?.raw,
        });
        console.log(`[dispatcher] released ${result.backend.id} slot ${result.slot.id} from parked ${t.id.slice(0,8)}`);
      }
    } catch (err) {
      console.error('[dispatcher] stop failed', t.id, err);
      logEvent(t.id, 'error', { where: 'stop', message: err.message });
    }
  }
}

// ── Phase 4: heartbeat timeout ────────────────────────────────────────
function checkTimeouts() {
  const n = now();
  const rows = db.prepare(`
    SELECT * FROM tasks WHERE status IN (${activeTaskStatusSqlList()})
  `).all();
  for (const t of rows) {
    const timeoutMin = DEFAULT_TIMEOUT_MIN;  // future: per-task constraint
    const lastBeat = t.updated_at ?? t.started_at ?? t.created_at;
    if (lastBeat && n - lastBeat > timeoutMin * 60) {
      transition(t.id, t.status, 'failed',
        `heartbeat timeout (>${timeoutMin}m since updated_at)`);
    }
  }
}

// ── Startup recovery: clear `dispatching` debris ─────────────────────
// If the Workship process is killed/restarted while a task is in the
// `dispatching` state, three pieces of wreckage combine into a permanent
// stuck state: (1) the task row stays at `dispatching` (dispatcher only
// picks `queued`); (2) the credential_slots row stays `in-use`; (3) PVE
// may hold a half-cloned CT plus a `disk` lock on the template. Run once
// at startup to undo all three so the task naturally re-enters `queued`.
async function recoverStuckTasks() {
  const stuck = db.prepare(
    "SELECT id, vm_id FROM tasks WHERE status = 'dispatching'"
  ).all();
  if (!stuck.length) return;
  const recovered = [];
  for (const t of stuck) {
    try {
      // 1. Release any backend credential slot bound to this task.
      agentBackends.releaseStuckTask(t.id);
      // 2. Best-effort PVE cleanup of any half-clone CT.
      if (t.vm_id) {
        try { await runtime.recoverStuckRuntime(t.vm_id); }
        catch (e) { console.warn(`[dispatcher] recovery runtime destroy ${t.vm_id} failed:`, e.message); }
      }
      // 3. Reset task back to queued so dispatcher picks it up again.
      db.prepare(
        "UPDATE tasks SET status='queued', vm_id=NULL, " +
        "error=COALESCE(error, 'recovered from interrupted dispatch'), " +
        "updated_at=strftime('%s','now') WHERE id = ?"
      ).run(t.id);
      logEvent(t.id, 'state-change', { from: 'dispatching', to: 'queued', error: 'recovered from interrupted dispatch' });
      recovered.push(t.id);
    } catch (err) {
      console.warn(`[dispatcher] recoverStuckTasks: per-task ${t.id} failed:`, err.message);
    }
  }
  // Best-effort unlock of the CT template (may carry a `disk` lock from
  // an interrupted clone). Don't gate the rest of recovery on this.
  try {
    const templateId = getSetting('pve_template_id', '');
    if (templateId) {
      try { await runtime.recoverStuckRuntime(`template:${templateId}`); }
      catch (e) { console.warn(`[dispatcher] recovery runtime unlock template ${templateId} failed:`, e.message); }
    }
  } catch (e) {
    console.warn('[dispatcher] recovery template unlock skipped:', e.message);
  }
  console.log(`[dispatcher] recovered ${recovered.length} stuck tasks: ${recovered.join(', ')}`);
}

async function tick() {
  try {
    await processQueue();
    await cleanupVMs();
    await parkVMs();
    checkTimeouts();
  } catch (err) {
    console.error('[dispatcher] tick crashed:', err);
  }
}

let handle = null;
async function processQueue() {
  if (_processQueueInFlight) return _processQueueInFlight;
  _processQueueInFlight = _processQueueImpl().finally(() => {
    _processQueueInFlight = null;
  });
  return _processQueueInFlight;
}

async function start() {
  if (handle) return;
  console.log(`[dispatcher] started; tick every ${TICK_MS}ms`);
  // One-shot recovery before any tick — clears `dispatching` debris left
  // by a prior crash/restart. Failures must not kill the dispatcher.
  try {
    await recoverStuckTasks();
  } catch (err) {
    console.error('[dispatcher] recoverStuckTasks failed:', err);
  }
  handle = setInterval(tick, TICK_MS);
  // Run one immediately so spawn-on-startup is fast.
  tick();
}
function stop() {
  if (!handle) return;
  clearInterval(handle);
  handle = null;
  console.log('[dispatcher] stopped');
}

module.exports = { tick, start, stop, transition, logEvent, generateToken, processQueue, recoverStuckTasks };
