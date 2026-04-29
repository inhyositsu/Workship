/**
 * Worker runtime adapter for Proxmox/LXC backend (`server/pve.js`).
 *
 * All worker runtime exec calls here are argv-array based.
 * `readFile` is implemented via `exec(['cat', path])`.
 */

const pve = require('../pve');

const CAPABILITIES = Object.freeze({
  supportsTask: true,
  supportsLiveAgent: true,
  supportsMainAgent: true,
  supportsCredentialEnrollment: false,
  supportsPty: true,
  supportsRootfsWrite: true,
  supportsMounts: true,
  supportsExec: true,
});

async function spawnTask(task) {
  return pve.spawn(task);
}

async function spawnLiveAgent(spec) {
  return pve.spawnLiveAgent(spec);
}

async function spawnMainAgent(spec) {
  if (typeof pve.spawnMainAgent === 'function') {
    return pve.spawnMainAgent(spec);
  }
  return pve.spawnLiveAgent({ ...spec, exactSessionName: true });
}

async function spawnCredentialEnrollment() {
  throw new Error('pve runtime does not support credential enrollment');
}

function assertArgvArray(methodName, argv) {
  if (!Array.isArray(argv)) {
    throw new TypeError(`${methodName} expects argv array`);
  }
}

async function exec(runtimeId, argv, _opts = {}) {
  assertArgvArray('exec', argv);
  return pve.pct('exec', String(runtimeId), '--', ...argv);
}

async function readFile(runtimeId, filePath, opts) {
  return exec(runtimeId, ['cat', filePath], opts);
}

function normalizeAttachPtySpec(spec = {}) {
  const kind = spec.kind === 'live' ? 'live' : 'task';
  const defaults = kind === 'live'
    ? { cols: 80, rows: 24, resizePolicy: 'client', sessionName: 'live' }
    : { cols: 160, rows: 40, resizePolicy: 'fixed', sessionName: 'task' };
  const sessionName = String(spec.sessionName || defaults.sessionName).trim() || defaults.sessionName;
  const cols = Number.isFinite(spec.cols) ? Math.max(1, spec.cols | 0) : defaults.cols;
  const rows = Number.isFinite(spec.rows) ? Math.max(1, spec.rows | 0) : defaults.rows;
  const resizePolicy = spec.resizePolicy === 'client'
    ? 'client'
    : defaults.resizePolicy;
  const user = spec.user || 'worker';
  return { kind, sessionName, cols, rows, resizePolicy, user };
}

function buildAttachPtyArgs(runtimeId, spec = {}) {
  const host = pve.pveHost();
  if (!host) {
    throw new Error('pve_host not configured');
  }
  const normalized = normalizeAttachPtySpec(spec);
  const argv = [
    ...pve.SSH_OPTS,
    '-tt',
    host,
    'pct', 'exec', String(runtimeId), '--',
  ];
  if (normalized.user === 'worker') {
    argv.push('sudo', '-u', 'worker');
  }
  argv.push('tmux', 'attach-session', '-t', normalized.sessionName);
  return {
    argv,
    ptyOpts: {
      name: 'xterm-256color',
      cols: normalized.cols,
      rows: normalized.rows,
      cwd: process.env.HOME || '/tmp',
      env: process.env,
    },
    normalized,
  };
}

async function attachPty(runtimeId, spec) {
  const { argv, ptyOpts } = buildAttachPtyArgs(runtimeId, spec);
  const nodePty = require('node-pty');
  return nodePty.spawn('ssh', argv, ptyOpts);
}

async function start(runtimeId) {
  return pve.start(runtimeId);
}

async function stop(runtimeId) {
  return pve.stop(runtimeId);
}

async function destroy(runtimeId) {
  return pve.destroy(runtimeId);
}

async function isRunning(runtimeId) {
  return pve.isRunning(runtimeId);
}

async function recoverStuckRuntime(runtimeId) {
  const target = String(runtimeId ?? '');
  const normalized = target.startsWith('template:') ? target.slice('template:'.length) : target;
  const hasTemplateMarker = target.startsWith('template:');
  try {
    await pve.pct('unlock', String(normalized));
  } catch (err) {
    console.error(`[runtime:pve] recover unlock failed for ${normalized}:`, err.message);
  }
  if (hasTemplateMarker) return;
  await pve.pct('destroy', String(normalized), '--purge', '1');
}

function supportsLiveAgent() {
  return true;
}

module.exports = {
  id: 'pve',
  label: 'Proxmox VE',
  capabilities: CAPABILITIES,
  spawnTask,
  spawnLiveAgent,
  spawnMainAgent,
  spawnCredentialEnrollment,
  exec,
  attachPty,
  readFile,
  start,
  stop,
  destroy,
  isRunning,
  recoverStuckRuntime,
  supportsLiveAgent,
  buildAttachPtyArgs,
  normalizeAttachPtySpec,
};
