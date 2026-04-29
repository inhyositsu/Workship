# Workship UI Design AI Contract

> 目的:定義設計 AI 如何替 Workship 交付新風格、新元件與元件 QA。設計 AI 不需要理解 Workship 的 route、DB、dispatcher 或 worker flow;它只需要維護 token、component、semantic partial 這條 UI 邊界。

## 1. 協作邊界

Workship UI 採用語意元件架構:

```
server/ui/semantics.js          業務語意 -> 視覺語意
web/public/css/tokens.css       具體設計值
web/public/css/components.css   元件外觀
server/views/partials/ui/*.ejs  語意元件 markup
server/views/**/*.ejs           業務頁面組裝
/dev/components                 元件 kitchen sink / design QA
```

設計 AI 的主要責任是前四層與 `/dev/components` 的視覺 QA。一般情況下,設計 AI 不應修改業務頁面。

## 2. 設計 AI 應交付什麼

### 必要交付

1. `web/public/css/tokens.css`
   - theme tokens
   - density tokens
   - surface / text / border / status palette
   - spacing / radius / type / shadow

2. `web/public/css/components.css`
   - component class 外觀
   - modifier 外觀
   - responsive behavior
   - accessibility states,例如 focus / disabled / hover

3. `docs/components/<component-name>.html`
   - 新增元件時提供 visual reference snippet
   - snippet 只展示單一元件,不是整頁 mock

### 視情況交付

4. `server/views/partials/ui/*.ejs`
   - 只有新增或調整元件 markup contract 時才需要。
   - 若只是換色、間距、字體,不應修改 partial。

5. `server/ui/semantics.js`
   - 只有新增業務語意值、badge kind、status hue mapping 時才需要。
   - 不應在 view 裡直接處理 mapping。

6. `docs/UI_ARCHITECTURE.md` 或本文件
   - 只有規則變更時才更新。

## 3. 設計 AI 不應修改什麼

除非工程方明確要求,設計 AI 不應修改:

- `server/routes/**`
- `server/db.js`
- `server/migrations/**`
- `server/dispatcher.js`
- `server/pve.js`
- `server/publish.js`
- `scripts/worker-bootstrap*.sh`
- `server/views/**` 中非 `partials/ui/**` 的業務頁面

原因:這些檔案承載 Workship 的 API contract、state machine、worker dispatch flow 或資料安全邊界。UI 風格交付不應改變它們。

## 4. Tokens 交付規則

`tokens.css` 是唯一允許存放具體設計值的地方。

應包含:

- background / surface / inset / overlay
- text primary / muted / dim / faint
- border default / subtle / strong
- accent
- status palette:
  - `--st-running`, `--st-running-bg`
  - `--st-review`, `--st-review-bg`
  - `--st-info`, `--st-info-bg`
  - `--st-done`, `--st-done-bg`
  - `--st-fail`, `--st-fail-bg`
  - `--st-warn`, `--st-warn-bg`
  - `--st-wait`, `--st-wait-bg`
  - `--st-neutral`, `--st-neutral-bg`
- spacing scale
- radius scale
- font stack / font sizes
- shadow
- animation duration / easing

Theme 與 density 應透過 root class 切換:

```html
<html class="theme-dark dens-cozy">
```

規則:

- 可以在 `tokens.css` 寫 hex / oklch / rgb 等具體色值。
- 不要在 `components.css` 或 EJS view 寫具體色值。
- density 不應由 view 判斷;應只改 token。

## 5. Components 交付規則

`components.css` 只能使用 `var(--*)` 引用 token。

推薦命名:

```css
.block {}
.block-elem {}
.block--modifier {}
```

常見元件:

- `.btn`, `.btn--primary`, `.btn--danger`, `.btn--ghost`
- `.status`, `.status--running`, `.status--fail`
- `.badge`, `.badge--mode-plan`, `.badge--credential-dead`
- `.card`, `.card-head`, `.card-body`
- `.tabs`, `.tab`, `.tab-panel`
- `.timeline`, `.tl-item`, `.tl-bullet`
- `.chip`
- `.kv`
- `.term`
- `.diff`

規則:

- component class 不應包含業務流程邏輯。
- component modifier 可以反映語意,但來源應是 `semantics.js` / partial,不是 view 手寫。
- hover / focus / active / disabled state 都應在 components layer 定義。
- 新增 class 時,同時在 `/dev/components` 展示。

## 6. Semantic Partial 交付規則

partial 位於:

```
server/views/partials/ui/
```

partial 的責任是把語意參數轉成穩定 markup。例如:

```ejs
<%- include('partials/ui/status', { status: task.status }) %>
<%- include('partials/ui/badge', { kind: 'mode', value: task.mode }) %>
<%- include('partials/ui/button', { intent: 'danger', label: 'Reject', type: 'submit' }) %>
```

### EJS Slot Policy

EJS 沒有原生 slot。需要 body content 的元件必須使用 open / close partial,不要要求呼叫端傳 `bodyHtml` 字串。

正確:

```ejs
<%- include('partials/ui/card-open', { title: 'Summary' }) %>
  <div class="md"><%- summaryHtml %></div>
<%- include('partials/ui/card-close') %>
```

避免:

```ejs
<%- include('partials/ui/card', { bodyHtml: '<p>...</p>' }) %>
```

原因:

- 避免 view 拼 HTML 字串。
- 降低 XSS 風險。
- 保留 EJS 正常縮排、debug 與 syntax highlighting。

## 7. Visual Reference Snippet

新增元件時,設計 AI 應提供一個最小 visual reference snippet:

```
docs/components/<component-name>.html
```

snippet 只展示該元件本身,不是整頁 prototype。

範例:

```html
<button class="btn btn--danger">
  <span class="btn-icon" aria-hidden="true">...</span>
  Reject
</button>
```

工程方會依 snippet 建立或調整 partial。Snippet 是「元件視覺基準」,不是業務頁 source of truth。

## 8. Kitchen Sink QA

設計 AI 應使用 `/dev/components` 做 QA。

這頁應展示:

- 所有 status hue
- 所有 badge kind / value
- button variants
- chip variants
- card variants
- tabs
- timeline states
- kv
- term
- diff
- table / form controls

規則:

- `/dev/components` 必須使用 `partials/ui/*` 產出 demo,不能手刻另一套 HTML。
- 設計 AI 調整 tokens/components 後,以這頁作為主要視覺驗收入口。
- 若某元件沒有出現在 kitchen sink,新增樣式前應先補 demo。

## 9. Lint 與驗收

設計 AI 的交付應通過:

```bash
npm run lint:style
```

lint 應擋:

- EJS view 裡的 `style="..."`
- `components.css` 裡的 hardcoded color literal
- 非 `partials/ui/**` 直接手寫 status / badge business mapping class

lint 不應擋:

- layout utility class
- table class
- typography utility
- route-specific wrapper class,前提是不承載顏色或業務 mapping

## 10. 交付前 Checklist

設計 AI 交付前應確認:

- [ ] 新色彩只出現在 `tokens.css`。
- [ ] `components.css` 只使用 `var(--*)`。
- [ ] 新元件有 `docs/components/<name>.html` snippet。
- [ ] 新元件出現在 `/dev/components`。
- [ ] 新 status / badge kind 已在 `semantics.js` 定義。
- [ ] 沒有修改 route / DB / dispatcher / worker flow。
- [ ] 沒有要求業務 view 手寫 status 或 badge class。
- [ ] `npm run lint:style` 可通過,或清楚列出既有 legacy exception。

## 11. 交付格式

設計 AI 的 PR / handoff 應包含:

1. 變更摘要
2. Token 變更重點
3. Component 變更重點
4. 新增 / 修改的 partial contract
5. 新增 / 修改的 semantics enum
6. `/dev/components` QA 截圖或描述
7. lint 結果

不要用整頁 mock 取代上述內容。整頁 mock 只能作為探索參考,不能成為 implementation contract。
