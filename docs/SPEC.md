# Workship — MVP SPEC

> **Status**: v0 design doc, pre-implementation. 所有 MVP 決議的 canonical source。
> **Last updated**: 2026-04-22
> **Owner**: @workship

本文記錄所有已決議事項。**任何與本文衝突的實作以本文為準**;實作發現 spec 要改 → 先改本文再改 code。

---

## 1. Vision

**一個開 issue 就能跨 git repo 自動派 AI 實作 + 提 PR 的自託管 agent orchestrator。**

解決問題:

- GitHub issue 不支援跨 repo 的 task → 要一個共用 hub
- 已有工具(Sweep / OpenHands / Copilot Workspace / Devin / Anthropic Managed Agents)要麼單 repo、要麼按 API token 計費、要麼閉源
- 希望用既有 Claude Max subscription + 自有 VM,不多付

## 2. 非目標

以下 MVP **不做**,之後再加:

- Passkey/WebAuthn、OIDC、SMS/email OTP、hardware security keys(目前 UI auth 支援 username/password + app-based TOTP)
- 多機 compute(只支援 PVE host × 1)
- Auto-merge(人工 merge 永遠由使用者)
- 依賴順序推理(交給 role prompt 內建 AI 判斷)
- GitHub App 細粒度 token(先用 Workship 的 PAT)
- Webhook 接收(靠 user action 驅動,不 poll 也不聽 webhook)
- Observability dashboard(只提供基礎 log tail)

## 3. 三角色模型

| 角色 | 在哪 | 職責 | 活性 |
|---|---|---|---|
| **Hub**(Workship Web UI + DB) | PVE 上 Workship VM | 接 task、展示 state、管 roles/assets、觸發 dispatch/merge/reject | 被動,API + UI |
| **Dispatcher**(Workship 內部 worker) | 同 Workship 程序或 sidecar | 定期 poll DB、找可派工 task → spawn worker VM、追蹤生命週期 | 主動,loop |
| **Worker**(ephemeral VM)| PVE 上 ephemeral VM | 跑 claude CLI、實作、push PR、callback | 單工,per-task |

## 4. 部署與技術棧

| 項目 | 決議 |
|---|---|
| Workship 跑在哪 | PVE 上一台 VM,Linux |
| Network | Workship browser UI 有第一方 session auth；`WORKSHIP_BIND` 可綁 `127.0.0.1` 或 LAN，但暴露到非信任網路前必須加 HTTPS termination |
| Web framework | Node.js + Express(熟、生態廣) |
| Template engine | EJS + HTMX + vanilla JS(無 React/Vue,夠用且簡單) |
| DB | SQLite,via `better-sqlite3`(single-file,無 daemon) |
| Task queue | DB row 表 `tasks` + dispatcher 輪詢,不用 Redis/BullMQ |
| Git transport | `workship-git-http.service`(獨立 Node 進程,監聽 `git_mirror_port`) + hook-based Workship Git Repos(bare git repos)；同時保留 Express `/git/*` fallback。`git-http-backend` 透過 TASK_TOKEN bearer auth 提供 `~/.workship/repos/*.git` smart HTTP clone/fetch/push。 |
| NFS server | `nfs-kernel-server` on Workship VM,expose `/exports/*` |
| **Worker 運算單位** | **LXC container**(PVE 原生),**不是 VM**。共用 kernel + 獨立 userspace,cold start ~3-5s,disk 共用 base template 省空間。Workship 本身仍是 VM(一直開,需 full systemd + NFS server) |
| PVE control | ssh 到 PVE host 跑 `pct` 指令(clone template、config、start、stop、destroy)。`qm` 只在 Workship VM 本身需要時用(實務上建好就不動) |
| Process manager | systemd user unit,v0 夠用 |
| Deployment | git pull + npm install + systemctl restart |
| **GitHub credential storage** | **無任何持久化**。Workship 只在使用者手動上傳 PAT 的當下,記憶體暫存,30 分鐘 TTL 後清空 |

## 5. 資料流(三模式混合)

### 信任邊界(v0.2 調整)

**Worker VM 不持有 GitHub 權限**。所有 GitHub I/O 都經過 Workship,且 Workship 本身也不持有 GitHub credential — 使用者在 UI 操作需要 GitHub 存取的動作當下,才手動上傳 PAT,Workship 記憶體暫存 30 分鐘 TTL,用完即丟。

**Browser UI 使用第一方 Workship session auth**。Dashboard、tasks、projects、settings、credentials、chat、live-agents、logs 等瀏覽器 UI route 都必須先登入；unsafe UI form method 以 session-bound CSRF token 保護。帳號可在 `/account` 啟用 app-based TOTP 2FA；啟用後密碼登入只會建立 5 分鐘 second-factor challenge，通過 6 位數 TOTP 或未使用 recovery code 後才建立完整 UI session。這層不取代也不放寬下列 data plane/API token:

- `/api/admin/*`:仍只接受 `Authorization: Bearer <admin_token>`。
- `/api/tasks/:id/*`:仍只接受 per-task `TASK_TOKEN`。
- `/git/*` 與獨立 `workship-git-http.service`:仍使用 task-token git transport auth。
- `/main-role.md`、`/planner-role.md`、`/worker-role.md`、`/reviewer-role.md`、`/scripts/:name`:worker bootstrap 公開給 CT 拉取,不走 browser session。

UI session cookie 名稱為 `workship_ui_session`,DB 只保存 SHA-256 token hash。Second-factor challenge cookie 名稱為 `workship_ui_2fa`,DB 只保存 SHA-256 challenge token hash。Session 預設 7 天,可用 `WORKSHIP_UI_SESSION_TTL_SECONDS` 調整；`WORKSHIP_COOKIE_SECURE=1` 或 HTTPS request 會加 `Secure` cookie attribute。密碼以 Node `crypto.scryptSync` 儲存為 `scrypt$N$r$p$base64salt$base64hash`。TOTP secret 以 Base32 顯示並用 HMAC-SHA1 30 秒 step 驗證；recovery codes 只顯示一次,DB 只保存 SHA-256 hash,使用後標記 used。首次啟動若 `ui_users` 為空,`GET /login` 顯示 first-admin setup；也可在第一次啟動前設定 `WORKSHIP_BOOTSTRAP_UI_USER` 與 `WORKSHIP_BOOTSTRAP_UI_PASSWORD` 一次性建立 admin,完成後需清掉環境變數。

```
Worker VM  ──push/pull only──>  Workship Git Repo (HTTP + TASK_TOKEN auth)
Workship   ── 無標準權限 ──X── GitHub
User       ──per-action 上傳 PAT──>  Workship(30 min memory only)
                                          └─ 用 PAT 一次性操作 GitHub
```

| 資料類型 | 模式 | 機制 |
|---|---|---|
| **Metadata**(plan / role / repos list / callback) | **Pull** | VM 開機後 HTTP GET `/api/tasks/:id` with TASK_TOKEN |
| **Source code repos**(會 commit) | **B: Workship 作為 git proxy + write target** | Workship 維護 Workship Git Repos;worker CT 從 Workship Git Repo HTTP clone + push 回 Workship Git Repo(TASK_TOKEN 授權);GitHub publish 是可選 target |
| **OS / tools**(claude, codex, gh, git, node, python...) | **C: LXC template** | 預裝進 CT template,新 worker 從 template 快速 clone(LXC 共用 base,disk 節省) |
| **Bulk assets**(LightRealmClient 等) | **D: NFS** | Workship VM 兼任 NFS server,worker CT mount `/exports/*` read-only(LXC 需要 `features: mount=nfs` in template config) |
| **GitHub PAT** | User 手動,記憶體暫存 | UI 按「Publish」/「Fetch Git Repo」/「Mark done(驗證)」等動作彈窗,使用者貼 PAT,30min TTL |

Docker Compose local mode additionally exposes the git data plane as
`http://localhost:9418/<repo>.git` with `WORKSHIP_GIT_ALLOW_ANON=1`, so the
single local user can use the Workship Git Repo as a passwordless Git remote.
This anonymous path is for local Docker only; production VM deployments keep
git HTTP protected by task tokens / operator-controlled paths.

### 5.1 Worker CT 開機 bootstrap 流程

LXC 不走 cloud-init,env 注入方式:Workship 在 `pct create` 後用 `pct push`
把 env file 塞到 `/etc/workship-task.env`,template 內的 systemd unit 用
`EnvironmentFile=` 讀它。

```bash
#!/usr/bin/env bash
# baked into LXC template's /usr/local/bin/workship-bootstrap.sh
# executed by systemd(Service EnvironmentFile=/etc/workship-task.env)on first boot

set -euo pipefail

# 1. Read bootstrap env from env file injected by Workship via pct push
: "${WORKSHIP_URL:?}"
: "${TASK_ID:?}"
: "${TASK_TOKEN:?}"

# 2. Pull task payload (Model 2)
TASK=$(curl -fsSL -H "Authorization: Bearer $TASK_TOKEN" \
             "$WORKSHIP_URL/api/tasks/$TASK_ID")

WORKSPACE=/home/worker/workspace
mkdir -p "$WORKSPACE"

# 3. Mount NFS shares (D)
echo "$TASK" | jq -c '.mounts[]?' | while read -r m; do
    export=$(echo "$m" | jq -r '.nfs_export')
    point=$(echo "$m" | jq -r '.mount_point')
    ro=$(echo "$m" | jq -r '.readonly')
    opts=$([ "$ro" = "true" ] && echo "ro" || echo "rw")
    mkdir -p "$point"
    mount -o "$opts" -t nfs "$export" "$point"
done

# 4. Clone repos from Workship Git Repos (B - read + eventual write)
#    origin 永遠指向 Workship Git Repo,**不**指向 GitHub。
#    認證靠 TASK_TOKEN over HTTP basic(username=任意,password=TASK_TOKEN)。
git config --global credential.helper \
    '!f() { echo "username=worker"; echo "password='"$TASK_TOKEN"'"; }; f'

echo "$TASK" | jq -c '.repos[]' | while read -r r; do
    name=$(echo "$r" | jq -r '.name')
    mirror=$(echo "$r" | jq -r '.workship_mirror_url')   # legacy field name; e.g. http://workship.local:9418/<name>.git
    branch=$(echo "$r" | jq -r '.feature_branch')
    git clone "$mirror" "$WORKSPACE/$name"
    git -C "$WORKSPACE/$name" checkout -b "$branch"
done

# 5. NO gh / GitHub auth on worker VM.
#    Worker 不能對 GitHub 做任何 push / pr / merge / 讀取。
#    實作完成後 worker 只 push 回 Workship Git Repo;GitHub publish 是後續可選 gate。

# 6. Write plan + role docs
echo "$TASK" | jq -r '.plan.body_md'   > "$WORKSPACE/PLAN.md"
echo "$TASK" | jq -r '.role.prompt_md' > "$WORKSPACE/ROLE.md"

# 7. Launch claude in tmux with prompt
tmux new-session -d -s task -c "$WORKSPACE" \
    "claude --dangerously-skip-permissions"
sleep 4
tmux send-keys -t task "/remote-control" Enter
sleep 2
PROMPT="讀 ROLE.md + PLAN.md,依角色指引完成任務。涉及 repos 見 ~/workspace/。
完成後對每個 repo push feature branch + 開 draft PR,PR body 含 review summary,
inline comments 給每個 Critical/High/Medium finding。
最終 callback POST $WORKSHIP_URL/api/tasks/$TASK_ID/complete with Bearer $TASK_TOKEN。"
tmux send-keys -t task "$PROMPT" Enter
```

## 6. Task state machine

```
   draft
     │ (UI: Submit & Dispatch)
     ▼
   queued ───────(Cancel)─────▶ cancelled
     │
     │ (dependency is not terminal-success *or* dependency materialization incomplete
     │  on relevant repo: missing merge commit / commit not yet in Workship Git Repo main)
     ▼
 waiting-dependencies ──(all deps done + materialized)──▶ queued
     │
     │ (any dependency failed/rejected/cancelled/dependency-failed)
     ▼
dependency-failed ──(terminal)──▶ rejected/failed
     │
     │ (pool slot free)
     ▼
 dispatching ──(spawn fail / timeout)──▶ failed
     │
     │ (VM ready, agent starts)
     ▼
   running ──► coding ──► reviewing ──(Abort / VM crash / agent error)──▶ failed
      │
      │ (mode=manual: empty tmux ready, no agent command)
      ▼
 manual-ready ──(user: finish manual task)──▶ done
     │
     │ (Reviewer pipeline failure, hold_ct)
     ▼
 review-failed ──(user: discard-ct)──▶ failed
     │
     │ (admin: repair-worker-marker)
     ▼
   revising ──► queued
     │
     │ (agent callback: branches pushed to Workship Git Repo)
     ▼
 waiting-to-publish
     │
     │ (user: Publish to GitHub,上傳 PAT)
     ▼
  publishing ──(push / PR 失敗)──▶ publish-failed ──(retry / abandon)──▶ waiting-to-publish / rejected
     │
     │ (push 成功 + draft PR 開好)
     ▼
 waiting-review ──(user: Reject)──▶ rejecting ──▶ rejected
     │                                │
     │ (user: Mark Done)              │ (可選:user 上傳 PAT 讓 Workship gh pr close)
     ▼                                ▼
   done                           terminal
  (terminal — VM + disk destroyed)
```

Infrastructure-only bootstrap failures can also be repaired when the task is
already `failed`, has no `vm_id`, and its error contains
`bootstrap failed before agent start`. That repair records a recovery revision,
clears transient outputs, moves the task through `revising`, and requeues a
fresh CT. It is only for Workship runtime/bootstrap failures; reviewer findings
and implementation defects use revise/reject/fork.

### 6.1 Worker CT lifecycle mapping

| Task state | Worker CT state |
|---|---|
| draft / queued | — (no VM yet) |
| dispatching | spawning |
| running | running |
| manual-ready | running(empty tmux; no agent process) |
| coding | running(Worker 編碼中) |
| reviewing | running(Reviewer 審查中) |
| waiting-to-publish | **stopped, disk preserved** |
| publishing | stopped(Workship 做 GitHub I/O,不用 VM)|
| publish-failed | stopped |
| waiting-review | stopped |
| waiting-dependencies | no VM |
| review-failed | running(CT preserved for inspection) |
| rejecting | destroyed |
| done / rejected / failed / cancelled / dependency-failed | destroyed |

**Review → fix 再派**:
- 使用者在 Workship UI 點「附回饋重跑」(from waiting-review 或 waiting-to-publish)
- Workship 重啟既有 VM(保留 disk)、送新 prompt 給 claude(附 feedback + PR review comments 內容)
- State 回 `running`

**Mark Done**(waiting-review → done):
- 預設不呼叫 GitHub API(信任 user 的 click 表示「我已經在 GitHub merge」)
- VM + disk 立即銷毀,task terminal
- 設計動機:Workship 不持 GitHub 權限,不能「主動驗證」merge 狀態
- 若使用者誤點 → 原 Workship Git Repo branch 還在(用 `git log` 可救回),但 VM 工作環境沒了

## 7. REST API

所有 route 前綴 `/api`。認證:
- **Worker ↔ Workship**:`Authorization: Bearer <TASK_TOKEN>`(per-task opaque,DB 可撤銷)
- **User ↔ Workship(UI)**:username/password login + optional TOTP 2FA + server-side SQLite session + CSRF token。HTTP 明文不適合承載密碼/TOTP/cookie；超出信任 LAN 或 public reverse proxy 前必須使用 HTTPS。

Worker bootstrap 會在啟動 CLI 前先回報 runtime metadata:

```http
POST /api/tasks/:id/agent-runtime
Authorization: Bearer <TASK_TOKEN>
Content-Type: application/json
```

```json
{
  "backend": "codex-interactive",
  "label": "Codex Interactive",
  "execution": "agent-exec-pipeline",
  "model": "gpt-5.4",
  "effort": "medium",
  "phase": "bootstrap"
}
```

- `backend` 必填；`execution`、`model`、`effort`、`phase` 允許空字串或 `null`。
- `phase` 預設 `bootstrap`。
- terminal task 回 `409`。
- callback 失敗只記 warning，不中斷 worker。

### 7.0 Admin API

Task 建立（UI 或外部觸發）可附帶 `depends_on`，欄位型別為 task id 陣列。

```json
POST /api/admin/tasks
{
  "title": "新增功能 A",
  "plan_md": "...",
  "depends_on": ["task-id-1", "task-id-2"]
}
```

`depends_on` 也支援以下路徑:

- `POST /api/admin/tasks/plan`
- `POST /api/admin/tasks/:id/approve-plan`

### 7.0.1 Agent-facing MCP server

Workship 的主要 agent-facing 介面是 `scripts/workship-mcp-server`。它使用 MCP stdio
transport,從環境讀取 `WORKSHIP_URL` 與 `WORKSHIP_ADMIN_TOKEN`,再受限地呼叫
`/api/admin/*`。既有 `scripts/workship-admin-api` 保留為 shell fallback,但本機
Codex / Claude Code / OpenCode operator 應優先使用 MCP tools。

MCP server 必須維持以下邊界:

- 不直接讀寫 SQLite。
- 不接受非 `/api/admin/*` path 的 generic request。
- 不持有 GitHub credential;publish / merge 仍需 operator 明確 gate。
- 不取代 Web UI;Web UI 仍負責 setup、credentials、Git Repos、monitoring。

首批 MCP tools 覆蓋:

- Git Repos:`workship_list_git_repos`
- planner / worker task:`workship_create_planner_task`,
  `workship_create_worker_task`, `workship_approve_plan`, `workship_revise_plan`
- task observation:`workship_get_task_status`, `workship_get_task_diff`,
  `workship_get_task_tmux`
- task lifecycle:`workship_revise_task`, `workship_reject_task`,
  `workship_repair_worker_marker`, `workship_publish_done`, `workship_mark_done`
- pipeline:`workship_list_projects`, `workship_get_pipeline`,
  `workship_list_pipeline_tasks`, `workship_get_pipeline_next_actions`,
  `workship_get_pipeline_task`, `workship_update_pipeline_task`,
  `workship_add_pipeline_task_event`
- fallback:`workship_admin_request` for `/api/admin/*` endpoints without a
  dedicated MCP tool yet.

`GET /api/admin/tasks/:id/status` 回傳相依資訊與 worker runtime metadata:

```json
{
  "dependencies": [
    {
      "id": "...",
      "title": "...",
      "status": "done",
      "reason": null,
      "repos": [
        {
          "repo": "Workship",
          "merge_commit": "abc123...",
          "merged_at": 1777000000,
          "mirror_head": "def456...",
          "materialized": true,
          "reason": null
        }
      ]
    }
  ],
  "blocked_by": [
    {"id":"...", "title":"...", "status":"done", "reason":"waiting-mirror-sync", ...}
  ]
}
```

`GET /api/admin/tasks/:id/ct-file?path=/tmp/workship-worker-done.json`
可在 task 仍有 active CT (`vm_id`) 時讀取 CT 內單一 regular file。這是
Main Session 檢查 worker marker、reviewer output、臨時 log 的只讀操作，
不取代 worker callback，也不得用來替 worker 寫檔。預設回傳最多 64 KiB，
可用 `max_bytes` 覆寫，硬上限 1 MiB。若 task 沒有 active CT 回 409；檔案
不存在或不是 regular file 回 404。

`agent_runtime` 由 worker bootstrap 在解析 `AGENT_BACKEND` / `AGENT_MODEL` /
`AGENT_EFFORT` / `AGENT_EXECUTION` 後回報。格式如下:

```json
{
  "worker_backend": "codex-interactive",
  "agent_runtime": {
    "backend": "codex-interactive",
    "execution": "agent-exec-pipeline",
    "model": "gpt-5.4",
    "effort": "medium",
    "reported_at": 1770000000
  }
}
```

`POST /api/admin/tasks/:id/mark-done` 回報 merge commit（給 Dispatcher 判斷 materialized 狀態），
可選 `prs` array，例如:

```json
{
  "prs": [
    {
      "repo": "Workship",
      "merge_commit": "abc123...",
      "merged_at": 1777000000
    }
  ]
}
```

若未提供 `merge_commit`，仍可完成等待中任務，但相依任務解鎖時會因缺少 merge commit 顯示 `missing-merge-commit` 並等待 Workship Git Repo 同步。

`POST /api/admin/tasks/:id/finish-manual` 將 `manual-ready` 的 empty/manual
task 標記為 `done`。manual task 也會 checkout 所選 agent backend 的 login auth
slot；finish 後 dispatcher cleanup 會把 auth 拉回 slot 並銷毀 runtime。

### 7.0.1 Project / Pipeline Management API

詳細 domain model、操作規則與 endpoint reference 見
[`WORKSHIP_PIPELINE_MODEL.md`](WORKSHIP_PIPELINE_MODEL.md)、
[`API_ADMIN_PIPELINE.md`](API_ADMIN_PIPELINE.md) 與
[`WORKSHIP_METHOD.md`](WORKSHIP_METHOD.md)。

Workship 內建專案進度管理，目的不是取代產品 repo，而是把 pipeline bookkeeping
移出產品 repo。產品 repo 只保留程式碼與產品文件；Workship 保存 task list、
狀態、attempt、review/revise/publish/merge 記錄與下一步行動。

所有 endpoint 都在 `/api/admin` 前綴下，使用同一個 admin bearer token。
`:project`、`:pipeline`、`:task` 可用 UUID 或 key；若 key 在多個父層下重複而造成
歧義，API 會回 409，caller 應改用建立時回傳的 UUID。

| Method | Path | 說明 |
|---|---|---|
| GET | `/projects` | 列出 Workship 管理的專案 |
| POST | `/projects` | 建立專案，body 至少含 `key` / `name` |
| GET | `/projects/:project/pipelines` | 列出專案底下的 pipeline |
| POST | `/projects/:project/pipelines` | 建立 pipeline |
| GET | `/pipelines/:pipeline` | 讀取單一 pipeline |
| PATCH | `/pipelines/:pipeline` | 更新 pipeline status、description、metadata 等欄位 |
| DELETE | `/pipelines/:pipeline` | 刪除尚未派工 / 尚未 materialize 的 pipeline |
| GET | `/pipelines/:pipeline/tasks?status=planned` | 列出 pipeline tasks，可用 status 篩選 |
| POST | `/pipelines/:pipeline/tasks` | 建立單一 pipeline task |
| POST | `/pipelines/:pipeline/tasks/import` | 批次匯入 `{tasks:[...]}` |
| GET | `/pipelines/:pipeline/next-actions` | 回傳尚未 done/blocked/failed/cancelled 的下一步 |
| GET | `/pipeline-tasks/:task` | 讀取 pipeline task |
| PATCH | `/pipeline-tasks/:task` | 更新 status、plan、PR、findings、metadata 等欄位 |
| GET | `/pipeline-tasks/:task/events` | 讀取 task 事件 |
| POST | `/pipeline-tasks/:task/events` | 新增人工或流程事件 |
| POST | `/pipeline-tasks/:task/link-workship-task` | 將 pipeline task 連到實際 Workship worker task |

最小建立流程:

```jsonc
POST /api/admin/projects
{"key":"ExampleApp","name":"ExampleApp"}

POST /api/admin/projects/ExampleApp/pipelines
{
  "key": "native-ui",
  "name": "Native UI",
  "default_target_repo": "ExampleApp"
}

POST /api/admin/pipelines/native-ui/tasks/import
{
  "tasks": [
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

`pipeline_tasks.workship_task_id` 指向既有 `tasks.id`。每次 worker 重派、revise、
publish、merge、mark-done 都應寫入 `pipeline_task_events`，並同步更新
`pipeline_tasks.status` / `findings` / `pr_url` / `merge_commit` 等欄位。Main
Session 的責任是透過這些 API 做流程 bookkeeping；產品 repo 不應再存 tracker 或
task list。

刪除 pipeline 是保守操作：只有底下所有 task 都是 `planned` / `blocked` /
`cancelled`，且沒有 `workship_task_id`、branch、PR、merge metadata 時才允許。
成功時會一併移除 pipeline tasks、attempts、events；不符合條件回
`409 pipeline_not_empty_or_materialized` 並列出 blockers。

### 7.1 Worker → Workship

| Method | Path | 說明 |
|---|---|---|
| GET | `/api/tasks/:id` | Pull task payload(worker 開機後呼叫) |
| POST | `/api/tasks/:id/heartbeat` | 可選,agent 心跳;可帶 `{status:"coding"|"reviewing"|"manual-ready"}` 更新 phase |
| POST | `/api/tasks/:id/complete` | agent 宣告完工(帶 PR URLs 清單) |
| POST | `/api/tasks/:id/fail` | agent 宣告失敗(帶 error 說明);`hold_ct:true` 時進 `review-failed` 保留 CT |

**`/api/tasks/:id` response schema**(payload):
```jsonc
{
  "task_id": "uuid",
  "user": "workship",
  "title": "加入符文系統",
  "role": {
    "name": "full-stack",
    "prompt_md": "..."
  },
  "plan": { "body_md": "..." },
  "repos": [
    {
      "name": "ExamplePackets",
      // Worker 從 Workship Git Repo HTTP clone(read + write),不接觸 GitHub
      "workship_mirror_url": "http://workship.local:9418/ExamplePackets.git",
      "base_branch": "main",
      "feature_branch": "task-<id-short>"
      // 注意:**沒有** github_url — Worker VM 不應知道也不該連 GitHub
    }
  ],
  "mounts": [
    {
      "name": "LightRealmClient",
      "nfs_export": "workship.local:/exports/LightRealmClient",
      "mount_point": "/data/LightRealmClient",
      "readonly": true
    }
  ],
  // 注意:**沒有** github token 欄位 — Workship 根本沒持有
  "callback": {
    "url": "http://workship.local/api/tasks/<id>/complete",
    "header": "Authorization: Bearer <TASK_TOKEN>"
  },
  "constraints": {
    "timeout_minutes": 120
  }
}
```

**`/api/tasks/:id/complete` request**(Worker 完工回報):
```jsonc
{
  // Worker push 到 Workship Git Repo 的 feature branch 清單
  // 沒有 PR URL — PR 要等 user 手動 publish 才會存在
  "branches": [
    {"repo": "ExamplePackets", "feature_branch": "task-abc", "commits": 3},
    {"repo": "TalerClient",  "feature_branch": "task-abc", "commits": 5}
  ],
  "summary_md": "...",
  "worker_transcript_md": "...",
  "findings": [
    {
      "severity": "Medium",
      "repo": "ExamplePackets",
      "path": "src/foo.cpp",
      "line": 42,
      "body": "..."
    }
  ]
}
```

Workship 收到 `/complete` → 進 `waiting-to-publish`;不自動開 PR,等 user 手動 publish。
若 `worker_transcript_md` 缺少或為空,Workship 仍接受舊 callback,但 UI 會以 `summary_md` fallback 顯示舊版 worker 摘要。
`task_iterations` 會保存每輪的 `summary_md`、`worker_transcript_md`、`reviewer_transcript_md`、`findings_json` 與 `prs_json`,讓 task detail page 可以回看每個 iteration 的完整 artifact。

### 7.2 User → Workship(UI 呼叫)

| Method | Path | 說明 |
|---|---|---|
| GET | `/` | Dashboard |
| GET | `/tasks` | Task list(可 filter by status / role) |
| GET | `/tasks/new` | New task form |
| POST | `/tasks` | Create task(draft 或 queued) |
| GET | `/tasks/:id` | Task detail |
| POST | `/tasks/:id/submit` | draft → queued |
| POST | `/tasks/:id/cancel` | queued → cancelled |
| POST | `/tasks/:id/abort` | running / coding / reviewing → failed(force destroy VM)|
| POST | `/tasks/:id/finish-manual` | manual-ready → done;dispatcher 銷毀 VM 並歸還 login auth slot |
| POST | `/tasks/:id/discard-ct` | review-failed → failed,dispatcher 銷毀保留 CT |
| POST | `/tasks/:id/publish` | waiting-to-publish → publishing。**body 帶 PAT**,Workship 用它 push + 開 draft PR,然後即刻從記憶體清掉。成功後 → waiting-review |
| POST | `/tasks/:id/mark-done` | waiting-review → done;**不呼叫 GitHub**,單純信任 click;VM 銷毀 |
| POST | `/tasks/:id/reject` | waiting-review / waiting-to-publish / publish-failed → rejecting → rejected(可選 body 帶 PAT 讓 Workship gh pr close;沒帶就純 local 銷毀) |
| POST | `/tasks/:id/rerun` | waiting-review / waiting-to-publish → running(附 feedback)|
| GET | `/repos` / `/mirrors` | Git Repo 清單(已登錄的 Workship local bare repos;`/mirrors` 為相容 alias) |
| POST | `/repos` / `/mirrors` | 新增 Git Repo:body 帶 name / github_url / 可選 **PAT**。未提供 PAT 時直接使用 URL(SSH URL 走 host SSH key);提供 PAT 時 Workship 執行 HTTPS credential helper `git clone --mirror`,完成後清 PAT |
| POST | `/repos/:name/fetch` / `/mirrors/:name/fetch` | 更新 Git Repo:可選 **PAT**;未提供時用 repo remote 原本的 auth path(例如 SSH key),提供時 fetch 後清 PAT |
| DELETE | `/repos/:name` / `/mirrors/:name` | 移除 Workship Git Repo(有 task 在用就阻擋) |
| GET | `/roles` | Role list |
| GET | `/roles/:name/edit` | Role edit page |
| POST | `/roles/:name` | Save role content |
| POST | `/roles` | Create new role |
| DELETE | `/roles/:name` | Delete role |
| GET | `/assets` | Asset registry |
| POST | `/assets` | Add NFS export |
| POST | `/assets/:id/sync` | On-demand sync(執行 rsync from source)|
| GET | `/logs` | Dispatcher log tail |
| GET | `/settings` | Settings form |
| POST | `/settings` | Save settings |

### 7.3 Admin Repair API

`POST /api/admin/tasks/:id/repair-worker-marker` is the operator repair entry
point. It is not a replacement for the review/revise loop; use it only when the
Workship runtime or bootstrap pipeline was interrupted.

Supported repair modes:

| Repair mode | Allowed condition | Behavior |
|---|---|---|
| Worker marker repair | `status` is `running` / `coding` / `reviewing` / `review-failed`, task has `vm_id`, `/tmp/workship-worker-done.json` exists with `status=done`, and `/tmp/workship-worker-delivery.md` is non-empty | Enters the CT, verifies marker files, pushes the CT feature branch back to the Workship Git Repo, records `task_revisions`, rotates token, clears current outputs/errors, sets `revising`, then dispatcher starts a fresh CT |
| Bootstrap pre-agent repair | `status=failed`, `vm_id` is null, and `error` contains `bootstrap failed before agent start` | Does not enter CT or salvage a branch; records recovery feedback, rotates token, clears current outputs/errors, sets `revising`, then dispatcher starts a fresh CT |

Request:

```json
{"feedback_md":"Repair after Workship infra fix; rerun normal worker/reviewer flow."}
```

`feedback_md` is optional. If omitted, Workship writes a recovery feedback
message matching the selected repair mode.

Worker marker response:

```json
{
  "ok": true,
  "new_status": "revising",
  "iteration": 3,
  "salvaged": [
    {"repo": "ExampleApp", "branch": "task-abc12345", "commits": 2}
  ]
}
```

Bootstrap pre-agent response:

```json
{
  "ok": true,
  "new_status": "revising",
  "iteration": 3,
  "repaired": "bootstrap-failed-before-agent"
}
```

Do not use repair for reviewer findings, implementation/test failures, scope
pollution, wrong plans, polluted branches, or GitHub publish/merge decisions.
Use revise, reject, fork, or publish retry for those cases.

### 7.4 Live Agent Runtime UI/Console

Scope:
- Long-lived interactive agent sessions,獨立於 `tasks` 的任務生命週期。
- 使用 `live_agent_sessions` 表，不改寫 `tasks.status`。

#### 7.4.1 路由

| Method | Path | 說明 |
|---|---|---|
| GET | `/live-agents` | list sessions |
| GET | `/live-agents/new` | new session form |
| POST | `/live-agents` | create session（進入 `starting`） |
| GET | `/live-agents/:id` | detail + optional live terminal |
| POST | `/live-agents/:id/stop` | request stop（進入 `stopping`，停掉 CT） |
| POST | `/live-agents/:id/discard` | terminal session only，刪除 DB row |

#### 7.4.2 執行狀態

Status 為 `live_agent_sessions.status`，建議值：

- `starting`
- `running`
- `stopping`
- `stopped`
- `failed`

前端顯示欄位應直接採用 `status`。

#### 7.3.3 介面與終端

- `GET /live-agents/:id` 顯示：
  - session id
  - backend
  - status
  - vm_id
  - created_at
  - updated_at
  - ended_at
  - error
  - terminal pane（當 `running` 時）
- 與 task terminal 不共享 token；透過專用 `issueLiveSessionTicket` 取得一次性票並附在
  `/live-agents/:id/pty?ticket=<...>`。

#### 7.3.4 PVE spawn 合約（Live）

- 使用 runtime facade 的 live 專用 helper（`runtime.spawnLiveAgent`；PVE adapter 內部再 delegate 到 `pve.spawnLiveAgent`）clone template、注入 `WORKSHIP_URL/LIVE_AGENT_ID/LIVE_AGENT_BACKEND`，
 寫入 backend auth files，`pct start` 後以 backend CLI 啟動 tmux session（名稱建議 `live-<id>`）。
- 成功後更新 row：`vm_id`、`status=running`、`error=NULL`。
- 任何啟動失敗流程需：
  - 回收已拿到 credential slot
  - 將 row 變 `failed`
  - 確保 `vm_id` 清空
- `stop` 與 `destroy` 順序：`pve.stop`（保守）再 `pve.destroy`，失敗可回退為 `failed`。

#### 7.3.5 PTY attach contract

- `server/routes/admin_pty_ws.js` 只做 ticket auth、row gate、WS bridge 與 idle timeout，不直接組 `ssh/pct exec/tmux`。
- route 先建 attach spec，再呼叫 runtime `attachPty(runtimeId, spec)`。
- task terminal 固定使用 `cols=160`、`rows=40`、`resizePolicy='fixed'`，收到 `{type:'resize'}` 時忽略。
- live agent terminal 使用 `cols=80`、`rows=24`、`resizePolicy='client'`，收到 `{type:'resize'}` 時才呼叫 `pty.resize()`。
- PVE adapter 以 `ssh -tt <host> pct exec <id> -- sudo -u worker tmux attach-session -t <sessionName>` 建立 PTY。

## 8. SQLite schema(MVP)

```sql
CREATE TABLE tasks (
    id              TEXT PRIMARY KEY,        -- uuid
    user            TEXT NOT NULL,
    title           TEXT NOT NULL,
    role            TEXT NOT NULL,           -- FK to roles.name
    repos_json      TEXT NOT NULL,           -- JSON array
    mounts_json     TEXT NOT NULL,           -- JSON array
    plan_md         TEXT NOT NULL,
    status          TEXT NOT NULL,           -- draft / queued / waiting-dependencies / dependency-failed / dispatching / running / manual-ready / coding / reviewing / waiting-review / publish-failed / publishing / waiting-to-publish / review-failed / rejecting / done / rejected / failed / cancelled
    token           TEXT,                    -- TASK_TOKEN (opaque)
    token_expires_at INTEGER,                -- unix seconds
    vm_id           TEXT,                    -- PVE VMID when spawned
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL,
    started_at      INTEGER,
    completed_at    INTEGER,
    error           TEXT                     -- failure reason
);

CREATE TABLE task_prs (
    task_id         TEXT NOT NULL,
    repo            TEXT NOT NULL,
    pr_url          TEXT NOT NULL,
    merge_commit    TEXT,
    merged_at       INTEGER,
    pr_state        TEXT NOT NULL,           -- open / merged / closed
    PRIMARY KEY (task_id, repo),
    FOREIGN KEY (task_id) REFERENCES tasks(id)
);

CREATE TABLE task_events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id     TEXT NOT NULL,
    timestamp   INTEGER NOT NULL,
    type        TEXT NOT NULL,           -- state-change / callback / error / log
    payload_json TEXT,
    FOREIGN KEY (task_id) REFERENCES tasks(id)
);

CREATE TABLE task_iterations (
    task_id                 TEXT    NOT NULL,
    iteration               INTEGER NOT NULL,
    feedback_md             TEXT,
    summary_md              TEXT,
    findings_json           TEXT,
    reviewer_transcript_md  TEXT,
    worker_transcript_md    TEXT,
    prs_json                TEXT,
    completed_at            INTEGER NOT NULL,
    PRIMARY KEY (task_id, iteration),
    FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE TABLE roles (
    name        TEXT PRIMARY KEY,
    prompt_md   TEXT NOT NULL,
    updated_at  INTEGER NOT NULL
);

CREATE TABLE assets (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    name            TEXT UNIQUE NOT NULL,
    host_path       TEXT NOT NULL,          -- /exports/<name>
    size_bytes      INTEGER,
    last_synced_at  INTEGER
);

-- v0.2 新增:登錄哪些 Git Repo 要由 Workship 管理
CREATE TABLE mirrors (
    name             TEXT PRIMARY KEY,         -- e.g. ExamplePackets
    github_url       TEXT NOT NULL,            -- git@github.com:owner/repo.git
    local_path       TEXT NOT NULL,            -- ~/.workship/repos/<name>.git
    default_branch   TEXT DEFAULT 'main',
    last_fetched_at  INTEGER
);

CREATE TABLE settings (
    key     TEXT PRIMARY KEY,
    value   TEXT
);
-- v0.2 調整:去掉 github_pat(Workship 不持)。
-- 實際預期 keys:
--   pool_size, pve_host, pve_user, pve_template_id,
--   workship_nfs_base, git_mirror_port,
--   workship_base_url, github_owner(publish PR 時用)
```

## 9. Dispatcher loop(偽程式碼,v0.2)

```js
async function dispatcherTick() {
  // 1. Pool management: spawn VMs for queued tasks if pool slot free
  const busyStates = ['dispatching', 'running'];
  const running = db.prepare(
    `SELECT COUNT(*) c FROM tasks WHERE status IN (${busyStates.map(()=>'?').join(',')})`
  ).get(...busyStates).c;
  const poolSize = Number(getSetting('pool_size', '2'));
  if (running < poolSize) {
    const next = db.prepare(
      `SELECT * FROM tasks WHERE status='queued' ORDER BY created_at LIMIT 1`
    ).get();
    if (next) await spawnVM(next);
  }

  // 2. Destroy VMs for tasks in terminal / soon-to-be-terminal states
  const destroyStates = ['done', 'rejected', 'failed', 'cancelled', 'rejecting'];
  for (const t of db.prepare(
    `SELECT * FROM tasks WHERE vm_id IS NOT NULL
       AND status IN (${destroyStates.map(()=>'?').join(',')})`
  ).all(...destroyStates)) {
    await runtime.destroy(t.vm_id);
    db.prepare('UPDATE tasks SET vm_id=NULL WHERE id=?').run(t.id);
    // rejecting → rejected once VM gone
    if (t.status === 'rejecting') transition(t.id, 'rejecting', 'rejected');
  }

  // 3. Stop (but not destroy) VMs for stopped states
  const stopStates = [
    'waiting-to-publish', 'publishing', 'publish-failed', 'waiting-review',
  ];
  for (const t of db.prepare(
    `SELECT * FROM tasks WHERE vm_id IS NOT NULL
       AND status IN (${stopStates.map(()=>'?').join(',')})`
  ).all(...stopStates)) {
    await runtime.stop(t.vm_id);   // idempotent
  }

  // 4. Timeout: active task too long with no heartbeat → failed
  const now = Math.floor(Date.now() / 1000);
  for (const t of db.prepare(
    `SELECT * FROM tasks WHERE status IN ('running','coding','reviewing')`
  ).all()) {
    const timeoutMin = 120;  // default; override via constraints
    if (t.started_at && now - t.updated_at > timeoutMin * 60) {
      transition(t.id, t.status, 'failed', 'heartbeat timeout');
    }
  }
}

setInterval(dispatcherTick, 10_000);  // every 10s
```

**Publish / Reject 的實際 GitHub I/O 不在 dispatcher**(它們需要 user 提供的 PAT,dispatcher 拿不到)。改由 `/tasks/:id/publish` route 當下同步處理,完成後改 state,下輪 dispatcher tick 負責 VM 清理。

## 10. Secrets 與認證

### 10.0 設計原則

- **Workship 不持有任何 GitHub credential**。沒有 PAT / SSH key 存在 DB、檔案、環境變數。
- **Worker VM 沒有 GitHub credential**,連 GitHub 的路徑都不知道。
- GitHub 權限只在使用者手動上傳 PAT 的**當下**存在於 Workship Node 程序記憶體,TTL 30 分鐘或任務結束(以先到者為準),之後清空。
- 這代表:即使 Workship VM 被完整入侵,攻擊者**拿不到任何 GitHub 寫入權限**(除非正好 catch 你在 publish 的 30 分鐘內,且拿到記憶體 dump)。

### 10.1 PAT in-memory cache

Node 層單一 global slot:

```js
// server/secrets.js(pseudo)
let patCache = null;   // { token, expiresAt }

function storePat(token) {
  patCache = { token, expiresAt: Date.now() + 30 * 60_000 };
  setTimeout(() => { if (patCache?.token === token) patCache = null; }, 30 * 60_000);
}
function getPat() {
  if (!patCache || patCache.expiresAt < Date.now()) { patCache = null; return null; }
  return patCache.token;
}
function clearPat() { patCache = null; }
```

- UI 任何需要 GitHub 的動作先檢查 `getPat()`;若 null 彈 modal 要求上傳。
- 成功完成使用 PAT 的操作後 **不立刻清**(讓 30min TTL 內連續動作免重貼),但操作失敗且是 401/403 → 立即 `clearPat()`。
- 本 cache **不 persist**。程序重啟 = PAT 消失 = 重新要求上傳。

### 10.2 Workship ↔ Worker VM

- Per-task:spawn 時生成 `TASK_TOKEN`(opaque,64 字元隨機)
- 寫入 DB 的 `tasks.token`
- 注入 worker VM 的 cloud-init env(同時給 HTTP Bearer 與 git-http basic 用)
- Worker 用它:
  1. Pull task payload from `/api/tasks/:id`
  2. Clone + push Workship Git Repo(走 git-http,HTTP basic `worker:<TASK_TOKEN>`)
  3. Callback `/api/tasks/:id/complete`
- Task 進 terminal state 後 Workship invalidate token(DB 設 `token=NULL` + revoke 檢查表)

### 10.3 Workship ↔ PVE

- Workship VM 有 ssh key 能免密連 PVE host
- 透過 ssh 跑 `qm` 指令(clone / config / start / stop / destroy)
- `settings.pve_host` 記 ssh destination
- 此 key 為 PVE-only,與 GitHub 完全切開

### 10.4 Worker VM ↔ Workship git-http

- **Control plane / data plane split**:Worker 與 Workship Node 主服務分離。
  - Control plane:Node/Express(現有 `server/index.js`)負責 API、DB、callback。正式部署時
    Node 只聽 `127.0.0.1:3000`，由 Caddy 對外提供 `https://workship.example.invalid:8443`。
  - Data plane:`workship-git-http-service.js` (systemd unit `workship-git-http.service`)獨立 process，持續提供 git smart HTTP。
  - `server/git_transport.js` 在兩者間共用 auth + `git-http-backend` CGI 邏輯，確保行為一致。
- **Worker callback URL**:CT 內的 `WORKSHIP_URL` 由 `settings.workship_base_url` 注入。
  正式部署必須設為外部可達的 HTTPS URL，例如 `https://workship.example.invalid:8443`。不要把
  `http://<workship-ip>:3000` 注入 CT，因為正式部署的 Node service 不對 LAN 直接開放。
- **Protocol**:HTTP(非 SSH),跑 `git-http-backend` CGI
- **Auth**:HTTP Basic,username=任意,password=`TASK_TOKEN`
- **ACL**:git transport 解 token → 查 `tasks.token = password`;只允許該 task 寫**自己的** feature branch(例如 pattern `refs/heads/task-<id>`),不能動 `main` / 其他 branch
- 示例:
  ```
  worker$ git push http://worker:abc@workship.local:9418/ExamplePackets.git task-xyz
  ```
- **拒絕條件**:token 過期 / token 非此 repo 授權 / branch 名不匹配 ACL → 拒
- **Payload selection**:`server/task_payload.js` 依序使用 `WORKSHIP_GIT_URL`、`settings.worker_git_base_url`、最後才 fallback 到 `${workship_base_url}/git`。正式部署必須設定 `worker_git_base_url=http://<workship-ip>:9418`，讓 CT clone/push 走 data plane；`workship_base_url` 只負責 control plane，不應被用來承載 git fallback。
- **Operational check**:部署或重啟後要確認 `workship.service`(`server/index.js`) 監聽 `127.0.0.1:3000`、Caddy 監聽 `:8443`、`workship-git-http.service`(`scripts/workship-git-http-service.js`) 監聽 `:9418`，且實際 `/api/tasks/:id` payload 裡 `repos[].workship_mirror_url` / `git_rewrites[].to` 是 `:9418`，CT env 的 `WORKSHIP_URL` 是 HTTPS。
- **回滾**:若 `workship-git-http.service` 不可用/故障，設定 `worker_git_base_url` 空值後，payload 會回到 `/git` fallback（Express route 保持可用），讓 worker 繼續走舊路徑。

### 10.5 Agent backend / credential pool

- **Backend registry**:`server/agent_backends/` 是 dispatcher / worker API
  的唯一入口。新增 Agent CLI(Gemini CLI、OpenCode 等)時應新增 backend
  module + credential pool,避免在 dispatcher / bootstrap 到處加 if-else。
- **Backend 選擇**:`settings.worker_backend` 控制新的 implementer task,
  `settings.planner_backend` 控制新的 planner task(`claude` / `codex`)。
  dispatcher 派工時寫入 `tasks.worker_backend`,之後 cleanup / credential
  pullback 以 task row 為準,不受 settings 事後變更影響。
- **Model 選擇**:Codex implementer / reviewer 使用
  `settings.worker_codex_model`;Codex planner 使用
  `settings.planner_codex_model`。兩者分開,因為 planner 可以用較強模型,
  worker/reviewer 可依成本與速度調整。
- **Execution contract**:backend registry 會回 `execution`。`claude-main`
  代表沿用 Claude Code 互動式 Main + Task tool 流程;`agent-exec-pipeline`
  代表 Workship wrapper 強制兩段 process pipeline。新增 Gemini CLI /
  OpenCode 時,若 CLI 支援「一次性讀 prompt → 寫 output」,應優先接
  `agent-exec-pipeline`,只新增該 backend 的 exec command 與 credential pool。
- **Claude SoT**:DB 表 `credential_slots`(migration 010 預灌 10 個 empty slot)。
  Workship 本機 **不再** 存 `~/.claude/.credentials.json`,也不再跑
  `claude` 登入 / systemd refresh timer。
- **Codex SoT**:DB 表 `codex_credential_slots`(migration 018 預灌 10 個
  empty slot),每 slot 存一份 Codex CLI `~/.codex/auth.json` 原文。
- **Slot 狀態**:`empty`(admin 尚未灌入)/ `idle`(可派工)/ `in-use`
  (某 task 持有中)/ `dead`(已知失效,admin 手動標記)。
- **Live session 狀態**:新增 `live_session_id` 綁定欄位到
  `credential_slots`、`codex_credential_slots` 以保留長生命 session 使用，
  對 task checkout 無影響。`in-use` slot 的可用條件為
  `status='idle' AND task_id IS NULL AND live_session_id IS NULL`。
- **Live session 元資料**:新增 `live_agent_sessions` 表
  (`id/user/title/backend/status/vm_id/slot_id/created_at/updated_at/ended_at/error`)，
  作為後續 live session runtime/registry 共同識別碼。
- **配發時機**:dispatcher `_processQueueImpl` 派 task 時 atomic
  `checkout`(`BEGIN IMMEDIATE` + `SELECT idle ORDER BY last_used_at ASC
  LIMIT 1` + `UPDATE status='in-use', task_id=<t>`)成功才 spawn CT;
  沒 idle slot → transition 回 `queued`、下 tick 再試。
- **CT 取用**:bootstrap `GET /api/tasks/:id/agent-auth`,Workship 回
  backend-neutral manifest:`{backend, files:[{path, mode, content}]}`。
  目前 Claude 寫 `/home/worker/.claude/.credentials.json`;Codex 寫
  `/home/worker/.codex/auth.json`。
- **Planner pipeline**:Planner 不再固定 Claude。`claude` backend 仍走
  `claude -p --output-format json` 並取 `.result`;`codex` backend 走
  `codex exec` 一次性輸出 markdown。兩者都由 `scripts/planner-role.md`
  約束,最後由 wrapper POST `/plan-complete`。
- **Agent exec implementer pipeline**:`agent-exec-pipeline` backend 不依賴
  CLI-native sub-agent。`worker-bootstrap.sh` 的通用 wrapper 以兩個獨立
  CLI exec process 強制流程:Worker Main process 實作 + commit → wrapper 驗證至少一個 repo 有
  commit 且無 dirty tree → Reviewer Main process(fresh context)審查並產生
  `/tmp/review.md` + `/tmp/findings.json` → wrapper 驗證 reviewer 沒改 repo
  → wrapper push 有 commit 的 branches → `/complete` callback。這是 backend
  contract,不是 prompt-only policy。目前 Codex 是第一個使用此 contract 的
  backend。
- **Role prompt files**:Planner / Worker / Reviewer prompt 分別在
  `scripts/planner-role.md`、`scripts/worker-role.md`、
  `scripts/reviewer-role.md`。Chat Agent Mode 的 fallback prompt 住在
  `scripts/chat-agent-role.md`。`worker-bootstrap.sh` 負責下載模板並附加
  runtime context(repos / PLAN / ROLE / Worker output),不再把 role policy
  硬寫在 shell 裡。
- **/complete Git Repo 驗證**:worker callback 不能只宣稱 pushed。`POST
  /api/tasks/:id/complete` 會驗證每個回報 branch 屬於該 task resource、
  branch 名符合預期、Workship Git Repo 真的存在該 branch,且相對 base 至少
  有 1 個 commit;commits 數由後端重算。
- **rotate / harvest**:dispatcher `parkVMs` / `cleanupVMs` 透過 backend
  registry 讀對應 `harvestPath`,parse 成功就寫回該 backend pool,最後
  checkin 清 `task_id`、回 `idle`。
- **admin API**:`GET /api/admin/credentials`(回 slot 狀態,不回 token 本文)、
  `POST /api/admin/credentials/:id`(body = 整份 credentials JSON 物件 →
  `upsertSlot`)、`POST /api/admin/credentials/:id/dead`(標 dead)。Codex
  對應 `/api/admin/codex-credentials*`。
- **UI**:`/credentials` 管 Claude slots;`/codex-credentials` 管 Codex
  slots。兩者都只顯示狀態,不把 credential 本文回顯。簡化登入頁共用
  `server/views/credential_enrollments/simplified.ejs` 與
  `web/public/js/credential-enrollment.js`;provider 只透過 `enrollmentUi`、
  `parseDeviceAuth`、`authPath`、`validate`、`importToSlot` 描述 CLI 差異。
  Enrollment VM 壽命上限為 10 分鐘；server 啟動後每 60 秒 cleanup active
  enrollment sessions，超過 `expires_at` 或 `created_at + 10 分鐘` 都會直接
  destroy runtime 並標記 `expired`，確保舊 TTL session 也會被新上限回收。
  詳細 contract 見 `docs/CREDENTIAL_ENROLLMENT.md`。
- **併發上限** = 當前 backend pool 的有效容量(idle + in-use)。

## 11. Role prompt 管理

- 純 markdown 檔,user 上傳 / 編輯 via Web UI
- 存在 DB 的 `roles.prompt_md`
- **Workship 不解析內容**,當 opaque text 對待
- 命名:`<slug>`(kebab-case 或 snake-case),檔名用於 task 建立時的 dropdown

範例:
```
roles/
  full-stack         # 小時光全端
  client-native      # ExampleApp 專用
  packets-only       # ExamplePackets 小修
```

## 12. Asset registry

- Web UI `/assets` 頁管理
- 每個 asset = 一個 NFS export path(通常是 `/exports/<name>`)
- 欄位:name、host_path、size_bytes、last_synced_at
- **Workship 不內建** asset 的 source pull;user 自己用 rsync / scp 同步到 `host_path`
- 「Sync」按鈕可自訂 hook script:`~/.workship/hooks/sync-<name>.sh`(user 寫)

## 12.5 資源驗證(sibling repo pre-dispatch check)

dispatch entry point 收到 `resources: [name]` 並解析成 `repos` / `mounts` 後,server
會對 **primary repo**(`repos[0]`)的 Workship Git Repo 做一輪 build-config 掃描,確認
`../X` 形式的 sibling repo 依賴都有被列進本次 resources。缺的話以 **HTTP 400**
`missing_sibling_repos` 擋下,**不建 task row、不啟動 CT**。

**涵蓋的 dispatch endpoints(全部走同一個驗證器 `server/resource_validator.js`)**:

- `POST /api/admin/tasks`
- `POST /api/admin/drafts/:id/dispatch`
- `POST /api/admin/tasks/plan`
- `POST /api/admin/tasks/:id/approve-plan`
- `POST /tasks/plan`(UI 表單)
- `POST /tasks/:id/approve-plan`(UI 表單)

**掃描範圍**:只掃 primary repo 的 **root** 檔案(不 checkout,走 `git show HEAD:<file>`)。
不做遞迴(不跟著 sibling 再展一層)。讀不到檔(repo 沒這個 build system)就靜默跳過。

| 檔案 | 偵測模式 |
|---|---|
| `CMakeLists.txt` | `add_subdirectory(../X)` |
| `go.mod` | `replace ... => ../X` |
| `Cargo.toml` | `path = "../X"` |
| `package.json` | `dependencies` / `devDependencies` 的 `file:../X`、`../X`;`workspaces` glob 含 `../X` |

未支援:Makefile / Bazel / Gradle / Poetry / pnpm lockfile / cmake `FetchContent` /
cmake `include()`。留給未來。

**400 格式**:

```json
{
  "error": "missing_sibling_repos",
  "missing": ["ExampleResources", "ExamplePackets"],
  "detected_from": [
    {"file": "CMakeLists.txt", "hits": ["ExampleResources", "ExamplePackets"]}
  ],
  "hint": "Primary repo 的 build config 參考了這些 sibling。請把它們加進 resources;若尚未登記為 Git Repo,先 POST /api/admin/mirrors(legacy endpoint)。"
}
```

**慣例**:`resources` 陣列的**第一個** repo 視為 primary,其餘為 sibling。使用者亂序不會炸,
只是 hint(detected_from)可能指錯檔案。

## 13. 錯誤處理

| 情境 | 系統行為 |
|---|---|
| PVE ssh 斷線 | Dispatcher 標 task `failed`,下輪繼續 |
| VM spawn 超時(5 min) | 同上 |
| VM crash(agent 打不通) | 標 task `failed`,保留 VM disk 供 debug,user 決定是否銷毀 |
| Agent callback 失敗(網路 / bug) | 沒有自動容錯 — user 從 Web UI 看 `running` 停在原地,自行 abort |
| Worker push 到 Workship Git Repo 失敗(network / token) | agent 負責 retry;超過 N 次 → `/fail` callback → task `failed` |
| Publish 時 PAT 錯 / GitHub reject(push / PR create) | Workship 標 task `publish-failed`,PAT 立即清除記憶體;user 在 UI 可「重試 publish」再上傳新 PAT |
| User 上傳過期 PAT | Workship 試用時回 401,彈「PAT 似乎過期」並清除記憶體 |
| Git Repo fetch 失敗(user 觸發時) | 彈錯誤 UI,不動 Workship Git Repo;user 決定再試 |
| PR 存在但 user 在 Workship 誤點 Mark Done | VM 銷毀 + task terminal。PR 依然在 GitHub,user 可自己 close/merge。Workship 不管 |

## 14. Observability(MVP)

- `/logs` Web UI 顯示 Workship server 的 console log tail(最近 N 行,server-sent events)
- 每 task 的 `task_events` table 記錄 state transitions + callback payloads
- 每 task 的 VM 本身 log 不自動收集(要看就 ssh 進 VM)
- 失敗 task 在 `/tasks` 以紅色 badge 標示

## 15. 升級 / 維護

- 走 git hook:Workship VM 建 bare `~/workship-deploy.git`;user `git push workship main` 觸發 `post-receive` hook(`git pull` + `npm install` + `systemctl --user restart workship`)
- DB migration:`server/migrations/` 目錄放 `NNN-description.sql`,啟動時自動跑未套用的

## 16. 開發 roadmap(切片)

| Phase | 範圍 |
|---|---|
| **0.1 骨架** | Node + Express + SQLite + 一個 Dashboard 頁;能啟動、連 DB、serve HTML |
| **0.2 Task CRUD** | /tasks、/tasks/new、/tasks/:id 頁面 + DB schema |
| **0.3 Role + Asset UI** | /roles、/assets 頁面 + DB schema |
| **0.4 Dispatcher loop** | 狀態轉移邏輯、`setInterval` tick、PVE ssh wrapper |
| **0.5 VM bootstrap** | `scripts/worker-bootstrap.sh`、PVE template 做法文件 |
| **0.6 Git proxy** | 獨立 git transport service + `git-http-backend` + TASK_TOKEN auth;branch-level ACL 檢核(目前靠 pre-receive hook);`/repos` UI 仍負責 initial clone/fetch(手動 PAT) |
| **0.7 NFS** | `nfs-kernel-server` setup、Asset sync hooks |
| **0.8 TASK_TOKEN + callback** | Token 生成 / 撤銷、`/api/tasks/:id` payload 組裝、complete / fail / heartbeat endpoint |
| **0.85 Publish flow + PAT cache** | In-memory PAT cache(§10.1)、`/tasks/:id/publish` endpoint(push + draft PR)、publish-failed recovery、reject 可選 PAT 流程 |
| **0.9 End-to-end demo** | 一個玩具 task 跑完全流程:create → dispatch → worker → Workship Git Repo push → waiting-to-publish → user 上傳 PAT → publish → GitHub 真 PR → mark done → VM 銷毀 |
| **1.0 穩定** | Error handling 完整、log、可升級 |

## 17. 非 MVP / 未來

- 使用者認證(OAuth / API key)
- 多 host compute
- GitHub App(細粒度 per-task token)
- Webhook 接收(用 GitHub PR 事件自動偵測 merge,省掉 user 手動按 Mark Done)
- AutoRetry on transient failure
- Cross-task dependency(先做 A,A merge 完自動派 B)
- 手機友善 UI
- 開源發佈 + multi-tenant

---

## 18. 即時聊天 UI / LLM provider 抽象(附加功能,目前隱藏)

MVP 之外的輕量功能 — 用來跟 LLM 對話、試 prompt、問問題,**不**派 task、不起 CT、不佔 credential slot。跟既有 task pipeline 平行,關掉此功能(settings 留白)時整個 dispatcher 流程不受影響。

目前產品焦點回到 **worker / pipeline / planner / review**。Chat UI 與 Browser Main Agent runtime 保留實作與路由相容性,但不再從 sidebar、dashboard 或 setup first-run flow 顯示入口。

### 18.1 範圍

- `server/llm/` 模組:統一 `chat({provider, model, messages, signal})` 介面,回傳 async iterable of 字串 deltas。每個 provider 一個 adapter:
  - `anthropic.js` — Messages API(`/v1/messages` + `content_block_delta` SSE)
  - `openai_compat.js` — Chat Completions(`/v1/chat/completions` + `choices[0].delta.content` SSE);覆蓋官方 OpenAI、LM Studio、llama.cpp server、vLLM 等
  - `ollama.js` — `/api/chat` NDJSON
- `GET /chat` + `POST /chat/stream`(`server/routes/chat.js`);stream 是 `text/event-stream` pass-through,前端用 `fetch + response.body.getReader()` 解析。
- `server/views/chat/index.ejs` 單頁 UI;對話歷史只存在瀏覽器記憶體,重整即清空(MVP 不持久化)。
- `settings` 表新增 `llm_default_provider` + 每個 provider 的 `*_base_url` / `*_api_key` / `*_model`(migration `012-chat-settings.sql`);API key 欄位 UI 渲染為 `type="password"`。

### 18.2 為何不走 dispatcher

派 task → clone CT → stage-2 bootstrap → `claude` CLI 適用於「要動 code、要跨檔案推理、要 push branch」的工作。單純對話的成本比收益大得多(等 CT + 佔 credential slot + 寫 Workship Git Repo 分支)。這個 chat 入口直接在 Workship Express server 呼叫遠端 HTTP provider,由 browser UI session auth 保護。

### 18.3 新增 provider

加檔 `server/llm/<id>.js`,export `async function* chat({baseUrl, apiKey, model, messages, signal})`,在 `server/llm/index.js` 的 `PROVIDERS` registry 註冊一筆(settings key 名 + label + `requiresKey`)。settings migration 加對應 key。前端不用動。

### 18.4 Trade-off / 已知限制

- **API key 以明文存 SQLite**:與既有 `admin_token` 同級別信任,目前接受。若將來要加密,整批做比零碎改好。
- **Login rate limit**:browser password login 與 second-factor login 目前採單程序 in-memory 失敗計數與短期 lockout,重啟後歸零；未做 distributed rate limit。TOTP 需要 Workship VM 時間同步(NTP/systemd-timesyncd)。`/chat/stream` 由 UI session auth 保護,但 public Internet exposure 仍需 HTTPS 與額外 perimeter hardening。
- **長回應**:server 是 pass-through 不 buffer,OK;但前端每次送完整 messages 陣列,長對話會重複送 token。MVP 接受。
- **Ollama 經 SSH reverse tunnel**:Mac 睡眠會斷,`routes/chat.js` catch 會把 `connect ECONNREFUSED` 丟回 UI SSE error event。
- **anthropic-version pin**:`2023-06-01` 寫死在 adapter,**不**靠 settings(避免使用者亂填)。
- **無 abort UI**:目前要停只能關頁面;`AbortController` 已接好 `req.on('close')`,未來加按鈕只要前端 fetch abort,後端不動。

---

**End of MVP SPEC。**

實作對照:PR 第一把改動 → `docs/SPEC.md` 同步更新,不留漂移。
