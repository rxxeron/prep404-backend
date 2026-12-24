#!/usr/bin/env bash
# Checks this server and messages your phone when something breaks, and again when it is fixed.
# Installed by deploy.sh to run every 5 minutes. It cannot report the whole server being off: the "Uptime check"
# workflow in rxxeron/prep404 watches from outside.
set -euo pipefail
cd "$(dirname "$0")/../.."
set -a
# shellcheck source=/dev/null
source .env
set +a
BACKUP_DIR="${BACKUP_DIR:-/var/backups/prep404}"
STATE_FILE="${STATE_FILE:-/var/lib/prep404/watch-state}"
mkdir -p "$(dirname "$STATE_FILE")"

problems() {
  local list files="-f docker-compose.yml -f docker-compose.prod.yml"
  if [[ -f deploy/observability/docker-compose.observability.yml ]]; then files+=" -f deploy/observability/docker-compose.observability.yml"; fi   # the log store too
  # shellcheck disable=SC2086
  if list=$(docker compose $files ps -a --format '{{.Service}} {{.State}} {{.Health}}' 2>/dev/null) && [[ -n "$list" ]]; then
    # migrate runs once and stops, so it is meant to be "exited"
    awk '$1 != "migrate" && ($2 != "running" || $3 == "unhealthy") { print $1 " is " ($2 == "running" ? $3 : $2) }' <<<"$list"
  else
    echo "Docker is not answering"
  fi
  local used
  used=$(df -P / | awk 'NR==2 { sub("%", "", $5); print $5 }')
  if (( used >= 85 )); then echo "the disk is almost full"; fi
  # nothing at all is reported too: a backup that never ran is the case that hurts most
  if [[ -z "$(find "$BACKUP_DIR" -name '*.dump' -mmin -1800 2>/dev/null | head -n 1)" ]]; then echo "no database backup in the last 30 hours"; fi
}

now=$(problems)
before=$(cat "$STATE_FILE" 2>/dev/null || true)
[[ "$now" == "$before" ]] && exit 0
# a deploy restarts containers for a moment: look twice before waking anyone
if [[ -n "$now" ]]; then
  sleep "${RECHECK_SECONDS:-90}"
  now=$(problems)
  [[ "$now" == "$before" ]] && exit 0
fi
if [[ -n "$now" ]]; then bash deploy/lightsail/notify.sh "problem on the server: ${now//$'\n'/; }"
elif [[ -n "$before" ]]; then bash deploy/lightsail/notify.sh "all clear, the server is healthy again"
fi
# written last: if the message could not be sent, the next run tries again
printf '%s' "$now" > "$STATE_FILE"
