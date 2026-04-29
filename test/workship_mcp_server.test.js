const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const SERVER = path.join(ROOT, 'scripts', 'workship-mcp-server');

function encode(message) {
  const json = JSON.stringify(message);
  return `Content-Length: ${Buffer.byteLength(json)}\r\n\r\n${json}`;
}

function encodeLf(message) {
  const json = JSON.stringify(message);
  return `Content-Length: ${Buffer.byteLength(json)}\n\n${json}`;
}

function createReader(proc) {
  let buffer = Buffer.alloc(0);
  const queue = [];
  const waiters = [];

  function drain() {
    while (true) {
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const header = buffer.slice(0, headerEnd).toString('utf8');
      const match = /^Content-Length:\s*(\d+)$/im.exec(header);
      assert.ok(match, `missing Content-Length in ${header}`);
      const length = Number(match[1]);
      const start = headerEnd + 4;
      const end = start + length;
      if (buffer.length < end) return;
      const message = JSON.parse(buffer.slice(start, end).toString('utf8'));
      buffer = buffer.slice(end);
      const waiter = waiters.shift();
      if (waiter) waiter(message);
      else queue.push(message);
    }
  }

  proc.stdout.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    drain();
  });

  return function nextMessage() {
    if (queue.length > 0) return Promise.resolve(queue.shift());
    return new Promise((resolve) => waiters.push(resolve));
  };
}

function createNdjsonReader(proc) {
  let buffer = '';
  const queue = [];
  const waiters = [];

  proc.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    while (buffer.includes('\n')) {
      const index = buffer.indexOf('\n');
      const raw = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!raw) continue;
      const message = JSON.parse(raw);
      const waiter = waiters.shift();
      if (waiter) waiter(message);
      else queue.push(message);
    }
  });

  return function nextMessage() {
    if (queue.length > 0) return Promise.resolve(queue.shift());
    return new Promise((resolve) => waiters.push(resolve));
  };
}

function startAdminServer() {
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      calls.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: raw ? JSON.parse(raw) : null,
      });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/admin/mirrors') {
        res.end(JSON.stringify([{ name: 'ExampleRepo', default_branch: 'main' }]));
        return;
      }
      if (req.url === '/api/admin/tasks/plan') {
        res.end(JSON.stringify({ task_id: 'planner-1', status_url: '/api/admin/tasks/planner-1/status' }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, calls }));
  });
}

test('workship MCP server exposes tools and proxies admin API calls', async () => {
  const { server, calls } = await startAdminServer();
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const proc = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: {
      ...process.env,
      WORKSHIP_URL: baseUrl,
      WORKSHIP_ADMIN_TOKEN: 'secret-token',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const nextMessage = createReader(proc);

  try {
    proc.stdin.write(encode({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
    const init = await nextMessage();
    assert.strictEqual(init.id, 1);
    assert.strictEqual(init.result.serverInfo.name, 'workship');

    proc.stdin.write(encode({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }));
    const list = await nextMessage();
    const toolNames = list.result.tools.map((tool) => tool.name);
    assert.ok(toolNames.includes('workship_list_git_repos'));
    assert.ok(toolNames.includes('workship_create_planner_task'));
    assert.ok(toolNames.includes('workship_admin_request'));

    proc.stdin.write(encode({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'workship_list_git_repos', arguments: {} },
    }));
    const repos = await nextMessage();
    assert.match(repos.result.content[0].text, /ExampleRepo/);
    assert.strictEqual(calls.at(-1).method, 'GET');
    assert.strictEqual(calls.at(-1).url, '/api/admin/mirrors');
    assert.strictEqual(calls.at(-1).auth, 'Bearer secret-token');

    proc.stdin.write(encode({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'workship_create_planner_task',
        arguments: { title: 'Plan auth', brief_md: 'Plan the auth refactor.', resources: ['ExampleRepo'] },
      },
    }));
    const planner = await nextMessage();
    assert.match(planner.result.content[0].text, /planner-1/);
    assert.deepStrictEqual(calls.at(-1).body, {
      title: 'Plan auth',
      brief_md: 'Plan the auth refactor.',
      resources: ['ExampleRepo'],
    });
  } finally {
    proc.kill();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('workship MCP admin escape hatch rejects non-admin paths', async () => {
  const proc = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: {
      ...process.env,
      WORKSHIP_URL: 'http://127.0.0.1:9',
      WORKSHIP_ADMIN_TOKEN: 'secret-token',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const nextMessage = createReader(proc);

  try {
    proc.stdin.write(encode({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'workship_admin_request',
        arguments: { method: 'GET', path: '/api/tasks/not-admin/status' },
      },
    }));
    const reply = await nextMessage();
    assert.strictEqual(reply.id, 1);
    assert.match(reply.error.message, /only \/api\/admin\/\*/);
  } finally {
    proc.kill();
  }
});

test('workship MCP server accepts LF-only message framing', async () => {
  const proc = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: {
      ...process.env,
      WORKSHIP_URL: 'http://127.0.0.1:9',
      WORKSHIP_ADMIN_TOKEN: 'secret-token',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const nextMessage = createReader(proc);

  try {
    proc.stdin.write(encodeLf({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }));
    const reply = await nextMessage();
    assert.strictEqual(reply.id, 1);
    assert.strictEqual(reply.result.serverInfo.name, 'workship');
  } finally {
    proc.kill();
  }
});

test('workship MCP server accepts newline-delimited JSON-RPC framing', async () => {
  const proc = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: {
      ...process.env,
      WORKSHIP_URL: 'http://127.0.0.1:9',
      WORKSHIP_ADMIN_TOKEN: 'secret-token',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const nextMessage = createNdjsonReader(proc);

  try {
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
    const reply = await nextMessage();
    assert.strictEqual(reply.id, 1);
    assert.strictEqual(reply.result.serverInfo.name, 'workship');
  } finally {
    proc.kill();
  }
});
