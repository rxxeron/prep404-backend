#!/usr/bin/env bash
# Nightly database dump: 14 days on this server, plus a copy in a private bucket somewhere else when BACKUP_S3_* is set
# in .env (any S3-compatible storage). deploy.sh installs it to run at 03:15 UTC. A failure is sent to your phone.
# Also turn on Lightsail automatic snapshots in the console for whole-disk backups.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
set -a
# shellcheck source=/dev/null
source .env
set +a
BACKUP_DIR="${BACKUP_DIR:-/var/backups/prep404}"
mkdir -p "$BACKUP_DIR" && chmod 700 "$BACKUP_DIR"
name="prep404-$(date -u +%F).dump"
dump="$BACKUP_DIR/$name"
tmp="${dump}.tmp"
step="saving the database"
finish() {
  local code=$?
  rm -f "$tmp"
  if (( code != 0 )); then bash deploy/lightsail/notify.sh "the nightly backup failed while ${step}" || true; fi
}
trap finish EXIT
pg() { docker compose -f docker-compose.yml -f docker-compose.prod.yml exec -T -e PGPASSWORD="${POSTGRES_PASSWORD}" postgres "$@"; }

pg pg_dump -U postgres -Fc prep404 </dev/null > "$tmp"
step="checking the saved file"
# reads the whole file back; a cut-off dump fails here instead of on the day it is needed
pg pg_restore -f /dev/null < "$tmp"
mv -f "$tmp" "$dump"
find "$BACKUP_DIR" -name '*.dump' -mtime +14 -delete
echo "saved $dump ($(stat -c %s "$dump") bytes)"

if [[ -z "${BACKUP_S3_BUCKET:-}" ]]; then
  echo "no off-server copy: BACKUP_S3_BUCKET is not set (see README, Backups)"
  exit 0
fi
step="copying it off the server"
export AWS_ACCESS_KEY_ID="${BACKUP_S3_ACCESS_KEY_ID:?missing in .env}" AWS_SECRET_ACCESS_KEY="${BACKUP_S3_SECRET_ACCESS_KEY:?missing in .env}"
export AWS_DEFAULT_REGION="${BACKUP_S3_REGION:-auto}" AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required
endpoint=()
[[ -n "${BACKUP_S3_ENDPOINT:-}" ]] && endpoint=(--endpoint-url "$BACKUP_S3_ENDPOINT")
# keys are passed by name, so they never show in the process list
s3() {
  docker run --rm -v "$BACKUP_DIR:/backup:ro" -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e AWS_DEFAULT_REGION \
    -e AWS_REQUEST_CHECKSUM_CALCULATION -e AWS_RESPONSE_CHECKSUM_VALIDATION amazon/aws-cli:2.27.50 "$@" ${endpoint[@]+"${endpoint[@]}"}
}
s3 s3 cp "/backup/$name" "s3://$BACKUP_S3_BUCKET/database/$name" --only-show-errors
step="checking the copy off the server"
there=$(s3 s3api head-object --bucket "$BACKUP_S3_BUCKET" --key "database/$name" --query ContentLength --output text | tr -d '\r')
[[ "$there" == "$(stat -c %s "$dump")" ]] || { echo "the copy has a different size ($there bytes)"; exit 1; }
echo "copied to s3://$BACKUP_S3_BUCKET/database/$name"
