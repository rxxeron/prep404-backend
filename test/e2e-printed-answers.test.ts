// Migration 0058: the answer a book printed beside a question leaves the text, and one that contradicts the marked answer goes to a teacher.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { pgliteDb, type Db } from '../packages/platform/src/db.ts';
import { memoryKv } from '../packages/platform/src/kv.ts';
import { memoryBus, relayOnce } from '../packages/platform/src/events.ts';
import { createAssessment } from '../services/assessment/src/app.ts';

const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`; const dir = new URL('../db/migrations/', import.meta.url);
const norm = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();                          // as services/content does it
const print = (stem: string, options: string[]) => createHash('sha256').update(norm(stem) + '\u0000' + options.map(norm).join('\u0000')).digest('hex');
let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus();
async function pump() { for (let i = 0; i < 6; i++) { let n = await relayOnce(dbs.content, bus); n += await bus.drain(); if (!n) return; } }
const rows = async (sql: string, p: unknown[] = []) => (await lite.query<any>(sql, p)).rows;
const live = async (n: number) => { const [q] = await rows(`SELECT q.status, q.stem, encode(q.content_hash, 'hex') hash, (SELECT json_agg(o.body ORDER BY o.position) FROM content.question_options o WHERE o.question_id = q.id) options,
  (SELECT r.note FROM content.question_reviews r WHERE r.question_id = q.id ORDER BY r.id DESC LIMIT 1) note FROM content.questions q WHERE id = $1`, [uid(n)]); return q; };
const served = async (n: number) => (await rows(`SELECT stem, options, correct_option FROM assessment.question_versions WHERE question_id = $1 AND is_current`, [uid(n)]))[0] ?? null;

const BANK: [stem: string, options: string[], key: number][] = [
  ['মানুষের পাকস্থলীর pH কত?', ['0', '2', '3', '7 [Ans: b]'], 2],                                            // 1 both agree
  ['গরুর অ্যানথ্রাক্স রোগের জীবাণু একধরনের', ['ব্যাকটেরিয়া', 'ছত্রাক', 'শৈবাল', 'ভাইরাস [Ans A]'], 4],              // 2 the book says bacteria, the bank virus
  ['জিফয়েড প্রসেস কোথায় অবস্থিত?', ['স্টার্নাম', 'স্যাক্রাম', 'অ্যাটলাস', 'স্টার্নাম Solve: জেনে রাখো'], 1],          // 3 without the explanation twice the same option
  ['Which one is a noun? [Ans: b]', ['run', 'book', 'blue', 'slowly'], 2],                                     // 4 in an exam that is planned
  ['Suppose a > b and c < 0. Find the correct answer.', ['a/c > b/c', 'a/c < b/c', 'a/c = b/c', 'a = b'], 2],  // 5 nothing printed: the option is no answer
  ['What is 2 + 2?', ['3', '4', '5', '6'], 2],                                                                 // 6 is there already,
  ['What is 2 + 2? (Ans: b)', ['3', '4', '5', '6'], 2],                                                        // 7 so this one can't become the same
  ['Actinopterygii শ্রেণির প্রাণী কোনটি? [Ans: b,d]', ['ল্যামপ্রে', 'ইলিশ', 'হ্যাগফিশ', 'কই'], 2],                      // 8 two answers
  ['তপ্ত বায়ু কোন দিকে যায়?', ['উত্তর দিকে', 'উপরের দিকে ব্যাখ্যা: হালকা বলে', 'নিচে', 'দক্ষিণে'], 2],                   // 9 only an explanation
];
before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  for (const f of readdirSync(dir).sort()) if (f < '0058') await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of ['content', 'assessment']) dbs[s] = pgliteDb(lite, s);
  createAssessment({ db: dbs.assessment, kv: memoryKv(), bus, verify: async () => { throw new Error('no requests in this test'); } });
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('biology', 'Biology'); INSERT INTO content.chapters (subject_id, code, name) VALUES (1, 'b', 'B'); INSERT INTO content.topics (chapter_id, code, name) VALUES (1, 'b1', 'B1');`);
  for (const [i, [stem, options, key]] of BANK.entries()) {
    await lite.query(`INSERT INTO content.questions (id, stem, topic_id, content_hash, created_by, status) VALUES ($1, $2, 1, decode($3, 'hex'), $1, 'in_review')`, [uid(i + 1), stem, print(stem, options)]);
    for (const [k, body] of options.entries()) await lite.query(`INSERT INTO content.question_options VALUES ($1, $2, $3, $4)`, [uid(i + 1), k + 1, body, k + 1 === key]);
  }
  await lite.exec(`UPDATE content.questions SET status = 'approved'; SELECT content.question_cleanup_publish(ARRAY(SELECT id FROM content.questions));
    INSERT INTO content.exam_categories (slug, name, placement) VALUES ('t', 'T', 'hidden') ON CONFLICT DO NOTHING;
    INSERT INTO content.exams (id, slug, title, category_slug, status, opens_at, closes_at, duration_sec, created_by)
      VALUES ('${uid(50)}', 'tomorrow', 'Tomorrow', 't', 'scheduled', now() + interval '1 day', now() + interval '2 days', 1800, '${uid(1)}');
    INSERT INTO content.exam_sections (exam_id, position, title) VALUES ('${uid(50)}', 1, 'Biology');
    INSERT INTO content.exam_items (exam_id, position, section_pos, question_id, version) VALUES ('${uid(50)}', 1, 1, '${uid(4)}', 1);`);
  await pump();
  await lite.exec(readFileSync(new URL('0058_printed_answers.sql', dir), 'utf8')); await pump();
});

test('where the book and the bank agree only the words go', async () => {
  const q = await live(1); assert.deepEqual([q.status, q.options], ['approved', ['0', '2', '3', '7']]);
  assert.equal(q.hash, print(q.stem, q.options), 'the fingerprint the service would make, so a copy is still recognised');
  const s = await served(1); assert.deepEqual([s.options.map((o: any) => o.body), s.correct_option], [['0', '2', '3', '7'], 2]);
  assert.deepEqual((await live(9)).options, ['উত্তর দিকে', 'উপরের দিকে', 'নিচে', 'দক্ষিণে'], 'north is a direction, no answer');
});

test('where they disagree learners no longer get it, and the teacher reads both answers', async () => {
  const q = await live(2); assert.deepEqual([q.status, q.options[3], await served(2)], ['in_review', 'ভাইরাস', null]);
  assert.equal(q.note, 'The book prints A as the answer, the bank marks D. Which one is right?');
  assert.match((await live(8)).note, /prints B and D as the answer, the bank marks B/); assert.equal((await live(8)).status, 'in_review');
  assert.deepEqual([(await live(3)).status, (await live(3)).note], ['in_review', 'Without the printed explanation two options are the same.']);
});

test('what is in a planned exam, has no printed answer or would become a copy is left alone', async () => {
  for (const n of [4, 5, 6, 7]) { const q = await live(n); assert.deepEqual([q.status, q.stem, q.options], ['approved', BANK[n - 1]![0], BANK[n - 1]![1]]); }
});

test('one line puts everything back', async () => {
  const back = Object.fromEntries((await rows(`SELECT * FROM content.question_cleanup_undo('printed-answers')`)).map((r) => [r.what, Number(r.n)])); await pump();
  assert.deepEqual([back['put back'], back['returned to learners']], [5, 5]);
  for (const n of [1, 2, 3, 8, 9]) { const q = await live(n); assert.deepEqual([q.status, q.stem, q.options], ['approved', BANK[n - 1]![0], BANK[n - 1]![1]]); assert.ok(await served(n)); }
});

test('a set of questions loaded later is cleaned the same way', async () => {
  await lite.query(`INSERT INTO content.questions (id, stem, topic_id, content_hash, created_by, status) VALUES ($1, 'What is a cell? Ans: c', 1, decode($2, 'hex'), $1, 'in_review')`, [uid(20), print('What is a cell? Ans: c', ['w', 'x', 'y', 'z'])]);
  for (const [k, body] of ['w', 'x', 'y', 'z'].entries()) await lite.query(`INSERT INTO content.question_options VALUES ($1, $2, $3, $4)`, [uid(20), k + 1, body, k === 2]);
  await lite.exec(`UPDATE content.questions SET status = 'approved' WHERE id = '${uid(20)}'; SELECT content.question_cleanup_publish(ARRAY['${uid(20)}'::uuid])`);
  const said = Object.fromEntries((await rows(`SELECT * FROM content.question_cleanup_printed('set-2-printed')`)).map((r) => [r.what, Number(r.n)])); await pump();
  assert.deepEqual([said.clean, said.review, (await live(20)).stem, (await served(20)).stem], [3, 3, 'What is a cell?', 'What is a cell?'], 'and the ones put back by the undo above');
  assert.deepEqual((await rows(`SELECT * FROM content.question_cleanup_printed('set-3-printed')`)).filter((r) => r.what === 'clean' || r.what === 'review'), [], 'nothing is left to do');
});
