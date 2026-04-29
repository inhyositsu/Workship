// Live Terminal client — boots xterm.js, connects to the admin_pty_ws
// WebSocket endpoint, and wires keystroke / resize / keepalive messages.
//
// Loaded by server/views/tasks/detail.ejs only when the task is implementer
// + status in running/dispatching, so this file assumes those preconditions.

/* global Terminal, FitAddon */

function buildWebSocketUrl(pathname, ticket) {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}${pathname}?ticket=${encodeURIComponent(ticket)}`;
}

function bootTerminal(entityId, ticket, wsPath) {
  const termEl = document.getElementById('terminal');
  if (!termEl) return;
  const shouldSendResize = true;
  const widthButtons = Array.from(document.querySelectorAll('[data-terminal-width]'));
  const widthStorageKey = 'workship-terminal-width';
  const validWidths = new Set(['fit', '80', '120', '160', '200', '240']);
  let widthMode = localStorage.getItem(widthStorageKey) || 'fit';
  if (!validWidths.has(widthMode)) widthMode = 'fit';

  function isVisible() {
    const rect = termEl.getBoundingClientRect();
    return rect.width > 20 && rect.height > 20;
  }

  let started = false;
  let term = null;
  let fit = null;
  let ws = null;
  let lastCols = 0;
  let lastRows = 0;

  function fixedCols() {
    if (widthMode === 'fit') return 0;
    const cols = Number.parseInt(widthMode, 10);
    return Number.isFinite(cols) ? cols : 0;
  }

  function cellWidthPx() {
    const width = term
      && term._core
      && term._core._renderService
      && term._core._renderService.dimensions
      && term._core._renderService.dimensions.css
      && term._core._renderService.dimensions.css.cell
      && term._core._renderService.dimensions.css.cell.width;
    return Number.isFinite(width) && width > 0 ? width : 8.2;
  }

  function updateWidthControls() {
    widthButtons.forEach((btn) => {
      const active = btn.getAttribute('data-terminal-width') === widthMode;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  function applyWidthMode() {
    const cols = fixedCols();
    if (cols > 0) {
      termEl.classList.add('is-fixed-cols');
      termEl.style.width = `${Math.ceil(cols * cellWidthPx()) + 28}px`;
      return cols;
    }
    termEl.classList.remove('is-fixed-cols');
    termEl.style.width = '';
    return 0;
  }

  function scheduleFit() {
    if (!started) {
      startTerminal();
      return;
    }
    if (!term || !fit || !isVisible()) return;
    const delays = [0, 50, 120, 260, 600, 1000];
    delays.forEach((delay) => {
      setTimeout(() => {
        if (!term || !fit || !isVisible()) return;
        const cols = applyWidthMode();
        try { fit.fit(); } catch { return; }
        if (cols > 0 && term.cols !== cols) {
          try { term.resize(cols, term.rows); } catch {}
        }
        try { term.refresh(0, Math.max(0, term.rows - 1)); } catch {}
        if (term.cols === lastCols && term.rows === lastRows) return;
        lastCols = term.cols;
        lastRows = term.rows;
        if (shouldSendResize && ws && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({
              type: 'resize', cols: term.cols, rows: term.rows,
            }));
          } catch {}
        }
      }, delay);
    });
  }

  function startTerminal() {
    if (started || !isVisible()) return;
    started = true;

    term = new Terminal({
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      fontSize: 13,
      cursorBlink: true,
      scrollback: 5000,
      theme: { background: '#000000' },
    });
    fit = new FitAddon.FitAddon();
    term.loadAddon(fit);
    term.open(termEl);
    scheduleFit();

    const path = wsPath || `/api/admin/tasks/${encodeURIComponent(entityId)}/pty`;
    const url = buildWebSocketUrl(path, ticket);
    ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';

    function sendResize() {
      scheduleFit();
    }

    ws.onopen = () => sendResize();

    ws.onmessage = (ev) => {
      const data = typeof ev.data === 'string'
        ? ev.data
        : new TextDecoder().decode(new Uint8Array(ev.data));
      // Filter out our own control echoes (server sends {type:'pong'} as string).
      if (data.length > 0 && data.charCodeAt(0) === 0x7b /* '{' */) {
        try {
          const m = JSON.parse(data);
          if (m && (m.type === 'pong' || m.type === 'resize')) return;
        } catch { /* fall through — not JSON, render as data */ }
      }
      term.write(data);
    };

    ws.onclose = (e) => {
      try {
        term.write(`\r\n\x1b[31m[disconnected: ${e.code} ${e.reason || ''}]\x1b[0m\r\n`);
      } catch {}
    };
    ws.onerror = () => {
      try { term.write('\r\n\x1b[31m[websocket error]\x1b[0m\r\n'); } catch {}
    };

    term.onData((d) => {
      if (ws.readyState === WebSocket.OPEN) {
        try { ws.send(d); } catch {}
      }
    });

    let resizeTimer = 0;
    const debouncedWindowResize = () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(sendResize, 160);
    };
    window.addEventListener('resize', debouncedWindowResize);
    ws.addEventListener('close', () => window.removeEventListener('resize', debouncedWindowResize));

    // App-level keepalive — WS level pings exist but some proxies drop idle
    // connections anyway. 25s stays well under most proxy idle timeouts.
    const pingTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: 'ping' })); } catch {}
      }
    }, 25_000);
    ws.addEventListener('close', () => clearInterval(pingTimer));
  }

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      scheduleFit();
    });
    ro.observe(termEl);
  }
  widthButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.getAttribute('data-terminal-width') || 'fit';
      if (!validWidths.has(next)) return;
      widthMode = next;
      localStorage.setItem(widthStorageKey, widthMode);
      updateWidthControls();
      scheduleFit();
    });
  });
  updateWidthControls();
  const visibilityStarter = () => {
    startTerminal();
    if (started) window.removeEventListener('resize', visibilityStarter);
  };
  window.addEventListener('resize', visibilityStarter);
  document.addEventListener('workship:tabchange', (ev) => {
    if (!ev.detail || ev.detail.id === 'monitor') scheduleFit();
  });
  setTimeout(startTerminal, 0);
}

window.bootTerminal = bootTerminal;
