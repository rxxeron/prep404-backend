// The starting test and the plan built from it, through the real services: a test that gets harder or easier, a level per subject, and
// milestones ordered by how weak the learner is times how many marks the topic carries.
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
import { SettingDefs } from '../packages/platform/src/settings.ts';
import { subjectEstimate } from '../packages/platform/src/mastery.ts';
import { createAssessment } from '../services/assessment/src/app.ts';
import { createProgress } from '../services/progress/src/app.ts';
import { nextAsk, shareOut } from '../services/assessment/src/start-rules.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, role?: string) => new SignJWT({ app_metadata: role ? { prep404_staff_role: role } : {} }).setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('9h').sign(secret);
let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus(); let assessment: any, progress: any; let clock = Date.now();
const now = () => new Date(clock);
async function call(app: any, method: string, url: string, auth: string, body?: unknown) {
  const r = await app.inject({ method, url, payload: body as any, headers: { authorization: `Bearer ${auth}` } }); return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}
async function pump() { for (let i = 0; i < 8; i++) { let n = 0; for (const s of ['identity', 'assessment', 'progress']) n += await relayOnce(dbs[s], bus); n += await bus.drain(); if (!n) return; } }
const S: any = {}; let start: any, plan: any;

const LEVELS = ['easy', 'medium', 'hard'] as const; const keyOf = new Map<string, { right: number; level: string; topic: number; subject: string }>();
/** `n` trusted questions of every level for a topic. The stem says which one it is, so a test can look up its answer. */
async function questions(subject: string, topic: number, n: number, over: { levels?: readonly string[]; stem?: string; passage?: string; trust?: number } = {}) {
  for (const level of over.levels ?? LEVELS) for (let i = 0; i < n; i++) {
    const id = randomUUID(); const right = 1 + (i % 4); const stem = `${over.stem ?? 'Question'} ${id}`;
    await lite.query(`INSERT INTO assessment.question_versions (question_id, version, topic_id, subject_code, difficulty, passage_id, stem, options, correct_option, explanation, is_current, trust, topic_sure)
      VALUES ($1, 1, $2, $3, 'medium', $4, $5, $6, $7, 'Because.', true, $8, true)`, [id, topic, subject, over.passage ?? null, stem, JSON.stringify([1, 2, 3, 4].map((pos) => ({ pos, body: `Option ${pos}` }))), right, over.trust ?? 2]);
    await lite.query(`INSERT INTO assessment.question_levels VALUES ($1, $2, 'test')`, [id, level]); keyOf.set(stem, { right, level, topic, subject });
  }
}
/** Takes the whole test; `knows` decides which questions this learner gets right. */
async function take(tok: string, code: string, knows: (q: { level: string; topic: number; subject: string }) => boolean, ms = 20_000) {
  let r = await call(assessment.app, 'POST', '/api/v2/start-test', tok, { blueprintCode: code }); const asked: { subject: string; level: string; topic: number }[] = [];
  assert.equal(r.status, 201, JSON.stringify(r.body));
  while (r.body.question) {
    const q = r.body.question; const k = keyOf.get(q.stem)!; asked.push({ subject: q.subjectCode, level: k.level, topic: k.topic });
    r = await call(assessment.app, 'PUT', `/api/v2/start-test/${r.body.testId}/answers/${q.position}`, tok, { chosen: knows(k) ? k.right : (k.right % 4) + 1, ms }); assert.equal(r.status, 200, JSON.stringify(r.body));
  }
  await pump(); return { asked, test: r.body };
}
const planOf = async (tok: string) => (await call(progress.app, 'GET', '/api/v2/me/plan', tok)).body.plan;

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } }); const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of ['identity', 'assessment', 'progress']) dbs[s] = pgliteDb(lite, s);
  // English 20 marks over topics 1 (often asked) and 2; physics 5 marks over topic 11
  await questions('english', 1, 20); await questions('english', 2, 20); await questions('physics', 11, 20); await questions('chemistry', 21, 20, { levels: ['medium'] });
  for (const [code, inst, sections] of [['uni-eng', 'BRACU', [['english', 20], ['physics', 5]]], ['uni-chem', 'BRACU', [['english', 20], ['chemistry', 5]]], ['public', 'BUET', [['english', 20]]]] as const)
    await lite.query(`INSERT INTO assessment.blueprints (code, version, name, institution_code, unit_code, sections, is_active) VALUES ($1, 1, $2, $3, 'X', $4, true)`, [code, `Exam ${code}`, inst, JSON.stringify(sections.map(([subjectCode, count]) => ({ subjectCode, count })))]);
  // a past paper of this university: topic 1 came up nine times, topic 2 never
  const paper = randomUUID(); const { rows: ones } = await lite.query<any>(`SELECT question_id FROM assessment.question_versions WHERE topic_id = 1 LIMIT 9`);
  await lite.query(`INSERT INTO assessment.exam_projection (exam_id, version, slug, title, category_slug, institution_code, is_ranked, max_attempts, status, opens_at, closes_at, duration_sec, marks_per_correct, negative_mark, item_count, shuffle_options)
    VALUES ($1, 1, 'pv-x', 'Fall', 'uni_exam', 'BRACU', false, 1, 'closed', now() - interval '9 days', now() - interval '8 days', 3600, 1, 0, 9, false)`, [paper]);
  await lite.query(`INSERT INTO assessment.exam_versions VALUES ($1, 1, 1, 0, 9, false)`, [paper]);
  for (const [i, o] of ones.entries()) await lite.query(`INSERT INTO assessment.exam_items VALUES ($1, 1, $2, $3, 1)`, [paper, i + 1, o.question_id]);
  assessment = createAssessment({ db: dbs.assessment!, kv: memoryKv(), bus, verify, now }); progress = createProgress({ db: dbs.progress!, bus, verify, now });
  start = JSON.parse(JSON.stringify((await lite.query<any>(`SELECT value FROM identity.app_config WHERE key = 'learning.start_test'`)).rows[0].value)); plan = (await lite.query<any>(`SELECT value FROM identity.app_config WHERE key = 'learning.plan'`)).rows[0].value;
  assert.equal(await assessment.sendMaps(), (await lite.query<any>(`SELECT count(*)::int n FROM assessment.blueprints`)).rows[0].n); assert.equal(await assessment.sendMaps(), 0, 'nothing new, nothing sent'); await pump();
  S.strong = await token(randomUUID()); S.weakId = randomUUID(); S.weak = await token(S.weakId); S.lead = await token(randomUUID(), 'content_lead');
});

test('the length comes from the settings, shared out like the marks', () => {
  const s = SettingDefs['learning.start_test'].parse(start); SettingDefs['learning.plan'].parse(plan);
  assert.deepEqual(shareOut([{ subjectCode: 'e', count: 20 }, { subjectCode: 'g', count: 15 }, { subjectCode: 'h', count: 5 }, { subjectCode: 'p', count: 5 }], s).map((p) => p.questions), [6, 4, 3, 3], 'BRACU CSE: 16 questions, about 15 minutes');
  assert.deepEqual(shareOut([{ subjectCode: 'e', count: 50 }], s).map((p) => p.questions), [10], 'one subject is not asked forever');
  assert.equal(shareOut(['a', 'b', 'c', 'd', 'e', 'f'].map((subjectCode) => ({ subjectCode, count: 5 })), s).reduce((n, p) => n + p.questions, 0), 18, 'every subject gets enough to be judged');
  const ask = (...right: boolean[]) => nextAsk([{ subjectCode: 'e', questions: 6 }], right.map((r) => ({ subjectCode: 'e', right: r })), s)?.level;
  assert.deepEqual([ask(), ask(true), ask(true, true), ask(false, false), ask(true, false), ask(true, true, false, false), ask(true, true, true, true, true, true)], ['medium', 'medium', 'hard', 'easy', 'medium', 'medium', undefined]);
});

test('failing hard questions is not the same as failing medium ones', () => {
  const at = new Date(); const s = SettingDefs['learning.plan'].parse(plan); const est = (x: [boolean, any][]) => subjectEstimate(x.map(([right, difficulty]) => ({ right, difficulty, at })), at, s);
  const medium = est([[true, 'medium'], [true, 'medium'], [false, 'hard'], [false, 'hard']]), low = est([[false, 'medium'], [false, 'medium'], [true, 'easy'], [true, 'easy']]);
  assert.ok(medium > low + 0.05, `${medium} and ${low}`);
  assert.ok(est([[true, 'medium'], [true, 'medium'], [true, 'hard'], [true, 'hard']]) > 0.8 && est([[false, 'medium'], [false, 'medium'], [false, 'easy'], [false, 'easy']]) < 0.2);
});

test('only exams a test can be made for are offered, the first target first', async () => {
  const r = await call(assessment.app, 'GET', '/api/v2/start-test/options?institutions=bracu,buet', S.weak);
  assert.deepEqual(r.body.exams.map((e: any) => [e.blueprintCode, e.questions, e.minutes]), [['uni-eng', 16, 15]], 'chemistry has no easy and hard questions; BUET is not in the settings');
  assert.equal((await call(assessment.app, 'POST', '/api/v2/start-test', S.weak, { blueprintCode: 'uni-chem' })).status, 404);
  const ready = await call(assessment.app, 'GET', '/api/v2/management/start-test/readiness', S.lead); const chem = ready.body.exams.find((e: any) => e.blueprintCode === 'uni-chem');
  assert.deepEqual([chem.offered, chem.subjects.map((x: any) => [x.subjectCode, x.easy, x.medium, x.hard, x.enough])], [false, [['english', 40, 40, 40, true], ['chemistry', 0, 20, 0, false]]]);
  assert.equal((await call(assessment.app, 'GET', '/api/v2/management/start-test/readiness', S.weak)).status, 403);
  assert.equal((await call(progress.app, 'GET', '/api/v2/me/plan', S.weak)).body.plan, null, 'no plan before the test');
});

test('a strong learner gets harder questions, a weak one easier ones, and both see where they stand', async () => {
  const strong = await take(S.strong, 'uni-eng', () => true); const weak = await take(S.weak, 'uni-eng', (q) => q.subject === 'physics');
  const levels = (x: any, s: string) => x.asked.filter((a: any) => a.subject === s).map((a: any) => a.level);
  assert.deepEqual(levels(strong, 'english'), ['medium', 'medium', ...Array(8).fill('hard')]); assert.deepEqual(levels(weak, 'english'), ['medium', 'medium', ...Array(8).fill('easy')]);
  assert.deepEqual(strong.test.result.subjects.map((s: any) => [s.subjectCode, s.level]), [['english', 'ready'], ['physics', 'ready']]); assert.deepEqual(strong.test.result.weakTopics, []);
  assert.deepEqual(weak.test.result.subjects.map((s: any) => [s.subjectCode, s.asked, s.right, s.level]), [['english', 10, 0, 'far'], ['physics', 6, 6, 'ready']]);
  assert.deepEqual(weak.test.result.weakTopics.map((t: any) => t.topicId), [1, 2], 'the topic with more marks first');
  assert.deepEqual([weak.test.status, weak.test.answered, weak.test.question], ['graded', 16, null]);
});

test('the plan puts weakness times marks first and says why, in both languages', async () => {
  const p = await planOf(S.weak);
  assert.deepEqual([p.blueprintCode, p.target, p.milestones.map((m: any) => m.topicId)], ['uni-eng', 0.7, [1, 2, 11]]);
  const [first, second, last] = p.milestones;
  assert.ok(first.marks > 17 && second.marks < 2, `past papers decide: ${first.marks} and ${second.marks}`); assert.equal(first.state, 'building');
  assert.match(first.reason.en, /^It carries about 73% of the marks, and you got 0 of \d+ right so far\.$/); assert.match(first.reason.bn, /পরীক্ষার প্রায় 73% নম্বর/);
  assert.equal(last.state, 'to_prove', 'six right answers on one day do not prove a topic'); assert.match(last.reason.en, /You look ready here \(\d+%\)\. 6 more new questions/);
  const today = await call(progress.app, 'GET', '/api/v2/me/today', S.weak); assert.deepEqual([today.body.nextStep.mode, today.body.nextStep.topicId, today.body.nextStep.reason], ['topic', 1, 'plan']);
});

test('every graded test puts the plan in a new order, and says what moved', async () => {
  const userId = S.weakId; const { rows } = await lite.query<any>(`SELECT question_id, correct_option FROM assessment.question_versions WHERE topic_id = 1 AND question_id NOT IN (SELECT question_id FROM progress.first_answers WHERE user_id = $1) LIMIT 30`, [userId]);
  const graded = (items: any[], day: number) => { clock += day * 86_400_000; const id = randomUUID(); return emit(dbs.assessment!, 'practice.graded', id, { sessionId: id, userId, mode: 'topic', correct: items.filter((i) => i.chosen === i.correctOption).length, wrong: items.filter((i) => i.chosen !== i.correctOption).length, skipped: 0, gradedAt: now().toISOString(), durationMs: 9000, items }); };
  const item = (r: any, right = true, ms = 9000) => ({ questionId: r.question_id, version: 1, topicId: 1, chosen: right ? r.correct_option : (r.correct_option % 4) + 1, correctOption: r.correct_option, ms, difficulty: 'medium' });
  const share = async () => (await planOf(S.weak)).milestones.find((m: any) => m.topicId === 1);
  const before = await share();
  await graded(rows.slice(0, 5).map((r) => item(r, true, 900)), 1); await pump(); assert.ok((await share()).share < before.share, 'answers nobody can have read count as guesses');
  await graded(rows.slice(5, 30).map((r) => item(r)), 1); await pump(); const after = await share();
  assert.ok(after.share > before.share + 0.2, `${before.share} to ${after.share}`);
  const again = after.asked; await graded(rows.slice(5, 30).map((r) => item(r)), 0); await pump(); assert.equal((await share()).asked, again, 'the same questions a second time prove nothing');
  const { rows: more } = await lite.query<any>(`SELECT question_id, correct_option FROM assessment.question_versions WHERE topic_id = 1 AND question_id NOT IN (SELECT question_id FROM progress.first_answers WHERE user_id = $1)`, [userId]);
  const was = (await share()).place; await graded(more.map((r) => item(r)), 25); await pump(); const p = await planOf(S.weak);
  const one = p.milestones.find((m: any) => m.topicId === 1); assert.ok(one.place > was, JSON.stringify(p.milestones)); assert.equal(one.state, 'on_target'); assert.equal(one.movedFrom, was);
  assert.match(one.reason.en, new RegExp(`^Moved down from ${was} to ${one.place}: ${more.length} of ${more.length} right in your last test\\.$`)); assert.match(one.reason.bn, /^\d থেকে \d নম্বরে নেমেছে/);
});

test('questions never reached in a long exam say nothing, passed-over ones do', async () => {
  const id = randomUUID(); const { rows } = await lite.query<any>(`SELECT question_id, correct_option FROM assessment.question_versions WHERE topic_id = 1 LIMIT 12`);
  const kept = async () => (await lite.query<any>(`SELECT question_id, is_right FROM progress.first_answers WHERE user_id = $1`, [id])).rows;
  const sit = async (rs: any[], chosen: (r: any, i: number) => number) => { const s = randomUUID(); const items = rs.map((r, i) => ({ questionId: r.question_id, version: 1, topicId: 1, chosen: chosen(r, i), correctOption: r.correct_option, ms: 9000, difficulty: 'medium' }));
    const right = items.filter((i) => i.chosen === i.correctOption).length; const skipped = items.filter((i) => i.chosen === 0).length;
    await emit(dbs.assessment!, 'practice.graded', s, { sessionId: s, userId: id, mode: 'topic', correct: right, wrong: items.length - right - skipped, skipped, gradedAt: now().toISOString(), durationMs: 9000, items }); await pump(); };
  await sit(rows.slice(0, 6), () => 0); assert.deepEqual(await kept(), [], 'opened and left: nothing is known');
  await sit(rows.slice(6), (r, i) => (i === 0 || i === 2 ? r.correct_option : 0)); const after = await kept();
  assert.deepEqual([after.length, after.filter((r) => r.is_right).length], [3, 2], 'the one passed over counts, the three after the last answer do not');
});

test('the old rows of questions never reached go, and only those', async () => {
  const id = randomUUID(); const s = randomUUID(); const at = now(); const { rows } = await lite.query<any>(`SELECT question_id, correct_option FROM assessment.question_versions WHERE topic_id = 1 LIMIT 7`);
  const chosen = [rows[0].correct_option, 0, (rows[2].correct_option % 4) + 1, 0, 0];
  await lite.query(`INSERT INTO assessment.practice_sessions (id, user_id, mode, item_count, status, started_at, graded_at, answers, answer_ms) VALUES ($1, $2, 'topic', 5, 'graded', $3, $3, $4, $5)`, [s, id, at, chosen, [9000, 9000, 9000, 0, 0]]);
  for (let i = 0; i < 5; i++) {
    await lite.query(`INSERT INTO assessment.practice_items (session_id, position, question_id, version) VALUES ($1, $2, $3, 1)`, [s, i + 1, rows[i].question_id]);
    await lite.query(`INSERT INTO progress.first_answers VALUES ($1, $2, 1, 'medium', $3, 'practice', $4)`, [id, rows[i].question_id, i === 0, at]);
  }
  // an "I don't know" in a starting test, and an answer of another day
  await lite.query(`INSERT INTO progress.first_answers VALUES ($1, $2, 1, 'medium', false, 'start_test', $4), ($1, $3, 1, 'medium', false, 'practice', $5)`, [id, rows[5].question_id, rows[6].question_id, at, new Date(at.getTime() - 86_400_000)]);
  await lite.exec(readFileSync(new URL('../db/migrations/0055_unreached_questions.sql', import.meta.url), 'utf8'));
  const { rows: left } = await lite.query<any>(`SELECT question_id FROM progress.first_answers WHERE user_id = $1`, [id]);
  assert.deepEqual(left.map((r) => r.question_id).sort(), [0, 1, 2, 5, 6].map((i) => rows[i].question_id).sort());
});

test('only questions the learner was never shown, and only good ones', async () => {
  const id = randomUUID(); const tok = await token(id); const passage = randomUUID();
  await lite.exec(`UPDATE assessment.question_versions SET is_current = false WHERE topic_id = 11`); clock += 11 * 60_000;                          // new physics pool, read again after ten minutes
  await questions('physics', 12, 12); await questions('physics', 12, 30, { passage, stem: 'Needs a passage' }); await questions('physics', 12, 30, { stem: 'প্রশ্ন' }); await questions('physics', 12, 30, { trust: 0, stem: 'Nobody checked' });
  const first = await take(tok, 'uni-eng', () => true); const second = await take(tok, 'uni-eng', () => true);
  const { rows } = await lite.query<any>(`SELECT count(*)::int n, count(DISTINCT i.question_id)::int d, count(*) FILTER (WHERE v.stem ~ 'passage|প্রশ্ন|Nobody')::int bad FROM assessment.start_test_items i JOIN assessment.start_tests t ON t.id = i.test_id JOIN assessment.question_versions v ON v.question_id = i.question_id WHERE t.user_id = $1`, [id]);
  assert.deepEqual(rows[0], { n: 32, d: 32, bad: 0 }); assert.equal(first.test.answered + second.test.answered, 32);
});

test('a closed app loses nothing: the test goes on where it was, and an answer is final', async () => {
  const tok = await token(randomUUID()); const other = await token(randomUUID()); const open = (await call(assessment.app, 'POST', '/api/v2/start-test', tok, { blueprintCode: 'uni-eng' })).body;
  const url = `/api/v2/start-test/${open.testId}/answers/1`; const one = await call(assessment.app, 'PUT', url, tok, { chosen: 0, ms: 5000 });
  assert.doesNotMatch(JSON.stringify(one.body), /correct|explanation|"right"/, 'nothing about the answers before the end');
  assert.deepEqual((await call(assessment.app, 'PUT', url, tok, { chosen: 0, ms: 5000 })).body.question, one.body.question, 'sent twice, answered once');
  assert.equal((await call(assessment.app, 'PUT', url, tok, { chosen: 2, ms: 5000 })).body.error, 'already_answered');
  assert.equal((await call(assessment.app, 'PUT', url, other, { chosen: 1, ms: 5000 })).status, 404);
  assert.equal((await call(assessment.app, 'POST', '/api/v2/start-test', tok, { blueprintCode: 'uni-eng' })).body.testId, open.testId);
  assert.deepEqual((({ testId, answered }) => [testId, answered])((await call(assessment.app, 'GET', '/api/v2/start-test', tok)).body.test), [open.testId, 1]);
});

test('staff change a number and the next test follows it; a deleted learner leaves nothing', async () => {
  await emit(dbs.identity!, 'config.changed', randomUUID(), { key: 'learning.start_test', value: { ...start, minutes: 6, retakeAfterDays: 7 }, revision: 1_000_000 }); await pump();
  const id = randomUUID(); const tok = await token(id); const { test: t } = await take(tok, 'uni-eng', () => false); assert.equal(t.questions, 6);
  assert.equal((await call(assessment.app, 'POST', '/api/v2/start-test', tok, { blueprintCode: 'uni-eng' })).body.error, 'taken_recently');
  await emit(dbs.identity!, 'user.deleted', id, { userId: id }); await pump();
  for (const x of ['assessment.start_tests', 'progress.plans', 'progress.first_answers']) assert.equal((await lite.query<any>(`SELECT count(*)::int n FROM ${x} WHERE user_id = $1`, [id])).rows[0].n, 0, x);
});
