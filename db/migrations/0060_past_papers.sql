-- 0060: whole past papers (university, semester, slot) come into the bank as closed exams that can be practised, as one paper or one subject
-- of it (deploy/lightsail/question-load.sh papers-*). Nothing is deleted, and a batch can be undone. This file only makes the tools.
SET search_path = content, public;

CREATE TABLE paper_load (
  batch       text NOT NULL,
  exam_id     uuid NOT NULL REFERENCES exams(id),
  action      text NOT NULL CHECK (action IN ('added', 'hidden')),
  old_status  text,                                -- content's status of an exam that was hidden
  old_shown   text,                                -- and what learners' lists had
  applied_at  timestamptz NOT NULL DEFAULT now(),
  undone_at   timestamptz,
  PRIMARY KEY (batch, exam_id)
);

-- Reads the temporary table load_in (line jsonb), one thing per row:
--   {"text": {"id", "title", "body"}}                                   a reading text
--   {"q": {a question as in 0057, and "text": id of its reading text}}
--   {"paper": {"id", "slug", "title", "category", "inst", "at": when it was held, "minutes", "sections": [{"title", "items": [question id]}]}}
-- A paper that was loaded before gets its new questions as a new version. A question that is live already with the same text, options and
-- answer is used as it is. hide_empty: closed exams none of whose questions
-- is shown any more leave the lists, because they cannot be practised.
CREATE FUNCTION papers_load_apply(b text, hide_empty boolean, expected text DEFAULT NULL) RETURNS TABLE (what text, n bigint)
LANGUAGE plpgsql SET search_path = content, public AS $$
#variable_conflict use_column
DECLARE sys constant uuid := '00000000-0000-0000-0000-000000000001'; total text; bad bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM paper_load WHERE batch = b) OR EXISTS (SELECT 1 FROM question_load WHERE batch = b) THEN RAISE EXCEPTION 'batch % was already used', b; END IF;
  LOCK TABLE questions IN SHARE ROW EXCLUSIVE MODE;

  CREATE TEMP TABLE l ON COMMIT DROP AS
    SELECT (x->>'id')::uuid AS id, decode(x->>'hash', 'hex') AS hash, x->>'subject' AS subject, x->>'chapter' AS chapter, x->>'topic' AS topic, (x->>'sure')::boolean AS sure,
      x->>'stem' AS stem, x->>'explanation' AS explanation, x->'options' AS options, (x->>'correct')::smallint AS correct, (x->>'trust')::smallint AS trust,
      x->>'from' AS answer_from, (x->>'text')::uuid AS text_id, coalesce(x->'sources', '[]') AS sources, NULL::integer AS topic_id, NULL::uuid AS use_id
    FROM (SELECT line->'q' AS x FROM load_in WHERE line ? 'q') y;
  SELECT count(*) INTO bad FROM l WHERE coalesce(length(stem), 0) < 1 OR jsonb_array_length(options) NOT BETWEEN 2 AND 6 OR correct NOT BETWEEN 1 AND jsonb_array_length(options)
    OR trust NOT BETWEEN 0 AND 2 OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(options) o WHERE btrim(o) = '')
    OR (text_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM load_in WHERE line->'text'->>'id' = text_id::text));
  IF bad > 0 THEN RAISE EXCEPTION '% questions of the papers are not complete', bad; END IF;
  CREATE UNIQUE INDEX ON l (id); CREATE UNIQUE INDEX ON l (hash);

  UPDATE l SET topic_id = t.id, sure = l.sure AND t.code = l.topic FROM (
      SELECT DISTINCT ON (d.subject, d.chapter, d.topic) d.subject, d.chapter, d.topic, t.id, t.code
      FROM (SELECT DISTINCT subject, chapter, topic FROM l) d JOIN subjects s ON s.code = d.subject JOIN chapters c ON c.subject_id = s.id JOIN topics t ON t.chapter_id = c.id
      WHERE t.code = d.topic OR c.code = d.chapter
      ORDER BY d.subject, d.chapter, d.topic, (t.code = d.topic AND c.code = d.chapter) DESC, (t.code = d.topic) DESC, t.sort_order, t.id) t
    WHERE t.subject = l.subject AND t.chapter IS NOT DISTINCT FROM l.chapter AND t.topic IS NOT DISTINCT FROM l.topic;
  SELECT count(*) INTO bad FROM l WHERE topic_id IS NULL;
  IF bad > 0 THEN RAISE EXCEPTION '% questions have a subject or chapter that is not here', bad; END IF;

  -- live already: the same question with the same answer. With another answer the paper's question stays out, so two answers never show together
  UPDATE l SET use_id = q.id FROM questions q JOIN question_versions v ON v.question_id = q.id AND v.version = q.approved_version
    WHERE q.content_hash = l.hash AND q.status = 'approved' AND v.correct_option = l.correct;
  CREATE TEMP TABLE report (what text, n bigint) ON COMMIT DROP;
  WITH clash AS (DELETE FROM l USING questions q WHERE q.content_hash = l.hash AND q.status <> 'retired' AND l.use_id IS NULL RETURNING 1)
    INSERT INTO report SELECT 'left out: here with another answer', count(*) FROM clash;
  INSERT INTO report SELECT 'questions that were here already', count(*) FROM l WHERE use_id IS NOT NULL;

  INSERT INTO passages (id, kind, title, body, created_by) SELECT (x->>'id')::uuid, 'reading', x->>'title', x->>'body', sys FROM (SELECT line->'text' AS x FROM load_in WHERE line ? 'text') t ON CONFLICT DO NOTHING;
  INSERT INTO assessment.passages (id, body) SELECT (x->>'id')::uuid, concat_ws(E'\n\n', nullif(x->>'title', ''), x->>'body') FROM (SELECT line->'text' AS x FROM load_in WHERE line ? 'text') t ON CONFLICT DO NOTHING;

  -- the id is made from the text and the answer: a hidden question with this id is this very question
  INSERT INTO question_load (batch, question_id, action, old_status, old_approved) SELECT b, q.id, 'back', q.status, q.approved_version FROM questions q JOIN l ON l.id = q.id AND l.use_id IS NULL;
  UPDATE questions q SET status = 'approved', approved_version = (SELECT max(v.version) FROM question_versions v WHERE v.question_id = q.id) FROM question_load r WHERE r.batch = b AND q.id = r.question_id;
  UPDATE assessment.question_versions a SET is_current = true FROM question_load r JOIN questions q ON q.id = r.question_id WHERE r.batch = b AND a.question_id = q.id AND a.version = q.approved_version;
  UPDATE battle.question_versions g SET is_current = true FROM question_load r JOIN questions q ON q.id = r.question_id WHERE r.batch = b AND q.passage_id IS NULL AND g.question_id = q.id AND g.version = q.approved_version;

  INSERT INTO questions (id, kind, stem, explanation, topic_id, passage_id, difficulty, status, content_hash, created_by, raw_metadata)
    SELECT l.id, 'mcq', l.stem, l.explanation, l.topic_id, l.text_id, 'medium', 'draft', l.hash, sys, jsonb_build_object('load', b, 'answerFrom', l.answer_from)
    FROM l WHERE l.use_id IS NULL AND NOT EXISTS (SELECT 1 FROM question_load r WHERE r.batch = b AND r.question_id = l.id);
  INSERT INTO question_load (batch, question_id, action) SELECT b, l.id, 'added' FROM l WHERE l.use_id IS NULL AND NOT EXISTS (SELECT 1 FROM question_load r WHERE r.batch = b AND r.question_id = l.id);
  CREATE TEMP TABLE fresh ON COMMIT DROP AS SELECT l.*, (SELECT jsonb_agg(jsonb_build_object('pos', o.i, 'body', o.t) ORDER BY o.i) FROM jsonb_array_elements_text(l.options) WITH ORDINALITY o(t, i)) AS shown
    FROM l JOIN question_load r ON r.batch = b AND r.question_id = l.id AND r.action = 'added';
  INSERT INTO question_options (question_id, position, body, is_correct) SELECT f.id, o.i, o.t, o.i = f.correct FROM fresh f, jsonb_array_elements_text(f.options) WITH ORDINALITY o(t, i);
  INSERT INTO question_versions (question_id, version, topic_id, subject_code, difficulty, passage_id, stem, options, correct_option, explanation, approved_by, kind)
    SELECT f.id, 1, f.topic_id, f.subject, 'medium', f.text_id, f.stem, f.shown, f.correct, f.explanation, sys, 'mcq' FROM fresh f;
  UPDATE questions q SET status = 'approved', approved_version = 1 FROM fresh f WHERE q.id = f.id;
  INSERT INTO assessment.question_versions (question_id, version, topic_id, subject_code, difficulty, passage_id, stem, options, correct_option, explanation, is_current, trust, topic_sure)
    SELECT f.id, 1, f.topic_id, f.subject, 'medium', f.text_id, f.stem, f.shown, f.correct, f.explanation, true, f.trust, f.sure FROM fresh f;
  -- a battle shows no reading text, so its questions stay out of battles
  INSERT INTO battle.question_versions (question_id, version, subject_code, difficulty, stem, options, correct_option, is_current, trust)
    SELECT f.id, 1, f.subject, 'medium', f.stem, f.shown, f.correct, true, f.trust FROM fresh f WHERE f.text_id IS NULL;
  INSERT INTO question_sources (question_id, institution_code, exam_year, book_ref)
    SELECT DISTINCT ON (coalesce(l.use_id, l.id), x->>'i', coalesce((x->>'y')::smallint, 0)) coalesce(l.use_id, l.id), x->>'i', coalesce((x->>'y')::smallint, 0), x->>'r'
    FROM l, jsonb_array_elements(l.sources) x ON CONFLICT DO NOTHING;

  CREATE TEMP TABLE p ON COMMIT DROP AS SELECT (x->>'id')::uuid AS id, x->>'slug' AS slug, x->>'title' AS title, x->>'category' AS category, x->>'inst' AS inst,
      (x->>'at')::timestamptz AS at, (x->>'minutes')::int AS minutes, x->'sections' AS sections, coalesce(catalog_negative_mark(x->>'inst', NULL, NULL), 0) AS negative,
      coalesce((SELECT e.version FROM exams e WHERE e.id = (x->>'id')::uuid), 0) + 1 AS version
    FROM (SELECT line->'paper' AS x FROM load_in WHERE line ? 'paper') y;
  IF EXISTS (SELECT 1 FROM p WHERE at + minutes * interval '1 minute' > now()) THEN RAISE EXCEPTION 'a past paper must be over'; END IF;
  CREATE TEMP TABLE pi ON COMMIT DROP AS
    SELECT id, sec, title, question_id, version, (row_number() OVER (PARTITION BY id ORDER BY sec, i))::smallint AS position FROM (
      SELECT DISTINCT ON (p.id, q.id) p.id, s.i::smallint AS sec, s.x->>'title' AS title, q.id AS question_id, q.approved_version AS version, o.i
      FROM p, jsonb_array_elements(p.sections) WITH ORDINALITY s(x, i), jsonb_array_elements_text(s.x->'items') WITH ORDINALITY o(qid, i), l JOIN questions q ON q.id = coalesce(l.use_id, l.id)
      WHERE l.id = o.qid::uuid ORDER BY p.id, q.id, s.i, o.i) z;
  IF EXISTS (SELECT 1 FROM p WHERE NOT EXISTS (SELECT 1 FROM pi WHERE pi.id = p.id)) THEN RAISE EXCEPTION 'a paper has no questions'; END IF;
  INSERT INTO exams (id, slug, title, category_slug, institution_code, opens_at, closes_at, duration_sec, negative_mark, status, version, created_by)
    SELECT id, slug, title, category, inst, at, at + minutes * interval '1 minute', minutes * 60, negative, 'closed', version, sys FROM p
    ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, opens_at = EXCLUDED.opens_at, closes_at = EXCLUDED.closes_at, duration_sec = EXCLUDED.duration_sec, status = 'closed', version = EXCLUDED.version;
  DELETE FROM exam_items i USING p WHERE i.exam_id = p.id; DELETE FROM exam_sections s USING p WHERE s.exam_id = p.id;
  INSERT INTO exam_sections (exam_id, position, title) SELECT DISTINCT id, sec, title FROM pi;
  INSERT INTO exam_items (exam_id, position, section_pos, question_id, version) SELECT id, position, sec, question_id, version FROM pi;
  INSERT INTO paper_load (batch, exam_id, action) SELECT b, id, 'added' FROM p;
  INSERT INTO assessment.exam_versions (exam_id, version, marks_per_correct, negative_mark, item_count, dynamic) SELECT p.id, p.version, 1, p.negative, (SELECT count(*) FROM pi WHERE pi.id = p.id), false FROM p;
  INSERT INTO assessment.exam_projection (exam_id, version, slug, title, category_slug, institution_code, is_ranked, max_attempts, status, opens_at, closes_at, duration_sec, marks_per_correct, negative_mark, item_count, shuffle_options)
    SELECT p.id, p.version, p.slug, p.title, p.category, p.inst, c.is_ranked, c.max_attempts, 'closed', p.at, p.at + p.minutes * interval '1 minute', p.minutes * 60, 1, p.negative, (SELECT count(*) FROM pi WHERE pi.id = p.id), false
    FROM p JOIN exam_categories c ON c.slug = p.category
    ON CONFLICT (exam_id) DO UPDATE SET version = EXCLUDED.version, title = EXCLUDED.title, opens_at = EXCLUDED.opens_at, closes_at = EXCLUDED.closes_at, duration_sec = EXCLUDED.duration_sec,
      item_count = EXCLUDED.item_count, status = 'closed';
  INSERT INTO assessment.exam_items (exam_id, exam_version, position, question_id, version) SELECT pi.id, p.version, pi.position, pi.question_id, pi.version FROM pi JOIN p ON p.id = pi.id;

  IF hide_empty THEN
    INSERT INTO paper_load (batch, exam_id, action, old_status, old_shown) SELECT b, e.id, 'hidden', e.status::text, x.status FROM exams e JOIN assessment.exam_projection x ON x.exam_id = e.id
      WHERE x.status <> 'cancelled' AND x.closes_at <= now() AND x.dynamic_sections IS NULL
        AND NOT EXISTS (SELECT 1 FROM assessment.exam_items i JOIN assessment.question_versions v ON v.question_id = i.question_id AND v.is_current WHERE i.exam_id = e.id AND i.exam_version = x.version);
    UPDATE exams e SET status = 'cancelled' FROM paper_load r WHERE r.batch = b AND r.action = 'hidden' AND e.id = r.exam_id;
    UPDATE assessment.exam_projection x SET status = 'cancelled' FROM paper_load r WHERE r.batch = b AND r.action = 'hidden' AND x.exam_id = r.exam_id;
  END IF;

  SELECT concat_ws('/', (SELECT count(*) FROM p), (SELECT count(*) FROM pi), (SELECT count(*) FROM paper_load WHERE batch = b AND action = 'hidden')) INTO total;
  IF expected IS NOT NULL AND expected <> total THEN RAISE EXCEPTION 'the load is now % but the trial approved was %: run a new trial', total, expected; END IF;
  RETURN QUERY SELECT 'papers, ' || p.inst || ', ' || p.category, count(*) FROM p GROUP BY p.inst, p.category
    UNION ALL SELECT 'questions ' || r.action, count(*) FROM question_load r WHERE r.batch = b GROUP BY r.action
    UNION ALL SELECT r.what, r.n FROM report r WHERE r.n > 0
    UNION ALL SELECT 'total papers/questions in them/old papers hidden: ' || total, NULL::bigint ORDER BY 1;
END $$;

-- Takes the papers of a batch off the lists again, hides the questions that came with it, and shows the papers it had hidden.
CREATE FUNCTION papers_load_undo(b text) RETURNS TABLE (what text, n bigint) LANGUAGE plpgsql SET search_path = content, public AS $$
#variable_conflict use_column
BEGIN
  UPDATE exams e SET status = CASE WHEN r.action = 'added' THEN 'cancelled' ELSE r.old_status END::exam_status FROM paper_load r WHERE r.batch = b AND r.undone_at IS NULL AND e.id = r.exam_id;
  UPDATE assessment.exam_projection x SET status = CASE WHEN r.action = 'added' THEN 'cancelled' ELSE r.old_shown END FROM paper_load r WHERE r.batch = b AND r.undone_at IS NULL AND x.exam_id = r.exam_id;
  RETURN QUERY SELECT 'papers ' || CASE action WHEN 'added' THEN 'taken off' ELSE 'shown again' END, count(*) FROM paper_load r WHERE r.batch = b AND r.undone_at IS NULL GROUP BY action;
  UPDATE paper_load SET undone_at = now() WHERE batch = b AND undone_at IS NULL;
  RETURN QUERY SELECT * FROM question_load_undo(b);
END $$;
REVOKE ALL ON FUNCTION papers_load_apply(text, boolean, text), papers_load_undo(text) FROM PUBLIC;

-- one subject of a paper is a session of its own
ALTER TABLE assessment.practice_sessions ADD COLUMN subject_code text;
ALTER TABLE assessment.practice_sessions ADD CONSTRAINT practice_sessions_subject_check CHECK (subject_code IS NULL OR mode = 'paper');
