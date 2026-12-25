// Questions are shown in English everywhere, the Bangla original comes back with the "বাংলা" button, and the whole batch can be undone.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb } from '../packages/platform/src/db.ts';
import { memoryKv } from '../packages/platform/src/kv.ts';
import { memoryBus } from '../packages/platform/src/events.ts';
import { toPrincipal } from '../packages/platform/src/http.ts';
import { createAssessment } from '../services/assessment/src/app.ts';
import { textKey } from '../services/ai/src/translate.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const BN = { stem: 'গতিবেগ $v$ দ্বিগুণ হলে গতিশক্তি কত গুণ হবে?', options: ['২ গুণ', '৪ গুণ'] };
const EN = { stem: 'If the velocity $v$ is doubled, by how many times does the kinetic energy grow?', options: ['2 times', '4 times'] };
const line = (n: number, q = EN) => ({ id: uid(n), ...q, key: textKey(q) });
let lite: PGlite;
let db: ReturnType<typeof pgliteDb>;
let learner: string;
const verify = async (t: string) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
/** A new service each time: a running one keeps questions in memory, which is why the load restarts it. */
const start = async () => {
  const app = createAssessment({ db, kv: memoryKv(), bus: memoryBus(), verify }).app;
  const r = await app.inject({ method: 'POST', url: '/api/v2/practice/sessions', payload: { mode: 'topic', topicId: 1, size: 5 }, headers: { authorization: `Bearer ${learner}` } });
  return JSON.parse(r.body).items.map((i: any) => [i.stem, i.options.map((o: any) => o.body)]);
};
async function load(lines: object[], sql: string) {
  await lite.exec(`DROP TABLE IF EXISTS load_in; CREATE TEMP TABLE load_in (line jsonb)`);
  for (const l of lines) await lite.query(`INSERT INTO load_in VALUES ($1)`, [JSON.stringify(l)]);
  return Object.fromEntries((await lite.query<any>(sql)).rows.map((r) => [r.what, r.n === null ? null : Number(r.n)]));
}

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  const options = JSON.stringify(BN.options.map((body, i) => ({ pos: i + 1, body })));
  await lite.query(`INSERT INTO assessment.question_versions (question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, is_current, trust) VALUES ($1, 1, 1, 'physics', 'easy', $2, $3, 2, true, 2)`, [uid(1), BN.stem, options]);
  await lite.query(`INSERT INTO battle.question_versions (question_id, version, subject_code, difficulty, stem, options, correct_option, is_current) VALUES ($1, 1, 'physics', 'easy', $2, $3, 2, true)`, [uid(1), BN.stem, options]);
  db = pgliteDb(lite, 'assessment');
  learner = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(randomUUID()).setAudience('authenticated').setExpirationTime('2h').sign(secret);
});

test('the key of a text does not depend on the marks and spaces around its formulas', () => {
  assert.equal(textKey(EN), textKey({ stem: 'If the velocity \\(v\\) is doubled,  by how many times does the kinetic energy grow?', options: ['2 times', ' 4 times'] }));
  assert.notEqual(textKey(EN), textKey({ ...EN, options: ['2 times', '5 times'] }));
});

test('practice and battles show the English text, with the same right answer', async () => {
  assert.deepEqual(await start(), [[BN.stem, BN.options]]);
  await assert.rejects(load([line(1)], `SELECT * FROM assessment.english_load_apply('e1', '1/0')`), /run a new trial/);
  const r = await load([line(1), line(2), line(3)], `SELECT * FROM assessment.english_load_apply('e1', '3/1')`);
  assert.deepEqual([r['now in English, physics'], r['left out']], [1, 2]);
  assert.deepEqual(await start(), [[EN.stem, EN.options]]);
  const { rows: [b] } = await lite.query<any>(`SELECT stem, options, correct_option FROM battle.question_versions`);
  assert.deepEqual([b.stem, b.options[1].body, b.correct_option], [EN.stem, '4 times', 2]);
  const { rows: [o] } = await lite.query<any>(`SELECT stem, options FROM ai.original_texts WHERE key = $1`, [textKey(EN)]);
  assert.deepEqual([o.stem, o.options], [BN.stem, BN.options]);
});

test('a question with another number of options is left alone, and one in English already is not touched twice', async () => {
  const r = await load([line(1), { ...line(1), options: ['2 times'] }], `SELECT * FROM assessment.english_load_apply('e2', '2/0')`);
  assert.equal(r['left out'], 2);
  await assert.rejects(load([line(1)], `SELECT * FROM assessment.english_load_apply('e1')`), /already used/);
});

test('explanations are shown in English, and undo brings the original back', async () => {
  const why = async () => (await lite.query<any>(`SELECT explanation FROM assessment.question_versions`)).rows[0].explanation;
  await lite.exec(`UPDATE assessment.question_versions SET explanation = 'গতিশক্তি $v^2$ এর সমানুপাতিক।'`);
  const lines = [{ id: uid(1), explanation: 'The kinetic energy is proportional to $v^2$.' }, { id: uid(9), explanation: 'Not here.' }, { id: uid(1), explanation: ' ' }];
  await assert.rejects(load(lines, `SELECT * FROM assessment.explanation_load_apply('x1', '3/3')`), /run a new trial/);
  const r = await load(lines, `SELECT * FROM assessment.explanation_load_apply('x1', '3/1')`);
  assert.deepEqual([r['explained in English, physics'], r['left out'], await why()], [1, 2, 'The kinetic energy is proportional to $v^2$.']);
  await load([], `SELECT * FROM assessment.explanation_load_undo('x1')`);
  assert.equal(await why(), 'গতিশক্তি $v^2$ এর সমানুপাতিক।');
});

test('an English text is corrected, keeps its original, and the correction can be undone', async () => {
  const better = { ...EN, options: ['twice', 'four times'] };
  const fix = (want: string, lines: object[] = [line(1, better), line(2, better), line(1, { ...better, options: ['twice'] })]) => load(lines, `SELECT * FROM assessment.english_fix_apply('f1', '${want}')`);
  await assert.rejects(fix('3/3'), /run a new trial/);
  const r = await fix('3/1'); assert.deepEqual([r['corrected, physics'], r['left out']], [1, 2]);
  assert.deepEqual(await start(), [[EN.stem, better.options]]);
  assert.equal((await lite.query<any>(`SELECT options FROM battle.question_versions`)).rows[0].options[1].body, 'four times');
  const { rows: [o] } = await lite.query<any>(`SELECT stem, options FROM ai.original_texts WHERE key = $1`, [textKey(better)]); assert.deepEqual([o.stem, o.options], [BN.stem, BN.options]);
  await assert.rejects(fix('3/1'), /already used/);
  await load([], `SELECT * FROM assessment.english_fix_undo('f1')`); assert.deepEqual(await start(), [[EN.stem, EN.options]]);
});

test('undo brings every question back in its own language', async () => {
  const r = await load([], `SELECT * FROM assessment.english_load_undo('e1')`);
  assert.equal(r['back in their own language'], 1);
  assert.deepEqual(await start(), [[BN.stem, BN.options]]);
  assert.equal((await lite.query(`SELECT 1 FROM ai.original_texts`)).rows.length, 0);
});
