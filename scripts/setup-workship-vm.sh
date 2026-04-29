#!/usr/bin/env bash
# setup-workship-vm.sh — one-shot installer for Debian 12 Workship VM.
#
# 設計為 idempotent:重跑一次不會壞東西。每個階段先檢查狀態,已完成
# 就 skip。
#
# 執行環境:Debian 12(bookworm),user 有 sudo 權限。
# 執行方式:
#     curl -fsSL <raw-url>/scripts/setup-workship-vm.sh | bash
#   或
#     git clone https://github.com/<you>/Workship ~/workship
#     bash ~/workship/scripts/setup-workship-vm.sh
#
# 本腳本做的事:
#   1. apt install 必要套件(nodejs / nfs-kernel-server / git / jq / ssh)
#   2. 下載並安裝 Node 20(若 apt 版不夠新)
#   3. 建立目錄結構(~/.workship/{repos,nfs-exports})
#   4. 生成 ssh key(連 PVE host 用)
#   5. 安裝 systemd user unit
#   6. 設定 NFS exports 預設值
#   7. 印出下一步:貼 ssh public key 到 PVE host、注入 PVE 設定到 Web UI

set -euo pipefail

log()  { echo -e "\033[1;34m[setup]\033[0m $*"; }
warn() { echo -e "\033[1;33m[warn]\033[0m  $*"; }
die()  { echo -e "\033[1;31m[err]\033[0m   $*" >&2; exit 1; }

# ---- sanity check ----------------------------------------------------
if ! grep -q 'ID=debian' /etc/os-release 2>/dev/null; then
  warn "not running on Debian — proceeding anyway but some steps may need tweaking"
fi

if [[ $EUID -eq 0 ]]; then
  die "run as a regular user with sudo; do not run as root"
fi

WORKSHIP_HOME="${WORKSHIP_HOME:-$HOME/workship}"
WORKSHIP_DATA="${WORKSHIP_DATA:-$HOME/.workship}"

# ---- 1. apt install --------------------------------------------------
log "installing apt packages"
sudo apt-get update -qq
sudo apt-get install -y --no-install-recommends \
    ca-certificates curl git jq \
    nfs-kernel-server \
    build-essential \
    openssh-client

# ---- 2. Node 20 (NodeSource) -----------------------------------------
if ! command -v node >/dev/null 2>&1 || [[ $(node -v | sed 's/v\([0-9]\+\).*/\1/') -lt 20 ]]; then
  log "installing Node 20 from NodeSource"
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt-get install -y --no-install-recommends nodejs
else
  log "Node >=20 already installed: $(node -v)"
fi

# ---- 3. Workship repo + npm install ---------------------------------
if [[ ! -d "$WORKSHIP_HOME/.git" ]]; then
  die "expected Workship clone at $WORKSHIP_HOME — clone first, then re-run"
fi

log "running npm install"
cd "$WORKSHIP_HOME"
npm install --omit=dev

# ---- 4. Data dirs ----------------------------------------------------
log "creating data dirs under $WORKSHIP_DATA"
mkdir -p "$WORKSHIP_DATA/repos"        # Workship Git Repos
mkdir -p "$WORKSHIP_DATA/exports"      # NFS exports root
mkdir -p "$WORKSHIP_HOME/data"         # SQLite DB

# ---- 5. SSH key for PVE control -------------------------------------
SSH_KEY="$HOME/.ssh/workship_pve"
if [[ ! -f "$SSH_KEY" ]]; then
  log "generating ssh key for PVE control ($SSH_KEY)"
  mkdir -p "$HOME/.ssh"
  chmod 700 "$HOME/.ssh"
  ssh-keygen -t ed25519 -N '' -f "$SSH_KEY" -C "workship@$(hostname)"
else
  log "ssh key already exists at $SSH_KEY"
fi

# ---- 6. NFS exports --------------------------------------------------
if ! grep -q "^$WORKSHIP_DATA/exports" /etc/exports 2>/dev/null; then
  log "adding NFS export entry"
  # Export to the local /24 subnet by default — caller should tighten
  # if their bridge CIDR differs.
  LOCAL_CIDR=$(ip -o -f inet addr show scope global | awk '{print $4}' | head -1)
  LOCAL_NET=${LOCAL_CIDR:-192.168.1.0/24}
  echo "$WORKSHIP_DATA/exports $LOCAL_NET(ro,sync,no_subtree_check,no_root_squash)" \
      | sudo tee -a /etc/exports
  sudo exportfs -ra
  sudo systemctl enable --now nfs-kernel-server
else
  log "NFS export already configured"
fi

# ---- 7. systemd user units --------------------------------------------
UNIT_DIR="$HOME/.config/systemd/user"
mkdir -p "$UNIT_DIR"
cat > "$UNIT_DIR/workship.service" <<EOF
[Unit]
Description=Workship web service
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$WORKSHIP_HOME
ExecStart=/usr/bin/node $WORKSHIP_HOME/server/index.js
Restart=on-failure
RestartSec=3
Environment=NODE_ENV=production

[Install]
WantedBy=default.target
EOF

if [[ -f "$WORKSHIP_HOME/scripts/workship-git-http.service" ]]; then
  cp "$WORKSHIP_HOME/scripts/workship-git-http.service" "$UNIT_DIR/workship-git-http.service"
  chmod 644 "$UNIT_DIR/workship-git-http.service"
  log "installed workship-git-http.service systemd unit"
else
  warn "workship-git-http.service not found in $WORKSHIP_HOME/scripts, skip installing git transport service"
fi

systemctl --user daemon-reload
systemctl --user enable workship.service
if [[ -f "$UNIT_DIR/workship-git-http.service" ]]; then
  systemctl --user enable workship-git-http.service
fi

log "enabling lingering so service stays up after ssh exit"
sudo loginctl enable-linger "$USER" || warn "enable-linger failed (try: sudo loginctl enable-linger $USER)"

# 啟動服務(第一次)
systemctl --user restart workship.service
if [[ -f "$UNIT_DIR/workship-git-http.service" ]]; then
  systemctl --user restart workship-git-http.service
fi
sleep 2
if systemctl --user --no-pager status workship.service | grep -q "Active: active"; then
  log "workship.service started OK"
else
  warn "workship.service did not start cleanly; check: journalctl --user -u workship -n 50"
fi
if [[ -f "$UNIT_DIR/workship-git-http.service" ]]; then
  if systemctl --user --no-pager status workship-git-http.service | grep -q "Active: active"; then
    log "workship-git-http.service started OK"
  else
    warn "workship-git-http.service did not start cleanly; check: journalctl --user -u workship-git-http -n 50"
  fi
fi

# ---- 8. 印出下一步 ---------------------------------------------------
cat <<NEXT

═══════════════════════════════════════════════════════════
Workship VM setup 完成

下一步:

1. 把這台 Workship VM 的 ssh public key 加到 PVE host 的
   /root/.ssh/authorized_keys:

   Workship pub key:
   --------------------------------------------------------
$(cat "$SSH_KEY.pub")
   --------------------------------------------------------

   在 PVE host 執行(或透過 Proxmox web UI 的 shell):
     mkdir -p /root/.ssh && chmod 700 /root/.ssh
     echo '<pub key above>' >> /root/.ssh/authorized_keys
     chmod 600 /root/.ssh/authorized_keys

2. 驗證從 Workship 能 ssh 進 PVE host:
     ssh -i $SSH_KEY root@<pve-host-ip> qm list

3. 瀏覽器連 Workship UI:
     # 正式部署建議透過 Caddy/HTTPS reverse proxy
     https://workship.example.com:8443

     # 本機維護 fallback:從你的本機 Mac 建 SSH tunnel
     ssh -L 3000:localhost:3000 <workship-user>@<workship-vm-ip>
     # 然後瀏覽器打開 http://localhost:3000

4. 在 Workship Web UI → Settings 填:
     pve_host              = root@<pve-host-ip>
     pve_template_id       = (建 template 後填 VMID,見 docs/DEPLOYMENT.md)
     workship_base_url     = https://workship.example.com:8443
     worker_git_base_url   = http://<workship-vm-ip>:9418
     workship_nfs_base     = $WORKSHIP_DATA/exports
     github_owner          = <your-github-org>

5. 建 PVE worker-base template — 見 docs/DEPLOYMENT.md
═══════════════════════════════════════════════════════════
NEXT
