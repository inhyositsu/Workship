const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const installer = require(path.join('..', 'scripts', 'install-claude-workship-local'));

test('buildClaudeMcpAddArgs configures user-scope stdio server with env', () => {
  const args = installer.buildClaudeMcpAddArgs({
    workshipUrl: 'https://workship.example.test',
    adminToken: 'secret-token',
  });

  assert.deepStrictEqual(args, [
    'mcp',
    'add',
    '--scope',
    'user',
    '--transport',
    'stdio',
    'workship',
    '--env',
    'WORKSHIP_URL=https://workship.example.test',
    '--env',
    'WORKSHIP_ADMIN_TOKEN=secret-token',
    '--',
    'workship-mcp-server',
  ]);
});
