/**
 * Worker runtime adapter for local Docker manual / implementer tasks.
 *
 * The contract is intentionally narrow:
 * - manual / implement / plan tasks
 * - worker bootstrap runs inside the container and enters manual-ready
 * - PTY attach goes through `docker exec -it -u worker ... tmux attach-session`
 */

const { execFile } = require('node:child_process');
const EventEmitter = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { db } = require('../db');
const { getSetting } = require('../settings');
const { enrollmentTmuxSessionName } = require('../credential_enrollment/tmux');

const pExecFile = promisify(execFile);
const DEFAULT_IMAGE = 'workship-worker:manual';
const CONTAINER_PREFIX = 'workship-task-';
const RUNTIME_PREFIX = 'docker:';
const CLAUDE_PACKAGE_NAME = '@anthropic-ai/claude-code';
const CLAUDE_PACKAGE_ROOT_ENV = 'WORKSHIP_CLAUDE_PACKAGE_ROOT';
const CLAUDE_PACKAGE_ROOT_SETTING = 'worker_claude_package_root';
const CLAUDE_KNOWN_PACKAGE_ROOTS = [
  '/opt/codex-global/lib/node_modules/@anthropic-ai/claude-code',
  '/usr/lib/node_modules/@anthropic-ai/claude-code',
  '/usr/local/lib/node_modules/@anthropic-ai/claude-code',
];

const CAPABILITIES = Object.freeze({
  supportsTask: true,
  supportsLiveAgent: false,
  supportsMainAgent: true,
  supportsImplementer: true,
  supportsCredentialEnrollment: true,
  supportsPty: true,
  supportsRootfsWrite: false,
  supportsMounts: true,
  supportsExec: true,
});

function normalizeArgv(argv) {
  if (!Array.isArray(argv)) {
    throw new TypeError('exec expects argv array');
  }
}

function containerNameForTask(task) {
  return `${CONTAINER_PREFIX}${String(task?.id || '').slice(0, 8)}`;
}

function containerNameForEnrollment(sessionId) {
  return `workship-enroll-${String(sessionId || '').slice(0, 8)}`;
}

function containerNameForMainAgent(sessionId) {
  return `workship-main-${String(sessionId || '').slice(0, 8)}`;
}

function taskEnv(task) {
  const baseUrl = getSetting('workship_base_url', 'http://127.0.0.1:3000');
  return [
    ['WORKSHIP_URL', baseUrl],
    ['TASK_ID', String(task?.id || '')],
    ['TASK_TOKEN', String(task?.token || '')],
  ];
}

function mainAgentEnv(spec = {}) {
  const baseUrl = getSetting('workship_base_url', 'http://127.0.0.1:3000');
  const rawEnv = spec.env && typeof spec.env === 'object' && !Array.isArray(spec.env)
    ? spec.env
    : {};
  const env = {
    WORKSHIP_URL: baseUrl,
    WORKSHIP_MAIN_AGENT_ID: String(rawEnv.WORKSHIP_MAIN_AGENT_ID || spec.id || ''),
    WORKSHIP_OPERATOR_TOKEN: '',
  };
  if (rawEnv.WORKSHIP_URL) {
    env.WORKSHIP_URL = String(rawEnv.WORKSHIP_URL);
  }
  if (rawEnv.WORKSHIP_OPERATOR_TOKEN !== undefined) {
    env.WORKSHIP_OPERATOR_TOKEN = String(rawEnv.WORKSHIP_OPERATOR_TOKEN);
  }
  return env;
}

function normalizeProjectedFile(file) {
  const rawPath = String(file?.path || '').trim();
  if (!rawPath) {
    throw new Error('spawnMainAgent authFiles entries require path');
  }
  if (!path.posix.isAbsolute(rawPath)) {
    throw new Error(`spawnMainAgent authFiles path must be absolute: ${rawPath}`);
  }
  const rawMode = file?.mode;
  const mode = Number.isFinite(rawMode)
    ? rawMode
    : Number.parseInt(String(rawMode || '600'), 8);
  return {
    path: rawPath,
    content: String(file?.content ?? ''),
    mode: Number.isFinite(mode) ? mode : 0o600,
  };
}

async function projectAuthFiles(containerName, authFiles = []) {
  if (!authFiles.length) return;
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `${containerName}-auth-`));
  try {
    for (let i = 0; i < authFiles.length; i += 1) {
      const file = normalizeProjectedFile(authFiles[i]);
      const tempFile = path.join(tempDir, `auth-${i}`);
      fs.writeFileSync(tempFile, file.content, { mode: file.mode });
      const targetDir = path.posix.dirname(file.path);
      await docker(['exec', '-u', 'root', containerName, 'mkdir', '-p', targetDir]);
      if (targetDir.startsWith('/home/worker/')) {
        await docker(['exec', '-u', 'root', containerName, 'chown', 'worker:worker', targetDir]);
      }
      await docker(['cp', tempFile, `${containerName}:${file.path}`], { maxBuffer: 8 * 1024 * 1024 });
      await docker(['exec', '-u', 'root', containerName, 'chown', 'worker:worker', file.path]);
      await docker(['exec', '-u', 'root', containerName, 'chmod', file.mode.toString(8), file.path]);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function normalizeMainAgentCommand(backendCommand) {
  if (backendCommand == null || backendCommand === '') {
    return ['/bin/bash', '-l'];
  }
  if (typeof backendCommand === 'string') {
    return ['/bin/bash', '-lc', backendCommand];
  }
  if (Array.isArray(backendCommand) && backendCommand.length > 0) {
    return backendCommand.map((part) => String(part));
  }
  throw new Error('spawnMainAgent requires backendCommand to be a string or array');
}

function hostPathExists(hostPath) {
  try {
    return fs.existsSync(hostPath);
  } catch {
    return false;
  }
}

function normalizeConfiguredPath(rawPath) {
  return String(rawPath || '').trim().replace(/\/+$/, '');
}

function normalizeSettingValue(rawValue) {
  return String(rawValue || '').trim();
}

function addBindMount(args, src, dst) {
  args.push('--mount', `type=bind,src=${src},dst=${dst},readonly`);
}

function resolveWorkerImage() {
  return normalizeSettingValue(
    process.env.WORKSHIP_DOCKER_WORKER_IMAGE
    || getSetting('docker_worker_image', DEFAULT_IMAGE)
    || DEFAULT_IMAGE,
  ) || DEFAULT_IMAGE;
}

function resolveDockerNetwork() {
  return normalizeSettingValue(
    process.env.WORKSHIP_DOCKER_NETWORK
    || getSetting('docker_network', '')
    || '',
  );
}

function appendDockerNetwork(args) {
  const network = resolveDockerNetwork();
  if (network) {
    args.push('--network', network);
  }
}

async function discoverNpmGlobalRoot() {
  try {
    const { stdout } = await pExecFile('npm', ['root', '-g'], {
      timeout: 15_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return normalizeConfiguredPath(stdout);
  } catch {
    return '';
  }
}

async function resolvePackageRoot({
  packageLabel,
  packageName,
  entrypointRelPath,
  envVar,
  settingKey,
  knownPackageRoots,
}) {
  const checked = [];
  const seen = new Set();

  const envOverride = normalizeConfiguredPath(process.env[envVar]);
  if (envOverride) {
    const entrypointPath = path.join(envOverride, entrypointRelPath);
    checked.push(`env ${envVar}: ${envOverride}`);
    if (hostPathExists(envOverride) && hostPathExists(entrypointPath)) {
      return envOverride;
    }
    throw new Error(
      [
        `docker runtime requires host ${packageLabel} CLI package for implementer tasks`,
        `checked package roots: ${checked.join('; ')}`,
        `expected a package root containing ${entrypointRelPath}`,
      ].join('; ')
    );
  }

  const settingOverride = normalizeConfiguredPath(getSetting(settingKey, ''));
  if (settingOverride) {
    const entrypointPath = path.join(settingOverride, entrypointRelPath);
    checked.push(`setting ${settingKey}: ${settingOverride}`);
    if (hostPathExists(settingOverride) && hostPathExists(entrypointPath)) {
      return settingOverride;
    }
    throw new Error(
      [
        `docker runtime requires host ${packageLabel} CLI package for implementer tasks`,
        `checked package roots: ${checked.join('; ')}`,
        `expected a package root containing ${entrypointRelPath}`,
      ].join('; ')
    );
  }

  const npmGlobalRoot = await discoverNpmGlobalRoot();
  const candidates = [];
  if (npmGlobalRoot) {
    candidates.push({
      source: 'npm root -g',
      root: path.join(npmGlobalRoot, packageName),
    });
  }
  for (const root of knownPackageRoots) {
    candidates.push({
      source: 'known install root',
      root,
    });
  }

  for (const candidate of candidates) {
    const packageRoot = normalizeConfiguredPath(candidate.root);
    if (!packageRoot || seen.has(packageRoot)) continue;
    seen.add(packageRoot);
    const entrypointPath = path.join(packageRoot, entrypointRelPath);
    const packageExists = hostPathExists(packageRoot);
    const entrypointExists = hostPathExists(entrypointPath);
    checked.push(`${candidate.source}: ${packageRoot}${packageExists && entrypointExists ? ' (ok)' : ''}`);
    if (packageExists && entrypointExists) {
      return packageRoot;
    }
  }

  throw new Error(
    [
      `docker runtime requires host ${packageLabel} CLI package for implementer tasks`,
      `checked package roots: ${checked.join('; ') || '<none>'}`,
      `expected a package root containing ${entrypointRelPath}`,
    ].join('; ')
  );
}

async function resolveClaudePackageRoot() {
  return resolvePackageRoot({
    packageLabel: 'claude code',
    packageName: CLAUDE_PACKAGE_NAME,
    entrypointRelPath: path.join('bin', 'claude.exe'),
    envVar: CLAUDE_PACKAGE_ROOT_ENV,
    settingKey: CLAUDE_PACKAGE_ROOT_SETTING,
    knownPackageRoots: CLAUDE_KNOWN_PACKAGE_ROOTS,
  });
}

async function addAgentCliMounts(args, task) {
  const backend = String(task?.worker_backend || '').trim().toLowerCase();

  if (backend.startsWith('codex')) {
    // Codex is installed inside the worker image. Do not mount or execute
    // a host Mac Codex package; the container must run its own Linux CLI.
    return;
  }

  if (backend === 'claude') {
    const packageRoot = await resolveClaudePackageRoot();
    addBindMount(args, packageRoot, packageRoot);
    addBindMount(args, path.join(packageRoot, 'bin', 'claude.exe'), '/usr/bin/claude');
    return;
  }

  if (backend === '' && String(task?.mode || '') === 'manual') {
    return;
  }

  if (backend === '') {
    throw new Error('docker runtime requires worker_backend to spawn implementer tasks');
  }

  throw new Error(`docker runtime does not support worker_backend=${backend}`);
}

function parseJsonArray(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function mountArgsForTask(task) {
  const mounts = parseJsonArray(task?.mounts_json);
  const args = [];
  for (const item of mounts) {
    const name = typeof item === 'string' ? item : item && item.name;
    if (!name) continue;
    const asset = db.prepare('SELECT host_path FROM assets WHERE name = ?').get(name);
    if (!asset || !asset.host_path) continue;
    args.push(
      '--mount',
      `type=bind,src=${asset.host_path},dst=/home/worker/Dev/${name},readonly`,
    );
  }
  return args;
}

async function docker(args, opts = {}) {
  const { stdout } = await pExecFile('docker', args, {
    timeout: opts.timeoutMs || 60_000,
    maxBuffer: opts.maxBuffer || 32 * 1024 * 1024,
  });
  return String(stdout || '').trim();
}

function isDockerNameConflict(err) {
  const message = String(err?.message || err || '');
  return /container name .* is already in use/i.test(message)
    || /Conflict\. The container name/i.test(message);
}

async function dockerRunWithNameRetry(args, containerName, opts = {}) {
  try {
    return await docker(args, opts);
  } catch (err) {
    if (!containerName || !isDockerNameConflict(err)) throw err;
    await docker(['rm', '-f', containerName]).catch(() => {});
    return docker(args, opts);
  }
}

async function spawnTask(task) {
  const mode = String(task?.mode || 'implement');
  if (!['manual', 'implement', 'plan'].includes(mode)) {
    throw new Error(`docker runtime does not support mode=${mode}`);
  }

  const containerName = containerNameForTask(task);
  await docker(['rm', '-f', containerName]).catch(() => {});

  const [workshipUrl, taskId, taskToken] = taskEnv(task).map((pair) => pair[1]);
  const cliMountArgs = [];
  const networkArgs = [];
  await addAgentCliMounts(cliMountArgs, task);
  appendDockerNetwork(networkArgs);
  const args = [
    'run',
    '--detach',
    '--name', containerName,
    '--hostname', containerName,
    '--label', `workship.task_id=${task.id}`,
    '--label', 'workship.runtime=docker',
    '--user', 'root',
    '--add-host', 'host.docker.internal:host-gateway',
    ...networkArgs,
    '--env', `WORKSHIP_URL=${workshipUrl}`,
    '--env', `TASK_ID=${taskId}`,
    '--env', `TASK_TOKEN=${taskToken}`,
    '--env', 'HOME=/home/worker',
    '--env', 'WORKSPACE=/home/worker/Dev',
    ...cliMountArgs,
    ...mountArgsForTask(task),
    resolveWorkerImage(),
  ];

  await dockerRunWithNameRetry(args, containerName, { maxBuffer: 8 * 1024 * 1024 });
  return `${RUNTIME_PREFIX}${containerName}`;
}

async function spawnMainAgent(spec = {}) {
  const id = String(spec.id || '').trim();
  if (!id) {
    throw new Error('spawnMainAgent requires id');
  }

  const containerName = containerNameForMainAgent(id);
  const authFiles = Array.isArray(spec.authFiles) ? spec.authFiles : [];
  const backendCommand = normalizeMainAgentCommand(spec.backendCommand);
  const env = mainAgentEnv({ ...spec, id });
  const networkArgs = [];
  appendDockerNetwork(networkArgs);
  const startupScript = [
    'set -euo pipefail',
    'install -d -o worker -g worker /home/worker /home/worker/.tmux /home/worker/.local/bin /home/worker/Dev',
    'exec sleep infinity',
  ].join('; ');

  await docker(['rm', '-f', containerName]).catch(() => {});

  const args = [
    'run',
    '--detach',
    '--name', containerName,
    '--hostname', containerName,
    '--label', `workship.main_agent_id=${id}`,
    '--label', 'workship.runtime=docker',
    '--user', 'root',
    '--entrypoint', 'bash',
    ...networkArgs,
    '--env', `WORKSHIP_URL=${env.WORKSHIP_URL}`,
    '--env', `WORKSHIP_MAIN_AGENT_ID=${env.WORKSHIP_MAIN_AGENT_ID}`,
    '--env', `WORKSHIP_OPERATOR_TOKEN=${env.WORKSHIP_OPERATOR_TOKEN}`,
    '--env', 'HOME=/home/worker',
    '--env', 'WORKSPACE=/home/worker/Dev',
    resolveWorkerImage(),
    '-lc',
    startupScript,
  ];

  try {
    await dockerRunWithNameRetry(args, containerName, { maxBuffer: 8 * 1024 * 1024 });
    await docker(['exec', '-u', 'root', containerName, 'install', '-d', '-o', 'worker', '-g', 'worker', '/home/worker', '/home/worker/.tmux', '/home/worker/.local/bin', '/home/worker/Dev']);
    await projectAuthFiles(containerName, authFiles);
    await docker([
      'exec',
      '-u',
      'worker',
      containerName,
      'tmux',
      'new-session',
      '-d',
      '-s',
      String(spec.sessionName || id).trim() || id,
      ...backendCommand,
    ], { maxBuffer: 8 * 1024 * 1024 });
    return `${RUNTIME_PREFIX}${containerName}`;
  } catch (err) {
    await docker(['rm', '-f', containerName]).catch(() => {});
    throw err;
  }
}

function normalizeEnrollmentSpec(spec = {}) {
  return {
    sessionId: String(spec.sessionId || '').trim(),
    providerId: String(spec.providerId || '').trim().toLowerCase(),
    authPath: String(spec.authPath || '').trim(),
    loginHint: String(spec.loginHint || '').trim(),
  };
}

async function spawnCredentialEnrollment(spec = {}) {
  const normalized = normalizeEnrollmentSpec(spec);
  if (!normalized.sessionId) {
    throw new Error('spawnCredentialEnrollment requires sessionId');
  }
  if (!normalized.providerId) {
    throw new Error('spawnCredentialEnrollment requires providerId');
  }
  if (!['codex', 'claude'].includes(normalized.providerId)) {
    throw new Error(`docker runtime does not support credential enrollment provider=${normalized.providerId}`);
  }

  const containerName = containerNameForEnrollment(normalized.sessionId);
  await docker(['rm', '-f', containerName]).catch(() => {});

  const tmuxSessionName = enrollmentTmuxSessionName(normalized.sessionId);
  const tmuxCommand = {
    codex: 'codex login --device-auth',
    claude: 'claude',
  }[normalized.providerId] || '/bin/bash -l';
  const startupScript = [
    'set -euo pipefail',
    'install -d -o worker -g worker /home/worker /home/worker/.tmux /home/worker/.local/bin /home/worker/Dev',
    `su - worker -c 'tmux new-session -d -s ${tmuxSessionName} /bin/bash -lc ${JSON.stringify(tmuxCommand)}'`,
    ...(normalized.providerId === 'claude'
      ? [
        'sleep 2',
        `su - worker -c 'tmux send-keys -t ${tmuxSessionName} Enter'`,
        'sleep 2',
        `su - worker -c 'tmux send-keys -t ${tmuxSessionName} Enter'`,
      ]
      : []),
    'exec sleep infinity',
  ].join('; ');
  const command = [
    '-lc',
    startupScript,
  ];
  const networkArgs = [];
  appendDockerNetwork(networkArgs);

  const args = [
    'run',
    '--detach',
    '--name', containerName,
    '--hostname', containerName,
    '--label', `workship.credential_enrollment_id=${normalized.sessionId}`,
    '--label', 'workship.runtime=docker',
    '--user', 'root',
    '--entrypoint', 'bash',
    '--add-host', 'host.docker.internal:host-gateway',
    ...networkArgs,
    '--env', 'HOME=/home/worker',
    '--env', 'WORKSPACE=/home/worker/Dev',
    resolveWorkerImage(),
    ...command,
  ];

  await dockerRunWithNameRetry(args, containerName, { maxBuffer: 8 * 1024 * 1024 });
  return `${RUNTIME_PREFIX}${containerName}`;
}

async function exec(runtimeId, argv, _opts = {}) {
  normalizeArgv(argv);
  return docker(['exec', '-u', 'worker', String(runtimeId), ...argv]);
}

async function readFile(runtimeId, filePath, opts) {
  return exec(runtimeId, ['cat', String(filePath)], opts);
}

function normalizeAttachSpec(spec = {}) {
  return {
    cols: Number.isFinite(spec.cols) ? Math.max(1, spec.cols | 0) : 160,
    rows: Number.isFinite(spec.rows) ? Math.max(1, spec.rows | 0) : 40,
    sessionName: String(spec.sessionName || 'task').trim() || 'task',
  };
}

async function attachPty(runtimeId, spec = {}) {
  const { cols, rows, sessionName } = normalizeAttachSpec(spec);
  const nodePty = require('node-pty');
  try {
    return nodePty.spawn('docker', [
      'exec',
      '-it',
      '-u',
      'worker',
      String(runtimeId),
      'tmux',
      'attach-session',
      '-t',
      sessionName,
    ], {
      name: 'xterm-256color',
      cols,
      rows,
      cwd: process.env.HOME || '/tmp',
      env: process.env,
    });
  } catch (err) {
    console.warn(`[runtime:docker] node-pty attach failed for ${runtimeId}; falling back to tmux polling bridge: ${err.message}`);
    return createTmuxPollingBridge(runtimeId, sessionName, { cols, rows });
  }
}

function normalizeTerminalOutput(text) {
  return String(text || '').replace(/\r?\n/g, '\r\n');
}

function splitTerminalInput(value) {
  const input = Buffer.isBuffer(value) ? value.toString('utf8') : String(value || '');
  const items = [];
  let literal = '';

  function flushLiteral() {
    if (!literal) return;
    items.push({ type: 'literal', value: literal });
    literal = '';
  }

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const code = ch.charCodeAt(0);
    if (ch === '\r' || ch === '\n') {
      flushLiteral();
      items.push({ type: 'key', value: 'Enter' });
      if (ch === '\r' && input[i + 1] === '\n') i += 1;
      continue;
    }
    if (code === 0x03) {
      flushLiteral();
      items.push({ type: 'key', value: 'C-c' });
      continue;
    }
    if (code === 0x04) {
      flushLiteral();
      items.push({ type: 'key', value: 'C-d' });
      continue;
    }
    if (code === 0x7f || code === 0x08) {
      flushLiteral();
      items.push({ type: 'key', value: 'BSpace' });
      continue;
    }
    if (ch === '\t') {
      flushLiteral();
      items.push({ type: 'key', value: 'Tab' });
      continue;
    }
    if (ch === '\x1b' && input[i + 1] === '[' && input[i + 2]) {
      const mapped = {
        A: 'Up',
        B: 'Down',
        C: 'Right',
        D: 'Left',
        H: 'Home',
        F: 'End',
      }[input[i + 2]];
      if (mapped) {
        flushLiteral();
        items.push({ type: 'key', value: mapped });
        i += 2;
        continue;
      }
    }
    literal += ch;
  }
  flushLiteral();
  return items;
}

function createTmuxPollingBridge(runtimeId, sessionName, initialSize = {}) {
  const emitter = new EventEmitter();
  let closed = false;
  let lastFrame = null;
  let lastRenderedFrame = null;
  let polling = false;
  let consecutiveErrors = 0;
  let resizeInFlight = false;
  let pendingResize = null;

  function normalizeBridgeSize(cols, rows) {
    return {
      cols: Number.isFinite(cols) ? Math.max(2, cols | 0) : 160,
      rows: Number.isFinite(rows) ? Math.max(1, rows | 0) : 40,
    };
  }

  async function drainResizeQueue() {
    if (closed || resizeInFlight) return;
    resizeInFlight = true;
    try {
      while (!closed && pendingResize) {
        const size = pendingResize;
        pendingResize = null;
        try {
          await docker([
            'exec',
            '-u',
            'worker',
            String(runtimeId),
            'tmux',
            'resize-window',
            '-t',
            sessionName,
            '-x',
            String(size.cols),
            '-y',
            String(size.rows),
          ], { timeoutMs: 15_000 });
          lastFrame = null;
        } catch (err) {
          emitter.emit('data', `\r\n[tmux resize failed: ${err.message}]\r\n`);
        }
      }
    } finally {
      resizeInFlight = false;
      if (pendingResize && !closed) {
        setImmediate(drainResizeQueue);
      }
    }
  }

  function queueResize(cols, rows) {
    pendingResize = normalizeBridgeSize(cols, rows);
    return drainResizeQueue();
  }

  async function capture() {
    if (closed || polling) return;
    polling = true;
    try {
      const out = await docker([
        'exec',
        '-u',
        'worker',
        String(runtimeId),
        'tmux',
        'capture-pane',
        '-t',
        sessionName,
        '-p',
        '-S',
        '-200',
      ], { timeoutMs: 15_000 });
      consecutiveErrors = 0;
      if (out !== lastFrame) {
        lastFrame = out;
        lastRenderedFrame = `\x1b[2J\x1b[H${normalizeTerminalOutput(out)}`;
        emitter.emit('data', lastRenderedFrame);
      }
    } catch (err) {
      consecutiveErrors += 1;
      if (consecutiveErrors >= 3) {
        closed = true;
        emitter.emit('exit', { exitCode: 1, signal: null, error: err.message });
      }
    } finally {
      polling = false;
    }
  }

  async function sendInput(value) {
    const items = splitTerminalInput(value);
    for (const item of items) {
      if (closed) return;
      try {
        if (item.type === 'literal') {
          await docker([
            'exec',
            '-u',
            'worker',
            String(runtimeId),
            'tmux',
            'send-keys',
            '-t',
            sessionName,
            '-l',
            item.value,
          ], { timeoutMs: 15_000 });
        } else {
          await docker([
            'exec',
            '-u',
            'worker',
            String(runtimeId),
            'tmux',
            'send-keys',
            '-t',
            sessionName,
            item.value,
          ], { timeoutMs: 15_000 });
        }
      } catch (err) {
        emitter.emit('data', `\r\n[tmux input failed: ${err.message}]\r\n`);
      }
    }
    setTimeout(capture, 50);
  }

  const initial = normalizeBridgeSize(initialSize.cols, initialSize.rows);
  const timer = setInterval(capture, 1000);
  timer.unref();
  queueResize(initial.cols, initial.rows).finally(() => {
    setTimeout(capture, 0);
  });

  return {
    onData(fn) {
      emitter.on('data', fn);
      if (lastRenderedFrame !== null) {
        setImmediate(() => {
          if (!closed) fn(lastRenderedFrame);
        });
      }
    },
    onExit(fn) {
      emitter.on('exit', fn);
    },
    write(value) {
      sendInput(value).catch((err) => {
        emitter.emit('data', `\r\n[tmux input failed: ${err.message}]\r\n`);
      });
    },
    resize(cols, rows) {
      queueResize(cols, rows).finally(() => {
        setTimeout(capture, 50);
      });
    },
    kill() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      emitter.emit('exit', { exitCode: 0, signal: null });
    },
  };
}

async function start(runtimeId) {
  if (!runtimeId) return;
  await docker(['start', String(runtimeId)]).catch(() => {});
}

async function stop(runtimeId) {
  if (!runtimeId) return;
  await docker(['stop', '--time', '30', String(runtimeId)]).catch((err) => {
    const msg = String(err?.message || '').toLowerCase();
    if (msg.includes('no such object') || msg.includes('not found')) return;
    throw err;
  });
}

async function destroy(runtimeId) {
  if (!runtimeId) return;
  await docker(['rm', '-f', String(runtimeId)]).catch((err) => {
    const msg = String(err?.message || '').toLowerCase();
    if (msg.includes('no such object') || msg.includes('not found')) return;
    throw err;
  });
}

async function listCredentialEnrollmentRuntimes() {
  const out = await docker([
    'ps',
    '-a',
    '--filter',
    'label=workship.credential_enrollment_id',
    '--format',
    '{{.Names}}\t{{.Label "workship.credential_enrollment_id"}}',
  ]);
  if (!out) return [];
  return out.split(/\r?\n/)
    .map((line) => {
      const [name, sessionId] = line.split('\t');
      const normalizedName = String(name || '').trim();
      const normalizedSessionId = String(sessionId || '').trim();
      if (!normalizedName || !normalizedSessionId) return null;
      return {
        runtime_id: `${RUNTIME_PREFIX}${normalizedName}`,
        session_id: normalizedSessionId,
      };
    })
    .filter(Boolean);
}

async function isRunning(runtimeId) {
  if (!runtimeId) return false;
  try {
    const out = await docker(['inspect', '-f', '{{.State.Running}}', String(runtimeId)]);
    return out === 'true';
  } catch {
    return false;
  }
}

async function recoverStuckRuntime(runtimeId) {
  if (!runtimeId || String(runtimeId).startsWith('template:')) return;
  await destroy(runtimeId);
}

module.exports = {
  id: 'docker',
  label: 'Docker',
  capabilities: CAPABILITIES,
  spawnTask,
  spawnCredentialEnrollment,
  spawnMainAgent,
  exec,
  readFile,
  start,
  stop,
  destroy,
  listCredentialEnrollmentRuntimes,
  isRunning,
  attachPty,
  recoverStuckRuntime,
};
