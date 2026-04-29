// Focused tests for worker runtime facade + PVE adapter argv mapping.

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const INDEX_PATH = path.resolve(repoRoot, 'server', 'worker_runtimes', 'index.js');
const DOCKER_PATH = path.resolve(repoRoot, 'server', 'worker_runtimes', 'docker.js');
const ADAPTER_PATH = path.resolve(repoRoot, 'server', 'worker_runtimes', 'pve.js');
const PVE_PATH = path.resolve(repoRoot, 'server', 'pve.js');
const DB_PATH = path.resolve(repoRoot, 'server', 'db.js');
const SETTINGS_PATH = path.resolve(repoRoot, 'server', 'settings.js');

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

function loadRuntime(pveExport, dockerExport = {
  capabilities: {
    supportsTask: true,
    supportsLiveAgent: false,
    supportsMainAgent: true,
    supportsImplementer: true,
    supportsCredentialEnrollment: true,
    supportsPty: true,
    supportsRootfsWrite: false,
    supportsMounts: true,
    supportsExec: true,
  },
  spawnMainAgent: async () => 'docker:main',
}) {
  preload(DB_PATH, {
    db: { prepare: () => ({ get: () => null }) },
    migrate: () => {},
    DB_PATH: ':memory:',
  });
  preload(SETTINGS_PATH, {
    getSetting: (key, fallback) => fallback,
    setSetting: () => {},
  });
  preload(PVE_PATH, pveExport);
  preload(DOCKER_PATH, dockerExport);
  delete require.cache[ADAPTER_PATH];
  delete require.cache[INDEX_PATH];
  return require(INDEX_PATH);
}

function loadRuntimeWithSettings(pveExport, settingsExport, dockerExport = {
  capabilities: {
    supportsTask: true,
    supportsLiveAgent: false,
    supportsMainAgent: true,
    supportsImplementer: true,
    supportsCredentialEnrollment: true,
    supportsPty: true,
    supportsRootfsWrite: false,
    supportsMounts: true,
    supportsExec: true,
  },
  spawnMainAgent: async () => 'docker:main',
}) {
  preload(DB_PATH, {
    db: { prepare: () => ({ get: () => null }) },
    migrate: () => {},
    DB_PATH: ':memory:',
  });
  preload(PVE_PATH, pveExport);
  preload(SETTINGS_PATH, settingsExport);
  preload(DOCKER_PATH, dockerExport);
  delete require.cache[ADAPTER_PATH];
  delete require.cache[INDEX_PATH];
  return require(INDEX_PATH);
}

test('selectedRuntime/getRuntime return pve by default and unknown runtime throws', () => {
  const runtime = loadRuntime({
    spawn: async () => '999',
    pct: async () => 'ok',
    stop: async () => {},
    start: async () => {},
    destroy: async () => {},
    isRunning: async () => false,
  });
  assert.strictEqual(runtime.selectedRuntime(), runtime.getRuntime('pve'));
  assert.throws(
    () => runtime.getRuntime('bogus'),
    /unknown worker runtime: bogus/,
  );
});

test('capabilities() without id reads the selected worker_runtime setting', () => {
  const getSettingCalls = [];
  const runtime = loadRuntimeWithSettings({
    spawn: async () => '999',
    pct: async () => 'ok',
    stop: async () => {},
    start: async () => {},
    destroy: async () => {},
    isRunning: async () => false,
  }, {
    getSetting: (key, fallback) => {
      getSettingCalls.push([key, fallback]);
      return key === 'worker_runtime' ? 'pve' : fallback;
    },
    setSetting: () => {},
  });

  assert.deepStrictEqual(runtime.capabilities(), {
    supportsTask: true,
    supportsLiveAgent: true,
    supportsMainAgent: true,
    supportsImplementer: false,
    supportsCredentialEnrollment: false,
    supportsPty: true,
    supportsRootfsWrite: true,
    supportsMounts: true,
    supportsExec: true,
  });
  assert.deepStrictEqual(getSettingCalls, [['worker_runtime', 'pve']]);
});

test('spawnTask() stores runtime id from adapter output', async () => {
  const runtime = loadRuntime({
    spawn: async () => 'c101',
    spawnLiveAgent: async () => 'l201',
    pct: async () => '',
    stop: async () => {},
    start: async () => {},
    destroy: async () => {},
    isRunning: async () => false,
  });
  const runtimeId = await runtime.spawnTask({ id: 'task-1' });
  assert.strictEqual(runtimeId, 'c101');
});

test('spawnLiveAgent() delegates to selected runtime adapter and supportsLiveAgent() is true for pve', async () => {
  const pveCalls = [];
  const runtime = loadRuntime({
    spawn: async () => 'c101',
    spawnLiveAgent: async (spec) => {
      pveCalls.push(spec);
      return 'l201';
    },
    pct: async () => '',
    stop: async () => {},
    start: async () => {},
    destroy: async () => {},
    isRunning: async () => false,
  });
  const runtimeId = await runtime.spawnLiveAgent({
    id: 'live-1',
    env: { LIVE_AGENT_ID: 'live-1' },
    authFiles: [],
    backendCommand: ['bash'],
    sessionName: 'live-1',
    mounts: [],
  });
  assert.strictEqual(runtimeId, 'l201');
  assert.strictEqual(runtime.supportsLiveAgent(), true);
  assert.strictEqual(pveCalls.length, 1);
  assert.strictEqual(pveCalls[0].sessionName, 'live-1');
});

test('spawnMainAgent() delegates to selected runtime adapter when supported', async () => {
  const dockerCalls = [];
  const runtime = loadRuntimeWithSettings(
    {
      spawn: async () => 'c101',
      spawnLiveAgent: async () => 'l201',
      pct: async () => '',
      stop: async () => {},
      start: async () => {},
      destroy: async () => {},
      isRunning: async () => false,
    },
    {
      getSetting: (key, fallback) => (key === 'worker_runtime' ? 'docker' : fallback),
      setSetting: () => {},
    },
    {
      id: 'docker',
      capabilities: {
        supportsTask: true,
        supportsLiveAgent: false,
        supportsMainAgent: true,
        supportsImplementer: true,
        supportsCredentialEnrollment: true,
        supportsPty: true,
        supportsRootfsWrite: false,
        supportsMounts: true,
        supportsExec: true,
      },
      spawnMainAgent: async (spec) => {
        dockerCalls.push(spec);
        return 'docker:main-1';
      },
    },
  );
  const runtimeId = await runtime.spawnMainAgent({
    id: 'main-1',
    env: { WORKSHIP_MAIN_AGENT_ID: 'main-1' },
    authFiles: [],
    backendCommand: ['bash'],
    sessionName: 'main-1',
  });
  assert.strictEqual(runtimeId, 'docker:main-1');
  assert.strictEqual(dockerCalls.length, 1);
  assert.strictEqual(dockerCalls[0].sessionName, 'main-1');
});

test('spawnMainAgent() rejects when selected runtime lacks main-agent capability', async () => {
  const runtime = loadRuntimeWithSettings(
    {
      spawn: async () => 'c101',
      spawnLiveAgent: async () => 'l201',
      pct: async () => '',
      stop: async () => {},
      start: async () => {},
      destroy: async () => {},
      isRunning: async () => false,
    },
    {
      getSetting: (key, fallback) => (key === 'worker_runtime' ? 'docker' : fallback),
      setSetting: () => {},
    },
    {
      id: 'docker',
      capabilities: {
        supportsTask: true,
        supportsLiveAgent: false,
        supportsMainAgent: false,
        supportsImplementer: true,
        supportsCredentialEnrollment: true,
        supportsPty: true,
        supportsRootfsWrite: false,
        supportsMounts: true,
        supportsExec: true,
      },
      spawnMainAgent: async () => 'docker:main',
    },
  );

  await assert.rejects(
    runtime.spawnMainAgent({ id: 'main-1' }),
    /does not support main agent sessions/,
  );
});

test('spawnMainAgent() rejects when capability is declared but implementation is missing', async () => {
  const runtime = loadRuntimeWithSettings(
    {
      spawn: async () => 'c101',
      spawnLiveAgent: async () => 'l201',
      pct: async () => '',
      stop: async () => {},
      start: async () => {},
      destroy: async () => {},
      isRunning: async () => false,
    },
    {
      getSetting: (key, fallback) => (key === 'worker_runtime' ? 'docker' : fallback),
      setSetting: () => {},
    },
    {
      id: 'docker',
      capabilities: {
        supportsTask: true,
        supportsLiveAgent: false,
        supportsMainAgent: true,
        supportsImplementer: true,
        supportsCredentialEnrollment: true,
        supportsPty: true,
        supportsRootfsWrite: false,
        supportsMounts: true,
        supportsExec: true,
      },
    },
  );

  await assert.rejects(
    runtime.spawnMainAgent({ id: 'main-1' }),
    /does not implement main agent sessions/,
  );
});

test('spawnCredentialEnrollment() is rejected on pve runtime', async () => {
  const runtime = loadRuntime({
    spawn: async () => 'c101',
    spawnLiveAgent: async () => 'l201',
    pct: async () => '',
    stop: async () => {},
    start: async () => {},
    destroy: async () => {},
    isRunning: async () => false,
  });

  await assert.rejects(
    runtime.spawnCredentialEnrollment({ providerId: 'codex', sessionId: 'enroll-1' }),
    /does not support credential enrollment/,
  );
});

test('exec() maps argv array to pct exec call', async () => {
  const pctCalls = [];
  const runtime = loadRuntime({
    spawn: async () => 'c101',
    pct: async (...args) => {
      pctCalls.push(args);
      return 'done';
    },
    stop: async () => {},
    start: async () => {},
    destroy: async () => {},
    isRunning: async () => false,
  });
  await runtime.exec('123', ['bash', '-lc', 'echo', 'ok']);
  assert.deepStrictEqual(pctCalls[0], ['exec', '123', '--', 'bash', '-lc', 'echo', 'ok']);
});

test('readFile() delegates to exec(["cat", ...])', async () => {
  const pctCalls = [];
  const runtime = loadRuntime({
    spawn: async () => 'c101',
    pct: async (...args) => {
      pctCalls.push(args);
      return 'file-content';
    },
    stop: async () => {},
    start: async () => {},
    destroy: async () => {},
    isRunning: async () => false,
  });
  const out = await runtime.readFile('123', '/home/worker/secret.txt');
  assert.strictEqual(out, 'file-content');
  assert.deepStrictEqual(pctCalls[0], ['exec', '123', '--', 'cat', '/home/worker/secret.txt']);
});

test('unknown runtime-prefixed refs throw before fallback', async () => {
  const runtime = loadRuntime({
    spawn: async () => 'c101',
    pct: async () => 'ok',
    stop: async () => {},
    start: async () => {},
    destroy: async () => {},
    isRunning: async () => false,
  });
  await assert.rejects(
    runtime.exec('bogus:123', ['bash', '-lc', 'echo', 'ok']),
    /unknown worker runtime: bogus/,
  );
});

test('recoverStuckRuntime() unlocks then destroys runtime id', async () => {
  const pctCalls = [];
  const runtime = loadRuntime({
    spawn: async () => 'c101',
    pct: async (...args) => {
      pctCalls.push(args);
      return '';
    },
    stop: async () => {},
    start: async () => {},
    destroy: async () => {},
    isRunning: async () => false,
  });
  await runtime.recoverStuckRuntime('234');
  assert.deepStrictEqual(pctCalls, [
    ['unlock', '234'],
    ['destroy', '234', '--purge', '1'],
  ]);
});

test('recoverStuckRuntime() still destroys after unlock failure', async () => {
  const pctCalls = [];
  const runtime = loadRuntime({
    spawn: async () => 'c101',
    pct: async (...args) => {
      pctCalls.push(args);
      if (args[0] === 'unlock') {
        throw new Error('unlock failed');
      }
      return '';
    },
    stop: async () => {},
    start: async () => {},
    destroy: async () => {},
    isRunning: async () => false,
  });
  await runtime.recoverStuckRuntime('234');
  assert.deepStrictEqual(pctCalls, [
    ['unlock', '234'],
    ['destroy', '234', '--purge', '1'],
  ]);
});
