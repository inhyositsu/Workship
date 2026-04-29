# Worker runtime facade

## Scope

`server/worker_runtimes` is the runtime abstraction for task execution lifecycles.
It introduces a thin facade so dispatcher/routes can call runtime APIs without
depending directly on `server/pve.js`.

External contributor guidance lives in [`docs/RUNTIME_ADAPTERS.md`](../../docs/RUNTIME_ADAPTERS.md).
This README keeps the internal implementation notes concise and points readers to the external contract.

## Contract (`server/worker_runtimes/index.js`)

- `selectedRuntime(): WorkerRuntime`
- `getRuntime(id?: string): WorkerRuntime`
- `listRuntimes(): Array<{ id, label, capabilities, selected }>`
- `capabilities(id?: string): RuntimeCapabilities`
- `spawnTask(task): Promise<string>`
- `spawnLiveAgent(spec): Promise<string>`
- `exec(runtimeId, argv, opts?): Promise<string>`
- `attachPty(runtimeId, spec): IPty`
- `readFile(runtimeId, path, opts?): Promise<string>`
- `stop(runtimeId): Promise<void>`
- `start(runtimeId): Promise<void>`
- `destroy(runtimeId): Promise<void>`
- `isRunning(runtimeId): Promise<boolean>`
- `recoverStuckRuntime(runtimeId): Promise<void>`
- `supportsLiveAgent(id?: string): boolean`

`RuntimeCapabilities` currently contains:

- `supportsTask`
- `supportsLiveAgent`
- `supportsImplementer`
- `supportsPty`
- `supportsRootfsWrite`
- `supportsMounts`
- `supportsExec`

`runtimeId` is the runtime instance identifier returned by `spawnTask(task)`.
If a prefixed form is used, `runtime:instance`, the prefix selects runtime.
Without prefix, the selected runtime from `settings.worker_runtime` is used.

Dispatcher and routes should call the facade, not the adapters directly.

## PVE adapter (`server/worker_runtimes/pve.js`)

The PVE adapter keeps the same behavior as direct `pve` calls in phase 1:

- `spawnTask` → `pve.spawn(task)`
- `spawnLiveAgent` → `pve.spawnLiveAgent(spec)`
- `exec` → `pve.pct('exec', runtimeId, '--', ...argv)` (argv array required)
- `attachPty` → `node-pty.spawn('ssh', argv, ptyOpts)` with `ssh -tt <host> pct exec <id> -- sudo -u worker tmux attach-session -t <sessionName>`
- `readFile` → `exec(['cat', path])`
- `start` / `stop` / `destroy` / `isRunning` → `pve` equivalents
- `capabilities` → all listed capabilities are `true`
- `supportsLiveAgent` → `true` for backward compatibility
- `recoverStuckRuntime` → `pve.pct('unlock', runtimeId)` plus
  `pve.pct('destroy', runtimeId, '--purge', '1')`
- `template:<id>` special-case in `recoverStuckRuntime` only runs unlock
  for template-id best-effort recovery.

`attachPty` spec fields:

- `kind: 'task' | 'live'`
- `sessionName` is required and selects the tmux session name
- `user` defaults to `worker`
- task PTY fallback size is `160x40` with `resizePolicy: 'fixed'`
- live PTY fallback size is `80x24` with `resizePolicy: 'client'`

These are current PVE adapter details, not universal requirements for every runtime.

## Docker adapter (`server/worker_runtimes/docker.js`)

The Docker adapter is the local manual / implementer MVP:

- `spawnTask` accepts `mode=manual`, `mode=implement`, and `mode=plan`
- `mode=manual` still checks out the selected agent backend credential slot;
  the auth file is installed before the empty tmux starts and checked in when
  the task is finished/destroyed
- manual `worker_backend=claude` tasks mount the host Claude package into the
  container; Codex manual tasks use the Codex CLI installed inside the image
- container name is `workship-task-${task.id.slice(0,8)}`
- the worker image bakes only `scripts/worker-bootstrap-stub.sh`; every task
  fetches the current `scripts/worker-bootstrap.sh` stage-2 from the Workship
  server, matching the PVE template model
- `docker_worker_image` / `WORKSHIP_DOCKER_WORKER_IMAGE` selects the image tag
  passed to `docker run`; if unset, the runtime keeps the historical
  `workship-worker:manual` fallback
- `docker_network` / `WORKSHIP_DOCKER_NETWORK` is appended as `--network` when
  configured so Compose workers and credential enrollment containers can reach
  the `workship-web` and `workship-git` service names
- `spawnTask()` stores runtime refs as `docker:<container-name>` so later
  exec / stop / destroy calls keep routing to Docker even if the selected
  runtime setting changes.
- labels include `workship.task_id` and `workship.runtime=docker`
- `exec` / `readFile` run through `docker exec -u worker`
- `attachPty` first tries `docker exec -it -u worker <container> tmux attach-session -t task`
  through `node-pty`
- if local `node-pty` cannot spawn a PTY, `attachPty` falls back to a tmux
  polling bridge: output uses `tmux capture-pane`; input uses `tmux send-keys`
- `stop` / `destroy` / `isRunning` map to Docker container lifecycle commands
- `supportsLiveAgent` is `false`
- `supportsImplementer` is `true`
- Codex implementer tasks use the Codex CLI installed inside the worker image.
  They do not mount or execute the Mac host's Codex package.
- Claude implementer tasks use the same lookup order with
  `WORKSHIP_CLAUDE_PACKAGE_ROOT` and `settings.worker_claude_package_root`, and
  resolve the `@anthropic-ai/claude-code` package root.

For the external contract, adapter checklist, security boundary, and test checklist,
see [`docs/RUNTIME_ADAPTERS.md`](../../docs/RUNTIME_ADAPTERS.md).

Build the image from the repo root:

```bash
docker build -f docker/worker.Dockerfile -t workship-worker:manual .
```

Run the smoke scripts after setting `WORKSHIP_URL` and `WORKSHIP_ADMIN_TOKEN`:

```bash
scripts/smoke-runtime-manual
WORKSHIP_SMOKE_IMPLEMENTER_SAFE_REPO=disposable-mirror \
  scripts/smoke-runtime-implementer --repo disposable-mirror
```
