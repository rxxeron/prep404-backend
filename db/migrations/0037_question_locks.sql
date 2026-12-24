-- 0037: questions that nobody can practise or review right now, because an exam that uses them is still open.
-- Assessment never shows them, so progress must not count or offer them either.
SET search_path = progress, public;

CREATE TABLE IF NOT EXISTS exam_ends (
  exam_id    uuid PRIMARY KEY,
  version    integer NOT NULL,
  closes_at  timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS question_locks (
  question_id  uuid NOT NULL,
  exam_id      uuid NOT NULL REFERENCES exam_ends(exam_id) ON DELETE CASCADE,
  until        timestamptz NOT NULL,
  PRIMARY KEY (question_id, exam_id)
);
CREATE INDEX IF NOT EXISTS question_locks_exam ON question_locks (exam_id);

-- the exams that are open now; later ones arrive as events
INSERT INTO exam_ends SELECT exam_id, version, closes_at FROM assessment.exam_projection WHERE status IN ('scheduled', 'live') AND closes_at > now() ON CONFLICT DO NOTHING;
INSERT INTO question_locks SELECT i.question_id, i.exam_id, e.closes_at FROM exam_ends e JOIN assessment.exam_items i ON i.exam_id = e.exam_id AND i.exam_version = e.version ON CONFLICT DO NOTHING;
INSERT INTO question_locks SELECT DISTINCT p.question_id, a.exam_id, e.closes_at FROM exam_ends e JOIN assessment.attempts a ON a.exam_id = e.exam_id
  JOIN assessment.attempt_papers p ON p.attempt_id = a.id AND p.started_at = a.started_at ON CONFLICT DO NOTHING;
