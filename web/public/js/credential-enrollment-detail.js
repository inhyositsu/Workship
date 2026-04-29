(function () {
  const root = document.querySelector('[data-enrollment-terminal]');
  if (!root) return;

  const sessionId = root.getAttribute('data-session-id') || '';
  const statusUrl = root.getAttribute('data-status-url') || '';
  const initialStatus = root.getAttribute('data-initial-status') || '';
  const messageEl = root.querySelector('[data-enrollment-terminal-message]');
  const terminalEl = document.getElementById('terminal');
  const statusEl = document.querySelector('[data-enrollment-status]');
  const runtimeEl = document.querySelector('[data-enrollment-runtime]');
  const errorEl = document.querySelector('[data-enrollment-error]');
  const runningActionsEl = document.querySelector('[data-enrollment-running-actions]');
  const notRunningEl = document.querySelector('[data-enrollment-not-running]');
  let terminalStarted = initialStatus === 'running' && terminalEl && !terminalEl.hidden;
  let stopped = false;

  function setText(el, value) {
    if (el) el.textContent = value || '-';
  }

  function setRunningActions(running) {
    if (runningActionsEl) runningActionsEl.hidden = !running;
    if (notRunningEl) notRunningEl.hidden = running;
  }

  function updateSession(session) {
    if (!session) return;
    setText(statusEl, session.status);
    setText(runtimeEl, session.runtime_id || '-');
    setText(errorEl, session.error || '-');
    setRunningActions(session.status === 'running');
  }

  function startTerminal(terminal) {
    if (terminalStarted || !terminal || !terminal.ready || !terminal.ticket) return;
    terminalStarted = true;
    if (terminalEl) terminalEl.hidden = false;
    setText(messageEl, '連線到 enrollment tmux，使用 CLI 完成登入。');
    if (typeof window.bootTerminal === 'function') {
      window.bootTerminal(sessionId, terminal.ticket, terminal.ws_path);
    }
  }

  async function poll() {
    if (stopped || !statusUrl) return;
    let payload;
    try {
      const res = await fetch(statusUrl, {
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
      });
      if (!res.ok) throw new Error(`status ${res.status}`);
      payload = await res.json();
    } catch {
      setTimeout(poll, 2000);
      return;
    }

    updateSession(payload.session);
    if (payload.terminal && payload.terminal.ready) {
      startTerminal(payload.terminal);
      return;
    }

    const status = payload.session && payload.session.status;
    if (status === 'starting') {
      setText(messageEl, 'runtime 啟動中，ready 後會自動顯示 terminal。');
      setTimeout(poll, 1500);
      return;
    }
    if (status === 'running' && payload.terminal && !payload.terminal.supports_pty) {
      setText(messageEl, '目前 runtime 不支援瀏覽器 terminal。');
      return;
    }
    stopped = true;
    setText(messageEl, '目前沒有可連線的 terminal。');
  }

  if (!terminalStarted) setTimeout(poll, 800);
}());
