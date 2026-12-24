-- 0051: practising mistakes gives new questions on the same topic. Each one remembers the missed question it stands for, so a
-- right answer clears that mistake.
ALTER TABLE assessment.practice_items ADD COLUMN stands_for uuid;
