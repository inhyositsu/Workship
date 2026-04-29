#!/usr/bin/env bash
# Publish, merge, sync, and mark-done for one Workship task after review gate passes.
set -euo pipefail

TASK_ID="${1:-}"
TASK_TITLE="${2:-}"
API="${WORKSHIP_ADMIN_API:-workship-admin-api}"
REPO_NAME="${WORKSHIP_REPO_NAME:-$(basename "$(git rev-parse --show-toplevel)")}"
BRANCH="${BRANCH:-$(git branch --show-current)}"
MIRROR_URL="${MIRROR_URL:-}"
GITHUB_PUSH_URL="${GITHUB_PUSH_URL:-$(git remote get-url origin)}"

if [[ -z "$TASK_ID" ]]; then
  echo "usage: workship-merge-task.sh <task-id> [\"<task title>\"]" >&2
  exit 2
fi
if [[ ! -x "$API" ]]; then
  echo "[workship-merge-task] missing admin api wrapper: $API" >&2
  exit 2
fi
if [[ -z "$BRANCH" ]]; then
  echo "[workship-merge-task] cannot determine current branch" >&2
  exit 2
fi
if [[ -n "$(git status --porcelain)" ]]; then
  echo "[workship-merge-task] worktree is dirty; commit or stash before merging a Workship task" >&2
  git status --short >&2
  exit 2
fi
if [[ -z "$MIRROR_URL" ]]; then
  mirrors_json="$("$API" GET /api/admin/mirrors)"
  local_path="$(jq -r --arg n "$REPO_NAME" '.[] | select(.name == $n) | .local_path // empty' <<<"$mirrors_json")"
  default_branch="$(jq -r --arg n "$REPO_NAME" '.[] | select(.name == $n) | .default_branch // empty' <<<"$mirrors_json")"
  if [[ -n "$default_branch" && "$BRANCH" != "$default_branch" ]]; then
    echo "[workship-merge-task] expected Workship default branch '$default_branch', got '$BRANCH'" >&2
    exit 2
  fi
  if [[ -z "$local_path" ]]; then
    echo "[workship-merge-task] Workship Git Repo not found for repo '$REPO_NAME'; set WORKSHIP_REPO_NAME or MIRROR_URL" >&2
    exit 2
  fi
  WORKSHIP_HOST="${WORKSHIP_HOST:-workship}"
  MIRROR_URL="ssh://$WORKSHIP_HOST$local_path"
fi

status_json="$("$API" GET "/api/admin/tasks/$TASK_ID/status")"
status="$(jq -r '.status // "unknown"' <<<"$status_json")"
feature_branch="$(jq -r '.prs[0].feature_branch // empty' <<<"$status_json")"
existing_pr_url="$(jq -r '.prs[0].pr_url // empty' <<<"$status_json")"
critical_count="$(jq '[.findings[]? | select(((.severity // .level // "") | ascii_downcase) == "critical")] | length' <<<"$status_json")"
high_count="$(jq '[.findings[]? | select(((.severity // .level // "") | ascii_downcase) == "high")] | length' <<<"$status_json")"
medium_count="$(jq '[.findings[]? | select(((.severity // .level // "") | ascii_downcase) == "medium")] | length' <<<"$status_json")"

if (( critical_count > 0 || high_count > 0 || medium_count > 0 )); then
  echo "[workship-merge-task] current findings include Medium/High/Critical; revise first" >&2
  exit 20
fi
if [[ -z "$feature_branch" ]]; then
  echo "[workship-merge-task] missing prs[0].feature_branch" >&2
  exit 30
fi
if [[ "$status" != "waiting-to-publish" && "$status" != "waiting-review" ]]; then
  echo "[workship-merge-task] task status '$status' is not ready for publish/merge" >&2
  exit 30
fi
if [[ -z "$TASK_TITLE" ]]; then
  TASK_TITLE="$(jq -r '.title // .task.title // empty' <<<"$status_json")"
fi
if [[ -z "$TASK_TITLE" ]]; then
  task_json="$("$API" GET "/api/admin/tasks/$TASK_ID" 2>/dev/null || true)"
  if [[ -n "$task_json" ]]; then
    TASK_TITLE="$(jq -r '.title // .task.title // empty' <<<"$task_json" 2>/dev/null || true)"
  fi
fi
if [[ -z "$TASK_TITLE" ]]; then
  echo "[workship-merge-task] task title not found; pass it explicitly" >&2
  exit 2
fi

inspect_branch="inspect/$feature_branch"
pr_title="[workship] $TASK_TITLE"

echo "[workship-merge-task] fetching $feature_branch from Workship Git Repo"
GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -o ClearAllForwardings=yes}" git fetch "$MIRROR_URL" "+refs/heads/$feature_branch:refs/heads/$inspect_branch"

echo "[workship-merge-task] commit scope"
git log --oneline "$BRANCH..$inspect_branch"
echo "[workship-merge-task] changed files"
git diff --name-status "$BRANCH...$inspect_branch"
echo "[workship-merge-task] merge-tree"
git merge-tree --write-tree "$BRANCH" "$inspect_branch" >/dev/null

if [[ -n "${VERIFY_CMD:-}" ]]; then
  echo "[workship-merge-task] VERIFY_CMD: $VERIFY_CMD"
  bash -lc "$VERIFY_CMD"
fi

pr_url="$existing_pr_url"
if [[ -z "$pr_url" || "$pr_url" == "null" ]]; then
  echo "[workship-merge-task] pushing $feature_branch to GitHub"
  git push "$GITHUB_PUSH_URL" "$inspect_branch:refs/heads/$feature_branch"
  echo "[workship-merge-task] creating draft PR: $pr_title"
  pr_url="$(gh pr create --draft --base "$BRANCH" --head "$feature_branch" --title "$pr_title" --body "Implements $TASK_TITLE via Workship task $TASK_ID.

Review gate: current Workship findings are empty.
Merge scope checked with git merge-tree against $BRANCH.")"
  publish_payload="$(jq -n --arg repo "$REPO_NAME" --arg url "$pr_url" '{prs:[{repo:$repo,pr_url:$url}]}')"
  "$API" POST "/api/admin/tasks/$TASK_ID/publish-done" "$publish_payload" >/dev/null
else
  echo "[workship-merge-task] using existing PR: $pr_url"
fi

pr_number="${pr_url##*/}"
echo "[workship-merge-task] marking PR ready"
gh pr ready "$pr_number" >/dev/null || true
pr_state="$(gh pr view "$pr_number" --json state,isDraft,mergeable --jq '.state + " draft=" + (.isDraft|tostring) + " mergeable=" + (.mergeable // "unknown")')"
echo "[workship-merge-task] PR state: $pr_state"
if ! grep -q 'OPEN draft=false mergeable=MERGEABLE' <<<"$pr_state"; then
  echo "[workship-merge-task] PR is not mergeable" >&2
  exit 30
fi

echo "[workship-merge-task] merging PR #$pr_number"
gh pr merge "$pr_number" --merge --delete-branch
merged_json="$(gh pr view "$pr_number" --json state,mergeCommit,mergedAt,url)"
merged_state="$(jq -r '.state' <<<"$merged_json")"
merge_commit="$(jq -r '.mergeCommit.oid // empty' <<<"$merged_json")"
merged_at_iso="$(jq -r '.mergedAt // empty' <<<"$merged_json")"
if [[ "$merged_state" != "MERGED" || -z "$merge_commit" || -z "$merged_at_iso" ]]; then
  echo "[workship-merge-task] failed to confirm merged PR state" >&2
  echo "$merged_json" >&2
  exit 30
fi

echo "[workship-merge-task] pulling origin/$BRANCH"
git pull --ff-only origin "$BRANCH"
if ! git merge-base --is-ancestor "$merge_commit" "$BRANCH"; then
  echo "[workship-merge-task] merge commit is not an ancestor of local $BRANCH: $merge_commit" >&2
  exit 30
fi

echo "[workship-merge-task] syncing Workship Git Repo"
GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -o ClearAllForwardings=yes}" git push "$MIRROR_URL" "$BRANCH:$BRANCH"
mirror_rev="$(GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -o ClearAllForwardings=yes}" git ls-remote "$MIRROR_URL" "refs/heads/$BRANCH" | awk '{print $1}')"
local_rev="$(git rev-parse "$BRANCH")"
if [[ "$mirror_rev" != "$local_rev" ]]; then
  echo "[workship-merge-task] Workship Git Repo differs after sync" >&2
  exit 1
fi

merged_at_epoch="$(jq -nr --arg t "$merged_at_iso" '$t | fromdateiso8601')"
done_payload="$(jq -n --arg repo "$REPO_NAME" --arg commit "$merge_commit" --argjson merged_at "$merged_at_epoch" '{prs:[{repo:$repo,merge_commit:$commit,merged_at:$merged_at}]}')"
echo "[workship-merge-task] mark-done"
"$API" POST "/api/admin/tasks/$TASK_ID/mark-done" "$done_payload" >/dev/null

echo "[workship-merge-task] done"
echo "[workship-merge-task] PR           : $pr_url"
echo "[workship-merge-task] merge_commit : $merge_commit"
