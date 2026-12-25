-- 0062: "Real exam": a full mock of the admission test a learner prepares for (exam_rules), at any time and as often as they like. The
-- paper itself is a practice session of its own kind, so mistakes, progress and "seen before" work as for any other practice.
SET search_path = assessment, public;

-- assessment's copy of content.exam_rules, kept up to date by exam_rule.saved. topicIds: the topics a section asks, empty for all.
CREATE TABLE mock_rules (
  code      text PRIMARY KEY,
  revision  bigint NOT NULL,
  rule      jsonb                                    -- NULL once staff removed the test
);
INSERT INTO mock_rules (code, revision, rule)
SELECT r.code, r.revision, jsonb_build_object('name', r.name, 'institutionCode', r.institution_code, 'minutes', r.minutes, 'negativeMark', r.negative_mark, 'paperLanguage', r.paper_language,
  'sections', (SELECT jsonb_agg(s.v || jsonb_build_object('topicIds', coalesce((SELECT jsonb_agg(t.id ORDER BY t.id) FROM content.topics t JOIN content.chapters c ON c.id = t.chapter_id JOIN content.subjects j ON j.id = c.subject_id
      WHERE s.v->'topics' ? t.code AND s.v->'subjects' ? j.code), '[]'::jsonb)) ORDER BY s.n) FROM jsonb_array_elements(r.sections) WITH ORDINALITY s(v, n)))
FROM content.exam_rules r;

ALTER TABLE practice_sessions DROP CONSTRAINT practice_sessions_mode_check;
ALTER TABLE practice_sessions ADD CONSTRAINT practice_sessions_mode_check CHECK (mode IN ('topic', 'vault', 'mixed', 'paper', 'mock'));

CREATE TABLE mocks (
  session_id        uuid PRIMARY KEY REFERENCES practice_sessions(id) ON DELETE CASCADE,
  user_id           uuid NOT NULL,
  exam_code         text NOT NULL,
  plan              jsonb NOT NULL,                   -- the test as it was when it started: sections with their questions, marks and time
  section           smallint,                         -- the one that is open, when each has its own clock
  section_deadline  timestamptz,
  deadline_at       timestamptz NOT NULL,
  answers           smallint[] NOT NULL,
  answer_ms         integer[] NOT NULL,
  result            jsonb                             -- NULL while it runs
);
CREATE INDEX mocks_user ON mocks (user_id);
CREATE UNIQUE INDEX mocks_one_open ON mocks (user_id) WHERE result IS NULL;
