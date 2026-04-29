const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

function runGit(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function normalizeBranch(branch) {
  if (typeof branch === 'string' && branch.trim().length > 0) return branch.trim();
  return 'main';
}

function getMirrorHead({ mirrorPath, defaultBranch }) {
  const args = ['-C', mirrorPath, 'rev-parse', normalizeBranch(defaultBranch)];
  return runGit(args).trim();
}

function isAncestor({ mirrorPath, defaultBranch, commit }) {
  const branch = normalizeBranch(defaultBranch);
  try {
    runGit(['-C', mirrorPath, 'merge-base', '--is-ancestor', commit, branch]);
    return {
      materialized: true,
      reason: null,
      mirror_head: null,
    };
  } catch (err) {
    if (err?.status === 1) {
      return {
        materialized: false,
        reason: 'not_ancestor',
        mirror_head: null,
      };
    }
    return {
      materialized: false,
      reason: 'git_error',
      message: err?.message || String(err),
    };
  }
}

function localMergeBranch({
  mirrorPath,
  featureBranch,
  defaultBranch,
  message,
  authorName = 'Workship',
  authorEmail = 'workship@example.invalid',
}) {
  if (!mirrorPath) throw new Error('mirrorPath required');
  if (!featureBranch) throw new Error('featureBranch required');
  const branch = normalizeBranch(defaultBranch);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'workship-local-merge-'));
  const worktree = path.join(tmpRoot, 'repo');
  try {
    runGit(['clone', mirrorPath, worktree]);
    runGit(['-C', worktree, 'config', 'user.name', authorName]);
    runGit(['-C', worktree, 'config', 'user.email', authorEmail]);
    runGit(['-C', worktree, 'checkout', branch]);
    runGit(['-C', worktree, 'fetch', 'origin', `refs/heads/${featureBranch}:refs/remotes/origin/${featureBranch}`]);
    runGit([
      '-C', worktree,
      'merge',
      '--no-ff',
      `origin/${featureBranch}`,
      '-m',
      message || `Merge ${featureBranch}`,
    ]);
    const mergeCommit = runGit(['-C', worktree, 'rev-parse', 'HEAD']).trim();
    execFileSync('git', ['-C', worktree, 'push', 'origin', `HEAD:refs/heads/${branch}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, WORKSHIP_LOCAL_IMPORT: '1' },
    });
    return {
      merge_commit: mergeCommit,
      target_branch: branch,
    };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

module.exports = {
  getMirrorHead,
  isAncestor,
  localMergeBranch,
};
