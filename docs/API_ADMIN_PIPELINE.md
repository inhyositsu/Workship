# Admin Pipeline API

> 目的:整理 Workship Project / Pipeline Management API。這組 API 讓 Main / Pipeline Operator 把 active pipeline state 寫在 Workship DB,而不是產品 repo tracker 或對話記憶。所有 endpoint 都在 `/api/admin` 前綴下,使用 `Authorization: Bearer $WORKSHIP_ADMIN_TOKEN`。

## 1. Reference Resolution

`:project`、`:pipeline`、`:task` 參數可用 UUID 或 key。

- Project key 全域唯一。
- Pipeline key 只在 project 內唯一;若跨 project 重複,用 key 查會回 409,caller 必須改用 pipeline UUID。
- Pipeline task key 只在 pipeline 內唯一;若跨 pipeline 重複,用 key 查會回 409,caller 必須改用 task UUID。

錯誤格式:

```json
{"error":"pipeline key is ambiguous; use pipeline id"}
```

## 2. Endpoints

| Method | Path | 說明 |
|---|---|---|
| GET | `/api/admin/projects` | 列出 projects |
| POST | `/api/admin/projects` | 建立 project |
| GET | `/api/admin/projects/:project/pipelines` | 列出 project pipelines |
| POST | `/api/admin/projects/:project/pipelines` | 建立 pipeline |
| GET | `/api/admin/pipelines/:pipeline` | 讀取 pipeline |
| PATCH | `/api/admin/pipelines/:pipeline` | 更新 pipeline |
| DELETE | `/api/admin/pipelines/:pipeline` | 刪除尚未派工 / 尚未 materialize 的 pipeline |
| GET | `/api/admin/pipelines/:pipeline/tasks?status=planned` | 列出 pipeline tasks |
| POST | `/api/admin/pipelines/:pipeline/tasks` | 建立 pipeline task |
| POST | `/api/admin/pipelines/:pipeline/tasks/import` | 批次匯入 tasks |
| GET | `/api/admin/pipelines/:pipeline/next-actions` | 讀取下一批候選 task |
| GET | `/api/admin/pipeline-tasks/:task` | 讀取 pipeline task |
| PATCH | `/api/admin/pipeline-tasks/:task` | 更新 pipeline task |
| GET | `/api/admin/pipeline-tasks/:task/events` | 列出 task events |
| POST | `/api/admin/pipeline-tasks/:task/events` | 新增 task event |
| POST | `/api/admin/pipeline-tasks/:task/link-workship-task` | 連結 Workship worker task attempt |

## 3. Create Project

```http
POST /api/admin/projects
Content-Type: application/json
```

Request:

```json
{
  "key": "ExampleProject",
  "name": "ExampleProject",
  "description": "Example project work",
  "metadata": {
    "owner": "<your-github-org>"
  }
}
```

Required:

- `key`
- `name`。若省略,目前 server 會用 `key` 當 name。

Response:

```json
{
  "id": "uuid",
  "key": "ExampleProject",
  "name": "ExampleProject",
  "description": "Example project work",
  "metadata": {"owner": "<your-github-org>"},
  "created_at": 1760000000,
  "updated_at": 1760000000
}
```

## 4. Create Pipeline

```http
POST /api/admin/projects/:project/pipelines
Content-Type: application/json
```

Request:

```json
{
  "key": "native-ui",
  "name": "Native UI",
  "status": "active",
  "default_target_repo": "ExampleRepo",
  "description": "Example UI implementation pipeline",
  "metadata": {
    "current_wave": "UI-5"
  }
}
```

Required:

- `key`
- `name`。若省略,目前 server 會用 `key` 當 name。

Supported `PATCH /pipelines/:pipeline` fields:

- `name`
- `status`
- `default_target_repo`
- `description`
- `metadata`

`metadata` patch 會與既有 metadata 做 shallow merge。

## 4.1 Delete Pipeline

```http
DELETE /api/admin/pipelines/:pipeline
```

只允許刪除尚未派工、尚未 materialize 的 pipeline。可刪除的 task status 目前限於：

- `planned`
- `blocked`
- `cancelled`

如果任何 task 有 `workship_task_id`、`feature_branch`、`pr_url`、`pr_number`、`merge_commit`、`merged_at`，或 status 不在上列清單，API 會回：

```json
{
  "error": "pipeline_not_empty_or_materialized",
  "code": "pipeline_not_empty_or_materialized",
  "blockers": [
    {
      "key": "RUNTIME-1",
      "status": "dispatched",
      "workship_task_id": "..."
    }
  ]
}
```

成功刪除時會一併刪除 `pipeline_task_events`、`pipeline_task_attempts`、`pipeline_tasks`、`pipelines`。

Response:

```json
{
  "ok": true,
  "deleted": {
    "pipeline": {"id": "uuid", "key": "native-ui"},
    "counts": {
      "events": 3,
      "attempts": 0,
      "tasks": 2,
      "pipelines": 1
    },
    "allowed_task_statuses": ["planned", "blocked", "cancelled"]
  }
}
```

## 5. Create Pipeline Task

```http
POST /api/admin/pipelines/:pipeline/tasks
Content-Type: application/json
```

Request:

```json
{
  "key": "UI-25",
  "title": "TradeItemPickerDialog",
  "status": "planned",
  "scope_md": "Implement item picker dialog for trade flow.",
  "plan_md": "## Context\n...",
  "plan_path": "",
  "target_repo": "ExampleRepo",
  "dependencies": ["UI-24"],
  "acceptance": [
    "cmake --build build --target ui_lua_tests"
  ],
  "next_action": "Write PLAN",
  "metadata": {
    "wave": "UI-5"
  }
}
```

Required:

- `key`
- `title`。若省略,目前 server 會用 `key` 當 title。

If `target_repo` is omitted, server uses the pipeline's `default_target_repo`.

Supported fields:

| Field | Type | 說明 |
|---|---|---|
| `key` | string | pipeline 內唯一 task key |
| `title` | string | 顯示標題 |
| `status` | string | lifecycle status |
| `scope_md` / `scope` | string | 任務 scope |
| `plan_md` | string | PLAN body |
| `plan_path` | string | PLAN source path |
| `target_repo` | string | 目標 repo |
| `workship_task_id` | string/null | 對應 Workship worker task |
| `feature_branch` | string | worker branch |
| `pr_url` | string | GitHub PR URL |
| `pr_number` | integer/null | GitHub PR number |
| `merge_commit` | string | merge commit SHA |
| `merged_at` | integer/null | merge timestamp |
| `dependencies` | array | pipeline task dependency list |
| `acceptance` | array | acceptance commands / checks |
| `findings` | array | current findings summary |
| `revise_iteration` | integer | revise 次數 |
| `next_action` | string | 下一步 |
| `blocking_reason` | string | blocked reason |
| `metadata` | object | operator metadata |

## 6. Import Pipeline Tasks

```http
POST /api/admin/pipelines/:pipeline/tasks/import
Content-Type: application/json
```

Request:

```json
{
  "tasks": [
    {
      "key": "UI-24",
      "title": "TradeWindow",
      "status": "done",
      "acceptance": ["cmake --build build --target ui_lua_tests"]
    },
    {
      "key": "UI-25",
      "title": "TradeItemPickerDialog",
      "status": "planned",
      "dependencies": ["UI-24"],
      "next_action": "Write PLAN"
    }
  ]
}
```

Response:

```json
{
  "tasks": [
    {"id": "uuid", "key": "UI-24", "...": "..."},
    {"id": "uuid", "key": "UI-25", "...": "..."}
  ]
}
```

The endpoint also accepts a raw JSON array as the body. Prefer `{ "tasks": [...] }` for clarity.

## 7. List Tasks And Next Actions

```http
GET /api/admin/pipelines/:pipeline/tasks
GET /api/admin/pipelines/:pipeline/tasks?status=planned
GET /api/admin/pipelines/:pipeline/next-actions
```

`next-actions` returns at most 20 tasks whose status is not `done`, `blocked`, `failed`, or `cancelled`.

Ordering:

1. `revise-needed`
2. `publishable`
3. `planned`
4. `dispatched`
5. `running`
6. all others
7. key ascending

Example:

```json
{
  "pipeline": {
    "id": "uuid",
    "key": "native-ui",
    "name": "Native UI"
  },
  "tasks": [
    {
      "id": "uuid",
      "key": "UI-25",
      "status": "planned",
      "next_action": "Write PLAN"
    }
  ]
}
```

`next-actions` is a candidate list, not a complete wave planner. The operator still must apply the wave-first rule before dispatch.

## 8. Patch Pipeline Task

```http
PATCH /api/admin/pipeline-tasks/:task
Content-Type: application/json
```

Request:

```json
{
  "status": "publishable",
  "findings": [],
  "feature_branch": "task-d9122b9d",
  "next_action": "Publish after integration check"
}
```

Supported fields:

- `title`
- `status`
- `scope_md`
- `plan_md`
- `plan_path`
- `target_repo`
- `workship_task_id`
- `feature_branch`
- `pr_url`
- `merge_commit`
- `next_action`
- `blocking_reason`
- `pr_number`
- `merged_at`
- `revise_iteration`
- `dependencies`
- `acceptance`
- `findings`
- `metadata`

Unlike pipeline `metadata`, task `metadata` currently replaces the JSON field instead of shallow merge.

Every successful patch automatically creates an `updated` event with changed field names.

## 9. Task Events

```http
GET /api/admin/pipeline-tasks/:task/events
POST /api/admin/pipeline-tasks/:task/events
```

Create event request:

```json
{
  "kind": "wave-selected",
  "body_md": "Wave UI-5 selected UI-25 and UI-26 because UI-24 is done.",
  "payload": {
    "wave": "UI-5",
    "tasks": ["UI-25", "UI-26"],
    "parallel": true
  }
}
```

Required:

- `kind`

Use event `payload` for machine-readable data and `body_md` for operator-readable context.

Recommended event kinds:

- `wave-selected`
- `plan-written`
- `dispatched`
- `status-changed`
- `review-gate`
- `revise-posted`
- `repair-posted`
- `published`
- `merged`
- `mark-done`
- `blocked`
- `failed`
- `operator-note`

## 10. Related Workship Task Repair API

Pipeline state is stored through the Project / Pipeline APIs in this document,
but actual Workship worker task repair is a task lifecycle operation:

```http
POST /api/admin/tasks/:id/repair-worker-marker
Content-Type: application/json
```

Request:

```json
{
  "feedback_md": "Repair after Workship infra fix; rerun normal worker/reviewer flow."
}
```

`feedback_md` is optional. The endpoint supports two repair modes:

| Repair mode | Allowed condition | Response marker |
|---|---|---|
| Worker marker repair | `status` is `running` / `coding` / `reviewing` / `review-failed`, task has `vm_id`, CT has `/tmp/workship-worker-done.json` with `status=done`, and `/tmp/workship-worker-delivery.md` is non-empty | `salvaged[]` |
| Bootstrap pre-agent repair | `status=failed`, `vm_id` is null, and `error` contains `bootstrap failed before agent start` | `repaired:"bootstrap-failed-before-agent"` |

Both modes record a recovery revision on the same Workship task, rotate the task
token, clear transient outputs/errors, set the task to `revising`, and let the
dispatcher start a fresh CT.

Pipeline operator rule: after a successful repair, immediately PATCH the
pipeline task with the new Workship `iteration`, set status to `revising` or
`running`, and POST a `repair-posted` event with the task id, repair mode,
feedback summary, and previous failure reason. If the repair endpoint returns
409, stop and ask for operator decision instead of falling back to revise.

Repair is only for Workship infra/runtime interruption. Do not use it for
reviewer findings, implementation/test failures, scope pollution, wrong plans,
or GitHub publish/merge decisions.

## 10.1 Workship Git Repo Local Merge

For Docker local installs that use the built-in Workship Git Server as the
delivery source of truth, a task branch can be merged without GitHub:

```http
POST /api/admin/tasks/:id/local-merge
Content-Type: application/json

{
  "repo": "ExampleRepo",
  "message": "[workship] Merge task branch"
}
```

`repo` is optional when the task has one repo branch. The task must be in
`waiting-to-publish`, `publish-failed`, or `waiting-review`.

Success:

- merges the task `feature_branch` into the Git Repo default branch;
- updates `task_prs.pr_state` to `merged`;
- records `merge_commit` and `merged_at`;
- transitions the Workship task to `done`;
- reruns dependency materialization checks.

Merge conflict, missing branch, or incomplete Git Repo metadata returns `409`
and leaves the task unmerged.

## 11. Link Workship Task

```http
POST /api/admin/pipeline-tasks/:task/link-workship-task
Content-Type: application/json
```

Request:

```json
{
  "workship_task_id": "d9122b9d-fb51-45ab-a147-95279db14999",
  "relation": "implementation",
  "attempt_no": 1
}
```

`workship_task_id` can also be sent as `task_id`.

Behavior:

- Validates the Workship task exists in `tasks`.
- Inserts `pipeline_task_attempts`.
- Updates `pipeline_tasks.workship_task_id`.
- Adds `workship-task-linked` event.
- If `attempt_no` is omitted, server uses max existing attempt + 1.
- Duplicate `(pipeline_task_id, workship_task_id)` is ignored by insert, but the task's current `workship_task_id` is still updated.

## 12. Minimal Operator Flow

```bash
# create project
workship-admin-api POST /api/admin/projects \
  '{"key":"ExampleProject","name":"ExampleProject"}'

# create pipeline
workship-admin-api POST /api/admin/projects/ExampleProject/pipelines \
  '{"key":"native-ui","name":"Native UI","default_target_repo":"ExampleRepo"}'

# import tasks
workship-admin-api POST /api/admin/pipelines/native-ui/tasks/import \
  '{"tasks":[{"key":"UI-25","title":"TradeItemPickerDialog","status":"planned","next_action":"Write PLAN"}]}'

# delete an unmaterialized pipeline
workship-admin-api DELETE /api/admin/pipelines/native-ui

# list candidates
workship-admin-api GET /api/admin/pipelines/native-ui/next-actions

# after dispatching actual Workship task
workship-admin-api POST /api/admin/pipeline-tasks/UI-25/link-workship-task \
  '{"workship_task_id":"<task-id>","relation":"implementation"}'

# update pipeline state
workship-admin-api PATCH /api/admin/pipeline-tasks/UI-25 \
  '{"status":"running","next_action":"Poll Workship task"}'

# record event
workship-admin-api POST /api/admin/pipeline-tasks/UI-25/events \
  '{"kind":"dispatched","body_md":"Dispatched Workship task.","payload":{"workship_task_id":"<task-id>"}}'
```

## 13. UI Routes

Browser UI routes are available under `/projects`:

- `/projects`
- `/projects/:project`
- `/projects/pipelines/:pipeline`
- `/projects/pipeline-tasks/:task`

These routes are a thin HTML layer over `server/pipeline_project.js`. API clients should use `/api/admin/*`.
