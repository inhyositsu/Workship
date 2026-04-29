## Context

目前 Workship credential 機制把**一組** Claude OAuth credentials 當單例
serve 給所有 CT:

- `server/credentials.js`(90 行)讀 `~/.claude/.credentials.json`,provide `readRaw/updateIfNewer`
- `server/routes/api.js:347` — CT bootstrap 跑 `GET /api/tasks/:id/credentials`,一律回傳這份單例
- `server/dispatcher.js:31` `pullCredentials` — CT destroy 前撈 CT 內檔案,`updateIfNewer` 合併回本機單例
- `scripts/workship-claude-refresh.{service,timer}` — 每 4h 跑 `claude -p ping`,指望 CLI 自己 rotate

實測(2026-04-23 09:57Z → 17:30Z 這段)故障鏈:
- Anthropic OAuth **refreshToken 單次使用**。
- 併發 CT 拿同一份 credential → claude CLI 各自 rotate → 後來那個就拿到已被消耗的 refreshToken → 401 → 回報「請重新登入」。
- `expiresAt` 只是本機 hint,跟「會不會被 Anthropic 伺服器接受」沒直接關係(claude-lxc 實測 `expiresAt` 過期 31h 仍正常運作,因為 refreshToken 還在,CLI 會自己 rotate)。
- 真 root cause = **多 CT 共用同一個 refreshToken**。

## 目標

把單例 credential 換成 **per-CT 獨立配發的 credential pool**,每個 slot 一組獨立 OAuth session,同一時間至多一個 CT 持有,避免 refreshToken 競爭。

完成後 observable:
- DB 有 `credential_slots` 表,10 筆初始 slot(由使用者手動灌入真實 credentials 後才能用)。
- Task dispatch 時 atomic 從池子挑一 idle slot 標成 in-use,綁 `task_id`;沒 slot 時 task 在 `queued` 留住、下 tick 再試。
- CT bootstrap 呼叫 `GET /api/tasks/:id/credentials` 拿到的是**該 task 專屬 slot 的 credentials**,不是本機 `~/.claude/.credentials.json`。
- CT destroy 前 dispatcher pullback CT 裡最新 `.credentials.json` → 寫回對應 slot(不再合併到本機檔)→ 標回 idle。
- `scripts/workship-claude-refresh.{service,timer}` 刪除,systemd 不再跑那個 unit。
- Admin UI `/credentials` 頁列 10 個 slot:status / task_id / `expiresAt` / 上次 rotate 時戳;有「灌入新 credentials JSON」按鈕,壞掉的 slot 標 `dead`。

## 範圍 / 非範圍

**範圍**
1. Schema migration `010-credential-pool.sql`(見「要動的檔案」)
2. 新模組 `server/credential_pool.js`:`checkout / checkin / markDead / list / upsertSlot`
3. 改 `server/routes/api.js` 的 `GET/POST /api/tasks/:id/credentials` 改成走池子(依 task_id 查已 checkout 的 slot)
4. 改 `server/dispatcher.js` `_processQueueImpl`:atomic `checkout` 成功才 spawn,失敗(無 idle slot)就放回 queued
5. 改 `server/dispatcher.js` `cleanupVMs` 內 `pullCredentials`:撈 CT 檔 → 寫回 slot → `checkin`
6. 刪 `server/credentials.js`(或僅保留純 JSON validator helper),以及 systemd unit 檔
7. 新 admin routes + 新 UI 頁 `/credentials`(EJS + 表單上傳 credentials JSON)

**非範圍**
- Credential 池**初始灌入**這件事,使用者自己登 10 次,複製 JSON 貼進 UI 表單或 POST admin API — 程式不做 OAuth 自動化。
- 不做自動 refresh timer。Slot credential 的 rotate 全靠 CT 在 task 期間跑 claude 時自然發生(跟現在 CT 內行為一致),destroy 前 pullback 把新 credential 寫回 slot。
- 不做跨 slot load balancing 或 health ranking:隨便選一個 idle 就好(`ORDER BY last_used_at ASC` 輕微輪替即可)。
- 不處理「10 個全 in-use + task queue 積壓」的 SLA;沿用現在 queued 留著下 tick 再試的語義。
- 不支援 migration 回退(010 僅往前)。
- 不刪除 `task_events` 已紀錄的 `credentials-pullback` / `credentials-writeback` 歷史,舊欄位意義在新實作下重新詮釋(見「步驟 §5」)。

## 要動的檔案

### 新增

- `server/migrations/010-credential-pool.sql`
  ```sql
  CREATE TABLE credential_slots (
    id INTEGER PRIMARY KEY,               -- 1..10(稀疏 OK,UI 只 count)
    status TEXT NOT NULL DEFAULT 'empty', -- 'empty' | 'idle' | 'in-use' | 'dead'
    task_id TEXT,                         -- non-null iff status='in-use'
    credentials_json TEXT,                -- 整坨 JSON 字串;empty 時 NULL
    expires_at INTEGER,                   -- 快取 claudeAiOauth.expiresAt(ms)方便 UI 排序
    last_used_at INTEGER,                 -- checkout 時更新(s)
    last_rotated_at INTEGER,              -- checkin 寫回新 credential 時更新(s)
    note TEXT,                            -- dead 時填人類可讀原因
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE SET NULL
  );
  CREATE UNIQUE INDEX credential_slots_task_id_uniq
    ON credential_slots(task_id) WHERE task_id IS NOT NULL;
  -- 預灌 10 個 empty slot,id 1..10
  INSERT INTO credential_slots (id, status, created_at, updated_at)
  SELECT n, 'empty', strftime('%s','now'), strftime('%s','now')
  FROM (SELECT 1 AS n UNION SELECT 2 UNION SELECT 3 UNION SELECT 4 UNION SELECT 5
        UNION SELECT 6 UNION SELECT 7 UNION SELECT 8 UNION SELECT 9 UNION SELECT 10);
  ```

- `server/credential_pool.js`
  公開 API(全 better-sqlite3 同步 API,不開 promise):
  ```
  list() → SlotRow[]
  getByTaskId(taskId) → SlotRow | null
  checkout(taskId) → SlotRow | null        // atomic SELECT...idle...LIMIT 1 → UPDATE;nothing = return null
  checkin(slotId, newRawJson?) → void      // newRawJson 提供就寫回 credentials_json + last_rotated_at;清 task_id、status='idle'
  markDead(slotId, reason) → void
  upsertSlot(slotId, rawJson) → void       // admin 上傳;status 從 empty/dead → idle
  ```
  內部細節:
  - `checkout`:`BEGIN IMMEDIATE` 包住 SELECT + UPDATE 防 race;WHERE 條件 `status='idle' AND task_id IS NULL`;`ORDER BY COALESCE(last_used_at, 0) ASC LIMIT 1`。
  - `checkin`:新 JSON 若 parse 失敗,不寫回舊覆蓋,只清 task_id 回 idle 並 log warning(避免寫入壞檔把 slot 廢掉)。parse 成功時順便更新 `expires_at` 快取。
  - `upsertSlot`:validate JSON(`JSON.parse` + 存在 `claudeAiOauth.refreshToken`);slot 不存在(id 超出)→ throw。
  - 所有寫操作事務內;讀用 plain prepare。

- `server/views/credentials/list.ejs`
  列表頁 + 每 slot inline 展開「上傳 JSON」小表單(貼 `.credentials.json` 內容)+「標記 dead」按鈕。dead 旁顯示 `note`。

- `server/routes/credentials.js`(UI router,跟 `server/routes/tasks.js` 風格一致)
  `GET /credentials`(UI list)、`POST /credentials/:id`(form submit → upsertSlot)、`POST /credentials/:id/dead`(標 dead)。

- `server/routes/admin_api.js` 加新 endpoint(同檔案內擴充):
  - `GET /api/admin/credentials` → 回 `list()`,credentials_json 欄位截成 `{expires_at, last_used_at, last_rotated_at, status, task_id, note}`(**不回 token 本文**)。
  - `POST /api/admin/credentials/:id`,body = raw credentials JSON 物件 → `upsertSlot`。
  - `POST /api/admin/credentials/:id/dead`,body `{reason}` → `markDead`。

### 修改

- `server/routes/api.js`(341–369)
  - `GET /tasks/:id/credentials`:
    1. `const slot = pool.getByTaskId(req.task.id)`
    2. 沒有 → 500(不該發生,dispatcher 保證 checkout 成功才 spawn)
    3. 有 → 直接 `res.type('application/json').send(slot.credentials_json)`
    - **不再呼叫 `credentials.readRaw()`**。
  - `POST /tasks/:id/credentials`:不做事(或 410 Gone)— 改走 dispatcher pullback 路徑統一處理。明確在 comment 裡寫「writeback 已移至 CT destroy 前 pullback」。
    - 選項:乾脆刪這個 route。
- `server/dispatcher.js`
  - `_processQueueImpl`(136–174):
    - `transition(queued → dispatching)` 成功後、spawn 之前,先 `const slot = pool.checkout(next.id)`。
    - `slot == null`(10 個都在用)→ `transition(dispatching → queued, errorMsg=null)` 把 task 放回 queue、return(下 tick 再試)。
    - **不要** 動 `pool_size` setting 來限併發;credential pool 自然就是併發上限。可考慮直接刪掉 `pool_size` setting(留 fallback:若設定存在就當上限 cap on top of pool,保險)。
  - `pullCredentials`(31–49):
    - `const slot = pool.getByTaskId(taskId)`;沒 slot → 單純 return(非 pool 派發的 legacy task 或測試)。
    - 有 slot → `pct exec cat` 拿 CT 內 JSON;成功且非空 → `pool.checkin(slot.id, raw)`。
    - 失敗(CT 已掛掉 / 沒這檔) → `pool.checkin(slot.id, null)` 放回 idle 但**不更新** credentials(繼續用上一次的)。
  - `cleanupVMs`(177–213):流程不動,`pullCredentials` 內部已包含 checkin。
- `server/credentials.js`:刪檔,或留一個 pure JSON validator `parseAndValidate(raw)` 給 `credential_pool.js` 用(省 80 行)。
- `server/index.js`:掛新的 `routes/credentials.js` UI router;不動 bootstrap。
- `server/views/layout.ejs` / 導覽列(實際檔名看現況):主選單加 `Credentials` 連結。
- `README.md` / `docs/SPEC.md` §10(credential 章節)/ `CLAUDE.md` §4.2(Single Source of Truth 表格):把 Claude OAuth 的 SoT 從「`~/.claude/.credentials.json` + systemd timer」改成「`credential_slots` 表、10 個獨立 session」。

### 刪除

- `scripts/workship-claude-refresh.service`
- `scripts/workship-claude-refresh.timer`
- `docs/DEPLOYMENT.md` 裡安裝這個 systemd unit 的步驟(改寫成「10 次 `claude` 登入,UI 上 /credentials 一 slot 一 slot 貼入」)。

## 步驟

1. **Migration + pool module**
   新增 `010-credential-pool.sql`。實作 `server/credential_pool.js`,單元測試 checkout 競爭:同一 tick 併發兩次 checkout,驗證兩次拿到不同 slot(或第二次回 null)。測試用 better-sqlite3 in-memory DB。

2. **Admin API + UI 頁**(優先於改 dispatcher)
   寫 `GET/POST /api/admin/credentials*` + `/credentials` EJS 頁面。讓使用者**先把 10 組 credentials 灌進去**(驗收條件 §1 先過,否則後面派不出 task)。上傳表單顯示「貼 `.credentials.json` 的整個 JSON 物件(含 `claudeAiOauth` 鍵)」。

3. **改 bootstrap credentials route**
   `server/routes/api.js` 的 `GET /tasks/:id/credentials` 改成查 `pool.getByTaskId`。因為 dispatcher 還沒改,**此時會全部 500** — 這是預期,繼續 §4。

4. **改 dispatcher checkout / checkin**
   - `_processQueueImpl` 加 `pool.checkout`。
   - `pullCredentials` 改成寫回 slot。
   - 整條端到端測試:派一個 task → CT 起來 → bootstrap `curl /api/tasks/:id/credentials` 拿到池子給的 JSON → task 跑完 → destroy 前 pullback → slot 回 idle,`last_rotated_at` 更新(若 CT 內 rotate 過)。

5. **清掉本機 credential broker + systemd timer**
   刪 `server/credentials.js`(或瘦身)、刪兩個 `scripts/workship-claude-refresh.*` 檔、`DEPLOYMENT.md` 移除 `systemctl --user enable workship-claude-refresh.timer` 指引,新增「10 次登入 + UI 上傳」章節。
   - `ssh workship` 手動 `systemctl --user disable --now workship-claude-refresh.timer` 關掉(步驟寫進 DEPLOYMENT,使用者自己下)— **不在程式碼做**。

6. **文件同步**
   - `CLAUDE.md` §4.2 表格更新。
   - `docs/SPEC.md` credential 章節(grep `credential` 定位)。
   - 移除 `server/credentials.js` import 的所有地方。

## 驗收條件(reviewer 用)

1. `grep -rn "workship-claude-refresh" .` 回傳 0 行(script 檔刪除、DEPLOYMENT 不再提)。
2. `grep -rn "require.*credentials')" server/ | grep -v credential_pool` 回傳 0 行(舊 credential broker 不再被 import);可選例外:validator helper 若保留則以 `credential_pool` 為唯一 caller。
3. `sqlite3 ~/workship/data/workship.db "SELECT COUNT(*) FROM credential_slots"` 回 10。
4. Admin API 煙測:
   - `curl -H "Authorization: Bearer $ADMIN" http://127.0.0.1:3000/api/admin/credentials | jq 'length'` = 10。
   - POST 一組假 credentials(`{"claudeAiOauth":{"refreshToken":"fake","accessToken":"x","expiresAt":9999999999999}}`)到 `/api/admin/credentials/1` 回 200,slot 1 `status` 變 `idle`。
5. 沒 idle slot 時 task 不 spawn:
   - 把全部 10 slot 填為 in-use(手動 SQL),POST 一個新 task,等 30s,`SELECT status,vm_id FROM tasks WHERE id=...` 得 `status='queued', vm_id IS NULL`。
   - 清一個 slot 回 idle,下 tick(<=10s)task 進入 `running` 且該 slot `status='in-use'` 且 `task_id` 指向該 task。
6. CT bootstrap 拿到的 credentials = 池內該 slot 的(而非 Workship `~/.claude/.credentials.json`)。驗法:把 Workship `~/.claude/.credentials.json` 改一個獨特 marker,然後派 task,`pct exec <ctid> -- cat /home/worker/.claude/.credentials.json` 不含該 marker(因為用 slot 的)。
7. Destroy 後 `credential_slots` 該筆 `status='idle'`,`task_id IS NULL`,`last_rotated_at` ≤ `updated_at`(若 CT 有 rotate 則 last_rotated_at 會更新)。
8. Admin UI `/credentials` 頁 10 個 slot 顯示,每個 status / expiresAt / last_used_at 正確;可從 UI 上傳新 credentials(form submit → 刷新頁 slot 變 idle)。
9. 併發派 2 個 task,兩個 CT 同時起:`SELECT id, task_id FROM credential_slots WHERE status='in-use'` 回兩列、兩個不同 slot。
10. 整個 `git grep -n "\.claude/\.credentials\.json"` 在 server/ 下只剩 dispatcher `pct exec cat` 那行(CT 端路徑)和 bootstrap 腳本;Workship server 側不再讀本機那個檔。

## 風險 / 已知限制

- **10 個 credential 還是要手動生出來**。Anthropic 允許同一 Claude Max 帳號在多少裝置同時活,沒公開文件。若超過帳號限制,最新登入會踢掉最舊的 → 池裡那個 slot 被靜默 dead。`markDead` 靠 401 偵測(pullback 時 JSON 還在但 server 端無效 — 目前偵測不到)。先**不處理**,只靠使用者發現 task fail 後手動 mark dead 再補灌。
- **併發上限從「可調 `pool_size` setting」變成硬 = pool 可用 slot 數**。若使用者想跑 3 個 CT 但池裡只灌了 2 組,task 會卡在 queue。要在 UI 明顯顯示「目前可用 slot 數 = N」。
- **CT 內 claude 若 rotate 失敗(Anthropic 401)**,CT 內 `.credentials.json` 可能被 claude CLI 寫成壞檔或不動。目前 `pullCredentials` 在 JSON parse 失敗時**不覆寫** slot,保留上一版;但上一版 refreshToken 已被消耗 → 這個 slot 下次 checkout 出去也會 401。實際上這個 slot 就是 dead,只是我們現在不會自動標記。**後續改進**:給 dispatcher / `/api/tasks/:id/fail` 判 error message 包含 `"Invalid authentication credentials"` 時順手 `pool.markDead(slot)`。本 task 不做,列 follow-up。
- **Migration 010 無 downgrade**,回退要手動 `DROP TABLE credential_slots`。符合 CLAUDE.md §4.2「只加新 migration、不改舊檔」規則。
- **刪除 `server/credentials.js` 可能誤砍還有 caller**。要跑 §驗收 §2 grep 確認。
- **`scripts/worker-bootstrap.sh` 第 157–161 行拉 credentials 的 HTTP 呼叫不動**,URL 不變,語義從「本機單例」→「slot-per-task」對 CT 端透明,但 dispatcher 得先 checkout 才能 spawn,不然 bootstrap 會 500。依 §步驟 §3 → §4 順序做,中間會有 broken window,**先不 merge 到部署環境**,一輪做完再測。
