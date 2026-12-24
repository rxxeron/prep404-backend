-- A question left blank after the last one answered was never reached: it says nothing about what the learner knows. Until now it was
-- kept as a first answer that was not right, so one long exam opened and left made every subject look weak. These rows go; the exams,
-- their answers and their scores stay as they are. A blank before the last answer was passed over, and still counts.
DELETE FROM progress.first_answers f USING (
  SELECT s.user_id, i.question_id, i.position, s.answers, 'practice' source, s.graded_at at
    FROM assessment.practice_sessions s JOIN assessment.practice_items i ON i.session_id = s.id WHERE s.status = 'graded' AND s.answers IS NOT NULL
  UNION ALL
  SELECT a.user_id, p.question_id, p.position, a.answers, 'attempt', a.graded_at
    FROM assessment.attempts a JOIN assessment.attempt_papers p ON p.attempt_id = a.id AND p.started_at = a.started_at WHERE a.status = 'graded' AND a.answers IS NOT NULL
  UNION ALL
  SELECT a.user_id, p.question_id, p.position, a.answers, 'attempt', a.graded_at
    FROM assessment.attempts a JOIN assessment.exam_items p ON p.exam_id = a.exam_id AND p.exam_version = a.exam_version WHERE a.status = 'graded' AND a.answers IS NOT NULL
) x
WHERE f.user_id = x.user_id AND f.question_id = x.question_id AND f.source = x.source AND f.at = x.at AND NOT f.is_right
  AND x.answers[x.position] = 0
  AND x.position > coalesce((SELECT max(t.n) FROM unnest(x.answers) WITH ORDINALITY t(chosen, n) WHERE t.chosen <> 0), 0);
