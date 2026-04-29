const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const installer = require(path.join('..', 'scripts', 'install-codex-workship-local'));

test('upsertCodexWorkshipMcpConfig appends workship section', () => {
  const next = installer.upsertCodexWorkshipMcpConfig('[tui]\nanimations = false\n', {
    workshipUrl: 'http://127.0.0.1:3000',
    adminToken: 'secret-token',
  });

  assert.match(next, /\[tui\]\nanimations = false/);
  assert.match(next, /\[mcp_servers\.workship\]/);
  assert.match(next, /command = "workship-mcp-server"/);
  assert.match(next, /WORKSHIP_ADMIN_TOKEN = "secret-token"/);
});

test('upsertCodexWorkshipMcpConfig replaces existing workship section only', () => {
  const existing = [
    '[mcp_servers.other]',
    'command = "other"',
    '',
    '[mcp_servers.workship]',
    'command = "old"',
    'env = { WORKSHIP_URL = "old", WORKSHIP_ADMIN_TOKEN = "old" }',
    '',
    '[tui]',
    'animations = false',
    '',
  ].join('\n');
  const next = installer.upsertCodexWorkshipMcpConfig(existing, {
    workshipUrl: 'http://localhost:3000',
    adminToken: 'new-token',
  });

  assert.match(next, /\[mcp_servers\.other\]\ncommand = "other"/);
  assert.match(next, /\[mcp_servers\.workship\]\ncommand = "workship-mcp-server"/);
  assert.match(next, /WORKSHIP_ADMIN_TOKEN = "new-token"/);
  assert.doesNotMatch(next, /command = "old"/);
  assert.match(next, /\[tui\]\nanimations = false/);
});

test('tomlString escapes quotes and backslashes', () => {
  assert.strictEqual(installer.tomlString('a"b\\c'), '"a\\"b\\\\c"');
});
