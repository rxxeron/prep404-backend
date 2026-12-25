// Replacing the bank with a prepared set: what the file holds, that learners get exactly the new set, and that undo brings the old bank back.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { sources, toLine, type Line, type Ready } from '../db/load/prepare.ts';

const ready = (over: Partial<Ready> = {}): Ready => ({ id: 'b1', subject: 'english', chapter: 'e', chapter_guess: null, topic_code: 'e1', question: 'He is good ___ chess.', options: { A: 'in', B: 'at', C: 'on', D: 'by' },
  answer: 'B', answer_from: 'printed key', explanation: null, ai_note: null, asked_in: [], sources: [], ...over });
const line = (over: Partial<Ready> = {}, level = '2_printed') => toLine(ready(over), level) as Line;

test('prepare: a complete question becomes one line, and an incomplete one is left out with its reason', () => {
  const l = line();
  assert.deepEqual([l.correct, l.trust, l.sure, l.options, l.sources], [2, 1, true, ['in', 'at', 'on', 'by'], [{ i: 'GENERAL', y: 0, r: 'Practice book' }]]);
  assert.equal(line().id, l.id, 'the same question always gets the same id');
  assert.notEqual(line({ answer: 'C' }).id, l.id, 'another answer is another question');
  assert.equal(line({ answer: 'C' }).hash, l.hash);
  assert.deepEqual([line({}, '1_verified').trust, line({}, '3_ai_answer').trust], [2, 0]);
  assert.deepEqual([line({ chapter: null, chapter_guess: 'e' }).chapter, line({ chapter: null, chapter_guess: 'e' }).sure], ['e', false]);
  for (const [over, why] of [[{ subject: 'unknown' }, 'subject unknown'], [{ options: { A: 'x', B: 'x', C: 'y', D: 'z' } }, 'the same option twice'], [{ options: { A: 'x', B: '' , C: 'y' } }, 'options not complete'],
    [{ answer: 'E' }, 'options not complete'], [{ question: 'Hm?' }, 'question too short or too long'], [{ chapter: null }, 'no chapter']] as const) assert.deepEqual(toLine(ready(over as Partial<Ready>), '2_printed'), { left: why });
});

test('prepare: explanations of other questions are dropped, and the AI is named', () => {
  assert.equal(line({ explanation: 'The capital of France is Paris, a large city.' }).explanation, null);
  assert.equal(line({ explanation: 'Someone is good at chess or good at games.' }).explanation, 'Someone is good at chess or good at games.');
  assert.equal(line({ ai_note: 'good takes the preposition at' }).explanation, 'AI: good takes the preposition at');
});

test('prepare: where a question was asked', () => {
  assert.deepEqual(sources(ready({ sources: ['DU admission test, session 2018-19', 'book:abc:p4', 'GST admission test, session not stated', 'GENERAL_PRACTICE admission test, session not stated'], asked_in: ['DU', 'MEDICAL'] })),
    [{ i: 'DU', y: 2018, r: 'DU admission test 2018-19' }, { i: 'GST', y: 0, r: 'GST admission test' }, { i: 'MEDICAL', y: 0, r: 'MEDICAL admission test' }]);
});

// ---------- loading ----------
let lite: PGlite; const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const rows = async (sql: string, p: unknown[] = []) => (await lite.query<any>(sql, p)).rows;
const report = async (sql: string) => Object.fromEntries((await rows(sql)).map((r) => [r.what, r.n === null ? null : Number(r.n)]));
const shown = async (schema: string) => (await rows(`SELECT stem FROM ${schema}.question_versions WHERE is_current ORDER BY stem`)).map((r) => r.stem);
const bank = () => rows(`SELECT id, status, approved_version, stem FROM content.questions ORDER BY id`);

/** A question as it is in the bank today, with the copies the exam and battle services keep. */
async function add(n: number, l: Line, status = 'approved') {
  await lite.query(`INSERT INTO content.questions (id, stem, topic_id, content_hash, created_by, status) VALUES ($1, $2, 1, decode($3, 'hex'), $1, 'in_review')`, [uid(n), l.stem, l.hash]);
  for (const [i, o] of l.options.entries()) await lite.query(`INSERT INTO content.question_options VALUES ($1, $2, $3, $4)`, [uid(n), i + 1, o, i + 1 === l.correct]);
  if (status !== 'approved') return;
  const options = JSON.stringify(l.options.map((body, i) => ({ pos: i + 1, body })));
  await lite.query(`INSERT INTO content.question_versions (question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, approved_by) VALUES ($1, 1, 1, 'english', 'easy', $2, $3, $4, $1)`, [uid(n), l.stem, options, l.correct]);
  await lite.query(`UPDATE content.questions SET status = 'approved', approved_version = 1 WHERE id = $1`, [uid(n)]);
  await lite.query(`INSERT INTO assessment.question_versions (question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, is_current) VALUES ($1, 1, 1, 'english', 'easy', $2, $3, $4, true)`, [uid(n), l.stem, options, l.correct]);
  await lite.query(`INSERT INTO battle.question_versions (question_id, version, subject_code, difficulty, stem, options, correct_option) VALUES ($1, 1, 'english', 'easy', $2, $3, $4)`, [uid(n), l.stem, options, l.correct]);
}
async function set(lines: Line[]) {
  await lite.exec(`DROP TABLE IF EXISTS load_in; CREATE TEMP TABLE load_in (line jsonb)`);
  for (const l of lines) await lite.query(`INSERT INTO load_in VALUES ($1)`, [JSON.stringify(l)]);
}
const q = (question: string, over: Partial<Ready> = {}, level = '2_printed') => line({ question, id: question, ...over }, level);

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('english', 'English');
    INSERT INTO content.chapters (subject_id, code, name) VALUES (1, 'e', 'E'), (1, 'f', 'F');
    INSERT INTO content.topics (chapter_id, code, name) VALUES (1, 'e1', 'E1'), (2, 'f1', 'F1');`);
  await add(1, q('an old question')); await add(2, q('in both banks')); await add(3, q('the old key was wrong')); await add(4, q('waiting for review'), 'in_review');
  await add(5, q('printed in a paper')); await add(6, q('in an open exam')); await add(7, q('in an open exam, other key'));
  await lite.exec(`INSERT INTO content.question_sets (code, title, institution_code, source_kind, status, created_by) VALUES ('p', 'P', 'NSU', 'past_paper', 'ready', '${uid(1)}');
    INSERT INTO content.question_set_items VALUES ('p', 's', 1, '${uid(5)}');
    INSERT INTO assessment.exam_projection (exam_id, version, slug, title, category_slug, is_ranked, max_attempts, status, opens_at, closes_at, duration_sec, marks_per_correct, negative_mark, item_count, shuffle_options)
      VALUES ('${uid(90)}', 1, 'x', 'X', 'c', true, 1, 'live', now() - interval '1 hour', now() + interval '1 hour', 600, 1, 0, 2, false);
    INSERT INTO assessment.exam_items VALUES ('${uid(90)}', 1, 1, '${uid(6)}', 1), ('${uid(90)}', 1, 2, '${uid(7)}', 1);`);
});
const NEW = () => [q('in both banks', {}, '1_verified'), q('the old key was wrong', { answer: 'C' }), q('a new question', { asked_in: ['DU'] }), q('answered by the AI', { chapter: null, chapter_guess: 'f', topic_code: 'gone' }, '3_ai_answer'),
  q('in an open exam, other key', { answer: 'D' }), q('of a subject that is not here', { subject: 'ict' })];

test('a load that differs from the trial, or an incomplete question, changes nothing', async () => {
  const was = await bank();
  await set(NEW()); await assert.rejects(rows(`SELECT * FROM content.question_load_apply('t1', true, '9/9/9')`), /run a new trial/);
  await set([{ ...q('no right answer'), correct: 9 }]); await assert.rejects(rows(`SELECT * FROM content.question_load_apply('t1', true)`), /not complete/);
  assert.deepEqual(await bank(), was);
  assert.equal((await rows(`SELECT 1 FROM content.question_load`)).length, 0);
});

test('apply then undo: learners get the new set, papers and open exams are safe, and the old bank comes back', async () => {
  const was = await bank(), exam = await shown('assessment'), battle = await shown('battle');
  await set(NEW());
  const r = await report(`SELECT * FROM content.question_load_apply('b1', true, '3/4/3')`);
  assert.deepEqual([r.added, r.kept, r['hidden (was approved)'], r['hidden (was in_review)'], r['left out: its subject or chapter is not here'], r['left out: here with another answer, in an open exam or a paper']], [3, 4, 2, 1, 1, 1]);
  const now = ['a new question', 'answered by the AI', 'in an open exam', 'in an open exam, other key', 'in both banks', 'printed in a paper', 'the old key was wrong'];
  assert.deepEqual(await shown('assessment'), now); assert.deepEqual(await shown('battle'), now);
  assert.equal((await rows(`SELECT count(*)::int n FROM content.questions`))[0].n, was.length + 3, 'nothing is deleted');

  const [added] = await rows(`SELECT q.status, q.approved_version, v.correct_option, v.options, a.trust, a.topic_sure, (SELECT string_agg(institution_code, ',') FROM content.question_sources s WHERE s.question_id = q.id) src,
      (SELECT position FROM content.question_options o WHERE o.question_id = q.id AND is_correct) key
    FROM content.questions q JOIN content.question_versions v ON v.question_id = q.id JOIN assessment.question_versions a ON a.question_id = q.id WHERE q.stem = 'a new question'`);
  assert.deepEqual([added.status, added.approved_version, added.correct_option, added.key, added.trust, added.topic_sure, added.src], ['approved', 1, 2, 2, 1, true, 'DU']);
  assert.deepEqual(added.options[1], { pos: 2, body: 'at' });
  assert.deepEqual(await rows(`SELECT topic_id, trust, topic_sure FROM assessment.question_versions WHERE stem = 'answered by the AI'`), [{ topic_id: 2, trust: 0, topic_sure: false }], 'an unknown topic falls back to its chapter');
  assert.deepEqual(await rows(`SELECT question_id, trust FROM assessment.question_versions WHERE stem = 'in both banks' AND is_current`), [{ question_id: uid(2), trust: 2 }], 'a question that was here already stays, and is trusted more');
  assert.deepEqual(await rows(`SELECT correct_option FROM assessment.question_versions WHERE stem = 'the old key was wrong' AND is_current`), [{ correct_option: 3 }]);
  await assert.rejects(rows(`SELECT * FROM content.question_load_apply('b1', true)`), /already used/);

  assert.deepEqual(await report(`SELECT * FROM content.question_load_undo('b1')`), { 'hidden again': 3, 'put back': 3, 'left alone (changed since the load)': 0 });
  assert.deepEqual((await bank()).filter((x) => was.some((w) => w.id === x.id)), was);
  assert.deepEqual([await shown('assessment'), await shown('battle')], [exam, battle]);
  assert.equal((await rows(`SELECT trust FROM assessment.question_versions WHERE question_id = $1`, [uid(2)]))[0].trust, 0);
});

test('loading again after an undo shows the same questions once more, and without the papers everything old goes', async () => {
  await set(NEW());
  const r = await report(`SELECT * FROM content.question_load_apply('b2', false)`);
  assert.deepEqual([r.back, r.added ?? 0, r.kept], [3, 0, 3]);
  assert.ok(!(await shown('assessment')).includes('printed in a paper'));
  // the next, better set: a question that got its second check
  await set([q('a new question', { asked_in: ['DU'] }, '1_verified')]);
  const next = await report(`SELECT * FROM content.question_load_apply('b3', false)`);
  assert.deepEqual([next.kept, next.added ?? 0], [3, 0]);
  assert.equal((await rows(`SELECT trust FROM assessment.question_versions WHERE stem = 'a new question' AND is_current`))[0].trust, 2);
});

test('a question that was here already gets the universities, sessions and boards of the set, once', async () => {
  const old = await rows(`SELECT question_id id, stem FROM assessment.question_versions WHERE is_current ORDER BY stem LIMIT 1`);
  const l = { ...NEW().find((x) => x.stem === old[0].stem)!, sources: [{ i: 'DU', y: 2018, r: 'DU admission test 2018-19' }, { i: 'HSC_DHAKA', y: 2019, r: 'HSC Dhaka Board 2019' }, { i: 'HSC_DHAKA', y: 2019, r: 'again' }, { i: 'GENERAL', y: 0, r: 'Practice book' }] };
  await set([l]); await report(`SELECT * FROM content.question_load_apply('src', false)`);
  const has = async () => (await rows(`SELECT institution_code || ' ' || exam_year s FROM content.question_sources WHERE question_id = $1 AND exam_year > 0 ORDER BY 1`, [old[0].id])).map((r) => r.s);
  assert.equal(Number((await rows(`SELECT content.question_load_sources('src') n`))[0].n), 2);
  assert.deepEqual(await has(), ['DU 2018', 'HSC_DHAKA 2019']);
  assert.equal(Number((await rows(`SELECT content.question_load_sources('src') n`))[0].n), 0);
});
