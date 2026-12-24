-- 0048: the subject and topic lists count the questions of every topic. With these columns in the index the count does not read the questions.
CREATE INDEX IF NOT EXISTS questions_counts ON content.questions (topic_id) INCLUDE (status, approved_version);
