// The question clean-up: what the planner decides, and that applying and undoing a batch reaches learners and loses nothing.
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
import { cleanRow, plan, type Item, type Row, type Topic } from '../db/clean/planner.ts';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const topics: Topic[] = [{ id: 1, subject: 'english', code: 'grammar_and_usage', name: 'Grammar' }, { id: 2, subject: 'physics', code: 'mechanics', name: 'Mechanics' }];
const row = (n: number, stem: string, bodies: string[], over: Partial<Row> = {}): Row => ({ id: uid(n), kind: 'mcq', status: 'approved', approvedVersion: 1, version: 1, stem,
  explanation: null, modelAnswer: null, topicId: 1, options: bodies.map((b, i) => [i + 1, b, i === 1]), hash: sha(`${n}`), ...over });
const of = (items: Item[], n: number) => items.find((i) => i.id === uid(n));

test('planner: each problem gets the right action, and good questions are left alone', () => {
  const items = plan([
    row(1, 'Which one is a noun?', ['run', 'book', 'blue', 'slowly']),
    row(2, 'Select the most suitable word for blank (9):', ['a1', 'b2', 'c3', 'd4'], { kind: 'cloze' }),
    row(3, 'Which has the highest value here?', ['Li', 'B', 'N', 'Be']),
    row(4, 'Pick the right spelling now', ['same', 'same', 'other', 'more']),
    row(5, 'He is good ___ chess. (1 point)', ['in', 'at', 'on', 'by (Ans: B)']),
    row(6, 'Copy of one question here', ['w', 'x', 'y', 'z'], { explanation: 'long explanation' }),
    row(7, 'Copy of one  question here', ['w', 'x', 'y', 'z']),
    row(8, 'Two keys for the same thing', ['w', 'x', 'y', 'z']),
    row(9, 'Two keys for the same thing', [], { options: [[1, 'w', true], [2, 'x', false], [3, 'y', false], [4, 'z', false]] }),
    row(10, 'What is the unit of force?\nA. joule\nC. newton', [], { kind: 'qa_concept', modelAnswer: 'C' }),
    row(11, 'An old hidden question ___', ['same', 'same'], { status: 'retired', approvedVersion: null }),
  ], topics, sha);
  for (const n of [1, 3, 6, 11]) assert.equal(of(items, n), undefined, `question ${n} is left alone`);
  assert.deepEqual([of(items, 2)!.action, of(items, 2)!.reasons], ['review', ['no_passage']]);
  assert.deepEqual([of(items, 4)!.action, of(items, 4)!.reasons], ['review', ['options']]);
  assert.equal(of(items, 5)!.action, 'clean');
  assert.equal(of(items, 5)!.content!.stem, 'He is good ___ chess.');
  assert.equal(of(items, 5)!.content!.options[3].body, 'by');
  assert.deepEqual([of(items, 7)!.action, of(items, 7)!.copyOf], ['hide', uid(6)]);
  assert.deepEqual([of(items, 8)!.reasons, of(items, 9)!.reasons], [['conflict'], ['conflict']], 'copies that disagree are both reviewed');
  assert.deepEqual(of(items, 10)!.reasons, ['options']);
});

test('planner: a printed answer that disagrees with the marked one is kept and sent to review', () => {
  const r = row(1, 'He is good ___ chess.', ['in', 'at', 'on', 'by (Ans: C)']);
  assert.equal(cleanRow(r).row.options[3][1], 'by (Ans: C)');
  assert.deepEqual(of(plan([r], topics, sha), 1)!.reasons, ['answer_shown']);
});

test('planner: a question filed under the wrong subject is reviewed with a suggestion, not moved', () => {
  const eng = ['noun', 'verb', 'tense', 'article', 'clause', 'plural', 'pronoun'], phy = ['velocity', 'gravity', 'newton', 'momentum', 'torque', 'joule', 'inertia'], rows: Row[] = [];
  for (let i = 0; i < 400; i++) {
    const w = Math.floor(i / 2) % 2 ? phy : eng, [a, b, c] = [w[i % 7], w[(i * 3 + 1) % 7], w[(i * 5 + 2) % 7]];
    rows.push(row(i + 1, `Question ${i} about ${a} with ${b} and ${c}`, [`${a} ${i}`, `${b} b${i}`, `${c} c${i}`, `d${i}`], { topicId: w === phy ? 2 : 1 }));
  }
  rows.push(row(900, 'Explain velocity gravity newton torque joule inertia', ['velocity', 'gravity', 'newton', 'torque'], { topicId: 1 }));
  const p = of(plan(rows, topics, sha), 900)!;
  assert.equal(p.action, 'review');
  assert.ok(p.reasons.includes('subject'));
  assert.match(p.note, /Suggested (subject|topic): physics/);
});

// ---------- applying ----------
let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus();
async function pump() { for (let i = 0; i < 6; i++) { let n = await relayOnce(dbs.content, bus); n += await bus.drain(); if (!n) return; } }
const one = async (sql: string, p: unknown[] = []) => (await lite.query<any>(sql, p)).rows[0];
const counts = async (sql: string) => Object.fromEntries((await lite.query<any>(sql)).rows.map((r) => [r.what, Number(r.n)]));
const served = async (n: number) => (await one(`SELECT version, stem FROM assessment.question_versions WHERE question_id = $1 AND is_current`, [uid(n)])) ?? null;
const live = (n: number) => one(`SELECT status, version, approved_version, stem, explanation, encode(content_hash, 'hex') hash,
  (SELECT string_agg(body, '|' ORDER BY position) FROM content.question_options WHERE question_id = q.id) options FROM content.questions q WHERE id = $1`, [uid(n)]);
const all = () => Promise.all([1, 2, 3, 4, 5, 6].map(live));

async function add(n: number, stem: string, kind = 'mcq', status = 'approved') {
  await lite.query(`INSERT INTO content.questions (id, kind, stem, explanation, topic_id, content_hash, created_by, status) VALUES ($1, $2, $3, 'why', 1, decode($4, 'hex'), $1, 'in_review')`, [uid(n), kind, stem, sha(`${n}`)]);
  if (kind !== 'qa_concept') for (let i = 1; i <= 4; i++) await lite.query(`INSERT INTO content.question_options VALUES ($1, $2, $3, $4)`, [uid(n), i, `o${i}`, i === 2]);
  if (status !== 'approved') return;
  await lite.query(`UPDATE content.questions SET status = 'approved' WHERE id = $1`, [uid(n)]);
  await lite.query(`SELECT content.question_cleanup_publish(ARRAY[$1::uuid])`, [uid(n)]);
}
async function load(batch: string, items: { n: number; action: string; base?: number; content?: object; hash?: string }[]) {
  for (const i of items) await lite.query(`INSERT INTO content.question_cleanup (batch, question_id, action, reasons, note, base_version, content, content_hash)
    VALUES ($1, $2, $3, '{text}', 'a note', $4, $5, decode($6, 'hex'))`, [batch, uid(i.n), i.action, i.base ?? 1, i.content ? JSON.stringify(i.content) : null, i.hash ?? null]);
}

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of ['content', 'assessment']) dbs[s] = pgliteDb(lite, s);
  createAssessment({ db: dbs.assessment, kv: memoryKv(), bus, verify: async () => { throw new Error('no requests in this test'); } });
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('english', 'English');
    INSERT INTO content.chapters (subject_id, code, name) VALUES (1, 'e', 'E');
    INSERT INTO content.topics (chapter_id, code, name) VALUES (1, 'e1', 'E1');`);
});

test('apply then undo: learners get exactly what the plan says, and everything comes back', async () => {
  await add(1, 'to clean'); await add(2, 'to review'); await add(3, 'to hide'); await add(4, 'edited since');
  await add(5, 'concept', 'qa_concept'); await add(6, 'waiting', 'mcq', 'in_review');
  await pump();
  const before = await all(), total = (await one(`SELECT count(*)::int n FROM content.questions`)).n;
  assert.equal((await served(1)).stem, 'to clean');
  const text = (stem: string) => ({ stem, explanation: 'why', modelAnswer: null, options: [{ pos: 1, body: 'o1' }, { pos: 4, body: 'cleaned' }] });
  // question 1 takes over the text (hash) of question 3, the copy being hidden
  await load('b1', [{ n: 1, action: 'clean', content: text('clean now'), hash: sha('3') }, { n: 2, action: 'review' }, { n: 3, action: 'hide' },
    { n: 4, action: 'hide', base: 9 }, { n: 5, action: 'review' }, { n: 6, action: 'review', content: text('waiting, clean') }]);
  assert.deepEqual(await counts(`SELECT * FROM content.question_cleanup_apply('b1')`), { clean: 1, review: 3, hide: 1, 'hide (skipped: changed since the plan)': 1,
    'taken away from learners': 2, 'sent to learners with cleaned text': 1 });
  await pump();

  const now = await all();
  assert.deepEqual(now.map((r) => r.status), ['approved', 'in_review', 'retired', 'approved', 'in_review', 'in_review']);
  assert.deepEqual(now.map((r) => r.approved_version), [2, null, null, 1, null, null]);
  assert.equal(now[0].options, 'o1|o2|o3|cleaned');
  assert.equal(now[5].stem, 'waiting, clean');
  assert.deepEqual(await served(1), { version: 2, stem: 'clean now' });
  assert.deepEqual([await served(2), await served(3)], [null, null]);
  assert.equal((await served(4)).version, 1);
  const { snapshot } = await one(`SELECT snapshot FROM content.question_revisions WHERE question_id = $1 AND version = 1`, [uid(1)]);
  assert.deepEqual([snapshot.stem, snapshot.options[3].body], ['to clean', 'o4'], 'the old version is saved');
  assert.equal((await one(`SELECT note FROM content.question_reviews WHERE question_id = $1`, [uid(2)])).note, 'a note');
  await assert.rejects(lite.query(`SELECT * FROM content.question_cleanup_apply('b1')`), /already applied/);

  // someone fixes question 2 before the undo: their work stays
  await lite.query(`UPDATE content.questions SET stem = 'fixed by hand', version = version + 1 WHERE id = $1`, [uid(2)]);
  assert.deepEqual(await counts(`SELECT * FROM content.question_cleanup_undo('b1')`), { 'put back': 4, 'returned to learners': 2, 'left alone (changed since the clean-up)': 1 });
  await pump();
  const after = await all();
  const same = ({ version, approved_version, ...r }: any) => ({ ...r, isLive: approved_version !== null });
  for (const i of [0, 2, 3, 4, 5]) assert.deepEqual(same(after[i]), same(before[i]), `question ${i + 1} is back as it was`);
  assert.equal(after[1].stem, 'fixed by hand');
  assert.deepEqual(await served(1), { version: 3, stem: 'to clean' });
  assert.deepEqual(await served(3), { version: 3, stem: 'to hide' }, 'a hidden question returns although its old version was withdrawn');
  assert.equal((await one(`SELECT count(*)::int n FROM content.questions`)).n, total, 'nothing is deleted');
});
