# Contributing to Workship

Thanks for taking the time to improve Workship. This project is still early, so the most useful contributions are focused fixes, documentation hardening, runtime adapter improvements, and tests that protect the onboarding path.

For AI coding agents, also read [`AGENTS.md`](AGENTS.md). It contains the maintenance rules and security boundaries that automated contributors should follow.

## Development Setup

Use Node.js 20 or newer.

```bash
npm install
npm test
npm run lint:style
```

For a local end-to-end setup:

```bash
npm run local:up
```

This starts Docker Compose, waits for Workship to become ready, and can install the Workship MCP server / operator skills for your local Agent CLI.

If you only need the containers:

```bash
docker compose up -d --build
```

Open:

```text
http://127.0.0.1:3000
```

Then create the first admin account and complete `/setup`.

## Useful Commands

```bash
npm test
npm run lint:style
npm run lint:style:strict
npm run health
npm start
npm run dev
```

Notes:

- `npm test` starts temporary local test servers. In restricted sandboxes it may fail if the process cannot listen on localhost.
- `npm run health` checks the currently running local environment. A failure can mean Docker or Workship is not running, not necessarily that the code is broken.

## Pull Request Expectations

Keep changes scoped and reviewable.

- Include tests for behavioral changes.
- Update docs when changing public workflows, API contracts, runtime behavior, setup, or security boundaries.
- Avoid unrelated formatting churn.
- Do not commit generated runtime data, local databases, credentials, logs, or private handoff notes.
- Prefer small PRs over broad rewrites.

Before submitting:

```bash
npm test
npm run lint:style
```

## Security And Secrets

Never commit secrets or local runtime state.

Do not commit:

- `data/*.db`
- `.env` files with real values
- `.claude/`
- `.codex/`
- OAuth credential JSON
- API keys, PATs, private keys, or SSH keys
- local handoff folders or machine-specific deployment notes

Use placeholders in examples:

- `workship.example.invalid`
- `workship@example.invalid`
- `ExampleApp`
- `ExamplePackets`
- `ExampleResources`

Workship's security model depends on credential separation:

- Worker runtimes must not receive GitHub credentials.
- GitHub PATs must not be persisted in the repository, image, or database.
- Admin API, task API, Git data plane, and browser UI auth are separate token planes.

## Database Changes

SQLite migrations live in `server/migrations/`.

- Add a new `NNN-slug.sql` migration for schema changes.
- Do not edit old migrations.
- Make migrations deterministic and safe on a fresh database.
- Update tests and docs for API-visible schema changes.

## Runtime Adapter Changes

Runtime behavior is documented in [`docs/RUNTIME_ADAPTERS.md`](docs/RUNTIME_ADAPTERS.md).

- Route runtime operations through `server/worker_runtimes/index.js`.
- Preserve runtime id routing after settings changes.
- Do not bypass Workship task auth or admin auth.
- Keep worker credential exposure minimal.

## Documentation

Update the relevant docs when changing behavior:

- Quick start / local operator flow: `README.md`, `docs/LOCAL_OPERATOR_SKILLS.md`
- Runtime adapters: `docs/RUNTIME_ADAPTERS.md`, `server/worker_runtimes/README.md`
- Pipeline/API: `docs/WORKSHIP_PIPELINE_MODEL.md`, `docs/API_ADMIN_PIPELINE.md`
- Method/security: `docs/WORKSHIP_METHOD.md`, `docs/SPEC.md`
- Deployment: `docs/DEPLOYMENT.md`

## Reporting Issues

When reporting a bug, include:

- Workship version or commit
- Runtime: Docker, PVE/LXC, or other
- Node.js version
- Host OS
- Relevant command output
- Whether `/setup` and `npm run health` pass

Do not include tokens, credentials, local database files, or private deployment hostnames in issue reports.
