// Publish flow — take a task in waiting-to-publish / publish-failed,
// push its feature branches from Workship mirror → GitHub + open draft PRs
// + post inline review comments for Critical/High/Medium findings。
//
// 呼叫者 hold PAT;本模組收 PAT 進 env var 走 git,PAT 不進 argv / log。
// 任何 step 失敗 → 整個 publish 失敗,task 進 publish-failed。

const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { db } = require('./db');
const dispatcher = require('./dispatcher');

const pExecFile = promisify(execFile);

function credentialHelperScript() {
  return '!f() { echo "username=x-access-token"; echo "password=$TW_PAT"; }; f';
}

function parseGithubOwnerRepo(url) {
  // Handle both ssh and https GitHub URLs
  const m = url.match(/github\.com[:/]([^/]+)\/(.+?)(\.git)?$/);
  if (!m) return null;
  return { owner: m[1], repo: m[2] };
}

function httpsCloneUrl(githubUrl) {
  const sshMatch = githubUrl.match(/^git@github\.com:(.+?)(\.git)?$/);
  if (sshMatch) return `https://github.com/${sshMatch[1]}.git`;
  return githubUrl;
}

async function branchHeadSha(mirrorPath, branch) {
  const { stdout } = await pExecFile('git', [
    '-C', mirrorPath, 'rev-parse', `refs/heads/${branch}`,
  ]);
  return stdout.trim();
}

async function pushBranchToGitHub(mirrorPath, branch, githubUrl, pat) {
  const url = httpsCloneUrl(githubUrl);
  const env = { ...process.env, TW_PAT: pat };
  // Force-with-lease: on re-publish of an existing PR branch, allow
  // updating remote ref safely (fails if remote has commits we don't
  // have in our mirror — which shouldn't happen since mirror is SoT,
  // but protects against concurrent pushes).
  await pExecFile('git', [
    '-C', mirrorPath,
    '-c', `credential.helper=${credentialHelperScript()}`,
    'push', '--force-with-lease', url,
    `refs/heads/${branch}:refs/heads/${branch}`,
  ], { env, timeout: 300_000 });
}

// Find an open PR on GitHub for head branch. Returns {number, html_url}
// or null. Used to make publish idempotent across revise iterations.
async function findOpenPr(owner, repo, branch, pat) {
  try {
    const rows = await githubApi(pat, 'GET',
      `/repos/${owner}/${repo}/pulls?head=${owner}:${encodeURIComponent(branch)}&state=open`);
    if (Array.isArray(rows) && rows.length > 0) {
      return { number: rows[0].number, html_url: rows[0].html_url };
    }
  } catch (err) {
    console.warn('[publish] findOpenPr failed (non-fatal):', err.message);
  }
  return null;
}

async function githubApi(pat, method, pathAndQuery, body) {
  const url = `https://api.github.com${pathAndQuery}`;
  const init = {
    method,
    headers: {
      'Authorization': `Bearer ${pat}`,
      'Accept': 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'Workship/0.8',
    },
  };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const resp = await fetch(url, init);
  const text = await resp.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!resp.ok) {
    const err = new Error(
      `GitHub ${method} ${pathAndQuery} → ${resp.status} ${resp.statusText}: ` +
      (json.message || text.slice(0, 300))
    );
    err.status = resp.status;
    err.body = json;
    throw err;
  }
  return json;
}

function buildPrBody(task, feature_branch, commits, findings) {
  const counts = { Critical: 0, High: 0, Medium: 0, Low: 0 };
  for (const f of findings || []) {
    if (counts[f.severity] !== undefined) counts[f.severity]++;
  }
  const lowList = (findings || [])
    .filter(f => f.severity === 'Low')
    .map(f => `- \`${f.path}:${f.line}\` — ${f.body}`)
    .join('\n');
  const summary = task.summary_md?.trim() || '_(worker did not provide summary)_';

  return `## Summary

${summary}

## Metadata

- Feature branch: \`${feature_branch}\`
- Commits on this branch: ${commits ?? '?'}
- Task ID: \`${task.id}\`

## Reviewer findings

Critical=${counts.Critical}  High=${counts.High}  Medium=${counts.Medium}  Low=${counts.Low}

Critical / High / Medium 已以 inline review comment 留在具體 \`file:line\`。

${lowList ? `### Low findings\n\n${lowList}\n` : ''}

## 建議下一步

- 逐條看 inline comments
- 滿意就在 GitHub 按 squash / merge(本 PR 是 draft,merge 前要 "Ready for review")
- merge 完回 Workship 按「標記完成」→ worker CT + disk 銷毀
- 要改請在 PR comment 下 feedback,回 Workship 按「附回饋重跑」
`;
}

// Post Critical/High/Medium findings as inline review comments.
// Failure here is non-fatal — PR is already open, comments are bonus.
async function postInlineComments(owner, repo, prNum, commitSha, repoName, findings, pat) {
  const relevant = (findings || [])
    .filter(f => ['Critical', 'High', 'Medium'].includes(f.severity))
    .filter(f => !f.repo || f.repo === repoName);
  if (relevant.length === 0) return { posted: 0, failed: 0 };

  const comments = relevant.map(f => ({
    path: f.path,
    line: Number(f.line) || 1,
    side: 'RIGHT',
    body: `[${f.severity}] ${f.body}`,
  }));

  try {
    await githubApi(pat, 'POST', `/repos/${owner}/${repo}/pulls/${prNum}/reviews`, {
      commit_id: commitSha,
      event: 'COMMENT',
      body: `Workship automated review findings for \`${repoName}\``,
      comments,
    });
    return { posted: comments.length, failed: 0 };
  } catch (err) {
    console.warn('[publish] inline comments failed (non-fatal):', err.message);
    return { posted: 0, failed: comments.length, error: err.message };
  }
}

// Main entry.
async function publishTask(taskId, pat) {
  const task = db.prepare('SELECT * FROM tasks WHERE id = ?').get(taskId);
  if (!task) throw new Error(`task ${taskId} not found`);

  const branches = db.prepare(`
    SELECT tp.*, m.github_url, m.local_path, m.default_branch
    FROM task_prs tp
    LEFT JOIN mirrors m ON m.name = tp.repo
    WHERE tp.task_id = ?
  `).all(taskId);

  if (branches.length === 0) {
    throw new Error('no branches on task_prs — worker did not push anything?');
  }

  const results = [];
  const findings = JSON.parse(task.findings_json || '[]');

  for (const b of branches) {
    if (!b.github_url || !b.local_path) {
      throw new Error(`mirror ${b.repo} missing — cannot publish`);
    }
    const ownerRepo = parseGithubOwnerRepo(b.github_url);
    if (!ownerRepo) throw new Error(`cannot parse owner/repo from ${b.github_url}`);

    dispatcher.logEvent(taskId, 'publish-step', {
      step: 'push', repo: b.repo, branch: b.feature_branch,
    });
    await pushBranchToGitHub(b.local_path, b.feature_branch, b.github_url, pat);

    const sha = await branchHeadSha(b.local_path, b.feature_branch);
    const baseBranch = b.default_branch || 'main';

    // Idempotent: if a PR for this head branch already exists (re-publish
    // after revise), update body + reuse. Otherwise create a new one.
    const existing = await findOpenPr(
      ownerRepo.owner, ownerRepo.repo, b.feature_branch, pat
    );
    let pr;
    if (existing) {
      dispatcher.logEvent(taskId, 'publish-step', {
        step: 'update-pr', repo: b.repo, pr_number: existing.number,
      });
      pr = await githubApi(pat, 'PATCH',
        `/repos/${ownerRepo.owner}/${ownerRepo.repo}/pulls/${existing.number}`,
        { body: buildPrBody(task, b.feature_branch, b.commits, findings) },
      );
    } else {
      dispatcher.logEvent(taskId, 'publish-step', {
        step: 'open-pr', repo: b.repo, head: b.feature_branch, base: baseBranch,
      });
      pr = await githubApi(pat, 'POST',
        `/repos/${ownerRepo.owner}/${ownerRepo.repo}/pulls`,
        {
          title: `[workship] ${task.title}`,
          body: buildPrBody(task, b.feature_branch, b.commits, findings),
          head: b.feature_branch,
          base: baseBranch,
          draft: true,
        },
      );
    }

    dispatcher.logEvent(taskId, 'publish-step', {
      step: 'inline-comments', repo: b.repo, pr_number: pr.number,
    });
    const commentStats = await postInlineComments(
      ownerRepo.owner, ownerRepo.repo, pr.number,
      sha, b.repo, findings, pat,
    );

    db.prepare(`
      UPDATE task_prs SET pr_url = ?, pr_state = 'published'
      WHERE task_id = ? AND repo = ?
    `).run(pr.html_url, taskId, b.repo);

    results.push({
      repo: b.repo,
      pr_url: pr.html_url,
      pr_number: pr.number,
      inline_comments: commentStats,
    });
  }

  return results;
}

module.exports = { publishTask };
