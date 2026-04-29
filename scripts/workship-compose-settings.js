const crypto = require('node:crypto');

const COMPOSE_DEFAULTS = Object.freeze({
  worker_runtime: 'docker',
  workship_base_url: 'http://workship-web:3000',
  worker_git_base_url: 'http://workship-git:9418',
  docker_worker_image: 'workship-worker:local',
  docker_network: 'workship_default',
  worker_backend: 'codex',
  planner_backend: 'codex',
});

const STOCK_LOCAL_DEFAULTS = Object.freeze({
  worker_runtime: 'pve',
  workship_base_url: 'http://127.0.0.1:3000',
  worker_git_base_url: '',
});

function normalizeValue(value) {
  return String(value ?? '').trim();
}

function isPlaceholderToken(value) {
  const normalized = normalizeValue(value);
  if (!normalized) return true;
  return /^replace-with/i.test(normalized);
}

function getSettingRow(db, key) {
  return db.prepare('SELECT value FROM settings WHERE key = ?').get(key) || null;
}

function seedSetting(db, key, value) {
  const row = getSettingRow(db, key);
  const nextValue = String(value);
  if (!row) {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(key, nextValue);
    return 'inserted';
  }

  return 'kept';
}

function seedAdminToken(db, requestedToken) {
  const row = getSettingRow(db, 'admin_token');
  const envToken = isPlaceholderToken(requestedToken) ? '' : normalizeValue(requestedToken);
  const nextValue = envToken || crypto.randomBytes(32).toString('hex');
  const generated = !envToken;

  if (!row) {
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run('admin_token', nextValue);
    return { status: 'inserted', token: nextValue, generated };
  }

  const currentValue = normalizeValue(row.value);
  return { status: 'kept', token: currentValue, generated: false };
}

function seedComposeSettings(db, options = {}) {
  const tx = db.transaction(() => {
    const summary = [];
    summary.push({
      key: 'worker_runtime',
      status: seedSetting(db, 'worker_runtime', COMPOSE_DEFAULTS.worker_runtime),
    });
    summary.push({
      key: 'workship_base_url',
      status: seedSetting(db, 'workship_base_url', COMPOSE_DEFAULTS.workship_base_url),
    });
    summary.push({
      key: 'worker_git_base_url',
      status: seedSetting(db, 'worker_git_base_url', COMPOSE_DEFAULTS.worker_git_base_url),
    });
    summary.push({
      key: 'docker_worker_image',
      status: seedSetting(db, 'docker_worker_image', normalizeValue(options.dockerWorkerImage) || COMPOSE_DEFAULTS.docker_worker_image),
    });
    summary.push({
      key: 'docker_network',
      status: seedSetting(db, 'docker_network', normalizeValue(options.dockerNetwork) || COMPOSE_DEFAULTS.docker_network),
    });
    summary.push({
      key: 'worker_backend',
      status: seedSetting(db, 'worker_backend', COMPOSE_DEFAULTS.worker_backend),
    });
    summary.push({
      key: 'planner_backend',
      status: seedSetting(db, 'planner_backend', COMPOSE_DEFAULTS.planner_backend),
    });
    const admin = seedAdminToken(db, options.adminToken);
    return {
      settings: summary,
      adminToken: admin.token,
      adminTokenStatus: admin.status,
      adminTokenGenerated: admin.generated,
    };
  });

  return tx();
}

module.exports = {
  COMPOSE_DEFAULTS,
  STOCK_LOCAL_DEFAULTS,
  normalizeValue,
  isPlaceholderToken,
  seedSetting,
  seedAdminToken,
  seedComposeSettings,
};
