#!/usr/bin/env bash
# Server side of the "Load question bank" workflow: replaces the questions of the bank with a prepared set (db/load/prepare.ts).
#   trial <batch> <keep-papers yes|no>              loads the set from stdin (gzipped NDJSON), prints the counts, then rolls back
#   apply <batch> <keep-papers yes|no> <expected>   backs up the question tables first, then does the same and commits
#   undo  <batch>                                   puts the bank back as it was
# Nothing is deleted: the old questions are hidden (db/migrations/0057_question_load.sql).
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
mode="${1:?mode}"; batch="${2:?batch}"; keep="${3:-yes}"; expected="${4:-}"
[[ "$batch" =~ ^[a-z0-9-]{3,40}$ ]] || { echo "bad batch name"; exit 1; }
[[ "$keep" == yes || "$keep" == no ]] || { echo "keep-papers must be yes or no"; exit 1; }
[[ -z "$expected" || "$expected" =~ ^[0-9]+/[0-9]+/[0-9]+$ ]] || { echo "bad expected counts"; exit 1; }
set -a
# shellcheck source=/dev/null
source .env
set +a
sql() { docker compose -f docker-compose.yml -f docker-compose.prod.yml exec -T -e PGPASSWORD="${POSTGRES_PASSWORD}" postgres \
  psql -X -q -v ON_ERROR_STOP=1 -U postgres -d prep404 "$@"; }

load() { # COPY in CSV mode with control characters as quote and delimiter takes each JSON line as it is
  local set="$1" end="$2" want="$3"
  cat <<SQL
BEGIN;
SET LOCAL lock_timeout = '15s';
SET LOCAL statement_timeout = 0;
SET LOCAL work_mem = '32MB';
CREATE TEMP TABLE load_in (line jsonb) ON COMMIT DROP;
COPY load_in FROM STDIN WITH (FORMAT csv, DELIMITER E'\x02', QUOTE E'\x01');
SQL
  gunzip -c "$set"
  cat <<SQL
\\.
SELECT * FROM content.question_load_apply('$batch', $([[ "$keep" == yes ]] && echo true || echo false), $want);
-- answers and explanations that the books printed inside the questions (migration 0058)
SELECT * FROM content.question_cleanup_printed('$batch-printed');
SET CONSTRAINTS ALL IMMEDIATE;
SELECT status, count(*) FROM content.questions GROUP BY 1 ORDER BY 1;
$end;
SQL
}

case "$mode" in
  trial | apply)
    set=$(mktemp)
    trap 'rm -f "$set"' EXIT
    cat > "$set"
    gunzip -t "$set"
    # the set is written several times (three copies, indexes, the log of changes): ask for ten times its unpacked size
    need=$(( $(gunzip -c "$set" | wc -c) * 10 / 1024 )); free=$(df --output=avail -k / | tail -1 | tr -d ' ')
    echo "disk: needs about $((need / 1024)) MB, free $((free / 1024)) MB"
    [ "$free" -gt "$need" ] || { echo "not enough disk space, nothing changed"; exit 1; }
    if [[ "$mode" == apply ]]; then
      [ -n "$expected" ] || { echo "apply needs the counts the trial printed"; exit 1; }
      bash deploy/lightsail/backup-questions.sh
      load "$set" COMMIT "'$expected'" | sql
      sql -c "ANALYZE content.questions, content.question_options, content.question_versions, assessment.question_versions, battle.question_versions" </dev/null
      echo "applied batch $batch"
    else
      load "$set" ROLLBACK NULL | sql
      echo "trial run of batch $batch: everything rolled back, nothing changed"
    fi ;;
  undo) sql -1 -c "SELECT * FROM content.question_cleanup_undo('$batch-printed')" -c "SELECT * FROM content.question_load_undo('$batch')" </dev/null ;;
  *) echo "unknown mode $mode"; exit 1 ;;
esac
