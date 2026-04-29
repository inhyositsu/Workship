// Read-only tool registry for the chat agent.
//
// Exposes 5 tools that let the LLM browse Workship mirrors (bare git
// repos) and assets (read-only directories):
//   list_mirrors / list_assets / list_tree / read_file / grep
//
// Security model
//   - mirror_name / asset_name are checked against the DB — no free-form
//     paths into the filesystem
//   - all user input (path, ref, pattern) goes via execFile argv (never
//     through a shell) so there's no command-injection surface
//   - asset paths are resolved + prefix-checked against host_path to
//     block traversal
//   - hard caps on file size, tree entries, grep matches, and timeout
//     stop a confused agent from blowing up memory or hanging
//
// Everything runs in-process inside the Workship server — see
// docs/SPEC.md chat section for the blast-radius rationale.

const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { promisify } = require('util');
const { db } = require('../db');

const execFileP = promisify(execFile);

const MAX_FILE_BYTES   = 200 * 1024;   // 200 KB per read_file
const MAX_TREE_ENTRIES = 2000;         // cap list_tree output
const MAX_GREP_MATCHES = 500;          // cap grep output
const EXEC_TIMEOUT_MS  = 10_000;       // per tool shell invocation

function getMirror(name) {
  return db.prepare('SELECT name, local_path, default_branch, github_url FROM mirrors WHERE name = ?').get(name);
}

function getAsset(name) {
  return db.prepare('SELECT name, host_path FROM assets WHERE name = ?').get(name);
}

function clipText(s, maxBytes) {
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= maxBytes) return { text: s, truncated: false };
  return { text: buf.slice(0, maxBytes).toString('utf8') + '\n…[truncated]', truncated: true };
}

// --- mirror-side helpers (run git against the bare repo) ---

async function gitLsTree(mirror, ref, subpath) {
  const args = ['-C', mirror.local_path, 'ls-tree', '-r', '--name-only', ref];
  if (subpath) args.push('--', subpath);
  const { stdout } = await execFileP('git', args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
  const lines = stdout.split('\n').filter(Boolean);
  const truncated = lines.length > MAX_TREE_ENTRIES;
  return { entries: lines.slice(0, MAX_TREE_ENTRIES), total: lines.length, truncated };
}

async function gitShow(mirror, ref, relPath) {
  const args = ['-C', mirror.local_path, 'show', `${ref}:${relPath}`];
  const { stdout } = await execFileP('git', args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: MAX_FILE_BYTES + 1024, encoding: 'utf8' });
  return clipText(stdout, MAX_FILE_BYTES);
}

async function gitLog(mirror, ref, limit, subpath) {
  const n = Math.max(1, Math.min(Number(limit) || 50, 200));
  const args = ['-C', mirror.local_path, 'log',
    `-n${n}`, '--date=short',
    '--pretty=format:%h%x09%ad%x09%an%x09%s',
    ref];
  if (subpath) args.push('--', subpath);
  const { stdout } = await execFileP('git', args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 });
  const commits = stdout.split('\n').filter(Boolean).map(line => {
    const [hash, date, author, ...rest] = line.split('\t');
    return { hash, date, author, subject: rest.join('\t') };
  });
  return { commits, count: commits.length };
}

async function gitGrep(mirror, ref, pattern, subpath) {
  const args = ['-C', mirror.local_path, 'grep', '-n', '-I', '-e', pattern, ref];
  if (subpath) args.push('--', subpath);
  // `git grep` exits 1 on zero matches, which execFile treats as error.
  let stdout = '';
  try {
    ({ stdout } = await execFileP('git', args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }));
  } catch (err) {
    if (err.code === 1 && !err.stderr) return { matches: [], truncated: false };
    throw err;
  }
  const lines = stdout.split('\n').filter(Boolean);
  const truncated = lines.length > MAX_GREP_MATCHES;
  return { matches: lines.slice(0, MAX_GREP_MATCHES), truncated };
}

// --- asset-side helpers (plain filesystem under host_path) ---

function resolveAssetPath(asset, relPath) {
  const abs = path.resolve(asset.host_path, relPath || '.');
  const prefix = path.resolve(asset.host_path) + path.sep;
  const absWithSep = abs + path.sep;
  if (abs !== path.resolve(asset.host_path) && !absWithSep.startsWith(prefix)) {
    throw new Error(`path traversal blocked: ${relPath}`);
  }
  return abs;
}

async function assetListTree(asset, relPath) {
  const root = resolveAssetPath(asset, relPath || '.');
  const entries = [];
  const stack = [root];
  while (stack.length && entries.length < MAX_TREE_ENTRIES + 1) {
    const dir = stack.pop();
    let dirents;
    try {
      dirents = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch { continue; }
    for (const d of dirents) {
      const full = path.join(dir, d.name);
      const rel  = path.relative(asset.host_path, full);
      if (d.isDirectory()) stack.push(full);
      else entries.push(rel);
      if (entries.length >= MAX_TREE_ENTRIES + 1) break;
    }
  }
  const truncated = entries.length > MAX_TREE_ENTRIES;
  return { entries: entries.slice(0, MAX_TREE_ENTRIES).sort(), total: entries.length, truncated };
}

async function assetReadFile(asset, relPath) {
  const abs = resolveAssetPath(asset, relPath);
  const st = await fs.promises.stat(abs);
  if (!st.isFile()) throw new Error(`not a file: ${relPath}`);
  const fh = await fs.promises.open(abs, 'r');
  try {
    const buf = Buffer.alloc(MAX_FILE_BYTES + 1);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const truncated = bytesRead > MAX_FILE_BYTES;
    const text = buf.slice(0, Math.min(bytesRead, MAX_FILE_BYTES)).toString('utf8');
    return { text: truncated ? text + '\n…[truncated]' : text, truncated };
  } finally {
    await fh.close();
  }
}

async function assetGrep(asset, pattern, relPath) {
  const root = resolveAssetPath(asset, relPath || '.');
  // -r recursive, -n line nos, -I skip binary, -E extended regex; pattern via -e
  const args = ['-rnI', '-E', '-e', pattern, root];
  let stdout = '';
  try {
    ({ stdout } = await execFileP('grep', args, { timeout: EXEC_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 }));
  } catch (err) {
    if (err.code === 1) return { matches: [], truncated: false };
    throw err;
  }
  // Strip absolute host_path prefix to keep output repo-relative
  const stripped = stdout.split('\n').filter(Boolean).map(line =>
    line.startsWith(asset.host_path) ? line.slice(asset.host_path.length + 1) : line
  );
  const truncated = stripped.length > MAX_GREP_MATCHES;
  return { matches: stripped.slice(0, MAX_GREP_MATCHES), truncated };
}

// --- tool registry: schema + handler ---

const TOOLS = [
  {
    name: 'list_mirrors',
    description: 'List all Workship git mirrors available for browsing. Returns name, default_branch, and GitHub URL for each.',
    input_schema: { type: 'object', properties: {}, required: [] },
    async run() {
      const rows = db.prepare('SELECT name, default_branch, github_url FROM mirrors ORDER BY name').all();
      return { mirrors: rows };
    },
  },
  {
    name: 'list_assets',
    description: 'List all Workship read-only assets (bulk directories like game resources). Returns name and host_path for each.',
    input_schema: { type: 'object', properties: {}, required: [] },
    async run() {
      const rows = db.prepare('SELECT name, host_path FROM assets ORDER BY name').all();
      return { assets: rows };
    },
  },
  {
    name: 'list_tree',
    description: 'List files recursively in a mirror or asset. For mirrors, pass source="mirror", name=<mirror_name>, optional ref (defaults to default_branch), optional path to scope. For assets, pass source="asset", name=<asset_name>, optional path.',
    input_schema: {
      type: 'object',
      properties: {
        source: { type: 'string', enum: ['mirror', 'asset'] },
        name:   { type: 'string', description: 'mirror name or asset name' },
        path:   { type: 'string', description: 'optional subpath to scope the listing' },
        ref:    { type: 'string', description: 'mirror only: git ref (branch/commit/tag). Defaults to default_branch.' },
      },
      required: ['source', 'name'],
    },
    async run({ source, name, path: subpath, ref }) {
      if (source === 'mirror') {
        const m = getMirror(name);
        if (!m) throw new Error(`unknown mirror: ${name}`);
        return await gitLsTree(m, ref || 'HEAD', subpath);
      }
      if (source === 'asset') {
        const a = getAsset(name);
        if (!a) throw new Error(`unknown asset: ${name}`);
        return await assetListTree(a, subpath);
      }
      throw new Error(`unknown source: ${source}`);
    },
  },
  {
    name: 'read_file',
    description: 'Read a single file from a mirror or asset. Capped at 200KB. For mirrors, supply source="mirror", name, path, optional ref. For assets, supply source="asset", name, path.',
    input_schema: {
      type: 'object',
      properties: {
        source: { type: 'string', enum: ['mirror', 'asset'] },
        name:   { type: 'string' },
        path:   { type: 'string' },
        ref:    { type: 'string' },
      },
      required: ['source', 'name', 'path'],
    },
    async run({ source, name, path: relPath, ref }) {
      if (source === 'mirror') {
        const m = getMirror(name);
        if (!m) throw new Error(`unknown mirror: ${name}`);
        return await gitShow(m, ref || 'HEAD', relPath);
      }
      if (source === 'asset') {
        const a = getAsset(name);
        if (!a) throw new Error(`unknown asset: ${name}`);
        return await assetReadFile(a, relPath);
      }
      throw new Error(`unknown source: ${source}`);
    },
  },
  {
    name: 'git_log',
    description: 'Show recent commit history for a mirror (mirror-only, no asset support). Returns hash / date / author / subject for each commit. Defaults to 50 most recent commits on default_branch.',
    input_schema: {
      type: 'object',
      properties: {
        name:  { type: 'string', description: 'mirror name' },
        ref:   { type: 'string', description: 'git ref (branch/commit/tag). Defaults to default_branch.' },
        limit: { type: 'number', description: 'number of commits to return (max 200, default 50)' },
        path:  { type: 'string', description: 'optional subpath to filter commits that touched this path' },
      },
      required: ['name'],
    },
    async run({ name, ref, limit, path: subpath }) {
      const m = getMirror(name);
      if (!m) throw new Error(`unknown mirror: ${name}`);
      return await gitLog(m, ref || 'HEAD', limit, subpath);
    },
  },
  {
    name: 'grep',
    description: 'Search for a regex pattern across a mirror or asset. Capped at 500 matches. For mirrors uses git grep at the given ref. For assets uses POSIX grep.',
    input_schema: {
      type: 'object',
      properties: {
        source:  { type: 'string', enum: ['mirror', 'asset'] },
        name:    { type: 'string' },
        pattern: { type: 'string', description: 'extended regex pattern' },
        path:    { type: 'string', description: 'optional subpath to scope the search' },
        ref:     { type: 'string' },
      },
      required: ['source', 'name', 'pattern'],
    },
    async run({ source, name, pattern, path: subpath, ref }) {
      if (source === 'mirror') {
        const m = getMirror(name);
        if (!m) throw new Error(`unknown mirror: ${name}`);
        return await gitGrep(m, ref || 'HEAD', pattern, subpath);
      }
      if (source === 'asset') {
        const a = getAsset(name);
        if (!a) throw new Error(`unknown asset: ${name}`);
        return await assetGrep(a, pattern, subpath);
      }
      throw new Error(`unknown source: ${source}`);
    },
  },
];

const TOOL_BY_NAME = Object.fromEntries(TOOLS.map(t => [t.name, t]));

async function executeTool(name, input) {
  const tool = TOOL_BY_NAME[name];
  if (!tool) throw new Error(`unknown tool: ${name}`);
  return await tool.run(input || {});
}

function toolSchemasAnthropic() {
  return TOOLS.map(t => ({
    name: t.name,
    description: t.description,
    input_schema: t.input_schema,
  }));
}

// OpenAI-compatible schema (also used by Ollama /api/chat).
function toolSchemasOpenAI() {
  return TOOLS.map(t => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.input_schema,
    },
  }));
}

const CHAT_AGENT_ROLE_PATH = path.join(__dirname, '..', '..', 'scripts', 'chat-agent-role.md');

function getDefaultAgentSystemPrompt() {
  return fs.readFileSync(CHAT_AGENT_ROLE_PATH, 'utf8').trim();
}

function getAgentSystemPrompt() {
  const { getSetting } = require('../settings');
  const v = (getSetting('agent_system_prompt', '') || '').trim();
  return v || getDefaultAgentSystemPrompt();
}

module.exports = {
  TOOLS,
  executeTool,
  toolSchemasAnthropic,
  toolSchemasOpenAI,
  getDefaultAgentSystemPrompt,
  getAgentSystemPrompt,
};
