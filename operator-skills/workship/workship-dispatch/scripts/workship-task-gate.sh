#!/usr/bin/env bash
# Print the current Workship review gate status for one task.
set -euo pipefail

TASK_ID="${1:-}"
API="${WORKSHIP_ADMIN_API:-workship-admin-api}"

if [[ -z "$TASK_ID" ]]; then
  echo "usage: workship-task-gate.sh <task-id>" >&2
  exit 2
fi
if [[ ! -x "$API" ]]; then
  echo "[workship-task-gate] missing admin api wrapper: $API" >&2
  exit 2
fi

status_json="$("$API" GET "/api/admin/tasks/$TASK_ID/status")"
status="$(jq -r '.status // "unknown"' <<<"$status_json")"
iteration="$(jq -r '.iteration // "-"' <<<"$status_json")"
branch="$(jq -r '.prs[0].feature_branch // empty' <<<"$status_json")"
pr_url="$(jq -r '.prs[0].pr_url // empty' <<<"$status_json")"
critical_count="$(jq '[.findings[]? | select(((.severity // .level // "") | ascii_downcase) == "critical")] | length' <<<"$status_json")"
high_count="$(jq '[.findings[]? | select(((.severity // .level // "") | ascii_downcase) == "high")] | length' <<<"$status_json")"
medium_count="$(jq '[.findings[]? | select(((.severity // .level // "") | ascii_downcase) == "medium")] | length' <<<"$status_json")"
low_count="$(jq '[.findings[]? | select(((.severity // .level // "") | ascii_downcase) == "low")] | length' <<<"$status_json")"
finding_count="$(jq '.findings | length' <<<"$status_json")"

echo "[workship-task-gate] task      : $TASK_ID"
echo "[workship-task-gate] status    : $status"
echo "[workship-task-gate] iteration : $iteration"
echo "[workship-task-gate] branch    : ${branch:-<none>}"
echo "[workship-task-gate] pr_url    : ${pr_url:-<none>}"
echo "[workship-task-gate] findings  : critical=$critical_count high=$high_count medium=$medium_count low=$low_count total=$finding_count"

if (( critical_count > 0 || high_count > 0 || medium_count > 0 )); then
  echo "[workship-task-gate] decision  : revise required"
  jq -r '.findings[]? | "- [" + ((.severity // .level // "unknown") | tostring) + "] " + ((.title // .message // .summary // "finding") | tostring)' <<<"$status_json"
  exit 20
fi

case "$status" in
  waiting-to-publish)
    if [[ -z "$branch" ]]; then
      echo "[workship-task-gate] decision  : blocked, missing feature_branch" >&2
      exit 30
    fi
    echo "[workship-task-gate] decision  : publishable"
    exit 0
    ;;
  failed|rejected|cancelled|dependency-failed)
    echo "[workship-task-gate] decision  : blocked, terminal/problem state" >&2
    exit 30
    ;;
  *)
    echo "[workship-task-gate] decision  : wait"
    exit 10
    ;;
esac
