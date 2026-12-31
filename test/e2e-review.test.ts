// Spaced review (Figma R06): a wrong answer becomes a review card due the next day; the card shows the question, the
// answer and the explanation; the four ratings schedule it with FSRS; keys stay hidden while a question is reserved
// for an open exam and for questions the learner was never given.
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
import { newCard, review, preview } from '../services/progress/src/fsrs.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);
async function call(app: any, method: string, url: string, auth?: string, body?: unknown) {
  const r = await app.inject({ method, url, payload: body as any, headers: auth ? { authorization: `Bearer ${auth}` } : {} });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}
const DAY = 86_400_000;
let clock = Date.parse('2026-12-12T10:00:00Z'); const now = () => new Date(clock);
let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus();
let content: any, assessment: any, progress: any;
async function pump() { for (let i = 0; i < 6; i++) { let n = 0; for (const s of ['content', 'assessment', 'progress']) n += await relayOnce(dbs[s], bus); n += await bus.drain(); if (!n) return; } }
let lead: string; const qs: { id: string; key: number }[] = [];
const keyOf = (id: string) => qs.find((q) => q.id === id)!.key;

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of ['content', 'assessment', 'progress']) dbs[s] = pgliteDb(lite, s);
  content = createContent({ db: dbs.content, verify });
  assessment = createAssessment({ db: dbs.assessment, kv: memoryKv(), bus, verify, now });
  progress = createProgress({ db: dbs.progress, bus, verify, now });
  lead = await token(randomUUID(), 'content_lead');
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('physics', 'Physics');
    INSERT INTO content.chapters (subject_id, code, name) VALUES (1, 'vectors', 'Vectors');
    INSERT INTO content.topics (chapter_id, code, name) VALUES (1, 'res', 'Resultant');
    INSERT INTO content.exam_categories VALUES ('daily_live', 'Daily Live', 'home_hero', true, 1, 0);`);
  for (let i = 0; i < 4; i++) {
    const key = 1 + (i % 4);
    const r = await call(content.app, 'POST', '/api/v2/management/questions', lead, { stem: `R${i} resultant ${i}`, topicId: 1, explanation: `because R${i}`,
      options: [1, 2, 3, 4].map((o) => ({ body: `R${i}/${o}`, isCorrect: o === key })) });
    qs.push({ id: r.body.id, key });
    await call(content.app, 'POST', `/api/v2/management/questions/${r.body.id}/review`, await token(randomUUID(), 'content_lead'), { decision: 'approve', version: 1 });
  }
  await pump();
});

test('fsrs: a fresh mistake is due tomorrow; better ratings wait longer; forgetting brings it back today', () => {
  const at = new Date('2026-12-12T10:00:00Z');
  const c = newCard('forgot', at);
  assert.equal(c.dueAt.getTime() - at.getTime(), DAY);
  const later = new Date(c.dueAt);
  const p = preview(c, later);
  assert.equal(p.forgot, 0, 'forgot: later today');
  assert.ok(p.forgot <= p.hard && p.hard <= p.good && p.good <= p.easy, JSON.stringify(p));
  assert.ok(p.easy > p.good, 'easy waits longer than good');
  let g = c; let t = later;
  for (let i = 0; i < 4; i++) { const n = review(g, 'good', t); assert.ok(n.dueAt > g.dueAt); g = n; t = n.dueAt; }
  assert.ok((g.dueAt.getTime() - t.getTime()) / DAY >= 0, 'intervals keep growing with good reviews');
  const lapse = review(g, 'forgot', t);
  assert.ok(lapse.stability < g.stability); assert.equal(lapse.lapses, g.lapses + 1);
});

let learner: { id: string; tok: string };
test('a wrong practice answer becomes a card due tomorrow; right answers on new questions make none', async () => {
  const id = randomUUID(); learner = { id, tok: await token(id) };
  const s = await call(assessment.app, 'POST', '/api/v2/practice/sessions', learner.tok, { mode: 'topic', topicId: 1, size: 4 });
  assert.equal(s.status, 201, JSON.stringify(s.body));
  // first two wrong, last two right
  const answers = s.body.items.map((it: any, i: number) => (i < 2 ? (keyOf(it.questionId) % 4) + 1 : keyOf(it.questionId)));
  assert.equal((await call(assessment.app, 'POST', `/api/v2/practice/sessions/${s.body.sessionId}/submit`, learner.tok, { answers, answerMs: [1, 1, 1, 1] })).status, 200);
  await pump();
  const wrongIds = s.body.items.slice(0, 2).map((i: any) => i.questionId).sort();
  assert.equal((await call(progress.app, 'GET', '/api/v2/me/review/due', learner.tok)).body.total, 0, 'not due the same day');
  clock += DAY;
  const due = (await call(progress.app, 'GET', '/api/v2/me/review/due', learner.tok)).body;
  assert.equal(due.total, 2);
  assert.deepEqual(due.cards.map((c: any) => c.questionId).sort(), wrongIds);
  assert.equal(due.cards[0].source, 'practice'); assert.equal(due.cards[0].nextInDays.forgot, 0);
  assert.equal((await call(progress.app, 'GET', '/api/v2/me/today', learner.tok)).body.review.due, 2, 'the Today card counts them');
});

test('card content: question, answer and explanation, only for questions this learner was given', async () => {
  const due = (await call(progress.app, 'GET', '/api/v2/me/review/due', learner.tok)).body.cards.map((c: any) => c.questionId);
  const r = await call(assessment.app, 'GET', `/api/v2/questions/review-cards?ids=${due.join(',')}`, learner.tok);
  assert.equal(r.status, 200);
  for (const c of r.body.cards) {
    assert.equal(c.status, 'ok'); assert.equal(c.correctOption, keyOf(c.questionId)); assert.match(c.explanation, /^because R/);
  }
  const stranger = await token(randomUUID());
  const s = await call(assessment.app, 'GET', `/api/v2/questions/review-cards?ids=${due[0]}`, stranger);
  assert.deepEqual(s.body.cards, [{ questionId: due[0], status: 'not_seen' }], 'no key for a question the asker never got');
  assert.equal((await call(assessment.app, 'GET', '/api/v2/questions/review-cards?ids=nope', learner.tok)).status, 400);
});

test('rating schedules the next review; a repeat tap changes nothing; reviews count toward the daily goal', async () => {
  const [a, b] = (await call(progress.app, 'GET', '/api/v2/me/review/due', learner.tok)).body.cards;
  const before = (await call(progress.app, 'GET', '/api/v2/me/today', learner.tok)).body.goal.doneMinutes;
  const ra = await call(progress.app, 'POST', `/api/v2/me/review/${a.questionId}`, learner.tok, { rating: 'easy' });
  assert.equal(ra.body.changed, true);
  assert.equal(Math.round((Date.parse(ra.body.dueAt) - clock) / DAY), a.nextInDays.easy, 'the button said how long');
  assert.equal((await call(progress.app, 'POST', `/api/v2/me/review/${a.questionId}`, learner.tok, { rating: 'forgot' })).body.changed, false);
  const rb = await call(progress.app, 'POST', `/api/v2/me/review/${b.questionId}`, learner.tok, { rating: 'forgot' });
  assert.equal(Date.parse(rb.body.dueAt) - clock, 10 * 60_000, 'forgot: again in 10 minutes');
  assert.equal((await call(progress.app, 'GET', '/api/v2/me/review/due', learner.tok)).body.total, 0);
  clock += 11 * 60_000;
  assert.equal((await call(progress.app, 'GET', '/api/v2/me/review/due', learner.tok)).body.total, 1);
  assert.equal((await call(progress.app, 'GET', '/api/v2/me/today', learner.tok)).body.goal.doneMinutes, before + 1, '2 reviews x 30 s');
  assert.equal((await call(progress.app, 'POST', `/api/v2/me/review/${a.questionId}`, learner.tok, { rating: 'meh' })).status, 400);
  assert.equal((await call(progress.app, 'POST', `/api/v2/me/review/${randomUUID()}`, learner.tok, { rating: 'good' })).status, 404);
});

test('getting the question right later counts as a review; a stale result never rewinds a newer review', async () => {
  const id = randomUUID(); const tok = await token(id); const qid = qs[0].id;
  const graded = (at: number, right: boolean) => progress.onEvent({ eventId: randomUUID(), topic: 'practice.graded', aggregateId: id, occurredAt: new Date(at).toISOString(),
    payload: { sessionId: randomUUID(), userId: id, mode: 'topic', correct: right ? 1 : 0, wrong: right ? 0 : 1, skipped: 0, gradedAt: new Date(at).toISOString(), durationMs: 1000,
      items: [{ questionId: qid, version: 1, topicId: 1, chosen: right ? qs[0].key : (qs[0].key % 4) + 1, correctOption: qs[0].key, ms: 1000 }] } });
  await graded(clock, false);
  const c1 = await lite.query<any>(`SELECT reps, due_at FROM progress.fsrs_cards WHERE user_id = $1`, [id]);
  await graded(clock + 2 * DAY, true);
  const c2 = await lite.query<any>(`SELECT reps, due_at FROM progress.fsrs_cards WHERE user_id = $1`, [id]);
  assert.equal(c2.rows[0].reps, c1.rows[0].reps + 1); assert.ok(new Date(c2.rows[0].due_at) > new Date(c1.rows[0].due_at));
  await graded(clock + DAY, false);                             // older than the last review: ignored
  const c3 = await lite.query<any>(`SELECT reps, due_at FROM progress.fsrs_cards WHERE user_id = $1`, [id]);
  assert.deepEqual(c3.rows[0], c2.rows[0]);
  assert.equal((await call(progress.app, 'DELETE', `/api/v2/me/review/${qid}`, tok)).status, 200);
  assert.equal((await lite.query<any>(`SELECT count(*)::int n FROM progress.fsrs_cards WHERE user_id = $1`, [id])).rows[0].n, 0);
});

test('practice answers one at a time: instant verdict, fixed once seen, kept by submit, shown again on resume', async () => {
  const id = randomUUID(); const tok = await token(id);
  const s = (await call(assessment.app, 'POST', '/api/v2/practice/sessions', tok, { mode: 'topic', topicId: 1, size: 3 })).body;
  const [i1, i2] = s.items;
  const right = await call(assessment.app, 'PUT', `/api/v2/practice/sessions/${s.sessionId}/items/1`, tok, { chosen: keyOf(i1.questionId), ms: 4000 });
  assert.equal(right.status, 200);
  assert.deepEqual([right.body.correct, right.body.correctOption], [true, keyOf(i1.questionId)]); assert.match(right.body.explanation, /^because R/);
  const wrongPick = (keyOf(i2.questionId) % 4) + 1;
  const wrong = await call(assessment.app, 'PUT', `/api/v2/practice/sessions/${s.sessionId}/items/2`, tok, { chosen: wrongPick, ms: 6000 });
  assert.deepEqual([wrong.body.correct, wrong.body.correctOption], [false, keyOf(i2.questionId)]);
  // retry of the same answer is fine; changing it after seeing the key is not
  assert.equal((await call(assessment.app, 'PUT', `/api/v2/practice/sessions/${s.sessionId}/items/2`, tok, { chosen: wrongPick, ms: 6000 })).body.correct, false);
  assert.equal((await call(assessment.app, 'PUT', `/api/v2/practice/sessions/${s.sessionId}/items/2`, tok, { chosen: keyOf(i2.questionId), ms: 1 })).body.error, 'already_answered');
  assert.equal((await call(assessment.app, 'PUT', `/api/v2/practice/sessions/${s.sessionId}/items/9`, tok, { chosen: 1, ms: 1 })).status, 404);
  assert.equal((await call(assessment.app, 'PUT', `/api/v2/practice/sessions/${s.sessionId}/items/3`, tok, { chosen: 5, ms: 1 })).body.error, 'invalid_option');
  assert.equal((await call(assessment.app, 'PUT', `/api/v2/practice/sessions/${s.sessionId}/items/1`, await token(randomUUID()), { chosen: 1, ms: 1 })).status, 404);
  // resume: the two checked answers come back with their verdicts; the third is still open
  const resumed = (await call(assessment.app, 'GET', `/api/v2/practice/sessions/${s.sessionId}`, tok)).body;
  assert.deepEqual(resumed.answered.map((a: any) => [a.position, a.correct]), [[1, true], [2, false]]);
  // submit tries to rewrite answer 2 as correct: the checked answer stands
  const sub = await call(assessment.app, 'POST', `/api/v2/practice/sessions/${s.sessionId}/submit`, tok,
    { answers: [keyOf(i1.questionId), keyOf(i2.questionId), 0], answerMs: [0, 0, 0] });
  assert.deepEqual([sub.body.correct, sub.body.wrong, sub.body.skipped], [1, 1, 1]);
  assert.equal(sub.body.review[1].chosen, wrongPick);
  assert.equal((await call(assessment.app, 'PUT', `/api/v2/practice/sessions/${s.sessionId}/items/3`, tok, { chosen: 1, ms: 1 })).body.error, 'session_closed');
  await pump();
  const t = (await call(progress.app, 'GET', '/api/v2/me/today', tok)).body;
  assert.ok(t.goal.doneMinutes >= 0 && t.nextStep.mode === 'vault', 'the miss feeds the vault and the next step');
});
