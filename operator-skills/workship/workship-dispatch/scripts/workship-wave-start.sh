#!/usr/bin/env bash
# Synchronize local default branch, GitHub origin, and Workship Git Repo before dispatching a wave.
set -euo pipefail

API="${WORKSHIP_ADMIN_API:-workship-admin-api}"
REPO_NAME="${WORKSHIP_REPO_NAME:-$(basename "$(git rev-parse --show-toplevel)")}"
BRANCH="${BRANCH:-$(git branch --show-current)}"
MIRROR_URL="${MIRROR_URL:-}"

if [[ -z "$BRANCH" ]]; then
  echo "[workship-wave-start] cannot determine current branch" >&2
  exit 2
fi
if [[ -n "$(git status --porcelain)" ]]; then
  echo "[workship-wave-start] worktree is dirty; commit or stash before starting a wave" >&2
  git status --short >&2
  exit 2
fi
if [[ -z "$MIRROR_URL" ]]; then
  if [[ ! -x "$API" ]]; then
    echo "[workship-wave-start] MIRROR_URL unset and missing admin api wrapper: $API" >&2
    exit 2
  fi
  mirrors_json="$("$API" GET /api/admin/mirrors)"
  local_path="$(jq -r --arg n "$REPO_NAME" '.[] | select(.name == $n) | .local_path // empty' <<<"$mirrors_json")"
  default_branch="$(jq -r --arg n "$REPO_NAME" '.[] | select(.name == $n) | .default_branch // empty' <<<"$mirrors_json")"
  if [[ -n "$default_branch" && "$BRANCH" != "$default_branch" ]]; then
    echo "[workship-wave-start] expected Workship default branch '$default_branch', got '$BRANCH'" >&2
    exit 2
  fi
  if [[ -z "$local_path" ]]; then
    echo "[workship-wave-start] Workship Git Repo not found for repo '$REPO_NAME'; set WORKSHIP_REPO_NAME or MIRROR_URL" >&2
    exit 2
  fi
  WORKSHIP_HOST="${WORKSHIP_HOST:-workship}"
  MIRROR_URL="ssh://$WORKSHIP_HOST$local_path"
fi

echo "[workship-wave-start] pulling origin/$BRANCH"
git pull --ff-only origin "$BRANCH"
local_rev="$(git rev-parse "$BRANCH")"
origin_rev="$(git rev-parse "origin/$BRANCH")"
if [[ "$local_rev" != "$origin_rev" ]]; then
  echo "[workship-wave-start] local and origin differ after pull" >&2
  exit 1
fi

echo "[workship-wave-start] pushing $BRANCH to Workship Git Repo"
GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -o ClearAllForwardings=yes}" git push "$MIRROR_URL" "$BRANCH:$BRANCH"
mirror_rev="$(GIT_SSH_COMMAND="${GIT_SSH_COMMAND:-ssh -o ClearAllForwardings=yes}" git ls-remote "$MIRROR_URL" "refs/heads/$BRANCH" | awk '{print $1}')"
if [[ "$mirror_rev" != "$local_rev" ]]; then
  echo "[workship-wave-start] Workship Git Repo differs after push" >&2
  echo "local : $local_rev" >&2
  echo "Workship Git Repo: $mirror_rev" >&2
  exit 1
fi

echo "[workship-wave-start] ready"
echo "[workship-wave-start] origin/local/Workship Git Repo $BRANCH -> $local_rev"
