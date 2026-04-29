const uiAuth = require('./ui_auth');
const { getSetting } = require('./settings');
const runtimeFacade = require('./worker_runtimes');
const credentialPool = require('./credential_pool');
const codexCredentialPool = require('./codex_credential_pool');
const enrollment = require('./credential_enrollment');

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function parseUnixSetting(key) {
  const raw = String(getSetting(key, '') || '').trim();
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

function normalizeUrl(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function countSlotStates(rows) {
  return rows.reduce((acc, row) => {
    acc.total += 1;
    acc[row.status] = (acc[row.status] || 0) + 1;
    if (row.status === 'idle') acc.available += 1;
    return acc;
  }, { total: 0, available: 0 });
}

function buildSettingCheck({ id, label, value, required, detail, href }) {
  const normalized = typeof value === 'string' ? value.trim() : value;
  const ok = Boolean(normalized);
  return {
    id,
    label,
    status: ok ? 'ok' : (required ? 'fail' : 'warn'),
    detail,
    href,
    value: normalized || '',
  };
}

function providerSlotSummary(providerId) {
  const rows = providerId === 'codex'
    ? codexCredentialPool.list()
    : credentialPool.list();
  return {
    rows,
    counts: countSlotStates(rows),
  };
}

function credentialCheckForProvider(provider, runtimeSupportsEnrollment) {
  const summary = providerSlotSummary(provider.id);
  return {
    id: `credential-${provider.id}`,
    label: `${provider.label} credential slots`,
    status: runtimeSupportsEnrollment && summary.counts.available > 0 ? 'ok' : 'warn',
    provider: provider.id,
    auth_path: provider.authPath,
    login_hint: provider.loginHint,
    public_slot_path: provider.publicSlotPath,
    enroll_path: '/credential-enrollments',
    counts: summary.counts,
    available: summary.counts.available > 0,
  };
}

function pushUnique(list, item) {
  if (!item) return;
  if (list.some((row) => row.id === item.id)) return;
  list.push(item);
}

function buildMainAgentReadiness({ canComplete, runtime, credentialChecks }) {
  const supportsRuntime = Boolean(runtime?.capabilities?.supportsMainAgent);
  const availableCredentials = credentialChecks.reduce((sum, check) => sum + (check.counts?.available || 0), 0);
  const hasAvailableCredentials = availableCredentials > 0;
  const canStart = Boolean(canComplete) && supportsRuntime && hasAvailableCredentials;

  let primaryHref = '/main-agent/new';
  let actionLabel = 'Open Main Agent';
  let reason = 'Setup is ready for a Main Agent session.';

  if (!canComplete) {
    primaryHref = '/setup';
    actionLabel = 'Review setup';
    reason = 'Resolve the setup blocking items first.';
  } else if (!supportsRuntime) {
    primaryHref = '/settings';
    actionLabel = 'Review runtime settings';
    reason = 'Selected runtime does not support Main Agent sessions.';
  } else if (!hasAvailableCredentials) {
    primaryHref = '/credential-enrollments';
    actionLabel = 'Open credential enrollment';
    reason = 'No available credential slots are ready for Main Agent.';
  }

  return {
    supports_runtime: supportsRuntime,
    has_available_credentials: hasAvailableCredentials,
    available_credentials: availableCredentials,
    can_start: canStart,
    primary_href: primaryHref,
    action_label: actionLabel,
    reason,
  };
}

function getSetupState(options = {}) {
  const completedAt = parseUnixSetting('setup_completed_at');
  const dockerSocketAckAt = parseUnixSetting('setup_docker_socket_ack_at');
  const hasAdminUser = uiAuth.countUsers() > 0;

  let runtimeId = '';
  let runtimeLabel = '';
  let runtimeCapabilities = {};
  let runtimeRegistered = true;
  let runtimeError = '';
  try {
    runtimeId = runtimeFacade.selectedRuntimeId();
    const selected = runtimeFacade.selectedRuntime();
    runtimeLabel = selected?.label || runtimeId || '';
    runtimeCapabilities = runtimeFacade.capabilities(runtimeId);
  } catch (err) {
    runtimeRegistered = false;
    runtimeError = err?.message || String(err);
  }

  const runtime = {
    id: runtimeId,
    label: runtimeLabel || runtimeId || 'unknown',
    capabilities: runtimeCapabilities,
    registered: runtimeRegistered,
    error: runtimeError,
  };

  const workshipBaseUrl = normalizeUrl(getSetting('workship_base_url', ''));
  const workerGitBaseUrl = normalizeUrl(getSetting('worker_git_base_url', ''));
  const dockerWorkerImage = String(getSetting('docker_worker_image', '') || '').trim();
  const dockerNetwork = String(getSetting('docker_network', '') || '').trim();
  const dockerRuntime = runtime.id === 'docker';
  const runtimeSupportsEnrollment = Boolean(runtime.capabilities?.supportsCredentialEnrollment);

  const settingsChecks = [
    buildSettingCheck({
      id: 'setting-worker-runtime',
      label: 'worker_runtime',
      value: runtimeRegistered ? runtime.id : '',
      required: true,
      detail: runtimeRegistered ? `Selected runtime: ${runtime.label}` : runtimeError,
      href: '/settings',
    }),
    buildSettingCheck({
      id: 'setting-workship-base-url',
      label: 'workship_base_url',
      value: workshipBaseUrl,
      required: true,
      detail: workshipBaseUrl ? `Control plane URL: ${workshipBaseUrl}` : 'Set a host-accessible control-plane URL',
      href: '/settings',
    }),
    buildSettingCheck({
      id: 'setting-worker-git-base-url',
      label: 'worker_git_base_url',
      value: workerGitBaseUrl,
      required: dockerRuntime,
      detail: workerGitBaseUrl
        ? `Git data plane URL: ${workerGitBaseUrl}`
        : (dockerRuntime ? 'Docker runtime needs a worker git data-plane URL' : 'Optional for non-Docker runtimes'),
      href: '/settings',
    }),
    buildSettingCheck({
      id: 'setting-docker-worker-image',
      label: 'docker_worker_image',
      value: dockerWorkerImage,
      required: dockerRuntime,
      detail: dockerWorkerImage || (dockerRuntime ? 'Set the Docker worker image tag' : 'Only required for Docker runtime'),
      href: '/settings',
    }),
    buildSettingCheck({
      id: 'setting-docker-network',
      label: 'docker_network',
      value: dockerNetwork,
      required: dockerRuntime,
      detail: dockerNetwork || (dockerRuntime ? 'Set the Compose network name' : 'Only required for Docker runtime'),
      href: '/settings',
    }),
    buildSettingCheck({
      id: 'setting-docker-socket-ack',
      label: 'setup_docker_socket_ack_at',
      value: dockerSocketAckAt,
      required: dockerRuntime,
      detail: dockerRuntime
        ? 'Confirm the Docker socket trust boundary before completing setup'
        : 'Not required for non-Docker runtimes',
      href: '/setup',
    }),
    buildSettingCheck({
      id: 'setting-setup-completed',
      label: 'setup_completed_at',
      value: completedAt,
      required: false,
      detail: completedAt ? 'Setup has been marked complete' : 'Setup has not been completed yet',
      href: '/setup',
    }),
  ];

  const healthChecks = [
    {
      id: 'runtime-dispatch-capability',
      label: 'worker runtime can dispatch tasks',
      status: runtimeCapabilities?.supportsTask ? 'ok' : 'fail',
      detail: runtimeCapabilities?.supportsTask
        ? 'Task dispatch is available'
        : 'Selected runtime cannot dispatch tasks',
    },
    {
      id: 'runtime-enrollment-capability',
      label: 'credential enrollment support',
      status: runtimeSupportsEnrollment ? 'ok' : 'warn',
      detail: runtimeSupportsEnrollment
        ? 'Browser enrollment routes can import credentials'
        : 'Selected runtime does not expose credential enrollment',
      href: '/credential-enrollments',
    },
    {
      id: 'runtime-pty-capability',
      label: 'PTY access',
      status: runtimeCapabilities?.supportsPty ? 'ok' : 'warn',
      detail: runtimeCapabilities?.supportsPty
        ? 'Credential enrollment can surface a PTY when needed'
        : 'No PTY support on the selected runtime',
    },
    {
      id: 'runtime-selected',
      label: 'selected runtime registered',
      status: runtimeRegistered ? 'ok' : 'fail',
      detail: runtimeRegistered ? `${runtime.label} is registered` : runtimeError,
      href: '/settings',
    },
  ];

  const providers = enrollment.listProviders();
  const credentialChecks = providers.map((provider) =>
    credentialCheckForProvider(provider, runtimeSupportsEnrollment)
  );

  const blocking = [];
  const warnings = [];

  for (const check of settingsChecks) {
    if (check.id === 'setting-docker-socket-ack') {
      continue;
    }
    if (check.status === 'fail') {
      pushUnique(blocking, {
        id: check.id,
        label: check.label,
        reason: check.detail || '',
        href: check.href || null,
        status: check.status,
      });
    } else if (check.status === 'warn' && check.id !== 'setting-setup-completed') {
      pushUnique(warnings, {
        id: check.id,
        label: check.label,
        reason: check.detail || '',
        href: check.href || null,
        status: check.status,
      });
    }
  }

  for (const check of healthChecks) {
    if (check.status === 'fail') {
      pushUnique(blocking, {
        id: check.id,
        label: check.label,
        reason: check.detail || '',
        href: check.href || null,
        status: check.status,
      });
    } else if (check.status === 'warn') {
      pushUnique(warnings, {
        id: check.id,
        label: check.label,
        reason: check.detail || '',
        href: check.href || null,
        status: check.status,
      });
    }
  }

  if (!hasAdminUser) {
    pushUnique(blocking, {
      id: 'admin-user',
      label: 'first UI admin exists',
      reason: 'Create the first admin account via /login before using setup',
      href: '/login',
      status: 'fail',
    });
  }

  if (dockerRuntime && !dockerSocketAckAt) {
    pushUnique(blocking, {
      id: 'docker-socket-trust',
      label: 'Docker socket trust acknowledged',
      reason: 'Confirm the Docker socket trust boundary before completing setup',
      href: '/setup',
      status: 'fail',
    });
  }

  if (dockerRuntime) {
    if (!workerGitBaseUrl) {
      pushUnique(blocking, {
        id: 'docker-worker-git-url',
        label: 'worker_git_base_url is configured',
        reason: 'Docker runtime needs a worker git data-plane URL',
        href: '/settings',
        status: 'fail',
      });
    }
    if (!dockerWorkerImage) {
      pushUnique(blocking, {
        id: 'docker-worker-image',
        label: 'docker_worker_image is configured',
        reason: 'Docker runtime needs an image tag for worker containers',
        href: '/settings',
        status: 'fail',
      });
    }
    if (!dockerNetwork) {
      pushUnique(blocking, {
        id: 'docker-network',
        label: 'docker_network is configured',
        reason: 'Docker runtime needs the Compose network name',
        href: '/settings',
        status: 'fail',
      });
    }
    if (!runtimeSupportsEnrollment) {
      pushUnique(blocking, {
        id: 'docker-enrollment-capability',
        label: 'credential enrollment is supported',
        reason: 'Docker onboarding expects the runtime to expose credential enrollment',
        href: '/credential-enrollments',
        status: 'fail',
      });
    }
  }

  for (const check of credentialChecks) {
    if (!check.available) {
      pushUnique(warnings, {
        id: `${check.id}-empty`,
        label: check.label,
        reason: `No available ${check.provider === 'codex' ? 'Codex' : 'Claude'} credential slots are available`,
        href: check.public_slot_path || check.enroll_path,
        status: 'warn',
      });
    }
  }

  const mainAgentReadiness = buildMainAgentReadiness({
    canComplete: blocking.length === 0,
    runtime,
    credentialChecks,
  });

  const actions = [
    { id: 'open-setup', label: 'Open setup wizard', href: '/setup', method: 'GET' },
    { id: 'open-enrollments', label: 'Open credential enrollments', href: '/credential-enrollments', method: 'GET' },
    { id: 'open-claude-slots', label: 'Open Claude slots', href: '/credentials', method: 'GET' },
    { id: 'open-codex-slots', label: 'Open Codex slots', href: '/codex-credentials', method: 'GET' },
    { id: 'open-settings', label: 'Review settings', href: '/settings', method: 'GET' },
  ];

  return {
    completed_at: completedAt,
    docker_socket_ack_at: dockerSocketAckAt,
    has_admin_user: hasAdminUser,
    runtime,
    settings_checks: settingsChecks,
    health_checks: healthChecks,
    credential_checks: credentialChecks,
    main_agent_readiness: mainAgentReadiness,
    blocking,
    warnings,
    actions,
    can_complete: blocking.length === 0,
    completed: Boolean(completedAt),
    debug: Boolean(options.debug),
    generated_at: nowSec(),
  };
}

module.exports = { getSetupState };
