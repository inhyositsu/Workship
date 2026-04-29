// Tiny helper for reading from the `settings` key/value table.
// Kept separate so any module can require it without dragging in
// dispatcher / pve / route deps.

const { db } = require('./db');

const ENV_OVERRIDES = {
  worker_runtime: 'WORKSHIP_WORKER_RUNTIME',
  workship_base_url: 'WORKSHIP_BASE_URL',
  worker_git_base_url: 'WORKSHIP_GIT_URL',
  docker_worker_image: 'WORKSHIP_DOCKER_WORKER_IMAGE',
  docker_network: 'WORKSHIP_DOCKER_NETWORK',
};

function readEnvOverride(key) {
  const envName = ENV_OVERRIDES[key];
  if (!envName) return null;
  const value = String(process.env[envName] || '').trim();
  return value ? value : null;
}

function getSetting(key, fallback = null) {
  const envOverride = readEnvOverride(key);
  if (envOverride != null) return envOverride;
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row?.value ?? fallback;
}

function setSetting(key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ' +
    'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, String(value));
}

module.exports = { getSetting, setSetting };
