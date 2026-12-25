-- 0059: a load also brings the universities, sessions and boards of the questions that were here already with the same text and answer.
-- question_load_apply (0057) keeps such a question as it is, so without this its new sources would be lost. Nothing is removed or changed.
CREATE FUNCTION content.question_load_sources(b text) RETURNS bigint LANGUAGE plpgsql SET search_path = content, public AS $$
DECLARE n bigint;
BEGIN                                                       -- load_in is made by the load itself, so this cannot be plain SQL
  WITH put AS (
    INSERT INTO question_sources (question_id, institution_code, exam_year, book_ref)
    SELECT DISTINCT ON (q.id, x->>'i', coalesce((x->>'y')::smallint, 0)) q.id, x->>'i', coalesce((x->>'y')::smallint, 0), x->>'r'
      FROM load_in JOIN questions q ON q.content_hash = decode(line->>'hash', 'hex')
        JOIN question_load r ON r.batch = b AND r.question_id = q.id AND r.action IN ('kept', 'back'), jsonb_array_elements(coalesce(line->'sources', '[]')) x
      WHERE x->>'i' <> 'GENERAL'
    ON CONFLICT DO NOTHING RETURNING 1)
  SELECT count(*) INTO n FROM put;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION content.question_load_sources(text) FROM PUBLIC;
