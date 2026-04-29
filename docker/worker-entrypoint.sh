#!/usr/bin/env bash
set -euo pipefail

: "${WORKSHIP_URL:?missing WORKSHIP_URL}"
: "${TASK_ID:?missing TASK_ID}"
: "${TASK_TOKEN:?missing TASK_TOKEN}"

if [ ! -x /usr/local/bin/workship-bootstrap.sh ]; then
  echo "missing /usr/local/bin/workship-bootstrap.sh" >&2
  exit 1
fi

/usr/local/bin/workship-bootstrap.sh

exec tail -f /dev/null
