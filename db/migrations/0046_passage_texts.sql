-- 0046: learners get the text a reading or cloze question belongs to. Content keeps the passages; assessment has its own copy.
CREATE TABLE IF NOT EXISTS assessment.passages (id uuid PRIMARY KEY, body text NOT NULL);
INSERT INTO assessment.passages SELECT id, concat_ws(E'\n\n', nullif(title, ''), nullif(instructions, ''), body, CASE WHEN cardinality(word_box) > 0 THEN 'Words: ' || array_to_string(word_box, ', ') END)
  FROM content.passages ON CONFLICT DO NOTHING;
-- a duel shows one question for a few seconds, without its text
UPDATE battle.question_versions b SET is_current = false FROM assessment.question_versions a WHERE a.question_id = b.question_id AND a.version = b.version AND a.passage_id IS NOT NULL AND b.is_current;
