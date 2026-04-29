const ACTIVE_ENROLLMENT_STATUSES = new Set(['starting', 'running', 'importing']);
const TERMINAL_ENROLLMENT_STATUSES = new Set(['imported', 'cancelled', 'failed', 'expired']);
const STOPPED_ENROLLMENT_STATUSES = new Set(['cancelled', 'failed', 'expired']);

function sanitizeReturnTo(raw) {
  const value = String(raw || '').trim();
  if (!value || !value.startsWith('/') || value.startsWith('//')) return '';
  if (value.includes('\n') || value.includes('\r')) return '';
  return value;
}

function withReturnTo(path, returnTo) {
  const clean = sanitizeReturnTo(returnTo);
  return clean ? `${path}?return_to=${encodeURIComponent(clean)}` : path;
}

function enrollmentPagePath(routeBase, sessionId, returnTo) {
  const params = new URLSearchParams();
  if (sessionId) params.set('enrollment_id', sessionId);
  const clean = sanitizeReturnTo(returnTo);
  if (clean) params.set('return_to', clean);
  const query = params.toString();
  return query ? `${routeBase}?${query}` : routeBase;
}

function poolSummary(slots) {
  const rows = Array.isArray(slots) ? slots : [];
  return {
    idle: rows.filter(s => s.status === 'idle').length,
    in_use: rows.filter(s => s.status === 'in-use').length,
    empty: rows.filter(s => s.status === 'empty').length,
    dead: rows.filter(s => s.status === 'dead').length,
  };
}

function buildEnrollmentView({
  provider,
  routeBase,
  session,
  deviceAuth,
  returnTo,
  manualHref,
  slots,
  tokenUrl = null,
}) {
  const ui = provider.enrollmentUi || {};
  return {
    provider_id: provider.id,
    provider_label: provider.label,
    route_base: routeBase,
    title: ui.title || `${provider.label} 登入憑證`,
    description: ui.description || `使用 ${provider.label} 官方登入流程匯入 credential slot。`,
    pending_text: ui.pendingText || `正在啟動 ${provider.label} 登入流程，稍候會顯示授權資訊。`,
    instruction_text: ui.instructionText || '請依照上方授權資訊完成登入。成功後本頁會自動偵測、匯入憑證並銷毀登入 runtime。',
    imported_text: ui.importedText || `${provider.label} 憑證已匯入 credential slot，登入 runtime 已關閉。`,
    stopped_text: ui.stoppedText || `目前 ${provider.label} 登入 runtime 已關閉，沒有繼續佔用 VM。`,
    restart_label: ui.restartLabel || '重新產生授權資訊',
    cancel_confirm: ui.cancelConfirm || `確定要停止並銷毀目前 ${provider.label} 登入 VM?`,
    url_label: ui.urlLabel || `${provider.label} 授權網址`,
    code_label: ui.codeLabel || '機器碼',
    token_label: ui.tokenLabel || '貼回 token',
    token_placeholder: ui.tokenPlaceholder || '把網頁回傳的 token 貼在這裡',
    token_submit_label: ui.tokenSubmitLabel || '送出 token',
    credential_file_label: ui.credentialFileLabel || 'credential file',
    requires_code: Boolean(ui.requiresCode),
    requires_token: Boolean(ui.requiresToken),
    session,
    device_auth: deviceAuth,
    return_to: sanitizeReturnTo(returnTo),
    manual_href: manualHref,
    status_url: `${routeBase}/status/${session.id}`,
    restart_url: `${routeBase}/restart`,
    cancel_url: `${routeBase}/${session.id}/cancel`,
    detail_url: `/credential-enrollments/${session.id}`,
    token_url: tokenUrl,
    pool: poolSummary(slots),
    is_active: ACTIVE_ENROLLMENT_STATUSES.has(session.status),
    is_terminal: TERMINAL_ENROLLMENT_STATUSES.has(session.status),
    is_stopped: STOPPED_ENROLLMENT_STATUSES.has(session.status),
  };
}

module.exports = {
  ACTIVE_ENROLLMENT_STATUSES,
  STOPPED_ENROLLMENT_STATUSES,
  sanitizeReturnTo,
  withReturnTo,
  enrollmentPagePath,
  poolSummary,
  buildEnrollmentView,
};
