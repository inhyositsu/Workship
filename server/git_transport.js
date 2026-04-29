// Shared git HTTP transport helpers for Workship's control-plane and
// standalone git HTTP service.

const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { ACTIVE_TASK_STATUSES, activeTaskStatusSqlList } = require('./task_status');

const REPOS_DIR = process.env.WORKSHIP_REPOS_DIR
               || path.join(os.homedir(), '.workship/repos');

const REPO_NAME_RE = /^[A-Za-z0-9._-]+(?:\.git)?$/;
const GIT_ACTIVE_TASK_STATUSES = new Set(['dispatching', ...ACTIVE_TASK_STATUSES, 'manual-ready']);

function allowAnonymousGitAccess() {
  return String(process.env.WORKSHIP_GIT_ALLOW_ANON || '').trim() === '1';
}

function parseBasicAuth(hdr) {
  if (!hdr) return null;
  const m = hdr.match(/^Basic\s+(.+)$/);
  if (!m) return null;
  const decoded = Buffer.from(m[1], 'base64').toString();
  const i = decoded.indexOf(':');
  if (i < 0) return null;
  return {
    user: decoded.slice(0, i),
    password: decoded.slice(i + 1),
  };
}

function isPlanReceivePack(url) {
  return /service=git-receive-pack/.test(url) || /\/git-receive-pack(\?|$)/.test(url);
}

function isReceivePack(url) {
  return /service=git-receive-pack/.test(url) || /\/git-receive-pack(\?|$)/.test(url);
}

function normalizeRepoFile(repoFile) {
  if (!repoFile || !REPO_NAME_RE.test(repoFile)) return null;
  return repoFile.endsWith('.git') ? repoFile : `${repoFile}.git`;
}

function checkRepoACL(task, repoFile) {
  const normalized = normalizeRepoFile(repoFile);
  if (!normalized) return false;
  const bareName = normalized.replace(/\.git$/, '');
  const repos = JSON.parse(task.repos_json || '[]');
  return repos.some((r) => r && r.name === bareName);
}

function mirrorExists(db, repoFile) {
  const normalized = normalizeRepoFile(repoFile);
  if (!normalized) return false;
  const bareName = normalized.replace(/\.git$/, '');
  const row = db.prepare('SELECT name FROM mirrors WHERE name = ?').get(bareName);
  return !!row;
}

function setHeader(response, name, value) {
  if (typeof response.set === 'function') {
    response.set(name, value);
    return;
  }
  response.setHeader(name, value);
}

function authorizeGitRequest(db, authorization, requestUrl, repoFile) {
  const normalizedRepoFile = normalizeRepoFile(repoFile);
  if (!normalizedRepoFile) {
    return {
      ok: false,
      statusCode: 400,
      body: 'bad repo name\n',
    };
  }

  const cred = parseBasicAuth(authorization);
  if (!cred?.password) {
    if (allowAnonymousGitAccess() && mirrorExists(db, normalizedRepoFile)) {
      return {
        ok: true,
        anonymous: true,
        remoteUser: 'local-user',
        repoFile: normalizedRepoFile,
      };
    }
    return {
      ok: false,
      statusCode: 401,
      body: 'authentication required\n',
      wwwAuth: 'Basic realm="workship-git"',
    };
  }

  const task = db.prepare(`
    SELECT * FROM tasks
    WHERE token = ?
      AND status IN ('dispatching', ${activeTaskStatusSqlList()}, 'manual-ready')
  `).get(cred.password);
  if (!task) {
    return {
      ok: false,
      statusCode: 403,
      body: 'invalid or expired token\n',
    };
  }

  if (!GIT_ACTIVE_TASK_STATUSES.has(task.status)) {
    return {
      ok: false,
      statusCode: 403,
      body: 'invalid task state\n',
    };
  }

  if (!checkRepoACL(task, normalizedRepoFile)) {
    if (!isReceivePack(requestUrl || '') && mirrorExists(db, normalizedRepoFile)) {
      return {
        ok: true,
        task,
        remoteUser: cred.user || 'worker',
        readonlyMirror: true,
        repoFile: normalizedRepoFile,
      };
    }
    return {
      ok: false,
      statusCode: 403,
      body: 'token not authorized for this repo\n',
    };
  }

  if (task.mode === 'plan' && isPlanReceivePack(requestUrl || '')) {
    return {
      ok: false,
      statusCode: 403,
      body: 'planner task is read-only; push denied\n',
    };
  }

  return {
    ok: true,
    task,
    remoteUser: cred.user || 'worker',
    repoFile: normalizedRepoFile,
  };
}

function runGitHttpBackend(req, res, repoFile, pathInfo, queryString, body, reposDir = REPOS_DIR) {
  let clientClosed = false;
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    GIT_PROJECT_ROOT: reposDir,
    GIT_HTTP_EXPORT_ALL: '1',
    PATH_INFO: pathInfo,
    REQUEST_METHOD: req.method,
    QUERY_STRING: queryString,
    CONTENT_TYPE: req.headers['content-type'] || '',
    CONTENT_LENGTH: String(body.length),
    HTTP_CONTENT_ENCODING: req.headers['content-encoding'] || '',
    HTTP_ACCEPT: req.headers.accept || '',
    HTTP_USER_AGENT: req.headers['user-agent'] || '',
    HTTP_GIT_PROTOCOL: req.headers['git-protocol'] || '',
    REMOTE_USER: req.workshipGitAuth?.remoteUser || req.headers['remote-user'] || 'worker',
    REMOTE_ADDR: req.ip || req.socket?.remoteAddress || '127.0.0.1',
    GIT_HTTP_RECEIVE_PACK: '1',
    WORKSHIP_GIT_LOCAL_USER: req.workshipGitAuth?.anonymous ? '1' : '',
  };

  const child = spawn('git', ['http-backend'], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let buffer = Buffer.alloc(0);
  let headersSent = false;

  function markClientClosed(err) {
    clientClosed = true;
    if (err && !['EPIPE', 'ECONNRESET'].includes(err.code)) {
      console.error('[git-http] response stream error', err);
    }
    if (!child.killed) child.kill('SIGTERM');
  }

  function safeWrite(chunk) {
    if (clientClosed || res.destroyed || res.writableEnded) return false;
    try {
      return res.write(chunk);
    } catch (err) {
      markClientClosed(err);
      return false;
    }
  }

  function safeEnd(chunk) {
    if (clientClosed || res.destroyed || res.writableEnded) return;
    try {
      res.end(chunk);
    } catch (err) {
      markClientClosed(err);
    }
  }

  req.on('aborted', () => markClientClosed());
  req.on('close', () => {
    if (req.aborted && !res.writableEnded) markClientClosed();
  });
  res.on('error', markClientClosed);
  res.socket?.on('error', markClientClosed);

  child.stdin.on('error', (err) => {
    if (!['EPIPE', 'ECONNRESET'].includes(err.code)) {
      console.error('[git-http] stdin error', err);
    }
  });
  child.stdin.end(body);

  child.stdout.on('data', (chunk) => {
    if (clientClosed) return;
    if (headersSent) {
      safeWrite(chunk);
      return;
    }

    buffer = Buffer.concat([buffer, chunk]);
    const splitIdx = buffer.indexOf(Buffer.from('\r\n\r\n'));
    if (splitIdx < 0) return;

    const headerText = buffer.slice(0, splitIdx).toString('utf8');
    const bodyHead = buffer.slice(splitIdx + 4);
    let statusCode = 200;

    for (const line of headerText.split('\r\n')) {
      const m = line.match(/^([^:]+):\s*(.*)$/);
      if (!m) continue;
      const [, name, val] = m;
      if (name.toLowerCase() === 'status') {
        const parsed = parseInt(val, 10);
        if (!Number.isNaN(parsed)) statusCode = parsed;
      } else {
        setHeader(res, name, val);
      }
    }

    res.statusCode = statusCode;
    if (bodyHead.length) safeWrite(bodyHead);
    headersSent = true;
    buffer = null;
  });

  child.stderr.on('data', (d) => {
    console.error('[git-http]', d.toString().trimEnd());
  });

  child.on('error', (err) => {
    console.error('[git-http] spawn error', err);
    if (clientClosed || res.destroyed || res.writableEnded) {
      return;
    }
    if (!res.headersSent) {
      res.writeHead(500);
      safeEnd('git backend error\n');
    } else {
      safeEnd();
    }
  });

  child.on('close', () => {
    if (clientClosed || res.destroyed || res.writableEnded) return;
    if (!headersSent && !res.headersSent) {
      res.writeHead(500);
      safeEnd('git backend produced no output\n');
      return;
    }
    safeEnd();
  });
}

module.exports = {
  REPOS_DIR,
  REPO_NAME_RE,
  allowAnonymousGitAccess,
  authorizeGitRequest,
  checkRepoACL,
  mirrorExists,
  normalizeRepoFile,
  isPlanReceivePack,
  parseBasicAuth,
  runGitHttpBackend,
};
