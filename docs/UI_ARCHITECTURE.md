# Workship UI Architecture

> 目的:把 Workship UI 從「每個 EJS view 自己決定樣式」改成「view 只描述語意,樣式由 token、component、semantic partial 統一決定」。這份文件是後續 UI 重構與設計 AI 交付的架構契約。

## 1. 問題定義

第一輪 UI 改版後暴露出幾個結構性問題:

- view 裡出現 `style="..."`、寫死顏色、寫死寬度。
- 各頁自行手刻 status pill、badge、button、card、timeline。
- 業務狀態到視覺狀態的 mapping 分散在 view 裡,例如某頁自己決定 `failed` 要紅色。
- 設計 AI 若要換風格,必須看很多業務頁並逐頁 audit,而不是只調整一套元件系統。

新架構要解決的不是單次改版,而是讓 Workship 以後可以穩定換風格、加元件、加狀態,且不需要大規模掃 view。

## 2. 核心原則

1. **View 只描述業務語意**
   EJS view 可以說「這是 task status」、「這是 danger action」、「這是 branch chip」、「這是 timeline event」,但不可以直接決定顏色、狀態 class、badge class 或 inline style。

2. **業務值到視覺語意集中管理**
   所有 status / badge kind / action intent 等 mapping 都集中在 `server/ui/semantics.js`。新增一個業務 status 時,不應該搜尋整個 `server/views/`。

3. **元件 markup 由 semantic partial 產生**
   常見元件由 `server/views/partials/ui/*.ejs` 輸出。View 不手刻 status pill、badge、timeline bullet 等容易 drift 的 markup。

4. **風格只住在 token + component CSS**
   `tokens.css` 存具體設計值,`components.css` 存元件外觀。換主題或調整設計語言時,主要不動業務 view。

5. **Lint 保護邊界,但不阻礙開發**
   Lint 應擋真正會造成改版災難的東西: inline style、hardcoded color、手寫 status hue、手寫業務 badge class。它不應禁止所有 layout class 或 utility class。

## 3. 分層架構

```
Layer 0  server/ui/semantics.js          業務語意 -> 視覺語意
Layer 1  web/public/css/tokens.css       具體設計值
Layer 2  web/public/css/components.css   元件外觀
Layer 3  server/views/partials/ui/*.ejs  語意元件 markup
Layer 4  server/views/**/*.ejs           業務頁面組裝
Layer 5  /dev/components                 元件 kitchen sink / design QA
```

### Layer 0: Semantics

檔案: `server/ui/semantics.js`

這層是業務值與視覺語意的唯一來源。建議結構:

```js
const STATUS = {
  done: {
    hue: 'done',
    label: '已完成',
    icon: 'check',
  },
  reviewing: {
    hue: 'review',
    label: '審查中',
  },
  'review-failed': {
    hue: 'fail',
    label: 'Reviewer 失敗',
    icon: 'x',
  },
};

const BADGE = {
  mode: {
    plan: { label: '規劃', hue: 'info' },
    implement: { label: '實作', hue: 'running' },
  },
  credential: {
    idle: { label: '可用', hue: 'done' },
    dead: { label: '失效', hue: 'fail' },
  },
};
```

規則:

- `STATUS` 必須同時包含 `hue` 與 `label`;不要拆成 `STATUS_HUE` 和 `statusLabel` 兩份手動維護資料。
- `hue` 是有限集合,例如 `running | review | info | done | fail | warn | wait | neutral`。
- partial 只能透過這層查 mapping;view 不直接判斷 status 顏色。
- 若未來要 i18n,這層可以成為 label provider 的入口,但初期先用 zh-TW label。

### Layer 1: Tokens

檔案: `web/public/css/tokens.css`

這層存放具體設計值:

- surface: background、panel、inset、overlay
- text: primary、muted、dim、faint
- border: default、subtle、strong
- status palette: `--st-running`, `--st-running-bg` 等
- spacing / radius / typography / shadow
- theme: `theme-dark`, `theme-light`
- density: `dens-compact`, `dens-cozy`, `dens-comfortable`

規則:

- 具體色號只允許出現在 `tokens.css`。
- `components.css` 應只引用 `var(--*)`。
- density 只改 token,不要讓 view 判斷 compact/cozy。

### Layer 2: Components

檔案: `web/public/css/components.css`

這層定義元件外觀,例如:

- `.btn`, `.btn--primary`, `.btn--danger`, `.btn--ghost`
- `.status`, `.status--running`, `.status--fail`
- `.badge`, `.badge--mode-plan`, `.badge--credential-dead`
- `.card`, `.card-head`, `.card-body`
- `.tabs`, `.tab`, `.tab-panel`
- `.timeline`, `.tl-item`, `.tl-bullet`
- `.chip`, `.kv`, `.term`, `.diff`

規則:

- 不寫 hex / rgb / hsl / oklch 等具體色值;一律用 token。
- 元件 class 可以有 modifier,但 modifier 的命名由 partial / semantics 決定。
- 可以提供 layout utility,例如 `.row`, `.gap-tight`, `.mt-2`, `.flex-1`;這些不承載業務語意。

### Layer 3: Semantic Partials

目錄: `server/views/partials/ui/`

這層是 view 產生元件 markup 的入口。

建議 partial:

| Partial | 責任 |
|---|---|
| `status.ejs` | `{ status, label? }` -> status pill |
| `badge.ejs` | `{ kind, value, label? }` -> semantic badge |
| `button.ejs` | `{ intent, label, href?, type?, icon? }` -> button / link button |
| `chip.ejs` | `{ kind, label, href?, icon? }` -> repo / branch / PR / worker chip |
| `card-open.ejs` / `card-close.ejs` | card shell with natural EJS body |
| `tabs.ejs` / `tab-panel-open.ejs` / `tab-panel-close.ejs` | tab shell with natural EJS body |
| `timeline.ejs` | `{ events }` -> event timeline |
| `kv.ejs` | key/value list |
| `term.ejs` | terminal / logs / transcript block |
| `diff.ejs` | unified diff view |

#### EJS Slot Policy

EJS 沒有原生 slot。任何需要 body content 的元件,不要設計成:

```ejs
<%- include('partials/ui/card', { title: 'Summary', bodyHtml: '<p>...</p>' }) %>
```

這會逼 view 拼 HTML 字串,造成 XSS 風險與 debug 成本。

正確模式是 open / close partial:

```ejs
<%- include('partials/ui/card-open', { title: 'Summary' }) %>
  <div class="md"><%- summaryHtml %></div>
<%- include('partials/ui/card-close') %>
```

Tabs 也一樣:

```ejs
<%- include('partials/ui/tabs', { tabs, active: 'plan' }) %>

<%- include('partials/ui/tab-panel-open', { id: 'plan', active: 'plan' }) %>
  <div class="md"><%- planHtml %></div>
<%- include('partials/ui/tab-panel-close') %>
```

### Layer 4: Views

目錄: `server/views/**/*.ejs`

View 的責任是:

- 決定頁面資訊架構。
- 從 route 傳入的資料組裝元件。
- 保留既有 form action、method、field name、CSRF、route contract。

View 不應該:

- 寫 `style="..."`。
- 寫 hardcoded color。
- 手寫 `.status--fail`、`.status-running`、`.badge-dead` 等業務狀態 class。
- 自己把 status string map 成 label 或顏色。
- 為了單頁視覺效果新增一次性 class 而不放進 component layer。

View 可以合理使用:

- layout class: `.row`, `.stack`, `.grid`, `.page-head`
- table class: `.tbl`
- typography utility: `.muted`, `.mono`
- spacing utility: `.mt-2`, `.gap-tight`

重點不是「禁止 class」,而是「禁止 view 做風格決策與業務到視覺 mapping」。

### Layer 5: Component Kitchen Sink

路由: `/dev/components`

用途:

- 讓設計 AI 在真實 Workship layout、theme、density 下檢查所有元件。
- 每個 status hue、badge kind/value、button intent、chip kind、tabs、timeline、term、diff 都要展示。
- 設計改 `tokens.css` / `components.css` 後,主要看這頁做 QA。

規則:

- 這頁只能展示 semantic partial 的輸出,不能手刻另一套 demo markup。
- 應掛在 UI session auth 後面;這是內部開發頁,不是 public route。
- 可以只在 `NODE_ENV !== 'production'` 或設定 `WORKSHIP_ENABLE_DEV_UI=1` 時啟用。若本機部署單人使用,可先用 auth 保護即可。

## 4. 設計 AI 交付契約

設計 AI 的協作邊界、交付檔案、visual reference snippet、kitchen sink QA 與交付 checklist 獨立維護在:

- [`docs/UI_DESIGN_AI_CONTRACT.md`](UI_DESIGN_AI_CONTRACT.md)

本文件只定義工程架構;設計 AI 的實際 handoff 規則以該文件為準。

## 5. Lint 邊界

建議新增 `npm run lint:style`,至少檢查:

1. `server/views/**/*.ejs` 不得出現 `style="..."`。
2. `components.css` 不得出現 hardcoded color literal,例如 `#fff`, `rgb(...)`, `hsl(...)`, `oklch(...)`。
3. 非 `partials/ui/**` 不得手寫會承載業務 mapping 的 class:
   - `.status`
   - `.status-*`
   - `.status--*`
   - `.badge--<kind>-<value>`
   - timeline status hue,例如 `.tl-done`, `.tl-fail`

Lint 不應擋:

- `.row`, `.grid`, `.stack`
- `.tbl`
- `.card-body` 這類純結構 class
- `.muted`, `.mono`, `.faint`
- route-specific wrapper,前提是它不包含顏色/狀態 mapping

Lint 的目標是防止 style decision leak 回 view,不是禁止所有 HTML class。

## 6. Migration Strategy

建議分階段落地:

### Phase 1: Contract + Skeleton

- 建立本文件。
- 建立 `server/ui/semantics.js`。
- 建立 `partials/ui/` 基礎 partial。
- 建立 `/dev/components` kitchen sink。
- 建立 `lint:style`,但先允許 baseline 例外或只報告不 fail。

### Phase 2: Low-risk Sweep

先處理低風險頁:

- credentials / codex credentials
- Git Repos(/repos,legacy /mirrors) / assets
- roles / skills
- live agents
- logs / settings

目標:

- 移除 inline style。
- 狀態與 badge 改走 partial。
- 不改 route / form field / API contract。

### Phase 3: Core Page Refactor

重構高價值頁:

- Dashboard
- Tasks list
- Task detail
- Chat

Task detail 應特別要求:

- header action area
- chip row
- tabs: Plan / Summary / Findings / Diff / Transcript
- right timeline pane
- 所有 status/action/chip/timeline 都走 semantic partial

### Phase 4: Enforce

- `lint:style` 從 report mode 改成 fail mode。
- 將規則接到 CI / pre-commit。
- 移除 legacy partial shim。

## 7. Non-goals

這份架構不處理:

- 改 API contract。
- 改 task state machine。
- 引入大型 frontend framework。
- 一次完成所有頁面視覺重寫。
- 讓 reviewer / worker flow 變動。

## 8. 成功標準

這套架構完成後,應能做到:

- 新增一個 status 只改 `semantics.js` 和必要 CSS。
- 換主題主要只改 `tokens.css`。
- 調整 button / card / timeline 外觀只改 `components.css`。
- 設計 AI 可以只看 `/dev/components` 做 QA。
- `server/views/` 不再出現 inline style、寫死 status class、寫死 badge class。
- Task detail / chat 這類大頁面也不需要為了換風格逐頁重刻。
