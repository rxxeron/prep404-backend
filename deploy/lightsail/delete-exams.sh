#!/usr/bin/env bash
# Server side of the "Delete all exams" workflow (delete-exams.sql).
#   trial             deletes, prints the counts, then rolls back
#   apply <expected>  saves the whole database first, then does the same and commits
# To get something back: restore the saved file into an empty database first, never straight over the live one.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
mode="${1:?mode}"; expected="${2:-}"
[[ -z "$expected" || "$expected" =~ ^[0-9]+/[0-9]+/[0-9]+$ ]] || { echo "bad expected counts"; exit 1; }
set -a
# shellcheck source=/dev/null
source .env
set +a
dc() { docker compose -f docker-compose.yml -f docker-compose.prod.yml "$@"; }
pg() { dc exec -T -e PGPASSWORD="${POSTGRES_PASSWORD}" postgres "$@"; }
sql() { pg psql -X -q -v ON_ERROR_STOP=1 -U postgres -d prep404 "$@"; }
run() { { echo "BEGIN; SET LOCAL app.expected = '$expected';"; cat deploy/lightsail/delete-exams.sql; echo "$1;"; } | sql; }
case "$mode" in
  trial) run ROLLBACK; echo "trial: everything rolled back, nothing changed" ;;
  apply)
    [ -n "$expected" ] || { echo "apply needs the counts the trial printed"; exit 1; }
    dir=/var/backups/prep404-questions; mkdir -p "$dir" && chmod 700 "$dir"
    dump="$dir/before-exam-delete-$(date -u +%Y%m%dT%H%M%SZ).dump"
    trap 'rm -f "$dump.tmp"' EXIT
    pg pg_dump -U postgres -Fc prep404 </dev/null > "$dump.tmp"
    for t in content.exams assessment.exam_projection assessment.practice_sessions; do     # the backup only counts if its rows match
      live=$(sql -tAc "SELECT count(*) FROM $t" </dev/null)
      saved=$(pg pg_restore --data-only -n "${t%.*}" -t "${t#*.}" -f - < "$dump.tmp" | awk '/^COPY /{on=1;next} /^\\\.$/{on=0} on{n++} END{print n+0}')
      echo "$t: live $live, in backup $saved"
      [ "$live" = "$saved" ] || { echo "row counts differ; nothing deleted"; exit 1; }
    done
    mv "$dump.tmp" "$dump"; echo "saved $dump ($(stat -c %s "$dump") bytes)"
    run COMMIT
    dc restart content assessment battle        # they keep exams in memory
    echo "all exams are deleted" ;;
  *) echo "unknown mode $mode"; exit 1 ;;
esac
