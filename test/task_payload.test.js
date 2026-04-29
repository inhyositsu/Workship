// Unit tests for payload git URL helpers.
//
// Tests cover worker transport URL precedence:
// 1) WORKSHIP_GIT_URL env (highest priority)
// 2) worker_git_base_url setting
// 3) fallback to workship_base_url + "/git"

const test = require('node:test');
const assert = require('node:assert');
const {
  resolveWorkerGitBaseUrl,
  buildWorkerMirrorUrl,
  normalizeGitRewriteBase,
  githubOwnersFromMirrorUrls,
  buildGitRewritesFromMirrorUrls,
} = require('../server/task_payload');

function getSetting(key, fallback) {
  const settings = {
    worker_git_base_url: 'http://setting:9418',
  };
  return settings[key] || fallback;
}

test('resolveWorkerGitBaseUrl uses env WORKSHIP_GIT_URL first', () => {
  process.env.WORKSHIP_GIT_URL = 'http://env:9000/git';
  assert.strictEqual(
    resolveWorkerGitBaseUrl('http://workship.local:3000', getSetting),
    'http://env:9000/git'
  );
  delete process.env.WORKSHIP_GIT_URL;
});

test('resolveWorkerGitBaseUrl falls back to worker_git_base_url setting', () => {
  assert.strictEqual(
    resolveWorkerGitBaseUrl('http://workship.local:3000', getSetting),
    'http://setting:9418'
  );
});

test('resolveWorkerGitBaseUrl fallback to workship_base_url + /git', () => {
  const base = resolveWorkerGitBaseUrl('http://workship.local:3000//', () => '');
  assert.strictEqual(base, 'http://workship.local:3000/git');
});

test('buildWorkerMirrorUrl and rewrite base are consistent', () => {
  const mirror = buildWorkerMirrorUrl('http://workship.local:3000', 'ExamplePackets');
  assert.strictEqual(mirror, 'http://workship.local:3000/git/ExamplePackets.git');
  assert.strictEqual(
    normalizeGitRewriteBase('http://workship.local:3000', () => ''),
    'http://workship.local:3000/git/'
  );
});

test('buildWorkerMirrorUrl uses configured git data plane service', () => {
  assert.strictEqual(
    buildWorkerMirrorUrl('http://workship.local:3000', 'ExamplePackets', getSetting),
    'http://setting:9418/ExamplePackets.git',
  );
  assert.strictEqual(
    normalizeGitRewriteBase('http://workship.local:3000', getSetting),
    'http://setting:9418/',
  );
});

test('invalid repo names produce null URL', () => {
  assert.strictEqual(buildWorkerMirrorUrl('http://workship.local:3000', 'bad/repo'), null);
});

test('git rewrites include every mirrored GitHub owner', () => {
  const rows = [
    { github_url: 'git@github.com:workship/ExamplePackets.git' },
    { github_url: 'https://github.com/Mbed-TLS/mbedtls.git' },
    { github_url: 'https://github.com/godotengine/godot-cpp.git' },
    { github_url: 'not-github' },
  ];
  assert.deepStrictEqual(githubOwnersFromMirrorUrls(rows), [
    'Mbed-TLS',
    'godotengine',
    'workship',
  ]);
  assert.deepStrictEqual(
    buildGitRewritesFromMirrorUrls(rows, 'http://workship.local:3000', () => ''),
    [
      { from: 'https://github.com/Mbed-TLS/', to: 'http://workship.local:3000/git/' },
      { from: 'git@github.com:Mbed-TLS/', to: 'http://workship.local:3000/git/' },
      { from: 'https://github.com/godotengine/', to: 'http://workship.local:3000/git/' },
      { from: 'git@github.com:godotengine/', to: 'http://workship.local:3000/git/' },
      { from: 'https://github.com/workship/', to: 'http://workship.local:3000/git/' },
      { from: 'git@github.com:workship/', to: 'http://workship.local:3000/git/' },
    ]
  );
});
