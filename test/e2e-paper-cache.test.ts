// Exam start under load: one call returns the whole paper, and the database sees only the attempt's own small writes.
// Questions come from the paper cache (memory → Redis → Postgres, filled once per key however many arrive together).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb, type Db, type Queryable } from '../packages/platform/src/db.ts';
import { memoryKv } from '../packages/platform/src/kv.ts';
import { memoryBus, relayOnce } from '../packages/platform/src/events.ts';
import { toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { createContent } from '../services/content/src/app.ts';
import { createAssessment } from '../services/assessment/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);

/** Records every statement the assessment service sends, so a test can say exactly what a start costs. */
function counting(db: Db) {
  const log: string[] = []; const texts = { rows: 0 };                       // rows that carried a question's text
  const wrap = (q: Queryable): Queryable => ({ query: async (s: string, p?: unknown[]) => {
    log.push(s); const r = await q.query<any>(s, p); texts.rows += r.rows.filter((x: any) => x?.stem !== undefined).length; return r as any; } });
  return { log, texts, db: { ...wrap(db), tx: (fn) => db.tx((q) => fn(wrap(q))), close: () => db.close() } as Db };
}
const readsPool = (s: string) => /b\.is_current AND b\.subject_code/.test(s);
const readsQuestions = (s: string) => /\b(question_versions|exam_items)\b/.test(s) && /^\s*SELECT/i.test(s);

let lite: PGlite; const bus = memoryBus(); const kv = memoryKv();
let content: any, assessment: any, counted: ReturnType<typeof counting>, cDb: Db, aDb: Db;
let lead: string; let fixed: string, dyn: string;
async function pump() { for (let i = 0; i < 6; i++) { const n = (await relayOnce(cDb, bus)) + (await relayOnce(aDb, bus)) + (await bus.drain()); if (!n) return; } }
async function call(app: any, method: string, url: string, auth?: string, body?: unknown) {
  const r = await app.inject({ method, url, payload: body as any, headers: auth ? { authorization: `Bearer ${auth}` } : {} });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}
const learners = (n: number) => Promise.all(Array.from({ length: n }, () => token(randomUUID())));
const window = () => ({ opensAt: new Date(Date.now() - 60_000).toISOString(), closesAt: new Date(Date.now() + 3_600_000).toISOString() });

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  cDb = pgliteDb(lite, 'content'); aDb = pgliteDb(lite, 'assessment'); counted = counting(aDb);
  content = createContent({ db: cDb, verify });
  assessment = createAssessment({ db: counted.db, kv, bus, verify });
  lead = await token(randomUUID(), 'content_lead');
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('physics', 'Physics');
    INSERT INTO content.chapters (subject_id, code, name) VALUES (1, 'p', 'P');
    INSERT INTO content.topics (chapter_id, code, name) VALUES (1, 'p1', 'P1');
    INSERT INTO content.exam_categories VALUES ('daily_live', 'Daily Live', 'home_hero', true, 1, 0), ('mock_a', 'Mock A', 'home_hero', true, 2, 0);`);
  const ids: string[] = [];
  for (let i = 0; i < 40; i++) {
    const q = await call(content.app, 'POST', '/api/v2/management/questions', lead,
      { stem: `Q-${i}`, topicId: 1, explanation: 'why', options: [1, 2, 3, 4].map((o) => ({ body: `Q-${i}/${o}`, isCorrect: o === 3 })) });
    ids.push(q.body.id); await call(content.app, 'POST', `/api/v2/management/questions/${q.body.id}/review`, await token(randomUUID(), 'content_lead'), { decision: 'approve', version: 1 });
  }
  fixed = (await call(content.app, 'POST', '/api/v2/management/exams', lead, { slug: 'daily', title: 'Daily', categorySlug: 'daily_live', ...window(), durationSec: 600, questionIds: ids.slice(0, 20) })).body.id;
  await call(content.app, 'POST', `/api/v2/management/exams/${fixed}/publish`, lead);
  await call(content.app, 'PUT', '/api/v2/management/blueprints/mock', lead, { name: 'Mock', sections: [{ subjectCode: 'physics', count: 10 }] });
  dyn = (await call(content.app, 'POST', '/api/v2/management/exams', lead, { slug: 'mock', title: 'Mock', categorySlug: 'mock_a', ...window(), durationSec: 600, blueprintCode: 'mock' })).body.id;
  await call(content.app, 'POST', `/api/v2/management/exams/${dyn}/publish`, lead);
  await pump();
});

test('300 learners start a fixed exam at once: whole paper in one call, no question reads, one settings read', async () => {
  const toks = await learners(300); counted.log.length = 0;
  const res = await Promise.all(toks.map((t) => call(assessment.app, 'POST', `/api/v2/exams/${fixed}/attempts`, t)));
  assert.ok(res.every((r) => r.status === 201 && r.body.items.length === 20), 'every learner got all 20 questions');
  assert.ok(!JSON.stringify(res[0].body).includes('why') && !JSON.stringify(res[0].body).includes('correct'), 'no key or explanation');
  assert.equal(counted.log.filter(readsQuestions).length, 0, 'no question read during the burst');
  assert.ok(counted.log.filter((s) => /FROM exam_projection/.test(s) && !/SELECT status FROM exam_projection/.test(s)).length <= 1, 'exam settings read once (single-flight)');
  const perStart = counted.log.length / 300;
  assert.ok(perStart <= 6, `≈${perStart.toFixed(1)} statements per start: the cancel-ordering row lock, the per-learner lock, the attempt-limit check and two small inserts`);
  // a retried start (same idempotency key) returns the same paper, again without question reads
  // a learner who hasn't started yet, so the first keyed start must succeed and the second must replay it
  const [fresh] = await learners(1);
  const start = () => assessment.app.inject({ method: 'POST', url: `/api/v2/exams/${fixed}/attempts`, headers: { authorization: `Bearer ${fresh}`, 'idempotency-key': 'retry-1-abc' } });
  const r = await start(); counted.log.length = 0; const again = await start();
  assert.deepEqual([r.statusCode, again.statusCode], [201, 200]);
  const [a, b] = [r.json(), again.json()];
  assert.equal(b.attemptId, a.attemptId, 'the replay returns the same attempt');
  assert.deepEqual(b.items.map((i: any) => i.questionId), a.items.map((i: any) => i.questionId), 'and the same paper, in order');
  assert.equal(counted.log.filter(readsQuestions).length, 0, 'resume reads no questions');
});

test('a new instance fills its cache from Redis, and with Redis empty reads Postgres once for 100 learners', async () => {
  const fresh = counting(aDb);
  const second = createAssessment({ db: fresh.db, kv, bus: memoryBus(), verify });
  const r1 = await Promise.all((await learners(50)).map((t) => call(second.app, 'POST', `/api/v2/exams/${fixed}/attempts`, t)));
  assert.ok(r1.every((r) => r.status === 201));
  assert.deepEqual([second.papers.stats.redisHits, second.papers.stats.dbPaperLoads], [1, 0], 'filled from Redis once');
  const cold = counting(aDb);
  const third = createAssessment({ db: cold.db, kv: memoryKv(), bus: memoryBus(), verify });
  const r2 = await Promise.all((await learners(100)).map((t) => call(third.app, 'POST', `/api/v2/exams/${fixed}/attempts`, t)));
  assert.ok(r2.every((r) => r.status === 201 && r.body.items.length === 20));
  assert.equal(third.papers.stats.dbPaperLoads, 1, 'one database read of the paper for 100 simultaneous starts');
  assert.equal(cold.log.filter(readsQuestions).length, 1);
});

/** An instance that has cached nothing yet, with its own statement log. */
function coldInstance() {
  const c = counting(aDb);
  return { ...c, app: createAssessment({ db: c.db, kv: memoryKv(), bus: memoryBus(), verify }).app };
}

test('a drawn paper reads only its own questions, never the whole subject', async () => {
  const cold = coldInstance(); const [t] = await learners(1);
  assert.equal((await call(cold.app, 'POST', `/api/v2/exams/${dyn}/attempts`, t)).status, 201);
  assert.equal(cold.texts.rows, 10, 'the subject has 20 free questions; the paper has 10');
});

test('coming back to a running exam, or having no attempts left, draws nothing', async () => {
  const [t] = await learners(1); const start = (app: any) => call(app, 'POST', `/api/v2/exams/${dyn}/attempts`, t);
  const first = await start(assessment.app); assert.equal(first.status, 201);
  const cold = coldInstance(); const back = await start(cold.app);
  assert.deepEqual([back.status, back.body.attemptId], [200, first.body.attemptId], 'the running attempt comes back');
  assert.equal(cold.log.filter(readsPool).length, 0, 'and the bank was not read for it');
  let last = first;
  for (let i = 0; i < 10 && last.status !== 409; i++) {
    await assessment.app.inject({ method: 'POST', url: `/api/v2/attempts/${last.body.attemptId}/submit`,
      headers: { authorization: `Bearer ${t}`, 'idempotency-key': `submit-${i}-abc` }, payload: { answers: Array(10).fill(3), answerMs: Array(10).fill(1000) } });
    for (let k = 0; k < 5; k++) await assessment.workOnce();
    last = await start(assessment.app);
  }
  const refusing = coldInstance(); const refused = await start(refusing.app);
  assert.deepEqual([refused.status, refused.body.error], [409, 'attempt_limit']);
  assert.equal(refusing.log.filter(readsPool).length, 0, 'a refused start reads no questions either');
});

test('dynamic exam: 200 different papers drawn in memory, one pool read', async () => {
  const toks = await learners(200); counted.log.length = 0;
  const res = await Promise.all(toks.map((t) => call(assessment.app, 'POST', `/api/v2/exams/${dyn}/attempts`, t)));
  assert.ok(res.every((r) => r.status === 201 && r.body.items.length === 10));
  for (const r of res.slice(0, 20)) {
    const stems = r.body.items.map((i: any) => i.stem);
    assert.equal(new Set(stems).size, 10, 'no repeats in a paper');
    assert.ok(stems.every((s: string) => Number(s.slice(2)) >= 20), 'never a question the live fixed exam reserves');
  }
  assert.ok(new Set(res.map((r) => r.body.items.map((i: any) => i.questionId).join())).size > 150, 'papers differ');
  assert.ok(counted.log.filter(readsPool).length <= 1, 'at most one pool read for 200 learners');
  assert.ok(counted.texts.rows <= 200 * 10, 'only drawn questions are read in full');
  // grading reads the drawn rows of that one attempt and the cached key, and gets the right score
  const a = res[0]; const t0 = toks[0];
  const sub = await assessment.app.inject({ method: 'POST', url: `/api/v2/attempts/${a.body.attemptId}/submit`,
    headers: { authorization: `Bearer ${t0}`, 'idempotency-key': 'submit-dyn-0' }, payload: { answers: Array(10).fill(3), answerMs: Array(10).fill(1000) } });
  assert.ok(sub.statusCode < 300, sub.body);
  for (let i = 0; i < 5; i++) await assessment.workOnce();
  const { rows: [g] } = await lite.query<any>(`SELECT status, correct_count FROM assessment.attempts WHERE id = $1`, [a.body.attemptId]);
  assert.deepEqual([g.status, g.correct_count], ['graded', 10]);
});

test('cancelling an exam stops new starts at once', async () => {
  await call(content.app, 'POST', `/api/v2/management/exams/${fixed}/cancel`, lead, { reason: 'Paper leaked before the start' });
  await pump();
  assert.equal((await call(assessment.app, 'POST', `/api/v2/exams/${fixed}/attempts`, await token(randomUUID()))).status, 404);
});
