const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const script = path.join(__dirname, '..', 'scripts', 'workship-dispatch-plan');

test('workship-dispatch-plan reads markdown from stdin and JSON-encodes payload', () => {
  const plan = [
    '## Context',
    '',
    'PLAN with `backticks`, single quotes, and ${literal}.',
    '',
    '```js',
    "console.log('ok');",
    '```',
    '',
  ].join('\n');
  const mockFetch = `
    global.fetch = async (url, opts) => {
      const body = JSON.parse(opts.body);
      if (url !== 'https://workship.example/api/admin/tasks') throw new Error(url);
      if (opts.headers.authorization !== 'Bearer test-token') throw new Error('bad auth');
      if (body.title !== 'Test dispatch') throw new Error('bad title');
      if (body.resources.join(',') !== 'Workship,TRA') throw new Error('bad resources');
      if (body.plan_md !== ${JSON.stringify(plan)}) throw new Error('bad plan');
      return new Response(JSON.stringify({
        task_id: 'task-1',
        status_url: '/api/admin/tasks/task-1/status',
        ui_url: '/tasks/task-1',
        classified: { repos: body.resources, mounts: [], unknown: [] },
      }), { status: 200 });
    };
  `;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workship-dispatch-plan-'));
  const preload = path.join(tmpDir, 'mock-fetch.js');
  fs.writeFileSync(preload, mockFetch);
  const result = spawnSync(process.execPath, [
    '--require', preload,
    script,
    '--title', 'Test dispatch',
    '--resource', 'Workship',
    '--resource', 'TRA',
  ], {
    input: plan,
    encoding: 'utf8',
    env: {
      ...process.env,
      WORKSHIP_URL: 'https://workship.example',
      WORKSHIP_ADMIN_TOKEN: 'test-token',
    },
  });
  fs.rmSync(tmpDir, { recursive: true, force: true });
  assert.strictEqual(result.status, 0, result.stderr);
  assert.match(result.stdout, /task_id: task-1/);
});
