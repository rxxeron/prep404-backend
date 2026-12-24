-- 0043: one record of every question a learner was shown, in any mode (phase 2 of "Plan milestones"). Practice, exams, starting tests
-- and hints are already kept here, so the record reads them; duels and tutor chats report theirs (questions.shown).
CREATE TABLE assessment.shown_elsewhere (
  user_id      uuid NOT NULL,
  question_id  uuid NOT NULL,
  place        text NOT NULL CHECK (place IN ('battle', 'chat')),
  at           timestamptz NOT NULL,                -- the first time
  PRIMARY KEY (user_id, question_id, place)
);
INSERT INTO assessment.shown_elsewhere (user_id, question_id, place, at)
SELECT p.user_id, r.question_id, 'battle', min(m.finished_at) FROM battle.match_players p JOIN battle.match_rounds r ON r.match_id = p.match_id JOIN battle.matches m ON m.id = p.match_id GROUP BY 1, 2
UNION ALL SELECT user_id, question_id, 'chat', min(created_at) FROM ai.conversations WHERE question_id IS NOT NULL GROUP BY 1, 2;

-- ref: the session, exam attempt or test it was shown in, so that one of them can look past itself
CREATE VIEW assessment.seen_questions AS
  SELECT s.user_id, i.question_id, s.started_at at, 'practice' place, s.id ref FROM assessment.practice_items i JOIN assessment.practice_sessions s ON s.id = i.session_id
  UNION ALL SELECT a.user_id, p.question_id, a.started_at, 'exam', a.id FROM assessment.attempt_papers p JOIN assessment.attempts a ON a.id = p.attempt_id AND a.started_at = p.started_at
  UNION ALL SELECT a.user_id, p.question_id, a.started_at, 'exam', a.id FROM assessment.exam_items p JOIN assessment.attempts a ON a.exam_id = p.exam_id AND a.exam_version = p.exam_version
  UNION ALL SELECT t.user_id, i.question_id, t.started_at, 'start_test', t.id FROM assessment.start_test_items i JOIN assessment.start_tests t ON t.id = i.test_id
  UNION ALL SELECT user_id, question_id, at, 'hint', NULL::uuid FROM assessment.hint_reveals
  UNION ALL SELECT user_id, question_id, at, place, NULL::uuid FROM assessment.shown_elsewhere;
GRANT SELECT ON assessment.seen_questions TO svc_assessment;

-- When a single practice answer was given: a hint or a chat after that did not help with it.
ALTER TABLE assessment.practice_items ADD COLUMN IF NOT EXISTS answered_at timestamptz;
