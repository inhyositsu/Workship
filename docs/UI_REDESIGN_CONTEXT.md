# Workship UI Redesign Context

## 產品資訊

Workship 是一個自託管 AI agent orchestrator。使用者透過 Web UI 建立、追蹤、審查、發布 AI worker 任務。

系統流程大致是：

- 使用者建立 task 或 draft
- Workship 派發到 worker CT
- worker 實作並 push branch 回 Workship Git Repo
- 使用者在 UI 查看 summary / findings / diff
- 使用者決定 publish / reject / revise / mark done

## 使用者

目前主要是單人使用。使用者同時是 operator、reviewer、developer。

## 主要資訊類型

UI 需要呈現：

- task metadata
- task status
- task timeline / events
- markdown plan
- markdown summary
- reviewer findings
- git branch / PR 資訊
- diff / logs / transcript
- tables
- forms
- credential slot 狀態
- settings
- project / pipeline task 資料
- live terminal / chat-like content

## 導覽項目

目前 UI 有這些主要區域：

- Dashboard
- Drafts
- Tasks
- Projects
- Roles
- Skills
- Mirrors
- Assets
- Credentials
- Codex Credentials
- Live Agents
- Logs
- Chat
- Settings
- Account / Logout

## 重要頁面

### Task List

顯示多個 task，通常包含：

- title
- status
- created / updated time
- mode
- iteration
- linked repo / resource
- actions or detail link

### Task Detail

顯示單一 task 的完整資訊，可能包含：

- title
- status
- timestamps
- mode
- iteration
- branch / PR data
- plan markdown
- summary markdown
- reviewer findings
- diff links
- transcript
- task history
- available actions

常見 actions：

- publish
- reject
- revise
- fork
- approve plan
- revise plan
- mark done
- discard CT
- delete
- force status

### Projects / Pipelines

顯示 project、pipeline、pipeline task、linked Workship task、events、attempt/status。

### Credentials

顯示 credential slots，例如：

- empty
- idle
- checked out
- dead

可能有 JSON upload / overwrite 操作。

### Mirrors / Assets / Roles / Skills / Settings

多為 table + form + action button 結構。

### Logs / Live Agents / Chat

包含長文字、terminal-like output、streaming 或對話型內容。

## 狀態清單

Task status 可能包含：

- draft
- queued
- dispatching
- running
- coding
- reviewing
- waiting-to-publish
- publishing
- publish-failed
- waiting-review
- review-failed
- waiting-plan-review
- waiting-dependencies
- dependency-failed
- rejecting
- done
- rejected
- failed
- cancelled
- starting
- stopping
- stopped

## 技術限制

- Server-rendered EJS templates
- Vanilla CSS / JavaScript
- Express backend
- 現有 workflow 與 API contract 不應被 redesign 改變
- Redesign 可以調整 HTML structure / CSS classes / layout
- Redesign 不應要求導入大型 frontend framework，除非另外明確決定
- UI 需要在桌面與手機瀏覽器可用

## 可交付內容

請根據以上資訊，自行探索並提出網站風格。請不要沿用目前外觀作為限制。

可輸出：

- 風格探索方向
- visual language
- design tokens
- layout system
- component rules
- page-level mock structure
- implementation notes for EJS/CSS
