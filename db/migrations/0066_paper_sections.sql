-- 0066: a past paper shows the sections that were printed on it, and how many questions each of them had, instead of our own subjects.
-- {"sections": [{"title", "from", "to": positions in the paper, "printed": how many were printed}], "note": what our copy does not have}
ALTER TABLE assessment.exam_projection ADD COLUMN paper jsonb;
ALTER TABLE assessment.practice_sessions ADD COLUMN section smallint;
ALTER TABLE assessment.practice_sessions ADD CONSTRAINT practice_sessions_section_check CHECK (section IS NULL OR mode = 'paper');

-- Runs after papers_load_apply, on the same load_in: a paper's sections may have "printed", and a paper a "note".
CREATE FUNCTION content.papers_load_sections() RETURNS TABLE (what text, n bigint) LANGUAGE plpgsql SET search_path = content, public AS $$
#variable_conflict use_column
DECLARE bad text;
BEGIN
  CREATE TEMP TABLE ps ON COMMIT DROP AS
    SELECT (x.line->'paper'->>'id')::uuid AS id, s.i AS sec, s.v->>'title' AS title, (s.v->>'printed')::int AS printed, x.line->'paper'->>'note' AS note,
      (SELECT min(e.position) FROM exam_items e WHERE e.exam_id = (x.line->'paper'->>'id')::uuid AND e.section_pos = s.i) AS first,
      (SELECT max(e.position) FROM exam_items e WHERE e.exam_id = (x.line->'paper'->>'id')::uuid AND e.section_pos = s.i) AS last
    FROM load_in x, jsonb_array_elements(x.line->'paper'->'sections') WITH ORDINALITY s(v, i) WHERE x.line ? 'paper';
  SELECT string_agg(id || ' ' || title, ', ') INTO bad FROM ps WHERE first IS NOT NULL AND printed < last - first + 1;
  IF bad IS NOT NULL THEN RAISE EXCEPTION 'more questions than were printed: %', bad; END IF;
  UPDATE assessment.exam_projection p SET paper = a.about FROM (
      SELECT id, jsonb_strip_nulls(jsonb_build_object('note', min(note), 'sections', jsonb_agg(jsonb_build_object('title', title, 'from', first, 'to', last, 'printed', printed) ORDER BY sec))) AS about
      FROM ps WHERE first IS NOT NULL GROUP BY id) a WHERE p.exam_id = a.id;
  RETURN QUERY SELECT 'sections shown'::text, count(*) FROM ps WHERE first IS NOT NULL
    UNION ALL SELECT 'questions printed in them', sum(printed)::bigint FROM ps WHERE first IS NOT NULL;
END $$;
REVOKE ALL ON FUNCTION content.papers_load_sections() FROM PUBLIC;
