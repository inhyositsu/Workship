const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { db } = require('./db');
const runtime = require('./worker_runtimes');
const agentBackends = require('./agent_backends');

const DELETABLE_TASK_STATUSES = [
  'done',
  'failed',
  'rejected',
  'cancelled',
  'dependency-failed',
];

async function deleteTaskRecord(taskId, { logger = console } = {}) {
  const t = db.prepare('SELECT status, vm_id FROM tasks WHERE id = ?').get(taskId);
  if (!t) {
    return { ok: false, status: 404, error: 'task not found' };
  }
  if (!DELETABLE_TASK_STATUSES.includes(t.status)) {
    return {
      ok: false,
      status: 409,
      error: 'not in terminal state',
      current: t.status,
      hint: 'reject / abort first',
    };
  }

  try {
    agentBackends.releaseStuckTask(taskId);
  } catch (e) {
    logger.warn?.(`[task_delete] ${taskId}: credential release failed:`, e.message);
  }

  if (t.vm_id) {
    try {
      await runtime.destroy(t.vm_id);
    } catch (e) {
      logger.warn?.(`[task_delete] ${taskId}: VM destroy failed:`, e.message);
    }
  }

  db.transaction(() => {
    db.prepare('UPDATE tasks SET parent_task_id = NULL WHERE parent_task_id = ?')
      .run(taskId);
    db.prepare('UPDATE tasks SET planner_task_id = NULL WHERE planner_task_id = ?')
      .run(taskId);
    db.prepare('DELETE FROM task_dependencies WHERE task_id = ? OR depends_on_task_id = ?')
      .run(taskId, taskId);
    db.prepare('DELETE FROM task_events WHERE task_id = ?').run(taskId);
    db.prepare('DELETE FROM task_prs WHERE task_id = ?').run(taskId);
    db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId);
  })();

  try {
    fs.unlinkSync(path.join(os.homedir(), '.workship/data/task-logs', `${taskId}.log`));
  } catch {}

  return { ok: true };
}

module.exports = {
  DELETABLE_TASK_STATUSES,
  deleteTaskRecord,
};
