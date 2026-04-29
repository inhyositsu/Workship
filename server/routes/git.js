// /git/*  — serve Workship's bare mirrors over HTTP via git-http-backend CGI.
//
// Worker CT 從這邊 clone + push。Auth:HTTP Basic `worker:<TASK_TOKEN>`
// (per SPEC §10.4)。Access control:token 必須屬於一個 task,且 task
// repos_json 必須包含這個 repo 名。
//
// Git side:不用安裝額外套件。`git` 有內建 `git http-backend` CGI,
// 把 HTTP request/response 對接上去即可。支援 smart HTTP(clone / fetch /
// push),GitHub / GitLab / Gitea 底下也是這個。

const express = require('express');
const path = require('node:path');
const { db } = require('../db');
const { installHooks } = require('./mirrors');
const { authorizeGitRequest, REPO_NAME_RE, REPOS_DIR, normalizeRepoFile, runGitHttpBackend } = require('../git_transport');

const router = express.Router();

const ROUTE_RE = /^\/([A-Za-z0-9._-]+(?:\.git)?)(\/.*)?$/;

router.use(ROUTE_RE, (req, res) => {
  const repoFile = normalizeRepoFile(req.params[0]);
  const cgiTail = req.params[1] || '/';
  const auth = authorizeGitRequest(db, req.headers.authorization, req.url, repoFile);

  if (!REPO_NAME_RE.test(repoFile) || !auth.ok) {
    if (auth.statusCode === 401) {
      res.set('WWW-Authenticate', auth.wwwAuth || 'Basic realm="workship-git"');
    }
    return res.status(auth.statusCode || 400).send(auth.body || 'bad repo name\n');
  }

  req.task = auth.task;
  req.workshipGitAuth = auth;
  if (auth.anonymous) {
    installHooks(path.join(REPOS_DIR, repoFile));
  }

  // Compose CGI environment per git-http-backend's contract.
  const pathInfo = `/${auth.repoFile || repoFile}${cgiTail}`;
  const [, queryString = ''] = req.url.split('?');

  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('error', (err) => {
    console.error('[git-http] request error', err);
    if (!res.headersSent) {
      res.status(500).send('git request error\n');
    }
  });
  req.on('end', () => {
    const body = chunks.length ? Buffer.concat(chunks) : Buffer.alloc(0);
    runGitHttpBackend(req, res, repoFile, pathInfo, queryString, body);
  });
});

module.exports = router;
