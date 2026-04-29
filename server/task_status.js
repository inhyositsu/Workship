const ACTIVE_TASK_STATUSES = ['running', 'coding', 'reviewing'];
const ACTIVE_TASK_STATUS_SET = new Set(ACTIVE_TASK_STATUSES);
const HEARTBEAT_STATUS_SET = new Set([...ACTIVE_TASK_STATUSES, 'manual-ready']);

function isActiveTaskStatus(status) {
  return ACTIVE_TASK_STATUS_SET.has(status);
}

function activeTaskStatusSqlList() {
  return ACTIVE_TASK_STATUSES.map((s) => `'${s}'`).join(',');
}

module.exports = {
  ACTIVE_TASK_STATUSES,
  ACTIVE_TASK_STATUS_SET,
  HEARTBEAT_STATUS_SET,
  isActiveTaskStatus,
  activeTaskStatusSqlList,
};
