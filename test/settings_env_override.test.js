const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const SETTINGS_PATH = path.resolve(repoRoot, 'server', 'settings.js');
const DB_PATH = path.resolve(repoRoot, 'server', 'db.js');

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

function loadSettings(env = {}) {
  const originalEnv = new Map();
  for (const [key, value] of Object.entries(env)) {
    originalEnv.set(key, process.env[key]);
    if (value === undefined || value === null) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  preload(DB_PATH, {
    db: {
      prepare: () => ({
        get: () => ({ value: 'db-value' }),
      }),
    },
  });
  delete require.cache[SETTINGS_PATH];

  const settings = require(SETTINGS_PATH);

  return {
    settings,
    restore() {
      for (const [key, value] of originalEnv.entries()) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    },
  };
}

test('getSetting prefers compose env overrides for runtime-sensitive keys', () => {
  const loaded = loadSettings({
    WORKSHIP_WORKER_RUNTIME: 'docker',
    WORKSHIP_BASE_URL: 'http://workship-web:3000',
    WORKSHIP_GIT_URL: 'http://workship-git:9418',
    WORKSHIP_DOCKER_WORKER_IMAGE: 'workship-worker:local',
    WORKSHIP_DOCKER_NETWORK: 'workship_default',
  });

  try {
    assert.strictEqual(loaded.settings.getSetting('worker_runtime', 'pve'), 'docker');
    assert.strictEqual(loaded.settings.getSetting('workship_base_url', 'fallback'), 'http://workship-web:3000');
    assert.strictEqual(loaded.settings.getSetting('worker_git_base_url', 'fallback'), 'http://workship-git:9418');
    assert.strictEqual(loaded.settings.getSetting('docker_worker_image', 'fallback'), 'workship-worker:local');
    assert.strictEqual(loaded.settings.getSetting('docker_network', 'fallback'), 'workship_default');
  } finally {
    loaded.restore();
  }
});
