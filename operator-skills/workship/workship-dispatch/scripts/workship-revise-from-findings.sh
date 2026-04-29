#!/usr/bin/env bash
# Generate revise feedback markdown from current Workship findings.
set -euo pipefail

POST=0
if [[ "${1:-}" == "--post" ]]; then
  POST=1
  shift
fi
TASK_ID="${1:-}"
API="${WORKSHIP_ADMIN_API:-workship-admin-api}"
OUT="${OUT:-}"

if [[ -z "$TASK_ID" ]]; then
  echo "usage: workship-revise-from-findings.sh [--post] <task-id>" >&2
  exit 2
fi
if [[ ! -x "$API" ]]; then
  echo "[workship-revise-from-findings] missing admin api wrapper: $API" >&2
  exit 2
fi

status_json="$("$API" GET "/api/admin/tasks/$TASK_ID/status")"
status="$(jq -r '.status // "unknown"' <<<"$status_json")"
iteration="$(jq -r '.iteration // "-"' <<<"$status_json")"
finding_count="$(jq '.findings | length' <<<"$status_json")"
blocking_count="$(jq '[.findings[]? | select((((.severity // .level // "") | ascii_downcase) == "critical") or (((.severity // .level // "") | ascii_downcase) == "high") or (((.severity // .level // "") | ascii_downcase) == "medium"))] | length' <<<"$status_json")"

if (( blocking_count == 0 )); then
  echo "[workship-revise-from-findings] no Medium/High/Critical current findings; revise not required"
  exit 10
fi

if [[ -z "$OUT" ]]; then
  OUT="/tmp/workship-revise-$TASK_ID.md"
fi

{
  echo "## Revise Required"
  echo
  echo "Task: \`$TASK_ID\`"
  echo "Current status: \`$status\`"
  echo "Current iteration: \`$iteration\`"
  echo
  echo "Please fix the current review findings below and keep the existing branch. Do not broaden scope beyond the original PLAN."
  echo
  jq -r '
    .findings[]?
    | select((((.severity // .level // "") | ascii_downcase) == "critical") or (((.severity // .level // "") | ascii_downcase) == "high") or (((.severity // .level // "") | ascii_downcase) == "medium"))
    | "### " + ((.severity // .level // "unknown") | tostring | ascii_upcase) + ": " + ((.title // .message // .summary // "finding") | tostring)
      + "\n\n"
      + ((.body // .details // .description // .message // "") | tostring)
      + "\n\nAcceptance for this finding:\n- Add or update the focused test that catches this issue.\n- Re-run the PLAN acceptance commands and report exit codes.\n- Keep unrelated files and scope unchanged.\n"
  ' <<<"$status_json"
  echo
  echo "Current finding count: $finding_count"
} >"$OUT"

echo "[workship-revise-from-findings] wrote $OUT"

if (( POST == 1 )); then
  feedback_md="$(<"$OUT")"
  payload="$(jq -n --arg feedback_md "$feedback_md" '{feedback_md:$feedback_md}')"
  "$API" POST "/api/admin/tasks/$TASK_ID/revise" "$payload"
fi
