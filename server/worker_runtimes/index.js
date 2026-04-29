/**
 * Worker runtime facade.
 *
 * Phase 1 keeps the registry intentionally small:
 * - PVE adapter is the production default runtime.
 * - selectedRuntime() / getRuntime() provide explicit runtime lookup.
 * - Task APIs use returned runtime IDs (legacy) directly.
 *
 * Future runtimes (Docker, cloud VM, etc.) can be added by extending
 * RUNTIME_REGISTRY with the same contract.
 */

/** @typedef {Object} WorkerRuntime */

const { getSetting } = require('../settings');
const pveRuntime = require('./pve');
const dockerRuntime = require('./docker');

const DEFAULT_RUNTIME_ID = 'pve';

/** @type {{ [id: string]: WorkerRuntime }} */
const RUNTIME_REGISTRY = {
  pve: pveRuntime,
  docker: dockerRuntime,
};

function normalizeId(raw) {
  return String(raw ?? '').trim();
}

function normalizeCapabilities(runtime) {
  const caps = runtime?.capabilities;
  const resolved = typeof caps === 'function' ? caps() : caps;
  return {
    supportsTask: Boolean(resolved?.supportsTask),
    supportsLiveAgent: Boolean(resolved?.supportsLiveAgent),
    supportsMainAgent: Boolean(resolved?.supportsMainAgent),
    supportsImplementer: Boolean(resolved?.supportsImplementer),
    supportsCredentialEnrollment: Boolean(resolved?.supportsCredentialEnrollment),
    supportsPty: Boolean(resolved?.supportsPty),
    supportsRootfsWrite: Boolean(resolved?.supportsRootfsWrite),
    supportsMounts: Boolean(resolved?.supportsMounts),
    supportsExec: Boolean(resolved?.supportsExec),
  };
}

function parseRuntimeRef(runtimeId) {
  const normalized = normalizeId(runtimeId);
  if (!normalized) {
    return {
      runtime: getRuntime(DEFAULT_RUNTIME_ID),
      runtimeInstanceId: normalized,
    };
  }

  const firstColon = normalized.indexOf(':');
  if (firstColon > 0) {
    const runtimePrefix = normalized.slice(0, firstColon);
    if (runtimePrefix === 'template') {
      return {
        runtime: getRuntime(DEFAULT_RUNTIME_ID),
        runtimeInstanceId: normalized,
      };
    }

    return {
      runtime: getRuntime(runtimePrefix),
      runtimeInstanceId: normalized.slice(firstColon + 1),
    };
  }

  return {
    runtime: getRuntime(DEFAULT_RUNTIME_ID),
    runtimeInstanceId: normalized,
  };
}

function selectedRuntime() {
  const runtimeId = normalizeId(getSetting('worker_runtime', DEFAULT_RUNTIME_ID) || DEFAULT_RUNTIME_ID);
  return getRuntime(runtimeId || DEFAULT_RUNTIME_ID);
}

function selectedRuntimeId() {
  return normalizeId(getSetting('worker_runtime', DEFAULT_RUNTIME_ID) || DEFAULT_RUNTIME_ID) || DEFAULT_RUNTIME_ID;
}

function getRuntime(id = DEFAULT_RUNTIME_ID) {
  const runtimeId = normalizeId(id);
  const runtime = RUNTIME_REGISTRY[runtimeId];
  if (!runtime) {
    throw new Error(`unknown worker runtime: ${runtimeId}`);
  }
  return runtime;
}

function capabilities(id = selectedRuntimeId()) {
  return normalizeCapabilities(getRuntime(id));
}

function listRuntimes() {
  const selectedId = selectedRuntimeId();
  return Object.values(RUNTIME_REGISTRY)
    .map((runtime) => ({
      id: runtime.id || DEFAULT_RUNTIME_ID,
      label: runtime.label || runtime.id || DEFAULT_RUNTIME_ID,
      capabilities: normalizeCapabilities(runtime),
      selected: (runtime.id || DEFAULT_RUNTIME_ID) === selectedId,
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

function assertCapability(runtime, capability, action) {
  const runtimeId = runtime?.id || DEFAULT_RUNTIME_ID;
  if (!capabilities(runtimeId)[capability]) {
    throw new Error(`selected worker runtime "${runtimeId}" does not support ${action}`);
  }
}

async function spawnTask(task) {
  const runtime = selectedRuntime();
  assertCapability(runtime, 'supportsTask', 'task spawning');
  return await runtime.spawnTask(task);
}

async function spawnLiveAgent(spec) {
  const runtime = selectedRuntime();
  assertCapability(runtime, 'supportsLiveAgent', 'live agents');
  return runtime.spawnLiveAgent(spec);
}

async function spawnMainAgent(spec) {
  const runtime = selectedRuntime();
  assertCapability(runtime, 'supportsMainAgent', 'main agent sessions');
  if (typeof runtime.spawnMainAgent !== 'function') {
    throw new Error(`selected worker runtime "${runtime.id || DEFAULT_RUNTIME_ID}" does not implement main agent sessions`);
  }
  return runtime.spawnMainAgent(spec);
}

async function spawnCredentialEnrollment(spec) {
  const runtime = selectedRuntime();
  assertCapability(runtime, 'supportsCredentialEnrollment', 'credential enrollment');
  if (typeof runtime.spawnCredentialEnrollment !== 'function') {
    throw new Error(`selected worker runtime "${runtime.id || DEFAULT_RUNTIME_ID}" does not implement credential enrollment`);
  }
  return runtime.spawnCredentialEnrollment(spec);
}

function normalizeExecArgs(argv, methodName) {
  if (!Array.isArray(argv)) {
    throw new TypeError(`${methodName} expects argv array`);
  }
}

async function exec(runtimeInstanceId, argv, opts) {
  normalizeExecArgs(argv, 'exec');
  const { runtime, runtimeInstanceId: actualRuntimeInstanceId } = parseRuntimeRef(runtimeInstanceId);
  assertCapability(runtime, 'supportsExec', `exec (${actualRuntimeInstanceId})`);
  return runtime.exec(actualRuntimeInstanceId, argv, opts);
}

async function attachPty(runtimeInstanceId, spec) {
  const { runtime, runtimeInstanceId: actualRuntimeInstanceId } = parseRuntimeRef(runtimeInstanceId);
  assertCapability(runtime, 'supportsPty', `PTY attachment (${actualRuntimeInstanceId})`);
  return runtime.attachPty(actualRuntimeInstanceId, spec);
}

async function readFile(runtimeInstanceId, filePath, opts) {
  const { runtime, runtimeInstanceId: actualRuntimeInstanceId } = parseRuntimeRef(runtimeInstanceId);
  return runtime.readFile(actualRuntimeInstanceId, filePath, opts);
}

async function stop(runtimeInstanceId) {
  const { runtime, runtimeInstanceId: actualRuntimeInstanceId } = parseRuntimeRef(runtimeInstanceId);
  return runtime.stop(actualRuntimeInstanceId);
}

async function start(runtimeInstanceId) {
  const { runtime, runtimeInstanceId: actualRuntimeInstanceId } = parseRuntimeRef(runtimeInstanceId);
  return runtime.start(actualRuntimeInstanceId);
}

async function destroy(runtimeInstanceId) {
  const { runtime, runtimeInstanceId: actualRuntimeInstanceId } = parseRuntimeRef(runtimeInstanceId);
  return runtime.destroy(actualRuntimeInstanceId);
}

async function listCredentialEnrollmentRuntimes() {
  const runtimes = [];
  for (const runtime of Object.values(RUNTIME_REGISTRY)) {
    if (typeof runtime.listCredentialEnrollmentRuntimes !== 'function') continue;
    const rows = await runtime.listCredentialEnrollmentRuntimes();
    if (Array.isArray(rows)) runtimes.push(...rows);
  }
  return runtimes;
}

function supportsLiveAgent(id = selectedRuntimeId()) {
  return capabilities(id).supportsLiveAgent;
}

function supportsMainAgent(id = selectedRuntimeId()) {
  return capabilities(id).supportsMainAgent;
}

async function isRunning(runtimeInstanceId) {
  const { runtime, runtimeInstanceId: actualRuntimeInstanceId } = parseRuntimeRef(runtimeInstanceId);
  return runtime.isRunning(actualRuntimeInstanceId);
}

async function recoverStuckRuntime(runtimeInstanceId, opts = {}) {
  const { runtime, runtimeInstanceId: actualRuntimeInstanceId } = parseRuntimeRef(runtimeInstanceId);
  return runtime.recoverStuckRuntime(actualRuntimeInstanceId, opts);
}

module.exports = {
  selectedRuntime,
  getRuntime,
  spawnTask,
  spawnLiveAgent,
  spawnMainAgent,
  spawnCredentialEnrollment,
  exec,
  attachPty,
  readFile,
  stop,
  start,
  destroy,
  listCredentialEnrollmentRuntimes,
  isRunning,
  recoverStuckRuntime,
  listRuntimes,
  capabilities,
  selectedRuntimeId,
  supportsLiveAgent,
  supportsMainAgent,
};
