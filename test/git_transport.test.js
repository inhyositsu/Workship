// Unit tests for shared git transport auth decisions.
// Ensures the standalone service and Express /git fallback stay behaviorally aligned.

const test = require('node:test');
const assert = require('node:assert');
const {
  authorizeGitRequest,
  parseBasicAuth,
  isPlanReceivePack,
  checkRepoACL,
  mirrorExists,
  normalizeRepoFile,
} = require('../server/git_transport');

function auth(token, user = 'worker') {
  return `Basic ${Buffer.from(`${user}:${token}`).toString('base64')}`;
}

const tasks = [
  { id: 't1', token: 'active-token', status: 'dispatching', mode: 'implement', repos_json: '[{"name":"ExamplePackets"},{"name":"ExampleResources"}]' },
  { id: 't2', token: 'plan-token', status: 'running', mode: 'plan', repos_json: '[{"name":"PlanRepo"}]' },
  { id: 't3', token: 'stopped-token', status: 'waiting-to-publish', mode: 'implement', repos_json: '[{"name":"ExamplePackets"}]' },
  { id: 't4', token: 'coding-token', status: 'coding', mode: 'implement', repos_json: '[{"name":"ExamplePackets"}]' },
  { id: 't5', token: 'reviewing-token', status: 'reviewing', mode: 'implement', repos_json: '[{"name":"ExamplePackets"}]' },
];

const taskByToken = new Map(tasks.map((task) => [task.token, task]));

const db = {
  prepare(statement) {
    return {
      get(arg) {
        if (statement.includes('SELECT * FROM tasks') && statement.includes('token = ?')) {
          const task = taskByToken.get(arg);
          if (!task) return null;
          if (!['dispatching', 'running', 'coding', 'reviewing'].includes(task.status)) return null;
          return task;
        }
        if (statement.includes('SELECT name FROM mirrors WHERE name = ?')) {
          return ['ExamplePackets', 'ExampleResources', 'PlanRepo', 'ThirdParty'].includes(arg)
            ? { name: arg }
            : null;
        }
        if (statement.includes("SELECT * FROM tasks WHERE id = 't1'")) {
          return taskByToken.get('active-token');
        }
        throw new Error(`Unexpected prepared statement in test stub: ${statement}`);
      },
    };
  },
};

test('parseBasicAuth decodes user/password', () => {
  const parsed = parseBasicAuth(auth('abc', 'worker'));
  assert.deepStrictEqual(parsed, { user: 'worker', password: 'abc' });
});

test('authorizeGitRequest requires basic auth', () => {
  delete process.env.WORKSHIP_GIT_ALLOW_ANON;
  const result = authorizeGitRequest(db, '', 'GET /ExamplePackets.git/info/refs', 'ExamplePackets.git');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.statusCode, 401);
});

test('authorizeGitRequest allows anonymous access when explicitly enabled', () => {
  process.env.WORKSHIP_GIT_ALLOW_ANON = '1';
  try {
    const result = authorizeGitRequest(db, '', '/ExamplePackets.git/info/refs?service=git-upload-pack', 'ExamplePackets.git');
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.anonymous, true);
    assert.strictEqual(result.remoteUser, 'local-user');
    assert.strictEqual(result.repoFile, 'ExamplePackets.git');
  } finally {
    delete process.env.WORKSHIP_GIT_ALLOW_ANON;
  }
});

test('authorizeGitRequest rejects anonymous access for unknown repos', () => {
  process.env.WORKSHIP_GIT_ALLOW_ANON = '1';
  try {
    const result = authorizeGitRequest(db, '', '/Missing.git/info/refs?service=git-upload-pack', 'Missing.git');
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.statusCode, 401);
  } finally {
    delete process.env.WORKSHIP_GIT_ALLOW_ANON;
  }
});

test('authorizeGitRequest rejects task not active', () => {
  const result = authorizeGitRequest(db, auth('stopped-token'), 'GET /ExamplePackets.git/info/refs', 'ExamplePackets.git');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.statusCode, 403);
  assert.strictEqual(result.body, 'invalid or expired token\n');
});

test('authorizeGitRequest allows read-only access to registered submodule mirrors', () => {
  const result = authorizeGitRequest(
    db,
    auth('active-token'),
    '/ThirdParty.git/info/refs?service=git-upload-pack',
    'ThirdParty.git'
  );
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.readonlyMirror, true);
});

test('authorizeGitRequest allows active coding/reviewing task phases', () => {
  for (const token of ['coding-token', 'reviewing-token']) {
    const result = authorizeGitRequest(
      db,
      auth(token),
      '/ExamplePackets.git/info/refs?service=git-upload-pack',
      'ExamplePackets.git'
    );
    assert.strictEqual(result.ok, true);
  }
});

test('authorizeGitRequest accepts GitHub submodule URLs without .git suffix', () => {
  const result = authorizeGitRequest(
    db,
    auth('active-token'),
    '/ThirdParty/info/refs?service=git-upload-pack',
    'ThirdParty'
  );
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.readonlyMirror, true);
  assert.strictEqual(result.repoFile, 'ThirdParty.git');
});

test('authorizeGitRequest rejects push to repo outside task resources', () => {
  const result = authorizeGitRequest(
    db,
    auth('active-token'),
    '/ThirdParty.git/git-receive-pack',
    'ThirdParty.git'
  );
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.statusCode, 403);
  assert.match(result.body, /token not authorized for this repo/);
});

test('authorizeGitRequest rejects missing repo ACL and unknown mirror', () => {
  const result = authorizeGitRequest(db, auth('active-token'), 'GET /ExamplePackets.git/info/refs', 'MissingRepo.git');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.statusCode, 403);
  assert.match(result.body, /token not authorized for this repo/);
});

test('authorizeGitRequest denies plan receive-pack', () => {
  const result = authorizeGitRequest(
    db,
    auth('plan-token'),
    '/PlanRepo.git/git-receive-pack',
    'PlanRepo.git',
  );
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.statusCode, 403);
  assert.strictEqual(result.body, 'planner task is read-only; push denied\n');
});

test('authorizeGitRequest allows plan upload-pack', () => {
  const result = authorizeGitRequest(
    db,
    auth('plan-token'),
    '/PlanRepo.git/info/refs?service=git-upload-pack',
    'PlanRepo.git',
  );
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.task.id, 't2');
});

test('isPlanReceivePack detects receive-pack requests', () => {
  assert.ok(isPlanReceivePack('/x/git-receive-pack'));
  assert.ok(isPlanReceivePack('service=git-receive-pack'));
  assert.ok(!isPlanReceivePack('/x/git-upload-pack'));
});

test('checkRepoACL matches mirror name in repos_json', () => {
  const task = db.prepare("SELECT * FROM tasks WHERE id = 't1'").get();
  assert.strictEqual(checkRepoACL(task, 'ExamplePackets.git'), true);
  assert.strictEqual(checkRepoACL(task, 'ExamplePackets'), true);
  assert.strictEqual(checkRepoACL(task, 'Missing.git'), false);
});

test('mirrorExists checks registered mirror names', () => {
  assert.strictEqual(mirrorExists(db, 'ThirdParty.git'), true);
  assert.strictEqual(mirrorExists(db, 'ThirdParty'), true);
  assert.strictEqual(mirrorExists(db, 'Missing.git'), false);
});

test('normalizeRepoFile appends missing .git suffix', () => {
  assert.strictEqual(normalizeRepoFile('ThirdParty'), 'ThirdParty.git');
  assert.strictEqual(normalizeRepoFile('ThirdParty.git'), 'ThirdParty.git');
  assert.strictEqual(normalizeRepoFile('bad/repo'), null);
});
