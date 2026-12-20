-- QA, 21 Dec 2026: BRAC tests showed -0.25 negative marking though BRAC has none. exams.negative_mark defaulted to
-- 0.25 whenever an exam was created without a value. A missing value now means "not stated" (NULL); publishing
-- resolves it from the catalog (content.catalog_negative_mark) and only then falls back to 0 (no penalty).
-- No questions are added or changed here.

ALTER TABLE content.exams ALTER COLUMN negative_mark DROP DEFAULT;
ALTER TABLE content.exams ALTER COLUMN negative_mark DROP NOT NULL;

-- The catalog's negative mark for an exam, as a positive number, or NULL when the catalog does not state one:
-- 1. the exam's blueprint (requirements.negativeMark), 2. its admission unit (exam_format.negative_marking, stored
-- as -0.25 or 0), 3. the institution's active blueprints, when they all state the same value.
CREATE OR REPLACE FUNCTION content.catalog_negative_mark(inst text, unit text, bp text) RETURNS numeric
LANGUAGE sql STABLE AS $$
  SELECT coalesce(
    (SELECT abs((b.requirements->>'negativeMark')::numeric) FROM content.blueprints b
      WHERE b.code = bp AND jsonb_typeof(b.requirements->'negativeMark') = 'number'),
    (SELECT abs((u.exam_format->>'negative_marking')::numeric) FROM content.admission_units u
      JOIN content.institutions i ON i.id = u.institution_id
      WHERE upper(i.code) = upper(inst) AND upper(u.code) = upper(unit) AND jsonb_typeof(u.exam_format->'negative_marking') = 'number'),
    (SELECT CASE WHEN min(v) = max(v) THEN min(v) END FROM (
       SELECT abs((b.requirements->>'negativeMark')::numeric) v FROM content.blueprints b
         JOIN content.admission_units u ON u.id = b.unit_id JOIN content.institutions i ON i.id = u.institution_id
        WHERE upper(i.code) = upper(inst) AND b.is_active AND jsonb_typeof(b.requirements->'negativeMark') = 'number') x)
  )
$$;

-- Exams that got the old 0.25 default where the catalog states a different value: make them "not stated" so the
-- catalog value applies, and correct what learners are shown and graded with for those exams from now on.
-- Results already graded are not changed.
UPDATE content.exams e SET negative_mark = NULL
 WHERE e.negative_mark = 0.25
   AND content.catalog_negative_mark(e.institution_code, e.unit_code, e.blueprint_code) IS NOT NULL
   AND content.catalog_negative_mark(e.institution_code, e.unit_code, e.blueprint_code) <> 0.25;

UPDATE assessment.exam_projection p SET negative_mark = content.catalog_negative_mark(e.institution_code, e.unit_code, e.blueprint_code)
  FROM content.exams e WHERE e.id = p.exam_id AND e.negative_mark IS NULL AND p.negative_mark = 0.25
   AND content.catalog_negative_mark(e.institution_code, e.unit_code, e.blueprint_code) IS NOT NULL;
UPDATE assessment.exam_versions v SET negative_mark = content.catalog_negative_mark(e.institution_code, e.unit_code, e.blueprint_code)
  FROM content.exams e WHERE e.id = v.exam_id AND e.negative_mark IS NULL AND v.negative_mark = 0.25
   AND content.catalog_negative_mark(e.institution_code, e.unit_code, e.blueprint_code) IS NOT NULL;
