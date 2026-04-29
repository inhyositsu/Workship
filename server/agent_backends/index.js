// Agent backend registry.
//
// Dispatcher / worker API should not know where a CLI stores credentials
// or which pool table backs it. Add new CLIs by registering a backend here
// plus a credential pool implementation.

const { db } = require('../db');
const { getSetting } = require('../settings');
const claudePool = require('../credential_pool');
const codexPool = require('../codex_credential_pool');

const BACKENDS = {
  claude: {
    id: 'claude',
    label: 'Claude Code',
    execution: 'claude-main',
    pool: claudePool,
    defaultModel: 'medium',
    effortSetting: 'worker_claude_effort',
    plannerEffortSetting: 'planner_claude_effort',
    defaultEffort: 'medium',
    authFiles(slot) {
      return [{
        path: '/home/worker/.claude/.credentials.json',
        mode: '0600',
        content: slot.credentials_json,
      }];
    },
    harvestPath: '/home/worker/.claude/.credentials.json',
  },
  codex: {
    id: 'codex',
    label: 'Codex CLI',
    execution: 'agent-exec-pipeline',
    pool: codexPool,
    modelSetting: 'worker_codex_model',
    plannerModelSetting: 'planner_codex_model',
    effortSetting: 'worker_codex_effort',
    plannerEffortSetting: 'planner_codex_effort',
    plannerDefaultModel: 'gpt-5.5',
    defaultModel: 'gpt-5.4',
    defaultEffort: 'medium',
    authFiles(slot) {
      return [{
        path: '/home/worker/.codex/auth.json',
        mode: '0600',
        content: slot.auth_json,
      }];
    },
    harvestPath: '/home/worker/.codex/auth.json',
  },
  'codex-interactive': {
    id: 'codex-interactive',
    label: 'Codex CLI (interactive)',
    execution: 'agent-interactive-worker-pipeline',
    pool: codexPool,
    modelSetting: 'worker_codex_model',
    plannerModelSetting: 'planner_codex_model',
    effortSetting: 'worker_codex_effort',
    plannerEffortSetting: 'planner_codex_effort',
    plannerDefaultModel: 'gpt-5.5',
    defaultModel: 'gpt-5.4',
    defaultEffort: 'medium',
    authFiles(slot) {
      return [{
        path: '/home/worker/.codex/auth.json',
        mode: '0600',
        content: slot.auth_json,
      }];
    },
    harvestPath: '/home/worker/.codex/auth.json',
  },
};

function getBackend(id) {
  const key = String(id || '').trim().toLowerCase();
  return BACKENDS[key] || null;
}

function listBackends() {
  return Object.values(BACKENDS).map((b) => ({
    id: b.id,
    label: b.label,
    execution: b.execution,
    default_model: b.defaultModel,
    model_setting: b.modelSetting || null,
    effort_setting: b.effortSetting || null,
  }));
}

function chooseBackendId(task) {
  if ((task.mode || 'implement') === 'plan') {
    if (task.worker_backend) return task.worker_backend;
    return getSetting('planner_backend', 'claude') || 'claude';
  }
  if (task.worker_backend) return task.worker_backend;
  return getSetting('worker_backend', 'claude') || 'claude';
}

function backendHoldingTask(taskId) {
  if (!taskId) return null;
  for (const backend of Object.values(BACKENDS)) {
    if (backend.pool.getByTaskId(taskId)) return backend;
  }
  return null;
}

function backendForExistingTask(task) {
  if (task.worker_backend) return getBackend(task.worker_backend);
  return backendHoldingTask(task.id) || getBackend(chooseBackendId(task));
}

function resolveBackend(backendId) {
  return getBackend(backendId);
}

function runtimeForTask(task) {
  const backend = backendForExistingTask(task) || BACKENDS.claude;
  const isPlanner = (task.mode || 'implement') === 'plan';
  const modelSetting = isPlanner && backend.plannerModelSetting
    ? backend.plannerModelSetting
    : backend.modelSetting;
  const defaultModel = isPlanner && backend.plannerDefaultModel
    ? backend.plannerDefaultModel
    : backend.defaultModel;
  const model = modelSetting
    ? (getSetting(modelSetting, defaultModel) || defaultModel)
    : defaultModel;
  const effortSetting = isPlanner && backend.plannerEffortSetting
    ? backend.plannerEffortSetting
    : backend.effortSetting;
  const defaultEffort = backend.defaultEffort || 'medium';
  const effort = effortSetting
    ? (getSetting(effortSetting, defaultEffort) || defaultEffort)
    : defaultEffort;
  return {
    backend: backend.id,
    label: backend.label,
    execution: backend.execution,
    model,
    effort,
  };
}

function checkoutForTask(task) {
  const backend = getBackend(chooseBackendId(task));
  if (!backend) throw new Error(`unknown worker backend: ${chooseBackendId(task)}`);
  const slot = backend.pool.checkout(task.id);
  if (!slot) return null;
  db.prepare('UPDATE tasks SET worker_backend = ? WHERE id = ?')
    .run(backend.id, task.id);
  task.worker_backend = backend.id;
  return { backend, slot };
}

function checkoutForLiveSession(backendId, liveSessionId) {
  const backend = resolveBackend(backendId);
  if (!backend) {
    throw new Error(`unknown worker backend: ${backendId}`);
  }
  const slot = backend.pool.checkoutForLiveSession(liveSessionId);
  if (!slot) return null;
  return { backend, slot };
}

function checkinForTask(taskId, raw = null) {
  const task = db.prepare('SELECT id, mode, worker_backend FROM tasks WHERE id = ?').get(taskId);
  if (!task) return null;
  const backend = backendForExistingTask(task);
  if (!backend) return null;
  const slot = backend.pool.getByTaskId(taskId);
  if (!slot) return null;
  backend.pool.checkin(slot.id, raw);
  return { backend, slot };
}

function checkinForLiveSession(backendId, liveSessionId, raw = null) {
  const backend = resolveBackend(backendId);
  if (!backend) return null;
  const slot = backend.pool.getByLiveSessionId(liveSessionId);
  if (!slot) return null;
  backend.pool.checkinForLiveSession(liveSessionId, raw);
  return { backend, slot: backend.pool.getById(slot.id) };
}

function rotateForTask(taskId, raw) {
  const task = db.prepare('SELECT id, mode, worker_backend FROM tasks WHERE id = ?').get(taskId);
  if (!task) return null;
  const backend = backendForExistingTask(task);
  if (!backend) return null;
  const slot = backend.pool.getByTaskId(taskId);
  if (!slot) return null;
  const ok = backend.pool.rotateSlot(slot.id, raw);
  return { backend, slot, ok };
}

function rotateForLiveSession(backendId, liveSessionId, raw) {
  const backend = resolveBackend(backendId);
  if (!backend) return null;
  const slot = backend.pool.getByLiveSessionId(liveSessionId);
  if (!slot) return null;
  const ok = backend.pool.rotateSlot(slot.id, raw);
  return { backend, slot, ok };
}

function authFilesForTask(task) {
  const backend = backendForExistingTask(task);
  if (!backend) throw new Error(`unknown worker backend: ${chooseBackendId(task)}`);
  const slot = backend.pool.getByTaskId(task.id);
  if (!slot) throw new Error(`no ${backend.id} credential slot checked out for this task`);
  const files = backend.authFiles(slot);
  if (files.some((f) => !f.content)) {
    throw new Error(`${backend.id} credential slot has no auth content`);
  }
  return {
    backend: backend.id,
    files,
  };
}

function authFilesForLiveSession(backendId, liveSessionId) {
  const backend = resolveBackend(backendId);
  if (!backend) throw new Error(`unknown worker backend: ${backendId}`);
  const slot = backend.pool.getByLiveSessionId(liveSessionId);
  if (!slot) throw new Error(`no ${backend.id} credential slot checked out for this live session`);
  const files = backend.authFiles(slot);
  if (files.some((f) => !f.content)) {
    throw new Error(`${backend.id} credential slot has no auth content`);
  }
  return {
    backend: backend.id,
    files,
  };
}

function countIdle(backendId) {
  const backend = getBackend(backendId);
  return backend ? backend.pool.countIdle() : 0;
}

function releaseStuckTask(taskId) {
  for (const backend of Object.values(BACKENDS)) {
    const slot = backend.pool.getByTaskId(taskId);
    if (slot) backend.pool.checkin(slot.id, null);
  }
}

module.exports = {
  getBackend,
  listBackends,
  chooseBackendId,
  backendForExistingTask,
  runtimeForTask,
  checkoutForTask,
  checkinForTask,
  checkinForLiveSession,
  rotateForTask,
  rotateForLiveSession,
  authFilesForTask,
  authFilesForLiveSession,
  checkoutForLiveSession,
  countIdle,
  releaseStuckTask,
};
