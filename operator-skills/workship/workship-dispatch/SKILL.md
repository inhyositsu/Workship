---
name: workship-dispatch
description: '透過 Workship MCP tools 派發與管理 Workship task。嚴格觸發條件: prompt 必須明確包含「workship」字串。適用於派 worker 實作、查 status/diff/tmux、reject、publish、merge/mark-done、revise feedback、fork，以及 repair-worker-marker 等 Workship task lifecycle 操作。優先使用 workship-mcp-server；Web/Admin API helper 只作 fallback；不直接操作 DB。'
---

# Workship Dispatch

Use this skill only when the user explicitly mentions `workship` and asks to
operate Workship tasks or task lifecycle state.

## Operating Contract

- Prefer Workship MCP tools from `workship-mcp-server`. Do not edit the
  Workship SQLite database directly.
- Require `WORKSHIP_URL` and `WORKSHIP_ADMIN_TOKEN` in the local operator
  environment before calling Workship tools.
- Use the bundled helper `workship-admin-api` only as fallback when MCP is not
  available; it adds the admin bearer token and normalizes the base URL.
- Read `references/api-reference.md` before performing task lifecycle actions.
- For runtime adapter or local Docker/PVE differences, read
  `references/runtime-adapters.md`.
- Do not auto publish, merge, reject, or mark done unless the user explicitly
  requested that action or the active pipeline skill has already established
  autonomy rules for this run.

## Common Actions

- Status: `GET /api/admin/tasks/:id/status`.
- Diff: `GET /api/admin/tasks/:id/diff/:repo`.
- Worker screen: `GET /api/admin/tasks/:id/tmux`.
- Revise: `POST /api/admin/tasks/:id/revise` with `feedback_md`.
- Reject: `POST /api/admin/tasks/:id/reject`.
- Repair Workship infra/runtime interruption:
  `POST /api/admin/tasks/:id/repair-worker-marker`.
- Publish / merge bookkeeping must follow the API reference and user gates.

## Helper Scripts

The `scripts/` directory contains optional shell helpers for common operator
flows:

- `workship-task-gate.sh`
- `workship-wave-start.sh`
- `workship-poll-wave.sh`
- `workship-revise-from-findings.sh`
- `workship-merge-task.sh`

Use these helpers when they fit the request, but do not hide destructive or
irreversible lifecycle decisions from the user.
