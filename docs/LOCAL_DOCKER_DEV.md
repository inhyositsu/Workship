# Local Docker Development

This page is the canonical local Docker quickstart and troubleshooting guide.
For the default open-source path, use `docker compose up` from the repo root.
That Compose topology is the browser-first entry point and keeps the git data
plane internal to the Compose network. The older host-server split remains here
as an advanced / legacy contributor path. The browser-controlled Main Agent
runtime is implemented but currently hidden from the primary UI; its contract is documented in
[`docs/MAIN_AGENT_RUNTIME.md`](MAIN_AGENT_RUNTIME.md).

## Prerequisites

1. Docker Desktop is installed and running.
2. Node.js 20+ is available on the host.
3. You are in the repository root.
4. `npm install` has been run at least once.
5. The local settings database is writable.
6. You can open `http://127.0.0.1:3000/setup` after the first admin account is created.

If you use the helper alias, it must be run from the repo root:

```bash
npm run setup:docker-worker
```

## Build the worker image

Build the Docker worker image from the repo root:

```bash
docker build -f docker/worker.Dockerfile -t workship-worker:manual .
```

The helper script does the same build for you:

```bash
scripts/dev-docker-worker-setup
```

## Start Workship server

Start the control plane on port 3000:

```bash
npm start
```

If you are actively editing server code, watch mode is also valid:

```bash
npm run dev
```

## Start the git data plane

Start the standalone git HTTP service on port 9418:

```bash
node scripts/workship-git-http-service.js
```

The worker container reaches the host through the host-accessible control
plane and git URLs you configured in local settings.

## Apply local settings

Open the settings page:

```text
http://127.0.0.1:3000/settings
```

Set these local Docker values:

```text
worker_runtime=docker
workship_base_url=<host-accessible control-plane URL>
worker_git_base_url=<host-accessible git data-plane URL>
```

If you want the helper to write those settings directly into the local database, use:

```bash
npm run setup:docker-worker -- --write-settings
```

That helper only writes the local development settings above. It does not inject real secrets.

Before running smoke checks, you can verify the control plane and local settings with:

```bash
npm run health
```

The health check reports `PASS` / `WARN` / `FAIL` lines and does not print secret values.
Its git data plane probe follows the same URL precedence as worker payloads:
`WORKSHIP_GIT_URL`, then `worker_git_base_url`, then `workship_base_url/git`.

## Configure credentials

Use the browser-based credential enrollment flow from the app's credential pages
or `/credential-enrollments`. Do not paste real production secrets into the
Docker quickstart.
After the first admin account is created, open `/setup` and work through the wizard before dispatching any task. Confirm the Docker socket trust boundary, then enroll Codex / Claude credentials as needed, and finish by marking setup complete.
The wizard persists the Docker acknowledgement in `setup_docker_socket_ack_at`
and the completion marker in `setup_completed_at`; if `/setup` still shows
blocking items, check those settings first.
If you want to operate Workship from a local Codex / Claude Code / OpenCode session, install
the Workship operator skills described in
[`docs/LOCAL_OPERATOR_SKILLS.md`](LOCAL_OPERATOR_SKILLS.md). Browser-only usage
can continue through `/setup`, `/credential-enrollments`, dashboard, Tasks, and Projects.

Implementation notes:

- Docker implementer tasks use the Codex CLI bundled inside the worker image.
- Docker credential enrollment supports Codex and Claude; the worker image
  bundles both `codex` and `claude` CLIs.
- The Compose quick start seeds the same settings automatically and uses
  `workship-web` / `workship-git` service names instead of host gateway URLs.

## Import a local Git repository

For Docker Compose, create an empty Git Repo in `/repos`, then use it as a
passwordless local Git remote from inside your product repository:

```bash
cd ~/Dev/MyRepo
git remote add workship http://localhost:9418/MyRepo.git
git push workship main
```

After Workship has commits from worker tasks, sync in both directions:

```bash
git pull --ff-only workship main
git push workship main
```

This is intended for a single-user local Docker setup. It is enabled by
`WORKSHIP_GIT_ALLOW_ANON=1` in `docker-compose.yml` and the port is bound to
`127.0.0.1`.

This syncs your local working tree with the Workship Git Repo without using
GitHub or exposing the Docker volume path.

## Run smoke checks

Manual smoke uses the current local admin token:

```bash
WORKSHIP_URL=http://127.0.0.1:3000 \
WORKSHIP_ADMIN_TOKEN=<local-admin-token> \
scripts/smoke-runtime-manual
```

Implementer smoke requires a disposable Workship Git Repo and an exact safe repo name
(the env var keeps the legacy `MIRROR` wording):

```bash
WORKSHIP_URL=http://127.0.0.1:3000 \
WORKSHIP_ADMIN_TOKEN=<local-admin-token> \
WORKSHIP_SMOKE_IMPLEMENTER_SAFE_REPO=<disposable-repo-name> \
  scripts/smoke-runtime-implementer --repo <disposable-repo-name>
```

The implementer smoke will refuse to run unless the safe repo name matches exactly and the
Workship Git Repo contains a disposable feature branch.

## Troubleshooting

- If `npm run dev` hits `EMFILE: too many open files, watch`, use `npm start` and restart the
  server manually after edits.
- If Docker cannot resolve `host.docker.internal`, the worker container cannot reach either host
  service.
- If `/setup` keeps showing as incomplete after you have finished the flow, verify
  `setup_docker_socket_ack_at` and `setup_completed_at` in the local settings table.
- If the worker image is stale, rerun the build command before retrying smoke checks.
- If the git service is not listening on 9418, confirm `node scripts/workship-git-http-service.js`
  is still running in another terminal.

## Limitations

- This flow is for local development only.
- It does not provide PVE/LXC isolation.
- It does not manage long-running processes for you.
- It does not inject or persist production credentials.
