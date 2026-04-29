// Unit tests for the required_siblings form parser exposed by
// server/routes/mirrors.js. Covers both form shapes:
//   - string[]  — multi-value checkbox submit (express.urlencoded extended)
//   - string    — single checkbox OR legacy free-text entry
//
// Loading the router pulls in ../db and better-sqlite3, which is heavy for
// a pure-function test — we pre-populate require.cache with a fake db
// module so the side effects don't touch disk.

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const DB_MODULE_PATH = path.resolve(__dirname, '..', 'server', 'db.js');
require.cache[DB_MODULE_PATH] = {
  id: DB_MODULE_PATH, filename: DB_MODULE_PATH, loaded: true,
  exports: { db: { prepare: () => ({ all: () => [], get: () => null, run: () => {} }) } },
  children: [], paths: [],
};

const {
  parseRequiredSiblings,
  localPushSourceUrl,
  resolveWorkshipHostPath,
} = require('../server/routes/mirrors');

test('array form (multi-checkbox submit)', () => {
  assert.deepStrictEqual(
    parseRequiredSiblings(['ExampleResources', 'ExamplePackets']),
    ['ExampleResources', 'ExamplePackets'],
  );
});

test('array form dedupes and strips blanks', () => {
  assert.deepStrictEqual(
    parseRequiredSiblings(['A', '', 'A', 'B', '  ', 'B']),
    ['A', 'B'],
  );
});

test('array form drops invalid charset entries', () => {
  assert.deepStrictEqual(
    parseRequiredSiblings(['OK', 'bad name', '../evil', 'Also-OK.1']),
    ['OK', 'Also-OK.1'],
  );
});

test('string form (legacy comma/whitespace text)', () => {
  assert.deepStrictEqual(
    parseRequiredSiblings('ExampleResources, ExamplePackets  NoDeps'),
    ['ExampleResources', 'ExamplePackets', 'NoDeps'],
  );
});

test('undefined / null / empty → []', () => {
  assert.deepStrictEqual(parseRequiredSiblings(undefined), []);
  assert.deepStrictEqual(parseRequiredSiblings(null), []);
  assert.deepStrictEqual(parseRequiredSiblings(''), []);
  assert.deepStrictEqual(parseRequiredSiblings([]), []);
});

test('non-string array entries ignored', () => {
  assert.deepStrictEqual(
    parseRequiredSiblings(['OK', 42, null, undefined, { bad: 1 }, 'Also']),
    ['OK', 'Also'],
  );
});

test('local push mirrors use a non-GitHub source marker', () => {
  assert.strictEqual(localPushSourceUrl('MyRepo'), 'local-push://MyRepo');
});

test('workship host path can be supplied from compose env', () => {
  const previous = process.env.WORKSHIP_HOST_WORKSHIP_PATH;
  process.env.WORKSHIP_HOST_WORKSHIP_PATH = '/tmp/workship-clean';
  try {
    assert.strictEqual(resolveWorkshipHostPath(), '/tmp/workship-clean');
  } finally {
    if (previous === undefined) delete process.env.WORKSHIP_HOST_WORKSHIP_PATH;
    else process.env.WORKSHIP_HOST_WORKSHIP_PATH = previous;
  }
});
