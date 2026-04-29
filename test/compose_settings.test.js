const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const Database = require('better-sqlite3');
const {
  seedComposeSettings,
  COMPOSE_DEFAULTS,
} = require('../scripts/workship-compose-settings');
const {
  formatOperatorSetupMessage,
  resolveSpawnCwd,
} = require('../scripts/workship-compose-entrypoint');

function makeDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  return db;
}

function readSetting(db, key) {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value ?? null;
}

test('seedComposeSettings fills stock defaults without replacing custom values', () => {
  const db = makeDb();
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('worker_runtime', 'pve');
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('workship_base_url', 'http://127.0.0.1:3000');
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('worker_git_base_url', '');
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('docker_worker_image', 'custom-image:dev');
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('admin_token', 'existing-token');
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('custom_setting', 'keep');

  const summary = seedComposeSettings(db, {
    adminToken: '',
    dockerWorkerImage: COMPOSE_DEFAULTS.docker_worker_image,
    dockerNetwork: COMPOSE_DEFAULTS.docker_network,
  });

  assert.strictEqual(readSetting(db, 'worker_runtime'), 'pve');
  assert.strictEqual(readSetting(db, 'workship_base_url'), 'http://127.0.0.1:3000');
  assert.strictEqual(readSetting(db, 'worker_git_base_url'), '');
  assert.strictEqual(readSetting(db, 'docker_worker_image'), 'custom-image:dev');
  assert.strictEqual(readSetting(db, 'docker_network'), COMPOSE_DEFAULTS.docker_network);
  assert.strictEqual(readSetting(db, 'worker_backend'), COMPOSE_DEFAULTS.worker_backend);
  assert.strictEqual(readSetting(db, 'planner_backend'), COMPOSE_DEFAULTS.planner_backend);
  assert.strictEqual(readSetting(db, 'custom_setting'), 'keep');
  assert.strictEqual(readSetting(db, 'admin_token'), 'existing-token');
  assert.strictEqual(summary.adminTokenGenerated, false);
  assert.ok(summary.settings.some((row) => row.key === 'worker_runtime' && row.status === 'kept'));
  assert.ok(summary.settings.some((row) => row.key === 'workship_base_url' && row.status === 'kept'));
  assert.ok(summary.settings.some((row) => row.key === 'worker_git_base_url' && row.status === 'kept'));
  assert.ok(summary.settings.some((row) => row.key === 'docker_worker_image' && row.status === 'kept'));
});

test('seedComposeSettings inserts missing compose defaults and admin token', () => {
  const db = makeDb();

  const summary = seedComposeSettings(db, {
    adminToken: '',
    dockerWorkerImage: COMPOSE_DEFAULTS.docker_worker_image,
    dockerNetwork: COMPOSE_DEFAULTS.docker_network,
  });

  assert.strictEqual(readSetting(db, 'worker_runtime'), COMPOSE_DEFAULTS.worker_runtime);
  assert.strictEqual(readSetting(db, 'workship_base_url'), COMPOSE_DEFAULTS.workship_base_url);
  assert.strictEqual(readSetting(db, 'worker_git_base_url'), COMPOSE_DEFAULTS.worker_git_base_url);
  assert.strictEqual(readSetting(db, 'docker_worker_image'), COMPOSE_DEFAULTS.docker_worker_image);
  assert.strictEqual(readSetting(db, 'docker_network'), COMPOSE_DEFAULTS.docker_network);
  assert.strictEqual(readSetting(db, 'worker_backend'), COMPOSE_DEFAULTS.worker_backend);
  assert.strictEqual(readSetting(db, 'planner_backend'), COMPOSE_DEFAULTS.planner_backend);
  assert.match(readSetting(db, 'admin_token'), /^[0-9a-f]{64}$/);
  assert.strictEqual(summary.adminTokenGenerated, true);
  assert.ok(summary.settings.every((row) => row.status === 'inserted'));
});

test('workship compose entrypoint spawns from the app directory', () => {
  assert.strictEqual(resolveSpawnCwd(), path.resolve(__dirname, '..'));
});

test('workship compose entrypoint prints Codex MCP config when generating admin token', () => {
  const message = formatOperatorSetupMessage({
    adminToken: 'a'.repeat(64),
    adminTokenGenerated: true,
  }, {
    workshipUrl: 'http://127.0.0.1:3000/',
  });

  assert.match(message, /generated WORKSHIP_ADMIN_TOKEN: a{64}/);
  assert.match(message, /\[mcp_servers\.workship\]/);
  assert.match(message, /command = "workship-mcp-server"/);
  assert.match(message, /WORKSHIP_URL = "http:\/\/127\.0\.0\.1:3000"/);
  assert.match(message, /WORKSHIP_ADMIN_TOKEN = "a{64}"/);
});

test('workship compose entrypoint does not reprint existing admin token', () => {
  const message = formatOperatorSetupMessage({
    adminToken: 'existing-secret-token',
    adminTokenGenerated: false,
  }, {
    workshipUrl: 'http://127.0.0.1:3000',
  });

  assert.match(message, /admin_token already exists/);
  assert.match(message, /\/settings/);
  assert.doesNotMatch(message, /existing-secret-token/);
});

test('workship-git compose service shares data and repo volumes', () => {
  const compose = fs.readFileSync(path.resolve(__dirname, '..', 'docker-compose.yml'), 'utf8');
  const gitService = compose.slice(compose.indexOf('  workship-git:'), compose.indexOf('  workship-worker:'));
  assert.match(gitService, /dockerfile: docker\/workship-git\.Dockerfile/);
  assert.match(gitService, /workship-data:\/app\/data/);
  assert.match(gitService, /workship-repos:\/workship\/repos/);
});

test('workship web image keeps native build tools out of the runtime stage', () => {
  const dockerfile = fs.readFileSync(path.resolve(__dirname, '..', 'docker', 'workship-web.Dockerfile'), 'utf8');
  const runtimeStage = dockerfile.slice(dockerfile.indexOf('FROM node:20-bookworm-slim\n', dockerfile.indexOf('AS deps')));
  assert.match(dockerfile, /FROM node:20-bookworm-slim AS deps/);
  assert.match(dockerfile, /g\+\+/);
  assert.match(dockerfile, /make/);
  assert.match(dockerfile, /python3/);
  assert.doesNotMatch(runtimeStage, /g\+\+/);
  assert.doesNotMatch(runtimeStage, /\bmake\b/);
  assert.doesNotMatch(runtimeStage, /python3/);
  assert.doesNotMatch(runtimeStage, /\bcurl\b/);
  assert.doesNotMatch(runtimeStage, /\bprocps\b/);
});

test('workship git image is separate from web runtime dependencies', () => {
  const dockerfile = fs.readFileSync(path.resolve(__dirname, '..', 'docker', 'workship-git.Dockerfile'), 'utf8');
  const runtimeStage = dockerfile.slice(dockerfile.indexOf('FROM node:20-bookworm-slim\n', dockerfile.indexOf('AS deps')));
  assert.match(dockerfile, /FROM node:20-bookworm-slim AS deps/);
  assert.match(runtimeStage, /\bgit\b/);
  assert.doesNotMatch(runtimeStage, /docker\.io/);
  assert.doesNotMatch(runtimeStage, /g\+\+/);
  assert.doesNotMatch(runtimeStage, /\bmake\b/);
  assert.doesNotMatch(runtimeStage, /python3/);
  assert.doesNotMatch(runtimeStage, /\bcurl\b/);
  assert.doesNotMatch(runtimeStage, /\bprocps\b/);
});
