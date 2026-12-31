// End-to-end: four services on one real Postgres (PGlite) with in-memory Redis and bus.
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
import { createIdentity } from '../services/identity/src/app.ts';
import { createContent } from '../services/content/src/app.ts';
import { createAssessment } from '../services/assessment/src/app.ts';
import { createProgress } from '../services/progress/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);

let clockOffset = 0; const now = () => new Date(Date.now() + clockOffset);
let lite: PGlite; const dbs: Record<string, Db> = {};
const kv = memoryKv(); const bus = memoryBus();
let identity: ReturnType<typeof createIdentity>, content: ReturnType<typeof createContent>;
let assessment: ReturnType<typeof createAssessment>, progress: ReturnType<typeof createProgress>;

/** Move events: every outbox → bus → consumers, until quiet. */
async function pump() { for (let i = 0; i < 5; i++) { let n = 0; for (const s of ['identity', 'content', 'assessment', 'progress']) n += await relayOnce(dbs[s], bus); n += await bus.drain(); if (!n) return; } }
async function call(app: any, method: string, url: string, auth?: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await app.inject({ method, url, payload: body as any, headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...headers } });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}

const staffId = randomUUID(), alice = randomUUID(), bob = randomUUID(), carol = randomUUID();
let staffTok: string, aliceTok: string, bobTok: string, carolTok: string, examId: string;

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of ['identity', 'content', 'assessment', 'progress']) dbs[s] = pgliteDb(lite, s);
  identity = createIdentity({ db: dbs.identity, verify });
  content = createContent({ db: dbs.content, verify });
  assessment = createAssessment({ db: dbs.assessment, kv, bus, verify, now });
  progress = createProgress({ db: dbs.progress, bus, verify });
  [staffTok, aliceTok, bobTok, carolTok] = await Promise.all([token(staffId, 'content_lead'), token(alice), token(bob), token(carol)]);
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('physics', 'Physics');
    INSERT INTO content.chapters (subject_id, code, name) VALUES (1, 'vectors', 'Vectors');
    INSERT INTO content.topics (chapter_id, code, name) VALUES (1, 'dot', 'Dot product'), (1, 'cross', 'Cross product');
    INSERT INTO content.exam_categories VALUES ('daily_live', 'Daily Live', 'home_hero', true, 1, 0);`);
});

test('access control: anonymous 401, learner cannot author', async () => {
  assert.equal((await call(content.app, 'POST', '/api/v2/management/questions', undefined, {})).status, 401);
  assert.equal((await call(content.app, 'POST', '/api/v2/management/questions', aliceTok, {})).status, 403);
});

test('content: author, review and publish an exam; assessment receives the paper by event', async () => {
  const qids: string[] = [];
  for (let i = 0; i < 4; i++) {
    const r = await call(content.app, 'POST', '/api/v2/management/questions', staffTok, {
      stem: `Q${i}: $\\vec a \\cdot \\vec b$ = ?`, topicId: 1 + (i % 2), explanation: 'because',
      options: [1, 2, 3, 4].map((o) => ({ body: `opt ${o}`, isCorrect: o === 1 + (i % 4) })),
      sources: [{ institutionCode: 'DU', unitCode: 'KA', examYear: 2024 }] });
    assert.equal(r.status, 201, JSON.stringify(r.body)); qids.push(r.body.id);
  }
  const dup = await call(content.app, 'POST', '/api/v2/management/questions', staffTok, {
    stem: 'Q0: $\\vec a \\cdot \\vec b$ = ?', topicId: 1, options: [1, 2, 3, 4].map((o) => ({ body: `opt ${o}`, isCorrect: o === 1 })) });
  assert.equal(dup.status, 409, 'duplicate question rejected');

  const ex = await call(content.app, 'POST', '/api/v2/management/exams', staffTok, {
    slug: 'du-ka-daily-1', title: 'DU KA Daily', categorySlug: 'daily_live', institutionCode: 'DU',
    opensAt: new Date(Date.now() - 60_000).toISOString(), closesAt: new Date(Date.now() + 3_600_000).toISOString(),
    durationSec: 1800, questionIds: qids, negativeMark: 0.25 });   // stated: a missing value no longer means 0.25
  assert.equal(ex.status, 201); examId = ex.body.id;
  assert.equal((await call(content.app, 'POST', `/api/v2/management/exams/${examId}/publish`, staffTok)).status, 409, 'unreviewed items block publish');
  for (const id of qids) assert.equal((await call(content.app, 'POST', `/api/v2/management/questions/${id}/review`, await token(randomUUID(), 'reviewer'), { decision: 'approve', version: 1 })).status, 200);
  const pub = await call(content.app, 'POST', `/api/v2/management/exams/${examId}/publish`, staffTok);
  assert.equal(pub.status, 200); assert.equal(pub.body.items, 4);
  await pump();
  const feed = await call(assessment.app, 'GET', '/api/v2/exams/feed?institution=DU');
  assert.equal(feed.body.exams.length, 1); assert.equal(feed.body.exams[0].state, 'live');
});

test('identity: onboarding registers the learner and progress greets them', async () => {
  for (const t of [aliceTok, bobTok, carolTok])
    assert.equal((await call(identity.app, 'PUT', '/api/v2/me/profile', t, { displayName: 'Learner', curriculum: 'nctb_bangla', hscBatch: 2026 })).status, 200);
  await pump();
  const n = await call(progress.app, 'GET', '/api/v2/me/notifications', aliceTok);
  assert.equal(n.body.items[0].kind, 'welcome');
});

let aliceAttempt: string;
test('assessment: start is idempotent and the paper never contains the key', async () => {
  const a = await call(assessment.app, 'POST', `/api/v2/exams/${examId}/attempts`, aliceTok, undefined, { 'idempotency-key': 'start-alice-1' });
  assert.equal(a.status, 201); aliceAttempt = a.body.attemptId;
  assert.equal(a.body.items.length, 4); assert.equal(a.body.isRanked, true);
  assert.ok(!/correct|explanation/i.test(JSON.stringify(a.body.items)), 'no answer key in paper');
  const again = await call(assessment.app, 'POST', `/api/v2/exams/${examId}/attempts`, aliceTok, undefined, { 'idempotency-key': 'start-alice-1' });
  assert.equal(again.status, 200); assert.equal(again.body.attemptId, aliceAttempt);
  const third = await call(assessment.app, 'POST', `/api/v2/exams/${examId}/attempts`, aliceTok, undefined, { 'idempotency-key': 'start-alice-2' });
  assert.deepEqual([third.status, third.body.attemptId, third.body.status], [200, aliceAttempt, 'in_progress'], 'coming back resumes the running attempt');
  assert.equal(third.body.deadlineAt, a.body.deadlineAt, 'resuming gives no extra time');
});

test('assessment: autosave → accept-then-grade submit → worker grades exactly once', async () => {
  const set = { answers: [1, 1, 0, 4], answerMs: [3000, 4000, 0, 5000] };   // keys are 1,2,3,4 → 2 correct, 1 wrong, 1 skipped
  assert.equal((await call(assessment.app, 'PUT', `/api/v2/attempts/${aliceAttempt}/answers`, aliceTok, set)).status, 204);
  const bad = await call(assessment.app, 'PUT', `/api/v2/attempts/${aliceAttempt}/answers`, aliceTok, { answers: [1], answerMs: [1] });
  assert.equal(bad.status, 400, 'length must match the paper');
  const s1 = await call(assessment.app, 'POST', `/api/v2/attempts/${aliceAttempt}/submit`, aliceTok, set, { 'idempotency-key': 'submit-alice' });
  const s2 = await call(assessment.app, 'POST', `/api/v2/attempts/${aliceAttempt}/submit`, aliceTok, set, { 'idempotency-key': 'submit-alice' });
  assert.equal(s1.status, 202); assert.equal(s2.status, 202);
  assert.equal(await assessment.workOnce(), true); assert.equal(await assessment.workOnce(), false, 'queued once');
  const r = await call(assessment.app, 'GET', `/api/v2/attempts/${aliceAttempt}`, aliceTok);
  assert.equal(r.body.status, 'graded'); assert.equal(r.body.score, 1.75);  // 2 − 0.25
  assert.deepEqual([r.body.correct, r.body.wrong, r.body.skipped], [2, 1, 1]);
  assert.equal(r.body.rank, 1); assert.equal(r.body.review, undefined, 'review hidden while exam is open');
  const fourth = await call(assessment.app, 'POST', `/api/v2/exams/${examId}/attempts`, aliceTok, undefined, { 'idempotency-key': 'start-alice-3' });
  assert.deepEqual([fourth.status, fourth.body.error], [409, 'attempt_limit'], 'a finished attempt uses up the limit (1)');
  const other = await call(assessment.app, 'GET', `/api/v2/attempts/${aliceAttempt}`, bobTok);
  assert.equal(other.status, 404, 'attempts are private');
  const late = await call(assessment.app, 'POST', `/api/v2/attempts/${aliceAttempt}/submit`, aliceTok, set, { 'idempotency-key': 'submit-alice' });
  assert.equal(late.status, 200, 'resubmit after grading returns the stored result');
  // the same key with different answers is refused, not answered with the first grade
  const changed = await call(assessment.app, 'POST', `/api/v2/attempts/${aliceAttempt}/submit`, aliceTok, { ...set, answers: [1, 2, 3, 4] }, { 'idempotency-key': 'submit-alice' });
  assert.equal(changed.body.error, 'payload_mismatch');
  // the cached board shows the real score (the sort key's tie-break is not part of it)
  const lb = await call(assessment.app, 'GET', `/api/v2/exams/${examId}/leaderboard`, aliceTok);
  assert.deepEqual([lb.body.source, lb.body.entries[0].score], ['cache', 1.75]);
});

test('progress: graded event updates XP, streak, vault, stats — once even if redelivered', async () => {
  await pump();
  const p = await call(progress.app, 'GET', '/api/v2/me/progress', aliceTok);
  assert.equal(p.body.xp, 14); assert.equal(p.body.streak.current, 1); assert.equal(p.body.totals.correct, 2);
  const v = await call(progress.app, 'GET', '/api/v2/me/vault', aliceTok);
  assert.deepEqual([v.body.items.length, v.body.locked.questions], [0, 2], 'the exam is still open, so its questions wait');
  const { rows: missed } = await lite.query<any>(`SELECT kind FROM progress.mistake_vault WHERE user_id = $1 ORDER BY kind`, [alice]);
  assert.deepEqual(missed.map((m) => m.kind), ['skipped', 'wrong']);
  // redeliver the same event (at-least-once bus)
  const { rows: [e] } = await lite.query<any>(`SELECT event_id, aggregate_id, payload, created_at FROM assessment.outbox WHERE topic = 'attempt.graded'`);
  await progress.onEvent({ eventId: e.event_id, topic: 'attempt.graded', aggregateId: e.aggregate_id, payload: e.payload, occurredAt: '' });
  assert.equal((await call(progress.app, 'GET', '/api/v2/me/progress', aliceTok)).body.xp, 14, 'no double XP');
  const league = await call(progress.app, 'GET', '/api/v2/me/league', aliceTok);
  assert.equal(league.body.league.tier, 1); assert.equal(league.body.league.standings[0].weekly_xp, 14);
});

test('redis down: autosave falls back to Postgres and submit grades synchronously', async () => {
  const a = await call(assessment.app, 'POST', `/api/v2/exams/${examId}/attempts`, bobTok, undefined, { 'idempotency-key': 'start-bob' });
  kv.down = true;
  try {
    const set = { answers: [1, 2, 3, 4], answerMs: [1000, 1000, 1000, 1000] };
    assert.equal((await call(assessment.app, 'PUT', `/api/v2/attempts/${a.body.attemptId}/answers`, bobTok, set)).status, 204);
    const s = await call(assessment.app, 'POST', `/api/v2/attempts/${a.body.attemptId}/submit`, bobTok, set, { 'idempotency-key': 'submit-bob' });
    assert.equal(s.status, 200); assert.equal(s.body.score, 4);
    const lb = await call(assessment.app, 'GET', `/api/v2/exams/${examId}/leaderboard`, aliceTok);
    assert.equal(lb.body.source, 'db'); assert.equal(lb.body.entries[0].userId, bob);
  } finally { kv.down = false; }
});

test('deadline sweeper grades an abandoned attempt from its last autosave', async () => {
  const a = await call(assessment.app, 'POST', `/api/v2/exams/${examId}/attempts`, carolTok, undefined, { 'idempotency-key': 'start-carol' });
  await call(assessment.app, 'PUT', `/api/v2/attempts/${a.body.attemptId}/answers`, carolTok, { answers: [1, 0, 0, 0], answerMs: [900, 0, 0, 0] });
  clockOffset = 31 * 60_000;                                    // past the 30 min duration + grace
  try {
    assert.equal(await assessment.sweepOnce(), 1);
    const r = await call(assessment.app, 'GET', `/api/v2/attempts/${a.body.attemptId}`, carolTok);
    assert.equal(r.body.status, 'graded'); assert.equal(r.body.score, 1);
    const late = await call(assessment.app, 'PUT', `/api/v2/attempts/${a.body.attemptId}/answers`, carolTok, { answers: [1, 2, 3, 4], answerMs: [1, 1, 1, 1] });
    assert.equal(late.status, 409, 'no writes after grading');
  } finally { clockOffset = 0; }
});

test('review (keys + explanations) unlocks after the exam closes', async () => {
  clockOffset = 2 * 3_600_000;
  try {
    const r = await call(assessment.app, 'GET', `/api/v2/attempts/${aliceAttempt}`, aliceTok);
    assert.equal(r.body.review.length, 4); assert.equal(r.body.review[1].correctOption, 2); assert.equal(r.body.review[1].chosen, 1);
  } finally { clockOffset = 0; }
});

test('account deletion propagates to progress', async () => {
  assert.equal((await call(identity.app, 'DELETE', '/api/v2/me', carolTok)).status, 202);
  await pump();
  const { rows } = await lite.query<any>(`SELECT (SELECT count(*) FROM progress.learner_stats WHERE user_id = $1)::int + (SELECT count(*) FROM progress.notifications WHERE user_id = $1)::int n`, [carol]);
  assert.equal(rows[0].n, 0);
});

test('cancelling an exam voids open attempts', async () => {
  const d = randomUUID(); const t = await token(d);
  await call(identity.app, 'PUT', '/api/v2/me/profile', t, { displayName: 'Dan' });
  const a = await call(assessment.app, 'POST', `/api/v2/exams/${examId}/attempts`, t, undefined, { 'idempotency-key': 'start-dan' });
  assert.equal((await call(content.app, 'POST', `/api/v2/management/exams/${examId}/cancel`, staffTok, { reason: 'leaked paper' })).status, 200);
  await pump();
  const s = await call(assessment.app, 'POST', `/api/v2/attempts/${a.body.attemptId}/submit`, t, { answers: [1, 1, 1, 1], answerMs: [1, 1, 1, 1] }, { 'idempotency-key': 'submit-dan' });
  assert.equal(s.status, 409); assert.equal(s.body.error, 'attempt_voided');
});

test('league week close promotes the top 20%', async () => {
  const { rows: [w] } = await lite.query<any>(`SELECT week_start::text w FROM progress.leagues LIMIT 1`);
  assert.equal(await progress.closeWeek(w.w), 1);
  const { rows } = await lite.query<any>(`SELECT movement FROM progress.league_results ORDER BY rank`);
  assert.ok(rows.length >= 1); assert.equal(await progress.closeWeek(w.w), 0, 'idempotent');
});
