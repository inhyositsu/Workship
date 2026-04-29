const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const runtimePath = path.join(repoRoot, 'server', 'main_agent_runtime.js');
const liveAgentPath = path.join(repoRoot, 'server', 'live_agent_runtime.js');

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

test('main_agent_runtime wraps live_agent_runtime with main-agent session kind', async () => {
  const calls = {
    create: [],
    get: [],
    list: 0,
    start: [],
    stop: [],
    delete: [],
  };

  preload(liveAgentPath, {
    createSession: (spec) => {
      calls.create.push(spec);
      return { id: 'main-1', session_kind: spec.sessionKind, title: spec.title, backend: spec.backend };
    },
    getSession: (id) => {
      calls.get.push(id);
      if (id === 'main-1') return { id, session_kind: 'main-agent' };
      if (id === 'live-1') return { id, session_kind: 'live' };
      return null;
    },
    listSessions: () => {
      calls.list += 1;
      return [
        { id: 'main-1', session_kind: 'main-agent' },
        { id: 'live-1', session_kind: 'live' },
      ];
    },
    startSession: async (id) => {
      calls.start.push(id);
      return { id, status: 'running' };
    },
    stopSession: async (id) => {
      calls.stop.push(id);
      return { id, status: 'stopped' };
    },
    deleteSession: async (id) => {
      calls.delete.push(id);
      return true;
    },
  });

  delete require.cache[runtimePath];
  const runtime = require(runtimePath);

  const row = runtime.createSession({ title: 'Main', backend: 'codex', user: 'alice' });
  assert.strictEqual(row.session_kind, 'main-agent');
  assert.deepStrictEqual(calls.create[0], {
    title: 'Main',
    backend: 'codex',
    user: 'alice',
    sessionKind: 'main-agent',
  });

  const list = runtime.listSessions();
  assert.deepStrictEqual(list.map((item) => item.id), ['main-1']);
  assert.strictEqual(runtime.getSession('main-1').session_kind, 'main-agent');
  assert.strictEqual(runtime.getSession('live-1'), null);

  await runtime.startSession('main-1');
  await runtime.stopSession('main-1');
  await runtime.deleteSession('main-1');
  assert.deepStrictEqual(calls.start, ['main-1']);
  assert.deepStrictEqual(calls.stop, ['main-1']);
  assert.deepStrictEqual(calls.delete, ['main-1']);
});
