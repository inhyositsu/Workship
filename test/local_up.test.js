const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const localUp = require(path.join(ROOT, 'scripts/workship-local-up'));

test('local up script exists and documents the host-side compose plus MCP flow', () => {
  const scriptPath = path.join(ROOT, 'scripts/workship-local-up');
  const script = fs.readFileSync(scriptPath, 'utf8');
  assert.ok(fs.statSync(scriptPath).mode & 0o111);
  assert.match(script, /docker', \['compose', 'up', '-d', '--build'\]/);
  assert.match(script, /install-codex-workship-local/);
  assert.match(script, /install-claude-workship-local/);
  assert.match(script, /MCP \/ Skills/);
  assert.match(script, /Choose setup language/);
  assert.match(script, /選擇安裝語言/);
  assert.match(script, /restart the selected Agent CLI/);
});

test('package exposes local:up one-command onboarding', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.strictEqual(pkg.scripts['local:up'], 'node scripts/workship-local-up');
});

test('normalizeAgentSelection accepts codex, claude, both, and skip', () => {
  assert.deepStrictEqual(localUp.normalizeAgentSelection(''), ['codex']);
  assert.deepStrictEqual(localUp.normalizeAgentSelection('codex'), ['codex']);
  assert.deepStrictEqual(localUp.normalizeAgentSelection('claude'), ['claude']);
  assert.deepStrictEqual(localUp.normalizeAgentSelection('both'), ['codex', 'claude']);
  assert.deepStrictEqual(localUp.normalizeAgentSelection('codex,claude'), ['codex', 'claude']);
  assert.deepStrictEqual(localUp.normalizeAgentSelection('skip'), []);
});

test('normalizeLanguage accepts zh and English choices', () => {
  assert.strictEqual(localUp.normalizeLanguage('', { defaultLanguage: 'en' }), 'en');
  assert.strictEqual(localUp.normalizeLanguage('', { defaultLanguage: 'zh' }), 'zh');
  assert.strictEqual(localUp.normalizeLanguage('1'), 'zh');
  assert.strictEqual(localUp.normalizeLanguage('繁體中文'), 'zh');
  assert.strictEqual(localUp.normalizeLanguage('2'), 'en');
  assert.strictEqual(localUp.normalizeLanguage('English'), 'en');
});
