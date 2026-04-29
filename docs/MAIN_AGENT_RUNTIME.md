# Main Agent Runtime Contract

這份文件是 browser-controlled Main Agent runtime 的 canonical contract。
它只定義產品與技術邊界，**不**實作 runtime 行為，也**不**改動現有
`live_agent_sessions` / PTY / credential checkout 行為。

## 1. 問題定義

目前 Workship 已有：

- browser-first setup
- credential enrollment
- worker task runtime
- reviewer / publish / merge gate

本文件把 open-source onboarding 的第一個 UX 門檻固定成「打開瀏覽器就能開始」：
先完成 `/setup`，再透過 browser credential enrollment 補齊 credentials，最後進入
`/main-agent`。如果使用者要從本機 Codex / Claude Code / OpenCode session 操作 Workship,
則必須安裝 Workship operator skills；這不是 browser-first onboarding 的阻擋項。

本文件的目標是把 **browser-controlled Main Agent** 定義成主要 onboarding
方向：使用者先在瀏覽器中打開 Main Agent，Workship 再在後端啟動一個
session-scoped container，替該 session 提供 operator helper bundle、窄化
憑證與受限的 Workship operator token。

## 2. 使用者旅程

1. 使用者完成第一次登入與 `/setup`。
2. Workship 顯示 credential readiness 與 runtime readiness。
3. 使用者按下 `Open Main Agent`，或在 setup / dashboard / list 頁面點擊對應的
   next action link。
4. Workship 找到可用 credential slot，建立 Main Agent session，並派發短期
   operator token。
5. `server/main_agent_runtime.js` 依 runtime capabilities 啟動 ephemeral
   container。
6. Main Agent 在瀏覽器中打開 terminal / console，開始讀 repo、寫 plan、
   產出 patch、檢查 status。
7. 若要 publish / merge，仍由 UI 明確確認；Main Agent 不能直接跳過 gate。
8. session stop / timeout / discard 時，token 失效、credential slot 回收、
   container 銷毀。

### 2.1 First-run path

The canonical first-run path is:

1. Start Workship.
2. Log in and create the first admin user if needed.
3. Open `/setup`.
4. Confirm runtime / Docker trust readiness.
5. Enroll Codex / Claude credentials through browser credential enrollment.
6. Open `/main-agent` or `/main-agent/new`.
7. Use the browser terminal / operator session; publish / merge remain explicit UI-confirmed gates.

## 3. 角色邊界

| 角色 | 目的 | 可做的事 | 不可做的事 |
|---|---|---|---|
| Browser Main Agent | 由瀏覽器驅動的 operator session | 讀 repo、查狀態、透過受限 API 做 operator 動作、操作工作區 | 直接持有長期 admin token、直接拿 GitHub PAT、繞過 publish / merge gate |
| Worker task | 單一 task 的實作執行器 | 依 task token 寫 code、commit、push Workship Git Repo、回報完成 | 充當長期 operator、讀取 Main Agent token |
| Reviewer agent | fresh-context 審查者 | 檢查 diff、找 findings、給 review 結果 | 共用 operator token、自己做 publish / merge |
| Credential enrollment | 登入憑證匯入流程 | 完成 provider auth file 匯入到 credential pool | 變成 Main Agent runtime、讀 repo / pipeline 狀態 |
| Chat agent mode | 一般對話頁 | 純 chat、輕量協作 | 取得 task token、operator token、pipeline control 權限 |
| Existing PVE live agent | 舊的長-lived interactive session | 保留現有互動 session / PTY 行為 | 代表 browser Main Agent 的 product name |

Main Agent 與 existing live agent 的關係是「可重用實作，不可混淆產品語意」。
產品面要把 browser-facing abstraction 命名為 **Main Agent**；底層可逐步沿用
live-agent 的 PTY / session / cleanup 基礎設施。

## 4. 推薦方案

### 4.1 Runtime module

推薦新增 `server/main_agent_runtime.js`，用途如下：

- 主控 browser Main Agent lifecycle。
- 管理 token scope 與 revoke 時機。
- 決定 runtime launch policy。
- 作為 UI / route / dispatcher 的唯一上層入口。

它可以內部包住或逐步抽換 `server/live_agent_runtime.js`，但 follow-up 不能把
Main Agent 的產品語意直接塞進既有 live agent 名稱，避免未來 `/live-agents`
與 browser Main Agent 混淆。

### 4.2 Facade

**推薦**新增：

```js
runtime.spawnMainAgent(spec)
```

而不是把 Main Agent 需求硬塞進 `spawnLiveAgent(spec)`。

理由：

- 產品名稱與底層 legacy 名稱分開。
- capability gating 比較清楚。
- 可以保留舊 live-agent UI / session 行為。
- Docker 可以先支援 Main Agent，而不影響 PVE 既有 live-agent 語意。

`spawnLiveAgent(spec)` 之後可保留給 legacy live-agent 入口或相容層，但不應作為
Main Agent 的主要 contract。

### 4.3 Session table

有兩種方案：

1. extend `live_agent_sessions` with `session_kind`
2. create a new `main_agent_sessions` table

**推薦方案：extend `live_agent_sessions` with `session_kind`。**

原因：

- 最少 schema 變更。
- 可以沿用 PTY / stop / discard / audit 的既有路徑。
- 讓 live agent、Main Agent、未來其他 interactive session 在同一個 lifecycle
  framework 內可區分。
- 不會在初期把 credential checkout、cleanup、route wiring 拆成兩套。

建議的 `session_kind` 值：

- `live`
- `main-agent`

若未來 schema 差異擴大到 token audit、helper bundle、policy matrix 完全不同，
再評估獨立 `main_agent_sessions` table。

### 4.4 Capability flags

**推薦新增** `supportsMainAgent`，不要拿 `supportsLiveAgent` 直接代表 Main Agent。

原因：

- `supportsLiveAgent` 已經承載既有 live agent 語意。
- `supportsMainAgent` 可以讓 UI 明確判斷 browser operator session 是否可用。
- Docker 可以回報 `supportsMainAgent=true`，同時保持 `supportsLiveAgent=false`，
  不會污染 PVE 的既有 live-agent semantics。
- PVE 也可以回報 `supportsMainAgent=true`，但必須使用 Main Agent 專用
  spawn contract，確保 tmux session name、operator env、credential projection
  都與 browser PTY route 對齊。

### 4.5 Container model

**推薦 container model：ephemeral per-session container。**

理由：

- 每個 Main Agent session 都有清楚的生命週期。
- stop / timeout / revoke 可以直接銷毀 container。
- 比 long-running Compose service 更容易限制 token scope 與 side effect。
- 比 service 型容器更容易把審計事件和 session 一一對齊。

Main Agent container 的邊界：

- 不 mount host home。
- 不 mount Docker socket。
- 不 mount Workship DB。
- 不注入 GitHub credentials 或 GitHub PAT。

Main Agent 可以收到的只有：

- `WORKSHIP_URL`
- `WORKSHIP_MAIN_AGENT_ID`
- `WORKSHIP_OPERATOR_TOKEN`
- `authFiles` projected file set
- `helperBundle: 'workship-operator'`
- session-specific working directory / repo checkout

Claude backend 的 Main Agent runtime prep 必須和 worker backend 對齊：

- checkout 同一個 `credential_slots` pool。
- project `/home/worker/.claude/.credentials.json`。
- project worker 使用的 `/home/worker/.claude/settings.json`。
- project session-local `/home/worker/.claude.json`，避免 ephemeral interactive
  session 落入 Claude Code first-run onboarding/theme prompt。
- 啟動 `claude --dangerously-skip-permissions --effort <setting>`。
- **不得**注入預設 user prompt。
- **不得**附加 `main-role.md`、`planner-role.md` 或其他 role prompt。

## 5. Proposed API shape

`spawnMainAgent(spec)` 的建議 spec 如下：

```js
{
  id: string,
  userId: string,
  backend: 'codex' | 'claude' | string,
  mode: 'operator',
  env: {
    WORKSHIP_URL: string,
    WORKSHIP_MAIN_AGENT_ID: string,
    WORKSHIP_OPERATOR_TOKEN?: string
  },
  authFiles: Array<{ path, content, mode }>,
  helperBundle: 'workship-operator',
  sessionName: string
}
```

補充約束：

- `mode` 在 MVP 固定為 `operator`。
- `WORKSHIP_OPERATOR_TOKEN` 只允許短期 session token。
- `authFiles` 是 projection，不是把 host home 原封不動掛進容器。
- `sessionName` 只用於 terminal / tmux / audit display。
- `id` 應對應 session row id。

## 6. Token / auth model

### 6.1 Recommended token model

**推薦 token model：短生命週期、DB-tracked、可 revoke 的 operator token。**

特性：

- 每個 Main Agent session 一把 token。
- token 在 DB 中以 hash 或其他不可逆形式保存。
- token 只能存活到該 session 結束或被 revoke。
- token 不能直接等於長期 `admin_token`。
- token 不能授權 GitHub PAT 存取。

MVP 允許的權限：

- 查詢自身 session 狀態
- 回報 session 事件
- 透過受限 helper 讀寫 session 相關工作區
- 取得明確允許的 operator API 結果

MVP 暫時保留 UI confirmation 的危險操作：

- publish
- merge
- 任何改變 GitHub repository state 的行為
- 任何會跨 session 擴權的動作

目前 `/api/operator/*` 已提供最小可用面：

- `GET /api/operator/session`
- `GET /api/operator/capabilities`
- `POST /api/operator/session/events`
- `POST /api/operator/publish` 與 `POST /api/operator/merge` 的明確 403 拒絕

### 6.2 Revoke behavior

token 必須在以下情況 revoke：

- session stop
- session discard
- session timeout
- runtime spawn failure after token mint

若 token expired / revoked，helper commands 應回傳清楚的 auth error，
不要只丟原始 stack trace。

### 6.3 Prompt injection mitigation

Main Agent 會讀 repo docs、plan、worker output，prompt injection 風險是真實存在的。
初始 mitigations：

- narrow token scope
- no default user prompt or role prompt injection at runtime start
- confirmation gates for publish / merge
- audit events for operator actions
- separate worker task token plane from Main Agent token plane

## 7. Invalid / missing behavior

### 7.1 No credential slot available

Main Agent start fails before container launch with an actionable UI error，例如：

- selected backend has no free credential slot
- ask user to free a slot or switch backend

### 7.2 Runtime lacks Main Agent support

UI must show the action as disabled with a reason such as：

- selected runtime does not support Main Agent sessions

### 7.3 Token expired / revoked

helper commands fail with a clear authentication error, not a generic crash。

### 7.4 Docker daemon / network / image unavailable

runtime returns a setup / environment error with remediation context。
UI must not surface only raw stack traces。

## 8. Wave 1-3 implementation breakdown

### Wave 1: contract and session model

- add `server/main_agent_runtime.js`
- define `runtime.spawnMainAgent(spec)`
- add `supportsMainAgent`
- extend `live_agent_sessions` with `session_kind`
- define DB-tracked short-lived operator token semantics
- keep legacy live agent behavior intact

### Wave 2: Docker Main Agent runtime

- implement ephemeral per-session container launch
- project `authFiles` and `workship-operator` helper bundle
- pass `WORKSHIP_URL`, `WORKSHIP_MAIN_AGENT_ID`, `WORKSHIP_OPERATOR_TOKEN`
- ensure stop / timeout revoke token and destroy container
- surface Docker daemon / image / network setup errors clearly

### Wave 3: browser UX and onboarding integration

- rename or alias `/live-agents` UI toward browser-facing `Main Agent`
- add `Open Main Agent` entry point to setup / readiness flows
- keep local operator skill installation documented for users who operate
  Workship from local Codex / Claude Code / OpenCode sessions
- preserve publish / merge UI confirmation gates
- add regression checks for docs / contract references

## 9. MVP acceptance

MVP is acceptable when all of these hold：

- user can open a browser Main Agent session without first installing local
  operator skills
- session launches as an ephemeral per-session container
- session gets a short-lived operator token
- token is revoked on stop / discard / timeout
- no GitHub PAT is injected into the container
- no host home / Docker socket / Workship DB mount is required
- unsupported runtime and missing credential slot errors are actionable
- publish / merge remain UI-confirmed

## 10. Non-goals

- Do not change worker task state machines.
- Do not turn chat agent mode into Main Agent.
- Do not make Main Agent a long-running Compose service.
- Do not persist `admin_token` inside the container image or HTML.
- Do not give Main Agent GitHub PAT access.
- Do not remove existing live agent behavior in this task.
- Do not require local skill installation as the primary path.

## 11. Relation to current code

Current code still has `server/live_agent_runtime.js`,
`server/routes/live_agents.js`,
`server/worker_runtimes/index.js`, and runtime capability checks centered on
`supportsLiveAgent`.

This contract does not change production behavior by itself. It only defines the
shape that follow-up tasks should implement.

## 12. UX-CORE-4 implementation status

The scoped operator token plane is now landed in backend code:

- `server/operator_tokens.js` handles mint / hash / verify / revoke / event recording.
- `server/routes/operator_api.js` exposes the narrow operator bearer-token API.
- `server/live_agent_runtime.js` mints and revokes tokens across start / stop / delete / recovery paths.
- `live_agent_sessions` stores the hash, expiry, and revoke timestamp only.

Blocked from operator token authority:

- publish
- merge
- GitHub PAT access
- task token access
- task / pipeline / Git Repo mutation

The runtime MVP slice is now landed in backend code:

- `server/worker_runtimes/index.js` exports `spawnMainAgent(spec)` and `supportsMainAgent(id?)`.
- `server/worker_runtimes/docker.js` can launch ephemeral Main Agent containers.
- `server/worker_runtimes/pve.js` can launch Main Agent sessions through the PVE worker template path.
- `server/main_agent_runtime.js` provides the session wrapper on top of `live_agent_runtime`.
- `live_agent_sessions.session_kind` separates legacy live sessions from main-agent sessions.

## 13. UX-CORE-3 implementation status

The browser console slice is now landed:

- `/main-agent` provides the browser-first session list, create form, and detail page.
- `/main-agent/new` surfaces runtime/backend readiness and disables creation when Main Agent is unavailable.
- PTY attachment for Main Agent detail reuses the existing live-agent ticket and websocket path.
- `/live-agents` remains available as the legacy interactive-session route.
- Scoped operator actions remain deferred to UX-CORE-4.
