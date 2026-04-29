# Workship Agent Guide

這份文件給 AI coding agent 與協作者使用。它只描述公開、可攜的維護規則；不要在這裡放私人部署資訊、token、內部 host、個人路徑或接手流水帳。

## Communication

- 對話、設計說明與文件預設使用繁體中文。
- Commit message、code comments、identifier、API field name 使用英文。
- 回覆與文件應具體、可驗證，避免只寫高層口號。

## Project Overview

Workship 是本機 Agent CLI 的 delivery harness。使用者仍在 Codex、Claude Code 或 OpenCode 裡工作；Workship 提供隔離 worker、planner task、review gate、credential pool、Workship Git Repos、pipeline state，以及 publish / merge 前的檢查點。

主要執行路徑：

```text
local Agent CLI
  -> Workship MCP tools / operator skills
  -> Workship control plane
  -> Planner / Worker / Reviewer runtimes
```

常用入口：

- `README.md`：本機 Docker quick start 與基本使用流程。
- `docs/WORKSHIP_METHOD.md`：角色分工、交付契約與 gate。
- `docs/WORKSHIP_PIPELINE_MODEL.md`：Project / Pipeline domain model。
- `docs/API_ADMIN_PIPELINE.md`：pipeline admin API。
- `docs/RUNTIME_ADAPTERS.md`：worker runtime adapter contract。
- `docs/DEPLOYMENT.md`：部署與 runtime 注意事項。

## Repository Layout

- `server/`：Node/Express server、routes、DB、dispatcher、runtime facade。
- `server/migrations/`：SQLite migrations。新增 schema 只加新檔，不改舊 migration。
- `server/worker_runtimes/`：runtime facade adapters。
- `scripts/`：bootstrap、installer、health check、MCP server、operator helpers。
- `operator-skills/workship/`：本機 Agent CLI 使用的 Workship operator skills。
- `docker/` 與 `docker-compose.yml`：本機 Docker quick start runtime。
- `web/public/`：靜態 CSS/JS。
- `test/`：Node test runner 測試。
- `docs/`：公開設計與操作文件。

## Development Commands

```bash
npm test
npm run lint:style
npm run health
npm run local:up
npm start
npm run dev
```

Notes:

- `npm test` 會啟動本機測試 server；在受限 sandbox 中可能因不能 listen localhost 而失敗。這種情況要在允許本機 port 的環境重跑。
- `npm run health` 依賴目前本機 Workship / Docker / Git data plane 狀態；失敗不一定代表程式碼壞掉，先看 FAIL 項目。

## Security Boundaries

Workship 的核心安全邊界是 credential separation。

- Worker runtime 不應持有 GitHub credentials。
- Workship 不應把 GitHub PAT 持久化到 DB、repo 或 image。
- `/api/admin/*` 使用 admin bearer token。
- `/api/tasks/:id/*` 使用 per-task bearer token。
- Git data plane 使用 task token / git token auth。
- Browser UI route 必須經 UI session auth 與 CSRF 保護。
- Token planes 不可混用；不要把 UI cookie 當 admin/task/git auth。

不要提交：

- `data/*.db`
- `.env` 或真實 env override
- `.claude/`
- `.codex/`
- OAuth credential JSON
- private keys / PAT / API keys
- local handoff 或私人 runtime 資料

如果需要範例，使用 placeholder，例如 `workship.example.invalid`、`ExampleApp`、`workship@example.invalid`。

## Coding Rules

- 優先沿用既有 module pattern，不為小改動創造新抽象。
- 使用 `rg` / `rg --files` 搜尋。
- 手動修改檔案時使用 patch 型編輯，避免無關格式 churn。
- 不要改動與任務無關的檔案。
- 不要 revert 使用者或其他 agent 的變更，除非使用者明確要求。
- 新增註解時只解釋不明顯的意圖或約束。
- 保持 migration、runtime adapter、route auth、credential pool 的邊界清楚。

## Database And Migrations

- Schema 變更一定新增 `server/migrations/NNN-slug.sql`。
- 不修改既有 migration。
- migration 名稱要唯一，並能在空 DB 上順序套用。
- 新 table / column 若影響 API contract，要同步更新相關 docs 與 tests。

## API And Route Rules

- 新增 `/api/admin/*` route 時使用 admin bearer auth，並保持錯誤回應 JSON 化。
- 新增 `/api/tasks/:id/*` route 時確認只接受該 task 的 token。
- 新增 browser UI POST/PUT/PATCH/DELETE form 時包含 CSRF token。
- 不要把 GitHub I/O 放進 dispatcher；GitHub 操作必須在使用者明確觸發、具備當次 credential 的路徑上。
- Workship Git Repos 是 worker 的 staging source；worker 不直接碰 GitHub。

## Worker Runtime Rules

- Dispatcher / route handler 應透過 `server/worker_runtimes/index.js` facade 操作 runtime。
- 不要讓新 runtime adapter 繞過 task auth、admin auth 或 credential boundary。
- `exec()` 類 API 使用 argv array，不拼 shell string。
- runtime reference 要能在設定切換後仍正確 route 到原 backend。
- infra/runtime interruption 才走 repair；品質問題應走 revise / reject / fork。

## Pipeline Rules

- Pipeline state 的 source of truth 是 Workship Project / Pipeline API，不是聊天記憶或產品 repo tracker。
- 以 wave 為單位推進 pipeline，不要隨手只拿第一個 task。
- 每次狀態改變要記錄 pipeline task status 與 event。
- Review gate 只看 current findings：Critical / High / Medium 為 0 才 publishable。
- Low finding 不阻擋，但要記錄風險。
- Merge 後 mark-done 必須有 merge commit / merged_at，並確認 materialization。

## Frontend Rules

- Web UI 是設定與監控面板，不是主要對話入口。
- UI 應保持工作型、密度適中、可掃描。
- 新增互動表單要考慮 empty / loading / error / success 狀態。
- 不要把 UI POST 表單放在未受 CSRF 保護的 route。
- 儘量使用既有 EJS partial 與 CSS token / component class。

## Documentation Rules

改動影響公開行為時同步更新文件：

- Quick start / operator flow：`README.md`、`docs/LOCAL_OPERATOR_SKILLS.md`
- Runtime：`docs/RUNTIME_ADAPTERS.md`、`server/worker_runtimes/README.md`
- Pipeline/API：`docs/WORKSHIP_PIPELINE_MODEL.md`、`docs/API_ADMIN_PIPELINE.md`
- Security / method：`docs/WORKSHIP_METHOD.md`、`docs/SPEC.md`
- Deployment：`docs/DEPLOYMENT.md`

文件中使用公開 placeholder。不要加入個人 domain、private repo、真實 host、真實 token 或本機絕對路徑。

## Release Hygiene

準備乾淨發布版本時：

- 從 clean working tree 匯出，不要壓縮整個本機工作目錄。
- 不包含 `.git/` history，除非本來就要公開完整 history。
- 不包含 ignored runtime data。
- 先跑 `npm test` 與 `npm run lint:style`。
- 掃描 tracked files 是否仍有 private host、email、token、credential path 或私人 repo 名。
