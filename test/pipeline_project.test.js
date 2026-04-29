// Unit coverage for Workship-owned project / pipeline management.
//
// Run: node --test test/pipeline_project.test.js

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const Database = require('better-sqlite3');

const DB_MODULE_PATH = path.resolve(__dirname, '..', 'server', 'db.js');
const db = new Database(':memory:');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    title TEXT,
    status TEXT
  );
`);
db.exec(fs.readFileSync(
  path.resolve(__dirname, '..', 'server', 'migrations', '027-project-pipeline-management.sql'),
  'utf8'
));

require.cache[DB_MODULE_PATH] = {
  id: DB_MODULE_PATH,
  filename: DB_MODULE_PATH,
  loaded: true,
  exports: { db, migrate: () => {}, DB_PATH: ':memory:' },
  children: [],
  paths: [],
};

const pipeline = require('../server/pipeline_project');

test('creates project, pipeline, tasks, events, and next actions', () => {
  const project = pipeline.createProject({
    key: 'ExampleApp',
    name: 'ExampleApp',
    metadata: { owner: 'inhyo' },
  });
  assert.strictEqual(project.key, 'ExampleApp');
  assert.deepStrictEqual(project.metadata, { owner: 'inhyo' });

  const pipe = pipeline.createPipeline(project.key, {
    key: 'native-ui',
    name: 'Native UI',
    default_target_repo: 'ExampleApp',
  });
  assert.strictEqual(pipe.key, 'native-ui');
  assert.strictEqual(pipe.default_target_repo, 'ExampleApp');

  const created = pipeline.importPipelineTasks(pipe.key, [
    {
      key: 'UI-24',
      title: 'TradeWindow',
      status: 'done',
      acceptance: ['cmake --build build --target ui_lua_tests'],
      metadata: { wave: 'UI-5B' },
    },
    {
      key: 'UI-25',
      title: 'TradeItemPickerDialog',
      status: 'planned',
      dependencies: ['UI-24'],
      next_action: 'Write PLAN',
    },
  ]);
  assert.strictEqual(created.length, 2);

  const tasks = pipeline.listTasks(pipe.id);
  assert.strictEqual(tasks.length, 2);
  assert.strictEqual(tasks[0].target_repo, 'ExampleApp');
  assert.deepStrictEqual(tasks[1].dependencies, ['UI-24']);

  const next = pipeline.nextActions(pipe.key);
  assert.strictEqual(next.tasks.length, 1);
  assert.strictEqual(next.tasks[0].key, 'UI-25');

  const event = pipeline.addEvent('UI-25', 'note', 'ready to plan', { by: 'test' });
  assert.strictEqual(event.kind, 'note');
  assert.deepStrictEqual(event.payload, { by: 'test' });

  const events = pipeline.listEvents('UI-25');
  assert.ok(events.some(e => e.kind === 'created'));
  assert.ok(events.some(e => e.kind === 'note'));
});

test('links pipeline task to Workship task attempts', () => {
  db.prepare(`
    INSERT INTO tasks (id, title, status)
    VALUES ('workship-task-1', 'Worker attempt', 'done')
  `).run();

  const linked = pipeline.linkWorkshipTask('UI-25', 'workship-task-1', {
    relation: 'implementation',
  });
  assert.strictEqual(linked.workship_task_id, 'workship-task-1');

  const attempt = db.prepare(`
    SELECT * FROM pipeline_task_attempts
    WHERE pipeline_task_id = ?
  `).get(linked.id);
  assert.strictEqual(attempt.workship_task_id, 'workship-task-1');
  assert.strictEqual(attempt.attempt_no, 1);

  const events = pipeline.listEvents('UI-25');
  assert.ok(events.some(e => e.kind === 'workship-task-linked'));
});

test('patches pipeline task status and structured fields', () => {
  const patched = pipeline.updatePipelineTask('UI-25', {
    status: 'publishable',
    findings: [],
    next_action: 'publish',
  });
  assert.strictEqual(patched.status, 'publishable');
  assert.deepStrictEqual(patched.findings, []);
  assert.strictEqual(patched.next_action, 'publish');
});

test('patches pipeline metadata', () => {
  const patched = pipeline.updatePipeline('native-ui', {
    status: 'active',
    metadata: { wave: 'UI-6D', active: true },
  });
  assert.strictEqual(patched.key, 'native-ui');
  assert.strictEqual(patched.status, 'active');
  assert.deepStrictEqual(patched.metadata, { wave: 'UI-6D', active: true });

  const merged = pipeline.updatePipeline('native-ui', {
    metadata: { active: false },
  });
  assert.deepStrictEqual(merged.metadata, { wave: 'UI-6D', active: false });
});

test('requires ids when pipeline or task keys are ambiguous', () => {
  const otherProject = pipeline.createProject({
    key: 'OtherProject',
    name: 'OtherProject',
  });
  const otherPipe = pipeline.createPipeline(otherProject.id, {
    key: 'native-ui',
    name: 'Native UI Duplicate Key',
  });
  pipeline.createPipelineTask(otherPipe.id, {
    key: 'UI-25',
    title: 'Duplicate Task Key',
  });

  assert.throws(
    () => pipeline.resolvePipeline('native-ui'),
    /pipeline key is ambiguous/,
  );
  assert.throws(
    () => pipeline.resolveTask('UI-25'),
    /pipeline task key is ambiguous/,
  );

  const byId = pipeline.resolvePipeline(otherPipe.id);
  assert.strictEqual(byId.id, otherPipe.id);
});
