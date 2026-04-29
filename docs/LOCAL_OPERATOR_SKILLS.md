# Local Operator Skills

Workship is primarily operated by a local Codex / Claude Code / OpenCode
session. The recommended transport is the bundled `workship-mcp-server`; the
older `workship-admin-api` helper remains as a shell fallback. The skills encode
the task lifecycle, review gate, publish / merge rules, pipeline state rules,
and when to use the MCP tools.

## Bundled Skills

This repo ships the Workship operator skills under `operator-skills/workship/`:

- `workship-dispatch`: dispatch and manage individual Workship tasks.
- `workship-pipeline`: operate multi-task Workship pipelines and waves.
- `workship-planner`: discuss and author Workship PLANs before dispatch.

## Compatibility

All bundled skills use the common directory shape `<skill-name>/SKILL.md` with
YAML frontmatter plus Markdown instructions.

| CLI | Skill support | Install target | Notes |
|---|---|---|---|
| Codex | Workship-tested local Codex skills + MCP | `${CODEX_HOME:-$HOME/.codex}/skills/` | Installer links `workship-mcp-server` and `workship-admin-api`. |
| Claude Code | Native Agent Skills + MCP | `${CLAUDE_HOME:-$HOME/.claude}/skills/` | Claude Code also supports project skills under `.claude/skills/`. |
| OpenCode | Native Agent Skills + MCP | `${OPENCODE_CONFIG_DIR:-$HOME/.config/opencode}/skills/` | OpenCode also discovers `.claude/skills/` and `.agents/skills/` compatible locations. |

The skills avoid CLI-specific frontmatter such as Claude-only `allowed-tools`,
so the same packages can be copied into all three CLIs. Runtime behavior can
still differ by CLI model and tool sandbox; use the verification step after
installing.

Reference:

- Claude Code Agent Skills: <https://docs.claude.com/en/docs/claude-code/skills>
- OpenCode Agent Skills: <https://opencode.ai/docs/skills>

## Install

For the default local Docker + Codex path, prefer the one-command host setup:

```bash
cd /path/to/Workship
npm run local:up
```

It starts Docker Compose in detached mode, first asks for setup language
(`繁體中文` or `English`), waits for Workship to become ready, then asks which
local Agent CLI should get Workship MCP / Skills: Codex, Claude Code, both, or
skip. In non-interactive environments, set:

```bash
WORKSHIP_AGENTS=codex,claude npm run local:up
```

You can also select the setup language without prompts:

```bash
WORKSHIP_INSTALL_LANG=zh WORKSHIP_AGENTS=codex,claude npm run local:up
```

The installer reads the Docker Compose `workship-web` container's
`admin_token`. It uses `WORKSHIP_OPERATOR_URL` or `WORKSHIP_URL` when set, and
falls back to `http://127.0.0.1:3000`.

Codex:

```bash
cd /path/to/Workship
node scripts/install-codex-workship-local
```

The Codex one-command installer installs skills and helper symlinks, reads the
Docker Compose `workship-web` container's `admin_token`, updates
`${CODEX_HOME:-$HOME/.codex}/config.toml`, and leaves a backup next to the
original config. Restart Codex after it completes.

If you only want to copy skills without touching Codex config, use the lower
level installer:

```bash
scripts/install-codex-workship-skills
```

Claude Code:

```bash
cd /path/to/Workship
node scripts/install-claude-workship-local
```

The Claude installer copies skills, links helpers, and configures the user-scope
MCP server through `claude mcp add --scope user`.

If you only want to copy Claude skills without touching MCP config:

```bash
scripts/install-claude-workship-skills
```

OpenCode:

```bash
cd /path/to/Workship
scripts/install-opencode-workship-skills
```

Each installer copies the bundled skills into the corresponding global skill
directory and creates `workship-mcp-server` and `workship-admin-api` symlinks in:

```bash
${WORKSHIP_SKILL_BIN_DIR:-$HOME/.local/bin}
```

Make sure that bin directory is on `PATH`.

## Required Environment

Before using the skills, set:

```bash
export WORKSHIP_URL=http://localhost:3000
export WORKSHIP_ADMIN_TOKEN=<admin token>
```

For remote deployments, use the public HTTPS control-plane URL instead:

```bash
export WORKSHIP_URL=https://your-workship-host.example
```

Configure your Agent CLI to launch this MCP server command:

```bash
workship-mcp-server
```

The MCP server uses stdio transport and reads `WORKSHIP_URL` /
`WORKSHIP_ADMIN_TOKEN` from the process environment. It exposes specific tools
for Git Repos, planner / worker tasks, task status/diff/tmux, revise/reject,
repair, publish/mark-done bookkeeping, and pipeline project/task/event
operations. It also exposes `workship_admin_request` as a restricted escape
hatch for `/api/admin/*` endpoints that do not yet have dedicated tools.

The required variables must be visible to the MCP server process launched by
your Agent CLI. A different shell can have `WORKSHIP_ADMIN_TOKEN` while the MCP
server still fails with `missing WORKSHIP_ADMIN_TOKEN` if the Agent CLI was
started from an app launcher, another terminal, or before the variable was set.

For Codex, the most reliable setup is to pass the variables in
`${CODEX_HOME:-$HOME/.codex}/config.toml`:

```toml
[mcp_servers.workship]
command = "workship-mcp-server"
env = { WORKSHIP_URL = "http://localhost:3000", WORKSHIP_ADMIN_TOKEN = "<admin token>" }
```

If you prefer shell startup files, put the exports in the shell profile used to
launch the Agent CLI, then open a new terminal and start the Agent CLI from that
terminal. In both cases, fully restart the Agent CLI after changing the
environment; already running MCP processes do not reread it.

Restart your local agent CLI after installing or updating skills.

## Verify

Check that the files exist:

```bash
test -f "${CODEX_HOME:-$HOME/.codex}/skills/workship-dispatch/SKILL.md"
test -f "${CODEX_HOME:-$HOME/.codex}/config.toml"
command -v workship-admin-api
command -v workship-mcp-server
```

For Claude Code, replace the first path with
`${CLAUDE_HOME:-$HOME/.claude}/skills/...`.

For OpenCode, replace it with
`${OPENCODE_CONFIG_DIR:-$HOME/.config/opencode}/skills/...`.

Then ask the local agent for a Workship operation with the word `workship` in
the request. The agent should prefer MCP tools and use `workship-admin-api` only
as fallback:

```text
workship 查目前 tasks 狀態
```

If the agent reports `missing WORKSHIP_ADMIN_TOKEN`, verify the Agent CLI MCP
environment, not only your current shell:

```bash
echo "$WORKSHIP_ADMIN_TOKEN"
```

The shell check is useful, but it does not prove that the already running MCP
server inherited the same variable. Restart the Agent CLI after fixing
`config.toml` or the launch shell.

## Browser UI Path

The browser UI is still used for `/setup`, browser credential enrollment, Git
Repo management, dashboard monitoring, task detail pages, tmux/diff inspection,
and Projects / Pipelines views. It is not the primary agent interaction surface;
the local Agent CLI should operate Workship through MCP.
