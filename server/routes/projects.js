// Workship project / pipeline management UI.
//
// This is a thin HTML layer over server/pipeline_project.js. Pipeline state
// stays in Workship DB and never in product repo tracker files.

const express = require('express');
const { db } = require('../db');
const pipelineProject = require('../pipeline_project');

const router = express.Router();

const PIPELINE_STATUSES = [
  'active',
  'paused',
  'done',
  'archived',
];

const TASK_STATUSES = [
  'planned',
  'dispatched',
  'running',
  'reviewing',
  'revise-needed',
  'revising',
  'publishable',
  'published',
  'merged',
  'done',
  'blocked',
  'failed',
  'cancelled',
];

function parseJsonForm(value, fallback) {
  const text = String(value || '').trim();
  if (!text) return fallback;
  return JSON.parse(text);
}

function uiError(res, err) {
  const status = err.status || 400;
  return res.status(status).send(err.message || String(err));
}

function getPipelineTasks(pipelineRef, status = '') {
  return pipelineProject.listTasks(pipelineRef, { status });
}

function getPipelineAttempts(taskId) {
  return db.prepare(`
    SELECT pta.*, t.title AS workship_title, t.status AS workship_status
    FROM pipeline_task_attempts pta
    LEFT JOIN tasks t ON t.id = pta.workship_task_id
    WHERE pta.pipeline_task_id = ?
    ORDER BY pta.attempt_no
  `).all(taskId);
}

router.get('/', (req, res) => {
  const projects = pipelineProject.listProjects();
  res.render('projects/list', {
    title: 'Projects',
    projects,
  });
});

router.post('/', express.urlencoded({ extended: true }), (req, res) => {
  try {
    const project = pipelineProject.createProject({
      key: req.body?.key,
      name: req.body?.name,
      description: req.body?.description,
      metadata: parseJsonForm(req.body?.metadata_json, {}),
    });
    res.redirect(`/projects/${encodeURIComponent(project.id)}`);
  } catch (err) {
    return uiError(res, err);
  }
});

router.get('/pipelines/:pipeline', (req, res) => {
  try {
    const pipeline = pipelineProject.resolvePipeline(req.params.pipeline);
    if (!pipeline) return res.status(404).send('pipeline not found');
    const status = String(req.query.status || '');
    const tasks = getPipelineTasks(pipeline.id, status);
    const next = pipelineProject.nextActions(pipeline.id);
    const counts = db.prepare(`
      SELECT status, COUNT(*) AS n
      FROM pipeline_tasks
      WHERE pipeline_id = ?
      GROUP BY status
      ORDER BY status
    `).all(pipeline.id);
    res.render('projects/pipeline', {
      title: pipeline.name,
      pipeline: pipelineProject.publicPipeline(pipeline),
      tasks,
      nextTasks: next.tasks,
      counts,
      status,
      taskStatuses: TASK_STATUSES,
    });
  } catch (err) {
    return uiError(res, err);
  }
});

router.post('/pipelines/:pipeline/tasks', express.urlencoded({ extended: true }), (req, res) => {
  try {
    const task = pipelineProject.createPipelineTask(req.params.pipeline, {
      key: req.body?.key,
      title: req.body?.title,
      status: req.body?.status,
      scope_md: req.body?.scope_md,
      plan_md: req.body?.plan_md,
      plan_path: req.body?.plan_path,
      target_repo: req.body?.target_repo,
      dependencies: parseJsonForm(req.body?.dependencies_json, []),
      acceptance: parseJsonForm(req.body?.acceptance_json, []),
      next_action: req.body?.next_action,
      metadata: parseJsonForm(req.body?.metadata_json, {}),
    });
    res.redirect(`/projects/pipeline-tasks/${encodeURIComponent(task.id)}`);
  } catch (err) {
    return uiError(res, err);
  }
});

router.post('/pipelines/:pipeline/tasks/import', express.urlencoded({ extended: true }), (req, res) => {
  try {
    const tasks = parseJsonForm(req.body?.tasks_json, []);
    pipelineProject.importPipelineTasks(req.params.pipeline, tasks);
    res.redirect(`/projects/pipelines/${encodeURIComponent(req.params.pipeline)}`);
  } catch (err) {
    return uiError(res, err);
  }
});

router.post('/pipelines/:pipeline/delete', express.urlencoded({ extended: true }), (req, res) => {
  try {
    const pipeline = pipelineProject.resolvePipeline(req.params.pipeline);
    if (!pipeline) return res.status(404).send('pipeline not found');
    const projectId = pipeline.project_id;
    pipelineProject.deletePipeline(pipeline.id);
    res.redirect(`/projects/${encodeURIComponent(projectId)}`);
  } catch (err) {
    return uiError(res, err);
  }
});

router.get('/pipeline-tasks/:task', (req, res) => {
  try {
    const task = pipelineProject.resolveTask(req.params.task);
    if (!task) return res.status(404).send('pipeline task not found');
    const publicTask = pipelineProject.publicTask(task);
    const events = pipelineProject.listEvents(task.id);
    const attempts = getPipelineAttempts(task.id);
    res.render('projects/task', {
      title: publicTask.title,
      task: publicTask,
      events,
      attempts,
      taskStatuses: TASK_STATUSES,
    });
  } catch (err) {
    return uiError(res, err);
  }
});

router.post('/pipeline-tasks/:task/update', express.urlencoded({ extended: true }), (req, res) => {
  try {
    const patch = {
      title: req.body?.title,
      status: req.body?.status,
      scope_md: req.body?.scope_md,
      plan_md: req.body?.plan_md,
      plan_path: req.body?.plan_path,
      target_repo: req.body?.target_repo,
      workship_task_id: req.body?.workship_task_id || null,
      feature_branch: req.body?.feature_branch,
      pr_url: req.body?.pr_url,
      pr_number: req.body?.pr_number || null,
      merge_commit: req.body?.merge_commit,
      merged_at: req.body?.merged_at || null,
      revise_iteration: req.body?.revise_iteration || 0,
      next_action: req.body?.next_action,
      blocking_reason: req.body?.blocking_reason,
      dependencies: parseJsonForm(req.body?.dependencies_json, []),
      acceptance: parseJsonForm(req.body?.acceptance_json, []),
      findings: parseJsonForm(req.body?.findings_json, []),
      metadata: parseJsonForm(req.body?.metadata_json, {}),
    };
    const task = pipelineProject.updatePipelineTask(req.params.task, patch);
    res.redirect(`/projects/pipeline-tasks/${encodeURIComponent(task.id)}`);
  } catch (err) {
    return uiError(res, err);
  }
});

router.post('/pipeline-tasks/:task/events', express.urlencoded({ extended: true }), (req, res) => {
  try {
    pipelineProject.addEvent(
      req.params.task,
      req.body?.kind,
      req.body?.body_md,
      parseJsonForm(req.body?.payload_json, {}),
    );
    const task = pipelineProject.resolveTask(req.params.task);
    res.redirect(`/projects/pipeline-tasks/${encodeURIComponent(task.id)}`);
  } catch (err) {
    return uiError(res, err);
  }
});

router.post('/pipeline-tasks/:task/link-workship-task', express.urlencoded({ extended: true }), (req, res) => {
  try {
    const task = pipelineProject.linkWorkshipTask(req.params.task, req.body?.workship_task_id, {
      attempt_no: req.body?.attempt_no,
      relation: req.body?.relation,
    });
    res.redirect(`/projects/pipeline-tasks/${encodeURIComponent(task.id)}`);
  } catch (err) {
    return uiError(res, err);
  }
});

router.get('/:project', (req, res) => {
  try {
    const project = pipelineProject.resolveProject(req.params.project);
    if (!project) return res.status(404).send('project not found');
    const pipelines = pipelineProject.listPipelines(project.id);
    res.render('projects/detail', {
      title: project.name,
      project: pipelineProject.publicProject(project),
      pipelines,
      pipelineStatuses: PIPELINE_STATUSES,
    });
  } catch (err) {
    return uiError(res, err);
  }
});

router.post('/:project/pipelines', express.urlencoded({ extended: true }), (req, res) => {
  try {
    const pipeline = pipelineProject.createPipeline(req.params.project, {
      key: req.body?.key,
      name: req.body?.name,
      status: req.body?.status,
      default_target_repo: req.body?.default_target_repo,
      description: req.body?.description,
      metadata: parseJsonForm(req.body?.metadata_json, {}),
    });
    res.redirect(`/projects/pipelines/${encodeURIComponent(pipeline.id)}`);
  } catch (err) {
    return uiError(res, err);
  }
});

module.exports = router;
