const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const settingsPath = path.join(repoRoot, 'server', 'settings.js');
const pvePath = path.join(repoRoot, 'server', 'pve.js');

function loadPveWithSettings(settings = {}) {
  delete require.cache[pvePath];
  require.cache[settingsPath] = {
    id: settingsPath,
    filename: settingsPath,
    loaded: true,
    exports: {
      getSetting: (key, fallback) => Object.hasOwn(settings, key) ? settings[key] : fallback,
    },
    children: [],
    paths: [],
  };
  return require(pvePath);
}

test('envFileContentFromMap accepts plain object live-agent env', () => {
  const pve = loadPveWithSettings({ workship_base_url: 'http://workship.test:3000' });
  const out = pve.envFileContentFromMap({
    LIVE_AGENT_ID: 'live-123',
    LIVE_AGENT_BACKEND: 'codex',
  });

  assert.match(out, /^LIVE_AGENT_ID=live-123$/m);
  assert.match(out, /^LIVE_AGENT_BACKEND=codex$/m);
  assert.match(out, /^WORKSHIP_URL=http:\/\/workship\.test:3000$/m);
});

test('envFileContentFromMap preserves explicit WORKSHIP_URL', () => {
  const pve = loadPveWithSettings({ workship_base_url: 'http://fallback.invalid' });
  const out = pve.envFileContentFromMap(new Map([
    ['WORKSHIP_URL', 'http://explicit.test:3000'],
    ['LIVE_AGENT_ID', 'live-456'],
  ]));

  assert.match(out, /^WORKSHIP_URL=http:\/\/explicit\.test:3000$/m);
  assert.match(out, /^LIVE_AGENT_ID=live-456$/m);
});

test('rootfsOwnerForPath maps worker home files to container worker uid', () => {
  const pve = loadPveWithSettings();

  assert.equal(pve.rootfsOwnerForPath('/home/worker/.codex/auth.json'), '101000:101000');
  assert.equal(pve.rootfsOwnerForPath('/etc/workship-live-agent.env'), '100000:100000');
  assert.equal(pve.rootfsOwnerForPath('/home/worker/.codex/auth.json', '123:456'), '123:456');
});
