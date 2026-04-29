// app.js — minimal client glue for the Workship redesign.
// Drop into /static/js/app.js. No dependencies.

(function () {
  var app = document.querySelector('.app');
  if (app && localStorage.getItem('ws-sidebar') === 'collapsed') {
    app.classList.add('collapsed');
  }

  function syncSidebarToggle() {
    var app = document.querySelector('.app');
    var collapseBtn = document.getElementById('sb-collapse');
    if (!app || !collapseBtn) return;
    var collapsed = app.classList.contains('collapsed');
    var label = collapsed ? '展開側欄' : '收合側欄';
    collapseBtn.textContent = collapsed ? '›' : '‹';
    collapseBtn.title = label;
    collapseBtn.setAttribute('aria-label', label);
    collapseBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
  }

  // Theme toggle
  var themeBtn = document.getElementById('theme-toggle');
  if (themeBtn) {
    themeBtn.addEventListener('click', function () {
      var html = document.documentElement;
      var isDark = html.classList.contains('theme-dark');
      html.classList.toggle('theme-dark', !isDark);
      html.classList.toggle('theme-light', isDark);
      localStorage.setItem('ws-theme', isDark ? 'light' : 'dark');
    });
  }

  // Sidebar collapse
  var collapseBtn = document.getElementById('sb-collapse');
  if (collapseBtn) {
    syncSidebarToggle();
    collapseBtn.addEventListener('click', function () {
      var app = document.querySelector('.app');
      if (!app) return;
      app.classList.toggle('collapsed');
      var collapsed = app.classList.contains('collapsed');
      localStorage.setItem('ws-sidebar', collapsed ? 'collapsed' : 'expanded');
      syncSidebarToggle();
    });
  }

  // ⌘K stub — wire up to your command palette
  window.openCmdK = function () {
    // TODO: implement command palette overlay
    console.log('[workship] ⌘K pressed');
  };
  document.addEventListener('keydown', function (e) {
    if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
      e.preventDefault();
      window.openCmdK();
    }
  });

  document.addEventListener('click', function (e) {
    var openTab = e.target.closest('[data-open-tab]');
    if (openTab) {
      var targetTab = openTab.getAttribute('data-open-tab');
      var scope = openTab.closest('.task-workbench') || document;
      var tabButton = scope.querySelector('[data-tab-target="' + targetTab + '"]');
      if (tabButton) tabButton.click();
    }

    var tab = e.target.closest('[data-tab-target]');
    if (!tab) return;
    var tabs = tab.closest('[data-tabs]');
    if (!tabs) return;
    var id = tab.getAttribute('data-tab-target');
    var root = tab.closest('.task-workbench') || tabs.parentElement || document;
    if (root.classList) {
      root.classList.toggle('is-monitor-active', id === 'monitor');
    }
    tabs.querySelectorAll('[data-tab-target]').forEach(function (btn) {
      var active = btn.getAttribute('data-tab-target') === id;
      btn.classList.toggle('active', active);
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    root.querySelectorAll('[data-tab-panel]').forEach(function (panel) {
      var active = panel.getAttribute('data-tab-panel') === id;
      panel.classList.toggle('is-active', active);
      panel.hidden = !active;
    });
    document.dispatchEvent(new CustomEvent('workship:tabchange', {
      detail: { id: id, root: root },
    }));
  });

  document.querySelectorAll('.task-workbench').forEach(function (root) {
    var active = root.querySelector('[data-tab-panel].is-active');
    root.classList.toggle('is-monitor-active', active && active.getAttribute('data-tab-panel') === 'monitor');
  });
})();
