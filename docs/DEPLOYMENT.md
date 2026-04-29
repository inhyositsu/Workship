# Workship 部署指南(v0,Debian 12)

> 本文件是**實際把 Workship 跑起來**的 step-by-step。所有節點統一 Debian 12(bookworm)。
>
> Audience:單人 self-host,PVE host 是你擁有的實體 / VM。
> 對應 SPEC §4(部署)、§10(secrets)、§12(assets)。

---

## 0. 拓撲回顧

```
PVE host(bare metal Proxmox,Debian 12 底)
├── Workship VM(always-on,Debian 12)
│     ├── Node.js Workship service(port 3000,UI session auth)
│     ├── Workship Git Repos(bare git repos) under ~/.workship/repos/
│     ├── NFS exports from ~/.workship/exports/
│     ├── SSH key → 能連 PVE host 跑 qm 指令
│     └── SQLite DB at ~/workship/data/workship.db
└── Worker VMs(ephemeral,從 Debian 12 template clone)
      ├── cloud-init 注入 WORKSHIP_URL / TASK_ID / TASK_TOKEN
      └── /usr/local/bin/workship-bootstrap.sh 自動跑
```

---

## 1. PVE host 本身

**你已經有了**(Proxmox VE 裝好、bridge `vmbr0` 設好、能 SSH root)。跳過。

---

## 2. 建 Workship VM

### 2.1 在 Proxmox Web UI 上建 VM

- OS: Debian 12(Bookworm)cloud image(https://cloud.debian.org/images/cloud/bookworm/latest/)
- **CPU:type 必選 `host`(或至少 `x86-64-v3`)**—Claude CLI 內的 Bun runtime 需要 AVX,PVE 預設的 `kvm64` 會藏 AVX feature,claude 啟動就 SEGV
- **RAM:8 GB**—Bun 的 mimalloc RSS 起步就 3-4 GB;4GB 以下開 claude 直接 OOM
- Disk:20 GB(SQLite + Workship Git Repos 用;NFS 資源另計)
- Bridge:`vmbr0`(同 worker VMs)
- Cloud-init:設一個 user(e.g. `workship`,可 sudo,放你的 SSH pubkey)
- 記下 IP(例 `<workship-vm-ip>`)

> 既有 VM 要升級:
> ```bash
> # 在 PVE host
> qm set <vmid> --cpu host --memory 8192
> qm shutdown <vmid> && qm start <vmid>
> ```

### 2.2 Clone Workship 專案

```bash
ssh workship@<workship-vm-ip>
cd ~
git clone <your-workship-remote> workship
```

> 若 repo 還沒 push 到 remote,可以先從你 Mac scp 過來:
> ```
> # Mac
> rsync -av --exclude node_modules --exclude data \
>       /path/to/Workship/ workship@<workship-vm-ip>:~/workship/
> ```

### 2.3 跑 setup script

> ⚠️ **`node-pty` 是 native binding**(Live Terminal WS 用),Workship VM
> 第一次 `npm install` 前需先裝 build toolchain:
>
> ```bash
> sudo apt install -y build-essential python3
> ```
>
> 若 `setup-workship-vm.sh` 已含這兩個 package 可略過;否則 `npm install`
> 會在 `node-gyp rebuild` 階段失敗(找不到 `gcc` 或 `python`)。

Live Terminal WS 透過 worker runtime facade 的 `attachPty` 建立 `ssh -tt ... pct exec ... tmux attach-session`，
live agent spawn / stop / destroy 也經由 `server/worker_runtimes` 轉送到 PVE adapter。task terminal 固定起始尺寸 `160x40`，
live agent terminal 固定起始尺寸 `80x24` 並接受 client resize。

`settings.worker_runtime` 的 production 預設值是 `pve`。目前 registry 同時掛了 `pve` 與 `docker`；
Docker adapter 支援 `mode=manual`、`mode=implement` 與 `mode=plan`，可用來在本機跑完整 manual /
implementer task lifecycle。
Docker worker image 只 bake `worker-bootstrap-stub.sh`;每個 task 啟動時會從
Workship server 下載目前 repo 內的 `scripts/worker-bootstrap.sh` stage-2,跟 PVE
template 模型一致,因此一般 bootstrap 邏輯更新不需要重新 build image。

Mac 本機開發若要用 Docker worker 取代 PVE,不要切遠端 production runtime；請開本機
Workship server + 本機 git data plane,再把本機 settings 設成 Docker。完整流程見
[`docs/LOCAL_DOCKER_DEV.md`](LOCAL_DOCKER_DEV.md)。

Docker manual smoke image 與 script：

```bash
docker build -f docker/worker.Dockerfile -t workship-worker:manual .
scripts/smoke-runtime-manual
```

Implementer smoke script 需要明確允許的 disposable Workship Git Repo。先設定
`WORKSHIP_SMOKE_IMPLEMENTER_SAFE_REPO=<exact repo name>`，再用同名 `--repo`：

```bash
WORKSHIP_SMOKE_IMPLEMENTER_SAFE_REPO=disposable-repo \
  scripts/smoke-runtime-implementer --repo disposable-repo
```

```bash
bash ~/workship/scripts/setup-workship-vm.sh
```

做的事(詳見 script 內 comment):
- apt install node 20 / nfs / git / jq / ...
- `npm install --omit=dev`
- 建目錄 `~/.workship/{repos,exports}`、`~/workship/data`
- 生成 `~/.ssh/workship_pve`(Workship → PVE host 的 ssh key)
- `/etc/exports` 加一條 NFS export
- 安裝 `workship.service` systemd user unit
- 啟動服務

script 結束會印出 PVE setup 下一步。

### 2.4 加 SSH key 到 PVE host

setup script 尾段會印 ed25519 pub key。複製,貼到 PVE host:

```bash
# 從 Proxmox web UI 的 Shell(或你 Mac ssh root@pve)
mkdir -p /root/.ssh && chmod 700 /root/.ssh
echo '<pub key from setup output>' >> /root/.ssh/authorized_keys
chmod 600 /root/.ssh/authorized_keys
```

驗證:

```bash
# 從 Workship VM
ssh -i ~/.ssh/workship_pve root@<pve-host-ip> qm list
```

看到 VM list 表示通。

### 2.4.1 建立第一個 Browser UI admin

Workship UI 已有第一方 login/session/CSRF 保護。第一次啟動後若 DB 裡沒有
`ui_users`,瀏覽器開 `/login` 會顯示 first-admin setup form。建立後可用同一組
帳密登入 dashboard、tasks、projects、settings、credentials、chat、live-agents 等 UI。

也可以用一次性環境變數 bootstrap:

```bash
systemctl --user edit workship.service
```

加入:

```ini
[Service]
Environment=WORKSHIP_BOOTSTRAP_UI_USER=admin
Environment=WORKSHIP_BOOTSTRAP_UI_PASSWORD=<use-a-long-random-password>
```

重啟後 Workship 只會在 `ui_users` 為空時建立此帳號一次。建立完成後移除這兩個
`Environment=` 行並再次重啟,避免密碼長期留在 systemd user unit override。

Session cookie 名稱是 `workship_ui_session`,HttpOnly、SameSite=Lax、Path=/,
預設 TTL 7 天。可用 `WORKSHIP_UI_SESSION_TTL_SECONDS` 調整 TTL。若經 HTTPS
reverse proxy 對外提供,設定 `WORKSHIP_COOKIE_SECURE=1` 讓 cookie 加上 `Secure`。
瀏覽器 UI 的 POST/PUT/PATCH/DELETE form 需要 CSRF token；`/api/admin/*`、
`/api/tasks/:id/*`、`/git/*`、worker bootstrap script endpoints 不使用 UI session,
仍維持原本 Bearer/task-token auth。

建立 admin 後可到 `/account` 啟用 authenticator app TOTP 2FA。啟用流程可留空讓
Workship 產生新的 Base32 secret,也可貼入既有 authenticator secret；頁面會顯示
manual Base32 secret 與 `otpauth://` URI。輸入目前密碼與 6 位數 authenticator code
後才正式啟用。Recovery codes 只顯示一次,DB 只保存 hash；每組只能使用一次,
可在 `/account` 以目前密碼 + TOTP/recovery code 重新產生。停用 2FA 同樣需要目前
密碼 + TOTP/recovery code。TOTP 驗證依賴 VM 時鐘,請保持 NTP/time sync 啟用。

超出信任 LAN 或公開 reverse proxy 前必須提供 HTTPS termination。此 auth 層保護
Workship UI route,但 plain HTTP 不適合傳送密碼或 session cookie。

### 2.4.2 安裝本機 operator skills

如果你要用本機 Codex / Claude Code / OpenCode session 操作 Workship,必須在 operator
那台機器安裝 Workship operator skills。這些 skills 不是 worker CT 內的技能,
而是本機 AI operator 用來理解 Workship task / pipeline lifecycle 的操作契約。

Codex 安裝:

```bash
cd /path/to/Workship
scripts/install-codex-workship-skills
```

Claude Code 安裝:

```bash
cd /path/to/Workship
scripts/install-claude-workship-skills
```

OpenCode 安裝:

```bash
cd /path/to/Workship
scripts/install-opencode-workship-skills
```

安裝後設定:

```bash
export WORKSHIP_URL=http://localhost:3000
export WORKSHIP_ADMIN_TOKEN=<admin token>
```

遠端部署時把 `WORKSHIP_URL` 換成正式 HTTPS control-plane URL。完整說明見
[`docs/LOCAL_OPERATOR_SKILLS.md`](LOCAL_OPERATOR_SKILLS.md)。

### 2.5 Claude OAuth credential pool

Workship 把 Claude OAuth 切成 **N 個獨立 slot**(migration 010 預灌 10 個
空 slot),dispatcher 派 task 前 atomic 從池子挑一個 idle slot 綁到該
task;同一組 credential 任何時刻最多被一個 CT 持有,不會再出現多顆 CT
同時拿到 refreshToken v1 → Anthropic 單次消費 → 第二顆 401 的 race。

架構:

```
DB: credential_slots(10 筆,per-slot 獨立 claudeAiOauth session)
  ↑                           ↑
  admin 手動灌入(/credentials UI)   CT destroy 前 pullback 寫回所屬 slot
                               (dispatcher.pullCredentials)
                              ↓
  CT spawn: dispatcher.checkout(slot) → GET /api/tasks/:id/credentials
  → /home/worker/.claude/.credentials.json
```

Slot 在 CT 執行期間若 claude CLI 自己 rotate,destroy 前 pullback 會把
最新 `.credentials.json` 寫回該 slot。**不再**有 Workship 自身的 claude
登入、也不再有 systemd refresh timer(相關 unit 檔 0.x → 010 已刪)。

#### 2.5.1 關閉舊的 refresh timer(若之前有裝過)

舊版 Workship 曾跑一個 user-level systemd timer 每 4h 用 Workship 本機
claude 刷 token。新架構下 Workship 完全不持有 credentials,該 timer 不
再需要:

```bash
# 在 Workship VM
systemctl --user list-timers | grep claude   # 找出舊的 timer 名稱
systemctl --user disable --now <舊 timer 名>  # 若存在就關掉
rm -f ~/.config/systemd/user/*claude*refresh*
systemctl --user daemon-reload
```

#### 2.5.2 產生 N 組獨立 Claude Max session

每個 slot 都要獨立 OAuth session。最簡單的做法:在任一台有瀏覽器的機器
(Mac、雲端 VM、任何 ephemeral 環境皆可)跑:

```bash
# 每執行一次就產出一組 credentials
rm -rf ~/.claude/.credentials.json
claude          # 走 OAuth 登入;完成後退出
cat ~/.claude/.credentials.json   # 這就是要灌進 slot 的 JSON 物件
```

把整份 JSON 物件(含 `claudeAiOauth` 鍵)複製下來,重複 N 次(想要幾個
並發 CT 就灌幾組)。**不可**把同一組 credentials 貼進多個 slot;那等於
又退回共用 refreshToken 的老 race。

#### 2.5.3 在 Workship `/credentials` UI 貼入

- 開 Workship(SSH tunnel `http://127.0.0.1:3000/credentials`)
- 對每個 `empty` slot 點「上傳 / 覆寫」,貼入 §2.5.2 產出的 JSON
- 儲存後 slot 應變成 `idle`、`expiresAt` 顯示正確時間

也可以透過 admin API:

```bash
curl -H "Authorization: Bearer $WORKSHIP_ADMIN_TOKEN" \
     -H "Content-Type: application/json" \
     -X POST http://127.0.0.1:3000/api/admin/credentials/1 \
     --data '<貼 credentials JSON 物件>'
```

驗證:

```bash
sqlite3 ~/workship/data/workship.db "SELECT id,status,expires_at FROM credential_slots ORDER BY id"
```

應看到至少一筆 `status=idle`,`expires_at` 為未來 ms 時戳。

#### 2.5.4 slot 失效處理

若某個 slot 的 claude 在 CT 內 rotate 時遇到 Anthropic 端 401(帳號被他處
登入踢掉、refreshToken 被消耗等),pullback 寫回的 JSON 就算 parse OK 也
實際失效。目前偵測靠人工:看到該 slot 被派工的 task 反覆 fail,上
`/credentials` 點「標記 dead」,再灌一組新 credentials 覆蓋(狀態
`dead` → `idle`)。

#### 2.5.5 Workship 重啟後的 session

Slot 資料住在 `credential_slots` 表(sqlite),重啟不受影響。Workship 自身
**不再**需要 `claude` CLI 或 `~/.claude/.credentials.json` 檔案。

### 2.6 Codex credential pool

Codex backend 使用獨立 pool:`codex_credential_slots`。每個 slot 存一份
Codex CLI 的 `~/.codex/auth.json`,由 dispatcher 在
`settings.worker_backend=codex` 的 implementer task 派工前 checkout。

產生 slot:

```bash
# 每個 slot 用獨立 CODEX_HOME,不要用同一個 ~/.codex 反覆 logout/login。
mkdir -p ~/.codex-slot1
CODEX_HOME=~/.codex-slot1 codex login --device-auth
cat ~/.codex-slot1/auth.json
```

把整份 JSON 貼到 Workship `/codex-credentials` UI。不要把同一份
`auth.json` 貼進多個 slot;多 CT 併發時應使用多個獨立登入/session。
產下一組時改用新的目錄,例如 `~/.codex-slot2`。不要用 `/logout` 或刪除
同一份 auth 來輪替,那可能 revoke 前一個 slot 的 refresh token。

切換新 implementer task 使用 Codex:

```text
/settings
worker_backend = codex
worker_codex_model = gpt-5.4
```

切換新 planner task 使用 Codex:

```text
/settings
planner_backend = codex
planner_codex_model = gpt-5.5
```

---

## 3. 建 PVE Worker LXC Template

Worker 是 LXC container(不是 VM)。從一個預先 bake 的 CT template clone
出來,cold start 3-5s、disk 共用 base template(per-CT 只寫 delta)。

### 3.1 下載 Debian 12 LXC template 壓縮檔

```bash
# 在 PVE host
pveam update
pveam available | grep debian-12-standard
# 挑最新版(例如 debian-12-standard_12.7-1_amd64.tar.zst)
pveam download local debian-12-standard_12.7-1_amd64.tar.zst
```

### 3.2 建「待轉 template」的 worker-base CT

PVE Web UI → Create CT,或命令列:

```bash
# 在 PVE host,以 CTID 9000 為例
pct create 9000 local:vztmpl/debian-12-standard_12.7-1_amd64.tar.zst \
    --hostname worker-base \
    --cores 4 --memory 8192 --swap 512 \
    --rootfs local-lvm:30 \
    --net0 name=eth0,bridge=vmbr0,ip=dhcp \
    --features mount=nfs,nesting=1 \
    --unprivileged 1 \
    --ostype debian \
    --password <你設一個臨時密碼>  # 之後會清掉
pct start 9000
```

> `--features mount=nfs` 讓 CT 能掛 NFS;`nesting=1` 讓 systemd 正常跑。
> 兩個都設在 **template 層級**,以後 clone 的 CT 會繼承。

### 3.3 裝 worker 需要的套件

```bash
# 從 Workship VM 連進 worker-base(透過 PVE)
ssh root@<pve-host> pct enter 9000

# CT 裡面:
apt-get update
apt-get install -y \
    git tmux curl jq nfs-common rsync \
    ca-certificates gnupg \
    openssh-client sudo

# Node 20
curl -fsSL https://deb.nodesource.com/setup_20.x | bash -
apt-get install -y nodejs

# gh CLI(worker 不直接呼叫 github API,但 claude 可能想用)
curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
    | dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
    > /etc/apt/sources.list.d/github-cli.list
apt-get update
apt-get install -y gh

# Agent CLIs — 用 npm 裝
npm install -g @anthropic-ai/claude-code
npm install -g @openai/codex

# 如果 global root 不是預設值,用 exact package root 覆蓋
# export WORKSHIP_CLAUDE_PACKAGE_ROOT=/usr/lib/node_modules/@anthropic-ai/claude-code
# export WORKSHIP_CODEX_PACKAGE_ROOT=/usr/lib/node_modules/@openai/codex

# 驗證 CLI 都在 PATH 上
claude --version
codex --version

# 建立 worker user
useradd -m -s /bin/bash worker
usermod -aG sudo worker        # 若需要 sudo 權限
```

### 3.4 放入 bootstrap stub + systemd unit

Template 只需要 bake **stage-1 stub**(~18 行)。stage-2 的完整 bootstrap
在 Workship 的 repo,CT 開機時由 stub 動態 curl 下來。所以 bootstrap 邏輯
改動**不用重 bake template**。

```bash
# 仍在 worker-base CT 裡

# Stage-1 stub(bake 進 template,之後不太動)
curl -fsSL http://<workship-vm-ip>:3000/scripts/worker-bootstrap-stub.sh \
    > /usr/local/bin/workship-bootstrap.sh
chmod +x /usr/local/bin/workship-bootstrap.sh
# 內容:讀 /etc/workship-task.env 的 WORKSHIP_URL/TASK_ID/TASK_TOKEN →
#       curl $WORKSHIP_URL/scripts/worker-bootstrap.sh → exec bash

# systemd unit
curl -fsSL http://<workship-vm-ip>:3000/scripts/workship-bootstrap.service \
    > /etc/systemd/system/workship-bootstrap.service
systemctl enable workship-bootstrap.service
```

> **不要**在 template 裡 bake `/home/worker/.claude/.credentials.json`—
> stage-2 bootstrap 會在 task 啟動時從 Workship fetch 當下的 token,template
> bake 舊的會因 refresh_token rotation 在 race 當下失效(見 §2.5)。
> 若之前 bake 過,記得:
> ```bash
> # 在 PVE host
> pct mount 9000
> rm -f /var/lib/lxc/9000/rootfs/home/worker/.claude/.credentials.json
> pct unmount 9000
> ```

### 3.5 env 注入機制(參考)

LXC 不走 cloud-init,env 塞進 CT 的機制 (實際由 runtime facade 觸發的 PVE adapter 實作, 行為不變):

```
Workship spawn 流程(pve.js 已實作)
──────────────────────────────────────
1. pvesh get /cluster/nextid              → 拿到新 CTID
2. pct clone <template> <new-ctid>        → 快速 COW clone
3. ssh 寫 /tmp/ws-<ctid>-task.env 到 PVE host
4. pct push <ctid> /tmp/...env /etc/workship-task.env --perms 0600
5. rm /tmp/...env
6. pct start <ctid>
   └─ CT 裡 systemd 讀 /etc/workship-task.env → 跑 bootstrap.sh
```

### 3.6 清理 + 轉 template

```bash
# 在 worker-base CT 裡
apt-get clean
rm -rf /var/lib/apt/lists/*
# 清任何敏感:history / ssh host keys 等
truncate -s 0 ~/.bash_history
rm -f /etc/ssh/ssh_host_*
# 離開 CT
exit
```

```bash
# 在 PVE host
pct stop 9000
pct set 9000 --template 1       # 標記為 template
```

**記下 CTID(`9000`),填進 Workship `settings.pve_template_id`**。

### 3.7 Workship 端驗證

```bash
# 在 Workship VM
ssh -i ~/.ssh/workship_pve root@<pve-host-ip> 'pct list | head -5'
# 應該看到 CT 9000 標記為 template
```

---

## 4. Workship 首次設定

### 4.1 連進 Web UI

```bash
# 正式部署：Caddy/HTTPS reverse proxy
# 瀏覽器打開 https://workship.example.com:8443

# 本機維護 fallback：從 Mac 建 SSH tunnel
ssh -L 3000:localhost:3000 <workship-user>@<workship-vm-ip>
# 然後瀏覽器打開 http://localhost:3000
```

瀏覽器會先進 `/login`。第一次使用時建立 admin；之後 dashboard 與所有 UI POST
form 都需要有效 session 與 CSRF token。若帳號已啟用 TOTP,密碼登入後會先進
`/login/2fa`,完成 authenticator code 或 recovery code 驗證後才建立 UI session。

`server/index.js` 的 HTTP listener 預設只綁 `127.0.0.1`。若正式部署需要讓 Caddy
或其他 reverse proxy 直接連到 Workship，請明確設定 `WORKSHIP_BIND`，並維持 HTTPS
termination；不要依賴未設定時的公開 bind fallback。

正式部署建議把 `workship.service` 綁在 `127.0.0.1:3000`，只讓 Caddy 對外公開
HTTPS。CT、Main session、iPhone/Web UI 的 control-plane URL 統一使用
`https://workship.example.com:8443`；不要把 `http://<workship-vm-ip>:3000` 注入 CT。

### 4.2 Settings 填上

| Key | Value |
|---|---|
| `pve_host` | `root@<pve-host-ip>`(PVE host ssh 目標) |
| `pve_user` | `root` |
| `pve_template_id` | `9000`(剛 convert 的 template VMID) |
| `workship_nfs_base` | `/home/<workship-user>/.workship/exports` |
| `workship_base_url` | `https://workship.example.com:8443` |
| `worker_git_base_url` | `http://<workship-vm-ip>:9418` |
| `github_owner` | `<your-github-org>` |
| `worker_backend` | `claude` 或 `codex`(只影響新 implementer task) |
| `planner_backend` | `claude` 或 `codex`(只影響新 planner task) |
| `worker_codex_model` | 例如 `gpt-5.4` |
| `planner_codex_model` | 例如 `gpt-5.5` |

### 4.3 登錄 Workship Git Repos

`/repos` 頁新增 Workship 要管理的 Git Repo。`/mirrors` 仍是相容 alias,但產品語彙應使用 Git Repos。

從 Git URL clone:
- Name: `ExampleRepo`
- Git URL: `git@github.com:<your-github-org>/ExampleRepo.git`
- Default branch: `main`
- PAT:貼你的 GitHub PAT(一次使用,立即清除)

Workship 會 `git clone --mirror` 到 `~/.workship/repos/ExampleRepo.git`,完成後清 PAT。

Docker local 使用者也可以在 `/repos` 建立空 Git Repo,再直接把 Workship 當本機 Git remote:

```bash
git remote add workship http://localhost:9418/ExampleRepo.git
git push workship main
```

Workship 產生新的 commit 後,日常同步再執行:

```bash
git pull --ff-only workship main
git push workship main
```

Docker Compose 預設將 `9418` 綁到 `127.0.0.1` 並設定
`WORKSHIP_GIT_ALLOW_ANON=1`,所以本機使用者不需要帳號密碼。正式 VM 部署不要開
匿名 Git;worker 仍應走 task token。

### 4.3a 啟用獨立 git-http service (資料平面)

`workship-git-http.service` 會將 git transport 拆出主 HTTP API process，避免
Workship 主服務重啟時中斷 worker 的 push/fetch。它會讀取
`settings.git_mirror_port`（預設 `9418`）後，提供 `git-http-backend` smart HTTP。

```bash
# setup-workship-vm.sh 會預先安裝與啟用；你也可手動重跑：
mkdir -p ~/.config/systemd/user
cp ~/workship/scripts/workship-git-http.service ~/.config/systemd/user/workship-git-http.service
systemctl --user daemon-reload
systemctl --user enable --now workship-git-http.service
systemctl --user status workship-git-http.service
```

啟用後必須把 worker payload 的 git base 指到獨立 service，而不是 Express fallback。
同時確認 worker callback/bootstrap 的 control plane 走 HTTPS：

```bash
cd ~/workship
node -e 'const {db}=require("./server/db"); const s=db.prepare("INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"); s.run("workship_base_url","https://workship.example.com:8443"); s.run("worker_git_base_url","http://<workship-vm-ip>:9418")'
systemctl --user restart workship.service
ss -ltnp | grep -E ':3000|:8443|:9418'
```

驗證標準：

- `workship.service` 只跑 control plane：`server/index.js`，正式部署監聽 `127.0.0.1:3000`。
- 若要對外或走 LAN / tailnet，必須明確設定 `WORKSHIP_BIND`，不要依賴隱含預設。
- Caddy 對外提供 `https://workship.example.com:8443`，reverse proxy 到 `127.0.0.1:3000`。
- `workship-git-http.service` 跑 data plane：`scripts/workship-git-http-service.js`，監聽 `:9418`。
- `settings.workship_base_url` 必須是 CT 可連到的 HTTPS URL，例如 `https://workship.example.com:8443`。
- `settings.worker_git_base_url` 必須是 `http://<workship-vm-ip>:9418`。
- 任一 CT payload 的 `repos[].workship_mirror_url` 與 `git_rewrites[].to` 都必須是 `:9418`，不能是 `:3000/git`。
  任一 CT env 的 `WORKSHIP_URL` 必須是 `https://workship.example.com:8443`，不能是 `http://<workship-vm-ip>:3000`。

回滾方式（保留 Express `/git/*` fallback）:

```bash
systemctl --user disable --now workship-git-http.service
# UI 設定:
#   worker_git_base_url = 空字串 (或 http://<workship-vm-ip>:3000/git)
```

### 4.4 登錄 NFS assets(若需要)

`/assets` 頁,新增:
- Name: `LightRealmClient`
- Host path: `/home/<workship-user>/.workship/exports/LightRealmClient`

**先手動**把資料 rsync 到該路徑。Sync 按鈕的實作留 Phase 0.7。

### 4.5 建第一個 role

`/roles` 頁 → New Role。名稱例 `full-stack`。Prompt body 貼你現有的
`~/Dev/ExampleProject/prompts/example.md` 內容。

---

## 5. 跑第一個 task(v0.4 可驗證階段)

1. `/tasks/new`
2. Title 填描述
3. Role 選你剛建的
4. Repos JSON 先空(或填單一 repo name)
5. Plan 貼任何 markdown
6. 「儲存為草稿」
7. 到詳情頁「送出並派工」
8. 觀察 `systemctl --user -u workship -f` journal,看到 `[dispatcher]` + `[pve MOCK]` log
9. Task status 會從 queued → dispatching → running
10. (Phase 0.5 開始才會真 spawn VM;v0.4 只 log)

---

## 6. 升級流程

```bash
# 在 Workship VM
cd ~/workship
git pull
npm install --omit=dev
systemctl --user restart workship.service
```

Migration 自動跑(`db.js` 啟動時檢查 `_migrations` 表)。

### 升級什麼時候要動 template

大多數 server / bootstrap 改動**不用**動 template—stage-2 bootstrap 和
`worker-claude-settings.json`、`main-role.md` 都由 Workship HTTP serve,下個
CT clone 就吃新版。

要重 bake template 的情境:
- `scripts/worker-bootstrap-stub.sh` 改了(stage-1,~18 行很少動)
- `scripts/workship-bootstrap.service` systemd unit 改了
- CT 內預裝的套件版本要升(apt / npm)
- Claude CLI 版本要升(`npm i -g @anthropic-ai/claude-code@latest`)
- Codex CLI 版本要升(`npm i -g @openai/codex@latest`)

重 bake 流程(簡化):
```bash
# PVE host
pct mount 9000
# 替換 stub / service / 做 apt/npm 升級 via chroot
pct unmount 9000
# 或 pct clone 9000 9001 臨時 → 改完 → 標回 template,舊的 destroy
```

### Credential pool 維運

- 每個 slot 獨立 OAuth session;refreshToken 幾個月才過期,中間靠 CT 內
  claude 自然 rotate、destroy 前 pullback 寫回 slot
- 某個 slot 反覆 fail(CT 內 claude 遇 401) → `/credentials` 點「標記 dead」,
  再上傳一組新 credentials 覆蓋
- 想知道目前可派工的併發上限:`/credentials` 上方會秀 idle / in-use /
  empty / dead 數量;idle+in-use 就是 pool 有效容量

---

## 7. 常見問題

### NFS mount 權限爆炸
Worker VM `mount -t nfs` 失敗 → 檢查 Workship VM `/etc/exports` 有沒有對應 CIDR,`sudo exportfs -ra` 重載。

### SSH to PVE 斷了
`ssh -i ~/.ssh/workship_pve root@pve` 被拒 → 檢查 PVE host `authorized_keys` 行尾有沒有換行、key 格式對不對。

### Dispatcher 沒反應
`journalctl --user -u workship -n 100` 看 error。常見:
- `pve_host` / `pve_template_id` 沒填 → v0.4 會 mock 但 v0.5 會 error out
- 放了但 ssh 連不通 → 會 log error 標 task failed

### PAT 塞進去 Workship 會不會洩漏?
見 SPEC §10。只存 Node process 記憶體,30 min TTL 後清。Workship VM 被入侵 + 記憶體 dump 才會外洩。未上傳任何動作不做 GitHub I/O。

---

## 8. 之後要做(Roadmap 對照)

本文件覆蓋到 Phase 0.5 為止(真 PVE 控制)。之後:

- **Phase 0.6**:`/repos` 頁真能 clone/fetch(設 git-http-backend,把 ~/.workship/repos 開 HTTP;`/mirrors` 是相容 alias)
- **Phase 0.7**:`/assets` 的 sync button 真跑 rsync hook
- **Phase 0.8**:Worker callback API `/api/tasks/:id` payload 真 assemble
- **Phase 0.85**:Publish to GitHub 真做(push + gh pr create)
- **Phase 0.9**:E2E

Each phase 會回頭改對應 script / doc / code。
