# Runtime Adapters

This file documents CLI-specific permission handling for Workship operations. The core Workship skill must stay runtime-neutral.

## Runtime-Neutral Requirement

Workship operations may need access to localhost/LAN HTTP APIs, SSH, Git push, tmux, or GitHub CLI. Before running those operations, obtain whatever approval the current agent runtime requires.

Do not encode a specific CLI flag in the core workflow. If a command fails with a network, sandbox, localhost, LAN, or permission error, check the runtime permission model before treating it as a Workship service failure.

## Known Adapter Notes

- Claude Code: use its unsandboxed command approval flow when accessing localhost/LAN/SSH if the sandbox blocks the operation.
- Codex: use the command escalation approval flow when sandboxing blocks required network, SSH, Git, or filesystem operations.
- Other agent CLIs: use the CLI's documented permission or tool-approval mechanism.
