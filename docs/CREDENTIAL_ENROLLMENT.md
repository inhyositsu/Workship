# Credential Enrollment 抽象介面

Workship 的瀏覽器 credential enrollment 是 provider-driven UI。`/credentials`
與 `/codex-credentials` 保留各自 route、slot pool 與匯入邏輯，但簡化流程的
頁面、狀態輪詢、停止/銷毀 VM、完成後回 Setup 等 UX 都共用同一個介面。

## 目標

- 同一套使用者流程支援不同 CLI:啟動登入 runtime → 顯示授權資訊 →
  使用者完成官方登入 → Workship 自動偵測 auth file → 匯入 credential slot →
  銷毀登入 VM。
- Provider 只描述「這個 CLI 的差異」:登入 command、auth file path、tmux
  輸出 parser、slot pool 匯入、UI 文案與欄位。
- UI 不直接知道 Claude / Codex 細節。它只看 provider 的 `enrollmentUi`
  config 與 `/status` 回傳的 `device_auth` payload。

## 主要檔案

- `server/credential_enrollment/index.js`:enrollment session lifecycle。
- `server/credential_enrollment/providers/*.js`:provider contract。
- `server/credential_enrollment/view_model.js`:簡化頁面的共用 view model。
- `server/views/credential_enrollments/simplified.ejs`:共用簡化流程模板。
- `web/public/js/credential-enrollment.js`:共用 polling / token submit 行為。
- `server/routes/credentials.js`:Claude Code route、Claude credential pool。
- `server/routes/codex_credentials.js`:Codex route、Codex credential pool。

## Provider contract

每個 provider module 至少要提供:

```js
module.exports = {
  id: 'codex',
  label: 'Codex',
  authPath: '/home/worker/.codex/auth.json',
  loginHint: 'codex login --device-auth',
  publicSlotPath: '/codex-credentials',
  supportsDeviceCode: true,
  enrollmentUi,
  parseDeviceAuth,
  validate,
  importToSlot,
};
```

欄位語意:

- `id`:provider stable id。必須跟 session `provider`、backend/pool 命名對齊。
- `label`:UI 與 log 顯示名稱。
- `authPath`:登入 runtime 內要讀回的 auth file。成功匯入後 Workship 只存入
  provider 對應 DB slot，不回顯內容。
- `loginHint`:runtime 啟動後在 tmux 中執行的 CLI login command。
- `publicSlotPath`:使用者管理這個 provider 的瀏覽器路徑。
- `supportsDeviceCode`:代表簡化頁面可從 tmux pane 擷取授權資訊。名稱沿用既有
  contract；Claude Code 不是 device code，但也使用同一個「顯示授權資訊」
  介面。
- `parseDeviceAuth(text, session)`:從 tmux capture-pane 文字輸出解析可顯示資訊。
- `validate(raw)`:驗證 auth file 內容是否可接受。
- `importToSlot(raw, { targetSlotId })`:將 auth file 寫入對應 credential pool。

`parseDeviceAuth` 回傳:

```js
{
  ready: true,
  url: 'https://...',
  code: 'ABCD-12345',       // 可選；requiresCode=true 時需要
  expires_at: 1234567890,   // 可選
  requires_token: false,    // 可選；Claude 類 provider 可設 true
  token_prompt: false       // 可選
}
```

`ready=false` 時仍應回固定 shape:

```js
{ ready: false, url: null, code: null, expires_at: null }
```

## `enrollmentUi` contract

`enrollmentUi` 是簡化流程頁面的 provider-specific 文案與欄位設定:

```js
const enrollmentUi = {
  title: 'Codex 登入憑證',
  description: '使用 Codex 官方 device auth。Workship 只會在登入完成後匯入 auth.json 到 credential slot。',
  pendingText: '正在啟動 Codex 登入流程，稍候會顯示授權網址與機器碼。',
  instructionText: '請在瀏覽器開啟上方網址並輸入機器碼。登入完成後本頁會自動偵測、匯入憑證並銷毀登入 runtime。',
  importedText: 'Codex auth.json 已匯入 credential slot，登入 runtime 已關閉。',
  stoppedText: '目前 Codex 登入 runtime 已關閉，沒有繼續佔用 VM。需要時可以重新產生機器碼。',
  restartLabel: '重新產生機器碼',
  cancelConfirm: '確定要停止並銷毀目前 Codex 登入 VM?',
  urlLabel: 'Codex 授權網址',
  codeLabel: '機器碼',
  tokenLabel: '貼回 token',
  tokenPlaceholder: '把網頁回傳的 token 貼在這裡',
  tokenSubmitLabel: '送出 token',
  credentialFileLabel: 'auth.json',
  requiresCode: true,
  requiresToken: false,
};
```

目前支援兩種簡化流程欄位:

- `requiresCode=true`:頁面顯示授權網址 + 機器碼。Codex 使用此模式。
- `requiresToken=true`:頁面顯示授權網址 + token textarea。使用者貼回 token 後，
  共用 JS 會 POST 到 route 提供的 `tokenUrl`，後端再送進 tmux stdin。
  Claude Code 使用此模式。

未來 CLI 如果是「開 URL 後等 CLI 自動寫 auth file」，兩者都可為 false；只要
`parseDeviceAuth` 回 `url`，頁面會顯示授權網址並持續 auto-import。

## Route contract

Provider route 可以維持各自 URL 與 slot pool，但簡化頁面應使用:

```js
const { buildEnrollmentView } = require('../credential_enrollment/view_model');

res.render('provider/enroll', {
  title: 'Provider Credentials',
  enrollmentView: buildEnrollmentView({
    provider,
    routeBase: '/provider-credentials',
    session,
    deviceAuth,
    returnTo,
    manualHref,
    slots,
    tokenUrl, // 只有 requiresToken provider 需要
  }),
});
```

該 provider 的 `enroll.ejs` 應只 include 共用模板:

```ejs
<%- include('../credential_enrollments/simplified', { enrollmentView }) %>
```

Route 必須提供這些 endpoint:

- `GET <routeBase>`:建立或重用 session，render 簡化頁面。
- `GET <routeBase>/status/:id`:回 `{ session, device_auth }`，供共用 JS 輪詢。
- `POST <routeBase>/restart`:取消 active session，建立新 session。
- `POST <routeBase>/:id/cancel`:停止/銷毀登入 VM，保留頁面在 cancelled session。
- `GET <routeBase>/manual`:手動流程頁。
- 若 `requiresToken=true`:提供 `POST <tokenUrl>`，呼叫
  `enrollment.submitEnrollmentText(session.id, token)`。

## 狀態與清理

簡化頁面使用同一組狀態語意:

- active:`starting` / `running` / `importing`，顯示停止/銷毀 VM 按鈕。
- imported:`imported`，顯示「憑證已注入」與匯入 slot。
- stopped:`cancelled` / `failed` / `expired`，顯示「登入 VM 已停止」。

Enrollment session TTL 是 10 分鐘。`server/credential_enrollment/index.js`
在 Workship server 啟動時會開始 cleanup loop，每 60 秒檢查一次 active
session；超過 `expires_at` 或 `created_at + 10 分鐘` 的 `starting` / `running`
/ `importing` session 會直接銷毀登入 runtime，將 session 標記為 `expired`。
`created_at + 10 分鐘` 是硬性上限，用來確保部署前以較長 TTL 建立的舊 session
也會被新規則回收。各 credential route 進入時也會呼叫同一個 cleanup，避免 loop
尚未 tick 時顯示過期 runtime。

成功匯入時，`credential_enrollment/index.js` 會先寫入 provider pool，再銷毀
runtime。若銷毀失敗，session 會留在 `running` 並保留 `runtime_id`，讓使用者可
再按停止/銷毀 VM 或由 cleanup retry。

## 新增 CLI provider checklist

1. 新增 provider module，實作上面的 provider contract。
2. 建立或重用對應 credential pool，確保 slot 狀態語意仍是
   `empty` / `idle` / `in-use` / `dead`。
3. 在 `server/credential_enrollment/index.js` 的 `providers` registry 註冊。
4. 若需要瀏覽器 route，建立 route 並用 `buildEnrollmentView` + 共用
   `simplified.ejs`。
5. 對 tmux 輸出 parser 加 regression test，尤其要處理 URL 被 terminal wrap
   的情況。
6. 更新 `docs/SPEC.md` 的 backend / credential pool 段落。
