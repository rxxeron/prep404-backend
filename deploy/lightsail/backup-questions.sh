#!/usr/bin/env bash
# On-demand backup of the question tables, taken before a bulk clean-up. Reads the database, never writes to it.
# Run by the "Back up question tables" workflow, or on the server:  sudo bash deploy/lightsail/backup-questions.sh
# Kept outside /var/backups/prep404 so the nightly script's 14-day clean-up never deletes it.
# Restore into an empty database first, never straight over the live one:  pg_restore -d <scratch db> <file>
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
set -a
# shellcheck source=/dev/null
source .env
set +a
dir=/var/backups/prep404-questions
mkdir -p "$dir" && chmod 700 "$dir"
dump="$dir/questions-$(date -u +%Y%m%dT%H%M%SZ).dump"
tmp="${dump}.tmp"
trap 'rm -f "$tmp"' EXIT
pg() { docker compose -f docker-compose.yml -f docker-compose.prod.yml exec -T -e PGPASSWORD="${POSTGRES_PASSWORD}" postgres "$@"; }

# every content table (questions, options, versions, revisions, reviews, sources, media, passages, sets, exams,
# subjects/chapters/topics, books) and the assessment copies that learners are graded on
pg pg_dump -U postgres -Fc -t 'content.*' -t 'assessment.question_*' -t 'assessment.exam_items' \
  -t 'assessment.exam_versions' -t 'assessment.exam_projection' prep404 </dev/null > "$tmp"

# Read the whole file back: the backup only counts if the rows in it match the live tables.
for t in questions question_options question_versions; do
  live=$(pg psql -U postgres -d prep404 -tAc "SELECT count(*) FROM content.$t" </dev/null)
  saved=$(pg pg_restore --data-only -n content -t "$t" -f - < "$tmp" | awk '/^COPY /{on=1;next} /^\\\.$/{on=0} on{n++} END{print n+0}')
  echo "content.$t: live $live, in backup $saved"
  [ "$live" = "$saved" ] || { echo "row counts differ; no backup kept (retry if questions were being edited)"; exit 1; }
done
mv "$tmp" "$dump"
echo "saved $dump ($(stat -c %s "$dump") bytes, sha256 $(sha256sum "$dump" | cut -d' ' -f1))"
