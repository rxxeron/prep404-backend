// 23 Dec, live: 77 closed exams were listed for practice, and every one of them failed to open. A closed paper is now a
// practice session of its own.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb, type Db } from '../packages/platform/src/db.ts';
import { memoryKv } from '../packages/platform/src/kv.ts';
import { memoryBus, relayOnce } from '../packages/platform/src/events.ts';
import { toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { createContent } from '../services/content/src/app.ts';
import { createAssessment } from '../services/assessment/src/app.ts';
import { createProgress } from '../services/progress/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const DAY = 86_400_000; let clock = 0; const now = () => new Date(Date.now() + clock);
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('2h').sign(secret);
async function call(app: any, method: string, url: string, auth: string, body?: unknown, extra: Record<string, string> = {}) {
  const r = await app.inject({ method, url, payload: body as any, headers: { authorization: `Bearer ${auth}`, ...extra } });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}
let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus(); const SVC = ['content', 'assessment', 'progress'];
let content: any, assessment: any; let lead: string; const ids: string[] = []; let paper: string, drawn: string, open: string;
async function pump() { for (let i = 0; i < 6; i++) { let n = 0; for (const s of SVC) n += await relayOnce(dbs[s], bus); n += await bus.drain(); if (!n) return; } }
const practise = (t: string, examId: string, key?: string) => call(assessment.app, 'POST', '/api/v2/practice/sessions', t, { mode: 'paper', examId }, key ? { 'idempotency-key': key } : {});
/** Runs with the clock moved past the end of every exam but the open one. */
async function later<T>(fn: () => Promise<T>, by = 2 * 3_600_000) { clock = by; try { return await fn(); } finally { clock = 0; } }

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of SVC) dbs[s] = pgliteDb(lite, s);
  content = createContent({ db: dbs.content, verify }); assessment = createAssessment({ db: dbs.assessment, kv: memoryKv(), bus, verify, now }); createProgress({ db: dbs.progress, bus, verify });
  lead = await token(randomUUID(), 'content_lead');
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('physics', 'Physics'); INSERT INTO content.chapters (subject_id, code, name) VALUES (1, 'p', 'P'); INSERT INTO content.topics (chapter_id, code, name) VALUES (1, 'p1', 'P1');
    INSERT INTO content.exam_categories VALUES ('daily_live', 'Daily', 'home_hero', true, 3, 0), ('uni_exam', 'Past papers', 'home_hero', true, 3, 0), ('model_test', 'Model tests', 'home_hero', true, 3, 0);`);
  for (let i = 0; i < 70; i++) {
    const q = await call(content.app, 'POST', '/api/v2/management/questions', lead, { stem: `Q-${i}`, topicId: 1, explanation: `why ${i}`, options: [1, 2, 3, 4].map((o) => ({ body: `${i}/${o}`, isCorrect: o === 3 })) });
    ids.push(q.body.id); await call(content.app, 'POST', `/api/v2/management/questions/${q.body.id}/review`, await token(randomUUID(), 'content_lead'), { decision: 'approve', version: 1 });
  }
  const exam = async (body: object, hours: number) => {
    const e = await call(content.app, 'POST', '/api/v2/management/exams', lead, { title: 'T', durationSec: 600, opensAt: new Date(Date.now() - 60_000).toISOString(), closesAt: new Date(Date.now() + hours * 3_600_000).toISOString(), ...body });
    const p = await call(content.app, 'POST', `/api/v2/management/exams/${e.body.id}/publish`, lead); assert.ok(p.status < 300, JSON.stringify(p.body)); return e.body.id as string;
  };
  paper = await exam({ slug: 'bracu-spring-2024', categorySlug: 'uni_exam', questionIds: ids.slice(0, 60) }, 1);
  await call(content.app, 'PUT', '/api/v2/management/blueprints/daily', lead, { name: 'Daily', sections: [{ subjectCode: 'physics', count: 4 }] });
  drawn = await exam({ slug: 'daily-sprint', categorySlug: 'daily_live', blueprintCode: 'daily' }, 1);
  open = await exam({ slug: 'open-model-test', categorySlug: 'model_test', questionIds: [ids[5], ids[69]] }, 30 * 24);
  await pump();
});

test('a closed paper opens as one session, longer than a drill, in its own order; a question in an open exam is left out', async () => {
  const t = await token(randomUUID());
  assert.deepEqual([(await practise(t, paper)).status, (await practise(t, paper)).body.error], [409, 'exam_still_open']);
  await later(async () => {
    const s = await practise(t, 'bracu-spring-2024', 'one-key-only'); assert.equal(s.status, 201, JSON.stringify(s.body));
    assert.deepEqual(s.body.items.map((i: any) => i.stem), ids.slice(0, 60).map((_, i) => `Q-${i}`).filter((q) => q !== 'Q-5'));
    assert.equal((await practise(t, 'bracu-spring-2024', 'one-key-only')).body.sessionId, s.body.sessionId, 'the same key opens the same session');
    const last = await call(assessment.app, 'PUT', `/api/v2/practice/sessions/${s.body.sessionId}/items/59`, t, { chosen: 3, ms: 900 });
    assert.deepEqual([last.status, last.body.correct, last.body.explanation], [200, true, 'why 59'], JSON.stringify(last.body));
    const done = await call(assessment.app, 'POST', `/api/v2/practice/sessions/${s.body.sessionId}/submit`, t, { answers: Array(59).fill(0), answerMs: Array(59).fill(0) });
    assert.deepEqual([done.status, done.body.correct, done.body.skipped], [200, 1, 58]);
  });
  await pump();
  assert.equal((await lite.query<any>(`SELECT count(*)::int n FROM progress.xp_ledger`)).rows[0].n > 0, true, 'it counts as practice');
});

test('a paper left half way is picked up where it was left; once handed in, or by somebody else, it starts anew', async () => {
  const [t, other] = [await token(randomUUID()), await token(randomUUID())];
  const put = (id: string, position: number) => call(assessment.app, 'PUT', `/api/v2/practice/sessions/${id}/items/${position}`, t, { chosen: 3, ms: 900 });
  await later(async () => {
    const unused = await practise(t, paper); const s = await practise(t, paper);
    assert.notEqual(unused.body.sessionId, s.body.sessionId, 'nothing was answered yet, so there is nothing to keep');
    await put(s.body.sessionId, 1); await put(s.body.sessionId, 2);
    const again = await practise(t, 'bracu-spring-2024');
    assert.deepEqual([again.status, again.body.sessionId, again.body.answered.map((a: any) => [a.position, a.correct])], [200, s.body.sessionId, [[1, true], [2, true]]]);
    assert.notEqual((await practise(other, paper)).body.sessionId, s.body.sessionId);
    await call(assessment.app, 'POST', `/api/v2/practice/sessions/${s.body.sessionId}/submit`, t, { answers: Array(59).fill(0), answerMs: Array(59).fill(0) });
    assert.deepEqual([(await practise(t, paper)).status, (await practise(t, paper)).body.answered], [201, undefined]);
  });
});

test('a corrected question is practised in its corrected form, and a withdrawn one not at all', async () => {
  const t = await token(randomUUID());
  await lite.query(`INSERT INTO assessment.question_versions (question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, is_current)
    SELECT question_id, 2, topic_id, subject_code, difficulty, 'Q-0 corrected', options, 2, false FROM assessment.question_versions WHERE question_id = $1`, [ids[0]]);
  await lite.query(`UPDATE assessment.question_versions SET is_current = (version = 2) WHERE question_id = $1`, [ids[0]]);
  await lite.query(`UPDATE assessment.question_versions SET is_current = false WHERE question_id = $1`, [ids[1]]);
  const stems = (await later(() => practise(t, paper))).body.items.map((i: any) => i.stem);
  assert.deepEqual([stems[0], stems[1], stems.includes('Q-1')], ['Q-0 corrected', 'Q-2', false]);
});

test('an exam that drew a paper per learner gives back your own, and draws one if you missed it', async () => {
  const [took, missed] = [await token(randomUUID()), await token(randomUUID())];
  const a = await call(assessment.app, 'POST', `/api/v2/exams/${drawn}/attempts`, took); assert.equal(a.status, 201);
  await later(async () => {
    assert.deepEqual((await practise(took, drawn)).body.items.map((i: any) => i.questionId), a.body.items.map((i: any) => i.questionId));
    const m = await practise(missed, drawn); assert.deepEqual([m.status, m.body.items.length], [201, 4]);
  });
});

test('an exam that is cancelled or unknown cannot be practised', async () => {
  const t = await token(randomUUID());
  await call(content.app, 'POST', `/api/v2/management/exams/${open}/cancel`, lead, { reason: 'wrong paper' }); await pump();
  assert.deepEqual([(await practise(t, open)).status, (await practise(t, 'no-such-exam')).status], [404, 404]);
});

test('papers stay in the list of past exams for good; daily exams leave it after a month', async () => {
  const t = await token(randomUUID());
  const list = async (by: number) => (await later(() => call(assessment.app, 'GET', '/api/v2/exams/feed?view=past', t), by)).body.exams.map((e: any) => e.slug).sort();
  assert.deepEqual(await list(DAY), ['bracu-spring-2024', 'daily-sprint']);
  assert.deepEqual(await list(200 * DAY), ['bracu-spring-2024']);
});
