const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const childProcess = require('node:child_process');
const { promisify } = require('node:util');
const { enrollmentTmuxSessionName } = require('../server/credential_enrollment/tmux');

const repoRoot = path.resolve(__dirname, '..');
const dockerPath = path.join(repoRoot, 'server', 'worker_runtimes', 'docker.js');
const dbPath = path.join(repoRoot, 'server', 'db.js');
const settingsPath = path.join(repoRoot, 'server', 'settings.js');

function preload(modulePath, exportsObj) {
  require.cache[modulePath] = {
    id: modulePath,
    filename: modulePath,
    loaded: true,
    exports: exportsObj,
    children: [],
    paths: [],
  };
}

function loadDockerRuntime({
  existingPaths = [],
  npmGlobalRoot = '/usr/lib/node_modules',
  settings = {},
  env = {},
  execFileHandler = null,
} = {}) {
  const execCalls = [];
  const originalExecFile = childProcess.execFile;
  const originalExistsSync = fs.existsSync;
  const originalEnv = new Map();
  const existing = new Set(existingPaths);

  fs.existsSync = (target) => existing.has(target);
  for (const [key, value] of Object.entries(env)) {
    originalEnv.set(key, process.env[key]);
    if (value === undefined || value === null) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  childProcess.execFile = (file, args, opts, cb) => {
    execCalls.push({ file, args, opts });
    if (execFileHandler) {
      const handled = execFileHandler({ file, args, opts, cb, execCalls });
      if (handled) return undefined;
    }
    if (file === 'npm' && args[0] === 'root' && args[1] === '-g') {
      cb(null, `${npmGlobalRoot}\n`, '');
      return;
    }
    if (typeof cb === 'function') {
      cb(null, '', '');
      return;
    }
    return undefined;
  };
  childProcess.execFile[promisify.custom] = (file, args, opts) => new Promise((resolve, reject) => {
    childProcess.execFile(file, args, opts, (err, stdout, stderr) => {
      if (err) {
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    });
  });

  preload(dbPath, {
    db: { prepare: () => ({ get: () => null }) },
    migrate: () => {},
    DB_PATH: ':memory:',
  });
  preload(settingsPath, {
    getSetting: (key, fallback) => (Object.prototype.hasOwnProperty.call(settings, key) ? settings[key] : fallback),
    setSetting: () => {},
  });
  delete require.cache[dockerPath];

  const runtime = require(dockerPath);

  return {
    runtime,
    execCalls,
    restore() {
      childProcess.execFile = originalExecFile;
      fs.existsSync = originalExistsSync;
      for (const [key, value] of originalEnv.entries()) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    },
  };
}

test('docker runtime advertises implementer support', () => {
  const loaded = loadDockerRuntime();
  try {
    assert.strictEqual(loaded.runtime.capabilities.supportsImplementer, true);
    assert.strictEqual(loaded.runtime.capabilities.supportsCredentialEnrollment, true);
    assert.strictEqual(loaded.runtime.capabilities.supportsMainAgent, true);
  } finally {
    loaded.restore();
  }
});

test('docker worker image bakes the bootstrap stub, not stage-2', () => {
  const dockerfile = fs.readFileSync(path.join(repoRoot, 'docker', 'worker.Dockerfile'), 'utf8');
  assert.match(dockerfile, /COPY scripts\/worker-bootstrap-stub\.sh \/usr\/local\/bin\/workship-bootstrap\.sh/);
  assert.doesNotMatch(dockerfile, /^COPY scripts\/worker-bootstrap\.sh \/usr\/local\/bin\/workship-bootstrap\.sh$/m);
});

test('docker spawnTask() returns a prefixed runtime ref', async () => {
  const loaded = loadDockerRuntime();
  try {
    const runtimeRef = await loaded.runtime.spawnTask({
      id: 'task-12345678',
      mode: 'manual',
    });

    assert.strictEqual(runtimeRef, 'docker:workship-task-task-123');
  } finally {
    loaded.restore();
  }
});

test('docker runtime uses compose image and network settings when provided', async () => {
  const loaded = loadDockerRuntime({
    settings: {
      docker_worker_image: 'workship-worker:local',
      docker_network: 'workship_default',
    },
  });
  try {
    await loaded.runtime.spawnTask({
      id: 'task-compose-1',
      mode: 'manual',
    });

    const dockerArgs = loaded.execCalls.at(-1).args;
    assert.ok(dockerArgs.includes('workship-worker:local'));
    assert.ok(dockerArgs.includes('--network'));
    assert.ok(dockerArgs.includes('workship_default'));
  } finally {
    loaded.restore();
  }
});

test('docker spawnTask() uses image-provided codex without host mounts', async () => {
  const loaded = loadDockerRuntime();
  try {
    await loaded.runtime.spawnTask({
      id: 'task-12345678',
      mode: 'implement',
      worker_backend: 'codex',
    });

    assert.strictEqual(loaded.execCalls.length, 2);
    assert.deepStrictEqual(loaded.execCalls[0].args.slice(0, 2), ['rm', '-f']);
    assert.strictEqual(loaded.execCalls[1].file, 'docker');
    assert.deepStrictEqual(loaded.execCalls[1].args.slice(0, 3), ['run', '--detach', '--name']);
    assert.ok(!loaded.execCalls[1].args.some((arg) => String(arg).includes('@openai/codex')));
    assert.ok(!loaded.execCalls[1].args.some((arg) => String(arg).includes('WORKSHIP_CODEX_PACKAGE_ROOT')));
  } finally {
    loaded.restore();
  }
});

test('docker spawnTask() mounts claude for manual claude tasks', async () => {
  const packageRoot = '/usr/lib/node_modules/@anthropic-ai/claude-code';
  const loaded = loadDockerRuntime({
    existingPaths: [
      packageRoot,
      path.join(packageRoot, 'bin', 'claude.exe'),
    ],
  });
  try {
    await loaded.runtime.spawnTask({
      id: 'task-manual-claude',
      mode: 'manual',
      worker_backend: 'claude',
    });

    assert.strictEqual(loaded.execCalls.length, 3);
    assert.deepStrictEqual(loaded.execCalls[0].args.slice(0, 2), ['rm', '-f']);
    assert.strictEqual(loaded.execCalls[1].file, 'npm');
    assert.strictEqual(loaded.execCalls[2].file, 'docker');
    assert.ok(loaded.execCalls[2].args.some((arg) => String(arg).includes(packageRoot)));
    assert.ok(loaded.execCalls[2].args.some((arg) => String(arg).includes('/usr/bin/claude')));
  } finally {
    loaded.restore();
  }
});

test('docker spawnTask() ignores explicit codex package root setting', async () => {
  const loaded = loadDockerRuntime({
    settings: {
      worker_codex_package_root: '/custom/lib/node_modules/@openai/codex',
    },
  });
  try {
    await loaded.runtime.spawnTask({
      id: 'task-abcdef12',
      mode: 'implement',
      worker_backend: 'codex-interactive',
    });

    assert.strictEqual(loaded.execCalls.length, 2);
    assert.deepStrictEqual(loaded.execCalls[0].args.slice(0, 2), ['rm', '-f']);
    assert.strictEqual(loaded.execCalls[1].file, 'docker');
    assert.ok(!loaded.execCalls[1].args.some((arg) => String(arg).includes('@openai/codex')));
    assert.ok(!loaded.execCalls[1].args.some((arg) => String(arg).includes('WORKSHIP_CODEX_PACKAGE_ROOT')));
  } finally {
    loaded.restore();
  }
});

test('docker spawnTask() ignores WORKSHIP_CODEX_PACKAGE_ROOT env override', async () => {
  const loaded = loadDockerRuntime({
    env: {
      WORKSHIP_CODEX_PACKAGE_ROOT: '/env/lib/node_modules/@openai/codex',
    },
  });
  try {
    await loaded.runtime.spawnTask({
      id: 'task-fedcba98',
      mode: 'implement',
      worker_backend: 'codex',
    });

    assert.strictEqual(loaded.execCalls.length, 2);
    assert.deepStrictEqual(loaded.execCalls[0].args.slice(0, 2), ['rm', '-f']);
    assert.strictEqual(loaded.execCalls[1].file, 'docker');
    assert.ok(!loaded.execCalls[1].args.some((arg) => String(arg).includes('@openai/codex')));
    assert.ok(!loaded.execCalls[1].args.some((arg) => String(arg).includes('WORKSHIP_CODEX_PACKAGE_ROOT')));
  } finally {
    loaded.restore();
  }
});

test('docker spawnCredentialEnrollment() starts Codex device-auth login without task tokens', async () => {
  const loaded = loadDockerRuntime();
  try {
    const runtimeRef = await loaded.runtime.spawnCredentialEnrollment({
      sessionId: '12345678-1234-1234-1234-123456789abc',
      providerId: 'codex',
      authPath: '/home/worker/.codex/auth.json',
      loginHint: 'codex login --device-auth',
    });

    assert.strictEqual(runtimeRef, 'docker:workship-enroll-12345678');
    assert.strictEqual(enrollmentTmuxSessionName('12345678-1234-1234-1234-123456789abc'), 'enroll-12345678');
    assert.strictEqual(loaded.execCalls.length, 2);
    assert.deepStrictEqual(loaded.execCalls[0].args.slice(0, 2), ['rm', '-f']);
    assert.strictEqual(loaded.execCalls[1].file, 'docker');
    assert.ok(loaded.execCalls[1].args.includes('--entrypoint'));
    assert.ok(loaded.execCalls[1].args.includes('bash'));
    assert.ok(loaded.execCalls[1].args.some((arg) => String(arg).includes('workship.credential_enrollment_id=12345678-1234-1234-1234-123456789abc')));
    assert.ok(!loaded.execCalls[1].args.some((arg) => String(arg).includes('TASK_TOKEN')));
    assert.ok(!loaded.execCalls[1].args.some((arg) => String(arg).includes('WORKSHIP_ADMIN_TOKEN')));
    const dockerArgs = loaded.execCalls[1].args;
    const imageIndex = dockerArgs.lastIndexOf('workship-worker:manual');
    const entrypointIndex = dockerArgs.indexOf('--entrypoint');
    assert.ok(imageIndex > -1);
    assert.ok(entrypointIndex > -1);
    assert.deepStrictEqual(dockerArgs.slice(entrypointIndex, entrypointIndex + 2), ['--entrypoint', 'bash']);
    assert.deepStrictEqual(dockerArgs.slice(imageIndex + 1, imageIndex + 3), ['-lc', dockerArgs[imageIndex + 2]]);
    assert.match(String(dockerArgs[imageIndex + 2]), /tmux new-session -d -s enroll-12345678 \/bin\/bash -lc "codex login --device-auth"/);
    assert.doesNotMatch(String(dockerArgs[imageIndex + 2]), /workship-enroll-12345678/);
  } finally {
    loaded.restore();
  }
});

test('docker listCredentialEnrollmentRuntimes() returns labeled enrollment containers', async () => {
  const loaded = loadDockerRuntime({
    execFileHandler: ({ file, args, cb }) => {
      if (file === 'docker' && args[0] === 'ps') {
        cb(null, [
          'workship-enroll-12345678\t12345678-1234-1234-1234-123456789abc',
          'workship-enroll-abcdef12\tabcdef12-1234-1234-1234-123456789abc',
          '',
        ].join('\n'), '');
        return true;
      }
      return false;
    },
  });
  try {
    const rows = await loaded.runtime.listCredentialEnrollmentRuntimes();

    assert.deepStrictEqual(rows, [
      {
        runtime_id: 'docker:workship-enroll-12345678',
        session_id: '12345678-1234-1234-1234-123456789abc',
      },
      {
        runtime_id: 'docker:workship-enroll-abcdef12',
        session_id: 'abcdef12-1234-1234-1234-123456789abc',
      },
    ]);
    const dockerArgs = loaded.execCalls[0].args;
    assert.deepStrictEqual(dockerArgs.slice(0, 5), ['ps', '-a', '--filter', 'label=workship.credential_enrollment_id', '--format']);
  } finally {
    loaded.restore();
  }
});

test('docker spawnCredentialEnrollment() uses compose image and network settings when provided', async () => {
  const loaded = loadDockerRuntime({
    settings: {
      docker_worker_image: 'workship-worker:local',
      docker_network: 'workship_default',
    },
  });
  try {
    await loaded.runtime.spawnCredentialEnrollment({
      sessionId: 'abcdef12-1234-1234-1234-123456789abc',
      providerId: 'codex',
      authPath: '/home/worker/.codex/auth.json',
      loginHint: 'codex login --device-auth',
    });

    const dockerArgs = loaded.execCalls.at(-1).args;
    assert.ok(dockerArgs.includes('workship-worker:local'));
    assert.ok(dockerArgs.includes('--network'));
    assert.ok(dockerArgs.includes('workship_default'));
  } finally {
    loaded.restore();
  }
});

test('docker spawnMainAgent() launches an isolated session and projects auth files', async () => {
  const loaded = loadDockerRuntime({
    settings: {
      docker_worker_image: 'workship-worker:local',
      docker_network: 'workship_default',
    },
  });
  try {
    const runtimeRef = await loaded.runtime.spawnMainAgent({
      id: 'main-12345678-1234-1234-1234-123456789abc',
      env: {
        WORKSHIP_URL: 'http://workship.local:3000',
        WORKSHIP_MAIN_AGENT_ID: 'main-12345678-1234-1234-1234-123456789abc',
        WORKSHIP_OPERATOR_TOKEN: 'token-123',
        TASK_TOKEN: 'forbidden-task-token',
        WORKSHIP_ADMIN_TOKEN: 'forbidden-admin-token',
        GITHUB_TOKEN: 'forbidden-gh-token',
      },
      authFiles: [
        { path: '/home/worker/.codex/auth.json', content: '{"auth":"ok"}', mode: '0600' },
      ],
      backendCommand: ['bash', '-lc', 'echo main-agent'],
      sessionName: 'main-12345678',
      helperBundle: 'workship-operator',
    });

    assert.strictEqual(runtimeRef, 'docker:workship-main-main-123');
    assert.strictEqual(loaded.execCalls[0].args.slice(0, 2).join(' '), 'rm -f');

    const runCall = loaded.execCalls.find((call) => call.args[0] === 'run');
    assert.ok(runCall, 'docker run call should exist');
    assert.ok(runCall.args.includes('workship-worker:local'));
    assert.ok(runCall.args.includes('--network'));
    assert.ok(runCall.args.includes('workship_default'));
    assert.ok(runCall.args.includes('workship.main_agent_id=main-12345678-1234-1234-1234-123456789abc'));
    assert.ok(runCall.args.includes('WORKSHIP_MAIN_AGENT_ID=main-12345678-1234-1234-1234-123456789abc'));
    assert.ok(runCall.args.includes('WORKSHIP_OPERATOR_TOKEN=token-123'));
    assert.ok(!runCall.args.some((arg) => String(arg).includes('TASK_TOKEN=')));
    assert.ok(!runCall.args.some((arg) => String(arg).includes('WORKSHIP_ADMIN_TOKEN=')));
    assert.ok(!runCall.args.some((arg) => String(arg).includes('GITHUB_TOKEN=')));
    assert.ok(!runCall.args.includes('--mount'));
    assert.ok(!runCall.args.some((arg) => String(arg).includes('/var/run/docker.sock')));
    assert.ok(!runCall.args.some((arg) => String(arg).includes('workship.db')));
    assert.deepStrictEqual(runCall.args.slice(runCall.args.indexOf('--entrypoint'), runCall.args.indexOf('--entrypoint') + 2), ['--entrypoint', 'bash']);

    const cpCall = loaded.execCalls.find((call) => call.args[0] === 'cp');
    assert.ok(cpCall, 'docker cp call should exist');
    assert.ok(cpCall.args[1].includes('workship-main-main-123'));
    assert.strictEqual(cpCall.args[2], 'workship-main-main-123:/home/worker/.codex/auth.json');

    const tmuxCall = loaded.execCalls.find((call) => call.args.includes('tmux'));
    assert.ok(tmuxCall, 'tmux exec call should exist');
    assert.ok(tmuxCall.args.includes('new-session'));
    assert.ok(tmuxCall.args.includes('-s'));
    assert.ok(tmuxCall.args.includes('main-12345678'));
    assert.ok(tmuxCall.args.includes('bash'));
    assert.ok(tmuxCall.args.includes('-lc'));
    assert.ok(tmuxCall.args.includes('echo main-agent'));
    const startupScript = runCall.args.at(-1);
    assert.match(String(startupScript), /install -d -o worker -g worker \/home\/worker \/home\/worker\/\.tmux \/home\/worker\/\.local\/bin \/home\/worker\/Dev/);
    assert.match(String(startupScript), /exec sleep infinity/);
  } finally {
    loaded.restore();
  }
});

test('docker spawnCredentialEnrollment() starts claude enrollment containers', async () => {
  const loaded = loadDockerRuntime();
  try {
    const runtimeRef = await loaded.runtime.spawnCredentialEnrollment({
      sessionId: '12345678-1234-1234-1234-123456789abc',
      providerId: 'claude',
      authPath: '/home/worker/.claude/.credentials.json',
      loginHint: 'claude',
    });

    assert.strictEqual(runtimeRef, 'docker:workship-enroll-12345678');
    assert.strictEqual(loaded.execCalls.length, 2);
    assert.deepStrictEqual(loaded.execCalls[0].args.slice(0, 2), ['rm', '-f']);
    assert.strictEqual(loaded.execCalls[1].file, 'docker');
    assert.ok(loaded.execCalls[1].args.includes('workship-enroll-12345678'));
    const startupScript = loaded.execCalls[1].args.at(-1);
    assert.ok(String(startupScript).includes('enroll-12345678'));
    assert.ok(String(startupScript).includes('/bin/bash -lc "claude"'));
    assert.ok(String(startupScript).includes('tmux send-keys -t enroll-12345678 Enter'));
    assert.match(String(startupScript), /sleep 2; su - worker -c 'tmux send-keys -t enroll-12345678 Enter'; sleep 2; su - worker -c 'tmux send-keys -t enroll-12345678 Enter'/);
  } finally {
    loaded.restore();
  }
});

test('docker spawnTask() discovers claude from npm root -g', async () => {
  const packageRoot = '/usr/lib/node_modules/@anthropic-ai/claude-code';
  const loaded = loadDockerRuntime({
    existingPaths: [
      packageRoot,
      path.join(packageRoot, 'bin', 'claude.exe'),
    ],
  });
  try {
    await loaded.runtime.spawnTask({
      id: 'task-76543210',
      mode: 'implement',
      worker_backend: 'claude',
    });

    assert.strictEqual(loaded.execCalls.length, 3);
    assert.deepStrictEqual(loaded.execCalls[0].args.slice(0, 2), ['rm', '-f']);
    assert.strictEqual(loaded.execCalls[1].file, 'npm');
    assert.deepStrictEqual(loaded.execCalls[1].args, ['root', '-g']);
    assert.strictEqual(loaded.execCalls[2].file, 'docker');
    assert.ok(loaded.execCalls[2].args.some((arg) => String(arg).includes(packageRoot)));
    assert.ok(loaded.execCalls[2].args.some((arg) => String(arg).includes('/usr/bin/claude')));
  } finally {
    loaded.restore();
  }
});

test('docker spawnTask() honors explicit claude package root setting', async () => {
  const packageRoot = '/custom/lib/node_modules/@anthropic-ai/claude-code';
  const loaded = loadDockerRuntime({
    existingPaths: [
      packageRoot,
      path.join(packageRoot, 'bin', 'claude.exe'),
    ],
    settings: {
      worker_claude_package_root: packageRoot,
    },
  });
  try {
    await loaded.runtime.spawnTask({
      id: 'task-0fedcba9',
      mode: 'implement',
      worker_backend: 'claude',
    });

    assert.strictEqual(loaded.execCalls.length, 2);
    assert.deepStrictEqual(loaded.execCalls[0].args.slice(0, 2), ['rm', '-f']);
    assert.strictEqual(loaded.execCalls[1].file, 'docker');
    assert.ok(loaded.execCalls[1].args.some((arg) => String(arg).includes(packageRoot)));
    assert.ok(loaded.execCalls[1].args.some((arg) => String(arg).includes('/usr/bin/claude')));
  } finally {
    loaded.restore();
  }
});

test('docker spawnTask() honors WORKSHIP_CLAUDE_PACKAGE_ROOT env override', async () => {
  const packageRoot = '/env/lib/node_modules/@anthropic-ai/claude-code';
  const loaded = loadDockerRuntime({
    existingPaths: [
      packageRoot,
      path.join(packageRoot, 'bin', 'claude.exe'),
    ],
    env: {
      WORKSHIP_CLAUDE_PACKAGE_ROOT: packageRoot,
    },
  });
  try {
    await loaded.runtime.spawnTask({
      id: 'task-11223344',
      mode: 'implement',
      worker_backend: 'claude',
    });

    assert.strictEqual(loaded.execCalls.length, 2);
    assert.deepStrictEqual(loaded.execCalls[0].args.slice(0, 2), ['rm', '-f']);
    assert.strictEqual(loaded.execCalls[1].file, 'docker');
    assert.ok(loaded.execCalls[1].args.some((arg) => String(arg).includes(packageRoot)));
    assert.ok(loaded.execCalls[1].args.some((arg) => String(arg).includes('/usr/bin/claude')));
  } finally {
    loaded.restore();
  }
});

test('docker spawnTask() rejects missing claude package roots with checked paths', async () => {
  const loaded = loadDockerRuntime({
    existingPaths: [],
  });
  try {
    await assert.rejects(
      loaded.runtime.spawnTask({
        id: 'task-55667788',
        mode: 'implement',
        worker_backend: 'claude',
      }),
      /docker runtime requires host claude code CLI package for implementer tasks; checked package roots: npm root -g: \/usr\/lib\/node_modules\/@anthropic-ai\/claude-code; known install root: \/opt\/codex-global\/lib\/node_modules\/@anthropic-ai\/claude-code; known install root: \/usr\/local\/lib\/node_modules\/@anthropic-ai\/claude-code; expected a package root containing bin\/claude\.exe/,
    );
  } finally {
    loaded.restore();
  }
});

test('docker spawnTask() rejects unsupported mode values clearly', async () => {
  const loaded = loadDockerRuntime();
  try {
    await assert.rejects(
      loaded.runtime.spawnTask({ id: 'task-1', mode: 'review' }),
      /docker runtime does not support mode=review/,
    );
  } finally {
    loaded.restore();
  }
});

test('docker attachPty() falls back to tmux polling bridge when node-pty cannot spawn', async (t) => {
  let nodePtyPath;
  try {
    nodePtyPath = require.resolve('node-pty');
  } catch {
    t.skip('node-pty is not installed in this environment');
    return;
  }
  const originalNodePty = require.cache[nodePtyPath];
  preload(nodePtyPath, {
    spawn: () => {
      throw new Error('posix_spawnp failed');
    },
  });

  const loaded = loadDockerRuntime({
    execFileHandler: ({ file, args, cb }) => {
      if (file !== 'docker') return false;
      if (args.includes('capture-pane')) {
        cb(null, 'Workship manual VM ready\nworker@container:~/Dev$ ', '');
        return true;
      }
      if (args.includes('send-keys')) {
        cb(null, '', '');
        return true;
      }
      return false;
    },
  });

  try {
    const pty = await loaded.runtime.attachPty('workship-task-test', {
      sessionName: 'task',
      cols: 80,
      rows: 24,
    });
    const data = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for tmux frame')), 1500);
      pty.onData((chunk) => {
        if (!String(chunk).includes('Workship manual VM ready')) return;
        clearTimeout(timer);
        resolve(chunk);
      });
    });

    assert.match(data, /Workship manual VM ready/);
    const resizeCallsBeforeInput = loaded.execCalls.filter((call) => call.args.includes('resize-window'));
    assert.ok(resizeCallsBeforeInput.some((call) => call.args.includes('-x') && call.args.includes('80') && call.args.includes('-y') && call.args.includes('24')));

    pty.resize(132, 35);
    pty.write('echo ok\r');
    await new Promise((resolve) => setTimeout(resolve, 20));
    pty.kill();

    const resizeCalls = loaded.execCalls.filter((call) => call.args.includes('resize-window'));
    assert.ok(resizeCalls.some((call) => call.args.includes('-x') && call.args.includes('132') && call.args.includes('-y') && call.args.includes('35')));
    const sendKeysCalls = loaded.execCalls.filter((call) => call.args.includes('send-keys'));
    assert.ok(sendKeysCalls.some((call) => call.args.includes('-l') && call.args.includes('echo ok')));
    assert.ok(sendKeysCalls.some((call) => call.args.includes('Enter')));
  } finally {
    loaded.restore();
    delete require.cache[nodePtyPath];
    if (originalNodePty) require.cache[nodePtyPath] = originalNodePty;
  }
});
