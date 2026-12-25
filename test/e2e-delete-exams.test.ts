// Deleting every exam: the papers and results go, the schedules stop, and the questions and what learners learned stay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';

const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
test('every exam goes with its results; questions, XP and topic practice stay; other counts than the trial stop it', async () => {
  const lite = new PGlite({ extensions: { btree_gist } }); const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  const n = async (from: string) => Number((await lite.query<any>(`SELECT count(*) n FROM ${from}`)).rows[0].n);
  const [Q, E, U, S] = [uid(1), uid(2), uid(3), uid(4)];
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('english', 'E'); INSERT INTO content.chapters (subject_id, code, name) VALUES (1, 'e', 'E'); INSERT INTO content.topics (chapter_id, code, name) VALUES (1, 'e1', 'E');
    INSERT INTO content.questions (id, stem, topic_id, content_hash, created_by, status) VALUES ('${Q}', 'Q', 1, 'x', '${U}', 'in_review');
    INSERT INTO content.question_options VALUES ('${Q}', 1, 'a', true), ('${Q}', 2, 'b', false);
    INSERT INTO content.question_versions (question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, approved_by) VALUES ('${Q}', 1, 1, 'english', 'easy', 'Q', '[]', 1, '${U}');
    UPDATE content.questions SET status = 'approved', approved_version = 1;
    INSERT INTO assessment.question_versions (question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, is_current) VALUES ('${Q}', 1, 1, 'english', 'easy', 'Q', '[]', 1, true);
    INSERT INTO content.exam_categories (slug, name, placement) VALUES ('c', 'C', 'arena') ON CONFLICT DO NOTHING;
    INSERT INTO content.blueprints (code, name, updated_by) VALUES ('bp', 'B', '${U}');
    INSERT INTO content.exam_schedule_rules (category_slug, title_template, cadence, window_start, window_end, duration_min, blueprint_code) VALUES ('c', 'D', 'daily', '10:00', '12:00', 10, 'bp');
    INSERT INTO content.exams (id, slug, title, category_slug, opens_at, closes_at, duration_sec, status, created_by) VALUES ('${E}', 'x', 'X', 'c', now(), now() + interval '1 hour', 600, 'live', '${U}'), ('${uid(9)}', 'draft', 'D', 'c', NULL, NULL, 600, 'draft', '${U}');
    INSERT INTO content.exam_sections VALUES ('${E}', 1, 'All'); INSERT INTO content.exam_items VALUES ('${E}', 1, 1, '${Q}', 1);
    INSERT INTO content.exam_incidents (exam_id, kind, severity, description, reported_by) VALUES ('${E}', 'other', 'low', 'something', '${U}');
    INSERT INTO content.exam_reschedules VALUES ('${E}', 1, now(), now(), now(), now(), 'why', '${U}');
    INSERT INTO assessment.exam_projection (exam_id, version, slug, title, category_slug, is_ranked, max_attempts, status, opens_at, closes_at, duration_sec, marks_per_correct, negative_mark, item_count, shuffle_options)
      VALUES ('${E}', 1, 'x', 'X', 'c', true, 1, 'live', now(), now() + interval '1 hour', 600, 1, 0, 1, false);
    INSERT INTO assessment.exam_versions VALUES ('${E}', 1, 1, 0, 1, false); INSERT INTO assessment.exam_items VALUES ('${E}', 1, 1, '${Q}', 1);
    INSERT INTO assessment.attempts (id, exam_id, exam_version, user_id, started_at, deadline_at) VALUES ('${uid(5)}', '${E}', 1, '${U}', date_trunc('day', now()), now());
    INSERT INTO assessment.attempt_papers VALUES ('${uid(5)}', date_trunc('day', now()), 1, '${Q}', 1); INSERT INTO assessment.attempt_guards VALUES ('${uid(5)}', '${E}', '${U}', now(), true, NULL);
    INSERT INTO assessment.omr_packs (code, exam_id, user_id, title, set_label, marks_per_correct, negative_mark, duration_sec) VALUES ('P404-ABCDEF', '${E}', '${U}', 'X', 'A', 1, 0, 600);
    INSERT INTO assessment.practice_sessions (id, user_id, mode, item_count, exam_id) VALUES ('${S}', '${U}', 'paper', 1, '${E}'), ('${uid(6)}', '${U}', 'topic', 1, NULL);
    INSERT INTO assessment.practice_items (session_id, position, question_id, version) VALUES ('${S}', 1, '${Q}', 1), ('${uid(6)}', 1, '${Q}', 1);
    INSERT INTO assessment.question_reports (user_id, question_id, version, exam_id, reason) VALUES ('${U}', '${Q}', 1, '${E}', 'typo');
    INSERT INTO battle.reserved_questions VALUES ('${E}', '${Q}', now()); INSERT INTO progress.exam_ends VALUES ('${E}', 1, now()); INSERT INTO progress.question_locks VALUES ('${Q}', '${E}', now());
    INSERT INTO community.exam_refs VALUES ('${E}', 1, 'X', now(), now());`);
  const sql = readFileSync(new URL('../deploy/lightsail/delete-exams.sql', import.meta.url), 'utf8');
  const go = (want: string, end: string) => lite.exec(`BEGIN; SET LOCAL app.expected = '${want}'; ${sql} ${end};`);
  await go('', 'ROLLBACK'); assert.equal(await n('content.exams'), 2, 'a trial changes nothing');
  await assert.rejects(go('9/9/9', 'COMMIT'), /run a new trial/); await lite.exec('ROLLBACK'); assert.equal(await n('content.exams'), 2);
  await go('2/1/1', 'COMMIT');
  for (const t of ['content.exams', 'content.exam_items', 'content.exam_sections', 'content.exam_incidents', 'assessment.exam_projection', 'assessment.exam_items', 'assessment.exam_versions', 'assessment.attempts', 'assessment.attempt_papers',
    'assessment.attempt_guards', 'assessment.omr_packs', 'battle.reserved_questions', 'progress.question_locks', 'community.exam_refs', `assessment.practice_sessions WHERE mode = 'paper'`, 'content.exam_schedule_rules WHERE is_active']) assert.equal(await n(t), 0, t);
  for (const t of [`content.questions WHERE status = 'approved'`, 'assessment.question_versions WHERE is_current', 'assessment.practice_sessions', 'assessment.practice_items', 'assessment.question_reports WHERE exam_id IS NULL', 'content.exam_schedule_rules', 'content.blueprints']) assert.equal(await n(t), 1, t);
});
