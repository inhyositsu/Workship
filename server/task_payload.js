// Shared helpers for building worker payload git fields.
//
// Worker git transport is split from Node Express control plane. The payload
// must emit URLs pointing to that service when configured while keeping
// Express /git/* fallback.

const DEFAULT_WORKSHIP_BASE_URL = 'http://127.0.0.1:3000';
const REPO_NAME_RE = /^[A-Za-z0-9._-]+$/;

function trimSlashes(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

function resolveWorkerGitBaseUrl(workshipBaseUrl, getSetting) {
  const envUrl = trimSlashes(process.env.WORKSHIP_GIT_URL);
  if (envUrl) return envUrl;

  if (typeof getSetting === 'function') {
    const configured = trimSlashes(getSetting('worker_git_base_url', ''));
    if (configured) return configured;
  }

  const fallback = trimSlashes(workshipBaseUrl || DEFAULT_WORKSHIP_BASE_URL);
  return `${fallback}/git`;
}

function buildWorkerMirrorUrl(workshipBaseUrl, repo, getSetting) {
  if (!repo || !REPO_NAME_RE.test(repo)) return null;
  const base = resolveWorkerGitBaseUrl(workshipBaseUrl, getSetting);
  return `${base}/${repo}.git`;
}

function normalizeGitRewriteBase(workshipBaseUrl, getSetting) {
  const base = resolveWorkerGitBaseUrl(workshipBaseUrl, getSetting);
  return `${base}/`;
}

function githubOwnersFromMirrorUrls(rows) {
  const owners = new Set();
  for (const row of rows || []) {
    const m = String(row?.github_url || '').match(/github\.com[:/]([^/]+)\//);
    if (m) owners.add(m[1]);
  }
  return [...owners].sort();
}

function buildGitRewritesFromMirrorUrls(rows, workshipBaseUrl, getSetting) {
  const workshipGitBase = normalizeGitRewriteBase(workshipBaseUrl, getSetting);
  return githubOwnersFromMirrorUrls(rows).flatMap((owner) => [
    { from: `https://github.com/${owner}/`, to: workshipGitBase },
    { from: `git@github.com:${owner}/`, to: workshipGitBase },
  ]);
}

module.exports = {
  resolveWorkerGitBaseUrl,
  buildWorkerMirrorUrl,
  normalizeGitRewriteBase,
  githubOwnersFromMirrorUrls,
  buildGitRewritesFromMirrorUrls,
  REPO_NAME_RE,
};
