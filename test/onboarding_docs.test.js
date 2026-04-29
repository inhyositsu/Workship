const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

function read(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('onboarding docs keep local Agent CLI as the primary Workship operator path', () => {
  const readme = read('README.md');
  const runtime = read('docs/MAIN_AGENT_RUNTIME.md');
  const localSkills = read('docs/LOCAL_OPERATOR_SKILLS.md');
  const localDocker = read('docs/LOCAL_DOCKER_DEV.md');

  assert.match(readme, /\/setup/);
  assert.match(readme, /\/credential-enrollments/);
  assert.match(readme, /local Agent CLI|本機 Agent CLI/);
  assert.match(readme, /workship-mcp-server/);
  assert.match(readme, /workship \.\.\./);
  assert.match(readme, /Codex \/ Claude Code \/ OpenCode/);
  assert.match(readme, /isolated workers|隔離 worker/i);
  assert.match(readme, /review gate/i);
  assert.match(readme, /Workship Git Repos/);
  assert.match(readme, /docs\/LOCAL_OPERATOR_SKILLS\.md/);
  assert.match(readme, /npm run local:up/);
  assert.match(readme, /WORKSHIP_INSTALL_LANG=en/);
  assert.match(readme, /繁體中文/);
  assert.match(readme, /docker compose up -d --build/);
  assert.match(readme, /missing WORKSHIP_ADMIN_TOKEN/);
  assert.match(readme, /mcp_servers\.workship/);
  assert.match(readme, /Main Agent.*hidden|主要 UI 隱藏/i);
  assert.match(runtime, /\/main-agent/);
  assert.match(localDocker, /After the first admin account is created, open `\/setup`/);
  assert.match(localDocker, /dashboard, Tasks, and Projects/);
  assert.match(localDocker, /docs\/LOCAL_OPERATOR_SKILLS\.md/);
  assert.match(localSkills, /workship-dispatch/);
  assert.match(localSkills, /workship-mcp-server/);
  assert.match(localSkills, /npm run local:up/);
  assert.match(localSkills, /WORKSHIP_INSTALL_LANG=zh/);
  assert.match(localSkills, /install-codex-workship-local/);
  assert.match(localSkills, /install-claude-workship-local/);
  assert.match(localSkills, /install-codex-workship-skills/);
  assert.match(localSkills, /install-claude-workship-skills/);
  assert.match(localSkills, /install-opencode-workship-skills/);
  assert.match(localSkills, /\/setup/);
  assert.match(localSkills, /operate Workship through MCP/);
  assert.match(localSkills, /MCP server process/);
  assert.match(localSkills, /mcp_servers\.workship/);
  assert.match(localSkills, /missing WORKSHIP_ADMIN_TOKEN/);
  assert.match(localDocker, /docs\/LOCAL_OPERATOR_SKILLS\.md/);

  const browserBlockedByLocalSkill = /browser.*must install local skills|install local skills before.*\/setup|install local skills before.*\/main-agent/i;
  assert.ok(!browserBlockedByLocalSkill.test(readme));
  assert.ok(!browserBlockedByLocalSkill.test(localDocker));
});

test('repo ships local Workship operator skills and installer', () => {
  for (const skill of ['workship-dispatch', 'workship-pipeline', 'workship-planner']) {
    assert.ok(fs.existsSync(path.join(ROOT, 'operator-skills/workship', skill, 'SKILL.md')));
  }

  const installers = [
    path.join(ROOT, 'scripts/workship-local-up'),
    path.join(ROOT, 'scripts/install-codex-workship-local'),
    path.join(ROOT, 'scripts/install-claude-workship-local'),
    path.join(ROOT, 'scripts/install-codex-workship-skills'),
    path.join(ROOT, 'scripts/install-claude-workship-skills'),
    path.join(ROOT, 'scripts/install-opencode-workship-skills'),
  ];
  const adminApi = path.join(ROOT, 'scripts/workship-admin-api');
  const mcpServer = path.join(ROOT, 'scripts/workship-mcp-server');

  for (const installer of installers) {
    assert.ok(fs.existsSync(installer));
    assert.ok(fs.statSync(installer).mode & 0o111);
  }
  assert.ok(fs.existsSync(adminApi));
  assert.ok(fs.existsSync(mcpServer));
  assert.ok(fs.statSync(mcpServer).mode & 0o111);
});
