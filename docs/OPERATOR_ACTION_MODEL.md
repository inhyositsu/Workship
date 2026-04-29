# Operator Action Model

> 目的:把 Workship task 操作面從「raw status + 分散規則」收斂成 server-side
> decision model。Web UI、Admin API、Main Session、skills 都應讀同一份
> `actions` 判斷,而不是各自猜測下一步。

## 1. Problem

Workship 目前的核心流程已經包含:

- Worker runtime dispatch / cleanup。
- Agent backend / credential pool。
- Worker / Reviewer pipeline。
- Revise / fork / repair / reject。
- Publish / merge / mark-done。
- Project / Pipeline bookkeeping。
- Dependency materialization。

這些流程本身是必要的,但 operator surface 太分散:

- Web UI 用 EJS 直接判斷哪些按鈕要顯示。
- Admin API route 各自檢查 allowed statuses。
- `workship-dispatch` / `workship-pipeline` skills 自己記一份流程規則。
- Docs 描述 state machine,但不是 runtime decision source。
- 失敗時 operator 必須自己判斷是 revise、repair、reject、fork 還是重派。

結果是功能越完整,操作越像背 state machine。Workship 應該讓系統回答:

> 這個 task 現在是什麼操作狀態?可以做什麼?推薦下一步是什麼?為什麼?

## 2. Design Goal

建立單一 server-side evaluator:

```text
task row + current facts
        ↓
task action evaluator
        ↓
bucket + actions + recommended_action + operator_summary + blockers
```

所有操作面都使用 evaluator 結果:

- `/api/admin/tasks/:id/status` 回傳 `operator` 欄位。
- Web UI task detail 只渲染 `operator.actions`。
- Main Session / skills 先讀 `operator`,再決定是否呼叫 endpoint。
- Pipeline operator 將 `recommended_action` / `blockers` 寫進 pipeline events。

Non-goals:

- 不改 task state machine 的真實狀態。
- 不把 Human Owner 的 publish / merge 決策自動化。
- 不讓 repair 取代 revise。
- 不讓 Main Session 成為第二 reviewer。

## 3. Output Shape

建議 `/api/admin/tasks/:id/status` 新增:

```json
{
  "operator": {
    "bucket": "running",
    "bucket_label": "Running",
    "summary": "Worker is coding in CT 109.",
    "recommended_action": {
      "id": "watch",
      "label": "Watch progress",
      "reason": "Task is active; no decision is required yet."
    },
    "actions": [
      {
        "id": "view_tmux",
        "label": "View worker",
        "enabled": true,
        "kind": "read",
        "danger": "none",
        "method": "GET",
        "path": "/api/admin/tasks/<id>/tmux",
        "reason": "Active CT is available."
      }
    ],
    "blockers": [],
    "warnings": []
  }
}
```

Field rules:

- `bucket`:small stable enum for operator UX.
- `summary`:one sentence, safe to show in UI and CLI.
- `recommended_action`:one action id or `null`.
- `actions`:all known actions, including disabled actions if useful for explaining why a button is missing.
- `blockers`:conditions that prevent forward progress.
- `warnings`:non-blocking residual risk.

`actions[].kind`:

- `read`:does not mutate state.
- `state`:mutates Workship task state.
- `github`:requires GitHub PAT or local `gh`.
- `danger`:destructive or terminal.
- `debug`:debug/admin-only action.

`actions[].danger`:

- `none`:read-only.
- `low`:safe state transition, reversible through normal flow.
- `medium`:requeues work, rotates token, or changes iteration.
- `high`:terminal/destructive, closes work, destroys CT, rejects task.

## 4. Buckets

Buckets are operator-facing, not database statuses.

| Bucket | Raw statuses | Meaning |
|---|---|---|
| `draft` | `draft` | Not dispatched yet |
| `blocked` | `waiting-dependencies`, `dependency-failed` | Cannot start because dependencies are unmet or terminal |
| `queued` | `queued`, `dispatching`, `revising` | Waiting for dispatcher / runtime |
| `running` | `running`, `manual-ready`, `coding`, `reviewing`, `publishing` | Active CT or active publish operation |
| `plan_review` | `waiting-plan-review` | Planner output needs human approval / revise / reject |
| `publish_ready` | `waiting-to-publish`, `publish-failed` | Worker/reviewer gate has produced a branch that may be published or retried |
| `merge_ready` | `waiting-review` | PR exists / publish reported; waiting for merge or reject |
| `review_failed` | `review-failed` | Reviewer pipeline failed with CT preserved |
| `infra_failed` | `failed` with repairable infra signature | Workship runtime/bootstrap failed before or around agent pipeline |
| `agent_failed` | `failed` not repairable as infra | Worker/agent failed; operator must inspect |
| `terminal` | `done`, `rejected`, `cancelled` | Lifecycle ended |

Bucket assignment must be deterministic and live in code, not EJS or skill text.

## 5. Core Actions

Canonical action ids:

| Action id | Endpoint / implementation | Purpose |
|---|---|---|
| `view_status` | `GET /api/admin/tasks/:id/status` | Read latest state |
| `view_tmux` | `GET /api/admin/tasks/:id/tmux` | Inspect active CT |
| `view_ct_file` | `GET /api/admin/tasks/:id/ct-file?path=/tmp/...` | Inspect a bounded file in active CT |
| `view_log` | `GET /api/admin/tasks/:id/log` | Inspect saved tmux log |
| `view_diff` | `GET /api/admin/tasks/:id/diff/:repo` | Inspect branch diff |
| `submit` | UI route / future admin API | Draft to queued |
| `cancel` | UI route / future admin API | Queued draft cancellation |
| `abort` | UI route / future admin API | Active task to failed |
| `approve_plan` | `POST /api/admin/tasks/:id/approve-plan` | Planner task to implementer task |
| `revise_plan` | `POST /api/admin/tasks/:id/revise-plan` | Planner feedback loop |
| `revise` | `POST /api/admin/tasks/:id/revise` | Same branch, new iteration for findings / requested changes |
| `repair` | `POST /api/admin/tasks/:id/repair-worker-marker` | Recover Workship infra/runtime interruption |
| `fork` | `POST /api/admin/tasks/:id/fork` | New task based on feature branch |
| `publish` | local helper or UI publish route | Push branch to GitHub and create/update PR |
| `publish_done` | `POST /api/admin/tasks/:id/publish-done` | Report Mac publish completion |
| `merge` | local helper using `gh` | Merge PR and sync Workship Git Repo |
| `mark_done` | `POST /api/admin/tasks/:id/mark-done` | Report verified merge/materialization |
| `reject` | `POST /api/admin/tasks/:id/reject` | Reject publishable/review task |
| `discard_ct` | `POST /api/admin/tasks/:id/discard-ct` | Convert preserved reviewer-failed CT to normal failed |
| `delete` | `DELETE /api/admin/tasks/:id` or UI route | Delete terminal task record |

Actions should include disabled reasons. Example:

```json
{
  "id": "repair",
  "enabled": false,
  "reason": "Task failed after agent start; use revise/reject/fork instead."
}
```

## 6. Decision Table

### Draft / Queue

| Condition | Enabled actions | Recommended |
|---|---|---|
| `draft` | `submit`, `delete` | `submit` |
| `queued` | `cancel`, `view_status` | `view_status` |
| `dispatching` | `view_status`, optionally `abort` | `view_status` |
| `revising` | `view_status` | `view_status` |
| `waiting-dependencies` | `view_status` | none; show blockers |
| `dependency-failed` | `view_status`, `delete` | none |

### Active

| Condition | Enabled actions | Recommended |
|---|---|---|
| `running` / `coding` / `reviewing` with `vm_id` | `view_tmux`, `view_status`, `abort` | `view_tmux` |
| `manual-ready` | `view_tmux`, manual finish action, `abort` | manual finish |
| `publishing` | `view_status` | `view_status` |

### Planner

| Condition | Enabled actions | Recommended |
|---|---|---|
| `mode=plan`, `waiting-plan-review` | `approve_plan`, `revise_plan`, `reject` | `approve_plan` if no concerns |

### Publish / Merge

| Condition | Enabled actions | Recommended |
|---|---|---|
| `waiting-to-publish` with 0 Medium+ findings | `view_diff`, `revise`, `fork`, `reject`, `publish` | `publish` |
| `waiting-to-publish` with Medium+ findings | `view_diff`, `revise`, `reject` | `revise` |
| `publish-failed` | `view_diff`, `revise`, `reject`, `publish` retry | depends on error |
| `waiting-review` | `view_diff`, `fork`, `reject`, `merge` / `mark_done` | `merge` only after PR state verified |

Important: Low findings do not block `publish`, but `warnings` should include them.

### Failure

| Condition | Enabled actions | Recommended |
|---|---|---|
| `review-failed` with `vm_id` | `view_tmux`, `repair` if marker exists or likely marker case, `discard_ct`, `reject` | `view_tmux` |
| `failed`, `vm_id=null`, error includes `bootstrap failed before agent start` | `view_log`, `repair`, `delete` | `repair` |
| `failed`, classified context/auth/transient infra error | `view_log`, maybe `fork` if branch exists, `delete` | operator decision |
| `failed`, agent/test/implementation failure | `view_log`, `fork` if branch exists, `delete` | operator decision |

The evaluator should be conservative. It can enable `repair` only when the
server-side repair endpoint can reasonably accept the task, or when a preflight
check can validate marker files.

### Terminal

| Condition | Enabled actions | Recommended |
|---|---|---|
| `done` | `view_diff`, `fork`, `revise`, `delete` | none |
| `rejected` / `cancelled` | `delete` | none |

## 7. Revise vs Repair vs Fork vs Reject

This is the most important operator distinction.

### Revise

Use revise when the worker branch is the right artifact, but needs changes:

- Current Reviewer has Medium / High / Critical findings.
- Human Owner asks for concrete changes.
- Publish integration check finds merge conflict / PR integration blocker.

Revise keeps:

- Same task id.
- Same feature branch.
- Same PR when already published.
- Iteration history.

Do not use revise for Workship bootstrap/runtime interruption before agent start.

### Repair

Use repair when Workship infrastructure interrupted the delivery harness:

- Worker marker exists but reviewer / push / complete pipeline was interrupted.
- Bootstrap failed before agent start due to Workship runtime, Git Repo, git data
  plane, credential plumbing, or bootstrap script failure.

Repair keeps:

- Same task id.
- Same scope.
- Same branch when one exists.
- A recovery revision explaining the infra fix.

Repair must not be used for:

- Reviewer findings.
- Test failures.
- Implementation quality.
- Scope pollution.
- Wrong plan.
- Polluted branch.
- GitHub publish / merge decision.

### Fork

Use fork when the existing branch is a useful base for a different direction:

- A/B implementation direction.
- Continue from a completed parent branch.
- New task with new scope but derived code.

Fork creates:

- New task id.
- New feature branch.
- Parent link.

### Reject

Use reject when the task should stop and not continue:

- Plan is wrong.
- Branch is polluted beyond useful repair.
- Scope is invalid.
- Human Owner decides not to proceed.

Reject is a decision, not a retry mechanism.

## 8. Failure Classification Inputs

The evaluator should compose existing and new signals:

- `tasks.status`
- `tasks.mode`
- `tasks.vm_id`
- `tasks.error`
- `tasks.findings_json`
- `task_prs`
- dependency status
- `classifyFailure(error)`
- marker preflight result when CT exists
- publish metadata / PR state when known

Recommended failure buckets:

| Failure class | Detection | Bucket |
|---|---|---|
| `bootstrap-before-agent` | error contains `bootstrap failed before agent start` and no `vm_id` | `infra_failed` |
| `reviewer-marker-missing` | review-failed / reviewer exited before marker | `review_failed` |
| `worker-marker-salvageable` | CT marker preflight passes | `review_failed` with enabled repair |
| `agent-context` | `classifyFailure` context window match | `agent_failed` |
| `credential-auth` | `classifyFailure` auth match | `agent_failed` or `infra_failed` depending source |
| `dependency-terminal` | dependency failed/rejected/cancelled | `blocked` |
| `unknown-agent` | generic agent-failed | `agent_failed` |

Preflight must be bounded and optional. The status endpoint should not hang
because it tries to inspect a broken CT. If preflight is expensive, expose a
separate `POST /api/admin/tasks/:id/actions/refresh` later.

## 9. API Contract

Add `operator` to status response without removing existing fields:

```json
{
  "id": "uuid",
  "status": "failed",
  "failure": {"code": "agent-failed"},
  "operator": {
    "bucket": "infra_failed",
    "summary": "Bootstrap failed before agent start.",
    "recommended_action": {"id": "repair", "reason": "The failure is repairable infrastructure failure."},
    "actions": [
      {"id": "view_log", "enabled": true, "kind": "read", "danger": "none"},
      {"id": "repair", "enabled": true, "kind": "state", "danger": "medium", "method": "POST", "path": "/api/admin/tasks/uuid/repair-worker-marker"},
      {"id": "delete", "enabled": true, "kind": "danger", "danger": "high"}
    ],
    "blockers": [],
    "warnings": []
  }
}
```

For UI forms, action objects can include:

```json
{
  "form": {
    "fields": [
      {"name": "feedback_md", "type": "textarea", "required": false}
    ]
  }
}
```

But first implementation can keep forms in EJS and only use `enabled` /
`reason` / `danger`.

## 10. Server Implementation Plan

### Phase 1: Read-only evaluator

Add:

```text
server/task_actions.js
```

Exports:

```js
function evaluateTaskActions(task, context = {}) {
  return {
    bucket,
    bucket_label,
    summary,
    recommended_action,
    actions,
    blockers,
    warnings,
  };
}
```

Context can include:

- `findings`
- `prs`
- `dependencies`
- `blocked_by`
- `failure`
- `plannerTask`

Wire into:

- `server/routes/admin_api.js` status endpoint.
- `server/routes/tasks.js` detail view data.

No behavior changes yet.

### Phase 2: UI consumes actions

Replace status checks in `server/views/tasks/detail.ejs`:

- top action buttons from `operator.actions`.
- action tab sections shown/disabled by action ids.
- missing button explanation via disabled action reason.

Keep existing route handlers.

### Phase 3: CLI / skill consumes actions

Update `operator-skills/workship/workship-dispatch`:

- `workship status` prints bucket, recommended action, blockers.
- lifecycle commands first check `operator.actions[id].enabled`.
- If disabled, print server reason and stop.

### Phase 4: Action preflight endpoints

Optional later:

```text
GET  /api/admin/tasks/:id/actions
POST /api/admin/tasks/:id/actions/:action_id
```

This would centralize execution too, but do not start here. The first win is
centralized availability and recommendation.

## 11. Pipeline Integration

Pipeline operator should store:

- `bucket`
- `recommended_action.id`
- `blockers`
- `warnings`
- action taken and result

Recommended event mapping:

| Operator result | Pipeline event |
|---|---|
| bucket changed | `status-changed` |
| recommended `revise` posted | `revise-posted` |
| recommended `repair` posted | `repair-posted` |
| publish action completed | `published` |
| merge / mark-done completed | `merged` / `mark-done` |
| no enabled forward action | `blocked` or `operator-note` |

Pipeline state must still be updated through Project / Pipeline API. The action
model tells the operator what is possible; it does not replace pipeline
bookkeeping.

## 12. UX Principles

- Show one recommended action, not every possible path as equal.
- Always show why an action is disabled.
- Keep destructive actions visible but separated and explicitly dangerous.
- Use user-facing buckets in lists; raw status remains visible in detail.
- Failed tasks must say whether they are repairable infra failures or not.
- Publish / merge actions must continue to require explicit user authorization
  unless the pipeline run has autonomous publish / merge authorization.

## 13. Open Questions

- Should `repair` run marker preflight inside `GET /status`, or only when the
  user opens task detail / clicks repair?
- Should UI expose `abort` for all active tasks, or hide it behind debug mode?
- Should `done` tasks remain revisable in the main UI, or move revise-done to
  an advanced section?
- Should action execution eventually move behind
  `POST /api/admin/tasks/:id/actions/:action_id` to make UI/CLI fully symmetric?
- How many repeated bootstrap pre-agent repairs should be allowed before the
  evaluator recommends stop instead of repair?

## 14. Acceptance Criteria

The first implementation is acceptable when:

- `/api/admin/tasks/:id/status` includes `operator`.
- Web UI and Admin API status agree on available actions.
- `waiting-to-publish`, `publish-failed`, `review-failed`, `failed`, `done`,
  and `waiting-plan-review` have explicit action coverage.
- Repair and revise are never both recommended for the same reason.
- Existing lifecycle endpoints keep their current auth boundaries.
- Skills can rely on `operator.actions` instead of duplicating status tables.
