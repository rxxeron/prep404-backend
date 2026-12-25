-- 0062: every question is shown in English. The copies that practice, exams and battles read hold the English text; the Bangla one stays
-- beside it, and content keeps the question as it was written. This file only makes the tables and the tool (deploy/lightsail/question-load.sh
-- english-*), it changes no question.
CREATE TABLE assessment.question_originals (
  question_id  uuid NOT NULL,
  version      integer NOT NULL,
  batch        text NOT NULL,
  stem         text NOT NULL,
  options      jsonb NOT NULL,
  PRIMARY KEY (question_id, version)
);
CREATE INDEX question_originals_batch ON assessment.question_originals (batch);

-- The Bangla text by the letters and digits of the English one, for the "বাংলা" button: a learner gets the original and not a second translation.
CREATE TABLE ai.original_texts (
  key      text PRIMARY KEY,                         -- textKey() in services/ai/src/translate.ts
  batch    text NOT NULL,
  stem     text NOT NULL,
  options  jsonb NOT NULL
);
CREATE INDEX original_texts_batch ON ai.original_texts (batch);

-- load_in (line jsonb) holds one question per row: {"id", "stem", "options": ["..."], "key"}. A question that is not shown, has another number
-- of options or is in English already is left out.
CREATE FUNCTION assessment.english_load_apply(b text, expected text DEFAULT NULL) RETURNS TABLE (what text, n bigint) LANGUAGE plpgsql SET search_path = assessment, public AS $$
#variable_conflict use_column
DECLARE total text; asked bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM question_originals WHERE batch = b) THEN RAISE EXCEPTION 'batch % was already used', b; END IF;
  SELECT count(*) INTO asked FROM load_in;
  CREATE TEMP TABLE e ON COMMIT DROP AS
    SELECT DISTINCT ON (v.question_id) v.question_id, v.version, x.line->>'stem' AS stem, x.line->>'key' AS key, v.stem AS was_stem, v.options AS was_options,
      (SELECT jsonb_agg(jsonb_build_object('pos', o.i, 'body', o.t) ORDER BY o.i) FROM jsonb_array_elements_text(x.line->'options') WITH ORDINALITY o(t, i)) AS options
    FROM load_in x JOIN question_versions v ON v.question_id = (x.line->>'id')::uuid AND v.is_current
    WHERE length(x.line->>'stem') > 0 AND length(x.line->>'key') = 64 AND jsonb_array_length(x.line->'options') = jsonb_array_length(v.options)
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(x.line->'options') o WHERE btrim(o) = '')
      AND NOT EXISTS (SELECT 1 FROM question_originals g WHERE g.question_id = v.question_id AND g.version = v.version);
  CREATE UNIQUE INDEX ON e (question_id); ANALYZE e;

  INSERT INTO question_originals (question_id, version, batch, stem, options) SELECT question_id, version, b, was_stem, was_options FROM e;
  UPDATE question_versions v SET stem = e.stem, options = e.options FROM e WHERE v.question_id = e.question_id AND v.version = e.version;
  UPDATE battle.question_versions g SET stem = e.stem, options = e.options FROM e WHERE g.question_id = e.question_id AND g.version = e.version;
  INSERT INTO ai.original_texts (key, batch, stem, options)
    SELECT DISTINCT ON (key) key, b, was_stem, (SELECT jsonb_agg(o.v->>'body' ORDER BY (o.v->>'pos')::int) FROM jsonb_array_elements(was_options) o(v)) FROM e ORDER BY key, question_id
    ON CONFLICT (key) DO NOTHING;

  SELECT concat_ws('/', asked, (SELECT count(*) FROM e)) INTO total;
  IF expected IS NOT NULL AND expected <> total THEN RAISE EXCEPTION 'the load is now % but the trial approved was %: run a new trial', total, expected; END IF;
  RETURN QUERY SELECT 'now in English, ' || v.subject_code, count(*) FROM e JOIN question_versions v ON v.question_id = e.question_id AND v.version = e.version GROUP BY v.subject_code
    UNION ALL SELECT 'left out', asked - (SELECT count(*) FROM e)
    UNION ALL SELECT 'total asked/now in English: ' || total, NULL::bigint ORDER BY 1;
END $$;

-- Puts the questions of a batch back into the language they were written in.
CREATE FUNCTION assessment.english_load_undo(b text) RETURNS TABLE (what text, n bigint) LANGUAGE plpgsql SET search_path = assessment, public AS $$
#variable_conflict use_column
DECLARE back bigint;
BEGIN
  UPDATE battle.question_versions g SET stem = o.stem, options = o.options FROM question_originals o WHERE o.batch = b AND g.question_id = o.question_id AND g.version = o.version;
  UPDATE question_versions v SET stem = o.stem, options = o.options FROM question_originals o WHERE o.batch = b AND v.question_id = o.question_id AND v.version = o.version;
  GET DIAGNOSTICS back = ROW_COUNT;
  DELETE FROM ai.original_texts WHERE batch = b;
  DELETE FROM question_originals WHERE batch = b;
  RETURN QUERY SELECT 'back in their own language'::text, back;
END $$;
REVOKE ALL ON FUNCTION assessment.english_load_apply(text, text), assessment.english_load_undo(text) FROM PUBLIC;
GRANT SELECT ON ai.original_texts TO svc_ai;
GRANT SELECT ON assessment.question_originals TO svc_assessment;
