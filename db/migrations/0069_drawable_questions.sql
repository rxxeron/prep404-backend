-- 0069: the questions a staff-made paper may draw from, topic by topic. Drawing starts at a random id and reads on from there, so a paper
-- over a whole subject (40,000 questions) reads a few rows per topic instead of all of them; the same index counts them.
CREATE INDEX IF NOT EXISTS questions_drawable ON content.questions (topic_id, id)
  WHERE status = 'approved' AND approved_version IS NOT NULL AND kind = 'mcq' AND passage_id IS NULL;
