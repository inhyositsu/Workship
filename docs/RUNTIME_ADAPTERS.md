# Runtime Adapters

這份文件是對外的 worker runtime adapter 合約。它描述 Workship 目前的 facade 行為，以及新增 runtime adapter 時必須維持的邊界與相容性。

如果你只是在維護 `server/worker_runtimes/` 內部實作，請先看 `server/worker_runtimes/README.md`；如果你要新增 Incus、SSH Docker、cloud VM、Kubernetes 之類的 backend，請以本文件為準。

## Overview

Workship 不直接讓 dispatcher 或 route handler 呼叫某個 adapter 實作；它們先經過 `server/worker_runtimes/index.js` 這個 facade，再由 facade 依 `settings.worker_runtime` 與 runtime ref 導向實際 backend。

目前 registry 內有兩個 runtime：

- `pve`
- `docker`

Facade 的責任是：

- 提供 runtime 選擇與 capability 查詢。
- 把 task lifecycle、live agent、PTY、檔案讀取、start/stop/destroy、recovery 呼叫轉給正確 backend。
- 保留既有 runtime reference 的 routing 語意，避免 cleanup 或 PTY 因設定切換而跑到錯的 backend。

## Facade API

`server/worker_runtimes/index.js` 對外的既有名稱如下：

- `selectedRuntime()`
- `getRuntime(id?)`
- `listRuntimes()`
- `capabilities(id?)`
- `spawnTask(task)`
- `spawnLiveAgent(spec)`
- `spawnMainAgent(spec)`
- `exec(runtimeId, argv, opts?)`
- `attachPty(runtimeId, spec)`
- `readFile(runtimeId, path, opts?)`
- `stop(runtimeId)`
- `start(runtimeId)`
- `destroy(runtimeId)`
- `isRunning(runtimeId)`
- `recoverStuckRuntime(runtimeId)`
- `supportsLiveAgent(id?)`
- `supportsMainAgent(id?)`

### Runtime selection

- `selectedRuntime()` 會依 `settings.worker_runtime` 回傳目前選中的 runtime。
- `getRuntime(id?)` 會回傳 registry 內的 runtime。
- `listRuntimes()` 會列出所有 runtime，並標記哪一個是 selected。
- `capabilities(id?)` 與 `supportsLiveAgent(id?)` / `supportsMainAgent(id?)` 會以目前 runtime 或指定 runtime 為準。

### Capability gating

Facade 會在呼叫前檢查 capability，避免把不支援的操作送進 backend。

Capability keys：

- `supportsTask`
- `supportsLiveAgent`
- `supportsMainAgent`
- `supportsImplementer`
- `supportsPty`
- `supportsRootfsWrite`
- `supportsMounts`
- `supportsExec`

目前 `spawnTask(task)` 會要求 selected runtime 支援 `supportsTask`。
`spawnLiveAgent(spec)` 會要求 `supportsLiveAgent`。
`spawnMainAgent(spec)` 會要求 `supportsMainAgent`。
`exec(runtimeId, argv, opts?)` 會要求 `supportsExec`。
`attachPty(runtimeId, spec)` 會要求 `supportsPty`。

## Runtime Ids

runtime ref 有兩種常見型態：

- 純 runtime instance id，例如 `12345` 或容器名稱。
- 前綴格式，例如 `docker:workship-task-abc12345`。

Facade 會先解析 prefix，再把操作送到對應 backend。這樣即使 `settings.worker_runtime` 之後改了，cleanup、PTY、exec 仍然能沿用原本的 backend。

特殊前綴 `runtime:instance` 的語意是「backend prefix + instance id」。

`template:<id>` 是目前 recovery 路徑的特殊 case，只在 `recoverStuckRuntime()` 中保留作為 template-level cleanup 的語意。

## Lifecycle

### Task spawn

`spawnTask(task)` 是 worker runtime 進入 task lifecycle 的起點。dispatcher 會先選 runtime，再透過 facade spawn task，最後把回傳的 runtime id 寫回 task record。

`spawnTask()` 只負責把 task 交給 runtime；它不直接操作 GitHub，也不應該把 worker 變成可以接觸 GitHub credentials 的執行環境。

### Live agent

`spawnLiveAgent(spec)` 是專門給 live agent / live terminal 類工作流程的入口。只有 capability 顯示支援 live agent 的 runtime 才能接受。

目前 PVE adapter 支援 live agent；Docker adapter 支援 Main Agent，但不支援 live agent。

### Exec / PTY / file reads

- `exec(runtimeId, argv, opts?)` 是 argv-array based。
- `attachPty(runtimeId, spec)` 是 attach 到既有 runtime 的互動式終端。
- `readFile(runtimeId, path, opts?)` 是 runtime-aware file read helper。

`exec()` 的 `argv` 必須是陣列。這是目前 facade 與 adapter 的共同約束。

### Stop / start / destroy / running

- `stop(runtimeId)`：暫停或停止 runtime。
- `start(runtimeId)`：啟動 runtime。
- `destroy(runtimeId)`：刪除 runtime。
- `isRunning(runtimeId)`：查詢 runtime 是否仍在執行。

Dispatcher 與 route handler 都應該透過 facade 做這些操作，不要直接碰 adapter。

### Cleanup / recovery

`recoverStuckRuntime(runtimeId)` 是給 dispatcher 的啟動恢復與卡死狀態清理入口。它處理的是「dispatch 過程中斷」這類基礎設施級問題，不是品質修正。

目前的設計重點是：

- 釋放半完成 runtime。
- 保留原始 backend routing。
- 讓 task 回到可重新 dispatch 的狀態。

## Current adapter behavior

### PVE

PVE adapter 是目前 production default runtime。

現況行為重點：

- `spawnTask(task)` 直接委派給 `server/pve.js`。
- `spawnLiveAgent(spec)` 直接委派給 `server/pve.js`。
- `exec()` 使用 `pct exec`。
- `readFile()` 目前以 `exec(['cat', path])` 實作。
- `attachPty()` 透過 `ssh -tt ... pct exec ... tmux attach-session` 建立互動終端。
- `supportsLiveAgent` 為 `true`。
- `supportsMainAgent` 為 `false`。
- `supportsPty`, `supportsExec`, `supportsMounts`, `supportsRootfsWrite` 都為 `true`。

PVE 的 PTY spec 目前有兩種預設：

- task：`160x40`，`resizePolicy: fixed`
- live：`80x24`，`resizePolicy: client`

### Docker

Docker adapter 是本機 manual / implementer 路徑。

現況行為重點：

- `spawnTask(task)` 支援 `manual`, `implement`, `plan`。
- `supportsLiveAgent` 為 `false`。
- `supportsMainAgent` 為 `true`。
- `supportsImplementer` 為 `true`。
- `supportsPty` 與 `supportsExec` 為 `true`。
- `supportsRootfsWrite` 為 `false`。
- `spawnTask()` 會把 runtime ref 存成 `docker:<container-name>`。
- `attachPty()` 先走 `docker exec -it -u worker ... tmux attach-session`，若本機 PTY 不可用，會 fallback 到 tmux polling bridge。
- `docker_worker_image` / `WORKSHIP_DOCKER_WORKER_IMAGE` 決定 `docker run` 的 worker image；沒有設定時仍回退到 `workship-worker:manual`。
- `docker_network` / `WORKSHIP_DOCKER_NETWORK` 會在設定時加上 `--network`，讓 Compose quick start 的 worker / enrollment container 進入同一個網路。

Docker runtime 只負責 worker 容器生命週期與 worker bootstrap，不應被拿來提供 GitHub credential。

## Security model

新增 runtime adapter 必須維持以下邊界：

- dispatcher / route handler 只呼叫 facade，不直連 adapter。
- worker 不持有 GitHub credentials。
- token / credential plane 不可混用。
- runtime adapter 不應繞過 Workship 的 task auth 或 admin auth。
- 如果 runtime 需要 host-side mounts、CLI packages 或外部憑證，必須明確界定來源與用途。

對外文件的最低要求是：adapter 必須尊重 Workship 的 credential separation，而不是把 host 上的開發工具或帳號直接暴露給 worker。

## Adapter checklist

新增 runtime 時，至少要確認以下項目：

1. 在 `server/worker_runtimes/index.js` registry 註冊 runtime。
2. 提供 `id`、`label` 與 `capabilities`。
3. 實作 facade 要求的 runtime methods。
4. 正確處理 prefixed runtime ref，例如 `runtime:instance`。
5. 保持 `supportsTask`、`supportsLiveAgent`、`supportsMainAgent`、`supportsImplementer`、`supportsPty`、`supportsRootfsWrite`、`supportsMounts`、`supportsExec` 的語意一致。
6. 不讓 worker 取得 GitHub credentials。
7. 讓 cleanup / recovery 可以在 runtime 設定變動後仍路由回原 backend。
8. 若 PTY 有固定尺寸或 resize policy，明確記錄。
9. 若 `readFile()` 不是原生檔案讀取，需明確說明實作方式。

## Test checklist

這份變更本身不要求新增 runtime tests，但新增或修改 adapter 時，至少要確認：

- docs 與 runtime 介面名稱一致。
- selected runtime 與 capability gating 的行為沒有被誤解。
- PTY / exec / recovery 的路由語意仍與 facade 相符。
- `npm test` 與 `npm run lint:style` 保持通過。

對文件變更而言，`docs/RUNTIME_ADAPTERS.md`、`server/worker_runtimes/README.md`、`README.md` 的連結與描述要一致。

## Limitations

- 這份文件描述的是目前與合約之間的交集，不保證所有 backend 都已實作完整。
- `pve` 與 `docker` 目前仍是已知 runtime；其他 backend 需要自行補齊同一個 facade contract。
- 某些 adapter 行為仍帶有 PVE / Docker-specific 細節，這些屬於目前實作，不是所有 runtime 都必須複製的理想狀態。
- 本文件不改 runtime 行為，也不引入新 API。
