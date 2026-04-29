# Workship Pipeline Model

> 目的:定義 Workship 如何把 AI coding 從單次 task 變成可接手、可審查、可自動推進的 delivery pipeline。這份文件描述 domain model 與操作規則;endpoint 細節見 [`API_ADMIN_PIPELINE.md`](API_ADMIN_PIPELINE.md)。

## 1. 核心定位

Workship pipeline 不是 product repo 裡的 markdown tracker,也不是對話記憶。它是 Workship DB / API 內的一等 domain model,負責保存:

- pipeline task list
- task scope / plan / acceptance
- Workship worker task attempt
- review / revise / publish / merge / mark-done 紀錄
- blocked reason 與 next action
- wave selection 與操作事件

產品 repo 只保留程式碼、產品文件、API 合約與實作需要的文件。Active pipeline tracker、status-only bookkeeping、wave state、review bookkeeping 不應寫進產品 repo,避免推進 Workship Git Repo `main` 後讓 worker branch base 漂移,造成假的 forbidden-file findings。

## 2. Domain Model

### Project

`project` 是一組 pipeline 的容器。通常對應一個產品或工作域,例如 `ExampleProject`。

重要欄位:

- `key`:穩定人類可讀識別碼。
- `name`:顯示名稱。
- `description`:專案說明。
- `metadata`:operator 可擴充的 JSON。

### Pipeline

`pipeline` 是一條可持續推進的 AI delivery stream。它不一定等於一個 repo,但通常有一個 `default_target_repo`。

重要欄位:

- `key`:專案內唯一的 pipeline key。
- `status`:建議使用 `active`、`paused`、`done`、`archived`。
- `default_target_repo`:task 未指定 repo 時的預設目標。
- `metadata`:可放目前 active wave、milestone、policy 等 operator state。

### Pipeline Task

`pipeline_task` 是 pipeline 的授權工作單位。Operator 只能主動推進 pipeline tasks 中明列的工作;不應把 repo 裡順手看到的 TODO 自行納入 pipeline。

重要欄位:

- `key` / `title`:穩定 task key 與標題。
- `status`:pipeline task lifecycle 狀態。
- `scope_md`:任務範圍與目標。
- `plan_md` / `plan_path`:PLAN 內容或來源。
- `target_repo`:目標 repo 名稱。
- `workship_task_id`:目前或最近一次對應的 Workship worker task。
- `feature_branch`:worker push 回 Workship Git Repo 的 branch。
- `pr_url` / `pr_number`:publish 後的 GitHub PR。
- `merge_commit` / `merged_at`:merge 後用於 dependency materialization。
- `dependencies`:pipeline task key 或 task id 清單。
- `acceptance`:客觀驗收命令或檢查項。
- `findings`:current review findings 摘要。
- `revise_iteration`:revise 次數。
- `next_action`:下一步。
- `blocking_reason`:blocked / failed 時的原因。
- `metadata`:wave、risk、operator 註記等擴充資料。

### Attempt

`pipeline_task_attempts` 記錄一個 pipeline task 對應過哪些 Workship worker task。Revise 通常沿用同一個 Workship task;重派或 repair 可能產生新的 attempt。這張表讓 operator 可以保留歷史,而不是只覆蓋 `workship_task_id`。

### Event

`pipeline_task_events` 是 pipeline 的可接手操作紀錄。任何會改變 pipeline 狀態的行為都應新增 event,例如:

- wave selected
- plan written
- dispatched
- status changed
- review gate passed / failed
- revise posted
- repair posted
- published
- merged
- mark-done materialized
- blocked / failed
- operator note

Event 的 `payload` 應放機器可讀 metadata,`body_md` 放人類可讀摘要。

## 3. Lifecycle

建議狀態集合:

| Status | 意義 |
|---|---|
| `planned` | 已在 pipeline 內,尚未 dispatch |
| `dispatched` | 已建立 Workship worker task |
| `running` | worker task 正在跑 |
| `reviewing` | 等待或執行 review gate |
| `revise-needed` | current Medium+ findings 或整合 blocker 需要 revise |
| `revising` | 已送 revise,等待 worker |
| `publishable` | current Critical / High / Medium findings 為 0,可進 publish 前整合檢查 |
| `published` | 已開 PR,等待 merge |
| `merged` | PR 已 merge,等待 Workship Git Repo sync / mark-done materialization |
| `done` | Workship task 已 mark-done,依賴可解鎖 |
| `blocked` | 等待外部決策或依賴 |
| `failed` | 不可自動恢復的失敗 |
| `cancelled` | 使用者取消 |

狀態名稱可依專案調整,但必須能表達以上語意。

## 4. Wave-first Rule

Pipeline 的基本行動單位是 wave,不是單一 task。每次接手、繼續、開始下一波,或 active task 完成後,operator 都必須重新檢視 pipeline tasks,選出下一波 task set 與 dependency graph。

每波至少要記錄:

- wave key / 標題。
- 選擇理由。
- 包含的 task keys。
- 哪些 task 可平行 dispatch。
- 哪些 task 必須使用 Workship `depends_on`。
- 若只有單一 task,為什麼不能形成多 task wave。
- shared files / shared API 風險如何處理。

合理的單 task wave 原因包含:

- 其他候選 task 被 dependency 阻塞。
- write scope 必然衝突。
- shared API 尚未定案,需要先做 foundation。
- task 風險高,不適合平行。

## 5. Plan Gate

所有要派給 Workship worker 的 PLAN 都必須可執行、可驗收、可審查。PLAN 應直接從 `## Context` 開始,至少包含:

- context
- goals
- allowed scope
- forbidden scope
- implementation steps
- acceptance commands
- risks
- blocking questions

跨 repo、跨子系統、public API、integration、生命週期、事件流、render/input 順序,或後續 task 會依賴的工作,必須先在 `## API Contract` 或 `## Integration Contract` 固定主要 shape,不能讓 worker 自行發明。

## 6. Review Gate

Review gate 只看目前 Workship status 的 current findings,不把舊 iteration log 裡的歷史 findings 當成 current blocker。

規則:

- Critical / High / Medium 都是 0,才可進 publish。
- Low 不阻擋 publish,但要記錄為 accepted risk。
- Main / Pipeline Operator 不做第二層品質 review。
- 0 Medium+ findings 時,operator 只能做 publish 前整合檢查。
- 若 operator 對產品品質、測試充分性、UI 行為、程式風格有疑慮,只能寫入 pipeline task event 並回報使用者;不得自行 revise。

Publish 前整合檢查只處理:

- worker branch / base branch metadata
- changed files 是否有整合風險
- dry-run merge / `git merge-tree`
- PR metadata
- merge commit materialization
- dependency unlock

## 7. Revise Loop

只有以下情況可以 revise:

- current Medium / High / Critical findings 存在。
- 使用者明確要求 revise。
- publish 前整合檢查發現 merge conflict 或 PR integration blocker。

Merge conflict 是 pipeline 預期要處理的狀態。Main 不應親自解 conflict,而是把 conflict 檔案、merge-tree 結果、PR 檢查結果寫成具體 feedback,送回 Worker revise。

Revise 必須保持同一 branch 與原 scope,不能藉 revise 擴張任務。

## 8. Repair Loop

Repair 是 Workship runtime / bootstrap 中斷的恢復手段,不是品質修正手段。
只有以下情況可以 repair:

- Worker marker repair:`POST /api/admin/tasks/:id/repair-worker-marker` 可接受
  `running` / `coding` / `reviewing` / `review-failed`,且 task 仍有 `vm_id`;
  CT 內 `/tmp/workship-worker-done.json` 存在且 status 為 `done`,並且
  `/tmp/workship-worker-delivery.md` 非空。這代表 worker 已完成,但 reviewer /
  push / complete pipeline 中斷。
- Bootstrap pre-agent repair:Workship task 已是 `failed`,沒有 `vm_id`,且
  `error` 包含 `bootstrap failed before agent start`。這代表 agent 尚未開始,
  失敗點在 Workship bootstrap / Git Repo / runtime infrastructure。

Repair 成功後,Main / Pipeline Operator 必須:

- 立刻重新讀 Workship `/status`,記錄新 `iteration`。
- PATCH pipeline task 為 `revising` 或 `running`。
- POST `repair-posted` event,包含 Workship task id、repair 類型、前次
  failure reason、feedback 摘要。
- 回到 poll / review gate。

不得用 repair 處理 current findings、測試失敗、實作品質問題、scope
pollution、plan 錯誤、branch 污染、publish / merge 決策。這些情況使用 revise、
reject、fork 或 publish retry。

## 9. Publish / Merge / Materialization

Publish 前:

- fetch worker branch 到 inspect branch。
- 檢查 commit metadata 與 changed files,只判斷整合風險。
- 執行 dry-run merge。
- 確認 PR title 有資訊量,通常是 `[workship] {task title}`。

Merge 後:

- 確認 PR state 是 `MERGED`。
- 取得 merge commit 與 merged timestamp。
- pull origin default branch。
- 確認 merge commit 是 default branch ancestor。
- push default branch 到 Workship Git Repo。
- 呼叫 Workship `mark-done`,payload 要包含每個 repo 的 `merge_commit` 與 `merged_at`。

Dependent task 不是只看 parent status 是否 `done`。Parent 的 merge commit 必須存在於 Workship Git Repo target branch,且 Workship 必須收到 mark-done metadata,dependent task 才能 materialize。

## 10. Pipeline Operator 停止條件

Pipeline 預期可長時間自動推進,但遇到以下狀況要停止該 task 自動流程並回報:

- Workship task `failed` / `rejected` / `cancelled` / `dependency-failed`。若
  failed 符合 bootstrap pre-agent repair 條件,可先依 Repair Loop 執行一次
  repair 並記錄 event;若 repair endpoint 回 409 或同類 infra failure 重複,
  停止並回報。
- Medium+ findings 存在,但修正方向不明。
- 缺 feature branch 或 PR metadata。
- Worker 持續無法解同一個 merge conflict。
- PR 不能 merge 且無法用 revise 明確交給 Worker 修正。
- GitHub auth / network / Workship API 失敗。
- merge 後缺 merge commit。
- Workship pipeline API 更新失敗。
- helper 要求 clean worktree,但目前 worktree dirty。
