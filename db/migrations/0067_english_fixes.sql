-- 0067: corrects an English text that is live already (deploy/lightsail/question-load.sh fixes-*). The original of 0062 stays as it is; what
-- was shown before the correction is kept here, so it can be undone. This file only makes the table and the tool.
CREATE TABLE assessment.english_fixes (
  batch        text NOT NULL,
  question_id  uuid NOT NULL,
  version      integer NOT NULL,
  stem         text NOT NULL,
  options      jsonb NOT NULL,
  PRIMARY KEY (batch, question_id, version)
);

-- load_in as for english_load_apply. Only questions that were translated are touched; the number and the order of the options stay.
CREATE FUNCTION assessment.english_fix_apply(b text, expected text DEFAULT NULL) RETURNS TABLE (what text, n bigint) LANGUAGE plpgsql SET search_path = assessment, public AS $$
#variable_conflict use_column
DECLARE total text; asked bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM english_fixes WHERE batch = b) THEN RAISE EXCEPTION 'batch % was already used', b; END IF;
  SELECT count(*) INTO asked FROM load_in;
  CREATE TEMP TABLE e ON COMMIT DROP AS
    SELECT DISTINCT ON (v.question_id) v.question_id, v.version, x.line->>'stem' AS stem, x.line->>'key' AS key, v.stem AS was_stem, v.options AS was_options, g.stem AS first_stem, g.options AS first_options,
      (SELECT jsonb_agg(jsonb_build_object('pos', o.i, 'body', o.t) ORDER BY o.i) FROM jsonb_array_elements_text(x.line->'options') WITH ORDINALITY o(t, i)) AS options
    FROM load_in x JOIN question_versions v ON v.question_id = (x.line->>'id')::uuid AND v.is_current
      JOIN question_originals g ON g.question_id = v.question_id AND g.version = v.version
    WHERE length(x.line->>'stem') > 0 AND length(x.line->>'key') = 64 AND jsonb_array_length(x.line->'options') = jsonb_array_length(v.options)
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements_text(x.line->'options') o WHERE btrim(o) = '');
  CREATE UNIQUE INDEX ON e (question_id);

  INSERT INTO english_fixes (batch, question_id, version, stem, options) SELECT b, question_id, version, was_stem, was_options FROM e;
  UPDATE question_versions v SET stem = e.stem, options = e.options FROM e WHERE v.question_id = e.question_id AND v.version = e.version;
  UPDATE battle.question_versions g SET stem = e.stem, options = e.options FROM e WHERE g.question_id = e.question_id AND g.version = e.version;
  -- the "বাংলা" button finds the original by the new text; the old key stays, because another question may have the old text
  INSERT INTO ai.original_texts (key, batch, stem, options)
    SELECT DISTINCT ON (key) key, b, first_stem, (SELECT jsonb_agg(o.v->>'body' ORDER BY (o.v->>'pos')::int) FROM jsonb_array_elements(first_options) o(v)) FROM e ORDER BY key, question_id
    ON CONFLICT (key) DO NOTHING;

  SELECT concat_ws('/', asked, (SELECT count(*) FROM e)) INTO total;
  IF expected IS NOT NULL AND expected <> total THEN RAISE EXCEPTION 'the load is now % but the trial approved was %: run a new trial', total, expected; END IF;
  RETURN QUERY SELECT 'corrected, ' || v.subject_code, count(*) FROM e JOIN question_versions v ON v.question_id = e.question_id AND v.version = e.version GROUP BY v.subject_code
    UNION ALL SELECT 'left out', asked - (SELECT count(*) FROM e)
    UNION ALL SELECT 'total asked/corrected: ' || total, NULL::bigint ORDER BY 1;
END $$;

-- Only while the question is still in English: one that went back to its own language stays there.
CREATE FUNCTION assessment.english_fix_undo(b text) RETURNS TABLE (what text, n bigint) LANGUAGE plpgsql SET search_path = assessment, public AS $$
#variable_conflict use_column
DECLARE back bigint;
BEGIN
  CREATE TEMP TABLE f ON COMMIT DROP AS SELECT x.* FROM english_fixes x JOIN question_originals g ON g.question_id = x.question_id AND g.version = x.version WHERE x.batch = b;
  UPDATE battle.question_versions g SET stem = f.stem, options = f.options FROM f WHERE g.question_id = f.question_id AND g.version = f.version;
  UPDATE question_versions v SET stem = f.stem, options = f.options FROM f WHERE v.question_id = f.question_id AND v.version = f.version;
  GET DIAGNOSTICS back = ROW_COUNT;
  DELETE FROM ai.original_texts WHERE batch = b;
  DELETE FROM english_fixes WHERE batch = b;
  RETURN QUERY SELECT 'as before the correction'::text, back;
END $$;
REVOKE ALL ON FUNCTION assessment.english_fix_apply(text, text), assessment.english_fix_undo(text) FROM PUBLIC;
