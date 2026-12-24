-- 0036: a closed exam's paper can be practised as one session. Printed papers are longer than a drill: up to 243 questions so far.
SET search_path = assessment, public;

ALTER TABLE practice_sessions ADD COLUMN IF NOT EXISTS exam_id uuid;
ALTER TABLE practice_sessions DROP CONSTRAINT IF EXISTS practice_sessions_mode_check;
ALTER TABLE practice_sessions ADD CONSTRAINT practice_sessions_mode_check CHECK (mode IN ('topic', 'vault', 'mixed', 'paper'));
ALTER TABLE practice_sessions DROP CONSTRAINT IF EXISTS practice_sessions_item_count_check;
ALTER TABLE practice_sessions ADD CONSTRAINT practice_sessions_item_count_check CHECK (item_count BETWEEN 1 AND 300);
ALTER TABLE practice_sessions ADD CONSTRAINT practice_sessions_paper_check CHECK ((mode = 'paper') = (exam_id IS NOT NULL));
