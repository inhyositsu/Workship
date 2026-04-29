const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const agentBackendsPath = path.resolve(repoRoot, 'server', 'agent_backends', 'index.js');
const dbPath = path.resolve(repoRoot, 'server', 'db.js');
const settingsPath = path.resolve(repoRoot, 'server', 'settings.js');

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

function loadAgentBackends(settingRows = {}) {
  preload(dbPath, {
    db: {
      prepare: () => ({ get: () => null }),
    },
    migrate: () => {},
    DB_PATH: ':memory:',
  });
  preload(settingsPath, {
    getSetting: (key, fallback = null) => {
      return Object.prototype.hasOwnProperty.call(settingRows, key)
        ? settingRows[key]
        : fallback;
    },
    setSetting: () => {},
  });
  delete require.cache[agentBackendsPath];
  return require(agentBackendsPath);
}

test('agent backends list includes codex-interactive', () => {
  const agentBackends = loadAgentBackends();
  const row = agentBackends.listBackends().find((entry) => entry.id === 'codex-interactive');
  assert.ok(row, 'codex-interactive is in listBackends output');
  assert.strictEqual(row.execution, 'agent-interactive-worker-pipeline');
  assert.strictEqual(row.model_setting, 'worker_codex_model');
  assert.strictEqual(row.effort_setting, 'worker_codex_effort');
});

test('codex backend still reports batch execution', () => {
  const agentBackends = loadAgentBackends();
  const row = agentBackends.listBackends().find((entry) => entry.id === 'codex');
  assert.ok(row, 'codex is in listBackends output');
  assert.strictEqual(row.execution, 'agent-exec-pipeline');
});

test('runtimeForTask for codex-interactive uses interactive execution', () => {
  const agentBackends = loadAgentBackends();
  const runtime = agentBackends.runtimeForTask({
    worker_backend: 'codex-interactive',
    mode: 'implement',
  });
  assert.strictEqual(runtime.backend, 'codex-interactive');
  assert.strictEqual(runtime.execution, 'agent-interactive-worker-pipeline');
  assert.strictEqual(runtime.model, 'gpt-5.4');
  assert.strictEqual(runtime.effort, 'medium');
});

test('runtimeForTask for codex-interactive honors worker_codex_model', () => {
  const agentBackends = loadAgentBackends({
    worker_codex_model: 'unit-test-codex-model',
  });
  const runtime = agentBackends.runtimeForTask({
    worker_backend: 'codex-interactive',
    mode: 'implement',
  });
  assert.strictEqual(runtime.model, 'unit-test-codex-model');
});

test('runtimeForTask for codex-interactive honors worker_codex_effort', () => {
  const agentBackends = loadAgentBackends({
    worker_codex_effort: 'high',
  });
  const runtime = agentBackends.runtimeForTask({
    worker_backend: 'codex-interactive',
    mode: 'implement',
  });
  assert.strictEqual(runtime.effort, 'high');
});

test('runtimeForTask for planner codex honors planner_codex_effort', () => {
  const agentBackends = loadAgentBackends({
    planner_backend: 'codex',
    planner_codex_effort: 'xhigh',
  });
  const runtime = agentBackends.runtimeForTask({
    mode: 'plan',
  });
  assert.strictEqual(runtime.backend, 'codex');
  assert.strictEqual(runtime.model, 'gpt-5.5');
  assert.strictEqual(runtime.effort, 'xhigh');
});
