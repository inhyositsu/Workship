// Dependency helpers for task scheduling.
//
// Each dependency is represented by one row in task_dependencies:
//   task_id depends_on_task_id.
//
// Contract:
// - only 'done' + materialized PR merge commits count as satisfied.
// - dependency blocking reasons:
//   waiting-task-done / missing-merge-commit / waiting-mirror-sync /
//   dependency-terminal / mirror-error.

const getDb = () => require('./db').db;
const { getMirrorHead, isAncestor } = require('./git_materialization');

const BLOCKING_STATUSES = new Set([
  'failed',
  'rejected',
  'cancelled',
  'dependency-failed',
]);

const BLOCK_REASON = {
  TASK_NOT_DONE: 'waiting-task-done',
  MISSING_COMMIT: 'missing-merge-commit',
  WAITING_MIRROR_SYNC: 'waiting-mirror-sync',
  TERMINAL_DEP: 'dependency-terminal',
  MIRROR_ERROR: 'mirror-error',
};

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function normalizeDependencyIds(input) {
  if (!input) return [];

  let arr = input;
  if (typeof arr === 'string') {
    arr = arr.split('\n');
  }

  if (!Array.isArray(arr)) return [];

  const out = [];
  const seen = new Set();
  for (const raw of arr) {
    if (!raw && raw !== 0) continue;
    const id = String(raw).trim();
    if (!id) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function parseRepoNames(input) {
  if (!input) return [];
  let repos = input;
  if (typeof repos === 'string') {
    try {
      repos = JSON.parse(repos);
    } catch {
      repos = [];
    }
  }
  if (!Array.isArray(repos)) return [];
  const out = [];
  const seen = new Set();
  for (const r of repos) {
    const repo = typeof r === 'string' ? r.trim() : String(r?.name || '').trim();
    if (!repo || seen.has(repo)) continue;
    seen.add(repo);
    out.push(repo);
  }
  return out;
}

function getTaskRepos(taskId) {
  const db = getDb();
  const t = db.prepare('SELECT repos_json FROM tasks WHERE id = ?').get(taskId);
  if (!t) return [];
  return parseRepoNames(t.repos_json);
}

function getDependencyLinks(taskId) {
  const db = getDb();
  return db.prepare(`
    SELECT td.depends_on_task_id AS id, t.title, t.status
    FROM task_dependencies td
    JOIN tasks t ON t.id = td.depends_on_task_id
    WHERE td.task_id = ?
    ORDER BY t.created_at ASC
  `).all(taskId).map((r) => ({
    id: String(r.id),
    title: r.title,
    status: r.status,
  }));
}

function getSharedPrRows(dependencyId) {
  const db = getDb();
  return db.prepare(`
    SELECT repo, merge_commit, merged_at
    FROM task_prs
    WHERE task_id = ?
  `).all(dependencyId).reduce((acc, r) => {
    acc[String(r.repo)] = r;
    return acc;
  }, {});
}

function evaluateDependencyRepoState(depRepo) {
  const repo = depRepo.repo;
  const result = {
    repo,
    merge_commit: depRepo.merge_commit ?? null,
    merged_at: depRepo.merged_at ?? null,
    mirror_head: null,
    materialized: false,
    reason: null,
  };

  if (!depRepo.merge_commit) {
    result.reason = BLOCK_REASON.MISSING_COMMIT;
    return result;
  }

  const db = getDb();
  const mirror = db.prepare(
    'SELECT local_path, default_branch FROM mirrors WHERE name = ?'
  ).get(repo);
  if (!mirror || !mirror.local_path) {
    result.reason = BLOCK_REASON.MIRROR_ERROR;
    return result;
  }

  try {
    const branch = mirror.default_branch || 'main';
    result.mirror_head = getMirrorHead({
      mirrorPath: mirror.local_path,
      defaultBranch: branch,
    });
  } catch (err) {
    result.reason = BLOCK_REASON.MIRROR_ERROR;
    return result;
  }

  const ancestor = isAncestor({
    mirrorPath: mirror.local_path,
    defaultBranch: mirror.default_branch || 'main',
    commit: depRepo.merge_commit,
  });
  if (!ancestor.materialized) {
    result.reason = (ancestor.reason === 'not_ancestor')
      ? BLOCK_REASON.WAITING_MIRROR_SYNC
      : BLOCK_REASON.MIRROR_ERROR;
    return result;
  }

  result.materialized = true;
  return result;
}

function evaluateDependencyState(dependency, taskRepos) {
  const status = dependency.status;
  const state = {
    id: dependency.id,
    title: dependency.title,
    status,
    reason: null,
    repos: [],
  };

  if (BLOCKING_STATUSES.has(status)) {
    state.reason = BLOCK_REASON.TERMINAL_DEP;
    return state;
  }
  if (status !== 'done') {
    state.reason = BLOCK_REASON.TASK_NOT_DONE;
    return state;
  }

  const prsByRepo = getSharedPrRows(dependency.id);
  let blockedReason = null;
  for (const repo of taskRepos) {
    const depPr = prsByRepo[repo];
    if (!depPr) continue;

    const repoState = evaluateDependencyRepoState({
      repo,
      merge_commit: depPr.merge_commit,
      merged_at: depPr.merged_at,
    });
    if (!repoState.materialized) {
      blockedReason = blockedReason || repoState.reason;
      if (!blockedReason) {
        blockedReason = BLOCK_REASON.WAITING_MIRROR_SYNC;
      }
    }
    state.repos.push(repoState);
  }
  state.reason = blockedReason;
  return state;
}

function dependencyStatus(taskId) {
  const taskRepos = getTaskRepos(taskId);
  const links = getDependencyLinks(taskId);
  return links.map((dep) => evaluateDependencyState(dep, taskRepos));
}

function isDependencyBlocked(depState) {
  return depState.status !== 'done' || Boolean(depState.reason);
}

function statusForDependencyIds(dependsOnIds, taskRepos) {
  const normalized = normalizeDependencyIds(dependsOnIds);
  if (!Array.isArray(normalized) || normalized.length === 0) {
    return 'queued';
  }

  const db = getDb();
  const rows = db.prepare(`
    SELECT id, status
    FROM tasks
    WHERE id IN (${normalized.map(() => '?').join(',')})
  `).all(...normalized);
  if (rows.length !== normalized.length) {
    return 'waiting-dependencies';
  }

  const byId = new Map(rows.map((r) => [String(r.id), r.status]));
  const normalizedTaskRepos = taskRepos ? parseRepoNames(taskRepos) : null;
  for (const depId of normalized) {
    const status = byId.get(depId);
    if (BLOCKING_STATUSES.has(status)) return 'dependency-failed';
    if (status !== 'done') return 'waiting-dependencies';
    if (!taskRepos) continue;

    const db = getDb();
    const dep = db.prepare('SELECT title, status FROM tasks WHERE id = ?').get(depId);
    if (!dep) return 'waiting-dependencies';
    const depState = evaluateDependencyState(
      { id: depId, title: dep.title, status: dep.status },
      normalizedTaskRepos,
    );
    if (isDependencyBlocked(depState)) return 'waiting-dependencies';
  }
  return 'queued';
}

function initialStatusForDependencies(dependsOnIds, taskRepos) {
  const normalized = normalizeDependencyIds(dependsOnIds);
  return statusForDependencyIds(normalized, taskRepos);
}

function buildDependencyGraph() {
  const db = getDb();
  const edges = new Map();
  const rows = db.prepare(
    'SELECT task_id, depends_on_task_id FROM task_dependencies'
  ).all();
  for (const r of rows) {
    const from = String(r.task_id);
    const to = String(r.depends_on_task_id);
    if (!edges.has(from)) edges.set(from, new Set());
    edges.get(from).add(to);
  }
  return edges;
}

function hasPath(edges, start, target) {
  if (!edges.has(start)) return false;
  const seen = new Set([start]);
  const stack = Array.from(edges.get(start));
  while (stack.length > 0) {
    const cur = stack.pop();
    if (cur === target) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    const next = edges.get(cur);
    if (!next) continue;
    for (const id of next) {
      if (!seen.has(id)) stack.push(id);
    }
  }
  return false;
}

function validateDependencies(taskId, dependsOnIds) {
  const normalized = normalizeDependencyIds(dependsOnIds);
  if (normalized.includes(taskId)) {
    return {
      ok: false,
      error: 'self_dependency',
      dependsOnIds: normalized,
      detail: 'a task cannot depend on itself',
    };
  }

  if (normalized.length > 0) {
  const db = getDb();
  const rows = db.prepare(`
    SELECT id FROM tasks WHERE id IN (${normalized.map(() => '?').join(',')})
  `).all(...normalized);
    const existing = new Set(rows.map((r) => String(r.id)));
    const missing = normalized.filter((id) => !existing.has(id));
    if (missing.length > 0) {
      return {
        ok: false,
        error: 'unknown_dependencies',
        dependsOnIds: normalized,
        missing,
      };
    }
  }

  const edges = buildDependencyGraph();
  if (!edges.has(taskId)) edges.set(taskId, new Set());
  for (const dep of normalized) {
    edges.get(taskId).add(dep);
  }

  for (const dep of normalized) {
    if (hasPath(edges, dep, taskId)) {
      return {
        ok: false,
        error: 'dependency_cycle',
        dependsOnIds: normalized,
        detail: `cycle detected via ${dep} -> ... -> ${taskId}`,
      };
    }
  }

  return { ok: true, dependsOnIds: normalized };
}

function insertDependencies(taskId, dependsOnIds) {
  const normalized = normalizeDependencyIds(dependsOnIds);
  const v = validateDependencies(taskId, normalized);
  if (!v.ok) {
    return v;
  }

  const now = nowSec();
  const db = getDb();
  const ins = db.prepare(`
    INSERT INTO task_dependencies (task_id, depends_on_task_id, created_at)
    VALUES (?, ?, ?)
  `);

  db.prepare('DELETE FROM task_dependencies WHERE task_id = ?').run(taskId);
  if (normalized.length === 0) {
    return { ok: true, dependsOnIds: [] };
  }

  const tx = db.transaction(() => {
    for (const dep of normalized) {
      ins.run(taskId, dep, now);
    }
  });
  tx();

  return { ok: true, dependsOnIds: normalized };
}

function failBlockedByTerminalDependency() {
  const db = getDb();
  const rows = db.prepare(`
    SELECT td.task_id AS taskId,
           GROUP_CONCAT(td.depends_on_task_id) AS blockers
    FROM task_dependencies td
    JOIN tasks t ON t.id = td.depends_on_task_id
    WHERE td.task_id IN (SELECT id FROM tasks WHERE status = 'waiting-dependencies')
      AND t.status IN ('failed', 'rejected', 'cancelled', 'dependency-failed')
    GROUP BY td.task_id
  `).all();

  const now = nowSec();
  const changed = [];
  const update = db.prepare(`
    UPDATE tasks
    SET status = 'dependency-failed', updated_at = ?, error = ?
    WHERE id = ?
  `);

  for (const row of rows) {
    update.run(now, `dependency blocked by ${row.blockers}`, row.taskId);
    changed.push(row.taskId);
  }

  return changed;
}

function unblockWaitingDependencies() {
  const db = getDb();
  const rows = db.prepare(`
    SELECT id, repos_json
    FROM tasks
    WHERE status = 'waiting-dependencies'
  `).all();

  const now = nowSec();
  const changed = [];
  const update = db.prepare(`
    UPDATE tasks
    SET status = 'queued', updated_at = ?, error = NULL
    WHERE id = ?
  `);

  for (const row of rows) {
    const deps = dependencyStatus(row.id);
    if (deps.some((dep) => isDependencyBlocked(dep))) {
      continue;
    }
    update.run(now, row.id);
    changed.push(row.id);
  }

  return changed;
}

module.exports = {
  normalizeDependencyIds,
  validateDependencies,
  insertDependencies,
  dependencyStatus,
  initialStatusForDependencies,
  statusForDependencyIds,
  isDependencyBlocked,
  unblockWaitingDependencies,
  failBlockedByTerminalDependency,
  parseRepoNames,
};
