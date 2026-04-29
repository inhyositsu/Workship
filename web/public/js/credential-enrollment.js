(function () {
  const root = document.querySelector('[data-credential-enrollment]');
  if (!root) return;

  const statusUrl = root.getAttribute('data-status-url') || '';
  const tokenUrl = root.getAttribute('data-token-url') || '';
  const requiresCode = root.getAttribute('data-requires-code') === '1';
  const requiresToken = root.getAttribute('data-requires-token') === '1';
  const statusEl = root.querySelector('[data-enrollment-status]');
  const pendingEl = root.querySelector('[data-enrollment-pending]');
  const authEl = root.querySelector('[data-enrollment-auth]');
  const urlEl = root.querySelector('[data-enrollment-url]');
  const codeEl = root.querySelector('[data-enrollment-code]');
  const formEl = root.querySelector('[data-enrollment-token-form]');
  const importedEl = root.querySelector('[data-enrollment-imported]');
  const stoppedEl = root.querySelector('[data-enrollment-stopped]');
  const slotEl = root.querySelector('[data-enrollment-slot]');
  const errorEl = root.querySelector('[data-enrollment-error]');
  let stopped = false;
  let submitting = false;

  function setText(el, value) {
    if (el) el.textContent = value || '';
  }

  function setError(value) {
    if (!errorEl) return;
    const text = value || '';
    errorEl.hidden = !text;
    errorEl.textContent = text;
  }

  function authReady(deviceAuth) {
    if (!deviceAuth || !deviceAuth.ready || !deviceAuth.url) return false;
    if (requiresCode && !deviceAuth.code) return false;
    return true;
  }

  function showAuth(deviceAuth) {
    const ready = authReady(deviceAuth);
    if (pendingEl) pendingEl.hidden = ready;
    if (authEl) authEl.hidden = !ready;
    if (!ready) return;
    setText(urlEl, deviceAuth.url);
    if (urlEl) urlEl.href = deviceAuth.url;
    if (requiresCode) setText(codeEl, deviceAuth.code);
  }

  function showImported(session) {
    if (importedEl) importedEl.hidden = false;
    if (stoppedEl) stoppedEl.hidden = true;
    if (pendingEl) pendingEl.hidden = true;
    if (authEl) authEl.hidden = true;
    setText(slotEl, session.imported_slot_id ? String(session.imported_slot_id) : '-');
  }

  function showStopped() {
    if (stoppedEl) stoppedEl.hidden = false;
    if (pendingEl) pendingEl.hidden = true;
    if (authEl) authEl.hidden = true;
  }

  async function poll(delay) {
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    if (stopped || !statusUrl) return;
    let payload;
    try {
      const res = await fetch(statusUrl, {
        headers: { Accept: 'application/json' },
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(`status ${res.status}`);
      payload = await res.json();
    } catch (err) {
      setError(`狀態更新失敗: ${err.message}`);
      setTimeout(() => poll(0), 2500);
      return;
    }

    const session = payload.session || {};
    setText(statusEl, session.status || '-');
    setError(session.error || payload.error || '');

    if (session.status === 'imported') {
      stopped = true;
      showImported(session);
      return;
    }

    if (session.status === 'failed' || session.status === 'cancelled' || session.status === 'expired') {
      stopped = true;
      showStopped();
      return;
    }

    showAuth(payload.device_auth);
    setTimeout(() => poll(0), authReady(payload.device_auth) ? 2000 : 1200);
  }

  if (requiresToken && formEl) {
    formEl.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (submitting || !tokenUrl) return;
      submitting = true;
      setError('');
      const button = formEl.querySelector('button[type="submit"]');
      const tokenField = formEl.querySelector('textarea[name="token"]');
      const csrfField = formEl.querySelector('input[name="_csrf"]');
      const originalButtonText = button ? button.textContent : '';
      if (button) {
        button.disabled = true;
        button.textContent = '送出中...';
      }
      try {
        const body = new URLSearchParams(new FormData(formEl));
        const res = await fetch(tokenUrl, {
          method: 'POST',
          body,
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
            'X-CSRF-Token': csrfField ? csrfField.value : '',
          },
          credentials: 'same-origin',
          cache: 'no-store',
        });
        const payload = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(payload.error || `status ${res.status}`);
        if (tokenField) tokenField.value = '';
        if (payload.session && payload.session.status === 'imported') {
          stopped = true;
          setText(statusEl, payload.session.status || '-');
          showImported(payload.session);
          return;
        }
        poll(800);
      } catch (err) {
        setError(`token 送出失敗: ${err.message}`);
        submitting = false;
        if (button) {
          button.disabled = false;
          button.textContent = originalButtonText;
        }
      }
    });
  }

  setTimeout(() => poll(0), 500);
}());
