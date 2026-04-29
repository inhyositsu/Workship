// /repos, legacy /mirrors — Workship-managed bare Git repositories.
//
// v0.6 實作:clone / fetch / delete 真跑 git。PAT 是可選的,只在單次
// HTTPS 操作中使用,用完即丟(不存 DB、不存 memory beyond request)。
// 若 github_url 是 SSH URL 且未提供 PAT,會直接使用 Workship host 的 SSH key。

const express = require('express');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { db } = require('../db');

const pExecFile = promisify(execFile);
const APP_ROOT = path.resolve(__dirname, '..', '..');
const REPOS_DIR = process.env.WORKSHIP_REPOS_DIR
               || path.join(os.homedir(), '.workship/repos');

fs.mkdirSync(REPOS_DIR, { recursive: true });

const router = express.Router();

// ---- helpers ---------------------------------------------------------
function sanitizeName(s) {
  return /^[A-Za-z0-9._-]+$/.test(s) ? s : null;
}

// Normalize the required_siblings form payload into a clean, deduped
// string[]. Accepts either a string[] (multi-value checkbox submit) or a
// single string (legacy comma/whitespace-separated text). Entries that
// fail the repo name charset are dropped silently.
function parseRequiredSiblings(raw) {
  if (raw == null) return [];
  const tokens = Array.isArray(raw)
    ? raw
    : (typeof raw === 'string' ? raw.split(/[\s,]+/) : []);
  const seen = new Set();
  const out = [];
  for (const t of tokens) {
    if (typeof t !== 'string') continue;
    const tok = t.trim();
    if (!tok) continue;
    if (!/^[A-Za-z0-9._-]+$/.test(tok)) continue;
    if (seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
  }
  return out;
}

function nowSec() { return Math.floor(Date.now() / 1000); }

function credentialHelperScript() {
  // credential.helper will read TW_PAT from env, avoiding PAT-in-argv.
  return '!f() { echo "username=x-access-token"; echo "password=$TW_PAT"; }; f';
}

function cloneUrlForRequest(githubUrl, pat) {
  if (!pat) return githubUrl;
  const sshMatch = String(githubUrl || '').match(/^git@github\.com:(.+?)(\.git)?$/);
  if (sshMatch) return `https://github.com/${sshMatch[1]}.git`;
  return githubUrl;
}

function gitAuthArgs(pat) {
  return pat ? ['-c', `credential.helper=${credentialHelperScript()}`] : [];
}

function gitAuthEnv(pat) {
  return pat ? { ...process.env, TW_PAT: pat } : process.env;
}

function localPushSourceUrl(name) {
  return `local-push://${name}`;
}

function resolveWorkshipHostPath() {
  const configured = String(process.env.WORKSHIP_HOST_WORKSHIP_PATH || '').trim();
  if (configured) return configured;
  // In Docker images the app lives at /app, which is not a usable host path.
  // Compose should inject WORKSHIP_HOST_WORKSHIP_PATH; keep a clear fallback
  // for non-compose deployments instead of rendering a misleading /app path.
  if (APP_ROOT === '/app') return '<path-to-workship>';
  return APP_ROOT;
}

function resolveUserGitBaseUrl() {
  const configured = String(process.env.WORKSHIP_USER_GIT_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  if (String(process.env.WORKSHIP_GIT_ALLOW_ANON || '').trim() === '1') {
    return 'http://localhost:9418';
  }
  return '';
}

// Pre-receive hook: reject pushes to anything not `refs/heads/task-*`
// unless the push came in over ssh (= Mac admin sync), the local Docker
// import/helper explicitly marks the operation, or the git HTTP service
// accepted an anonymous local-user sync. Worker CT pushes via git-http-backend
// without these markers.
// Non-task refs additionally require fast-forward and can't be deleted.
// SPEC §10.4 — token-per-task 只能推 feature branch;main / release 只開給 Mac。
function preReceiveHook() {
  return `#!/bin/sh
# Installed by Workship.
#  - HTTP push (worker CT via git-http-backend): only refs/heads/task-*
#  - SSH push (Mac admin sync): any ref, fast-forward only, no deletion
#  - Local Docker import / local anonymous Git remote: any ref, fast-forward only, no deletion
ZERO=0000000000000000000000000000000000000000
while read _old _new ref; do
  case "$ref" in
    refs/heads/task-*) : ;;
    *)
      if [ -z "$SSH_CONNECTION" ] && [ "$WORKSHIP_LOCAL_IMPORT" != "1" ] && [ "$WORKSHIP_GIT_LOCAL_USER" != "1" ]; then
        echo "workship: refusing to update $ref without admin/local-user context" >&2
        exit 1
      fi
      if [ "$_new" = "$ZERO" ]; then
        echo "workship: refusing to delete $ref" >&2; exit 1
      fi
      if [ "$_old" != "$ZERO" ] && ! git merge-base --is-ancestor "$_old" "$_new" 2>/dev/null; then
        echo "workship: refusing non-fast-forward update to $ref" >&2; exit 1
      fi
      ;;
  esac
done
`;
}

function installHooks(repoDir) {
  const hookPath = path.join(repoDir, 'hooks', 'pre-receive');
  fs.mkdirSync(path.dirname(hookPath), { recursive: true });
  fs.writeFileSync(hookPath, preReceiveHook(), { mode: 0o755 });
}

async function createEmptyMirror({ name, defaultBranch = 'main', requiredSiblings = [] }) {
  if (!name) throw new Error('name is required');
  const safeName = sanitizeName(name);
  if (!safeName) throw new Error('name 只能含 [A-Za-z0-9._-]');

  const localPath = path.join(REPOS_DIR, `${safeName}.git`);
  const existingRow = db.prepare('SELECT name, local_path FROM mirrors WHERE name = ?').get(safeName);
  if (existingRow) {
    if (!fs.existsSync(existingRow.local_path)) {
      throw new Error(`Git Repo ${safeName} 已登錄,但路徑不存在: ${existingRow.local_path}`);
    }
    installHooks(existingRow.local_path);
    return { name: safeName, localPath: existingRow.local_path, existed: true };
  }

  if (fs.existsSync(localPath)) {
    throw new Error(`Git Repo path already exists: ${localPath}`);
  }

  await pExecFile('git', ['init', '--bare', localPath], { timeout: 60_000 });
  installHooks(localPath);
  const resolvedBranch = String(defaultBranch || 'main').trim() || 'main';
  await pExecFile('git', ['-C', localPath, 'symbolic-ref', 'HEAD', `refs/heads/${resolvedBranch}`]);

  db.prepare(`
    INSERT INTO mirrors
      (name, github_url, local_path, default_branch, last_fetched_at,
       required_siblings_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    safeName,
    localPushSourceUrl(safeName),
    localPath,
    resolvedBranch,
    nowSec(),
    JSON.stringify(parseRequiredSiblings(requiredSiblings)),
  );

  return { name: safeName, localPath, existed: false };
}

function anyActiveTaskReferences(mirrorName) {
  // Quick LIKE — good enough, repos_json is small JSON.
  const nonTerminal = ['draft', 'queued', 'dispatching', 'running',
                       'waiting-to-publish', 'publishing', 'publish-failed',
                       'waiting-review', 'review-failed', 'rejecting', 'merging'];
  const placeholders = nonTerminal.map(() => '?').join(',');
  const row = db.prepare(`
    SELECT COUNT(*) AS c FROM tasks
    WHERE status IN (${placeholders})
      AND repos_json LIKE ?
  `).get(...nonTerminal, `%"${mirrorName}"%`);
  return row.c > 0;
}

// ---- list ------------------------------------------------------------
router.get('/', (req, res) => {
  const rows = db.prepare('SELECT * FROM mirrors ORDER BY name').all().map(r => {
    let siblings = [];
    try {
      const a = JSON.parse(r.required_siblings_json || '[]');
      if (Array.isArray(a)) siblings = a;
    } catch {}
    return { ...r, required_siblings: siblings };
  });
  res.render('mirrors/list', {
    title: 'Git Repos',
    rows,
    workship_host_path: resolveWorkshipHostPath(),
    user_git_base_url: resolveUserGitBaseUrl(),
  });
});

// ---- create + clone --------------------------------------------------
router.post('/', async (req, res) => {
  const { name, github_url, default_branch = 'main', pat, required_siblings } = req.body;
  const trimmedPat = String(pat || '').trim();
  if (!name || !github_url) {
    return res.status(400).send('name / github_url 不能為空');
  }
  const safeName = sanitizeName(name);
  if (!safeName) return res.status(400).send('name 只能含 [A-Za-z0-9._-]');

  const localPath = path.join(REPOS_DIR, `${safeName}.git`);
  if (fs.existsSync(localPath)) {
    return res.status(409).send(`Git Repo ${safeName} 已存在`);
  }

  const cloneUrl = cloneUrlForRequest(github_url, trimmedPat);

  try {
    await pExecFile('git', [
      ...gitAuthArgs(trimmedPat),
      'clone', '--mirror', cloneUrl, localPath,
    ], { env: gitAuthEnv(trimmedPat), timeout: 300_000 });
  } catch (err) {
    // Clean up half-cloned dir on failure
    try { fs.rmSync(localPath, { recursive: true, force: true }); } catch {}
    const msg = (err.stderr || err.message || '').toString();
    console.error('[mirrors] clone failed:', msg);
    return res.status(500).send(
      'clone failed (URL 錯、SSH key 沒權限,或 PAT 沒 repo read 權限):\n' + msg.slice(0, 500)
    );
  }

  installHooks(localPath);

  // Validate default_branch against the cloned repo. If the user-submitted
  // value doesn't match a real ref, fall back to the repo's actual HEAD
  // (symbolic-ref) — typos like "mainmaster" otherwise sit in DB forever
  // and break every downstream tool that trusts mirrors.default_branch.
  const resolvedBranch = await resolveDefaultBranch(localPath, default_branch);

  const siblingsJson = JSON.stringify(parseRequiredSiblings(required_siblings));

  db.prepare(`
    INSERT INTO mirrors
      (name, github_url, local_path, default_branch, last_fetched_at,
       required_siblings_json)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(safeName, github_url, localPath, resolvedBranch, nowSec(), siblingsJson);

  res.redirect('/repos');
});

// ---- create empty Git Repo for local/docker push ---------------------
router.post('/empty', async (req, res) => {
  const { name, default_branch = 'main', required_siblings } = req.body;
  try {
    await createEmptyMirror({
      name,
      defaultBranch: default_branch,
      requiredSiblings: required_siblings,
    });
  } catch (err) {
    return res.status(400).send(err.message || String(err));
  }
  res.redirect('/repos');
});

// ---- edit required_siblings -----------------------------------------
// Keep this lean — no PAT, no git I/O. Just updates the declared deps
// that the dispatch-time sibling check enforces.
router.post('/:name/required-siblings', (req, res) => {
  const name = sanitizeName(req.params.name);
  if (!name) return res.status(400).send('bad name');
  const mirror = db.prepare('SELECT name FROM mirrors WHERE name = ?').get(name);
  if (!mirror) return res.status(404).send('Git Repo not found');
  const siblings = parseRequiredSiblings(req.body?.required_siblings);
  // Don't let a repo declare itself required.
  const cleaned = siblings.filter(s => s !== name);
  db.prepare('UPDATE mirrors SET required_siblings_json = ? WHERE name = ?')
    .run(JSON.stringify(cleaned), name);
  res.redirect('/repos');
});

async function resolveDefaultBranch(localPath, requested) {
  if (requested) {
    try {
      await pExecFile('git', ['-C', localPath, 'rev-parse', '--verify', `refs/heads/${requested}`]);
      return requested;
    } catch { /* fall through to HEAD */ }
  }
  try {
    const { stdout } = await pExecFile('git', ['-C', localPath, 'symbolic-ref', '--short', 'HEAD']);
    return stdout.trim();
  } catch {
    return requested || 'main';
  }
}

// ---- fetch -----------------------------------------------------------
router.post('/:name/fetch', async (req, res) => {
  const name = sanitizeName(req.params.name);
  if (!name) return res.status(400).send('bad name');
  const mirror = db.prepare('SELECT * FROM mirrors WHERE name = ?').get(name);
  if (!mirror) return res.status(404).send('Git Repo not found');

  const pat = String(req.body?.pat || '').trim();

  try {
    await pExecFile('git', [
      '-C', mirror.local_path,
      ...gitAuthArgs(pat),
      'remote', 'update', '--prune',
    ], { env: gitAuthEnv(pat), timeout: 300_000 });
  } catch (err) {
    const msg = (err.stderr || err.message || '').toString();
    console.error('[mirrors] fetch failed:', msg);
    return res.status(500).send('fetch failed:\n' + msg.slice(0, 500));
  }

  db.prepare('UPDATE mirrors SET last_fetched_at = ? WHERE name = ?')
    .run(nowSec(), name);
  res.redirect('/repos');
});

// ---- delete ----------------------------------------------------------
router.post('/:name/delete', (req, res) => {
  const name = sanitizeName(req.params.name);
  if (!name) return res.status(400).send('bad name');
  const mirror = db.prepare('SELECT * FROM mirrors WHERE name = ?').get(name);
  if (!mirror) return res.status(404).send('Git Repo not found');
  if (anyActiveTaskReferences(name)) {
    return res.status(409).send(`尚有 active task 用此 Git Repo — 等它們結束`);
  }
  try { fs.rmSync(mirror.local_path, { recursive: true, force: true }); } catch {}
  db.prepare('DELETE FROM mirrors WHERE name = ?').run(name);
  res.redirect('/repos');
});

module.exports = router;
// Exported for unit tests — checkbox / legacy-text payload normalization.
module.exports.parseRequiredSiblings = parseRequiredSiblings;
module.exports.createEmptyMirror = createEmptyMirror;
module.exports.installHooks = installHooks;
module.exports.localPushSourceUrl = localPushSourceUrl;
module.exports.resolveWorkshipHostPath = resolveWorkshipHostPath;
module.exports.resolveUserGitBaseUrl = resolveUserGitBaseUrl;
