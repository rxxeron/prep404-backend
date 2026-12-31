// Practice port: question bank projection, topic/mixed/vault sessions, instant review, progress effects, live-exam reservation.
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
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);

let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus();
let content: ReturnType<typeof createContent>, assessment: ReturnType<typeof createAssessment>, progress: ReturnType<typeof createProgress>;
async function pump() { for (let i = 0; i < 6; i++) { let n = 0; for (const s of ['content', 'assessment', 'progress']) n += await relayOnce(dbs[s], bus); n += await bus.drain(); if (!n) return; } }
async function call(app: any, method: string, url: string, auth?: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await app.inject({ method, url, payload: body as any, headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...headers } });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}
const mcq = (stem: string, correct: number, topicId: number) => ({ stem, topicId, explanation: `because ${stem}`,
  options: [1, 2, 3, 4].map((o) => ({ body: `${stem} / ${o}`, isCorrect: o === correct })) });
const q1 = async (sql: string, p: unknown[] = []) => (await lite.query<any>(sql, p)).rows[0];

let lead: string, alice: string, bob: string, aliceId: string;
const dot: { id: string; key: number }[] = [], cross: { id: string; key: number }[] = [];
before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of ['content', 'assessment', 'progress']) dbs[s] = pgliteDb(lite, s);
  content = createContent({ db: dbs.content, verify });
  assessment = createAssessment({ db: dbs.assessment, kv: memoryKv(), bus, verify });
  progress = createProgress({ db: dbs.progress, bus, verify });
  aliceId = randomUUID();
  [lead, alice, bob] = await Promise.all([token(randomUUID(), 'content_lead'), token(aliceId), token(randomUUID())]);
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('physics', 'Physics');
    INSERT INTO content.chapters (subject_id, code, name) VALUES (1, 'vectors', 'Vectors');
    INSERT INTO content.topics (chapter_id, code, name) VALUES (1, 'dot', 'Dot'), (1, 'cross', 'Cross'), (1, 'empty', 'Empty');
    INSERT INTO content.exam_categories VALUES ('daily_live', 'Daily Live', 'home_hero', true, 1, 0);`);
  for (let i = 0; i < 6; i++) {
    const topic = i < 4 ? 1 : 2, key = 1 + (i % 4);
    const r = await call(content.app, 'POST', '/api/v2/management/questions', lead, mcq(`P${i} vector fact ${i}`, key, topic));
    (topic === 1 ? dot : cross).push({ id: r.body.id, key });
  }
});

test('approving a question copies it to the practice bank; unapproved ones never reach it', async () => {
  for (const q of [...dot, ...cross]) await call(content.app, 'POST', `/api/v2/management/questions/${q.id}/review`, await token(randomUUID(), 'content_lead'), { decision: 'approve', version: 1 });
  await call(content.app, 'POST', '/api/v2/management/questions', lead, mcq('Unreviewed', 1, 1));
  await pump();
  assert.equal((await q1(`SELECT count(*)::int n FROM assessment.question_versions WHERE is_current`)).n, 6);
});

const keyOf = (id: string) => [...dot, ...cross].find((q) => q.id === id)!.key;
let s1: any;
test('topic session: no key in the paper, idempotent start, validation', async () => {
  assert.equal((await call(assessment.app, 'POST', '/api/v2/practice/sessions', undefined, { mode: 'topic', topicId: 1 })).status, 401);
  const r = await call(assessment.app, 'POST', '/api/v2/practice/sessions', alice, { mode: 'topic', topicId: 1, size: 3 }, { 'idempotency-key': 'practice-1' });
  assert.equal(r.status, 201, JSON.stringify(r.body)); s1 = r.body;
  assert.equal(s1.items.length, 3); assert.ok(s1.items.every((i: any) => i.topicId === 1));
  assert.ok(!/correct|explanation/i.test(JSON.stringify(s1.items)), 'no key or explanation before submit');
  assert.equal(s1.review, undefined);
  const again = await call(assessment.app, 'POST', '/api/v2/practice/sessions', alice, { mode: 'topic', topicId: 1, size: 3 }, { 'idempotency-key': 'practice-1' });
  assert.equal(again.status, 200); assert.equal(again.body.sessionId, s1.sessionId);
  assert.equal((await call(assessment.app, 'POST', '/api/v2/practice/sessions', alice, { mode: 'topic', topicId: 3 })).body.error, 'no_questions');
  assert.equal((await call(assessment.app, 'POST', '/api/v2/practice/sessions', alice, { mode: 'topic', topicId: 1, size: 99 })).status, 400);
});

test('submit grades at once and reveals keys + explanations; resubmit is stable; others cannot read it', async () => {
  // first answer right, second wrong, third skipped
  const answers = s1.items.map((it: any, i: number) => (i === 0 ? keyOf(it.questionId) : i === 1 ? (keyOf(it.questionId) % 4) + 1 : 0));
  assert.equal((await call(assessment.app, 'POST', `/api/v2/practice/sessions/${s1.sessionId}/submit`, alice, { answers: [1], answerMs: [1] })).status, 400);
  const r = await call(assessment.app, 'POST', `/api/v2/practice/sessions/${s1.sessionId}/submit`, alice, { answers, answerMs: [4000, 5000, 0] });
  assert.equal(r.status, 200); assert.deepEqual([r.body.correct, r.body.wrong, r.body.skipped], [1, 1, 1]);
  assert.equal(r.body.review.length, 3); assert.equal(r.body.review[0].correctOption, keyOf(s1.items[0].questionId));
  assert.match(r.body.review[1].explanation, /^because /);
  const again = await call(assessment.app, 'POST', `/api/v2/practice/sessions/${s1.sessionId}/submit`, alice, { answers: [0, 0, 0], answerMs: [0, 0, 0] });
  assert.deepEqual([again.body.correct, again.body.wrong], [1, 1], 'first result stands');
  assert.equal((await call(assessment.app, 'GET', `/api/v2/practice/sessions/${s1.sessionId}`, bob)).status, 404);
  assert.equal((await call(assessment.app, 'GET', '/api/v2/practice/sessions', alice)).body.items[0].correct, 1);
});

test('progress: practice moves streak, mastery and vault; small XP; no exam count; no difficulty stats; once only', async () => {
  await pump();
  const p = await call(progress.app, 'GET', '/api/v2/me/progress', alice);
  assert.equal(p.body.xp, 2, '2 XP per correct answer'); assert.equal(p.body.streak.current, 1); assert.equal(p.body.totals.attempts, 0);
  assert.equal((await q1(`SELECT count(*)::int n FROM progress.question_stats`)).n, 0, 'practice does not skew difficulty stats');
  assert.equal((await q1(`SELECT count(*)::int n FROM progress.notifications`)).n, 0, 'no notification for practice');
  const map = await call(progress.app, 'GET', '/api/v2/me/practice-map', alice);
  assert.deepEqual(map.body.nodes.map((n: any) => [n.topicId, n.seen, n.correct, n.level, n.openMistakes]), [[1, 2, 1, 'new', 2]]);
  const sum = await call(progress.app, 'GET', '/api/v2/me/vault/summary', alice);
  assert.deepEqual(sum.body.totals, { open: 2, resolved: 0 }); assert.deepEqual([sum.body.topics[0].wrong, sum.body.topics[0].skipped], [1, 1]);
  const { rows: [e] } = await lite.query<any>(`SELECT event_id, aggregate_id, payload FROM assessment.outbox WHERE topic = 'practice.graded'`);
  await progress.onEvent({ eventId: e.event_id, topic: 'practice.graded', aggregateId: e.aggregate_id, payload: e.payload, occurredAt: '' });
  assert.equal((await call(progress.app, 'GET', '/api/v2/me/progress', alice)).body.xp, 2, 'redelivery adds nothing');
});

test('vault practice: other questions on the same topic, and answering those right clears the mistakes', async () => {
  const v = await call(progress.app, 'GET', '/api/v2/me/vault?topicId=1', alice);
  const ids = v.body.items.map((i: any) => i.question_id); assert.equal(ids.length, 2);
  const s = await call(assessment.app, 'POST', '/api/v2/practice/sessions', alice, { mode: 'vault', questionIds: ids });
  assert.equal(s.status, 201); const given = s.body.items.map((i: any) => i.questionId);
  assert.equal(given.length, 2); assert.ok(given.every((g: string) => !ids.includes(g)), 'never the missed questions themselves'); assert.ok(s.body.items.every((i: any) => i.topicId === 1));
  assert.ok(!s1.items.some((i: any) => i.questionId === given[0]), 'one the learner has not seen comes first');
  await call(assessment.app, 'POST', `/api/v2/practice/sessions/${s.body.sessionId}/submit`, alice, { answers: given.map(keyOf), answerMs: [3000, 3000] });
  await pump();
  const sum = await call(progress.app, 'GET', '/api/v2/me/vault/summary', alice);
  assert.deepEqual(sum.body.totals, { open: 0, resolved: 2 });
  assert.equal((await call(progress.app, 'GET', '/api/v2/me/progress', alice)).body.xp, 6);
});

test('vault practice: a wrong answer on the new question keeps the one mistake open; a topic with nothing else gives the question itself', async () => {
  const carol = await token(randomUUID()); const start = (body: any) => call(assessment.app, 'POST', '/api/v2/practice/sessions', carol, { mode: 'vault', ...body });
  const submit = async (s: any, right: boolean) => { const answers = s.body.items.map((i: any) => (right ? keyOf(i.questionId) : (keyOf(i.questionId) % 4) + 1));
    await call(assessment.app, 'POST', `/api/v2/practice/sessions/${s.body.sessionId}/submit`, carol, { answers, answerMs: answers.map(() => 1000) }); await pump(); };
  const open = async () => (await call(progress.app, 'GET', '/api/v2/me/vault', carol)).body.items.map((i: any) => [i.question_id, i.times]);

  const one = await start({ questionIds: [dot[0].id] }); assert.deepEqual(one.body.items.map((i: any) => i.questionId), [dot[0].id], 'a single id stays as it is: older apps grade the question on screen this way');
  await submit(one, false); assert.deepEqual(await open(), [[dot[0].id, 1]]);
  const fresh = await start({ questionIds: [dot[0].id], newQuestions: true }); assert.notEqual(fresh.body.items[0].questionId, dot[0].id);
  await submit(fresh, false); assert.deepEqual(await open(), [[dot[0].id, 2]], 'still one mistake, missed twice; the new question is not added');
  await submit(await start({ questionIds: [dot[0].id], newQuestions: true }), true); assert.deepEqual(await open(), []);

  const both = await start({ questionIds: cross.map((q) => q.id) }); assert.deepEqual(both.body.items.map((i: any) => i.questionId), cross.map((q) => q.id), 'nothing else on this topic');
});

test('questions in an exam that has not closed are withheld from practice', async () => {
  const ex = await call(content.app, 'POST', '/api/v2/management/exams', lead, { slug: 'live-now', title: 'Live', categorySlug: 'daily_live',
    opensAt: new Date(Date.now() - 60_000).toISOString(), closesAt: new Date(Date.now() + 3_600_000).toISOString(), durationSec: 600,
    questionIds: cross.map((q) => q.id) });
  assert.equal((await call(content.app, 'POST', `/api/v2/management/exams/${ex.body.id}/publish`, lead)).status, 200);
  await pump();
  assert.equal((await call(assessment.app, 'POST', '/api/v2/practice/sessions', alice, { mode: 'topic', topicId: 2 })).body.error, 'no_questions');
  const mixed = await call(assessment.app, 'POST', '/api/v2/practice/sessions', alice, { mode: 'mixed', topicIds: [1, 2], size: 20 });
  assert.equal(mixed.body.items.length, 4); assert.ok(mixed.body.items.every((i: any) => i.topicId === 1));
  const vault = await call(assessment.app, 'POST', '/api/v2/practice/sessions', alice, { mode: 'vault', questionIds: [cross[0].id, dot[0].id] });
  assert.deepEqual(vault.body.items.map((i: any) => i.topicId), [1], 'reserved vault item skipped'); assert.notEqual(vault.body.items[0].questionId, dot[0].id);
});

test('editing an approved question withdraws it; an open session keeps the key it started with', async () => {
  const target = dot[0];
  const s = await call(assessment.app, 'POST', '/api/v2/practice/sessions', bob, { mode: 'vault', questionIds: [target.id] });
  const newKey = (target.key % 4) + 1;
  assert.equal((await call(content.app, 'PUT', `/api/v2/management/questions/${target.id}`, lead, mcq('P0 rewritten', newKey, 1))).status, 200);
  await pump();
  assert.equal((await q1(`SELECT NOT coalesce(bool_or(is_current), false) withdrawn FROM assessment.question_versions WHERE question_id = $1`, [target.id])).withdrawn, true);
  const r = await call(assessment.app, 'POST', `/api/v2/practice/sessions/${s.body.sessionId}/submit`, bob, { answers: [target.key], answerMs: [2000] });
  assert.equal(r.body.correct, 1, 'graded against the key frozen at start');
  assert.equal((await call(assessment.app, 'POST', '/api/v2/practice/sessions', bob, { mode: 'vault', questionIds: [target.id] })).body.error, 'no_questions');
  await call(content.app, 'POST', `/api/v2/management/questions/${target.id}/review`, await token(randomUUID(), 'content_lead'), { decision: 'approve', version: 2 });
  await pump();
  const back = await q1(`SELECT is_current, correct_option, version FROM assessment.question_versions WHERE question_id = $1 AND is_current`, [target.id]);
  assert.deepEqual([back.is_current, back.correct_option, back.version], [true, newKey, 2], 're-approval restores it with the new key');
  const v1 = await q1(`SELECT correct_option FROM assessment.question_versions WHERE question_id = $1 AND version = 1`, [target.id]);
  assert.equal(v1.correct_option, target.key, 'the old version is kept, unchanged, for the session that used it');
});

test('republish backfills the bank (after a v1 import) and never rolls back a newer version', async () => {
  await lite.exec(`UPDATE assessment.question_versions SET is_current = false`);   // as if assessment's copy were lost
  assert.equal((await call(content.app, 'POST', '/api/v2/management/questions/republish', alice, {})).status, 403);
  const r = await call(content.app, 'POST', '/api/v2/management/questions/republish', lead, { limit: 4 });
  assert.equal(r.body.sent, 4); assert.ok(r.body.next);
  const r2 = await call(content.app, 'POST', '/api/v2/management/questions/republish', lead, { after: r.body.next, limit: 4 });
  assert.equal(r2.body.sent, 2); assert.equal(r2.body.next, null);
  await pump();
  assert.equal((await q1(`SELECT count(*)::int n FROM assessment.question_versions WHERE is_current`)).n, 6);
  await lite.query(`UPDATE assessment.question_versions SET is_current = false WHERE question_id = $1`, [dot[1].id]);
  await lite.query(`INSERT INTO assessment.question_versions (question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, is_current)
    SELECT question_id, 99, topic_id, subject_code, difficulty, stem, options, correct_option, true FROM assessment.question_versions WHERE question_id = $1 AND version = 1`, [dot[1].id]);
  await call(content.app, 'POST', '/api/v2/management/questions/republish', lead, {}); await pump();
  assert.equal((await q1(`SELECT version FROM assessment.question_versions WHERE question_id = $1 AND is_current`, [dot[1].id])).version, 99);
});

test('hints (v1 doubt solver): authored levels, one at a time, never for a question in an open exam', async () => {
  const r = await call(content.app, 'POST', '/api/v2/management/questions', lead, { ...mcq('H0 hinted question', 3, 1), hints: ['Think about angles.', 'cos 90 is 0.', 'So the answer is option 3.'] });
  await call(content.app, 'POST', '/api/v2/management/questions', lead, { ...mcq('H1 too many hints', 1, 1), hints: ['1', '2', '3', '4', '5', '6'] })
    .then((x) => assert.equal(x.status, 400, 'at most 5 levels'));
  await call(content.app, 'POST', `/api/v2/management/questions/${r.body.id}/review`, await token(randomUUID(), 'content_lead'), { decision: 'approve', version: 1 });
  await pump();
  assert.equal((await call(assessment.app, 'POST', `/api/v2/questions/${r.body.id}/hint`, undefined, { level: 1 })).status, 401);
  const h1 = await call(assessment.app, 'POST', `/api/v2/questions/${r.body.id}/hint`, alice, { level: 1 });
  assert.deepEqual([h1.body.level, h1.body.totalLevels, h1.body.hints], [1, 3, ['Think about angles.']]);
  assert.ok(!/correct|explanation/i.test(JSON.stringify(h1.body)), 'no key or explanation');
  const h9 = await call(assessment.app, 'POST', `/api/v2/questions/${r.body.id}/hint`, alice, { level: 5 });
  assert.deepEqual([h9.body.level, h9.body.hints.length], [3, 3], 'capped at the authored levels');
  assert.equal((await q1(`SELECT count(*)::int n FROM assessment.hint_reveals WHERE question_id = $1`, [r.body.id])).n, 3);
  const none = await call(assessment.app, 'POST', `/api/v2/questions/${dot[1].id}/hint`, alice, {});
  assert.deepEqual([none.status, none.body.totalLevels], [200, 0], 'question without hints');
  assert.equal((await call(assessment.app, 'POST', `/api/v2/questions/${cross[0].id}/hint`, alice, {})).status, 404, 'in a live exam: no hints');
  assert.equal((await call(assessment.app, 'POST', `/api/v2/questions/${randomUUID()}/hint`, alice, {})).status, 404);
  const d = await call(content.app, 'GET', `/api/v2/management/questions/${r.body.id}`, lead);
  assert.equal(d.body.hints.length, 3, 'staff see hints in the editor');
});
