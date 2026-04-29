const test = require('node:test');
const assert = require('node:assert');

const { classifyFailure } = require('../server/task_failure_classifier');

test('classifies Codex context window failures', () => {
  const failure = classifyFailure(`
    ERROR codex_core::compact_remote: remote compaction failed
    model_context_window_tokens=Some(121600)
    "code": "context_length_exceeded"
  `);
  assert.strictEqual(failure.code, 'context-window-exceeded');
  assert.strictEqual(failure.matched, true);
  assert.ok(failure.advice.some((line) => line.includes('Split')));
});

test('classifies stream disconnect failures', () => {
  const failure = classifyFailure('ERROR: stream disconnected before completion');
  assert.strictEqual(failure.code, 'agent-stream-disconnected');
});

test('classifies auth failures', () => {
  const failure = classifyFailure('401 Unauthorized: invalid_grant refresh token rejected');
  assert.strictEqual(failure.code, 'credential-auth-failed');
});

test('falls back for unknown agent failures', () => {
  const failure = classifyFailure('worker agent exec exit=1');
  assert.strictEqual(failure.code, 'agent-failed');
  assert.strictEqual(failure.matched, false);
});

test('empty errors return null classification', () => {
  const failure = classifyFailure('');
  assert.strictEqual(failure.code, null);
  assert.strictEqual(failure.matched, false);
});
