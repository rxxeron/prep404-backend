-- Bulk clean-up of the question bank (db/clean): one row per question touched, with what it looked like before, so a
-- whole batch can be undone. No question, option or version is ever deleted.
SET search_path = content, public;

CREATE TABLE question_cleanup (
  batch               text NOT NULL,
  question_id         uuid NOT NULL REFERENCES questions(id),
  action              text NOT NULL CHECK (action IN ('clean', 'review', 'hide')),
  reasons             text[] NOT NULL CHECK (cardinality(reasons) > 0),
  note                text NOT NULL,
  base_version        integer NOT NULL,            -- the version the plan was made from; a question edited since is skipped
  suggested_topic_id  integer,                     -- a suggestion for the reviewer, never applied
  copy_of             uuid,
  content             jsonb,                       -- cleaned text, NULL when only the status changes
  content_hash        bytea,
  old                 jsonb,                       -- the question before the batch
  new_version         integer,
  applied_at          timestamptz,
  undone_at           timestamptz,
  PRIMARY KEY (batch, question_id)
);
CREATE INDEX question_cleanup_question ON question_cleanup (question_id);

CREATE FUNCTION question_snapshot(q questions) RETURNS jsonb LANGUAGE sql STABLE SET search_path = content, public AS $$
  SELECT jsonb_build_object('stem', q.stem, 'explanation', q.explanation, 'modelAnswer', q.model_answer, 'hints', to_jsonb(q.hints), 'topicId', q.topic_id,
    'difficulty', q.difficulty, 'passageId', q.passage_id, 'status', q.status, 'approvedVersion', q.approved_version, 'contentHash', encode(q.content_hash, 'hex'),
    'options', (SELECT coalesce(jsonb_agg(jsonb_build_object('position', o.position, 'body', o.body, 'isCorrect', o.is_correct) ORDER BY o.position), '[]') FROM question_options o WHERE o.question_id = q.id),
    'sources', (SELECT coalesce(jsonb_agg(jsonb_build_object('institutionCode', s.institution_code, 'unitCode', s.unit_code, 'examYear', nullif(s.exam_year, 0), 'bookRef', s.book_ref)), '[]') FROM question_sources s WHERE s.question_id = q.id))
$$;

-- Freezes the working copy of these questions as their live version, and announces the kinds learners are served.
CREATE FUNCTION question_cleanup_publish(ids uuid[]) RETURNS integer LANGUAGE plpgsql SET search_path = content, public AS $$
DECLARE n integer;
BEGIN
  INSERT INTO question_versions (question_id, version, topic_id, subject_code, difficulty, passage_id, stem, options, correct_option, explanation, hints, approved_by, kind, model_answer)
    SELECT q.id, q.version, q.topic_id, s.code, q.difficulty, q.passage_id, q.stem,
      (SELECT coalesce(jsonb_agg(jsonb_build_object('pos', o.position, 'body', o.body) ORDER BY o.position), '[]') FROM question_options o WHERE o.question_id = q.id),
      (SELECT o.position FROM question_options o WHERE o.question_id = q.id AND o.is_correct), q.explanation, q.hints,
      '00000000-0000-0000-0000-000000000001', q.kind, q.model_answer
    FROM questions q JOIN topics t ON t.id = q.topic_id JOIN chapters c ON c.id = t.chapter_id JOIN subjects s ON s.id = c.subject_id WHERE q.id = ANY (ids);
  UPDATE questions SET approved_version = version WHERE id = ANY (ids);
  INSERT INTO outbox (topic, aggregate_id, payload)
    SELECT 'question.approved', v.question_id, jsonb_build_object('questionId', v.question_id, 'version', v.version, 'topicId', v.topic_id, 'subjectCode', v.subject_code,
      'difficulty', v.difficulty, 'passageId', v.passage_id, 'stem', v.stem, 'options', v.options, 'correctOption', v.correct_option, 'explanation', v.explanation, 'hints', to_jsonb(v.hints))
    FROM question_versions v JOIN questions q ON q.id = v.question_id AND q.approved_version = v.version WHERE q.id = ANY (ids) AND v.kind IN ('mcq', 'cloze');
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;

-- Applies a loaded batch. Skips (leaves applied_at NULL) any question that was edited or retired since the plan, or is in an open exam.
CREATE FUNCTION question_cleanup_apply(b text) RETURNS TABLE (what text, n bigint) LANGUAGE plpgsql SET search_path = content, public AS $$
DECLARE sys constant uuid := '00000000-0000-0000-0000-000000000001'; todo uuid[]; act text; sent bigint; gone bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM question_cleanup c WHERE c.batch = b AND c.applied_at IS NOT NULL) THEN RAISE EXCEPTION 'batch % was already applied', b; END IF;
  PERFORM 1 FROM questions q WHERE q.id IN (SELECT c.question_id FROM question_cleanup c WHERE c.batch = b) ORDER BY q.id FOR UPDATE;
  SELECT coalesce(array_agg(q.id), '{}') INTO todo FROM questions q JOIN question_cleanup c ON c.question_id = q.id AND c.batch = b
    WHERE q.version = c.base_version AND q.status <> 'retired'
      AND NOT EXISTS (SELECT 1 FROM exam_items ei JOIN exams e ON e.id = ei.exam_id WHERE ei.question_id = q.id AND e.status IN ('scheduled', 'live'));
  UPDATE question_cleanup c SET old = question_snapshot(q), new_version = q.version + 1, applied_at = now()
    FROM questions q WHERE c.batch = b AND q.id = c.question_id AND q.id = ANY (todo);
  INSERT INTO question_revisions (question_id, version, snapshot, edited_by, note)
    SELECT c.question_id, c.base_version, c.old, sys, c.note FROM question_cleanup c WHERE c.batch = b AND c.applied_at IS NOT NULL;
  -- hidden copies go first, so a cleaned question may take over the text of a copy that is being hidden
  FOREACH act IN ARRAY ARRAY['hide', 'review', 'clean'] LOOP
    UPDATE questions q SET version = c.new_version,
        status = CASE act WHEN 'hide' THEN 'retired'::question_status WHEN 'review' THEN 'in_review' ELSE q.status END,
        approved_version = CASE act WHEN 'clean' THEN q.approved_version END,
        stem = coalesce(c.content->>'stem', q.stem),
        explanation = CASE WHEN c.content IS NULL THEN q.explanation ELSE c.content->>'explanation' END,
        model_answer = CASE WHEN c.content IS NULL THEN q.model_answer ELSE c.content->>'modelAnswer' END,
        content_hash = coalesce(c.content_hash, q.content_hash)
      FROM question_cleanup c WHERE c.batch = b AND c.applied_at IS NOT NULL AND c.action = act AND q.id = c.question_id;
  END LOOP;
  UPDATE question_options o SET body = x.body FROM question_cleanup c, jsonb_to_recordset(c.content->'options') AS x(pos smallint, body text)
    WHERE c.batch = b AND c.applied_at IS NOT NULL AND c.content IS NOT NULL AND o.question_id = c.question_id AND o.position = x.pos AND o.body <> x.body;
  INSERT INTO question_reviews (question_id, version, reviewer_id, decision, note)
    SELECT c.question_id, c.new_version, sys, CASE c.action WHEN 'hide' THEN 'reject' ELSE 'request_changes' END, c.note
    FROM question_cleanup c WHERE c.batch = b AND c.applied_at IS NOT NULL AND c.action <> 'clean';
  INSERT INTO outbox (topic, aggregate_id, payload)
    SELECT 'question.withdrawn', q.id, jsonb_build_object('questionId', q.id, 'version', (c.old->>'approvedVersion')::int)
    FROM question_cleanup c JOIN questions q ON q.id = c.question_id
    WHERE c.batch = b AND c.applied_at IS NOT NULL AND c.action <> 'clean' AND c.old->>'approvedVersion' IS NOT NULL AND q.kind IN ('mcq', 'cloze');
  GET DIAGNOSTICS gone = ROW_COUNT;
  sent := question_cleanup_publish(ARRAY(SELECT c.question_id FROM question_cleanup c WHERE c.batch = b AND c.applied_at IS NOT NULL AND c.action = 'clean' AND c.old->>'approvedVersion' IS NOT NULL));
  RETURN QUERY SELECT c.action || CASE WHEN c.applied_at IS NULL THEN ' (skipped: changed since the plan)' ELSE '' END, count(*) FROM question_cleanup c WHERE c.batch = b GROUP BY 1
    UNION ALL SELECT 'taken away from learners', gone UNION ALL SELECT 'sent to learners with cleaned text', sent ORDER BY 1;
END $$;

-- Puts every question of a batch back as it was, as a new version (consumers never go back to a withdrawn one).
-- A question edited or reviewed since the batch keeps the newer work and is counted as left alone.
CREATE FUNCTION question_cleanup_undo(b text) RETURNS TABLE (what text, n bigint) LANGUAGE plpgsql SET search_path = content, public AS $$
DECLARE sys constant uuid := '00000000-0000-0000-0000-000000000001'; ids uuid[]; sent bigint; hidden boolean;
BEGIN
  PERFORM 1 FROM questions q WHERE q.id IN (SELECT c.question_id FROM question_cleanup c WHERE c.batch = b) ORDER BY q.id FOR UPDATE;
  SELECT coalesce(array_agg(q.id), '{}') INTO ids FROM questions q JOIN question_cleanup c ON c.question_id = q.id AND c.batch = b
    WHERE c.applied_at IS NOT NULL AND c.undone_at IS NULL AND q.version = c.new_version
      AND q.status = CASE c.action WHEN 'hide' THEN 'retired'::question_status WHEN 'review' THEN 'in_review' ELSE (c.old->>'status')::question_status END;
  INSERT INTO question_revisions (question_id, version, snapshot, edited_by, note)
    SELECT q.id, q.version, question_snapshot(q), sys, 'Undo of question clean-up ' || b FROM questions q WHERE q.id = ANY (ids);
  UPDATE question_options o SET body = x.body FROM question_cleanup c, jsonb_to_recordset(c.old->'options') AS x("position" smallint, body text)
    WHERE c.batch = b AND c.question_id = ANY (ids) AND c.content IS NOT NULL AND o.question_id = c.question_id AND o.position = x."position" AND o.body <> x.body;
  -- the reverse order: cleaned questions give their text back before the hidden copies return
  FOREACH hidden IN ARRAY ARRAY[false, true] LOOP
    UPDATE questions q SET version = q.version + 1, status = (c.old->>'status')::question_status, stem = c.old->>'stem', explanation = c.old->>'explanation',
        model_answer = c.old->>'modelAnswer', content_hash = decode(c.old->>'contentHash', 'hex')
      FROM question_cleanup c WHERE c.batch = b AND q.id = c.question_id AND q.id = ANY (ids) AND (c.action = 'hide') = hidden;
  END LOOP;
  UPDATE question_cleanup c SET undone_at = now() WHERE c.batch = b AND c.question_id = ANY (ids);
  sent := question_cleanup_publish(ARRAY(SELECT c.question_id FROM question_cleanup c WHERE c.batch = b AND c.question_id = ANY (ids) AND c.old->>'approvedVersion' IS NOT NULL));
  RETURN QUERY SELECT 'put back'::text, cardinality(ids)::bigint UNION ALL SELECT 'returned to learners', sent
    UNION ALL SELECT 'left alone (changed since the clean-up)', count(*) FROM question_cleanup c WHERE c.batch = b AND c.applied_at IS NOT NULL AND c.undone_at IS NULL;
END $$;

REVOKE ALL ON FUNCTION question_snapshot(questions), question_cleanup_publish(uuid[]), question_cleanup_apply(text), question_cleanup_undo(text) FROM PUBLIC;
