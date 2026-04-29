const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');
const scriptPath = path.resolve(repoRoot, 'scripts', 'smoke-runtime-implementer');

const originalFetch = global.fetch;

function loadScript() {
  delete require.cache[scriptPath];
  return require(scriptPath);
}

function mockFetchJson(payload) {
  global.fetch = async () => ({
    status: 200,
    headers: {
      entries() {
        return [];
      },
    },
    text: async () => JSON.stringify(payload),
  });
}

test('smoke runtime implementer rejects production-like mirror names that only match as substrings', async () => {
  const previousToken = process.env.WORKSHIP_ADMIN_TOKEN;
  const previousRepo = process.env.WORKSHIP_SMOKE_IMPLEMENTER_SAFE_REPO;
  process.env.WORKSHIP_ADMIN_TOKEN = 'test-token';
  process.env.WORKSHIP_SMOKE_IMPLEMENTER_SAFE_REPO = 'release-prod';
  const script = loadScript();
  mockFetchJson([
    { name: 'prod-toybox' },
    { name: 'release-prod' },
    { name: 'sandbox-prod-like' },
  ]);

  try {
    await assert.rejects(
      script.selectRepo('prod-toybox'),
      /refusing to use mirror "prod-toybox"; WORKSHIP_SMOKE_IMPLEMENTER_SAFE_REPO is "release-prod"/,
    );
    await assert.rejects(
      script.selectRepo('sandbox-prod-like'),
      /refusing to use mirror "sandbox-prod-like"; WORKSHIP_SMOKE_IMPLEMENTER_SAFE_REPO is "release-prod"/,
    );
  } finally {
    if (previousToken === undefined) {
      delete process.env.WORKSHIP_ADMIN_TOKEN;
    } else {
      process.env.WORKSHIP_ADMIN_TOKEN = previousToken;
    }
    if (previousRepo === undefined) {
      delete process.env.WORKSHIP_SMOKE_IMPLEMENTER_SAFE_REPO;
    } else {
      process.env.WORKSHIP_SMOKE_IMPLEMENTER_SAFE_REPO = previousRepo;
    }
    global.fetch = originalFetch;
  }
});

test('smoke runtime implementer requires an explicit safe mirror allowlist', async () => {
  const previousToken = process.env.WORKSHIP_ADMIN_TOKEN;
  const previousRepo = process.env.WORKSHIP_SMOKE_IMPLEMENTER_SAFE_REPO;
  process.env.WORKSHIP_ADMIN_TOKEN = 'test-token';
  delete process.env.WORKSHIP_SMOKE_IMPLEMENTER_SAFE_REPO;
  const script = loadScript();

  try {
    await assert.rejects(
      script.selectRepo('anything'),
      /missing WORKSHIP_SMOKE_IMPLEMENTER_SAFE_REPO; set it to the exact disposable mirror name, then pass --repo <same exact name>/,
    );
  } finally {
    if (previousToken === undefined) {
      delete process.env.WORKSHIP_ADMIN_TOKEN;
    } else {
      process.env.WORKSHIP_ADMIN_TOKEN = previousToken;
    }
    if (previousRepo === undefined) {
      delete process.env.WORKSHIP_SMOKE_IMPLEMENTER_SAFE_REPO;
    } else {
      process.env.WORKSHIP_SMOKE_IMPLEMENTER_SAFE_REPO = previousRepo;
    }
    global.fetch = originalFetch;
  }
});

test('smoke runtime implementer accepts an explicitly allowed exact mirror name', async () => {
  const previousToken = process.env.WORKSHIP_ADMIN_TOKEN;
  const previousRepo = process.env.WORKSHIP_SMOKE_IMPLEMENTER_SAFE_REPO;
  process.env.WORKSHIP_ADMIN_TOKEN = 'test-token';
  process.env.WORKSHIP_SMOKE_IMPLEMENTER_SAFE_REPO = 'disposable-mirror';
  const script = loadScript();
  mockFetchJson([
    { name: 'prod-toybox' },
    { name: 'disposable-mirror' },
  ]);

  try {
    const repo = await script.selectRepo('disposable-mirror');
    assert.strictEqual(repo, 'disposable-mirror');
  } finally {
    if (previousToken === undefined) {
      delete process.env.WORKSHIP_ADMIN_TOKEN;
    } else {
      process.env.WORKSHIP_ADMIN_TOKEN = previousToken;
    }
    if (previousRepo === undefined) {
      delete process.env.WORKSHIP_SMOKE_IMPLEMENTER_SAFE_REPO;
    } else {
      process.env.WORKSHIP_SMOKE_IMPLEMENTER_SAFE_REPO = previousRepo;
    }
    global.fetch = originalFetch;
  }
});

test('smoke runtime implementer polls for eventual container stop after waiting-to-publish', async () => {
  const previousToken = process.env.WORKSHIP_ADMIN_TOKEN;
  process.env.WORKSHIP_ADMIN_TOKEN = 'test-token';
  const script = loadScript();
  const calls = [];
  let attempts = 0;

  try {
    await script.waitForContainerStopped('vm-123', {
      timeoutMs: 100,
      pollMs: 0,
      inspect(args) {
        calls.push(args);
        attempts += 1;
        return attempts < 3 ? 'true' : 'false';
      },
    });

    assert.deepStrictEqual(calls, [
      ['inspect', '-f', '{{.State.Running}}', 'vm-123'],
      ['inspect', '-f', '{{.State.Running}}', 'vm-123'],
      ['inspect', '-f', '{{.State.Running}}', 'vm-123'],
    ]);
  } finally {
    if (previousToken === undefined) {
      delete process.env.WORKSHIP_ADMIN_TOKEN;
    } else {
      process.env.WORKSHIP_ADMIN_TOKEN = previousToken;
    }
    global.fetch = originalFetch;
  }
});
