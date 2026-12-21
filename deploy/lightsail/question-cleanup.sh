#!/usr/bin/env bash
# Server side of the "Clean question bank" workflow. The plan is made on the GitHub runner, not here.
#   export          every question as gzipped NDJSON on stdout (read only)
#   trial <batch>   loads the plan from stdin (gzipped NDJSON), applies it, prints the counts, then rolls back
#   apply <batch>   backs up the question tables first, then does the same and commits
#   undo  <batch>   puts the batch back
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
mode="${1:?mode}"; batch="${2:-}"
if [[ "$mode" != export && ! "$batch" =~ ^[a-z0-9-]{3,40}$ ]]; then echo "bad batch name"; exit 1; fi
set -a
# shellcheck source=/dev/null
source .env
set +a
sql() { docker compose -f docker-compose.yml -f docker-compose.prod.yml exec -T -e PGPASSWORD="${POSTGRES_PASSWORD}" postgres \
  psql -X -q -v ON_ERROR_STOP=1 -U postgres -d prep404 "$@"; }

load() { # the plan as SQL. COPY in CSV mode with control characters as quote and delimiter takes each JSON line as it is
  local plan="$1" end="$2"
  cat <<SQL
BEGIN;
SET LOCAL lock_timeout = '10s';
CREATE TEMP TABLE plan_in (line jsonb) ON COMMIT DROP;
COPY plan_in FROM STDIN WITH (FORMAT csv, DELIMITER E'\x02', QUOTE E'\x01');
SQL
  gunzip -c "$plan"
  cat <<SQL
\\.
INSERT INTO content.question_cleanup (batch, question_id, action, reasons, note, base_version, suggested_topic_id, copy_of, content, content_hash)
  SELECT '$batch', (line->>'id')::uuid, line->>'action', ARRAY(SELECT jsonb_array_elements_text(line->'reasons')), line->>'note', (line->>'baseVersion')::int,
    (line->>'suggestedTopicId')::int, (line->>'copyOf')::uuid, nullif(line->'content', 'null'), decode(line->>'hash', 'hex') FROM plan_in;
SELECT * FROM content.question_cleanup_apply('$batch');
SET CONSTRAINTS ALL IMMEDIATE;
SELECT status, count(*) FROM content.questions GROUP BY 1 ORDER BY 1;
$end;
SQL
}

case "$mode" in
  export)
    sql -c "COPY (
      SELECT json_build_object('topic', json_build_object('id', t.id, 'subject', s.code, 'code', t.code, 'name', t.name))::text
        FROM content.topics t JOIN content.chapters c ON c.id = t.chapter_id JOIN content.subjects s ON s.id = c.subject_id
      UNION ALL
      SELECT json_build_object('id', q.id, 'kind', q.kind, 'status', q.status, 'approvedVersion', q.approved_version, 'version', q.version, 'stem', q.stem,
        'explanation', q.explanation, 'modelAnswer', q.model_answer, 'topicId', q.topic_id, 'hash', encode(q.content_hash, 'hex'),
        'options', coalesce((SELECT json_agg(json_build_array(o.position, o.body, o.is_correct) ORDER BY o.position) FROM content.question_options o WHERE o.question_id = q.id), '[]'))::text
        FROM content.questions q
      ) TO STDOUT WITH (FORMAT csv, DELIMITER E'\x02', QUOTE E'\x01')" </dev/null | gzip ;;
  trial | apply)
    plan=$(mktemp)
    trap 'rm -f "$plan"' EXIT
    cat > "$plan"
    gunzip -t "$plan"
    if [[ "$mode" == apply ]]; then
      bash deploy/lightsail/backup-questions.sh
      load "$plan" COMMIT | sql
      echo "applied batch $batch"
    else
      load "$plan" ROLLBACK | sql
      echo "trial run of batch $batch: everything rolled back, nothing changed"
    fi ;;
  undo) sql -1 -c "SELECT * FROM content.question_cleanup_undo('$batch')" </dev/null ;;
  *) echo "unknown mode $mode"; exit 1 ;;
esac
