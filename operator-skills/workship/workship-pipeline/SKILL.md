---
name: workship-pipeline
description: 中性的 Workship pipeline 管理 skill。當使用者要求「繼續 pipeline」、「開始下一波」、「輪詢這波」、「自動 review/revise/publish/merge/mark-done」、「workship pipeline」等跨多個 Workship task 的持續流程時使用。這是 workship-dispatch 的延伸用法，不取代 workship-dispatch；AI 必須同時閱讀並理解 workship-dispatch，優先使用 Workship MCP tools，helper scripts 只作 fallback。
---

# Workship Pipeline

這是 `workship-dispatch` 的延伸流程，不是替代品。觸發本 skill 時，必須先讀 `workship-dispatch/SKILL.md`，並遵守它定義的 Workship MCP/API、resources、dependency、publish、revise、merge、mark-done 語意。本 skill 只負責「多個 task / 多波 wave」的狀態機與決策規則。

## 適用範圍

適用於任何 repo 的 Workship pipeline：派出一波 task、輪詢進度、檢查 review gate、送 revise、publish PR、merge PR、同步 mirror、mark-done，以及解鎖 dependent tasks。

本 skill 不綁定任何特定專案、repo 名稱、GitHub URL、branch 名稱、測試命令或進度 repo。這些資訊必須從目前 git repo、Workship Git Repo metadata、task status、專案自己的 helper scripts，或使用者明確指示推導。

## 必須搭配的 Skill

- 使用本 skill 時，永遠也要讀 `workship-dispatch`。
- `workship-dispatch` 負責 MCP tools、API endpoint fallback、task 狀態語意、dependency、revise/fork/publish/merge endpoint 細節，以及 bundled scripts。
- 本 skill 負責多 task / 多 wave 的 orchestration 決策。
- 若 `codex-interactive` worker 已完成交付但卡在 worker marker，使用 `references/codex-interactive-marker-contract.md` 的操作準則；不要靠 tmux transcript 推測完成。

## 優先使用的 Helper

如果專案自己提供 pipeline helper scripts，優先使用專案版本；否則使用 `workship-dispatch/scripts/` 內的通用版本：

- `workship-wave-start.sh`
- `workship-poll-wave.sh`
- `workship-task-gate.sh`
- `workship-revise-from-findings.sh`
- `workship-merge-task.sh`

常用環境變數覆寫：`WORKSHIP_ADMIN_API`、`WORKSHIP_REPO_NAME`、`MIRROR_URL`、`GITHUB_PUSH_URL`、`BRANCH`、`VERIFY_CMD`、`WORKSHIP_WAVE_FILE`。


## Workship Project / Pipeline API 是硬性前提

最高指導原則：session 可能隨時中斷，所以 pipeline 必須隨時留下完整、可接手的進度表。AI 不可以只靠對話記憶、臨時筆記、產品 repo tracker，或只看 worker task status 來維持 pipeline。

## Publish / Merge 授權 Gate（硬性）

每次開始 workship-pipeline 流程時，AI 必須立刻詢問使用者：

> 是否授權 AI 在本次 pipeline run 中自主 publish / merge？

詢問必須在 wave selection、dispatch、revise、publish、merge、mark-done 之前發生。使用者的回答只適用於本次 pipeline run / 本次 session；不得沿用舊 session、舊對話、舊 pipeline event 或 skill 記憶中的授權。若使用者沒有明確授權，預設為 **不授權自主 publish / merge**。

在尚未取得回答前，AI 只能做 read-only discovery：讀 Workship project / pipeline / task status、讀 local git status、整理候選 wave 與風險。不得 dispatch 新 task、不得 revise、不得 publish、不得 merge、不得 mark-done。若使用者不授權自主 publish / merge，AI 仍可在使用者明確指示下逐步 publish 或 merge 單一 task；但不得自動連續 publish / merge。

預設 source of truth 是 Workship 內建 Project / Pipeline Management API，而不是目標 repo 內的 markdown tracker，也不是獨立 progress git。啟動 pipeline 前，AI 必須確認 Workship API 可用，且目前工作範圍已存在於 Workship project / pipeline / pipeline_tasks 中；若還沒有，必須先請使用者提供範圍，或把使用者指定的 roadmap/task list 匯入 Workship pipeline。匯入完成前不得 dispatch、revise、publish、merge、mark-done 任何 task。

Workship Project / Pipeline 操作應優先使用 `workship-mcp-server` 的 pipeline tools。若 MCP 不可用，fallback 到 `/api/admin` endpoint，使用同一個 `WORKSHIP_ADMIN_TOKEN`。常用 endpoint：

- `GET /projects`
- `POST /projects`
- `GET /projects/:project/pipelines`
- `POST /projects/:project/pipelines`
- `GET /pipelines/:pipeline`
- `PATCH /pipelines/:pipeline`
- `DELETE /pipelines/:pipeline`
- `GET /pipelines/:pipeline/tasks?status=planned`
- `POST /pipelines/:pipeline/tasks`
- `POST /pipelines/:pipeline/tasks/import`
- `GET /pipelines/:pipeline/next-actions`
- `GET /pipeline-tasks/:task`
- `PATCH /pipeline-tasks/:task`
- `GET /pipeline-tasks/:task/events`
- `POST /pipeline-tasks/:task/events`
- `POST /pipeline-tasks/:task/link-workship-task`

`:project`、`:pipeline`、`:task` 可用 UUID 或 key；若 key 在多個父層下重複造成 409 ambiguity，改用建立時回傳的 UUID。

`DELETE /pipelines/:pipeline` 只用於清掉尚未派工、尚未 materialize 的 pipeline。允許刪除的 pipeline task status 目前限於 `planned`、`blocked`、`cancelled`，且所有 task 都不得有 `workship_task_id`、`feature_branch`、`pr_url`、`pr_number`、`merge_commit`、`merged_at`。成功時會 cascade 刪除 `pipeline_task_events`、`pipeline_task_attempts`、`pipeline_tasks`、`pipelines`。若 pipeline 已有派工、branch、PR、merge metadata，或任何 task status 不在允許清單，API 會回 `409 pipeline_not_empty_or_materialized` 並附 `blockers[]`；AI 必須停止刪除流程並回報 blockers，不得自行硬刪或繞過 DB。

Workship pipeline task 至少要記錄：

- 穩定 task key / 標題
- scope 與目標
- 狀態
- plan body、plan path 或 plan 摘要
- Workship task id（dispatch 後必填）
- feature branch（worker push 後必填）
- PR URL / PR number（publish 後必填）
- merge commit 與 merged_at（merge 後必填）
- dependencies / blocked reason
- revise iteration 與主要 findings / feedback 摘要
- acceptance commands / test 結果摘要
- 下一步行動

狀態名稱可依專案調整，但必須能清楚表達至少以下 lifecycle：`planned`、`dispatched`、`running`、`reviewing`、`revise-needed`、`revising`、`publishable`、`published`、`merged`、`done`、`blocked`、`failed`。

產品 repo 只保留程式碼、產品文件、API 合約與實作需要的文件；**不得**把 active pipeline tracker、Workship task list、status-only commit、review bookkeeping 或 wave state 放在目標 repo 裡。

這是硬性隔離規則，不只是整理偏好。把 active pipeline tracker 放在目標 repo 會讓 progress-only commits 推進 Workship Git Repo `main`，造成 worker branch 的 review base 持續移動；worker branch 可能因此看起來回退或修改 tracker 檔，產生假的 forbidden-file findings。

若某個舊 pipeline 尚未遷移、且使用者明確要求用舊 progress repo 接手，progress repo 只能當 migration source 或臨時 fallback。AI 應優先把 task list 匯入 Workship API，之後 active pipeline 狀態只寫 Workship API，不再要求使用者提供獨立 git 空間。

## Task 範圍判定

Pipeline 的輸入是 Workship pipeline 內的 `pipeline_tasks`。一旦 task 已建立或匯入 Workship pipeline，就代表 pipeline 的授權工作範圍；AI 必須以它作為 source of truth，自行制定每一輪 wave，並推進狀態允許的 tasks。

範圍來源依優先序判定：

1. Workship Project / Pipeline API 中既有的 pipeline_tasks。
2. 使用者明確指定要新增到 Workship pipeline 的目標，例如「完成所有 UI」、「這波做 shop flow」、「處理這 3 個 task id」。
3. 使用者指定的 roadmap / plan 文件；AI 必須先把候選項整理並匯入 Workship pipeline，才能開始 dispatch。若來源文件目前在目標 repo 內且屬於 pipeline/progress artifact，應視為 migration source，不要繼續在目標 repo 更新它。
4. Workship task dependencies 中已存在、且屬於同一目標的 tasks；AI 必須回填 / link 到 Workship pipeline task。
5. 舊 progress repo 或舊 tracker 檔只作為匯入來源；匯入後不再作為 active source of truth。
6. 若以上都沒有，AI 必須先向使用者確認 Workship project / pipeline key 與範圍；不得自行擴張成整個 repo 的所有 TODO。

AI 必須主動推進的 task：

- Workship pipeline_tasks 明列，狀態不是完成 / blocked / failed，且 dependency 已滿足的工作。
- Workship pipeline_tasks 明列的必要 foundation / unblocker，例如共用 API、drag/drop foundation、input capture 修正。
- Workship pipeline_tasks 明列的既有 Workship task 的 revise、publish、merge、mark-done、dependency materialization。
- 同一 wave 內能平行、write scope 不衝突、且 PLAN 可以清楚驗收的工作。

## Wave-first 規則（硬性）

Pipeline 的基本行動單位是 **wave**，不是單一 task。AI 每次接手、繼續、開始下一波、
或 active task 完成後，都必須先重新審視 Workship pipeline_tasks，選出「下一波 wave」的 task set
與 dependency graph，不能自動只拿第一個待排程 task 派出。

允許一個 wave 最後只包含單一 task，但必須是經過 wave selection 後的結果，且要在
Workship pipeline task event 記錄原因。合理原因包含：其他候選 task 被 dependency 阻塞、write scope
必然衝突、shared API 尚未定案需要先做 foundation、或 task 風險高到不適合平行。若沒有
這些原因，AI 應優先組成多 task wave，並平行 dispatch 能平行的 task。

若 Workship pipeline 內有「目前 active task」或「目前 active wave」metadata，它只代表上一輪的接手
錨點，不得把 pipeline 範圍縮成該單一 task。active task 完成後，AI 必須回到 pipeline task
總表選出下一個 wave；若 active wave 名稱只列出一個 task，也要主動判斷同一 milestone /
同一功能群是否有可一起規劃或派出的 sibling tasks。

每波至少要明確產出並記錄：

- wave key / 標題與選擇理由。
- 本波包含的 task keys。
- 哪些 task 可平行 dispatch，哪些 task 必須 `depends_on` 另一個 task。
- 若本波只派單一 task，必須記錄為什麼不能形成多 task wave。
- shared files / shared API 風險如何處理：先派 foundation task、在 PLAN 中固定 API shape、
  或刻意序列化避免 worker 衝突。

不應納入 pipeline 的 task：

- 不在 Workship pipeline_tasks 內的工作，除非先和使用者確認並寫入 Workship pipeline。
- 與目前使用者目標無直接關係的 repo cleanup、重構、工具優化或文件整理。
- 只是順手看到的 TODO、lint、風格修正。
- 需要產品決策、設計決策、架構方向尚未確定的工作。
- 會跨出使用者指定 repo / milestone / 功能集合的工作。
- 無法寫出符合 `references/planner-role.md` 的 PLAN 或客觀驗收條件的工作。

每一波開始前，AI 必須從 Workship pipeline_tasks 選出下一波 wave 的完整 task set，並用 event 記錄本波選擇理由，例如：「本波選 UI-5 shop/trade 相關 task，因為 UI-4 shop 已完成，且這些 task 共用 item slot / quantity foundation。」如果 pipeline 內的下一個 task 需要產品或架構決策，才停下詢問使用者；不得因為只是下一個 wave 就要求使用者重新確認工作範圍。自主 publish / merge 授權仍以本次 pipeline run 開始時的授權 gate 為準。

## Pipeline State 更新規則

任何會改變 pipeline 狀態的動作完成後，AI 必須立刻更新 Workship pipeline task 與 task events；不得等到整波結束才補。不要為了 status-only tracker 更新而改動目標 repo 或推進目標 repo 的 Workship Git Repo。

必須更新 Workship pipeline state 的事件：

- 建立或修改 PLAN：記錄 plan 檔案、scope、acceptance、dependencies。
- dispatch：記錄 Workship task id、status URL、ui URL、resources、depends_on，狀態改為 `dispatched` 或 `running`。
- poll 狀態變化：記錄 latest Workship status、iteration、blocked reason、下一步。
- review 完成：記錄 findings severity counts 與摘要；Medium+ 改為 `revise-needed`，0 Medium+ 改為 `publishable`。
- revise：記錄 feedback 摘要、iteration、新狀態 `revising`。
- repair：只在 Workship infra/runtime 中斷時使用；記錄 repair 類型、前次 failure reason、feedback 摘要、iteration、新狀態 `revising`，並新增 `repair-posted` event。
- publish：記錄 PR URL / number、feature branch，狀態改為 `published`。
- merge：記錄 merge method、merge commit、merged_at，狀態改為 `merged`。
- Git Repo sync / mark-done：記錄 Git Repo SHA、mark-done payload 摘要，狀態改為 `done`。
- failed / blocked / cancelled：記錄原因、下一步與是否需要使用者決策。

若 Workship pipeline API 更新失敗，AI 必須停止 pipeline 並回報；不得在無法寫入進度表的狀態下繼續 dispatch / revise / publish / merge。

目標 repo 內若已存在舊的 tracker / task list / workship plan artifacts，AI 不得繼續把它們當成 active source of truth。應先請使用者確認搬遷策略，將它們匯入 Workship pipeline；之後 active pipeline 狀態只更新 Workship API。

## Pipeline 流程

0. **Autonomy authorization gate**
   - 立刻詢問使用者是否授權 AI 在本次 pipeline run 中自主 publish / merge。
   - 必須把回答記錄到本次回報脈絡；若 pipeline task/event 可寫，記錄一筆 operator-note 或 wave-selected payload。
   - 未取得回答前，只能做 read-only discovery，不得 dispatch / revise / publish / merge / mark-done。
   - 沒有明確授權時，後續 publish / merge 必須逐步等待使用者明確指令。

1. **Wave start gate**
   - 確認本機 checkout 在目標 default branch。
   - 確認 worktree 乾淨。
   - pull origin default branch。
   - push default branch 到 Workship Git Repo。
   - 確認 origin / local / Workship Git Repo 三邊 SHA 一致。
   - 確認 Workship control plane 已啟用：`workship.service` active、Caddy/HTTPS active、`settings.workship_base_url` 是 CT 可連到的 HTTPS URL，例如 `https://workship.example.com:8443`。
   - 確認 Workship git data plane 已啟用：`workship-git-http.service` active、`:9418` 監聽、`settings.worker_git_base_url` 指向 `http://<WORKSHIP_HOST>:9418`。
   - 若 HTTPS control plane 或 git data plane 未啟用，不得開始新 wave；先部署/修正 Workship，不要讓 CT callback 到 `http://...:3000`，也不要讓 git 使用 Express `/git/*` fallback。
   - 有 `workship-wave-start.sh` 時優先使用它。
   - 這個 Git Repo sync 只針對目標 repo 的實際 base code。不要因為 Workship pipeline state / status-only bookkeeping 去推進目標 repo Workship Git Repo。

2. **Plan gate**
   - 所有要派給 Workship worker 的 PLAN，都必須使用 bundled Workship Planner role prompt：`references/planner-role.md`。
   - 每次編寫 PLAN 前，AI 必須先閱讀 `references/planner-role.md`，並依照該 prompt 的標準產出 PLAN。
   - PLAN 必須直接從 `## Context` 開始，不要加額外開場白或結語。
   - PLAN 至少要包含客觀驗收命令、可改範圍、禁止範圍、風險與 `## Blocking Questions`。
   - 跨 repo、跨子系統、public API、integration、生命週期、事件流、render/input 順序，或後續 task 會依賴的工作，必須在 `## API Contract` / `## Integration Contract` 先定清楚，不能讓 worker 自行發明主要 API shape。
   - 如果專案另外有更嚴格的 PLAN 規則，也必須一起遵守；但不得低於 `references/planner-role.md` 的標準。
   - 不要派出模糊、無法驗收的 task。

3. **Dispatch**
   - resources 與 `depends_on` 依照 `workship-dispatch` 規則處理。
   - acceptance commands 會用到的 repos / assets 都必須列入 resources。
   - 能平行的 task 就平行；只有真的相依才序列化。
   - 如果 task 依賴另一個 task，要使用 Workship 真正的 `depends_on`，不要只靠對話記憶。

4. **Poll**
   - 除非使用者指定其他頻率，預設每 60 秒輪詢一次。
   - 處理多個 task 時，使用本機機器可讀狀態檔，預設 `.workship-wave.json`。
   - 建議使用：`workship-poll-wave.sh --file .workship-wave.json --watch --interval 60`。
   - 除非使用者已在本次 pipeline run 授權 autonomous publish / merge，且明確使用 `--auto-merge`，否則不要自動 merge。

5. **Review gate**
   - 判斷依據是目前 `/status.findings`，不是舊 iteration log 裡的歷史 findings。
   - 只有 Critical / High / Medium findings 都是 0 時，才可以 publish。
   - Low findings 不阻擋 publish，但最後回報要列出。
   - Main Session 不做第二層 code review，不審 worker 產出本身的品質、不自行新增 blocking findings、不因為自己看 diff 後不滿意而送 revise。worker 產出品質由 Workship reviewer 的 current findings 決定。
   - 當 current Critical / High / Medium findings 都是 0 時，Main Session 的工作只能進入 publish 前的**整合檢查**：fetch worker branch、檢查 git branch / commit metadata、確認 changed files 是否可合併、跑 `git merge-tree` 或等價 dry-run merge、確認 PR / merge / mirror / mark-done materialization。這些檢查只處理 git merge、conflict、branch base、PR metadata、merge commit materialization、依賴解鎖等整合風險。
   - 如果 Main Session 在 0 Medium+ findings 時發現疑似產品品質、測試充分性、UI 行為、程式風格、scope 是否漂亮等問題，不得自行 revise；只能把疑慮記到 Workship pipeline task event 並回報使用者決策。只有使用者明確要求 revise，或 Workship current findings 出現 Medium / High / Critical，才能送 revise。
   - 如果 worker summary 沒有清楚回報 acceptance commands 或測試結果，但 Workship current findings 仍為 0，Main Session 不得自動 revise。只能在 publish 前整合檢查中記錄「acceptance summary incomplete」作為殘餘風險，並依使用者授權決定是否繼續 publish；若使用者已授權 autonomous publish/merge，則不得把這點升級成 blocker，除非 git/merge/PR/materialization 檢查失敗。

6. **Revise loop**
   - 只有目前 findings 有 Medium / High / Critical、使用者明確要求 revise，或 publish 前整合檢查發現 merge conflict / PR integration blocker 時，才產生 revise feedback。
   - merge conflict 是 pipeline 預期會持續處理的狀態，不是預設停止點。Main 不可親自解 conflict；必須提交 revise 請求送回 Worker 處理 conflict，並在 Workship pipeline task event 記錄 conflict 檔案、merge-tree / PR 檢查結果與 feedback 摘要。
   - feedback 內容確認足夠具體後，才送 `/revise`。
   - revise 必須保持同一個 branch 與原本 scope，不要擴大任務。
   - revise 後回到 poll / review gate。
   - `workship-revise-from-findings.sh <task-id>` 只產生 draft；加 `--post` 才會送出。

6.5. **Repair loop**
   - Repair 是 Workship infra/runtime 中斷恢復,不是品質修正。不得用 repair 處理 current findings、測試失敗、實作品質問題、scope pollution、plan 錯誤、branch 污染、publish / merge 決策。
   - Worker marker repair 可用於 `running` / `coding` / `reviewing` / `review-failed` 且 task 有 `vm_id`,CT 內已寫 `/tmp/workship-worker-done.json` status=`done` 與非空 `/tmp/workship-worker-delivery.md` 的情況。
   - Bootstrap pre-agent repair 可用於 `failed`、`vm_id=null`、`error` 包含 `bootstrap failed before agent start` 的情況。
   - repair 使用 `POST /api/admin/tasks/:id/repair-worker-marker`,body 可帶 `{feedback_md}`。
   - repair 成功後必須重新 GET Workship status,更新 pipeline task iteration / status,POST `repair-posted` event,然後回到 poll / review gate。
   - repair endpoint 回 409 時停止並回報使用者;不得自動改走 revise 或 reject。

7. **Publish / merge / materialize**
   - publish 前，先把 worker branch fetch 到 inspect branch。
   - 檢查實際 commit metadata，例如 `git log main..branch`，只用於確認 branch / base / merge 風險，不作為重新 review 品質的依據。
   - 檢查 changed files，只用於確認是否有 merge / conflict / forbidden target-repo integration 風險；不得在 current findings 為 0 時自行把 changed files 判成品質 blocker。
   - 跑 `git merge-tree --write-tree <default-branch> <inspect-branch>`，或等價的 dry-run merge。
   - 判斷舊 base branch 是否會回退 main 時，看實際 commit scope 與 merge 結果，不要只看 raw file state。
   - PR title 必須有資訊量，通常用 `[workship] {task title}`，除非專案另有規則。
   - merge 後確認 PR state 是 `MERGED`，並取得 merge commit 與 merged timestamp。
   - pull origin default branch，確認 merge commit 是 default branch ancestor。
   - push default branch 到 Workship Git Repo。
   - mark-done payload 必須包含 `prs[]`，每筆要有 `repo`、`merge_commit`、`merged_at`，dependent tasks 才能 materialize。
   - 建議使用：`workship-merge-task.sh <task-id> ["task title"]`。

8. **Dependency materialization**
   - dependent task 不是只看 parent task 狀態是不是 `done`。
   - parent 的 merge commit 必須存在於 Workship Git Repo target branch，而且 Workship 必須收到 mark-done metadata。
   - 如果 status 是 `waiting-dependencies`，只回報 blocked reasons；不要 revise、reject、重派，除非使用者要求。

9. **停止條件**
   這是一個預期 Main 會持續進行的 pipeline；Main 不應該因為單次 merge conflict 輕易停止。遇到 merge conflict / PR integration blocker 時，先依 Revise loop 送回 Worker 處理並繼續 poll。只有以下狀況才停止該 task 的自動流程並回報：
   - failed / rejected / cancelled / dependency-failed。若 failed 符合 bootstrap pre-agent repair 條件,可先依 Repair loop 做一次 repair 並記 event;若 repair endpoint 回 409 或同類 infra failure 重複,停止並回報。
   - Medium+ findings 但修正方向不明
   - 缺 feature branch 或 PR metadata
   - Worker 持續無法解決同一個 merge conflict，或 Main 從 merge-tree / PR / branch metadata 觀察到實務上無法解決的整合問題
   - PR 不能 merge 且無法用 revise 明確交給 Worker 修正
   - GitHub auth / network / Workship API 失敗
   - merge 後缺 merge commit
   - Workship current Medium+ findings 指出 acceptance results 不完整且修正方向不明
   - helper 要求 clean worktree，但目前 worktree 是 dirty

## 回報方式

回報要以 wave 為單位，不要貼 raw command transcript：

- 已完成的 tasks、PR、merge commits
- 哪些 tasks 送過 revise，以及原因
- 哪些 tasks 還在 running 或 blocked
- 有哪些 Low findings 被接受並帶過
- 需要同步確認時，列出目前 origin / local / Git Repo SHA

使用者要求暫停後，不要自行重新啟動 poller；必須等使用者明確說繼續。
