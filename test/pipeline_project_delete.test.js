const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const Database = require('better-sqlite3');

const repoRoot = path.resolve(__dirname, '..');
const dbPath = path.resolve(repoRoot, 'server', 'db.js');
const pipelineProjectPath = path.resolve(repoRoot, 'server', 'pipeline_project.js');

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
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  db.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'queued'
    );

    CREATE TABLE projects (
      id TEXT PRIMARY KEY,
      key TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE pipelines (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      default_target_repo TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(project_id, key)
    );

    CREATE TABLE pipeline_tasks (
      id TEXT PRIMARY KEY,
      pipeline_id TEXT NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'planned',
      scope_md TEXT NOT NULL DEFAULT '',
      plan_md TEXT NOT NULL DEFAULT '',
      plan_path TEXT NOT NULL DEFAULT '',
      target_repo TEXT NOT NULL DEFAULT '',
      workship_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
      feature_branch TEXT NOT NULL DEFAULT '',
      pr_url TEXT NOT NULL DEFAULT '',
      pr_number INTEGER,
      merge_commit TEXT NOT NULL DEFAULT '',
      merged_at INTEGER,
      dependencies_json TEXT NOT NULL DEFAULT '[]',
      acceptance_json TEXT NOT NULL DEFAULT '[]',
      findings_json TEXT NOT NULL DEFAULT '[]',
      revise_iteration INTEGER NOT NULL DEFAULT 0,
      next_action TEXT NOT NULL DEFAULT '',
      blocking_reason TEXT NOT NULL DEFAULT '',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      UNIQUE(pipeline_id, key)
    );

    CREATE TABLE pipeline_task_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pipeline_task_id TEXT NOT NULL REFERENCES pipeline_tasks(id) ON DELETE CASCADE,
      workship_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      attempt_no INTEGER NOT NULL,
      relation TEXT NOT NULL DEFAULT 'implementation',
      created_at INTEGER NOT NULL,
      UNIQUE(pipeline_task_id, workship_task_id),
      UNIQUE(pipeline_task_id, attempt_no)
    );

    CREATE TABLE pipeline_task_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pipeline_task_id TEXT NOT NULL REFERENCES pipeline_tasks(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      body_md TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
  `);
  return db;
}

function setup() {
  const db = freshDb();
  preload(dbPath, { db, migrate: () => {}, DB_PATH: ':memory:' });
  delete require.cache[pipelineProjectPath];
  const pipelineProject = require(pipelineProjectPath);
  return { db, pipelineProject };
}

test('deletePipeline cascades unmaterialized planned/blocked/cancelled tasks', () => {
  const { db, pipelineProject } = setup();
  const project = pipelineProject.createProject({ key: 'P', name: 'Project' });
  const pipeline = pipelineProject.createPipeline(project.id, { key: 'pipe', name: 'Pipe' });
  const planned = pipelineProject.createPipelineTask(pipeline.id, { key: 'A', title: 'A' });
  pipelineProject.createPipelineTask(pipeline.id, { key: 'B', title: 'B', status: 'blocked' });
  pipelineProject.createPipelineTask(pipeline.id, { key: 'C', title: 'C', status: 'cancelled' });
  pipelineProject.addEvent(planned.id, 'operator-note', 'ok', {});

  const result = pipelineProject.deletePipeline('pipe');

  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.deleted.counts.tasks, 3);
  assert.strictEqual(result.deleted.counts.events, 4);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM pipelines').get().n, 0);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM pipeline_tasks').get().n, 0);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM pipeline_task_events').get().n, 0);
});

test('deletePipeline rejects materialized or active tasks', () => {
  const { db, pipelineProject } = setup();
  const project = pipelineProject.createProject({ key: 'P', name: 'Project' });
  const pipeline = pipelineProject.createPipeline(project.id, { key: 'pipe', name: 'Pipe' });
  db.prepare('INSERT INTO tasks (id, title, status) VALUES (?, ?, ?)').run('task-1', 'Workship', 'coding');
  pipelineProject.createPipelineTask(pipeline.id, {
    key: 'A',
    title: 'A',
    status: 'dispatched',
    workship_task_id: 'task-1',
  });

  assert.throws(
    () => pipelineProject.deletePipeline('pipe'),
    (err) => {
      assert.strictEqual(err.status, 409);
      assert.strictEqual(err.code, 'pipeline_not_empty_or_materialized');
      assert.strictEqual(err.blockers.length, 1);
      assert.strictEqual(err.blockers[0].key, 'A');
      return true;
    },
  );
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM pipelines').get().n, 1);
  assert.strictEqual(db.prepare('SELECT COUNT(*) AS n FROM pipeline_tasks').get().n, 1);
});
