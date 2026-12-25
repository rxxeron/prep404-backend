-- 0061: practice paths. A path is a syllabus of its own beside the curriculum, such as the one of the private universities: its chapters in
-- their order, and the questions that belong to each. A question keeps its own topic, so progress and the plan see nothing new.
-- This file only makes the tables and the tool that fills them (deploy/lightsail/question-load.sh path-*).
SET search_path = assessment, public;

CREATE TABLE path_chapters (
  path          text NOT NULL CHECK (path ~ '^[a-z0-9-]{3,40}$'),
  code          text NOT NULL CHECK (code ~ '^[a-z0-9-]{2,40}$'),
  position      smallint NOT NULL,
  subject_code  text NOT NULL,
  number        smallint NOT NULL,                 -- the chapter's number inside its subject
  name          text NOT NULL,
  name_bn       text NOT NULL DEFAULT '',
  about         text NOT NULL DEFAULT '',
  PRIMARY KEY (path, code)
);
CREATE TABLE path_questions (
  path         text NOT NULL,
  code         text NOT NULL,
  question_id  uuid NOT NULL,
  basic        boolean NOT NULL,                   -- fits the level of the path; the others come only when these run out
  PRIMARY KEY (path, question_id),
  FOREIGN KEY (path, code) REFERENCES path_chapters (path, code) ON DELETE CASCADE
);
CREATE INDEX path_questions_chapter ON path_questions (path, code);
GRANT SELECT ON path_chapters, path_questions TO svc_assessment;

-- Puts a path in place of the one with its name. The temporary table load_in (line jsonb) holds one thing per row:
--   {"chapter": {"code", "position", "subject", "number", "name", "nameBn", "about"}}   {"in": {"q": question id, "c": chapter code, "basic": true}}
CREATE FUNCTION path_load_apply(p text, expected text DEFAULT NULL) RETURNS TABLE (what text, n bigint) LANGUAGE plpgsql SET search_path = assessment, public AS $$
#variable_conflict use_column
DECLARE total text; was bigint;
BEGIN
  DELETE FROM path_chapters WHERE path = p;        -- its questions go with it
  INSERT INTO path_chapters (path, code, position, subject_code, number, name, name_bn, about)
    SELECT p, c->>'code', (c->>'position')::smallint, c->>'subject', (c->>'number')::smallint, c->>'name', coalesce(c->>'nameBn', ''), coalesce(c->>'about', '')
    FROM (SELECT line->'chapter' AS c FROM load_in WHERE line ? 'chapter') x;
  SELECT count(*) INTO was FROM load_in WHERE line ? 'in';
  INSERT INTO path_questions (path, code, question_id, basic)
    SELECT p, i->>'c', (i->>'q')::uuid, (i->>'basic')::boolean FROM (SELECT line->'in' AS i FROM load_in WHERE line ? 'in') x
    WHERE EXISTS (SELECT 1 FROM question_versions v WHERE v.question_id = (i->>'q')::uuid AND v.is_current);
  SELECT concat_ws('/', (SELECT count(*) FROM path_chapters WHERE path = p), (SELECT count(*) FROM path_questions WHERE path = p)) INTO total;
  IF expected IS NOT NULL AND expected <> total THEN RAISE EXCEPTION 'the path is now % but the trial approved was %: run a new trial', total, expected; END IF;
  RETURN QUERY SELECT lpad(c.position::text, 2, '0') || ' ' || c.name || ' (' || count(q.question_id) FILTER (WHERE q.basic) || ' basic)', count(q.question_id)
      FROM path_chapters c LEFT JOIN path_questions q USING (path, code) WHERE c.path = p GROUP BY c.position, c.name
    UNION ALL SELECT 'left out: the question is not shown any more', was - (SELECT count(*) FROM path_questions WHERE path = p)
    UNION ALL SELECT 'total chapters/questions: ' || total, NULL::bigint ORDER BY 1;
END $$;
REVOKE ALL ON FUNCTION path_load_apply(text, text) FROM PUBLIC;
