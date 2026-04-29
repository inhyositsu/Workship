// Smoke coverage for the Workship project / pipeline management UI.
//
// Run: node --test test/project_ui.test.js

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const express = require('express');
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
  'utf8',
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
const projectsRoute = require('../server/routes/projects');

const project = pipeline.createProject({ key: 'DemoProject', name: 'Demo Project' });
const pipe = pipeline.createPipeline(project.id, {
  key: 'demo-pipeline',
  name: 'Demo Pipeline',
  default_target_repo: 'DemoRepo',
});
const task = pipeline.createPipelineTask(pipe.id, {
  key: 'TASK-1',
  title: 'First Task',
  status: 'planned',
  next_action: 'Write PLAN',
});
pipeline.addEvent(task.id, 'note', 'ready');

const app = express();
app.set('view engine', 'ejs');
app.set('views', path.resolve(__dirname, '..', 'server', 'views'));
app.locals.formatTime = (unix) => new Date(unix * 1000).toISOString();
app.locals.statusLabel = {};
app.locals.csrfToken = 'test-csrf';
app.use('/projects', projectsRoute);

let server;
let baseUrl;

test.before(() => new Promise((resolve) => {
  server = app.listen(0, '127.0.0.1', () => {
    baseUrl = `http://127.0.0.1:${server.address().port}`;
    resolve();
  });
}));

test.after(() => new Promise((resolve) => server.close(resolve)));

function get(pathname) {
  return new Promise((resolve, reject) => {
    http.get(`${baseUrl}${pathname}`, (res) => {
      let body = '';
      res.on('data', (chunk) => body += chunk);
      res.on('end', () => resolve({ status: res.statusCode, body }));
    }).on('error', reject);
  });
}

test('renders project, pipeline, and pipeline task pages', async () => {
  const list = await get('/projects');
  assert.strictEqual(list.status, 200);
  assert.match(list.body, /DemoProject/);

  const detail = await get(`/projects/${project.id}`);
  assert.strictEqual(detail.status, 200);
  assert.match(detail.body, /Demo Pipeline/);

  const pipelinePage = await get(`/projects/pipelines/${pipe.id}`);
  assert.strictEqual(pipelinePage.status, 200);
  assert.match(pipelinePage.body, /Next Actions/);
  assert.match(pipelinePage.body, /TASK-1/);

  const taskPage = await get(`/projects/pipeline-tasks/${task.id}`);
  assert.strictEqual(taskPage.status, 200);
  assert.match(taskPage.body, /First Task/);
  assert.match(taskPage.body, /ready/);
});
