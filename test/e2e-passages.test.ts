// "Fill in blank 7" says nothing without its text. 640 past-paper questions came to learners that way.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb, type Db } from '../packages/platform/src/db.ts';
import { memoryKv } from '../packages/platform/src/kv.ts';
import { emit, memoryBus, relayOnce } from '../packages/platform/src/events.ts';
import { toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { createAssessment } from '../services/assessment/src/app.ts';
import { createBattle } from '../services/battle/src/app.ts';
import { createContent } from '../services/content/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!'); const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (role?: string) => new SignJWT({ app_metadata: role ? { prep404_staff_role: role } : {} }).setProtectedHeader({ alg: 'HS256' }).setSubject(randomUUID()).setAudience('authenticated').setExpirationTime('9h').sign(secret);
let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus(); let content: any, assessment: any; let me = '', passage = ''; const about = randomUUID(), alone = randomUUID(), lost = randomUUID();
const call = async (app: any, method: string, url: string, tok: string, body?: unknown) => { const r = await app.inject({ method, url, payload: body, headers: { authorization: `Bearer ${tok}` } }); return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null }; };
const pump = async () => { for (let i = 0; i < 6; i++) { let n = 0; for (const s of ['content', 'assessment', 'battle']) n += await relayOnce(dbs[s]!, bus); n += await bus.drain(); if (!n) return; } };
const textOf = (items: any[]) => new Map(items.map((i) => [i.questionId ?? i.id, i.passage]));
before(async () => {
  lite = new PGlite({ extensions: { btree_gist } }); const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of ['content', 'assessment', 'battle']) dbs[s] = pgliteDb(lite, s); const deps = { bus, verify, kv: memoryKv() };
  content = createContent({ db: dbs.content!, ...deps } as any); assessment = createAssessment({ db: dbs.assessment!, ...deps }); createBattle({ db: dbs.battle!, ...deps } as any); me = await token();
  passage = (await call(content.app, 'POST', '/api/v2/management/passages', await token('content_lead'), { kind: 'cloze', title: 'The river', body: 'The river ___(7)___ every year.', wordBox: ['floods', 'sings'] })).body.id;
  for (const [id, p] of [[about, passage], [alone, null], [lost, randomUUID()]]) await emit(dbs.content!, 'question.approved', id!, { questionId: id, version: 1, topicId: 1, subjectCode: 'english', difficulty: 'medium', passageId: p, stem: `Q ${id}`, options: [{ pos: 1, body: 'a' }, { pos: 2, body: 'b' }], correctOption: 1, explanation: null, hints: [], trust: 2 });
  await pump();
});
test('practice, resuming, browsing and review cards bring the text along', async () => {
  const s = (await call(assessment.app, 'POST', '/api/v2/practice/sessions', me, { mode: 'topic', topicId: 1, size: 3 })).body; const want = 'The river\n\nThe river ___(7)___ every year.\n\nWords: floods, sings';
  const t = textOf(s.items); assert.equal(t.get(about), want); assert.equal(t.get(alone), undefined); assert.equal(t.get(lost), undefined, 'a text that is missing is left out');
  assert.equal(textOf((await call(assessment.app, 'GET', `/api/v2/practice/sessions/${s.sessionId}`, me)).body.items).get(about), want);
  assert.equal(textOf((await call(assessment.app, 'GET', '/api/v2/questions?topicId=1', me)).body.items).get(about), want);
  await call(assessment.app, 'POST', `/api/v2/practice/sessions/${s.sessionId}/submit`, me, { answers: [1, 1, 1], answerMs: [9000, 9000, 9000] });
  assert.equal(textOf((await call(assessment.app, 'GET', `/api/v2/questions/review-cards?ids=${about},${alone}`, me)).body.cards).get(about), want);
});
test('duels leave out questions that need a text', async () => {
  assert.deepEqual((await lite.query<any>(`SELECT question_id FROM battle.question_versions WHERE is_current`)).rows.map((r) => r.question_id), [alone]);
});
test('the texts of the old papers are linked to their questions, and to nothing else', async () => {
  const sql = readFileSync(new URL('../db/migrations/0047_reading_texts.sql', import.meta.url), 'utf8'); const db = new PGlite({ extensions: { btree_gist } }); const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) if (f < '0047') await db.exec(readFileSync(new URL(f, dir), 'utf8'));
  const [first, second] = [...sql.matchAll(/unnest\('\{([^}]+)\}'/g)].map((m) => m[1]!.split(',')); const other = randomUUID();
  for (const id of [first![0], second![0], other]) for (const s of ['assessment', 'battle']) await db.query(s === 'assessment'
    ? `INSERT INTO assessment.question_versions (question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, is_current, trust, topic_sure) VALUES ($1, 1, 1, 'english', 'medium', 'Q', '[]', 1, true, 1, true)`
    : `INSERT INTO battle.question_versions (question_id, version, subject_code, difficulty, stem, options, correct_option, is_current, trust) VALUES ($1, 1, 'english', 'medium', 'Q', '[]', 1, true, 1)`, [id]);
  await db.exec(sql); const { rows } = await db.query<any>(`SELECT v.question_id, p.body, v.stem FROM assessment.question_versions v LEFT JOIN assessment.passages p ON p.id = v.passage_id`);
  const got = new Map(rows.map((r) => [r.question_id, r])); assert.ok(got.get(first![0]).body.length > 1000); assert.notEqual(got.get(first![0]).body, got.get(second![0]).body); assert.equal(got.get(other).body, null); assert.ok(rows.every((r) => r.stem === 'Q'));
  assert.equal((await db.query<any>(`SELECT count(*)::int n FROM assessment.passages`)).rows[0].n, 2, 'texts without a question here are not loaded');
  assert.deepEqual((await db.query<any>(`SELECT question_id FROM battle.question_versions WHERE is_current`)).rows.map((r) => r.question_id), [other]);
});
