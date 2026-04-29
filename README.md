# Workship

> Self-hosted delivery harness for your local AI coding agent — isolated workers, review gates, and pipeline orchestration.

English · [繁體中文](README_zh-TW.md)

> **Preview release:** Workship is not a stable production release yet. It is
> intended for trusted local or self-hosted environments where the operator
> controls the machine, Docker socket, credentials, and repositories. Do not
> deploy it as a production multi-tenant service or expose it to untrusted
> networks.

<!-- TODO: badges (license, CI, version) -->
<!-- TODO: Web UI screenshot or 30-second GIF -->

---

AI coding is powerful, but the workflow can become exhausting: you keep talking to the model, checking the diff, spotting mistakes, explaining corrections, and then checking again. The agent writes code, but you still carry the operational load of planning, supervising, reviewing, and remembering what should happen next.

That problem gets worse as the work grows beyond a single change. Multi-step tasks need a plan, isolated execution, an independent review gate, and persistent state. Without those layers, the human operator becomes the scheduler, reviewer, release manager, and memory store for the whole process.

Workship doesn't replace your local Agent CLI. **It sits between your agent and the execution environment, turning AI coding from a long back-and-forth conversation into a managed delivery workflow with isolation, review, pipeline state, and credential separation.**

```text
You
 └─ local Agent CLI (Codex / Claude Code / OpenCode)
     └─ Workship MCP tools / operator skills
         └─ Workship control plane
             └─ Planner / Worker / Reviewer runtimes
```

You still work in the Codex or Claude Code session you're already used to. The difference is now you can say:

```text
workship create a planner task for the login flow race condition
```

Workship handles the rest in the background.

Questions, design discussions, or just curious how others use it? Join the [Workship Discord](https://discord.gg/yufVHnh6Aa).

Contributing? Start with [`CONTRIBUTING.md`](CONTRIBUTING.md). AI coding agents should also read [`AGENTS.md`](AGENTS.md).

---

## How Workship is different

Workship doesn't replace any of these — it wraps around them:

| Tool | What it does | What Workship adds |
|---|---|---|
| **Cursor / Aider** | In-IDE editing | Isolated worker, review gate, cross-task pipeline state |
| **Devin / cloud agents** | SaaS, code goes to their cloud | Self-hosted, code never leaves your machine |
| **Claude Code / Codex (standalone)** | Powerful but unguarded | Trust boundary, credential pool, orchestration |

If you're not comfortable handing your code to a cloud agent but you want a workflow that goes beyond single-task prompting, Workship is for you.

---

## What you get

- **Isolated workers** — Coding tasks run in a Docker container or PVE/LXC worker, not your local repo. Prompt injection can't escape the worker boundary.
- **Three-role separation: Planner / Worker / Reviewer** — Planner produces a PLAN but writes no code. Worker implements and pushes only to Workship Git Repos, never directly to GitHub. Reviewer audits with fresh context but cannot modify. Separation of responsibilities reduces the blind spots and overconfidence of a single all-purpose agent.
- **Credential pool** — Codex / Claude login credentials are managed centrally. Workers check out an available slot at startup. Multiple parallel tasks don't collide.
- **Workship Git Repos** — Workers push to a Workship staging repo. **Workers never hold GitHub credentials directly.** Even if a worker is compromised by prompt injection, it has no path to your GitHub account.
- **Pipeline state in a database** — Multi-task / wave / dependency / review / publish state lives in Workship's SQLite, not in conversation memory. Sessions interrupt cleanly and resume cleanly.
- **MCP-first operator UX** — The primary interface is the Agent CLI you already use. The Web UI is a control panel for setup and monitoring, not yet another chat window.

---

## Pipelines: from single tasks to autonomous delivery

Single tasks are useful, but Pipelines are where Workship is actually aimed.

When the work in front of you isn't one change but a feature with a dozen tasks, you don't want to babysit dispatch and review one task at a time. Pipelines automate that loop:

1. You define the task list, dependencies, and acceptance criteria.
2. Workship picks the next wave of parallel-safe tasks and dispatches them to isolated workers.
3. Each worker's output is audited by a fresh-context Reviewer, which produces structured findings.
4. Only tasks with no Medium-or-higher findings reach the publish gate.
5. Within the authorization scope you granted for this run, Workship publishes PRs, merges, and materializes dependent tasks automatically.
6. State lives in the database throughout. Sessions can drop and resume without losing context.

Several disciplines are deliberate:

- **Autonomous publish/merge authorization is per-run, not persistent.** Last session's grant doesn't carry over. This is L2 autonomous-driving thinking: the driver stays in the loop.
- **The Main agent does not perform a second-layer code review.** Reviewer findings are the source of truth. Main is forbidden from sending revise requests just because it "doesn't like the diff" — that creates infinite loops.
- **Pipeline trackers must live outside the product repo.** Otherwise, progress-only commits pollute the review base and produce phantom forbidden-file findings.
- **Repair / Revise / Reject are strictly separated paths.** Infra interruptions go to repair. Quality issues go to revise. Design issues go to reject. None of these is a fallback for the others.

For the protocol details, see [`docs/WORKSHIP_METHOD.md`](docs/WORKSHIP_METHOD.md) and the bundled planner / worker / reviewer role prompts.

---

## Quick start

Requirements: Docker and npm. You'll need a Codex or Claude Code account (which becomes the worker's credential pool).

```bash
git clone <this-repo-url>
cd Workship
npm run local:up
```

`npm run local:up` brings up the containers and installs the MCP server and operator skills into the Agent CLI of your choice. The interactive prompt asks:

1. Installation language (English / 繁體中文)
2. Installation target (Codex / Claude Code / Both / Skip)

When it finishes, restart your Agent CLI, then open:

```text
http://127.0.0.1:3000
```

First-time setup:

1. Create the first admin account.
2. Open `/setup` and confirm the Docker socket trust boundary and runtime configuration.
3. At `/credential-enrollments`, enroll at least one Codex or Claude credential.
4. Under **Git Repos**, create or import the repos you want workers to operate on.
5. Back in your Agent CLI, try:

```text
workship list current Git Repos and active tasks
```

You're ready to dispatch tasks. For non-interactive installs, custom URLs, or other options, see [Advanced installation](#advanced-installation).

---

## A typical session

After setup, the workflow looks like this — entirely inside the Agent CLI you already use:

```text
You: workship create a planner task to refactor the login flow in ExampleApp
Agent: [creates planner task; Planner reads repo, generates PLAN]
Agent: PLAN ready. Main changes in src/auth/, introduces SessionManager interface...

You: PLAN looks good, but the retry logic needs to be more explicit. Revise to add exponential backoff
Agent: [revises planner task; new PLAN generated]

You: Approved, dispatch worker
Agent: [creates implementer task, starts isolated worker]

(several minutes to tens of minutes later)

You: status?
Agent: Worker delivered 3 commits. Reviewer complete.
       Findings: 1 Low (variable naming).
       Diff +247/-83, mainly in src/auth/SessionManager.cpp

You: publish
Agent: [creates PR, merges, marks done]
```

For multi-task pipelines, you define the task list and dependencies once. Workship then runs the wave on its own, surfacing only at review gates and publish authorization checkpoints.

---

## Security model

Workship's trust boundaries are deliberately split:

- **Workers do not hold GitHub credentials.** Workers only push to Workship Git Repos. Connecting to GitHub is the Workship server's responsibility.
- **GitHub PATs are not stored as long-lived secrets.** Publish/merge actions are explicitly triggered by the user or local operator.
- **Four independent credential planes.** UI session, Admin API token, task token, git token — none shares the others.
- **Worker contexts are ephemeral.** When a task ends, the container is destroyed. There is no cross-task memory contamination.

The implication: even if a worker is compromised by prompt injection, it can only misbehave inside its isolated environment. **The maximum blast radius is one feature branch.**

---

## Runtime options

- **Docker local** — Fastest path to running. Recommended for local development and ordinary harness use.
- **PVE / LXC production** — Stronger isolation, suited for long-running or shared deployments. See [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).
- **External runtime adapter** — Want to plug in another runtime? See [`docs/RUNTIME_ADAPTERS.md`](docs/RUNTIME_ADAPTERS.md).

---

## The role of the Web UI

The Web UI is a control panel, not the primary interaction surface. It handles:

- `/setup` flow
- Codex / Claude credential enrollment
- Creating and inspecting Workship Git Repos
- Viewing task status, diffs, tmux sessions, and reviewer findings
- Managing Projects / Pipelines
- Manual revise / reject / publish / mark-done when human intervention is needed

The primary workflow remains in your Agent CLI through `workship ...` MCP tools. Browser Main Agent and Chat experiments still exist in the codebase but are hidden from the main UI to avoid confusing the "local Agent CLI is the operator" product path.

---

## Advanced installation

Non-interactive install (CI / scripted setup):

```bash
WORKSHIP_AGENTS=codex,claude npm run local:up
```

With explicit language:

```bash
WORKSHIP_INSTALL_LANG=en WORKSHIP_AGENTS=codex,claude npm run local:up
```

When Workship is not on the default host:

```bash
WORKSHIP_OPERATOR_URL=https://your-workship-host.example \
WORKSHIP_INSTALL_LANG=en \
WORKSHIP_AGENTS=codex,claude \
npm run local:up
```

Containers only, no local MCP / Skills install:

```bash
docker compose up -d --build
```

Then install skills manually:

```bash
node scripts/install-codex-workship-local
node scripts/install-claude-workship-local
scripts/install-opencode-workship-skills
```

Full operator skills documentation is in [`docs/LOCAL_OPERATOR_SKILLS.md`](docs/LOCAL_OPERATOR_SKILLS.md).

### MCP server manual configuration

`workship-mcp-server` uses stdio transport and reads from the environment:

```bash
export WORKSHIP_URL=http://localhost:3000
export WORKSHIP_ADMIN_TOKEN=<admin token>
```

Codex users can declare env explicitly in `~/.codex/config.toml`:

```toml
[mcp_servers.workship]
command = "workship-mcp-server"
env = { WORKSHIP_URL = "http://localhost:3000", WORKSHIP_ADMIN_TOKEN = "<admin token>" }
```

---

## Troubleshooting

**MCP returns `missing WORKSHIP_ADMIN_TOKEN`**

These environment variables must be visible to the **MCP server process spawned by the Agent CLI**, not just to your shell. Running `export WORKSHIP_ADMIN_TOKEN=...` in another terminal isn't enough if Codex / Claude Code / OpenCode is launched from an app, a different terminal, or an already-running session — the spawned MCP process won't see it.

Fix: declare the env explicitly in your Agent CLI config (see the Codex example above), then fully restart the CLI / app. Already-running MCP processes do not re-read the environment.

---

## Local development

Working on Workship itself:

```bash
cd /path/to/Workship
npm install
npm run dev          # watch mode
npm start            # no watch
npm run health       # health check
npm test             # smoke / core suite
```

---

## Documentation

- [`docs/WORKSHIP_METHOD.md`](docs/WORKSHIP_METHOD.md) — Role separation, delivery contract, review gate protocol
- [`docs/WORKSHIP_PIPELINE_MODEL.md`](docs/WORKSHIP_PIPELINE_MODEL.md) — Project / Pipeline / wave / dependency domain model
- [`docs/API_ADMIN_PIPELINE.md`](docs/API_ADMIN_PIPELINE.md) — Pipeline Admin API reference
- [`docs/LOCAL_OPERATOR_SKILLS.md`](docs/LOCAL_OPERATOR_SKILLS.md) — Local Codex / Claude Code / OpenCode operator skills
- [`docs/LOCAL_DOCKER_DEV.md`](docs/LOCAL_DOCKER_DEV.md) — Docker local development and troubleshooting
- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) — PVE/LXC production deployment
- [`docs/RUNTIME_ADAPTERS.md`](docs/RUNTIME_ADAPTERS.md) — Worker runtime adapter contract
- [`docs/MAIN_AGENT_RUNTIME.md`](docs/MAIN_AGENT_RUNTIME.md) — Browser Main Agent runtime contract (currently not the primary product surface)

---

## Community

- **Discord** — [Workship Discord](https://discord.gg/yufVHnh6Aa). Design discussions, usage questions, or just curious how others use Workship — come say hi.

---

## License

Apache-2.0. See [`LICENSE`](LICENSE).
