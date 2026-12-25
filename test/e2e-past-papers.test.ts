// Whole past papers: they come in as closed exams, open as one paper or one subject of it, bring their reading text, and can be undone.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb } from '../packages/platform/src/db.ts';
import { memoryKv } from '../packages/platform/src/kv.ts';
import { memoryBus } from '../packages/platform/src/events.ts';
import { toPrincipal } from '../packages/platform/src/http.ts';
import { createAssessment } from '../services/assessment/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!'); const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let lite: PGlite; let app: any; let learner: string;
const rows = async (sql: string, p: unknown[] = []) => (await lite.query<any>(sql, p)).rows;
const report = async (sql: string) => Object.fromEntries((await rows(sql)).map((r) => [r.what, r.n === null ? null : Number(r.n)]));
async function call(method: string, url: string, body?: unknown) {
  const r = await app.inject({ method, url, payload: body as any, headers: { authorization: `Bearer ${learner}` } }); return { status: r.statusCode, body: JSON.parse(r.body) };
}
const q = (n: number, stem: string, over: object = {}) => ({ q: { id: uid(n), hash: createHash('sha256').update(stem).digest('hex'), subject: 'english', chapter: 'e', topic: 'e1', sure: true, stem,
  explanation: null, options: ['a', 'b', 'c'], correct: 2, trust: 2, from: 'printed key', text: null, sources: [{ i: 'EWU', y: 2018, r: 'EWU admission test Fall 2018' }], ...over } });
const paper = (sections: object[], over: object = {}) => ({ paper: { id: uid(900), slug: 'pp-ewu-fall-2018', title: 'EWU admission test, Fall 2018', category: 'uni_exam', inst: 'EWU', at: '2018-09-15T04:00:00Z', minutes: 60, sections, ...over } });
const TEXT = { text: { id: uid(800), title: 'Bees', body: 'Bees make honey in summer.' } };
const SET = () => [TEXT, q(1, 'He is good ___ chess.'), q(2, 'What do they make?', { text: uid(800) }), q(3, 'F = ?', { subject: 'physics', chapter: 'p', topic: 'gone' }),
  paper([{ title: 'English', items: [uid(1), uid(2)] }, { title: 'Physics', items: [uid(3)] }])];
async function load(lines: object[], sql: string) {
  await lite.exec(`DROP TABLE IF EXISTS load_in; CREATE TEMP TABLE load_in (line jsonb)`);
  for (const l of lines) await lite.query(`INSERT INTO load_in VALUES ($1)`, [JSON.stringify(l)]);
  return lite.transaction(async (t) => { const r = (await t.query<any>(sql)).rows; await t.exec('SET CONSTRAINTS ALL IMMEDIATE'); return Object.fromEntries(r.map((x) => [x.what, x.n === null ? null : Number(x.n)])); });
}
const past = async () => (await call('GET', '/api/v2/exams/feed?view=past&institutionCode=EWU')).body.exams;

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } }); const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('english', 'English'), ('physics', 'Physics');
    INSERT INTO content.chapters (subject_id, code, name) SELECT id, left(code, 1), name FROM content.subjects;
    INSERT INTO content.topics (chapter_id, code, name) SELECT id, code || '1', name FROM content.chapters;
    INSERT INTO content.exam_categories VALUES ('uni_exam', 'Past papers', 'home_hero', true, 3, 0) ON CONFLICT DO NOTHING;`);
  const verify = async (t: string) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
  app = createAssessment({ db: pgliteDb(lite, 'assessment'), kv: memoryKv(), bus: memoryBus(), verify }).app;
  learner = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(randomUUID()).setAudience('authenticated').setExpirationTime('2h').sign(secret);
});

test('a set that is not complete, a paper that is not over and other counts than the trial stop the load', async () => {
  const go = (lines: object[], want = 'NULL') => load(lines, `SELECT * FROM content.papers_load_apply('t', true, ${want})`);
  await assert.rejects(go([q(1, 'Hm'), paper([{ title: 'E', items: [uid(9)] }])]), /no questions/);
  await assert.rejects(go([q(1, 'Hm', { correct: 7 })]), /not complete/);
  await assert.rejects(go([q(1, 'Hm', { text: uid(5) })]), /not complete/);
  await assert.rejects(go([q(1, 'Hm', { subject: 'magic' })]), /not here/);
  await assert.rejects(go([q(1, 'Hm'), paper([{ title: 'E', items: [uid(1)] }], { at: '2090-01-01T00:00:00Z' })]), /must be over/);
  await assert.rejects(go(SET(), `'9/9/9'`), /run a new trial/);
  assert.equal((await rows(`SELECT 1 FROM content.questions`)).length, 0);
});

test('a paper opens whole or by subject, in its order, with its reading text, and each is picked up again by itself', async () => {
  const r = await load(SET(), `SELECT * FROM content.papers_load_apply('b1', true, '1/3/0')`);
  assert.deepEqual([r['papers, EWU, uni_exam'], r['questions added']], [1, 3]);
  const [e] = await past(); assert.deepEqual([e.title, e.questionCount, e.state, e.subjects], ['EWU admission test, Fall 2018', 3, 'closed', [{ subjectCode: 'english', count: 2 }, { subjectCode: 'physics', count: 1 }]]);
  const start = (subjectCode?: string) => call('POST', '/api/v2/practice/sessions', { mode: 'paper', examId: 'pp-ewu-fall-2018', subjectCode });
  const whole = await start(); assert.deepEqual([whole.status, whole.body.items.map((i: any) => i.stem)], [201, ['He is good ___ chess.', 'What do they make?', 'F = ?']]);
  assert.match(whole.body.items[1].passage, /Bees make honey/);
  const one = await start('english'); assert.deepEqual(one.body.items.map((i: any) => i.stem), ['He is good ___ chess.', 'What do they make?']);
  const a = await call('PUT', `/api/v2/practice/sessions/${one.body.sessionId}/items/1`, { chosen: 2, ms: 500 }); assert.equal(a.body.correct, true, JSON.stringify(a.body));
  assert.equal((await start('english')).body.sessionId, one.body.sessionId, 'picked up again');
  assert.equal((await start('physics')).body.items.length, 1); assert.notEqual((await start()).body.sessionId, one.body.sessionId);
  assert.equal((await start('biology')).body.error, 'no_questions');
  assert.equal((await rows(`SELECT 1 FROM battle.question_versions`)).length, 2, 'a question about a text is not for battles');
  assert.deepEqual(await rows(`SELECT topic_sure FROM assessment.question_versions WHERE question_id = $1`, [uid(3)]), [{ topic_sure: false }], 'an unknown topic is only the first of its chapter');
});

test('a paper shows its printed sections and what is missing, and a section can be practised by itself', async () => {
  const printed = (n: number) => paper([{ title: 'Verbal', printed: n, items: [uid(1)] }, { title: 'Quantitative', printed: 4, items: [uid(2), uid(3)] }], { note: 'The essay is not in our copy.' });
  assert.deepEqual((await past()).map((e: any) => [e.sections, e.note]), [[[], null]], 'a paper without them keeps its subjects');
  await load([...SET().slice(0, 4), printed(5)], `SELECT * FROM content.papers_load_apply('b1s', true, '1/3/0')`);
  await assert.rejects(load([printed(0)], `SELECT * FROM content.papers_load_sections()`), /more questions than were printed/);
  assert.deepEqual(await load([printed(5)], `SELECT * FROM content.papers_load_sections()`), { 'sections shown': 2, 'questions printed in them': 9 });
  const [e] = await past(); assert.equal(e.note, 'The essay is not in our copy.');
  assert.deepEqual(e.sections, [{ section: 1, title: 'Verbal', printed: 5, count: 1 }, { section: 2, title: 'Quantitative', printed: 4, count: 2 }]);
  const start = (section?: number) => call('POST', '/api/v2/practice/sessions', { mode: 'paper', examId: 'pp-ewu-fall-2018', section });
  const two = await start(2); assert.deepEqual([two.status, two.body.items.map((i: any) => i.stem)], [201, ['What do they make?', 'F = ?']]);
  await call('PUT', `/api/v2/practice/sessions/${two.body.sessionId}/items/1`, { chosen: 2, ms: 500 });
  assert.equal((await start(2)).body.sessionId, two.body.sessionId, 'picked up again'); assert.notEqual((await start(1)).body.sessionId, two.body.sessionId);
  assert.equal((await start(3)).status, 404); assert.equal((await start()).body.items.length, 3);
});

test('a better version of the paper replaces it, keeps the questions that are the same, and hides exams that have none left', async () => {
  await assert.rejects(load(SET(), `SELECT * FROM content.papers_load_apply('b1', true)`), /already used/);
  await lite.exec(`UPDATE content.questions SET status = 'retired', approved_version = NULL WHERE id = '${uid(3)}'; UPDATE assessment.question_versions SET is_current = false WHERE question_id = '${uid(3)}'`);
  const old = paper([{ title: 'P', items: [uid(3)] }], { id: uid(901), slug: 'pp-old', title: 'Old' });
  await load([q(3, 'F = ?', { subject: 'physics', chapter: 'p' }), old], `SELECT * FROM content.papers_load_apply('b2', false)`);
  await lite.exec(`UPDATE content.questions SET status = 'retired', approved_version = NULL WHERE id = '${uid(3)}'; UPDATE assessment.question_versions SET is_current = false WHERE question_id = '${uid(3)}'`);
  const r = await load([q(1, 'He is good ___ chess.'), q(4, 'New one'), paper([{ title: 'English', items: [uid(1), uid(4)] }])], `SELECT * FROM content.papers_load_apply('b3', true, '1/2/1')`);
  assert.deepEqual([r['questions that were here already'], r['questions added']], [1, 1]);
  assert.deepEqual((await past()).map((e: any) => [e.title, e.questionCount]), [['EWU admission test, Fall 2018', 2]]);
  assert.deepEqual((await call('POST', '/api/v2/practice/sessions', { mode: 'paper', examId: uid(900) })).body.items.length, 2);
});

test('undo takes the papers off, hides their questions and shows what was hidden', async () => {
  const r = await report(`SELECT * FROM content.papers_load_undo('b3')`);
  assert.deepEqual([r['papers taken off'], r['papers shown again'], r['hidden again']], [1, 1, 1]);
  assert.deepEqual((await past()).map((e: any) => e.title), ['Old']);
  assert.deepEqual(await rows(`SELECT status FROM content.questions WHERE id = ANY($1::uuid[]) ORDER BY id`, [[uid(1), uid(4)]]), [{ status: 'approved' }, { status: 'retired' }]);
});
