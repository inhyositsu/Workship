#!/usr/bin/env bash
# Poll a Workship wave and update a machine-readable state file.
set -euo pipefail

API="${WORKSHIP_ADMIN_API:-workship-admin-api}"
STATE_FILE="${WORKSHIP_WAVE_FILE:-.workship-wave.json}"
INTERVAL=180
WATCH=0
AUTO_MERGE=0
TASK_ARGS=()
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --file) STATE_FILE="$2"; shift 2 ;;
    --interval) INTERVAL="$2"; shift 2 ;;
    --watch) WATCH=1; shift ;;
    --once) WATCH=0; shift ;;
    --auto-merge) AUTO_MERGE=1; shift ;;
    --help|-h) sed -n '1,14p' "$0"; exit 0 ;;
    *) TASK_ARGS+=("$1"); shift ;;
  esac
done

if [[ ! -x "$API" ]]; then
  echo "[workship-poll-wave] missing admin api wrapper: $API" >&2
  exit 2
fi

init_state_from_args() {
  if [[ ${#TASK_ARGS[@]} -eq 0 ]]; then return; fi
  local tmp next arg id title task_json
  tmp="$(mktemp)"
  jq -n '{tasks:[]}' >"$tmp"
  for arg in "${TASK_ARGS[@]}"; do
    if [[ "$arg" == *"="* ]]; then
      id="${arg%%=*}"
      title="${arg#*=}"
    else
      id="$arg"
      title=""
    fi
    task_json="$(jq -n --arg id "$id" --arg title "$title" '{id:$id,title:$title}')"
    next="$(mktemp)"
    jq --argjson task "$task_json" '.tasks += [$task]' "$tmp" >"$next"
    mv "$next" "$tmp"
  done
  mv "$tmp" "$STATE_FILE"
  echo "[workship-poll-wave] initialized $STATE_FILE"
}

ensure_state_file() {
  if [[ ! -f "$STATE_FILE" ]]; then
    if [[ ${#TASK_ARGS[@]} -eq 0 ]]; then
      echo "[workship-poll-wave] missing state file: $STATE_FILE" >&2
      echo "[workship-poll-wave] pass task ids to initialize it" >&2
      exit 2
    fi
    init_state_from_args
  elif [[ ${#TASK_ARGS[@]} -gt 0 ]]; then
    init_state_from_args
  fi
}

update_task_state() {
  local task_json="$1" tmp
  tmp="$(mktemp)"
  jq --argjson task "$task_json" --argjson now "$(date +%s)" '
    .updated_at = $now
    | .tasks = (((.tasks // []) | map(select(.id != $task.id))) + [$task])
  ' "$STATE_FILE" >"$tmp"
  mv "$tmp" "$STATE_FILE"
}

poll_once() {
  local ids id existing_title status_json status title branch pr_url iteration critical high medium low merge_commit decision task_json
  mapfile -t ids < <(jq -r '.tasks[]?.id' "$STATE_FILE")
  if [[ ${#ids[@]} -eq 0 ]]; then
    echo "[workship-poll-wave] no tasks in $STATE_FILE" >&2
    return 2
  fi
  for id in "${ids[@]}"; do
    existing_title="$(jq -r --arg id "$id" '.tasks[]? | select(.id == $id) | .title // ""' "$STATE_FILE")"
    status_json="$("$API" GET "/api/admin/tasks/$id/status")"
    status="$(jq -r '.status // "unknown"' <<<"$status_json")"
    title="$(jq -r '.title // .task.title // empty' <<<"$status_json")"
    if [[ -z "$title" ]]; then title="$existing_title"; fi
    branch="$(jq -r '.prs[0].feature_branch // empty' <<<"$status_json")"
    pr_url="$(jq -r '.prs[0].pr_url // empty' <<<"$status_json")"
    iteration="$(jq -r '.iteration // 0' <<<"$status_json")"
    critical="$(jq '[.findings[]? | select(((.severity // .level // "") | ascii_downcase) == "critical")] | length' <<<"$status_json")"
    high="$(jq '[.findings[]? | select(((.severity // .level // "") | ascii_downcase) == "high")] | length' <<<"$status_json")"
    medium="$(jq '[.findings[]? | select(((.severity // .level // "") | ascii_downcase) == "medium")] | length' <<<"$status_json")"
    low="$(jq '[.findings[]? | select(((.severity // .level // "") | ascii_downcase) == "low")] | length' <<<"$status_json")"
    merge_commit="$(jq -r '.prs[0].merge_commit // empty' <<<"$status_json")"
    if (( critical > 0 || high > 0 || medium > 0 )); then
      decision="revise-required"
    elif [[ "$status" == "waiting-to-publish" ]]; then
      decision="publishable"
    elif [[ "$status" == "done" ]]; then
      decision="done"
    elif [[ "$status" == "failed" || "$status" == "rejected" || "$status" == "cancelled" || "$status" == "dependency-failed" ]]; then
      decision="blocked"
    else
      decision="wait"
    fi
    task_json="$(jq -n --arg id "$id" --arg title "$title" --arg status "$status" --arg branch "$branch" --arg pr_url "$pr_url" --arg merge_commit "$merge_commit" --arg decision "$decision" --argjson iteration "$iteration" --argjson critical "$critical" --argjson high "$high" --argjson medium "$medium" --argjson low "$low" '{id:$id,title:$title,status:$status,iteration:$iteration,feature_branch:$branch,pr_url:$pr_url,merge_commit:$merge_commit,findings:{critical:$critical,high:$high,medium:$medium,low:$low},decision:$decision}')"
    update_task_state "$task_json"
    echo "[workship-poll-wave] $id status=$status decision=$decision findings=C$critical/H$high/M$medium/L$low title=${title:-<unknown>}"
    if [[ "$decision" == "revise-required" ]]; then
      "$SCRIPT_DIR/workship-revise-from-findings.sh" "$id" || true
    elif [[ "$decision" == "publishable" ]]; then
      if (( AUTO_MERGE == 1 )); then
        "$SCRIPT_DIR/workship-merge-task.sh" "$id" "$title"
      else
        echo "[workship-poll-wave] publish command: $SCRIPT_DIR/workship-merge-task.sh $id \"${title:-<task title>}\""
      fi
    fi
  done
}

ensure_state_file
while true; do
  poll_once
  if (( WATCH == 0 )); then break; fi
  echo "[workship-poll-wave] sleeping $INTERVAL seconds"
  sleep "$INTERVAL"
done
