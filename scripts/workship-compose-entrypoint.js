#!/usr/bin/env node

const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const APP_DIR = path.resolve(process.env.WORKSHIP_APP_DIR || process.cwd());

function resolveCommand(argv) {
  const command = argv.slice(2);
  if (command.length > 0) return command;
  return ['node', 'server/index.js'];
}

function resolveSpawnCwd() {
  return APP_DIR;
}

function exitFromChild(code, signal) {
  if (signal) {
    const signalNumber = os.constants?.signals?.[signal];
    process.exit(typeof signalNumber === 'number' ? 128 + signalNumber : 1);
  }
  process.exit(code ?? 0);
}

function resolveOperatorUrl() {
  return String(
    process.env.WORKSHIP_OPERATOR_URL ||
    process.env.WORKSHIP_PUBLIC_URL ||
    process.env.WORKSHIP_URL ||
    'http://127.0.0.1:3000'
  ).replace(/\/+$/, '');
}

function formatCodexConfigSnippet({ workshipUrl, adminToken }) {
  const token = String(adminToken || '<admin token>');
  return [
    '[mcp_servers.workship]',
    'command = "workship-mcp-server"',
    `env = { WORKSHIP_URL = "${workshipUrl}", WORKSHIP_ADMIN_TOKEN = "${token}" }`,
  ].join('\n');
}

function formatOperatorSetupMessage(seed, options = {}) {
  const workshipUrl = String(options.workshipUrl || resolveOperatorUrl()).replace(/\/+$/, '');
  const settingsUrl = `${workshipUrl}/settings`;
  const lines = [
    '[workship-compose] operator setup',
    `[workship-compose]   Workship URL: ${workshipUrl}`,
  ];

  if (seed.adminTokenGenerated) {
    lines.push(`[workship-compose]   generated WORKSHIP_ADMIN_TOKEN: ${seed.adminToken}`);
    lines.push('[workship-compose]   paste this into Codex config and restart Codex:');
    for (const line of formatCodexConfigSnippet({
      workshipUrl,
      adminToken: seed.adminToken,
    }).split('\n')) {
      lines.push(`[workship-compose]     ${line}`);
    }
  } else {
    lines.push('[workship-compose]   admin_token already exists; not printing it again.');
    lines.push(`[workship-compose]   copy it from ${settingsUrl} if your local Agent CLI needs WORKSHIP_ADMIN_TOKEN.`);
  }

  return lines.join('\n');
}

async function main() {
  const { db, migrate } = require(path.join(APP_DIR, 'server/db'));
  const { seedComposeSettings } = require(path.join(APP_DIR, 'scripts/workship-compose-settings'));
  migrate();
  const seed = seedComposeSettings(db, {
    adminToken: process.env.WORKSHIP_ADMIN_TOKEN,
    dockerWorkerImage: process.env.WORKSHIP_DOCKER_WORKER_IMAGE,
    dockerNetwork: process.env.WORKSHIP_COMPOSE_NETWORK || process.env.WORKSHIP_DOCKER_NETWORK,
  });

  for (const row of seed.settings) {
    if (row.status === 'inserted' || row.status === 'updated') {
      console.log(`[workship-compose] ${row.key} ${row.status}`);
    }
  }
  if (seed.adminTokenGenerated) {
    console.log(`[workship-compose] generated admin_token=${seed.adminToken}`);
  }
  console.log(formatOperatorSetupMessage(seed));

  const command = resolveCommand(process.argv);
  const child = spawn(command[0], command.slice(1), {
    cwd: resolveSpawnCwd(),
    env: process.env,
    stdio: 'inherit',
  });

  const terminate = (signal) => {
    if (!child.killed) {
      child.kill(signal);
    }
  };

  process.on('SIGTERM', () => terminate('SIGTERM'));
  process.on('SIGINT', () => terminate('SIGINT'));
  process.on('exit', () => terminate('SIGTERM'));

  child.on('error', (err) => {
    console.error('[workship-compose] child process error:', err.message || String(err));
    process.exit(1);
  });
  child.on('exit', exitFromChild);
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[workship-compose] startup failed:', err.message || String(err));
    process.exit(1);
  });
}

module.exports = {
  formatCodexConfigSnippet,
  formatOperatorSetupMessage,
  resolveOperatorUrl,
  resolveCommand,
  resolveSpawnCwd,
};
