// Central UI semantics registry.
//
// Business values map to visual semantics here, not in EJS views. Partials
// under server/views/partials/ui/* consume this module to render stable markup.

const HUES = new Set([
  'running',
  'review',
  'info',
  'done',
  'fail',
  'warn',
  'wait',
  'neutral',
]);

const STATUS = {
  draft:                  { hue: 'neutral', label: '草稿' },
  queued:                 { hue: 'neutral', label: '排隊中' },
  cancelled:              { hue: 'neutral', label: '已取消', icon: 'square' },
  stopped:                { hue: 'neutral', label: '已停止', icon: 'square' },

  dispatching:            { hue: 'running', label: '派工中' },
  starting:               { hue: 'running', label: '啟動中' },
  running:                { hue: 'running', label: '執行中' },
  coding:                 { hue: 'running', label: '編碼中' },
  revising:               { hue: 'running', label: '修訂中' },
  stopping:               { hue: 'running', label: '停止中' },
  rejecting:              { hue: 'running', label: '拒絕中' },

  reviewing:              { hue: 'review', label: '審查中' },
  publishing:             { hue: 'info', label: '發布中' },

  'waiting-to-publish':   { hue: 'wait', label: '待發布' },
  'waiting-review':       { hue: 'wait', label: '等待審查' },
  'waiting-plan-review':  { hue: 'wait', label: '等待審查(plan)' },
  'waiting-dependencies': { hue: 'wait', label: '等待相依' },

  done:                   { hue: 'done', label: '已完成', icon: 'check' },

  failed:                 { hue: 'fail', label: '失敗', icon: 'x' },
  rejected:               { hue: 'fail', label: '已拒絕', icon: 'x' },
  'publish-failed':       { hue: 'fail', label: '發布失敗', icon: 'x' },
  'review-failed':        { hue: 'fail', label: 'Reviewer 失敗', icon: 'x' },
  'dependency-failed':    { hue: 'fail', label: '相依失敗', icon: 'x' },
};

const BADGE = {
  mode: {
    plan:      { hue: 'info', label: '規劃' },
    implement: { hue: 'running', label: '實作' },
  },
  credential: {
    idle:     { hue: 'done', label: '可用' },
    'in-use': { hue: 'running', label: '使用中' },
    empty:    { hue: 'neutral', label: '空' },
    dead:     { hue: 'fail', label: '失效' },
  },
  backend: {
    claude: { hue: 'review', label: 'Claude' },
    codex:  { hue: 'info', label: 'Codex' },
  },
};

const BUTTON_INTENT = {
  default: { className: '' },
  primary: { className: 'btn-primary btn--primary' },
  danger:  { className: 'btn-danger btn--danger' },
  ghost:   { className: 'btn-ghost btn--ghost' },
};

function knownHue(hue) {
  return HUES.has(hue) ? hue : 'neutral';
}

function statusMeta(status) {
  const key = String(status || '');
  return STATUS[key] || { hue: 'neutral', label: key || 'unknown' };
}

function statusLabel(status) {
  return statusMeta(status).label;
}

function statusHue(status) {
  return knownHue(statusMeta(status).hue);
}

function statusIcon(status) {
  return statusMeta(status).icon || null;
}

function badgeMeta(kind, value) {
  const k = String(kind || '');
  const v = String(value || '');
  const group = BADGE[k];
  if (!group || !group[v]) return { hue: 'neutral', label: v || 'unknown' };
  return group[v];
}

function buttonIntent(intent) {
  return BUTTON_INTENT[intent] || BUTTON_INTENT.default;
}

const STATUS_LABEL = Object.fromEntries(
  Object.entries(STATUS).map(([key, meta]) => [key, meta.label])
);

module.exports = {
  HUES,
  STATUS,
  STATUS_LABEL,
  BADGE,
  BUTTON_INTENT,
  knownHue,
  statusMeta,
  statusLabel,
  statusHue,
  statusIcon,
  badgeMeta,
  buttonIntent,
};
