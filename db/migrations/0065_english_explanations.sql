-- 0065: explanations in English too (deploy/lightsail/question-load.sh explanations-*). As in 0062: the copy that learners see holds the English
-- text, the original stays beside it, and content keeps what was written. This file only makes the table and the tool.
CREATE TABLE assessment.explanation_originals (
  question_id  uuid NOT NULL,
  version      integer NOT NULL,
  batch        text NOT NULL,
  explanation  text NOT NULL,
  PRIMARY KEY (question_id, version)
);
CREATE INDEX explanation_originals_batch ON assessment.explanation_originals (batch);

-- load_in (line jsonb) holds one per row: {"id", "explanation"}. A question that is not shown, or has no explanation to replace, is left out.
CREATE FUNCTION assessment.explanation_load_apply(b text, expected text DEFAULT NULL) RETURNS TABLE (what text, n bigint) LANGUAGE plpgsql SET search_path = assessment, public AS $$
#variable_conflict use_column
DECLARE total text; asked bigint;
BEGIN
  IF EXISTS (SELECT 1 FROM explanation_originals WHERE batch = b) THEN RAISE EXCEPTION 'batch % was already used', b; END IF;
  SELECT count(*) INTO asked FROM load_in;
  CREATE TEMP TABLE e ON COMMIT DROP AS
    SELECT DISTINCT ON (v.question_id) v.question_id, v.version, v.subject_code, v.explanation AS was, x.line->>'explanation' AS explanation
    FROM load_in x JOIN question_versions v ON v.question_id = (x.line->>'id')::uuid AND v.is_current
    WHERE btrim(coalesce(x.line->>'explanation', '')) <> '' AND btrim(coalesce(v.explanation, '')) <> ''
      AND NOT EXISTS (SELECT 1 FROM explanation_originals o WHERE o.question_id = v.question_id AND o.version = v.version);
  CREATE UNIQUE INDEX ON e (question_id); ANALYZE e;
  INSERT INTO explanation_originals (question_id, version, batch, explanation) SELECT question_id, version, b, was FROM e;
  UPDATE question_versions v SET explanation = e.explanation FROM e WHERE v.question_id = e.question_id AND v.version = e.version;

  SELECT concat_ws('/', asked, (SELECT count(*) FROM e)) INTO total;
  IF expected IS NOT NULL AND expected <> total THEN RAISE EXCEPTION 'the load is now % but the trial approved was %: run a new trial', total, expected; END IF;
  RETURN QUERY SELECT 'explained in English, ' || e.subject_code, count(*) FROM e GROUP BY e.subject_code
    UNION ALL SELECT 'left out', asked - (SELECT count(*) FROM e)
    UNION ALL SELECT 'total asked/now in English: ' || total, NULL::bigint ORDER BY 1;
END $$;

CREATE FUNCTION assessment.explanation_load_undo(b text) RETURNS TABLE (what text, n bigint) LANGUAGE plpgsql SET search_path = assessment, public AS $$
#variable_conflict use_column
DECLARE back bigint;
BEGIN
  UPDATE question_versions v SET explanation = o.explanation FROM explanation_originals o WHERE o.batch = b AND v.question_id = o.question_id AND v.version = o.version;
  GET DIAGNOSTICS back = ROW_COUNT;
  DELETE FROM explanation_originals WHERE batch = b;
  RETURN QUERY SELECT 'back in their own language'::text, back;
END $$;
REVOKE ALL ON FUNCTION assessment.explanation_load_apply(text, text), assessment.explanation_load_undo(text) FROM PUBLIC;
GRANT SELECT ON assessment.explanation_originals TO svc_assessment;
