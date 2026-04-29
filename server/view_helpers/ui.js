const semantics = require('../ui/semantics');
const renderIcon = require('./icon');

const escMap = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function esc(value) {
  return String(value == null ? '' : value).replace(/[&<>"']/g, (c) => escMap[c]);
}

function classList(parts) {
  return parts.filter(Boolean).join(' ');
}

function statusClass(status) {
  const hue = semantics.statusHue(status);
  const raw = String(status || '');
  return classList(['status', `status-${raw}`, `status--${hue}`]);
}

function statusGlyph(status) {
  const icon = semantics.statusIcon(status);
  if (icon === 'check') return '✓';
  if (icon === 'x') return '✕';
  if (icon === 'square') return '■';
  return null;
}

function badgeClass(kind, value) {
  const meta = semantics.badgeMeta(kind, value);
  return classList([
    'badge',
    kind && value ? `badge--${kind}-${value}` : '',
    meta.hue ? `badge--${meta.hue}` : '',
  ]);
}

function buttonClass(intent, size) {
  const meta = semantics.buttonIntent(intent || 'default');
  return classList([
    'btn',
    meta.className,
    size === 'sm' ? 'btn-sm btn--sm' : '',
  ]);
}

function timelineBulletClass(status) {
  const hue = semantics.statusHue(status);
  if (hue === 'running' || hue === 'review' || hue === 'info') return 'tl-active tl--active';
  if (hue === 'done') return 'tl-done tl--done';
  if (hue === 'fail') return 'tl-fail tl--fail';
  if (hue === 'wait') return 'tl-wait tl--wait';
  return 'tl-neutral tl--neutral';
}

module.exports = {
  esc,
  icon: renderIcon,
  classList,
  semantics,
  statusClass,
  statusGlyph,
  badgeClass,
  buttonClass,
  timelineBulletClass,
};
