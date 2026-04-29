# Component Visual Reference Snippets

設計 AI 新增元件時,請在這個目錄放最小 HTML snippet:

```
docs/components/<component-name>.html
```

Snippet 只展示單一元件,不是整頁 mock。工程端會把 snippet 轉成
`server/views/partials/ui/<component>.ejs`,並在 `/dev/components` 展示。

## 目前 snippets

這批由 `~/Dev/handoff` 的 mock / handoff 轉成合約格式:

- `button.html`
- `status.html`
- `badge.html`
- `card.html`
- `tabs.html`
- `chip.html`
- `timeline.html`
- `diff.html`
- `kv.html`
- `term.html`
- `finding.html`
