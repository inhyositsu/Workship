#!/usr/bin/env node
// Standalone Workship git HTTP service.
//
// This process serves smart HTTP for worker clone/fetch/push directly from
// ~/.workship/repos/*.git without going through the Express control plane.
// It shares auth + git-http handling with server/routes/git.js via
// server/git_transport.js.

const http = require('node:http');
const path = require('node:path');
const { URL } = require('node:url');
const { db } = require('../server/db');
const { installHooks } = require('../server/routes/mirrors');
const {
  REPOS_DIR,
  authorizeGitRequest,
  normalizeRepoFile,
  runGitHttpBackend,
} = require('../server/git_transport');

function trimSlashes(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

function resolvePort() {
  const envPort = process.env.WORKSHIP_GIT_HTTP_PORT || process.env.GIT_MIRROR_PORT;
  if (envPort) {
    const parsed = Number(envPort);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }

  const row = db.prepare("SELECT value FROM settings WHERE key='git_mirror_port'").get();
  if (row?.value) {
    const parsed = Number(row.value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 9418;
}

function normalizePathPrefix(raw) {
  const trimmed = trimSlashes(raw);
  if (!trimmed || trimmed === '/') return '';
  return `/${trimmed}`;
}

const REPO_RE = /^\/([A-Za-z0-9._-]+(?:\.git)?)(\/.*)?$/;
const PATH_PREFIX = normalizePathPrefix(process.env.WORKSHIP_GIT_HTTP_PREFIX || '');

const host = process.env.WORKSHIP_GIT_HTTP_HOST || '0.0.0.0';
const port = resolvePort();

function resolveHttpPath(urlPath) {
  let path = urlPath || '/';
  if (PATH_PREFIX && path.startsWith(PATH_PREFIX)) {
    path = path.slice(PATH_PREFIX.length) || '/';
  }
  if (!path.startsWith('/')) path = `/${path}`;
  const m = path.match(REPO_RE);
  if (!m) return null;
  const repoFile = normalizeRepoFile(m[1]);
  if (!repoFile) return null;
  return {
    repoFile,
    pathInfo: `/${repoFile}${m[2] || '/'}`,
  };
}

function send(res, statusCode, body = null) {
  if (res.headersSent) return;
  res.statusCode = statusCode;
  res.setHeader('content-type', 'text/plain; charset=utf-8');
  res.end(body == null ? '' : String(body));
}

function handleRequest(req, res) {
  if (req.url == null) {
    return send(res, 400, 'bad request\n');
  }

  const fullUrl = new URL(req.url, 'http://localhost');
  const normalized = resolveHttpPath(fullUrl.pathname);
  if (!normalized) {
    return send(res, 404, 'not found\n');
  }
  const { repoFile, pathInfo } = normalized;

  const auth = authorizeGitRequest(
    db,
    req.headers.authorization || '',
    `${fullUrl.pathname}${fullUrl.search || ''}`,
    repoFile,
  );

  if (!auth.ok) {
    if (auth.statusCode === 401) {
      res.setHeader('WWW-Authenticate', auth.wwwAuth || 'Basic realm="workship-git"');
    }
    return send(res, auth.statusCode || 400, auth.body || 'bad request\n');
  }

  req.task = auth.task;
  req.workshipGitAuth = auth;
  if (auth.anonymous) {
    installHooks(path.join(REPOS_DIR, repoFile));
  }

  const chunks = [];
  req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
  req.on('error', (err) => {
    console.error('[git-http-service] request error', err);
    send(res, 500, 'git request error\n');
  });
  req.on('end', () => {
    const body = Buffer.concat(chunks.length ? chunks : [Buffer.alloc(0)]);
    runGitHttpBackend(
      req,
      res,
      repoFile,
      pathInfo,
      fullUrl.search ? fullUrl.search.slice(1) : '',
      body,
    );
  });
}

const server = http.createServer((req, res) => {
  try {
    handleRequest(req, res);
  } catch (err) {
    console.error('[git-http-service] unhandled', err);
    send(res, 500, 'git service error\n');
  }
});

server.listen(port, host, () => {
  console.log(`[git-http-service] listening on http://${host}:${port}`);
});

server.on('error', (err) => {
  console.error('[git-http-service] server error', err);
  process.exit(1);
});
