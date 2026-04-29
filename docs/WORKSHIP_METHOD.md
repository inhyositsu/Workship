# Workship Method

> 目的:定義 Workship 對「如何正確使用 AI 做軟體交付」的操作模型。這份文件不是 prompt 技巧集合,而是角色分工、交付契約、審查 gate 與執行系統的共同規範。

## 1. 核心觀點

AI coding 的問題不只是「讓 agent 會寫 code」。真正困難的是讓 AI work 可以被規劃、派工、審查、修正、發布、合併、追蹤與接手。

Workship Method 的核心是:

> 把 AI coding prompts 轉成可強制執行的 software delivery workflow。

Prompt 是 recipe。Workship Method 是角色分工、狀態機、artifact contract、credential boundary、review gate 與 pipeline bookkeeping 的集合。

## 2. 角色

### Human Owner

Human Owner 負責產品方向、風險承擔與最後決策。

責任:

- 決定要做什麼。
- 決定不確定需求。
- 決定是否接受 Low findings 或殘餘風險。
- 決定是否 publish / merge,除非已明確授權 autonomous pipeline。

禁止事項:

- 不應把未定義清楚的產品決策丟給 Worker 自行發明。
- 不應要求 Worker 持有 GitHub credential 或直接 merge protected branch。

### Main / Pipeline Operator

Main 是 pipeline operator,不是第二個實作者。它負責把 Human Owner 的目標轉成 pipeline tasks / waves,並推進 Workship 狀態機。

責任:

- 維護 Workship Project / Pipeline API state。
- 選 wave。
- 撰寫或整理 PLAN。
- dispatch Workship worker tasks。
- poll status。
- 根據 current findings 決定 revise / publishable。
- 做 publish 前整合檢查。
- publish / merge / mark-done / Workship Git Repo materialization。
- 記錄 events、blocked reasons、next actions。

禁止事項:

- 不在 0 Medium+ findings 時自行做第二層品質 review 並送 revise。
- 不把產品 repo 當 active pipeline tracker。
- 不靠對話記憶維持 pipeline。
- 不在沒有更新 Workship pipeline state 的情況下繼續推進。

### Planner

Planner 負責把需求變成可執行 PLAN。Planner 不應修改 branch,也不應交付 code。

責任:

- 固定 context、scope、allowed / forbidden files。
- 寫出客觀 acceptance commands。
- 對跨 repo / API / integration 工作定義合約。
- 列出 risks 與 blocking questions。

禁止事項:

- 不 push branch。
- 不把未確認的產品決策藏在 implementation details。
- 不派出模糊、無法驗收的 task。

### Worker

Worker 負責根據 PLAN 實作。Worker 的權限應被限制在 Workship worker runtime 與 Workship Git Repo。

責任:

- 只改 PLAN 允許的範圍。
- 執行 acceptance commands 或記錄無法執行的原因。
- commit changes。
- push feature branch 回 Workship Git Repo。
- 產生 summary / delivery artifacts。

禁止事項:

- 不直接 push GitHub。
- 不持有 GitHub credential。
- 不自行擴大 scope。
- 不把 reviewer role 混進實作。

### Reviewer

Reviewer 是 fresh-context review role。Reviewer 不是安全 sandbox,而是品質隔離。

責任:

- 只審查 Worker 產出。
- 產生 structured findings。
- 區分 Critical / High / Medium / Low。
- 寫 reviewer transcript。

禁止事項:

- 不修改 repo。
- 不修 code。
- 不把歷史 findings 當 current findings。
- 不替 Worker 或 Human Owner 做 publish 決策。

### Publisher

Publisher 負責把 Workship Git Repo 上的 feature branch 發布到 GitHub,並在 merge 後回報 Workship。

責任:

- fetch worker branch。
- 做 dry-run merge / integration check。
- 建 PR。
- merge 後確認 PR state 是 `MERGED`。
- 取得 merge commit / merged timestamp。
- sync Workship Git Repo default branch。
- mark-done with materialization metadata。

禁止事項:

- 不在 PR 未真正 merged 時 mark-done。
- 不省略 dependent task 需要的 merge commit metadata。

## 3. 交付契約

### PLAN Contract

PLAN 必須足以讓 Worker 在不補問、不猜主要 API shape 的情況下執行。

至少包含:

- `## Context`
- task objective
- allowed scope
- forbidden scope
- implementation steps
- `## API Contract` 或 `## Integration Contract`。當任務涉及跨 repo / public API / event flow 時必填。
- acceptance commands
- risks
- `## Blocking Questions`

### Worker Delivery Contract

Worker 完成時必須留下可審查資料:

- feature branch
- commits
- summary
- changed files / diff
- acceptance result
- failure reason,若無法完成

Workship server 不能只信 Worker 宣稱 pushed;必須驗證 Workship Git Repo branch 存在且相對 base 有 commit。

### Reviewer Contract

Reviewer 必須輸出:

- reviewer transcript
- structured findings JSON
- severity
- repo / path / line,若可定位
- body

Reviewer 若失敗、弄髒 repo、或沒有寫 findings,Workship 應進入 failure hold,保留 worker runtime 供診斷。

### Pipeline State Contract

每個改變 pipeline 狀態的行為都要寫進 Workship Project / Pipeline API:

- pipeline task status
- task event
- Workship task id
- feature branch
- PR URL
- merge commit / merged_at
- findings summary
- next action

## 4. Gate

### Dispatch Gate

Dispatch 前必須確認:

- PLAN 完整。
- resources 包含目標 repo 與 acceptance commands 需要的 sibling repos / assets。
- Workship Git Repo 已同步 default branch。
- control plane / git data plane 可用。
- 必要 dependency 用 Workship `depends_on` 表達。

### Review Gate

Review gate 只根據 current findings:

- Critical / High / Medium > 0: revise-needed。
- Critical / High / Medium = 0: publishable。
- Low findings:記錄風險,不阻擋。

### Publish Gate

Publish 前只做整合檢查:

- branch metadata
- commit scope
- changed files integration risk
- dry-run merge
- PR metadata

Main 不在這個 gate 裡重新審 code 品質。

### Merge / Materialization Gate

Merge 後必須:

- 確認 PR state 是 `MERGED`。
- 取得 merge commit。
- 確認 default branch 包含 merge commit。
- sync Workship Git Repo。
- mark-done payload 包含 `merge_commit` / `merged_at`。

### Repair Gate

Repair 只用於 Workship infra/runtime 中斷,不是品質修正:

- Worker marker repair:worker CT 已寫完成 marker,但 reviewer / push / complete
  pipeline 中斷。
- Bootstrap pre-agent repair:task 在 agent 開始前因 bootstrap / Git Repo /
  runtime infra failure 進 `failed`。

Main 可以在使用者要求或 pipeline 授權範圍內呼叫
`/api/admin/tasks/:id/repair-worker-marker`,但必須記錄原因、repair 類型、新
iteration,並回到 poll / review gate。有 reviewer findings、測試錯、scope
pollution、plan 錯誤或 branch 污染時,不得用 repair 掩蓋;應走 revise /
reject / fork。

## 5. Runtime 與 Credential 原則

Workship Method 要求執行環境支援以下邊界:

- Worker runtime 可以是 PVE LXC、Docker、Cloud VM 或其他 backend,但必須有隔離邊界。
- Worker 不持 GitHub credential。
- Worker git clone / push 只走 Workship Git Repo。
- GitHub publish / merge 在 operator-controlled path 進行。
- Agent backend credential pool 與 worker runtime 分離。
- GitHub PAT 不持久化到 Workship DB。

## 6. Anti-patterns

避免以下模式:

- One giant agent 同時 plan / implement / review / merge。
- Worker self-review 後直接 publish。
- Agent 直接拿 GitHub credential。
- Pipeline state 只存在聊天記憶。
- Active tracker 寫進產品 repo。
- 有 reviewer findings 但人工忽略不記錄。
- merge conflict 由 Main 偷偷手改,沒有回到 Worker revise loop。
- 把 repair 當成 revise,拿來處理 reviewer findings 或實作品質問題。
- `gh pr merge` exit 0 就直接 mark-done,不確認 PR state。
- dependent task 只看 parent `done`,不確認 merge commit materialized。

## 7. Workship 的產品責任

Workship 不是只提供 UI 或 container runner。它必須把 Method 變成可操作系統:

- Project / Pipeline API 保存 state。
- Task state machine 強制 lifecycle。
- Worker runtime 隔離執行。
- Agent backend 套用角色契約。
- Reviewer findings 成為 gate input。
- Revise / repair / fork / mark-done 有明確語意。
- Logs / transcript / iterations 可追蹤。
- UI 讓 Human Owner 可以 review、決策與接手。
