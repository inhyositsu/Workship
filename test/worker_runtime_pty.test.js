const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const dbPath = path.join(repoRoot, 'server', 'db.js');
const settingsPath = path.join(repoRoot, 'server', 'settings.js');
const taskStatusPath = path.join(repoRoot, 'server', 'task_status.js');
const runtimeIndexPath = path.join(repoRoot, 'server', 'worker_runtimes', 'index.js');
const runtimeAdapterPath = path.join(repoRoot, 'server', 'worker_runtimes', 'pve.js');
const pvePath = path.join(repoRoot, 'server', 'pve.js');
const routePath = path.join(repoRoot, 'server', 'routes', 'admin_pty_ws.js');

function preload(modulePath, exportsObj) {
  require.cache[modulePath] = {
    id: modulePath,
    filename: modulePath,
    loaded: true,
    exports: exportsObj,
    children: [],
    paths: [],
  };
}

function loadRuntime(adapterExports) {
  preload(dbPath, {
    db: { prepare: () => ({ get: () => null }) },
    migrate: () => {},
    DB_PATH: ':memory:',
  });
  preload(settingsPath, {
    getSetting: (key, fallback) => fallback,
    setSetting: () => {},
  });
  preload(runtimeAdapterPath, {
    capabilities: () => ({
      supportsTask: true,
      supportsLiveAgent: true,
      supportsPty: true,
      supportsRootfsWrite: true,
      supportsMounts: true,
      supportsExec: true,
    }),
    ...adapterExports,
  });
  delete require.cache[runtimeIndexPath];
  return require(runtimeIndexPath);
}

function loadPve(settings = {}) {
  preload(dbPath, {
    db: { prepare: () => ({ get: () => null }) },
    migrate: () => {},
    DB_PATH: ':memory:',
  });
  preload(settingsPath, {
    getSetting: (key, fallback) => (Object.hasOwn(settings, key) ? settings[key] : fallback),
    setSetting: () => {},
  });
  delete require.cache[pvePath];
  delete require.cache[runtimeAdapterPath];
  return require(runtimeAdapterPath);
}

function loadRoute() {
  preload(dbPath, {
    db: { prepare: () => ({ get: () => null }) },
    migrate: () => {},
    DB_PATH: ':memory:',
  });
  preload(settingsPath, {
    getSetting: () => '',
    setSetting: () => {},
  });
  preload(taskStatusPath, {
    ACTIVE_TASK_STATUSES: ['running', 'coding', 'reviewing'],
  });
  preload(runtimeIndexPath, {
    attachPty: async () => ({ onData: () => {}, onExit: () => {}, write: () => {}, resize: () => {}, kill: () => {} }),
  });
  delete require.cache[routePath];
  return require(routePath);
}

test('runtime facade forwards attachPty through prefixed runtime refs', async () => {
  const calls = [];
  const runtime = loadRuntime({
    attachPty: async (...args) => {
      calls.push(args);
      return { ok: true };
    },
  });

  await runtime.attachPty('pve:123', { kind: 'live', sessionName: 'live-abc' });

  assert.deepStrictEqual(calls, [[
    '123',
    { kind: 'live', sessionName: 'live-abc' },
  ]]);
});

test('pve attachPty builds ssh argv and default live/task sizes', async () => {
  const pve = loadPve({ pve_host: 'root@pve.example' });

  const taskArgs = pve.buildAttachPtyArgs('201', { kind: 'task', sessionName: 'task' });
  assert.strictEqual(taskArgs.normalized.resizePolicy, 'fixed');
  assert.strictEqual(taskArgs.ptyOpts.cols, 160);
  assert.strictEqual(taskArgs.ptyOpts.rows, 40);
  assert.strictEqual(taskArgs.argv.at(-7), 'sudo');
  assert.deepStrictEqual(taskArgs.argv.slice(-7), [
    'sudo', '-u', 'worker', 'tmux', 'attach-session', '-t', 'task',
  ]);

  const liveArgs = pve.buildAttachPtyArgs('202', { kind: 'live', sessionName: 'live-abc' });
  assert.strictEqual(liveArgs.normalized.resizePolicy, 'client');
  assert.strictEqual(liveArgs.ptyOpts.cols, 80);
  assert.strictEqual(liveArgs.ptyOpts.rows, 24);
  assert.deepStrictEqual(liveArgs.argv.slice(-7), [
    'sudo', '-u', 'worker', 'tmux', 'attach-session', '-t', 'live-abc',
  ]);
});

test('admin_pty_ws builds client-resizable task and live attach specs', () => {
  const route = loadRoute();

  assert.deepStrictEqual(route.buildPtyAttachSpec({
    _scope: 'task',
    id: 'task-1',
    vm_id: '101',
  }), {
    kind: 'task',
    sessionName: 'task',
    user: 'worker',
    cols: 160,
    rows: 40,
    resizePolicy: 'client',
  });

  assert.deepStrictEqual(route.buildPtyAttachSpec({
    _scope: 'live',
    id: 'live-abcdef01',
    session_kind: 'live',
    vm_id: '202',
  }), {
    kind: 'live',
    sessionName: 'live-abcdef01',
    user: 'worker',
    cols: 80,
    rows: 24,
    resizePolicy: 'client',
  });

  assert.deepStrictEqual(route.buildPtyAttachSpec({
    _scope: 'live',
    id: 'f2aa470c-7c3d-40af-a91b-fa3cf030ecdd',
    session_kind: 'main-agent',
    vm_id: 'docker:workship-main-f2aa470c',
  }), {
    kind: 'live',
    sessionName: 'f2aa470c-7c3d-40af-a91b-fa3cf030ecdd',
    user: 'worker',
    cols: 80,
    rows: 24,
    resizePolicy: 'client',
  });
});
