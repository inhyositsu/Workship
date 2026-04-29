// Unit tests for server/sibling_check.js. Pure-function tests; getMirror
// is stubbed per-case to simulate the mirrors table.
//
// Run: node --test test/sibling_check.test.js

const test = require('node:test');
const assert = require('node:assert');

const {
  checkRequiredSiblings,
  buildMissingResponseBody,
  parseRequired,
} = require('../server/sibling_check');

function mirrorsOf(map) {
  // map: { [name]: string[] }  → getMirror stub
  return (name) => {
    if (!Object.prototype.hasOwnProperty.call(map, name)) return null;
    return { required_siblings_json: JSON.stringify(map[name]) };
  };
}

test('parseRequired: happy path + junk', () => {
  assert.deepStrictEqual(parseRequired('["A","B"]'), ['A', 'B']);
  assert.deepStrictEqual(parseRequired(''), []);
  assert.deepStrictEqual(parseRequired(null), []);
  assert.deepStrictEqual(parseRequired('not json'), []);
  assert.deepStrictEqual(parseRequired('{"not":"array"}'), []);
  assert.deepStrictEqual(parseRequired('["A", 42, null, "B"]'), ['A', 'B']);
});

test('ok=true when primary declares nothing', () => {
  const r = checkRequiredSiblings({
    resolvedRepoNames: ['Primary'],
    getMirror: mirrorsOf({ Primary: [] }),
  });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.primary, 'Primary');
  assert.deepStrictEqual(r.required, []);
});

test('ok=true when all declared siblings present', () => {
  const r = checkRequiredSiblings({
    resolvedRepoNames: ['Primary', 'A', 'B'],
    getMirror: mirrorsOf({ Primary: ['A', 'B'] }),
  });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(r.required, ['A', 'B']);
});

test('ok=false when siblings missing; reports primary + required + missing', () => {
  const r = checkRequiredSiblings({
    resolvedRepoNames: ['Primary'],
    getMirror: mirrorsOf({ Primary: ['A', 'B'] }),
  });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.primary, 'Primary');
  assert.deepStrictEqual(r.required, ['A', 'B']);
  assert.deepStrictEqual(r.missing, ['A', 'B']);
});

test('only non-primary declarations are ignored', () => {
  // B declares ['C'], but B is not primary → C not required.
  const r = checkRequiredSiblings({
    resolvedRepoNames: ['Primary', 'B'],
    getMirror: mirrorsOf({ Primary: ['B'], B: ['C'] }),
  });
  assert.strictEqual(r.ok, true);
});

test('unknown primary → ok=true (upstream handles unknown-resources)', () => {
  const r = checkRequiredSiblings({
    resolvedRepoNames: ['Ghost'],
    getMirror: () => null,
  });
  assert.strictEqual(r.ok, true);
});

test('empty / missing resolvedRepoNames → ok=true, no primary', () => {
  for (const input of [undefined, null, [], ['', null]]) {
    const r = checkRequiredSiblings({
      resolvedRepoNames: input,
      getMirror: mirrorsOf({}),
    });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.primary, null);
  }
});

test('buildMissingResponseBody shape', () => {
  const body = buildMissingResponseBody({
    ok: false, primary: 'Primary', required: ['A', 'B'], missing: ['A'],
  });
  assert.strictEqual(body.error, 'missing_sibling_repos');
  assert.strictEqual(body.primary, 'Primary');
  assert.deepStrictEqual(body.required, ['A', 'B']);
  assert.deepStrictEqual(body.missing, ['A']);
  assert.ok(typeof body.hint === 'string' && body.hint.length > 0);
});
