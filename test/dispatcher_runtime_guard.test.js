const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const dbPath = path.resolve(repoRoot, 'server', 'db.js');
const dispatcherPath = path.resolve(repoRoot, 'server', 'dispatcher.js');
const runtimeIndexPath = path.resolve(repoRoot, 'server', 'worker_runtimes', 'index.js');
const agentBackendsPath = path.resolve(repoRoot, 'server', 'agent_backends', 'index.js');
const taskDependenciesPath = path.resolve(repoRoot, 'server', 'task_dependencies.js');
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

function freshDb() {
  const state = {
    tasks: [],
    taskEvents: [],
    settings: new Map([['worker_runtime', 'docker']]),
  };

  function clone(row) {
    return row ? { ...row } : null;
  }

  function findTask(id) {
    return state.tasks.find((row) => row.id === id) || null;
  }

  return {
    _state: state,
    pragma: () => {},
    exec: () => {},
    prepare(sql) {
      const normalized = String(sql || '').replace(/\s+/g, ' ').trim();
      if (normalized === "SELECT * FROM tasks WHERE status = 'queued' ORDER BY created_at ASC LIMIT 1") {
        return {
          get: () => clone(state.tasks
            .filter((row) => row.status === 'queued')
            .sort((a, b) => (a.created_at - b.created_at))[0] || null),
        };
      }
      if (normalized === 'UPDATE tasks SET status = ?, updated_at = ?, error = ? WHERE id = ? AND status = ?') {
        return {
          run: (status, updatedAt, error, id, fromStatus) => {
            const row = findTask(id);
            if (!row || row.status !== fromStatus) return { changes: 0 };
            row.status = status;
            row.updated_at = updatedAt;
            row.error = error;
            return { changes: 1 };
          },
        };
      }
      if (normalized === 'UPDATE tasks SET token = ?, token_expires_at = ? WHERE id = ?') {
        return {
          run: (token, tokenExpiresAt, id) => {
            const row = findTask(id);
            if (!row) return { changes: 0 };
            row.token = token;
            row.token_expires_at = tokenExpiresAt;
            return { changes: 1 };
          },
        };
      }
      if (normalized === 'UPDATE tasks SET vm_id = ?, started_at = ? WHERE id = ?') {
        return {
          run: (vmId, startedAt, id) => {
            const row = findTask(id);
            if (!row) return { changes: 0 };
            row.vm_id = vmId;
            row.started_at = startedAt;
            return { changes: 1 };
          },
        };
      }
      if (normalized.startsWith('INSERT INTO task_events')) {
        return {
          run: (taskId, timestamp, type, payloadJson) => {
            state.taskEvents.push({ task_id: taskId, timestamp, type, payload_json: payloadJson });
            return { changes: 1 };
          },
        };
      }
      if (normalized === 'SELECT status, error, vm_id FROM tasks WHERE id = ?') {
        return {
          get: (id) => {
            const row = findTask(id);
            return row ? { status: row.status, error: row.error, vm_id: row.vm_id } : undefined;
          },
        };
      }
      throw new Error(`Unsupported SQL: ${normalized}`);
    },
  };
}

function setupDispatcher({
  db,
  supportsTask = false,
  checkoutResult = {
    backend: {
      id: 'codex',
      pool: {
        checkin: () => {},
      },
    },
    slot: { id: 7 },
  },
} = {}) {
  const calls = {
    capabilityArgs: [],
    checkoutTasks: [],
    spawn: 0,
  };
  preload(dbPath, { db, migrate: () => {}, DB_PATH: ':memory:' });
  preload(runtimeIndexPath, {
    selectedRuntime: () => ({ id: 'docker' }),
    capabilities: (id) => {
      calls.capabilityArgs.push(id);
      return {
        supportsTask,
        supportsLiveAgent: true,
        supportsPty: true,
        supportsRootfsWrite: true,
        supportsMounts: true,
        supportsExec: true,
      };
    },
    spawnTask: async () => {
      calls.spawn += 1;
      return 'vm-1';
    },
    spawnLiveAgent: async () => 'live-1',
    exec: async () => '',
    attachPty: async () => ({}),
    readFile: async () => '',
    stop: async () => {},
    start: async () => {},
    destroy: async () => {},
    isRunning: async () => false,
    recoverStuckRuntime: async () => {},
  });
  preload(agentBackendsPath, {
    checkoutForTask: (task) => {
      calls.checkoutTasks.push({ id: task.id, mode: task.mode });
      return checkoutResult;
    },
    chooseBackendId: () => 'codex',
    countIdle: () => 1,
    backendForExistingTask: () => null,
    listBackends: () => [],
    releaseStuckTask: () => {},
    checkinForTask: () => {},
  });
  preload(taskDependenciesPath, {
    failBlockedByTerminalDependency: () => {},
    unblockWaitingDependencies: () => {},
  });
  preload(settingsPath, {
    getSetting: (key, fallback) => (db._state.settings.has(key) ? db._state.settings.get(key) : fallback),
    setSetting: () => {},
  });
  delete require.cache[dispatcherPath];
  const dispatcher = require(dispatcherPath);
  return { dispatcher, calls };
}

test('processQueue uses the selected runtime when checking task spawn capability', async () => {
  const db = freshDb();
  const now = Math.floor(Date.now() / 1000);
  db._state.tasks.push({
    id: 'task-1',
    user: 'workship',
    title: 'Queued task',
    role: 'role',
    status: 'queued',
    token: null,
    token_expires_at: null,
    mode: 'implement',
    created_at: now,
    updated_at: now,
    started_at: null,
    vm_id: null,
    error: null,
  });

  const { dispatcher, calls } = setupDispatcher({ db });
  await dispatcher.processQueue();

  const row = db.prepare('SELECT status, error, vm_id FROM tasks WHERE id = ?').get('task-1');
  assert.strictEqual(row.status, 'failed');
  assert.ok(row.error.includes('selected worker runtime "docker" does not support task spawning'));
  assert.strictEqual(row.vm_id, null);
  assert.deepStrictEqual(calls.capabilityArgs, ['docker']);
  assert.strictEqual(calls.spawn, 0);
});

test('processQueue checks out credentials for manual tasks before spawn', async () => {
  const db = freshDb();
  const now = Math.floor(Date.now() / 1000);
  db._state.tasks.push({
    id: 'task-manual',
    user: 'workship',
    title: 'Manual task',
    role: 'role',
    status: 'queued',
    token: null,
    token_expires_at: null,
    mode: 'manual',
    created_at: now,
    updated_at: now,
    started_at: null,
    vm_id: null,
    error: null,
  });

  const { dispatcher, calls } = setupDispatcher({ db, supportsTask: true });
  await dispatcher.processQueue();

  const row = db.prepare('SELECT status, error, vm_id FROM tasks WHERE id = ?').get('task-manual');
  assert.strictEqual(row.status, 'running');
  assert.strictEqual(row.error, null);
  assert.strictEqual(row.vm_id, 'vm-1');
  assert.deepStrictEqual(calls.checkoutTasks, [{ id: 'task-manual', mode: 'manual' }]);
  assert.strictEqual(calls.spawn, 1);
});
