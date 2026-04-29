const crypto = require('node:crypto');
const { db } = require('./db');

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function uuid() {
  return crypto.randomUUID();
}

function isObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function jsonString(value, fallback) {
  if (value === undefined || value === null) return JSON.stringify(fallback);
  if (typeof value === 'string') {
    try {
      JSON.parse(value);
      return value;
    } catch {
      return JSON.stringify(fallback);
    }
  }
  return JSON.stringify(value);
}

function parseJson(text, fallback) {
  try {
    const parsed = JSON.parse(text || '');
    return parsed === undefined || parsed === null ? fallback : parsed;
  } catch {
    return fallback;
  }
}

function publicProject(row) {
  if (!row) return null;
  return {
    ...row,
    metadata: parseJson(row.metadata_json, {}),
    metadata_json: undefined,
  };
}

function publicPipeline(row) {
  if (!row) return null;
  return {
    ...row,
    metadata: parseJson(row.metadata_json, {}),
    metadata_json: undefined,
  };
}

function publicTask(row) {
  if (!row) return null;
  return {
    ...row,
    dependencies: parseJson(row.dependencies_json, []),
    acceptance: parseJson(row.acceptance_json, []),
    findings: parseJson(row.findings_json, []),
    metadata: parseJson(row.metadata_json, {}),
    dependencies_json: undefined,
    acceptance_json: undefined,
    findings_json: undefined,
    metadata_json: undefined,
  };
}

function publicEvent(row) {
  if (!row) return null;
  return {
    ...row,
    payload: parseJson(row.payload_json, {}),
    payload_json: undefined,
  };
}

function resolveProject(ref) {
  return db.prepare(`
    SELECT * FROM projects
    WHERE id = ? OR key = ?
  `).get(ref, ref);
}

function resolvePipeline(ref) {
  const byId = db.prepare(`
    SELECT p.*, pr.key AS project_key, pr.name AS project_name
    FROM pipelines p
    JOIN projects pr ON pr.id = p.project_id
    WHERE p.id = ?
  `).get(ref);
  if (byId) return byId;
  const byKey = db.prepare(`
    SELECT p.*, pr.key AS project_key, pr.name AS project_name
    FROM pipelines p
    JOIN projects pr ON pr.id = p.project_id
    WHERE p.key = ?
  `).all(ref);
  if (byKey.length > 1) {
    const err = new Error('pipeline key is ambiguous; use pipeline id');
    err.status = 409;
    throw err;
  }
  return byKey[0] || null;
}

function resolveTask(ref) {
  const byId = db.prepare(`
    SELECT pt.*, p.key AS pipeline_key, p.name AS pipeline_name,
           pr.key AS project_key, pr.name AS project_name
    FROM pipeline_tasks pt
    JOIN pipelines p ON p.id = pt.pipeline_id
    JOIN projects pr ON pr.id = p.project_id
    WHERE pt.id = ?
  `).get(ref);
  if (byId) return byId;
  const byKey = db.prepare(`
    SELECT pt.*, p.key AS pipeline_key, p.name AS pipeline_name,
           pr.key AS project_key, pr.name AS project_name
    FROM pipeline_tasks pt
    JOIN pipelines p ON p.id = pt.pipeline_id
    JOIN projects pr ON pr.id = p.project_id
    WHERE pt.key = ?
  `).all(ref);
  if (byKey.length > 1) {
    const err = new Error('pipeline task key is ambiguous; use pipeline task id');
    err.status = 409;
    throw err;
  }
  return byKey[0] || null;
}

function createProject(input) {
  const key = String(input.key || '').trim();
  const name = String(input.name || key).trim();
  if (!key || !name) {
    const err = new Error('key and name required');
    err.status = 400;
    throw err;
  }
  const now = nowSec();
  const row = {
    id: uuid(),
    key,
    name,
    description: String(input.description || ''),
    metadata_json: jsonString(input.metadata, {}),
    created_at: now,
    updated_at: now,
  };
  db.prepare(`
    INSERT INTO projects
      (id, key, name, description, metadata_json, created_at, updated_at)
    VALUES
      (@id, @key, @name, @description, @metadata_json, @created_at, @updated_at)
  `).run(row);
  return publicProject(row);
}

function createPipeline(projectRef, input) {
  const project = resolveProject(projectRef);
  if (!project) {
    const err = new Error('project not found');
    err.status = 404;
    throw err;
  }
  const key = String(input.key || '').trim();
  const name = String(input.name || key).trim();
  if (!key || !name) {
    const err = new Error('key and name required');
    err.status = 400;
    throw err;
  }
  const now = nowSec();
  const row = {
    id: uuid(),
    project_id: project.id,
    key,
    name,
    status: String(input.status || 'active'),
    default_target_repo: String(input.default_target_repo || ''),
    description: String(input.description || ''),
    metadata_json: jsonString(input.metadata, {}),
    created_at: now,
    updated_at: now,
  };
  db.prepare(`
    INSERT INTO pipelines
      (id, project_id, key, name, status, default_target_repo, description,
       metadata_json, created_at, updated_at)
    VALUES
      (@id, @project_id, @key, @name, @status, @default_target_repo,
       @description, @metadata_json, @created_at, @updated_at)
  `).run(row);
  return publicPipeline(row);
}

function updatePipeline(pipelineRef, patch) {
  const pipeline = resolvePipeline(pipelineRef);
  if (!pipeline) {
    const err = new Error('pipeline not found');
    err.status = 404;
    throw err;
  }
  const textFields = new Set([
    'name', 'status', 'default_target_repo', 'description',
  ]);
  const jsonFields = {
    metadata: 'metadata_json',
  };
  const assignments = [];
  const values = {};
  for (const [key, value] of Object.entries(patch || {})) {
    if (textFields.has(key)) {
      assignments.push(`${key} = @${key}`);
      values[key] = value === null ? '' : String(value);
    } else if (Object.prototype.hasOwnProperty.call(jsonFields, key)) {
      const col = jsonFields[key];
      assignments.push(`${col} = @${col}`);
      values[col] = jsonString(
        isObject(value)
          ? { ...parseJson(pipeline[col], {}), ...value }
          : value,
        {},
      );
    }
  }
  if (assignments.length === 0) {
    const err = new Error('no supported fields');
    err.status = 400;
    throw err;
  }
  values.updated_at = nowSec();
  values.id = pipeline.id;
  db.prepare(`
    UPDATE pipelines
    SET ${assignments.join(', ')}, updated_at = @updated_at
    WHERE id = @id
  `).run(values);
  return publicPipeline(resolvePipeline(pipeline.id));
}

const DELETABLE_PIPELINE_TASK_STATUSES = new Set([
  'planned',
  'blocked',
  'cancelled',
]);

function pipelineDeleteBlockers(pipelineId) {
  return db.prepare(`
    SELECT id, key, title, status, workship_task_id, feature_branch, pr_url,
           pr_number, merge_commit, merged_at
    FROM pipeline_tasks
    WHERE pipeline_id = ?
      AND (
        status NOT IN ('planned', 'blocked', 'cancelled')
        OR workship_task_id IS NOT NULL
        OR feature_branch != ''
        OR pr_url != ''
        OR pr_number IS NOT NULL
        OR merge_commit != ''
        OR merged_at IS NOT NULL
      )
    ORDER BY key
  `).all(pipelineId);
}

function deletePipeline(pipelineRef) {
  const pipeline = resolvePipeline(pipelineRef);
  if (!pipeline) {
    const err = new Error('pipeline not found');
    err.status = 404;
    throw err;
  }

  const blockers = pipelineDeleteBlockers(pipeline.id);
  if (blockers.length > 0) {
    const err = new Error('pipeline_not_empty_or_materialized');
    err.status = 409;
    err.code = 'pipeline_not_empty_or_materialized';
    err.blockers = blockers.map((row) => ({
      id: row.id,
      key: row.key,
      title: row.title,
      status: row.status,
      workship_task_id: row.workship_task_id,
      feature_branch: row.feature_branch,
      pr_url: row.pr_url,
      pr_number: row.pr_number,
      merge_commit: row.merge_commit,
      merged_at: row.merged_at,
    }));
    throw err;
  }

  const counts = {
    events: 0,
    attempts: 0,
    tasks: 0,
    pipelines: 0,
  };
  const tx = db.transaction(() => {
    const taskIds = db.prepare(`
      SELECT id FROM pipeline_tasks
      WHERE pipeline_id = ?
    `).all(pipeline.id).map(row => row.id);
    for (const taskId of taskIds) {
      counts.events += db.prepare(`
        DELETE FROM pipeline_task_events
        WHERE pipeline_task_id = ?
      `).run(taskId).changes;
      counts.attempts += db.prepare(`
        DELETE FROM pipeline_task_attempts
        WHERE pipeline_task_id = ?
      `).run(taskId).changes;
    }
    counts.tasks = db.prepare(`
      DELETE FROM pipeline_tasks
      WHERE pipeline_id = ?
    `).run(pipeline.id).changes;
    counts.pipelines = db.prepare(`
      DELETE FROM pipelines
      WHERE id = ?
    `).run(pipeline.id).changes;
  });
  tx();

  return {
    ok: true,
    deleted: {
      pipeline: publicPipeline(pipeline),
      counts,
      allowed_task_statuses: Array.from(DELETABLE_PIPELINE_TASK_STATUSES),
    },
  };
}

function normalizeTaskInput(input, pipeline) {
  const key = String(input.key || '').trim();
  const title = String(input.title || key).trim();
  if (!key || !title) {
    const err = new Error('key and title required');
    err.status = 400;
    throw err;
  }
  return {
    key,
    title,
    status: String(input.status || 'planned'),
    scope_md: String(input.scope_md || input.scope || ''),
    plan_md: String(input.plan_md || ''),
    plan_path: String(input.plan_path || ''),
    target_repo: String(input.target_repo || pipeline.default_target_repo || ''),
    workship_task_id: input.workship_task_id || null,
    feature_branch: String(input.feature_branch || ''),
    pr_url: String(input.pr_url || ''),
    pr_number: Number.isInteger(Number(input.pr_number))
      ? Number(input.pr_number)
      : null,
    merge_commit: String(input.merge_commit || ''),
    merged_at: Number.isInteger(Number(input.merged_at)) ? Number(input.merged_at) : null,
    dependencies_json: jsonString(input.dependencies, []),
    acceptance_json: jsonString(input.acceptance, []),
    findings_json: jsonString(input.findings, []),
    revise_iteration: Number.isInteger(Number(input.revise_iteration))
      ? Number(input.revise_iteration)
      : 0,
    next_action: String(input.next_action || ''),
    blocking_reason: String(input.blocking_reason || ''),
    metadata_json: jsonString(input.metadata, {}),
  };
}

function createPipelineTask(pipelineRef, input) {
  const pipeline = resolvePipeline(pipelineRef);
  if (!pipeline) {
    const err = new Error('pipeline not found');
    err.status = 404;
    throw err;
  }
  const now = nowSec();
  const normalized = normalizeTaskInput(input, pipeline);
  const row = {
    id: uuid(),
    pipeline_id: pipeline.id,
    ...normalized,
    created_at: now,
    updated_at: now,
  };
  db.prepare(`
    INSERT INTO pipeline_tasks
      (id, pipeline_id, key, title, status, scope_md, plan_md, plan_path,
       target_repo, workship_task_id, feature_branch, pr_url, pr_number,
       merge_commit, merged_at, dependencies_json, acceptance_json,
       findings_json, revise_iteration, next_action, blocking_reason,
       metadata_json, created_at, updated_at)
    VALUES
      (@id, @pipeline_id, @key, @title, @status, @scope_md, @plan_md,
       @plan_path, @target_repo, @workship_task_id, @feature_branch, @pr_url,
       @pr_number, @merge_commit, @merged_at, @dependencies_json,
       @acceptance_json, @findings_json, @revise_iteration, @next_action,
       @blocking_reason, @metadata_json, @created_at, @updated_at)
  `).run(row);
  addEvent(row.id, 'created', '', { status: row.status });
  if (row.workship_task_id) {
    linkWorkshipTask(row.id, row.workship_task_id, { relation: 'imported' });
  }
  return publicTask(resolveTask(row.id));
}

function importPipelineTasks(pipelineRef, tasks) {
  if (!Array.isArray(tasks)) {
    const err = new Error('tasks[] required');
    err.status = 400;
    throw err;
  }
  const created = [];
  const tx = db.transaction(() => {
    for (const task of tasks) {
      created.push(createPipelineTask(pipelineRef, task));
    }
  });
  tx();
  return created;
}

function updatePipelineTask(taskRef, patch) {
  const task = resolveTask(taskRef);
  if (!task) {
    const err = new Error('pipeline task not found');
    err.status = 404;
    throw err;
  }
  const textFields = new Set([
    'title', 'status', 'scope_md', 'plan_md', 'plan_path', 'target_repo',
    'workship_task_id', 'feature_branch', 'pr_url', 'merge_commit', 'next_action',
    'blocking_reason',
  ]);
  const integerFields = new Set(['pr_number', 'merged_at', 'revise_iteration']);
  const jsonFields = {
    dependencies: 'dependencies_json',
    acceptance: 'acceptance_json',
    findings: 'findings_json',
    metadata: 'metadata_json',
  };
  const assignments = [];
  const values = {};
  for (const [key, value] of Object.entries(patch || {})) {
    if (textFields.has(key)) {
      assignments.push(`${key} = @${key}`);
      values[key] = value === null ? null : String(value);
    } else if (integerFields.has(key)) {
      assignments.push(`${key} = @${key}`);
      values[key] = value === null || value === '' ? null : Number(value);
    } else if (Object.prototype.hasOwnProperty.call(jsonFields, key)) {
      const col = jsonFields[key];
      assignments.push(`${col} = @${col}`);
      values[col] = jsonString(value, key === 'metadata' ? {} : []);
    }
  }
  if (assignments.length === 0) {
    const err = new Error('no supported fields');
    err.status = 400;
    throw err;
  }
  values.updated_at = nowSec();
  values.id = task.id;
  db.prepare(`
    UPDATE pipeline_tasks
    SET ${assignments.join(', ')}, updated_at = @updated_at
    WHERE id = @id
  `).run(values);
  addEvent(task.id, 'updated', '', { fields: Object.keys(patch || {}) });
  return publicTask(resolveTask(task.id));
}

function addEvent(taskRef, kind, body_md = '', payload = {}) {
  const task = resolveTask(taskRef);
  if (!task) {
    const err = new Error('pipeline task not found');
    err.status = 404;
    throw err;
  }
  const row = {
    pipeline_task_id: task.id,
    kind: String(kind || '').trim(),
    body_md: String(body_md || ''),
    payload_json: jsonString(payload, {}),
    created_at: nowSec(),
  };
  if (!row.kind) {
    const err = new Error('kind required');
    err.status = 400;
    throw err;
  }
  const info = db.prepare(`
    INSERT INTO pipeline_task_events
      (pipeline_task_id, kind, body_md, payload_json, created_at)
    VALUES
      (@pipeline_task_id, @kind, @body_md, @payload_json, @created_at)
  `).run(row);
  return publicEvent({ id: info.lastInsertRowid, ...row });
}

function linkWorkshipTask(taskRef, workshipTaskId, options = {}) {
  const task = resolveTask(taskRef);
  if (!task) {
    const err = new Error('pipeline task not found');
    err.status = 404;
    throw err;
  }
  const workship = db.prepare('SELECT id FROM tasks WHERE id = ?').get(workshipTaskId);
  if (!workship) {
    const err = new Error('workship task not found');
    err.status = 404;
    throw err;
  }
  const now = nowSec();
  const maxAttempt = db.prepare(`
    SELECT COALESCE(MAX(attempt_no), 0) AS n
    FROM pipeline_task_attempts
    WHERE pipeline_task_id = ?
  `).get(task.id).n;
  const attemptNo = Number.isInteger(Number(options.attempt_no))
    ? Number(options.attempt_no)
    : maxAttempt + 1;
  db.prepare(`
    INSERT OR IGNORE INTO pipeline_task_attempts
      (pipeline_task_id, workship_task_id, attempt_no, relation, created_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(task.id, workshipTaskId, attemptNo, options.relation || 'implementation', now);
  db.prepare(`
    UPDATE pipeline_tasks
    SET workship_task_id = ?, updated_at = ?
    WHERE id = ?
  `).run(workshipTaskId, now, task.id);
  addEvent(task.id, 'workship-task-linked', '', {
    workship_task_id: workshipTaskId,
    attempt_no: attemptNo,
  });
  return publicTask(resolveTask(task.id));
}

function listProjects() {
  return db.prepare('SELECT * FROM projects ORDER BY key').all().map(publicProject);
}

function listPipelines(projectRef) {
  const project = resolveProject(projectRef);
  if (!project) {
    const err = new Error('project not found');
    err.status = 404;
    throw err;
  }
  return db.prepare(`
    SELECT * FROM pipelines
    WHERE project_id = ?
    ORDER BY key
  `).all(project.id).map(publicPipeline);
}

function listTasks(pipelineRef, opts = {}) {
  const pipeline = resolvePipeline(pipelineRef);
  if (!pipeline) {
    const err = new Error('pipeline not found');
    err.status = 404;
    throw err;
  }
  const status = opts.status ? String(opts.status) : '';
  const rows = status
    ? db.prepare(`
        SELECT * FROM pipeline_tasks
        WHERE pipeline_id = ? AND status = ?
        ORDER BY key
      `).all(pipeline.id, status)
    : db.prepare(`
        SELECT * FROM pipeline_tasks
        WHERE pipeline_id = ?
        ORDER BY key
      `).all(pipeline.id);
  return rows.map(publicTask);
}

function listEvents(taskRef) {
  const task = resolveTask(taskRef);
  if (!task) {
    const err = new Error('pipeline task not found');
    err.status = 404;
    throw err;
  }
  return db.prepare(`
    SELECT * FROM pipeline_task_events
    WHERE pipeline_task_id = ?
    ORDER BY created_at, id
  `).all(task.id).map(publicEvent);
}

function nextActions(pipelineRef) {
  const pipeline = resolvePipeline(pipelineRef);
  if (!pipeline) {
    const err = new Error('pipeline not found');
    err.status = 404;
    throw err;
  }
  const rows = db.prepare(`
    SELECT * FROM pipeline_tasks
    WHERE pipeline_id = ?
      AND status NOT IN ('done', 'blocked', 'failed', 'cancelled')
    ORDER BY
      CASE status
        WHEN 'revise-needed' THEN 0
        WHEN 'publishable' THEN 1
        WHEN 'planned' THEN 2
        WHEN 'dispatched' THEN 3
        WHEN 'running' THEN 4
        ELSE 5
      END,
      key
    LIMIT 20
  `).all(pipeline.id).map(publicTask);
  return {
    pipeline: publicPipeline(pipeline),
    tasks: rows,
  };
}

function errorResponse(res, err) {
  const body = { error: err.message || String(err) };
  if (err.code) body.code = err.code;
  if (err.blockers) body.blockers = err.blockers;
  return res.status(err.status || 500).json(body);
}

module.exports = {
  createProject,
  createPipeline,
  updatePipeline,
  deletePipeline,
  createPipelineTask,
  importPipelineTasks,
  updatePipelineTask,
  addEvent,
  linkWorkshipTask,
  listProjects,
  listPipelines,
  listTasks,
  listEvents,
  nextActions,
  resolveProject,
  resolvePipeline,
  resolveTask,
  errorResponse,
  publicTask,
  publicPipeline,
  publicProject,
};
