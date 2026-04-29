#!/usr/bin/env bash
# Workship — worker VM bootstrap(v0.2 security model)
#
# Baked into PVE worker-base template at /usr/local/bin/workship-bootstrap.sh.
# Invoked on first boot by cloud-init(see
# docs/DEPLOYMENT.md "Worker template cloud-init unit").
#
# REQUIRED env(injected by cloud-init user-data):
#   WORKSHIP_URL   e.g. https://workship.example.invalid:8443
#   TASK_ID        uuid
#   TASK_TOKEN     opaque bearer token;同時用於 git-http HTTP Basic
#
# 本腳本執行的動作:
#   1. 從 Workship pull task payload(Model 2 metadata)
#   2. Mount NFS shares(Mode D)
#   3. Clone repos from Workship Git Repos(Mode B,origin 指 Workship Git Repo)
#   4. 設定 git credential helper,讓之後的 push 自動用 TASK_TOKEN
#   5. 寫出 PLAN.md / ROLE.md 到 workspace
#   6. 啟動 agent runtime + 送任務 prompt
#
# **本腳本不接觸 GitHub**。Worker VM 永遠不知道 GitHub URL / 不持有 GitHub
# token。所有 GitHub 發布由 Workship 在 user 上傳 PAT 當下處理。

set -euo pipefail

: "${WORKSHIP_URL:?missing WORKSHIP_URL}"
: "${TASK_ID:?missing TASK_ID}"
: "${TASK_TOKEN:?missing TASK_TOKEN}"

BOOTSTRAP_LOG=/home/worker/task-tmux.log

log() {
  local line="[bootstrap $(date -Is)] $*"
  echo "$line"
  if [ -d /home/worker ]; then
    echo "$line" >> "$BOOTSTRAP_LOG" 2>/dev/null || true
    chown worker:worker "$BOOTSTRAP_LOG" 2>/dev/null || true
    chmod 644 "$BOOTSTRAP_LOG" 2>/dev/null || true
  fi
}

install_workship_helpers() {
  local helper_dir="/home/worker/.local/bin"
  local helper_name

  sudo -u worker mkdir -p "$helper_dir"
  for helper_name in workship-run workship-diff-summary; do
    if ! curl -fsSL "$WORKSHIP_URL/scripts/$helper_name" -o "$helper_dir/$helper_name"; then
      bootstrap_fail 64 "$LINENO" "fetch helper script $helper_name failed"
    fi
    sudo chown worker:worker "$helper_dir/$helper_name"
    sudo -u worker chmod 755 "$helper_dir/$helper_name"
    log "  installed helper $helper_name -> $helper_dir/$helper_name"
  done
}

bootstrap_fail() {
  local status="$1"
  local line="$2"
  local command="$3"
  set +e
  trap - ERR
  local msg="bootstrap failed before agent start at line $line: exit=$status command=$command"
  log "ERROR: $msg"
  curl -sf -X POST "$WORKSHIP_URL/api/tasks/$TASK_ID/fail" \
    -H "Authorization: Bearer $TASK_TOKEN" \
    -H "Content-Type: application/json" \
    -d "$(jq -n --arg e "$msg" '{error:$e}')" >/dev/null 2>&1 || true
  exit "$status"
}

trap 'bootstrap_fail "$?" "$LINENO" "$BASH_COMMAND"' ERR

# ---- 1. Pull task payload --------------------------------------------
log "fetching task payload from $WORKSHIP_URL/api/tasks/$TASK_ID"
TASK=$(curl -fsSL -H "Authorization: Bearer $TASK_TOKEN" \
             "$WORKSHIP_URL/api/tasks/$TASK_ID")
echo "$TASK" > /home/worker/workship-task.json
chown worker:worker /home/worker/workship-task.json
chmod 600 /home/worker/workship-task.json

# mode: 'implement' (default) vs 'plan' (planner CT — no push, PLAN.md output only)
MODE=$(echo "$TASK" | jq -r '.mode // "implement"')
log "task mode: $MODE"
AGENT_BACKEND=$(echo "$TASK" | jq -r '.agent_backend.backend // "claude"')
AGENT_MODEL=$(echo "$TASK" | jq -r '.agent_backend.model // ""')
AGENT_EFFORT=$(echo "$TASK" | jq -r '.agent_backend.effort // "medium"')
AGENT_EXECUTION=$(echo "$TASK" | jq -r '.agent_backend.execution // ""')
if [ -z "$AGENT_EXECUTION" ] || [ "$AGENT_EXECUTION" = "null" ]; then
  case "$AGENT_BACKEND" in
    codex) AGENT_EXECUTION="agent-exec-pipeline" ;;
    *) AGENT_EXECUTION="claude-main" ;;
  esac
fi
log "agent backend: $AGENT_BACKEND execution=$AGENT_EXECUTION${AGENT_MODEL:+ model=$AGENT_MODEL} effort=${AGENT_EFFORT:-medium}"

if AGENT_RUNTIME_PAYLOAD=$(jq -n \
  --arg backend "$AGENT_BACKEND" \
  --arg label "$AGENT_BACKEND" \
  --arg execution "$AGENT_EXECUTION" \
  --arg model "$AGENT_MODEL" \
  --arg effort "$AGENT_EFFORT" \
  --arg phase "bootstrap" \
  '{
    backend: $backend,
    label: $label,
    execution: $execution,
    model: $model,
    effort: $effort,
    phase: $phase
  }'); then
  if ! curl -sf -X POST "$WORKSHIP_URL/api/tasks/$TASK_ID/agent-runtime" \
    -H "Authorization: Bearer $TASK_TOKEN" \
    -H "Content-Type: application/json" \
    --data-binary "$AGENT_RUNTIME_PAYLOAD" >/dev/null 2>&1; then
    log "WARN: agent runtime report failed; continuing bootstrap"
  fi
else
  log "WARN: agent runtime payload build failed; continuing bootstrap"
fi

WORKSPACE=/home/worker/Dev
mkdir -p "$WORKSPACE"
chown worker:worker "$WORKSPACE"  # bindmounts (ro) 之後才加,不能 -R 會撞 Read-only

# ---- 2. (deprecated) NFS shares now bind-mounted from PVE host by pve.js
#        via --mpN flags at clone time; no runtime mount needed in CT.
log "assets bind-mounted by PVE host (see pct config)"

# ---- 3. Configure git credential helper for Workship Git Repo ----------
# Worker 對 Workship Git Repo 的讀寫都用 HTTP Basic,username=worker,
# password=TASK_TOKEN。helper 回傳這兩個值供 git 自動認證。
log "configuring git credential helper"
sudo -u worker -H bash -c "cat > ~/.git-credentials-workship.sh" <<EOF
#!/usr/bin/env bash
echo "username=worker"
echo "password=$TASK_TOKEN"
EOF
sudo -u worker chmod +x /home/worker/.git-credentials-workship.sh
sudo -u worker git config --global credential.helper \
    "/home/worker/.git-credentials-workship.sh"
sudo -u worker git config --global user.name  'workship'
sudo -u worker git config --global user.email 'workship@example.invalid'

# ---- 4. Clone repos from Workship Git Repos ----------------------------
log "cloning repos from Workship Git Repos"
# Apply git URL rewrites so submodule clones go through Workship Git Repo
# instead of hitting GitHub directly (worker has no GitHub credentials).
while read -r r; do
  FROM=$(echo "$r" | jq -r '.from')
  TO=$(echo   "$r" | jq -r '.to')
  sudo -u worker git config --global --add "url.${TO}.insteadOf" "$FROM"
done < <(echo "$TASK" | jq -c '.git_rewrites[]?')

while read -r r; do
  NAME=$(echo   "$r" | jq -r '.name')
  MIRROR=$(echo "$r" | jq -r '.workship_mirror_url')
  BRANCH=$(echo "$r" | jq -r '.feature_branch')
  BASE=$(echo   "$r" | jq -r '.base_branch // "main"')
  RESUME=$(echo "$r" | jq -r '.resume_existing_branch // false')
  log "  cloning $NAME from $MIRROR"
  if ! sudo -u worker git clone --recurse-submodules "$MIRROR" "$WORKSPACE/$NAME" \
       > >(tee -a "$BOOTSTRAP_LOG") 2> >(tee -a "$BOOTSTRAP_LOG" >&2); then
    bootstrap_fail 128 "$LINENO" "git clone $NAME from $MIRROR"
  fi
  if [ "$MODE" = "plan" ]; then
    # Planner: stay on default branch, no feature branch, no checkout -b.
    # git.js HTTP layer rejects push anyway; this avoids confusing the planner.
    log "  cloned $NAME (planner mode, read-only)"
  elif [ "$RESUME" = "true" ] && \
     sudo -u worker git -C "$WORKSPACE/$NAME" show-ref --verify --quiet \
         "refs/remotes/origin/$BRANCH"; then
    sudo -u worker git -C "$WORKSPACE/$NAME" checkout "$BRANCH"
    log "  cloned $NAME, resumed existing branch $BRANCH"
  elif [ "$BASE" != "$(sudo -u worker git -C "$WORKSPACE/$NAME" symbolic-ref --short HEAD)" ] && \
       sudo -u worker git -C "$WORKSPACE/$NAME" show-ref --verify --quiet \
           "refs/remotes/origin/$BASE"; then
    # Fork: branch off parent's feature_branch, not the repo default_branch.
    sudo -u worker git -C "$WORKSPACE/$NAME" checkout -b "$BRANCH" "origin/$BASE"
    log "  cloned $NAME, branched $BRANCH off origin/$BASE (fork)"
  else
    sudo -u worker git -C "$WORKSPACE/$NAME" checkout -b "$BRANCH"
    log "  cloned $NAME on branch $BRANCH (fresh from HEAD)"
  fi
done < <(echo "$TASK" | jq -c '.repos[]')
install_workship_helpers

# ---- 5. Write plan/brief + role markdown -----------------------------
ITER=$(echo "$TASK" | jq -r '.iteration // 1')
if [ "$MODE" = "plan" ]; then
  # Planner input: BRIEF.md is the user's short requirement.
  echo "$TASK" | jq -r '.brief.body_md' > "$WORKSPACE/BRIEF.md"
  chown worker:worker "$WORKSPACE/BRIEF.md"
  # REVISIONS.md: accumulated feedback from previous plan iterations.
  if [ "$ITER" -gt 1 ]; then
    {
      echo "# 前幾輪 plan 的使用者回饋"
      echo
      echo "本 task 是 iteration=$ITER。使用者對之前 plan 的修改意見如下,"
      echo "你**必須**全部納入新版 PLAN.md。"
      echo
      echo "$TASK" | jq -r '.revisions[] | "## 第 \(.iteration) 輪回饋\n\n\(.feedback_md)\n"'
    } > "$WORKSPACE/REVISIONS.md"
    chown worker:worker "$WORKSPACE/REVISIONS.md"
  fi
  log "planner input ready: BRIEF.md + $([ -f $WORKSPACE/REVISIONS.md ] && echo REVISIONS.md || echo no-revisions)"
else
  echo "$TASK" | jq -r '.plan.body_md'   > "$WORKSPACE/PLAN.md"
  # Append revision feedback (if any) so worker sees reviewer requests
  # accumulated across iterations.
  if [ "$ITER" -gt 1 ]; then
    {
      echo
      echo "---"
      echo
      echo "# 修訂歷史 (iteration=$ITER)"
      echo
      echo "本 task 前一輪已完成並送審,reviewer 留下以下 feedback。請在現有"
      echo "feature branch 的基礎上繼續修改(不要重做)。"
      echo
      echo "$TASK" | jq -r '.revisions[] | "## 第 \(.iteration) 輪回饋\n\n\(.feedback_md)\n"'
    } >> "$WORKSPACE/PLAN.md"
  fi
  chown worker:worker "$WORKSPACE/PLAN.md"
fi
echo "$TASK" | jq -r '.role.prompt_md' > "$WORKSPACE/ROLE.md"
chown worker:worker "$WORKSPACE/ROLE.md"

# ---- 5a. Install backend auth files ---------------------------------
# Workship sends a backend-neutral manifest so this script does not need
# to know which DB table/pool stores the credentials.
log "fetching agent auth manifest from Workship"
AUTH_MANIFEST=/run/workship-agent-auth.json
curl -sfo "$AUTH_MANIFEST" \
    -H "Authorization: Bearer $TASK_TOKEN" \
    "$WORKSHIP_URL/api/tasks/$TASK_ID/agent-auth"
jq -c '.files[]' "$AUTH_MANIFEST" | while read -r f; do
  FPATH=$(echo "$f" | jq -r '.path')
  FMODE=$(echo "$f" | jq -r '.mode // "0600"')
  sudo -u worker mkdir -p "$(dirname "$FPATH")"
  echo "$f" | jq -r '.content' | sudo -u worker tee "$FPATH" > /dev/null
  sudo -u worker chmod "$FMODE" "$FPATH"
  log "  installed auth file $FPATH"
done

if [[ "$AGENT_BACKEND" == codex* ]]; then
  log "configuring Codex trusted workspace"
  sudo -u worker mkdir -p /home/worker/.codex
  if ! sudo -u worker grep -Fq '[projects."/home/worker/Dev"]' /home/worker/.codex/config.toml 2>/dev/null; then
    sudo -u worker tee -a /home/worker/.codex/config.toml >/dev/null <<'EOF'

[projects."/home/worker/Dev"]
trust_level = "trusted"
EOF
  fi
  sudo -u worker chmod 600 /home/worker/.codex/config.toml
fi

if [ "$MODE" = "manual" ]; then
  log "manual task mode: starting empty tmux session and waiting for user"
  sudo -u worker bash -lc "touch /home/worker/task-tmux.log && chmod 644 /home/worker/task-tmux.log"
  sudo -u worker tmux new-session -d -s task -c "$WORKSPACE" \
    "bash -lc 'clear; echo \"Workship manual VM ready.\"; echo \"Workspace: $WORKSPACE\"; echo \"Agent auth installed for backend: $AGENT_BACKEND\"; echo; exec bash -l'"
  sudo -u worker tmux pipe-pane -t task -o "cat >> /home/worker/task-tmux.log"
  curl -sf -X POST "$WORKSHIP_URL/api/tasks/$TASK_ID/heartbeat" \
    -H "Authorization: Bearer $TASK_TOKEN" \
    -H "Content-Type: application/json" \
    -d '{"status":"manual-ready"}' >/dev/null || true
  trap - ERR
  log "manual task ready"
  exit 0
fi

# ---- 5b. Claude-specific settings + skills --------------------------
if [ "$AGENT_BACKEND" = "claude" ]; then
  # Keeps repo as single source of truth for worker config; template's
  # baked copy (if any) is overwritten each task.
  log "fetching worker claude settings"
  sudo -u worker mkdir -p /home/worker/.claude
  sudo -u worker curl -sfo /home/worker/.claude/settings.json \
      "$WORKSHIP_URL/scripts/worker-claude-settings.json"

  # claude auto-discovers any skill dir under ~/.claude/skills/ on launch.
  log "installing skills into /home/worker/.claude/skills"
  SKILL_DIR=/home/worker/.claude/skills
  sudo -u worker mkdir -p "$SKILL_DIR"
  echo "$TASK" | jq -c '.skills[]?' | while read -r sk; do
    SNAME=$(echo "$sk" | jq -r '.name')
    sudo -u worker mkdir -p "$SKILL_DIR/$SNAME"
    echo "$sk" | jq -r '.body_md' | sudo -u worker tee "$SKILL_DIR/$SNAME/SKILL.md" > /dev/null
    log "  installed skill $SNAME"
  done
fi

# ---- 6. Launch agent in tmux + send prompt ---------------------------
log "launching agent backend=$AGENT_BACKEND"

# Main role comes from /etc/workship/main-role.md (baked in template).
# We append it to claude's default system prompt so Main always operates in
# orchestrator mode: spawn Worker sub-agent → spawn Reviewer sub-agent →
# callback /complete with findings + reviewer_transcript_md.
# Fetch main role from Workship server(repo: scripts/main-role.md)到
# worker 擁有的檔案,用 --append-system-prompt-file 讀取避免 argv 過長
# (4KB+ role 經 printf %q 膨脹 ~8KB,超過 sudo/tmux 的 argv buffer)。
MAIN_ROLE_FILE=/home/worker/main-role.md
if [ "$MODE" = "plan" ]; then
  ROLE_URL="$WORKSHIP_URL/planner-role.md"
  ROLE_LABEL="planner-role.md"
else
  ROLE_URL="$WORKSHIP_URL/main-role.md"
  ROLE_LABEL="main-role.md"
fi
if ! sudo -u worker curl -sfo "$MAIN_ROLE_FILE" "$ROLE_URL"; then
  log "ERROR: cannot fetch $ROLE_LABEL from $WORKSHIP_URL"
  curl -sf -X POST "$WORKSHIP_URL/api/tasks/$TASK_ID/fail" \
    -H "Authorization: Bearer $TASK_TOKEN" \
    -H "Content-Type: application/json" \
    -d "{\"error\":\"bootstrap: $ROLE_LABEL fetch failed\"}"
  exit 1
fi

WORKER_ROLE_FILE=/home/worker/worker-role.md
REVIEWER_ROLE_FILE=/home/worker/reviewer-role.md
if [ "$MODE" != "plan" ] && { [ "$AGENT_EXECUTION" = "agent-exec-pipeline" ] || [ "$AGENT_EXECUTION" = "agent-interactive-worker-pipeline" ]; }; then
  if ! sudo -u worker curl -sfo "$WORKER_ROLE_FILE" "$WORKSHIP_URL/worker-role.md"; then
    log "ERROR: cannot fetch worker-role.md from $WORKSHIP_URL"
    curl -sf -X POST "$WORKSHIP_URL/api/tasks/$TASK_ID/fail" \
      -H "Authorization: Bearer $TASK_TOKEN" \
      -H "Content-Type: application/json" \
      -d "{\"error\":\"bootstrap: worker-role.md fetch failed\"}"
    exit 1
  fi
  if ! sudo -u worker curl -sfo "$REVIEWER_ROLE_FILE" "$WORKSHIP_URL/reviewer-role.md"; then
    log "ERROR: cannot fetch reviewer-role.md from $WORKSHIP_URL"
    curl -sf -X POST "$WORKSHIP_URL/api/tasks/$TASK_ID/fail" \
      -H "Authorization: Bearer $TASK_TOKEN" \
      -H "Content-Type: application/json" \
      -d "{\"error\":\"bootstrap: reviewer-role.md fetch failed\"}"
    exit 1
  fi
fi

if [ "$MODE" = "plan" ]; then
  if [ -f "$WORKSPACE/REVISIONS.md" ]; then
    INTRO="讀 ~/Dev/BRIEF.md + ~/Dev/REVISIONS.md + 目標 repos,依 system prompt 的 Planner 流程產出完整的 markdown plan。最後一則 assistant 回覆的整個內容就是 plan(不要開場白 / 結尾語)。"
  else
    INTRO="讀 ~/Dev/BRIEF.md + 目標 repos,依 system prompt 的 Planner 流程產出完整的 markdown plan。最後一則 assistant 回覆的整個內容就是 plan(不要開場白 / 結尾語)。"
  fi
  PROMPT="$INTRO

涉及 repos 已 clone 到 ~/Dev/<name>/,**唯讀對待**:不改 code、不 commit、不 push、不寫檔、不跑 reviewer、不自己打 callback API(orchestrator 會把你最後的回覆送去 /plan-complete)。"
elif [ -s "$WORKSPACE/ROLE.md" ]; then
  INTRO="讀 ROLE.md + PLAN.md,依 system prompt 的 Main 流程(讀 → Worker → Reviewer → Push + Callback)完成任務。"
  PROMPT="$INTRO

環境變數(你要用到):
  WORKSHIP_URL=$WORKSHIP_URL
  TASK_ID=$TASK_ID
  TASK_TOKEN=$TASK_TOKEN

涉及 repos 已 clone 到 ~/Dev/<name>/,origin = Workship Git Repo(不是 GitHub)。
Worker push 只走 origin;Workship 之後由使用者手動觸發 publish 到 GitHub,或走 Workship-local merge flow。"
else
  INTRO="讀 PLAN.md,依 system prompt 的 Main 流程(讀 → Worker → Reviewer → Push + Callback)完成任務。(本次任務未指定 ROLE)"
  PROMPT="$INTRO

環境變數(你要用到):
  WORKSHIP_URL=$WORKSHIP_URL
  TASK_ID=$TASK_ID
  TASK_TOKEN=$TASK_TOKEN

涉及 repos 已 clone 到 ~/Dev/<name>/,origin = Workship Git Repo(不是 GitHub)。
Worker push 只走 origin;Workship 之後由使用者手動觸發 publish 到 GitHub,或走 Workship-local merge flow。"
fi

FULL_PROMPT="$PROMPT"

# Stash prompt on disk so child scripts can read it without arg-quoting hell.
echo "$FULL_PROMPT" > /home/worker/prompt.txt
chown worker:worker /home/worker/prompt.txt
chmod 600 /home/worker/prompt.txt

if [ "$MODE" = "plan" ]; then
  # ── Planner path ──────────────────────────────────────────────
  # One-shot planner execution, no tmux. Wrapper writes its own log to
  # task-tmux.log so existing log endpoints + dispatcher pullback keep
  # working unchanged. Backend-specific parsing stays here; the server
  # selects the backend and sends it via agent_backend.
  cat > /home/worker/planner-run.sh <<'PLANNER_EOF'
#!/usr/bin/env bash
# Planner wrapper: run the selected agent backend, ship final markdown to /plan-complete.
# Env: WORKSHIP_URL / TASK_ID / TASK_TOKEN inherited from caller.
set -uo pipefail

LOG=/home/worker/task-tmux.log
log() { echo "[planner-run $(date -Is)] $*" | tee -a "$LOG"; }
fail() {
  local msg="$1"
  log "fail: $msg"
  curl -sf -X POST "$WORKSHIP_URL/api/tasks/$TASK_ID/fail" \
    -H "Authorization: Bearer $TASK_TOKEN" \
    -H "Content-Type: application/json" \
    -d "$(jq -n --arg e "$msg" '{error:$e}')" || true
  exit 1
}

PROMPT=$(cat /home/worker/prompt.txt)
RESULT=""
MODEL_ARGS=()
if [ -n "${AGENT_MODEL:-}" ]; then
  MODEL_ARGS=(-m "$AGENT_MODEL")
fi
CODEX_CONFIG_ARGS=()
if [ -n "${AGENT_EFFORT:-}" ]; then
  CODEX_CONFIG_ARGS=(-c "model_reasoning_effort=\"${AGENT_EFFORT}\"")
fi

case "${AGENT_BACKEND:-claude}" in
  claude)
    OUT=/home/worker/claude-output.json
    log "invoking planner backend=claude (effort=${AGENT_EFFORT:-medium}, output=json)"
    claude -p --dangerously-skip-permissions --effort "${AGENT_EFFORT:-medium}" \
      --output-format json \
      --append-system-prompt-file /home/worker/main-role.md \
      "$PROMPT" > "$OUT" 2>>"$LOG"
    STATUS=$?
    if [ "$STATUS" -ne 0 ]; then
      fail "claude planner exit=$STATUS"
    fi
    RESULT=$(jq -r '.result // empty' < "$OUT")
    ;;
  codex)
    PROMPT_WITH_ROLE=/home/worker/planner-agent-prompt.txt
    OUT=/home/worker/planner-output.txt
    RAW=/home/worker/agent-planner-raw.log
    {
      echo "# Planner Role"
      cat /home/worker/main-role.md
      echo
      echo "# Task"
      printf '%s\n' "$PROMPT"
    } > "$PROMPT_WITH_ROLE"
    log "invoking planner backend=codex model=${AGENT_MODEL:-default}"
    codex exec \
      --dangerously-bypass-approvals-and-sandbox \
      -C /home/worker/Dev \
      --skip-git-repo-check \
      -o "$OUT" \
      "${CODEX_CONFIG_ARGS[@]}" \
      "${MODEL_ARGS[@]}" \
      - < "$PROMPT_WITH_ROLE" > "$RAW" 2>&1
    STATUS=$?
    if [ "$STATUS" -ne 0 ]; then
      tail_msg=$(tail -n 80 "$RAW" 2>/dev/null || true)
      fail "codex planner exit=$STATUS"$'\n'"last log lines:"$'\n'"$tail_msg"
    fi
    RESULT=$(cat "$OUT" 2>/dev/null || true)
    ;;
  *)
    fail "planner unsupported backend: ${AGENT_BACKEND:-}"
    ;;
esac

RLEN=${#RESULT}
log "planner backend=${AGENT_BACKEND:-claude} done; result length=$RLEN"
if [ "$RLEN" -lt 100 ]; then
  fail "planner produced empty/short result (len=$RLEN)"
fi

log "posting to /plan-complete"
jq -n --arg p "$RESULT" '{plan_md: $p}' \
  | curl -sf -X POST "$WORKSHIP_URL/api/tasks/$TASK_ID/plan-complete" \
    -H "Authorization: Bearer $TASK_TOKEN" \
    -H "Content-Type: application/json" \
    --data-binary @-
CB_EXIT=$?
log "callback exit=$CB_EXIT"
exit $CB_EXIT
PLANNER_EOF
  chown worker:worker /home/worker/planner-run.sh
  chmod 700 /home/worker/planner-run.sh

  # Ensure log file exists for the wrapper to tee into.
  sudo -u worker bash -lc "touch /home/worker/task-tmux.log && chmod 644 /home/worker/task-tmux.log"

  # Run detached so bootstrap can exit; CT stays alive (no one reaps
  # it until dispatcher parkVMs after status flip). setsid detaches
  # the process group so any stray stdin/stdout handle doesn't keep
  # bootstrap pinned.
  sudo -u worker env \
      WORKSHIP_URL="$WORKSHIP_URL" \
      TASK_ID="$TASK_ID" \
      TASK_TOKEN="$TASK_TOKEN" \
      AGENT_BACKEND="$AGENT_BACKEND" \
      AGENT_MODEL="$AGENT_MODEL" \
      AGENT_EFFORT="$AGENT_EFFORT" \
      setsid /home/worker/planner-run.sh </dev/null >/dev/null 2>&1 &
  log "planner started (backend=$AGENT_BACKEND, no tmux)"
else
  # ── Implementer path ─────────────────────────────────────────
  if [ "$AGENT_EXECUTION" = "claude-main" ]; then
    sudo -u worker env \
        WORKSHIP_URL="$WORKSHIP_URL" \
        TASK_ID="$TASK_ID" \
        TASK_TOKEN="$TASK_TOKEN" \
        tmux new-session -d -s task -c "$WORKSPACE" \
        "claude --dangerously-skip-permissions --effort $(printf %q "${AGENT_EFFORT:-medium}") --append-system-prompt-file $MAIN_ROLE_FILE $(printf %q "$FULL_PROMPT")"
    log "implementer session started (interactive agent)"
  elif [ "$AGENT_EXECUTION" = "agent-exec-pipeline" ] || [ "$AGENT_EXECUTION" = "agent-interactive-worker-pipeline" ]; then
    cat > /home/worker/agent-run.sh <<'AGENT_EOF'
#!/usr/bin/env bash
set -uo pipefail
set -m

LOG=/home/worker/task-tmux.log
log() { echo "[agent-run $(date -Is)] $*" | tee -a "$LOG"; }
retry_cmd() {
  local label="$1"
  local attempts="$2"
  local delay="$3"
  shift 3
  local status=0
  local i=1
  while [ "$i" -le "$attempts" ]; do
    "$@" && return 0
    status=$?
    log "$label failed attempt $i/$attempts exit=$status"
    if [ "$i" -lt "$attempts" ]; then
      sleep "$delay"
    fi
    i=$((i + 1))
  done
  return "$status"
}

set_task_status() {
  local status="$1"
  retry_cmd "set task status $status" 3 2 curl -sf -X POST "$WORKSHIP_URL/api/tasks/$TASK_ID/heartbeat" \
    -H "Authorization: Bearer $TASK_TOKEN" \
    -H "Content-Type: application/json" \
    -d "{\"status\":\"$status\"}" >/dev/null || true
}

HEARTBEAT_PID=""
start_heartbeat() {
  (
    while true; do
      curl -sf -X POST "$WORKSHIP_URL/api/tasks/$TASK_ID/heartbeat" \
        -H "Authorization: Bearer $TASK_TOKEN" >/dev/null 2>&1 || true
      sleep 60
    done
  ) &
  HEARTBEAT_PID=$!
}

stop_heartbeat() {
  if [ -n "${HEARTBEAT_PID:-}" ]; then
    kill "$HEARTBEAT_PID" >/dev/null 2>&1 || true
  fi
}
trap stop_heartbeat EXIT

WORKER_TIMEOUT_SECONDS="${WORKER_TIMEOUT_SECONDS:-21600}"
WORKER_TERMINATE_GRACE_SECONDS=10
WORKER_DONE_FILE=/tmp/workship-worker-done.json
WORKER_DELIVERY_FILE=/tmp/workship-worker-delivery.md
REVIEWER_DONE_FILE=/tmp/workship-reviewer-done.json

terminate_worker_process() {
  local pid="$1"
  local pgid="$2"

  if [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null; then
    return 0
  fi

  local current_pgid
  current_pgid=$(ps -o pgid= -p $$ | tr -d ' ')
  local target="$pid"
  local target_is_group=0
  if [ -n "$pgid" ] && [ "$pgid" != "$current_pgid" ]; then
    target="-$pgid"
    target_is_group=1
  fi

  log "terminating worker process${target_is_group:+ group=$pgid }pid=$pid"
  kill "$target" >/dev/null 2>&1 || true
  local waited=0
  while [ "$waited" -lt "$WORKER_TERMINATE_GRACE_SECONDS" ]; do
    if ! kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
    sleep 1
    waited=$((waited + 1))
  done

  log "worker did not exit after TERM; sending KILL"
  kill -KILL "$target" >/dev/null 2>&1 || true
  sleep 1
  kill -0 "$pid" 2>/dev/null && return 1 || true
  return 0
}

build_worker_output_from_marker() {
  local output_file="$1"
  if [ ! -s "$WORKER_DELIVERY_FILE" ]; then
    log "interactive worker delivery file missing or empty: $WORKER_DELIVERY_FILE"
    return 1
  fi
  {
    echo "# Worker Output"
    echo
    echo "## delivery"
    cat "$WORKER_DELIVERY_FILE"
    echo
    echo
    echo "## marker summary"
    jq -r '.summary // ""' "$WORKER_DONE_FILE"
    echo
    echo "## marker verification"
    jq -r '.verification // [] | .[]? | "- " + .' "$WORKER_DONE_FILE"
    echo
    echo "raw log: /home/worker/agent-worker-raw.log"
  } > "$output_file"
}

wait_interactive_done() {
  local phase="$1"
  local pid="$2"
  local marker_file="$3"
  local waited=0
  rm -f "$marker_file"

  while [ "$waited" -lt "$WORKER_TIMEOUT_SECONDS" ]; do
    if jq -e '.status == "done"' "$marker_file" >/dev/null 2>&1; then
      log "phase=$phase marker detected"
      return 0
    fi
    if ! kill -0 "$pid" 2>/dev/null; then
      log "phase=$phase process exited before marker"
      return 1
    fi
    sleep 1
    waited=$((waited + 1))
  done

  log "phase=$phase marker timeout after ${WORKER_TIMEOUT_SECONDS}s"
  return 2
}

run_interactive_agent() {
  local phase="$1"
  local prompt_file="$2"
  local output_file="$3"
  local raw_log="$4"
  local marker_file="$5"

  if [ ! -s "$prompt_file" ]; then
    fail "$phase prompt is empty: $prompt_file"
  fi

  local prompt_text
  : > "$raw_log"
  prompt_text=$(cat "$prompt_file")
  rm -f "$output_file" "$marker_file"
  if [ "$phase" = "worker" ]; then
    rm -f "$WORKER_DELIVERY_FILE"
  fi

  local pid=""
  local pgid=""
  local monitor_pid=""
  local worker_status=0
  local monitor_status=0
  local codex_job=""

  codex \
    --dangerously-bypass-approvals-and-sandbox \
    -C /home/worker/Dev \
    "${CODEX_CONFIG_ARGS[@]}" \
    "${MODEL_ARGS[@]}" \
    "$prompt_text" \
    </dev/tty > /dev/tty 2>&1 &
  pid=$!
  if [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null; then
    fail "$phase process failed to start"
  fi

  codex_job=$(jobs -l | awk -v pid="$pid" '
    $2 == pid {
      job = $1
      gsub(/^\[/, "", job)
      gsub(/\][+-]?$/, "", job)
      print "%" job
      exit
    }
  ')
  pgid=$(ps -o pgid= -p "$pid" | tr -d ' ')
  local status=0
  local monitor_pgid="$pgid"
  local current_pgid=""
  {
    wait_interactive_done "$phase" "$pid" "$marker_file"
    status="$?"
    if [ "$status" -eq 0 ] || [ "$status" -eq 2 ]; then
      current_pgid=$(ps -o pgid= -p $$ | tr -d ' ')
      if [ -n "$monitor_pgid" ] && [ "$monitor_pgid" != "$current_pgid" ]; then
        terminate_worker_process "$pid" "$monitor_pgid" || true
      else
        terminate_worker_process "$pid" || true
      fi
    fi
    exit "$status"
  } &
  monitor_pid=$!

  log "phase=$phase invoking backend=$AGENT_BACKEND model=${AGENT_MODEL:-default} effort=${AGENT_EFFORT:-medium} in interactive mode"
  log "phase=$phase raw log: $raw_log"
  if [ -n "$codex_job" ]; then
    fg "$codex_job"
    worker_status=$?
  else
    wait "$pid"
    worker_status=$?
  fi
  monitor_status=0
  wait "$monitor_pid" || monitor_status=$?

  if [ "$monitor_status" -eq 2 ]; then
    terminate_worker_process "$pid" "$pgid" || true
    fail "$phase timeout: no $marker_file after ${WORKER_TIMEOUT_SECONDS}s"
  fi
  if [ "$monitor_status" -eq 1 ]; then
    fail "$phase exited before writing completion marker"
  fi
  if ! jq -e '.status == "done"' "$marker_file" >/dev/null 2>&1; then
    fail "$phase completion marker invalid or missing"
  fi
  if [ "$phase" = "worker" ] && ! build_worker_output_from_marker "$output_file"; then
    fail "failed to build worker output from marker"
  fi
  if [ "$phase" = "reviewer" ] && [ ! -s "$output_file" ] && [ -s "$REVIEW_MD" ]; then
    cp "$REVIEW_MD" "$output_file"
  fi
  if [ "$phase" = "reviewer" ] && [ ! -s "$output_file" ]; then
    fail "reviewer produced empty output"
  fi
  if [ "$worker_status" -ne 0 ] && [ "$worker_status" -ne 143 ] && [ "$worker_status" -ne 130 ] && [ "$worker_status" -ne 137 ]; then
    # Allow expected termination status after marker-triggered cleanup.
    if [ "$phase" = "reviewer" ]; then
      review_fail "$phase phase exited with non-zero status=$worker_status"
    fi
    fail "$phase phase exited with non-zero status=$worker_status"
  fi
}
push_feature_branch() {
  local path="$1"
  local name="$2"
  local branch="$3"
  local remote_ref="refs/remotes/origin/$branch"
  local remote_head=""

  if retry_cmd "git push $name/$branch" 6 5 git -C "$path" push -u origin "$branch"; then
    return 0
  fi

  if ! git -C "$path" show-ref --verify --quiet "$remote_ref"; then
    return 1
  fi
  if git -C "$path" merge-base --is-ancestor "$remote_ref" "$branch"; then
    # The branch is fast-forwardable; the earlier push failure was not a
    # history-rewrite case, so do not escalate to force.
    return 1
  fi

  remote_head=$(git -C "$path" rev-parse "$remote_ref") || return 1
  log "git push $name/$branch needs history update; retrying with force-with-lease=$remote_head"
  retry_cmd "git push --force-with-lease $name/$branch" 6 5 \
    git -C "$path" push -u origin \
      "--force-with-lease=refs/heads/$branch:$remote_head" \
      "$branch:refs/heads/$branch"
}
fail() {
  local msg="$1"
  local payload
  log "fail: $msg"
  payload=$(mktemp)
  jq -n --arg e "$msg" '{error:$e}' > "$payload" || true
  retry_cmd "fail callback" 6 5 curl -sf -X POST "$WORKSHIP_URL/api/tasks/$TASK_ID/fail" \
    -H "Authorization: Bearer $TASK_TOKEN" \
    -H "Content-Type: application/json" \
    --data-binary "@$payload" || true
  rm -f "$payload"
  exit 1
}
review_fail() {
  local msg="$1"
  local payload
  log "review fail: $msg"
  payload=$(mktemp)
  jq -n --arg e "$msg" '{error:$e, phase:"reviewer", hold_ct:true}' > "$payload" || true
  retry_cmd "review fail callback" 6 5 curl -sf -X POST "$WORKSHIP_URL/api/tasks/$TASK_ID/fail" \
    -H "Authorization: Bearer $TASK_TOKEN" \
    -H "Content-Type: application/json" \
    --data-binary "@$payload" || true
  rm -f "$payload"
  exit 1
}

TASK_JSON=/home/worker/workship-task.json
WORKER_PROMPT=/home/worker/agent-worker-prompt.txt
REVIEWER_PROMPT=/home/worker/agent-reviewer-prompt.txt
WORKER_OUT=/home/worker/agent-worker-output.txt
REVIEWER_OUT=/home/worker/agent-reviewer-output.txt
BRANCHES_JSON=/tmp/workship-branches.json
CHANGED_REPOS_JSON=/tmp/workship-changed-repos.json
FINDINGS_JSON=/tmp/findings.json
REVIEW_MD=/tmp/review.md

repo_lines() {
  jq -r '.repos[] | "- /home/worker/Dev/\(.name) branch \(.feature_branch) base \(.base_branch // "main")"' "$TASK_JSON"
}

MODEL_ARGS=()
if [ -n "${AGENT_MODEL:-}" ]; then
  MODEL_ARGS=(-m "$AGENT_MODEL")
fi

run_agent_exec() {
  local phase="$1"
  local prompt_file="$2"
  local output_file="$3"
  local raw_log="/home/worker/agent-${phase}-raw.log"
  log "phase=$phase invoking backend=$AGENT_BACKEND model=${AGENT_MODEL:-default} effort=${AGENT_EFFORT:-medium}"
  log "phase=$phase raw log: $raw_log"
  local status=0
  case "$AGENT_BACKEND" in
    codex|codex-interactive)
      codex exec \
        --dangerously-bypass-approvals-and-sandbox \
        -C /home/worker/Dev \
        --skip-git-repo-check \
        -o "$output_file" \
        "${CODEX_CONFIG_ARGS[@]}" \
        "${MODEL_ARGS[@]}" \
        - < "$prompt_file" > "$raw_log" 2>&1
      status=$?
      ;;
    *)
      fail "agent exec pipeline unsupported backend: $AGENT_BACKEND"
      ;;
  esac
  if [ "$status" -ne 0 ]; then
    local tail_msg
    tail_msg=$(tail -n 80 "$raw_log" 2>/dev/null || true)
    log "phase=$phase failed; last raw log lines:"
    printf '%s\n' "$tail_msg" | tee -a "$LOG"
    if [ "$phase" = "reviewer" ]; then
      review_fail "$phase agent exec exit=$status"$'\n'"last log lines:"$'\n'"$tail_msg"
    fi
    fail "$phase agent exec exit=$status"$'\n'"last log lines:"$'\n'"$tail_msg"
  fi
  if [ ! -s "$output_file" ]; then
    fail "$phase produced empty output"
  fi
  log "phase=$phase completed; last raw log lines:"
  tail -n 20 "$raw_log" 2>/dev/null | tee -a "$LOG" || true
}

log "building Worker prompt"
start_heartbeat
{
  cat /home/worker/worker-role.md
  echo
  echo "## Repos"
  repo_lines
  echo
  echo "## PLAN.md"
  cat /home/worker/Dev/PLAN.md
  echo
  echo "## ROLE.md"
  cat /home/worker/Dev/ROLE.md
  echo
  echo "## Interactive worker completion marker"
  echo "When all code changes, tests, and commit are finished, first write your full final delivery report to /tmp/workship-worker-delivery.md."
  echo "The delivery file must contain the same user-facing final report you would normally print in the terminal, including changed files, commit id, and verification results."
  echo "After writing the delivery file, write /tmp/workship-worker-done.json with exact JSON:"
  echo '{ "status": "done", "summary": "...", "verification": ["..."] }'
  echo "Use status: failed and exit with non-zero exit code if the task cannot be completed."
} > "$WORKER_PROMPT"

log "WORKSHIP_PHASE worker_start"
set_task_status "coding"
if [ "$AGENT_EXECUTION" = "agent-interactive-worker-pipeline" ]; then
  run_interactive_agent "worker" "$WORKER_PROMPT" "$WORKER_OUT" "/home/worker/agent-worker-raw.log" "$WORKER_DONE_FILE"
else
  run_agent_exec "worker" "$WORKER_PROMPT" "$WORKER_OUT"
fi
log "WORKSHIP_PHASE worker_done"

log "validating Worker committed changes"
echo "[]" > "$CHANGED_REPOS_JSON"
while read -r repo; do
  name=$(echo "$repo" | jq -r '.name')
  branch=$(echo "$repo" | jq -r '.feature_branch')
  base=$(echo "$repo" | jq -r '.base_branch // "main"')
  path="/home/worker/Dev/$name"
  [ -d "$path/.git" ] || fail "repo missing after worker phase: $name"
  current=$(git -C "$path" branch --show-current)
  [ "$current" = "$branch" ] || fail "repo $name on $current, expected $branch"
  if [ -n "$(git -C "$path" status --porcelain)" ]; then
    fail "repo $name has uncommitted changes after worker phase"
  fi
  commits=$(git -C "$path" rev-list --count "origin/$base..$branch" 2>/dev/null || echo 0)
  if [ "$commits" -gt 0 ]; then
    tmp=$(mktemp)
    jq --argjson repo "$repo" '. + [$repo]' "$CHANGED_REPOS_JSON" > "$tmp" \
      || fail "failed to build changed repos JSON"
    mv "$tmp" "$CHANGED_REPOS_JSON"
  fi
done < <(jq -c '.repos[]' "$TASK_JSON")
changed_count=$(jq 'length' "$CHANGED_REPOS_JSON")
[ "$changed_count" -gt 0 ] || fail "worker produced no commits in any repo"

log "building Reviewer prompt"
{
  cat /home/worker/reviewer-role.md
  echo
  echo "## Repos"
  repo_lines
  echo
  echo "## Worker output"
  cat "$WORKER_OUT"
  echo
  echo "## PLAN.md"
  cat /home/worker/Dev/PLAN.md
  if [ "$AGENT_EXECUTION" = "agent-interactive-worker-pipeline" ]; then
    echo
    echo "## Interactive reviewer completion marker"
    echo "When /tmp/review.md and /tmp/findings.json are complete, write /tmp/workship-reviewer-done.json with exact JSON:"
    echo '{ "status": "done", "summary": "review complete" }'
    echo "Use status: failed and exit with non-zero exit code if review cannot be completed."
  fi
} > "$REVIEWER_PROMPT"

log "WORKSHIP_PHASE reviewer_start"
set_task_status "reviewing"
if [ "$AGENT_EXECUTION" = "agent-interactive-worker-pipeline" ]; then
  run_interactive_agent "reviewer" "$REVIEWER_PROMPT" "$REVIEWER_OUT" "/home/worker/agent-reviewer-raw.log" "$REVIEWER_DONE_FILE"
else
  run_agent_exec "reviewer" "$REVIEWER_PROMPT" "$REVIEWER_OUT"
fi
log "WORKSHIP_PHASE reviewer_done"

log "validating Reviewer did not modify repos"
while read -r repo; do
  name=$(echo "$repo" | jq -r '.name')
  path="/home/worker/Dev/$name"
  status_out=$(git -C "$path" status --porcelain)
  if [ -n "$status_out" ]; then
    disallowed_status=$(printf '%s\n' "$status_out" | grep -vE '^\?\? Testing(/|$)' || true)
    allowed_status=$(printf '%s\n' "$status_out" | grep -E '^\?\? Testing(/|$)' || true)
    if [ -n "$allowed_status" ]; then
      log "reviewer generated allowed test artifacts for $name:"
      printf '%s\n' "$allowed_status" | tee -a "$LOG"
      git -C "$path" clean -fd -- Testing >/dev/null 2>&1 || true
    fi
    if [ -n "$disallowed_status" ]; then
      log "reviewer dirty status for $name:"
      printf '%s\n' "$disallowed_status" | tee -a "$LOG"
      review_fail "reviewer modified repo $name"$'\n'"$disallowed_status"
    fi
  fi
done < <(jq -c '.repos[]' "$TASK_JSON")

if [ ! -s "$REVIEW_MD" ]; then
  cp "$REVIEWER_OUT" "$REVIEW_MD"
fi
if [ ! -s "$FINDINGS_JSON" ]; then
  review_fail "reviewer did not write /tmp/findings.json"
fi
jq -e 'type == "array"' "$FINDINGS_JSON" >/dev/null || review_fail "reviewer wrote invalid findings JSON"

log "pushing feature branches"
echo "[]" > "$BRANCHES_JSON"
while read -r repo; do
  name=$(echo "$repo" | jq -r '.name')
  branch=$(echo "$repo" | jq -r '.feature_branch')
  base=$(echo "$repo" | jq -r '.base_branch // "main"')
  path="/home/worker/Dev/$name"
  commits=$(git -C "$path" rev-list --count "origin/$base..$branch")
  push_feature_branch "$path" "$name" "$branch" || fail "git push failed for $name/$branch"
  tmp=$(mktemp)
  jq --arg repo "$name" --arg branch "$branch" --argjson commits "$commits" \
    '. + [{repo:$repo, feature_branch:$branch, commits:$commits}]' \
    "$BRANCHES_JSON" > "$tmp" || fail "failed to build branches JSON"
  mv "$tmp" "$BRANCHES_JSON"
done < <(jq -c '.[]' "$CHANGED_REPOS_JSON")

if [ ! -s "$WORKER_DELIVERY_FILE" ]; then
  fail "worker delivery file missing or empty: $WORKER_DELIVERY_FILE"
fi
SUMMARY=$(head -n 20 "$WORKER_OUT")
log "posting /complete"
COMPLETE_PAYLOAD=$(mktemp)
jq -n \
  --arg s "$SUMMARY" \
  --rawfile r "$REVIEW_MD" \
  --rawfile w "$WORKER_DELIVERY_FILE" \
  --slurpfile f "$FINDINGS_JSON" \
  --slurpfile b "$BRANCHES_JSON" \
  '{summary_md:$s, reviewer_transcript_md:$r, worker_transcript_md:$w, findings:$f[0], branches:$b[0]}' \
  > "$COMPLETE_PAYLOAD" || fail "failed to build complete payload"
retry_cmd "complete callback" 6 5 curl -sf -X POST "$WORKSHIP_URL/api/tasks/$TASK_ID/complete" \
  -H "Authorization: Bearer $TASK_TOKEN" \
  -H "Content-Type: application/json" \
  --data-binary "@$COMPLETE_PAYLOAD" || fail "complete callback failed"
rm -f "$COMPLETE_PAYLOAD"
log "WORKSHIP_PHASE complete_done"
AGENT_EOF
    chown worker:worker /home/worker/agent-run.sh
    chmod 700 /home/worker/agent-run.sh
    sudo -u worker bash -lc "touch /home/worker/task-tmux.log && chmod 644 /home/worker/task-tmux.log"
    sudo -u worker env \
        WORKSHIP_URL="$WORKSHIP_URL" \
        TASK_ID="$TASK_ID" \
        TASK_TOKEN="$TASK_TOKEN" \
        AGENT_BACKEND="$AGENT_BACKEND" \
        AGENT_EXECUTION="$AGENT_EXECUTION" \
        AGENT_MODEL="$AGENT_MODEL" \
        AGENT_EFFORT="$AGENT_EFFORT" \
        tmux new-session -d -s task -c "$WORKSPACE" \
        "/home/worker/agent-run.sh"
    log "implementer session started (agent exec pipeline: $AGENT_BACKEND)"
  else
    log "ERROR: unsupported agent backend $AGENT_BACKEND"
    curl -sf -X POST "$WORKSHIP_URL/api/tasks/$TASK_ID/fail" \
      -H "Authorization: Bearer $TASK_TOKEN" \
      -H "Content-Type: application/json" \
      -d "{\"error\":\"unsupported agent backend: $AGENT_BACKEND\"}"
    exit 1
  fi

  # Enable persistent tmux logging so Workship can preserve the session
  # history after CT destroy (pulled by dispatcher in cleanupVMs/parkVMs)
  sudo -u worker bash -lc "touch /home/worker/task-tmux.log && chmod 644 /home/worker/task-tmux.log"
  sudo -u worker tmux pipe-pane -t task -o "cat >> /home/worker/task-tmux.log"
fi

trap - ERR
log "bootstrap complete"
