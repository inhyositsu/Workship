# Workship API Reference

## Lifecycle Commands

| 使用者說 | Main 做 |
|---|---|
| `workship 狀態 <task-id>` / `workship 看進度 <task-id>` | GET status,印 JSON + status + summary + prs |
| `workship 看 diff <task-id>` / `workship 看 diff <task-id> <repo>` | GET diff,輸出純文字 |
| `workship 看 tmux <task-id>` / `workship 看畫面 <task-id>` / `workship 看 worker <task-id>` | GET tmux,抓 worker 內 agent runtime 當前 pane + 200 行 scrollback |
| `workship reject <task-id>` | POST reject |
| `workship revise <task-id> <feedback>` / `workship 回饋 <task-id> <feedback>` | POST revise,同 branch 繼續改,iteration+1 |
| `workship fork <task-id>` / `workship 分支 <task-id>` | POST fork,基於父 task 的 feature_branch 開新 task |
| `workship repair <task-id>` / `workship 修復 <task-id>` | POST repair-worker-marker,僅限 Workship infra/runtime 中斷 |

## Revise / Fork

Revise 用在 reviewer finding 或使用者看完 PR 後要 worker 繼續改。同一個 task、同一個 feature_branch、同一個 GitHub PR;feedback 累積在 `task_revisions`。

Fork 用在基於已完成成果開新方向。它建立新 task、新 feature_branch,父 task 不動。父 task 必須已有 `task_prs[].feature_branch` push 到 Workship Git Repo。

Revise 可用狀態:`waiting-review` / `waiting-to-publish` / `publish-failed` / `done`。

## Repair

Repair 只用於 Workship infra/runtime 中斷,不是品質修正手段。Reviewer findings、
worker 實作錯誤、測試錯誤、scope pollution、plan 錯誤、branch 污染都不要用
repair;改用 revise / reject / fork。

Endpoint:

```bash
scripts/workship-admin-api POST /api/admin/tasks/<task-id>/repair-worker-marker \
  '{"feedback_md":"Repair after Workship infra fix; rerun normal worker/reviewer flow."}'
```

支援兩種 repair:

| 類型 | 條件 | 結果 |
|---|---|---|
| Worker marker repair | `status` 是 `running` / `coding` / `reviewing` / `review-failed`,有 `vm_id`,CT 裡 `/tmp/workship-worker-done.json` status=`done` 且 `/tmp/workship-worker-delivery.md` 非空 | push CT branch 回 Workship Git Repo,寫 repair revision,`iteration+1`,轉 `revising` |
| Bootstrap pre-agent repair | `status=failed`,`vm_id=null`,且 `error` 包含 `bootstrap failed before agent start` | 不進 CT;寫 recovery revision,清 error/output,`iteration+1`,轉 `revising` |

repair 成功後要重新 GET status 並繼續 poll。若 endpoint 回 409,停止並回報使用者,不要自動改走 revise。

## API Quick Reference

所有 endpoint 都需 `Authorization: Bearer $WORKSHIP_ADMIN_TOKEN`。

| Method | Path | 用途 |
|---|---|---|
| GET | `/api/admin/drafts/:id` | draft 原始資料 |
| POST | `/api/admin/drafts/:id/dispatch` | 派既存 draft |
| GET | `/api/admin/mirrors` | Git Repo 清單,含 `required_siblings` |
| GET | `/api/admin/mirrors/:name/required-siblings` | 單一 Git Repo 的 dep 宣告 |
| POST | `/api/admin/mirrors/:name/required-siblings` | 改 `required_siblings` 宣告 |
| POST | `/api/admin/tasks` | inline 一次性 task |
| GET | `/api/admin/tasks/:id/status` | 狀態 + summary + findings + prs |
| POST | `/api/admin/tasks/:id/reject` | 觸發 reject |
| GET | `/api/admin/tasks/:id/diff/:repo` | 純文字 diff |
| GET | `/api/admin/tasks/:id/tmux` | worker tmux 當前畫面 |
| POST | `/api/admin/tasks/:id/publish-done` | push + PR 完成後回報 |
| POST | `/api/admin/tasks/:id/mark-done` | PR merge 完成後回報 |
| POST | `/api/admin/tasks/:id/revise` | 附 feedback 重跑同一 task |
| POST | `/api/admin/tasks/:id/repair-worker-marker` | 修復 infra/runtime 中斷後重排同一 task |
| POST | `/api/admin/tasks/:id/fork` | 基於 feature branch 開新 task |

`status` 回傳的 `prs[]` 每筆含 `repo / feature_branch / commits / pr_url / pr_state / github_url / mirror_local_path / default_branch`。
