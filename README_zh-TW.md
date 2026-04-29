# Workship

> Self-hosted delivery harness for your local AI coding agent — isolated workers, review gates, and pipeline orchestration.

> 給本機 AI coding agent 用的 self-hosted 交付平台 — 隔離 worker、review gate 與 Pipeline 編排。

[English](README.md) · 繁體中文

> **Preview 版本:** Workship 目前還不是穩定 production release。它適合
> trusted local / self-hosted 環境,也就是 operator 能控制機器、Docker socket、
> credentials 與 repositories 的情境。請不要把它當成 production multi-tenant
> service 部署,也不要暴露給不受信任的網路。

<!-- TODO: badges (license, CI, version) -->
<!-- TODO: 一張 Web UI screenshot 或 30 秒 GIF -->

---

AI coding 很有幫助,但實際使用一段時間後,工作流本身常會變得很耗費心力:你需要一直和模型對話、檢查 diff、發現錯誤、說明修正方向,然後再次檢查結果。AI 產生了程式碼,但規劃、監督、審查、追蹤下一步的負擔仍然落在你身上。

當工作從單一修改擴大成多步驟任務時,這個問題會更明顯。你需要清楚的計劃、隔離的執行環境、獨立的 review gate,以及可以跨 session 保存的狀態。缺少這些層時,使用者最後會同時扮演 scheduler、reviewer、release manager 和記憶儲存。

Workship 不取代你的本機 Agent CLI。**它位在 agent 與實際執行環境之間,把 AI coding 從長時間來回對話,轉成具備 isolation、review、pipeline state 與 credential separation 的交付流程。**

```text
You
 └─ local Agent CLI (Codex / Claude Code / OpenCode)
     └─ Workship MCP tools / operator skills
         └─ Workship control plane
             └─ Planner / Worker / Reviewer runtimes
```

你還是在你習慣的 Codex 或 Claude Code 裡工作。差別是現在你可以直接說:

```text
workship 幫我針對登入流程的 race condition 建立 planner task
```

剩下的事情 Workship 在背後處理。

有問題、想討論設計、或想看其他人怎麼用 Workship?來 [Workship Discord](https://discord.gg/yufVHnh6Aa)。

想貢獻?先讀 [`CONTRIBUTING.md`](CONTRIBUTING.md)。AI coding agent 也請讀 [`AGENTS.md`](AGENTS.md)。

---

## 跟其他工具的差別

不取代以下任何工具,而是包住它們:

| 工具 | 定位 | Workship 補上的 |
|---|---|---|
| **Cursor / Aider** | 在你 IDE 裡直接編輯 | Isolated worker、review gate、跨 task pipeline state |
| **Devin / cloud agents** | SaaS,code 上雲 | Self-host,code 不離開你的機器 |
| **Claude Code / Codex 單獨用** | 強大但無防護 | Trust boundary、credential pool、orchestration |

如果你對「把 code 交給雲端 agent」沒有信心,但又想要超越單 task 的工作流,Workship 是給你的。

---

## 你會得到什麼

- **隔離 worker** — 把 coding task 派到 Docker container 或 PVE/LXC,不污染你的本機 repo,prompt injection 也跨不出 worker boundary。
- **Planner / Worker / Reviewer 三角色分離** — Planner 出 PLAN 不寫 code、Worker 實作後只 push 到 Workship Git Repos,不直接 push GitHub、Reviewer 用 fresh context 審查不能修改。權責分離可以降低單一 agent 的盲點與過度迎合問題。
- **Credential pool** — Codex / Claude login credentials 集中管理,worker 啟動時自動 checkout 可用 slot。多個 task 平行跑不互砸。
- **Workship Git Repos** — Worker push 到 Workship staging repo,**不直接持有 GitHub credentials**。即使 worker 被 prompt injection 影響,也不會直接拿到你的 GitHub 權限。
- **Pipeline state 存 DB** — 多 task / wave / dependency / review / publish 狀態存在 Workship SQLite,不靠對話記憶。session 中斷後可無痛接手。
- **MCP-first operator UX** — Workship 主要操作入口是你既有的 Agent CLI,不是又一個新介面。Web UI 只負責設定與監控。

---

## Pipelines:從單 task 到自動化交付

單 task 已經有用,但 Workship 真正的設計重心是 **Pipeline**。

當你要做的不是一個改動、而是一個包含多個 task 的功能時,逐一派工、等待、檢查與修正很快就會變成負擔。Pipeline 把這個流程系統化:

1. 你定義 task list、dependency、acceptance criteria
2. Workship 選出下一波可平行的 task,自動 dispatch 到隔離 worker
3. Worker 完成後 fresh-context Reviewer 自動審查並產出結構化 findings
4. 沒有 Medium 以上 findings 才能進入 publish gate
5. 在你授權的範圍內,Workship publish PR、merge、materialize dependent tasks
6. 整個過程的狀態活在 DB,不在對話 — 隨時可以接手

幾個刻意設計的紀律:

- **每次 pipeline run 都要重新授權 publish / merge** — 不沿用上次的授權,也不沿用對話記憶。使用者仍保留關鍵決策權。
- **Main agent 不做第二層 code review** — Reviewer 已給出 findings 就是 source of truth,Main 不能只因為主觀不滿意 diff 就送 revise。否則容易形成反覆修正的迴圈。
- **Pipeline tracker 必須在產品 repo 之外** — 防止 progress commit 污染 review base,造成假的 forbidden-file findings。
- **Repair / Revise / Reject 三路嚴格分流** — Infra 中斷走 repair,品質問題走 revise,設計問題走 reject。每一條路徑都不該被當成另一條的退路。

如果你對這套協議的設計細節有興趣,看 [`docs/WORKSHIP_METHOD.md`](docs/WORKSHIP_METHOD.md) 跟 bundled 的 planner / worker / reviewer role prompts。

---

## 快速開始

需求:Docker 跟 npm。先有 Codex 或 Claude Code 帳號(會作為 worker 的 credential pool)。

```bash
git clone <this-repo-url>
cd Workship
npm run local:up
```

`npm run local:up` 會啟動容器、安裝 MCP server 跟 operator skills 到你選的 Agent CLI。互動模式會問你:

1. 安裝語言(繁體中文 / English)
2. 安裝目標(Codex / Claude Code / Both / Skip)

完成後重啟你的 Agent CLI,然後到瀏覽器:

```text
http://127.0.0.1:3000
```

第一次設定:

1. 建立第一個 admin 帳號
2. 打開 `/setup`,確認 Docker socket trust boundary 與 runtime 設定
3. 到 `/credential-enrollments` 匯入至少一組 Codex 或 Claude credential
4. 到 **Git Repos** 建立或匯入要讓 worker 操作的 repo
5. 回到你的 Agent CLI,試:

```text
workship 列出目前的 Git Repos 跟 active task
```

之後就可以開始派 task。需要非互動安裝、自訂 URL、或進階選項?見 [進階安裝](#進階安裝)。

---

## 一個典型的 session

完成 setup 後,工作流大概像這樣 — 全部在你既有的 Agent CLI 裡:

```text
你: workship 幫我針對 ExampleApp 的登入流程重構建立 planner task
agent: [建立 planner task,Planner 讀 repo、產生 PLAN]
agent: PLAN 已生成,主要改動會在 src/auth/、新增 SessionManager 介面...

你: 這個 PLAN 看起來不錯,但 retry 邏輯需要更明確。revise 加上指數退避
agent: [revise planner task,新版 PLAN 已生成]

你: 好,派 worker 實作
agent: [建立 implementer task,啟動隔離 worker]

(幾分鐘到幾十分鐘後)

你: 進度?
agent: Worker 已交付 3 commits,Reviewer 完成,findings: 1 Low (variable naming)
       diff +247/-83,主要在 src/auth/SessionManager.cpp

你: publish
agent: [建立 PR、merge、mark done]
```

如果是 multi-task pipeline,你只需要一開始定義 task list 跟 dependency,然後 Workship 自己跑完整波,只在 review gate 跟 publish authorization 出現時來找你。

---

## 安全模型

Workship 的信任邊界是刻意拆開的:

- **Worker 不持有 GitHub credentials** — Worker 只 push 到 Workship Git Repo,連到 GitHub 是 Workship server 的事。
- **GitHub PAT 不長期保存** — Publish / merge 由使用者或本機 operator 明確觸發。
- **四個獨立 credential plane** — UI session、Admin API token、task token、git token 不共用。
- **Worker context 是 ephemeral** — Task 結束 container 銷毀,沒有跨 task 的記憶污染。

這代表:即使 worker 被 prompt injection 影響,它也只能在自己的隔離環境內造成影響,**最大影響範圍是該 task 的 feature branch**。

---

## Runtime 選項

- **Docker local** — 最快可用路徑,適合本機開發跟一般 harness 使用。
- **PVE / LXC production** — 隔離較完整的部署路徑,適合長期運行或多人共用。見 [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)。
- **External runtime adapter** — 想接其他 runtime?見 [`docs/RUNTIME_ADAPTERS.md`](docs/RUNTIME_ADAPTERS.md)。

---

## Web UI 的角色

Web UI 是控制面板,不是主要對話入口。它負責:

- 完成 `/setup`
- 匯入 Codex / Claude credentials
- 建立與檢查 Workship Git Repos
- 查看 task status、diff、tmux session、reviewer findings
- 管理 Projects / Pipelines
- 在需要時人工介入 revise / reject / publish / mark done

主要工作流還是在你既有的 Agent CLI 裡,透過 `workship ...` MCP tools 操作。Browser Main Agent 跟 Chat 實驗功能目前保留實作但從主要 UI 隱藏,避免混淆「本機 Agent CLI 是 operator」這個產品路徑。

---

## 進階安裝

非互動安裝(CI / scripted setup):

```bash
WORKSHIP_AGENTS=codex,claude npm run local:up
```

指定語言:

```bash
WORKSHIP_INSTALL_LANG=zh WORKSHIP_AGENTS=codex,claude npm run local:up
```

Workship 不在預設 host 時:

```bash
WORKSHIP_OPERATOR_URL=https://your-workship-host.example \
WORKSHIP_INSTALL_LANG=zh \
WORKSHIP_AGENTS=codex,claude \
npm run local:up
```

只啟動容器、不安裝本機 MCP / Skills:

```bash
docker compose up -d --build
```

之後手動安裝 skills:

```bash
node scripts/install-codex-workship-local
node scripts/install-claude-workship-local
scripts/install-opencode-workship-skills
```

完整 operator skills 文件見 [`docs/LOCAL_OPERATOR_SKILLS.md`](docs/LOCAL_OPERATOR_SKILLS.md)。

### MCP server 手動設定

`workship-mcp-server` 用 stdio transport,從環境讀取:

```bash
export WORKSHIP_URL=http://localhost:3000
export WORKSHIP_ADMIN_TOKEN=<admin token>
```

Codex 使用者可在 `~/.codex/config.toml` 明確帶 env:

```toml
[mcp_servers.workship]
command = "workship-mcp-server"
env = { WORKSHIP_URL = "http://localhost:3000", WORKSHIP_ADMIN_TOKEN = "<admin token>" }
```

---

## 疑難排解

**MCP 回 `missing WORKSHIP_ADMIN_TOKEN`**

這些變數必須對 **Agent CLI 啟動的 MCP server process** 可見。只在另一個 shell 裡 `export WORKSHIP_ADMIN_TOKEN=...` 不一定足夠;如果 Codex / Claude Code / OpenCode 是從 app、不同 terminal、或已經啟動的 session 裡拉起 MCP,MCP 會看不到你新設的變數。

解法:在 Agent CLI 設定檔裡明確帶 env(見上方 Codex 範例),然後完整重啟 CLI / app。已啟動的 MCP process 不會自動重新讀環境。

---

## 本機開發

開發 Workship 本身:

```bash
cd /path/to/Workship
npm install
npm run dev          # watch mode
npm start            # no watch
npm run health       # health check
npm test             # smoke / core suite
```

---

## 文件

- [`docs/WORKSHIP_METHOD.md`](docs/WORKSHIP_METHOD.md) — 角色分工、交付契約、review gate 的協議細節
- [`docs/WORKSHIP_PIPELINE_MODEL.md`](docs/WORKSHIP_PIPELINE_MODEL.md) — Project / Pipeline / wave / dependency 的 domain model
- [`docs/API_ADMIN_PIPELINE.md`](docs/API_ADMIN_PIPELINE.md) — Pipeline Admin API 參考
- [`docs/LOCAL_OPERATOR_SKILLS.md`](docs/LOCAL_OPERATOR_SKILLS.md) — 本機 Codex / Claude Code / OpenCode operator skills
- [`docs/LOCAL_DOCKER_DEV.md`](docs/LOCAL_DOCKER_DEV.md) — Docker local development 與 troubleshooting
- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) — PVE/LXC production deployment
- [`docs/RUNTIME_ADAPTERS.md`](docs/RUNTIME_ADAPTERS.md) — Worker runtime adapter contract
- [`docs/MAIN_AGENT_RUNTIME.md`](docs/MAIN_AGENT_RUNTIME.md) — Browser Main Agent runtime contract(目前非主要產品入口)

---

## 社群

- **Discord** — [Workship Discord](https://discord.gg/yufVHnh6Aa)。設計討論、使用問題、或單純想看別人怎麼用,都歡迎來聊。

---

## 授權

Apache-2.0。見 [`LICENSE`](LICENSE)。
