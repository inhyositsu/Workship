#!/bin/sh
# Stage-1 stub baked into worker-base template at /usr/local/bin/workship-bootstrap.sh.
# Fetches the canonical stage-2 bootstrap from Workship and execs it, so
# the repo stays single source of truth and template doesn't need rebaking
# when bootstrap logic changes.
#
# Invoked by systemd (workship-bootstrap.service) on first boot, with
# WORKSHIP_URL / TASK_ID / TASK_TOKEN from /etc/workship-task.env.
set -eu
: "${WORKSHIP_URL:?}"
: "${TASK_ID:?}"
: "${TASK_TOKEN:?}"

STAGE2=/run/workship-bootstrap-stage2.sh
echo "[stub $(date -Is)] fetching stage-2 bootstrap from $WORKSHIP_URL"
curl -fsSL "$WORKSHIP_URL/scripts/worker-bootstrap.sh" -o "$STAGE2"
chmod +x "$STAGE2"
exec bash "$STAGE2"
