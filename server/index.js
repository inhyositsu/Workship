// Workship — Express entry point
//
// Binds WORKSHIP_BIND or 127.0.0.1. Browser UI routes are protected by
// first-party Workship sessions; worker/API/git routes keep token auth.
// See docs/SPEC.md §4.
//
// v0.1 — skeleton. Most routes are stubs; fill in as we march through
// the roadmap in SPEC §16.

const express = require('express');
const morgan = require('morgan');
const http = require('node:http');
const path = require('node:path');
const { db, migrate } = require('./db');
const uiAuth = require('./ui_auth');
const { getSetting } = require('./settings');

// Auto-migrate on startup so `npm run dev` after pulling new schema
// "just works" without the user remembering to run migrate first.
migrate();
uiAuth.bootstrapUserFromEnv();

const app = express();
const liveAgentRuntime = require('./live_agent_runtime');

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

app.locals.statusLabel = require('./ui/semantics').STATUS_LABEL;
app.locals.formatTime = (unix) =>
  new Date(unix * 1000).toLocaleString('zh-TW', { hour12: false });
app.locals.icon = require('./view_helpers/icon');
app.locals.ui = require('./view_helpers/ui');

app.use(morgan('tiny'));
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true }));
app.use('/static', express.static(path.join(__dirname, '..', 'web', 'public')));
app.use((req, res, next) => {
  const pathname = req.path || '/';
  const firstSegment = pathname.split('/').filter(Boolean)[0] || 'dashboard';
  res.locals.currentPath = pathname;
  res.locals.activeNav = {
    '': 'dashboard',
    tasks: 'tasks',
    drafts: 'drafts',
    projects: 'projects',
    roles: 'roles',
    skills: 'skills',
    mirrors: 'mirrors',
    assets: 'assets',
    credentials: 'credentials',
    'codex-credentials': 'codex',
    'credential-enrollments': 'credentials',
    'live-agents': 'live',
    logs: 'logs',
    settings: 'settings',
    setup: 'setup',
    account: 'account',
  }[firstSegment] || firstSegment;
  next();
});

// Browsers request this automatically. Keep it outside UI auth so a missing
// favicon cannot redirect to /login and rotate the public login CSRF cookie.
app.get('/favicon.ico', (req, res) => res.status(204).end());

// Browser auth routes. /login is public; /logout and /account apply their
// own UI session checks inside routes/auth.js.
app.use('/', require('./routes/auth'));

// Serve scripts/main-role.md as the canonical Main system-prompt.
// Worker CT bootstrap fetches this at task start time so edits to the
// file take effect without rebaking the template CT.
app.get('/main-role.md', (req, res) => {
  res.type('text/markdown; charset=utf-8');
  require('node:fs').createReadStream(
    require('node:path').join(__dirname, '..', 'scripts', 'main-role.md')
  ).on('error', () => res.status(500).send('main-role.md not found')).pipe(res);
});

// Planner system-prompt — mode='plan' CTs fetch this instead of main-role.md.
app.get('/planner-role.md', (req, res) => {
  res.type('text/markdown; charset=utf-8');
  require('node:fs').createReadStream(
    require('node:path').join(__dirname, '..', 'scripts', 'planner-role.md')
  ).on('error', () => res.status(500).send('planner-role.md not found')).pipe(res);
});

app.get('/worker-role.md', (req, res) => {
  res.type('text/markdown; charset=utf-8');
  require('node:fs').createReadStream(
    require('node:path').join(__dirname, '..', 'scripts', 'worker-role.md')
  ).on('error', () => res.status(500).send('worker-role.md not found')).pipe(res);
});

app.get('/reviewer-role.md', (req, res) => {
  res.type('text/markdown; charset=utf-8');
  require('node:fs').createReadStream(
    require('node:path').join(__dirname, '..', 'scripts', 'reviewer-role.md')
  ).on('error', () => res.status(500).send('reviewer-role.md not found')).pipe(res);
});

// Serve whitelisted files under scripts/ so CT bootstrap can fetch the
// canonical stage-2 bootstrap + worker config from repo at boot. Template
// only keeps a tiny stub that curls these — keeps repo as single source
// of truth, no template rebake needed when these change.
const SCRIPT_WHITELIST = new Set([
  'worker-bootstrap.sh',
  'worker-claude-settings.json',
  'workship-run',
  'workship-diff-summary',
]);
app.get('/scripts/:name', (req, res) => {
  const { name } = req.params;
  if (!SCRIPT_WHITELIST.has(name)) return res.status(404).send('not in whitelist');
  const ct = name.endsWith('.json')
    ? 'application/json; charset=utf-8'
    : 'text/plain; charset=utf-8';
  res.type(ct);
  require('node:fs').createReadStream(
    require('node:path').join(__dirname, '..', 'scripts', name)
  ).on('error', () => res.status(500).send(`${name} not found`)).pipe(res);
});

// Worker/Admin API routes keep their explicit Bearer-token auth model and
// are intentionally mounted before browser UI session middleware.
app.use('/api/admin',require('./routes/admin_api'));
app.use('/api/operator', require('./routes/operator_api'));
app.use('/api',     require('./routes/api'));

// Git proxy — serve bare mirrors via git-http-backend.
// Mounted AFTER json/urlencoded parsers but git's content-types
// (x-git-upload-pack-request / x-git-receive-pack-request) don't match
// those parsers, so req body stream is untouched when /git handler runs.
app.use('/git',     require('./routes/git'));

// Browser UI routes require first-party Workship sessions and CSRF on
// unsafe methods. API, worker bootstrap, and git routes above are excluded.
app.use(uiAuth.requireUiAuth);
app.use(uiAuth.csrfProtection);
app.use((req, res, next) => {
  res.locals.setupCompleted = Boolean(String(getSetting('setup_completed_at', '') || '').trim());
  next();
});
app.use('/',        require('./routes/dashboard'));
app.use('/drafts',  require('./routes/drafts'));
app.use('/tasks',   require('./routes/tasks'));
app.use('/projects',require('./routes/projects'));
app.use('/skills',  require('./routes/skills'));
app.use('/roles',   require('./routes/roles'));
const reposRoutes = require('./routes/mirrors');
app.use('/repos',   reposRoutes);
app.use('/mirrors', reposRoutes);
app.use('/assets',  require('./routes/assets'));
app.use('/logs',    require('./routes/logs'));
app.use('/settings',require('./routes/settings'));
app.use('/setup',   require('./routes/setup'));
app.use('/credentials', require('./routes/credentials'));
app.use('/codex-credentials', require('./routes/codex_credentials'));
app.use('/credential-enrollments', require('./routes/credential_enrollments'));
app.use('/chat',    require('./routes/chat'));
app.use('/main-agent', require('./routes/main_agents'));
app.use('/live-agents', require('./routes/live_agents'));
app.use('/dev', require('./routes/dev'));

// 404
app.use((req, res) => res.status(404).send('Not found'));

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.WORKSHIP_BIND || '127.0.0.1';
const IS_PUBLIC_BIND = HOST === '0.0.0.0' || HOST === '::';

// Wrap Express in a bare http.Server so we can attach a WebSocket upgrade
// handler for the Live Terminal feature (admin_pty_ws). Polling endpoints
// under /api/admin/tasks/:id/tmux and /tasks/:id/tmux are unchanged.
const server = http.createServer(app);
const { attachPtyWss } = require('./routes/admin_pty_ws');
attachPtyWss(server);

if (IS_PUBLIC_BIND) {
  console.warn(
    `[workship] WARNING: WORKSHIP_BIND=${HOST} exposes the HTTP listener on all interfaces. ` +
    'Put Workship behind an HTTPS/authenticated reverse proxy, and set WORKSHIP_COOKIE_SECURE=1 ' +
    'when HTTPS is enabled.'
  );
}

server.listen(PORT, HOST, () => {
  console.log(`[workship] listening on http://${HOST}:${PORT}`);
  liveAgentRuntime.recoverLiveAgentSessions().catch((err) => {
    console.error('[live-agent-runtime] recover failed:', err.message || String(err));
  });
  // Start the dispatcher tick after the HTTP server is live so any log
  // flurry doesn't interleave with the "listening" banner.
  require('./credential_enrollment').startCleanupLoop();
  if (process.env.WORKSHIP_DISABLE_DISPATCHER === '1') {
    console.log('[workship] dispatcher disabled by WORKSHIP_DISABLE_DISPATCHER=1');
  } else {
    require('./dispatcher').start();
  }
});
