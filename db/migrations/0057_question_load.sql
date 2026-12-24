-- 0057: replace the questions of the bank with a prepared set in one step (deploy/lightsail/question-load.sh). Nothing is deleted: the old
-- questions are hidden, and a whole batch can be undone. This file only makes the tools; it changes no question.
SET search_path = content, public;

CREATE TABLE question_load (
  batch          text NOT NULL,
  question_id    uuid NOT NULL REFERENCES questions(id),
  action         text NOT NULL CHECK (action IN ('added', 'back', 'kept', 'hidden')),   -- back: loaded before, hidden since, shown again
  old_status     question_status,                  -- the question before the batch
  old_approved   integer,
  old_trust      smallint,
  in_assessment  integer,                          -- the version practice and battles were using
  in_battle      integer,
  applied_at     timestamptz NOT NULL DEFAULT now(),
  undone_at      timestamptz,
  PRIMARY KEY (batch, question_id)
);
CREATE INDEX question_load_question ON question_load (question_id);

-- Reads the prepared set from the temporary table load_in (line jsonb), one question per row:
--   {"id", "hash", "subject", "chapter", "topic", "sure", "stem", "explanation", "options": ["..."], "correct": 1, "trust": 0..2,
--    "from": "how the answer is known", "bankId", "sources": [{"i": "DU", "y": 2019, "r": "..."}]}
-- keep_papers: questions of the ready question sets, and questions about a text, stay even when the set does not hold them.
-- expected: "added/kept/hidden" of the trial run; anything else stops the batch.
CREATE FUNCTION question_load_apply(b text, keep_papers boolean, expected text DEFAULT NULL) RETURNS TABLE (what text, n bigint)
LANGUAGE plpgsql SET search_path = content, public AS $$
#variable_conflict use_column
DECLARE sys constant uuid := '00000000-0000-0000-0000-000000000001'; total text; bad bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM question_load WHERE batch = b) THEN RAISE EXCEPTION 'batch % was already used', b; END IF;
  -- nobody edits the bank in the middle; reading goes on
  LOCK TABLE questions IN SHARE ROW EXCLUSIVE MODE;

  CREATE TEMP TABLE l ON COMMIT DROP AS
    SELECT DISTINCT ON (line->>'hash') (line->>'id')::uuid AS id, decode(line->>'hash', 'hex') AS hash, line->>'subject' AS subject, line->>'chapter' AS chapter,
      line->>'topic' AS topic, (line->>'sure')::boolean AS sure, line->>'stem' AS stem, line->>'explanation' AS explanation, line->'options' AS options,
      (line->>'correct')::smallint AS correct, (line->>'trust')::smallint AS trust, line->>'from' AS answer_from, line->>'bankId' AS bank_id,
      coalesce(line->'sources', '[]') AS sources, NULL::integer AS topic_id
    FROM load_in ORDER BY line->>'hash', (line->>'trust')::smallint DESC, line->>'id';
  SELECT count(*) INTO bad FROM l WHERE coalesce(length(stem), 0) < 5 OR jsonb_array_length(options) NOT BETWEEN 2 AND 6 OR correct NOT BETWEEN 1 AND jsonb_array_length(options)
    OR trust NOT BETWEEN 0 AND 2 OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(options) o WHERE btrim(o) = '');
  IF bad > 0 THEN RAISE EXCEPTION '% questions of the set are not complete', bad; END IF;

  -- the topic by its code; one that is not here falls back to the first topic of its chapter, marked as not sure
  CREATE TEMP TABLE place ON COMMIT DROP AS
    SELECT d.subject, d.chapter, d.topic,
      (SELECT t.id FROM topics t JOIN chapters c ON c.id = t.chapter_id JOIN subjects s ON s.id = c.subject_id
        WHERE s.code = d.subject AND t.code = d.topic ORDER BY (c.code = d.chapter) DESC, t.id LIMIT 1) AS exact,
      (SELECT t.id FROM topics t JOIN chapters c ON c.id = t.chapter_id JOIN subjects s ON s.id = c.subject_id
        WHERE s.code = d.subject AND c.code = d.chapter ORDER BY t.sort_order, t.id LIMIT 1) AS near
    FROM (SELECT DISTINCT subject, chapter, topic FROM l) d;
  UPDATE l SET topic_id = coalesce(p.exact, p.near), sure = l.sure AND p.exact IS NOT NULL
    FROM place p WHERE p.subject = l.subject AND p.chapter IS NOT DISTINCT FROM l.chapter AND p.topic IS NOT DISTINCT FROM l.topic;
  CREATE TEMP TABLE report (what text, n bigint) ON COMMIT DROP;
  INSERT INTO report SELECT 'left out: its subject or chapter is not here', count(*) FROM l WHERE topic_id IS NULL;
  DELETE FROM l WHERE topic_id IS NULL;
  CREATE UNIQUE INDEX ON l (hash); CREATE UNIQUE INDEX ON l (id); ANALYZE l;

  -- questions of an exam that has not closed are never touched
  CREATE TEMP TABLE busy ON COMMIT DROP AS
    SELECT ei.question_id AS id FROM exam_items ei JOIN exams e ON e.id = ei.exam_id WHERE e.status IN ('scheduled', 'live')
    UNION SELECT ei.question_id FROM assessment.exam_items ei JOIN assessment.exam_projection p ON p.exam_id = ei.exam_id WHERE p.status IN ('scheduled', 'live') AND p.closes_at > now();
  -- already here with the same text, options and answer: it stays, with its level, its history and its place
  CREATE TEMP TABLE same ON COMMIT DROP AS
    SELECT q.id, l.id AS load_id, l.trust FROM questions q JOIN l ON l.hash = q.content_hash
      JOIN question_versions v ON v.question_id = q.id AND v.version = q.approved_version WHERE q.status = 'approved' AND v.correct_option = l.correct;
  DELETE FROM l USING same s WHERE s.load_id = l.id;
  CREATE TEMP TABLE stay ON COMMIT DROP AS SELECT id FROM same UNION SELECT id FROM busy;
  IF keep_papers THEN
    INSERT INTO stay SELECT q.id FROM questions q WHERE q.status = 'approved' AND q.approved_version IS NOT NULL AND (q.passage_id IS NOT NULL
      OR EXISTS (SELECT 1 FROM question_set_items i JOIN question_sets s ON s.code = i.set_code WHERE i.question_id = q.id AND s.status = 'ready')) EXCEPT SELECT id FROM stay;
  END IF;
  CREATE UNIQUE INDEX ON stay (id); ANALYZE stay;

  INSERT INTO question_load (batch, question_id, action, old_status, old_approved, old_trust, in_assessment, in_battle)
    SELECT b, q.id, CASE WHEN s.id IS NULL THEN 'hidden' ELSE 'kept' END, q.status, q.approved_version, a.trust, a.version, g.version
    FROM questions q LEFT JOIN stay s ON s.id = q.id LEFT JOIN assessment.question_versions a ON a.question_id = q.id AND a.is_current
      LEFT JOIN battle.question_versions g ON g.question_id = q.id AND g.is_current
    WHERE q.status <> 'retired';
  UPDATE questions q SET status = 'retired', approved_version = NULL FROM question_load r WHERE r.batch = b AND r.action = 'hidden' AND q.id = r.question_id;
  UPDATE assessment.question_versions a SET is_current = false FROM question_load r WHERE r.batch = b AND r.action = 'hidden' AND a.question_id = r.question_id AND a.is_current;
  UPDATE battle.question_versions g SET is_current = false FROM question_load r WHERE r.batch = b AND r.action = 'hidden' AND g.question_id = r.question_id AND g.is_current;
  UPDATE assessment.question_versions a SET trust = s.trust FROM same s WHERE a.question_id = s.id AND a.is_current AND a.trust < s.trust;
  UPDATE battle.question_versions g SET trust = s.trust FROM same s WHERE g.question_id = s.id AND g.is_current AND g.trust < s.trust;

  -- a question that stays (an open exam, a paper) with the same text and another answer: two answers to one question never go live together
  WITH clash AS (DELETE FROM l USING questions q WHERE q.content_hash = l.hash AND q.status <> 'retired' RETURNING l.id)
    INSERT INTO report SELECT 'left out: here with another answer, in an open exam or a paper', count(*) FROM clash;
  -- the id is made from the text and the answer, so a hidden question with this id is this very question
  INSERT INTO question_load (batch, question_id, action, old_status, old_approved) SELECT b, q.id, 'back', q.status, q.approved_version FROM questions q JOIN l ON l.id = q.id;
  UPDATE questions q SET status = 'approved', approved_version = (SELECT max(v.version) FROM question_versions v WHERE v.question_id = q.id)
    FROM question_load r WHERE r.batch = b AND r.action = 'back' AND q.id = r.question_id;

  INSERT INTO questions (id, kind, stem, explanation, topic_id, difficulty, status, content_hash, created_by, raw_metadata)
    SELECT l.id, 'mcq', l.stem, l.explanation, l.topic_id, 'medium', 'draft', l.hash, sys, jsonb_build_object('load', b, 'answerFrom', l.answer_from, 'bankId', l.bank_id)
    FROM l WHERE NOT EXISTS (SELECT 1 FROM question_load r WHERE r.batch = b AND r.question_id = l.id);
  INSERT INTO question_load (batch, question_id, action) SELECT b, l.id, 'added' FROM l WHERE NOT EXISTS (SELECT 1 FROM question_load r WHERE r.batch = b AND r.question_id = l.id);
  CREATE TEMP TABLE fresh ON COMMIT DROP AS SELECT l.*, s.code AS subject_code, (SELECT jsonb_agg(jsonb_build_object('pos', o.i, 'body', o.t) ORDER BY o.i) FROM jsonb_array_elements_text(l.options) WITH ORDINALITY o(t, i)) AS shown
    FROM l JOIN question_load r ON r.batch = b AND r.question_id = l.id AND r.action = 'added' JOIN topics t ON t.id = l.topic_id JOIN chapters c ON c.id = t.chapter_id JOIN subjects s ON s.id = c.subject_id;
  INSERT INTO question_options (question_id, position, body, is_correct) SELECT f.id, o.i, o.t, o.i = f.correct FROM fresh f, jsonb_array_elements_text(f.options) WITH ORDINALITY o(t, i);
  INSERT INTO question_sources (question_id, institution_code, exam_year, book_ref)
    SELECT f.id, x->>'i', coalesce((x->>'y')::smallint, 0), x->>'r' FROM fresh f, jsonb_array_elements(f.sources) x ON CONFLICT DO NOTHING;
  INSERT INTO question_versions (question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, explanation, approved_by, kind)
    SELECT f.id, 1, f.topic_id, f.subject_code, 'medium', f.stem, f.shown, f.correct, f.explanation, sys, 'mcq' FROM fresh f;
  UPDATE questions q SET status = 'approved', approved_version = 1 FROM fresh f WHERE q.id = f.id;
  -- the exam and battle services read their own copies; written here directly, because a hundred thousand messages would not fit in the queue
  INSERT INTO assessment.question_versions (question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, explanation, is_current, trust, topic_sure)
    SELECT f.id, 1, f.topic_id, f.subject_code, 'medium', f.stem, f.shown, f.correct, f.explanation, true, f.trust, f.sure FROM fresh f;
  INSERT INTO battle.question_versions (question_id, version, subject_code, difficulty, stem, options, correct_option, is_current, trust)
    SELECT f.id, 1, f.subject_code, 'medium', f.stem, f.shown, f.correct, true, f.trust FROM fresh f;
  UPDATE assessment.question_versions a SET is_current = true, trust = greatest(a.trust, l.trust) FROM question_load r JOIN questions q ON q.id = r.question_id JOIN l ON l.id = r.question_id
    WHERE r.batch = b AND r.action = 'back' AND a.question_id = q.id AND a.version = q.approved_version;
  UPDATE battle.question_versions g SET is_current = true, trust = greatest(g.trust, l.trust) FROM question_load r JOIN questions q ON q.id = r.question_id JOIN l ON l.id = r.question_id
    WHERE r.batch = b AND r.action = 'back' AND g.question_id = q.id AND g.version = q.approved_version;

  SELECT concat_ws('/', count(*) FILTER (WHERE action IN ('added', 'back')), count(*) FILTER (WHERE action = 'kept'), count(*) FILTER (WHERE action = 'hidden')) INTO total FROM question_load WHERE batch = b;
  IF expected IS NOT NULL AND expected <> total THEN RAISE EXCEPTION 'the load is now % but the trial approved was %: run a new trial', total, expected; END IF;
  RETURN QUERY SELECT r.action || CASE WHEN r.action = 'hidden' THEN ' (was ' || r.old_status || ')' ELSE '' END, count(*) FROM question_load r WHERE r.batch = b GROUP BY 1
    UNION ALL SELECT r.what, r.n FROM report r WHERE r.n > 0
    UNION ALL SELECT 'shown now, trust ' || a.trust, count(*) FROM assessment.question_versions a WHERE a.is_current GROUP BY a.trust
    UNION ALL SELECT 'shown now, ' || a.subject_code, count(*) FROM assessment.question_versions a WHERE a.is_current GROUP BY a.subject_code
    UNION ALL SELECT 'total added/kept/hidden: ' || total, NULL::bigint ORDER BY 1;
END $$;

-- Puts the bank back as it was before the batch. A question somebody changed since then keeps that newer work.
CREATE FUNCTION question_load_undo(b text) RETURNS TABLE (what text, n bigint) LANGUAGE plpgsql SET search_path = content, public AS $$
#variable_conflict use_column
DECLARE away bigint; restored bigint;
BEGIN
  LOCK TABLE questions IN SHARE ROW EXCLUSIVE MODE;
  CREATE TEMP TABLE un ON COMMIT DROP AS SELECT r.* FROM question_load r JOIN questions q ON q.id = r.question_id
    WHERE r.batch = b AND r.undone_at IS NULL AND ((r.action IN ('added', 'back') AND q.status = 'approved' AND NOT EXISTS (
        SELECT 1 FROM exam_items ei JOIN exams e ON e.id = ei.exam_id WHERE ei.question_id = q.id AND e.status IN ('scheduled', 'live')))
      OR (r.action = 'hidden' AND q.status = 'retired') OR r.action = 'kept');
  UPDATE questions q SET status = 'retired', approved_version = NULL FROM un WHERE un.action IN ('added', 'back') AND q.id = un.question_id;
  GET DIAGNOSTICS away = ROW_COUNT;
  UPDATE assessment.question_versions a SET is_current = false FROM un WHERE un.action IN ('added', 'back') AND a.question_id = un.question_id AND a.is_current;
  UPDATE battle.question_versions g SET is_current = false FROM un WHERE un.action IN ('added', 'back') AND g.question_id = un.question_id AND g.is_current;
  DELETE FROM un USING questions q WHERE un.action = 'hidden' AND q.content_hash = (SELECT x.content_hash FROM questions x WHERE x.id = un.question_id) AND q.status <> 'retired' AND q.id <> un.question_id;
  UPDATE questions q SET status = un.old_status, approved_version = un.old_approved FROM un WHERE un.action = 'hidden' AND q.id = un.question_id;
  GET DIAGNOSTICS restored = ROW_COUNT;
  UPDATE assessment.question_versions a SET is_current = true FROM un WHERE un.action = 'hidden' AND a.question_id = un.question_id AND a.version = un.in_assessment;
  UPDATE battle.question_versions g SET is_current = true FROM un WHERE un.action = 'hidden' AND g.question_id = un.question_id AND g.version = un.in_battle;
  UPDATE assessment.question_versions a SET trust = un.old_trust FROM un WHERE un.action = 'kept' AND a.question_id = un.question_id AND a.is_current AND un.old_trust IS NOT NULL;
  UPDATE battle.question_versions g SET trust = un.old_trust FROM un WHERE un.action = 'kept' AND g.question_id = un.question_id AND g.is_current AND un.old_trust IS NOT NULL;
  UPDATE question_load r SET undone_at = now() FROM un WHERE r.batch = b AND r.question_id = un.question_id;
  RETURN QUERY SELECT 'hidden again'::text, away UNION ALL SELECT 'put back', restored
    UNION ALL SELECT 'left alone (changed since the load)', count(*) FROM question_load r WHERE r.batch = b AND r.undone_at IS NULL;
END $$;

REVOKE ALL ON FUNCTION question_load_apply(text, boolean, text), question_load_undo(text) FROM PUBLIC;
