# Codex Interactive Marker Contract

`codex-interactive` worker 卡住時，常見原因是 LLM 已在終端印出交付報告，但沒有實際寫入 Workship wrapper 等待的 marker 檔案：

- `/tmp/workship-worker-delivery.md`
- `/tmp/workship-worker-done.json`

Main Session 不得從 tmux transcript 推測 task 已完成，也不得自行補 marker。正確做法是指示 worker 依合約實際寫檔，並要求 worker 用 shell 讀回驗證。

## 指示 Worker 的 Prompt

```text
你現在不是在繼續實作，也不是在回答問題。你正在修復 Workship worker phase 的 completion contract。

事實：
- 你的程式碼已經 commit。
- 驗收已經跑完。
- 你已經在終端印出「## 交付」報告。
- 但 Workship wrapper 只認檔案，不認終端文字。
- 缺少以下任一檔案會讓 worker 永遠卡住：
  /tmp/workship-worker-delivery.md
  /tmp/workship-worker-done.json

禁止事項：
- 不要修改任何 repo 檔案。
- 不要重新跑 build/test。
- 不要 git commit。
- 不要 push。
- 不要呼叫 Workship callback API。
- 不要回答「我做了」除非你已經用 shell 驗證檔案存在。
- 不要只在終端印出報告。

請只執行 shell 命令完成以下程序：

1. 先確認目前狀態：
   ls -l /tmp/workship-worker-delivery.md /tmp/workship-worker-done.json || true

2. 建立 /tmp/workship-worker-delivery.md。
   內容必須是你剛才已經產生過的完整「## 交付」報告，不是摘要。
   若你無法從上下文完整重建，就依目前 repo 狀態與剛才已完成的驗收結果重建同等交付報告，但不得重跑測試。

3. 建立 /tmp/workship-worker-done.json。
   必須符合 worker prompt 指定的 exact JSON shape：

   {
     "status": "done",
     "summary": "...",
     "verification": ["..."]
   }

   其中：
   - status 必須是字串 "done"
   - summary 必須用一句話摘要本次交付
   - verification 必須是 JSON array of strings
   - verification 內容必須根據你剛才實際跑過並已在交付報告中列出的驗收結果填寫
   - 不要照抄本段說明裡的 "..." 字串
   - 不要加入額外欄位

4. 立刻驗證檔案內容，必須執行：
   test -s /tmp/workship-worker-delivery.md; echo delivery_exit:$?
   jq -e '.status == "done" and (.summary | type == "string" and length > 0) and (.verification | type == "array" and length > 0)' /tmp/workship-worker-done.json; echo marker_exit:$?
   sed -n '1,80p' /tmp/workship-worker-delivery.md
   cat /tmp/workship-worker-done.json

5. 最後只輸出：
   delivery_exit:<code>
   marker_exit:<code>

若 delivery_exit 不是 0 或 marker_exit 不是 0，立即修正檔案後重跑第 4 步。不得宣稱完成。
```

## Main Session 行動準則

- 先用 tmux/status 判斷 worker 是否確實停在 worker phase，且尚未進 reviewer。
- 先用 Admin API 查檔案是否存在；若 marker 已存在，等待 wrapper 自行推進，不要重送 prompt。
- 只把上方 prompt 送進該 worker tmux；不要替 worker 寫檔。送訊息使用：
  - `POST /api/admin/tasks/:id/tmux`
  - JSON body: `{"input":"<上方 prompt>","enter":true}`
  - 必須帶 `Authorization: Bearer $WORKSHIP_ADMIN_TOKEN`
- prompt 送出後，再用 Admin API 查 `/tmp/workship-worker-delivery.md` 與 `/tmp/workship-worker-done.json`：
  - `GET /api/admin/tasks/:id/ct-file?path=/tmp/workship-worker-delivery.md`
  - `GET /api/admin/tasks/:id/ct-file?path=/tmp/workship-worker-done.json`
- 若 marker 寫出，等待 wrapper 進入 reviewer / push / complete。
- 若 worker 仍只用自然語言宣稱完成但檔案不存在，回報使用者；不要從自然語言或 tmux transcript 判定完成。
