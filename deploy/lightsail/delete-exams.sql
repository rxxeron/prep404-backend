-- Deletes every exam, with its paper and the results of it, and pauses the schedules that make new ones. Questions, subjects, blueprints,
-- question sets and what learners have learned (XP, mistakes, plan) are not touched. Run by delete-exams.sh inside one transaction.
SET LOCAL lock_timeout = '15s';
LOCK TABLE content.exam_schedule_rules, content.exams IN ACCESS EXCLUSIVE MODE;
LOCK TABLE assessment.exam_projection, assessment.attempts, assessment.practice_sessions IN ACCESS EXCLUSIVE MODE;
CREATE TEMP TABLE gone (what text, n bigint) ON COMMIT DROP;
CREATE TEMP TABLE ex ON COMMIT DROP AS SELECT id FROM content.exams UNION SELECT exam_id FROM assessment.exam_projection;
INSERT INTO gone SELECT 'exams', count(*) FROM ex;

WITH d AS (UPDATE content.exam_schedule_rules SET is_active = false WHERE is_active RETURNING 1) INSERT INTO gone SELECT 'schedules paused', count(*) FROM d;

-- teaching: assignments to take an exam
DELETE FROM community.assignment_results r USING community.assignments a WHERE a.id = r.assignment_id AND a.kind = 'exam';
WITH d AS (DELETE FROM community.assignments WHERE kind = 'exam' RETURNING 1) INSERT INTO gone SELECT 'exam assignments', count(*) FROM d;
DELETE FROM community.exam_refs;

-- results, printed sheets and practice of whole papers; a report about a question stays, without its exam
DELETE FROM assessment.attempt_integrity_signals;
WITH d AS (DELETE FROM assessment.attempts RETURNING 1) INSERT INTO gone SELECT 'results', count(*) FROM d;   -- drawn papers go with them
DELETE FROM assessment.attempt_guards;
WITH d AS (DELETE FROM assessment.omr_packs RETURNING 1) INSERT INTO gone SELECT 'printed sheets', count(*) FROM d;
WITH d AS (DELETE FROM assessment.practice_sessions WHERE mode = 'paper' RETURNING 1) INSERT INTO gone SELECT 'practised papers', count(*) FROM d;
UPDATE assessment.question_reports SET exam_id = NULL WHERE exam_id IS NOT NULL;

-- a message about one of these exams that is still under way finds it cancelled and does not bring it back
INSERT INTO assessment.exam_cancellations (exam_id, version) SELECT id, 2147483647 FROM ex ON CONFLICT (exam_id) DO UPDATE SET version = EXCLUDED.version;
INSERT INTO battle.exam_marks (exam_id, version, cancelled) SELECT id, 2147483647, true FROM ex ON CONFLICT (exam_id) DO UPDATE SET version = EXCLUDED.version, cancelled = true;
DELETE FROM battle.reserved_questions;
DELETE FROM progress.exam_ends;                              -- its question locks go with it

DELETE FROM assessment.exam_projection;                      -- its items go with it
DELETE FROM assessment.exam_versions;
DELETE FROM content.exam_incidents;
DELETE FROM content.exam_reschedules;
DELETE FROM content.exams;                                   -- its sections and items go with it

DO $$
DECLARE want text := current_setting('app.expected', true); has text;
BEGIN
  SELECT concat_ws('/', max(n) FILTER (WHERE what = 'exams'), max(n) FILTER (WHERE what = 'results'), max(n) FILTER (WHERE what = 'practised papers')) INTO has FROM gone;
  IF coalesce(want, '') <> '' AND want <> has THEN RAISE EXCEPTION 'there are now % but the trial approved was %: run a new trial', has, want; END IF;
  INSERT INTO gone VALUES ('total exams/results/practised papers: ' || has, NULL);
END $$;
SELECT * FROM gone;
SELECT (SELECT count(*) FROM content.exams) AS exams_left, (SELECT count(*) FROM content.questions WHERE status = 'approved') AS questions_shown;
