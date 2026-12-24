// Milestones end to end: staff approve a map, a learner proves its topics, takes the check from questions nobody has seen, and comes back
// weeks later for a recheck. What was reached is never taken away.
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
import { createAssessment } from '../services/assessment/src/app.ts';
import { createContent } from '../services/content/src/app.ts';
import { createProgress } from '../services/progress/src/app.ts';
import { draftMap } from '../services/content/src/milestones.ts';
import { judge, planCheck } from '../services/assessment/src/checks.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, role?: string) => new SignJWT({ app_metadata: role ? { prep404_staff_role: role } : {} }).setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('900d').sign(secret);
const DAY = 86_400_000; const CODE = 'uni-eng'; const SVC = ['content', 'assessment', 'progress'];
let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus(); let content: any, assessment: any, progress: any; let clock = Date.now(); let lead = '', me = '', user = ''; let topics: number[] = [];
const now = () => new Date(clock); const checks = () => SettingDefs['learning.checks'].parse(settings); let settings: any;
async function call(app: any, method: string, url: string, auth: string, body?: unknown) { const r = await app.inject({ method, url, payload: body as any, headers: { authorization: `Bearer ${auth}` } }); return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null }; }
async function pump() { for (let i = 0; i < 8; i++) { let n = 0; for (const s of SVC) n += await relayOnce(dbs[s]!, bus); n += await bus.drain(); if (!n) return; } }
/** Graded practice of questions nobody saw before, through the event practice sends. */
async function practised(topicIds: number[], n: number, share = 1) {
  const items = topicIds.flatMap((topicId) => Array.from({ length: n }, (_, i) => ({ questionId: randomUUID(), version: 1, topicId, chosen: i < n * share ? 1 : 2, correctOption: 1, ms: 20_000, difficulty: 'medium', fresh: true })));
  const right = items.filter((i) => i.chosen === 1).length;
  await emit(dbs.assessment!, 'practice.graded', randomUUID(), { sessionId: randomUUID(), userId: user, mode: 'mixed', correct: right, wrong: items.length - right, skipped: 0, gradedAt: now().toISOString(), durationMs: 1000, items }); await pump();
}
const stage = async (id: string) => (await call(progress.app, 'GET', '/api/v2/me/plan', me)).body.plan.stages.find((s: any) => s.id === id);
const begin = (id: string) => call(assessment.app, 'POST', '/api/v2/milestone-checks', me, { blueprintCode: CODE, milestoneId: id });
async function finish(check: any, right: (i: any, n: number) => boolean, ms = 20_000) {
  const r = await call(assessment.app, 'POST', `/api/v2/milestone-checks/${check.checkId}/submit`, me, { answers: check.items.map((i: any, n: number) => (right(i, n) ? 1 : 2)), answerMs: check.items.map(() => ms) }); assert.equal(r.status, 200, JSON.stringify(r.body)); await pump(); return r.body;
}
before(async () => {
  lite = new PGlite({ extensions: { btree_gist } }); const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of SVC) dbs[s] = pgliteDb(lite, s);
  settings = (await lite.query<any>(`SELECT value FROM assessment.settings WHERE key = 'learning.checks'`)).rows[0].value;
  // one subject, two chapters with two topics each
  const { rows: [s] } = await lite.query<any>(`INSERT INTO content.subjects (code, name) VALUES ('msubject', 'Testing') RETURNING id`);
  for (const [k, c] of ['One', 'Two'].entries()) { const { rows: [ch] } = await lite.query<any>(`INSERT INTO content.chapters (subject_id, code, name, sort_order) VALUES ($1, lower($2), $2, $3) RETURNING id`, [s.id, c, k]);
    for (const t of ['a', 'b']) topics.push((await lite.query<any>(`INSERT INTO content.topics (chapter_id, code, name) VALUES ($1, $2, $3) RETURNING id`, [ch.id, t, `${c} ${t}`])).rows[0].id); }
  await lite.query(`INSERT INTO content.blueprints (code, name, updated_by) VALUES ($1, 'Engineering', $2)`, [CODE, randomUUID()]); await lite.query(`INSERT INTO content.blueprint_sections (blueprint_code, position, subject_id, count) VALUES ($1, 1, $2, 40)`, [CODE, s.id]);
  for (const t of topics) await lite.query(`INSERT INTO content.questions (kind, stem, topic_id, status, content_hash, created_by) VALUES ('written', 'Q', $1::int, 'approved', decode(md5($1::text), 'hex'), $2)`, [t, randomUUID()]);
  // 40 held-back questions a topic, each a family of its own; the right answer is always 1
  for (const t of topics) for (let i = 0; i < 40; i++) { const id = randomUUID();
    await lite.query(`INSERT INTO assessment.question_versions (question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, is_current, trust, topic_sure) VALUES ($1, 1, $2, 'msubject', 'medium', $3, '[{"pos":1,"body":"a"},{"pos":2,"body":"b"}]', 1, true, 2, true)`, [id, t, `Q ${id}`]);
    await lite.query(`INSERT INTO assessment.question_families (question_id, family_id, topic_id, pool) VALUES ($1, $1, $2, 'check')`, [id, t]); }
  content = createContent({ db: dbs.content!, bus, verify, now } as any); assessment = createAssessment({ db: dbs.assessment!, kv: memoryKv(), bus, verify, now }); progress = createProgress({ db: dbs.progress!, bus, verify, now });
  user = randomUUID(); me = await token(user); lead = await token(randomUUID(), 'content_lead');
  await lite.query(`INSERT INTO progress.exam_maps (blueprint_code, revision, name, institution_code, sections, topics, is_active) VALUES ($1, 1, 'Engineering', 'X', '[{"subjectCode":"msubject","count":40}]', $2, true)`, [CODE, JSON.stringify(topics.map((topicId) => ({ topicId, subjectCode: 'msubject', marks: 10, from: 'even' })))]);
  await lite.query(`INSERT INTO progress.plans (user_id, blueprint_code, test_id, topic_order, created_at, updated_at) VALUES ($1, $2, $3, '{}', now(), now())`, [user, CODE, randomUUID()]);
});

test('a draft puts every topic in one milestone, by share of the marks', () => {
  const subject = (name: string, count: number, chapters: number[]) => ({ subject: name, count, chapters: chapters.map((n, i) => ({ name: `${name} ${i}`, nameBn: null, topics: Array.from({ length: n }, (_, k) => name.length * 10_000 + i * 100 + k) })) });
  const m = draftMap([subject('Maths', 60, [3, 4, 2, 5, 3]), subject('English', 40, [4, 4, 4]), subject('Bio', 5, [2]), subject('Nothing yet', 5, [])]);
  assert.ok(m.length >= 4 && m.length <= 8, `${m.length} milestones`); assert.equal(new Set(m.flatMap((x) => x.topicIds)).size, 31); assert.equal(m.flatMap((x) => x.topicIds).length, 31); assert.ok(m.every((x) => x.topicIds.length));
  assert.equal(new Set(m.map((x) => x.id)).size, m.length);
});

test('a check has 15 to 25 questions, and passes only without a hole in it', () => {
  const s = checks(); const size = (n: number) => [...planCheck('check', Array.from({ length: n }, (_, i) => i), [], s).values()].reduce((a, b) => a + b, 0);
  assert.deepEqual([size(2), size(9), size(20)], [15, 18, 25]); assert.deepEqual([...planCheck('recovery', [1, 2, 3], [2], s)], [[2, 5]]); assert.equal(planCheck('recheck', Array.from({ length: 14 }, (_, i) => i), [13], s).has(13), true);
  const item = (topicId: number, right: boolean, tooFast = false) => ({ topicId, right, tooFast }); const many = (t: number, n: number, right: number) => Array.from({ length: n }, (_, i) => item(t, i < right));
  assert.equal(judge('check', [...many(1, 8, 8), ...many(2, 4, 3)], 0.7, s).passed, true); assert.deepEqual(judge('check', [...many(1, 12, 12), ...many(2, 4, 1)], 0.7, s).weak, [2], '81% in all, but one topic is a hole');
  assert.equal(judge('check', many(1, 10, 10).map((i, n) => ({ ...i, tooFast: n < 3 })), 0.7, s).void, true);
});

test('learners only get a map staff approved', async () => {
  assert.equal((await call(progress.app, 'GET', '/api/v2/me/plan', me)).body.plan.stages, null);
  const url = `/api/v2/management/milestone-maps/${CODE}`; assert.equal((await call(content.app, 'GET', url, me)).status, 403);
  const draft = (await call(content.app, 'GET', url, lead)).body; assert.equal(draft.draft, true);
  const milestones = [{ id: 'm1', title: { en: 'First', bn: 'প্রথম' }, topicIds: topics.slice(0, 2) }, { id: 'm2', title: { en: 'Second', bn: 'দ্বিতীয়' }, topicIds: topics.slice(2) }];
  assert.equal((await call(content.app, 'PUT', url, lead, { version: 0, milestones: [{ ...milestones[0], topicIds: [999_999] }] })).body.error, 'unknown_topic');
  assert.equal((await call(content.app, 'PUT', url, lead, { version: 0, milestones: [milestones[0], { ...milestones[1], topicIds: topics.slice(1) }] })).status, 400, 'a topic in two milestones');
  assert.equal((await call(content.app, 'PUT', url, lead, { version: 0, milestones })).body.version, 1); assert.equal((await call(content.app, 'PUT', url, lead, { version: 0, milestones })).status, 409, 'an older page never overwrites');
  await pump(); assert.equal((await begin('m1')).status, 404); assert.equal((await call(content.app, 'POST', `${url}/approve`, lead, { version: 1 })).status, 200); await pump();
  assert.deepEqual([(await stage('m1')).state, (await stage('m1')).check], ['building', 'test_out']);
  assert.deepEqual((await stage('m1')).topics.map((t: any) => t.open), [true, true], 'nothing is proven before anything was answered');
});

test('proven topics make it ready, the check makes it done, and no question of it was seen or is given away', async () => {
  for (let d = 0; d < 3; d++) { await practised(topics.slice(0, 2), 8); clock += DAY; }
  assert.deepEqual([(await stage('m1')).state, (await stage('m1')).check], ['ready', 'check']);
  const c = (await begin('m1')).body; assert.equal(c.mode, 'check'); assert.equal(c.items.length, 15); assert.equal('correctOption' in c.items[0], false); assert.equal((await begin('m1')).body.checkId, c.checkId, 'the open one is given back');
  assert.equal((await begin('m2')).body.error, 'check_open');
  const out = await finish(c, () => true); assert.deepEqual([out.status, out.result.passed, out.items.length], ['graded', true, 0], 'the questions are used again: no answers are shown');
  const s = await stage('m1'); assert.equal(s.state, 'done'); assert.equal(s.check, null); assert.equal((await begin('m1')).body.error, 'nothing_to_check');
});

test('a failed check names the weak topic, and the next one waits for a day and some practice', async () => {
  const c = (await begin('m2')).body; assert.deepEqual([c.mode, c.items.length], ['test_out', 8], 'anybody may try to skip ahead, with more questions a topic');
  const out = await finish(c, (i) => i.topicId === topics[2]); assert.deepEqual([out.result.passed, out.result.weakTopics], [false, [topics[3]]]); assert.equal((await stage('m2')).state, 'building');
  assert.equal((await begin('m2')).body.error, 'too_soon'); clock += DAY; assert.equal((await begin('m2')).body.error, 'practise_first');
});

test('answers clicked through do not count, and an unfinished check is graded when its time is over', async () => {
  await lite.query(`DELETE FROM assessment.milestone_checks WHERE milestone_id = 'm2'`);
  const fast = await finish((await begin('m2')).body, () => true, 500); assert.equal(fast.status, 'void'); assert.equal((await stage('m2')).state, 'building');
  await lite.query(`DELETE FROM assessment.milestone_checks WHERE milestone_id = 'm2'`);
  await begin('m2'); clock += DAY / 2; const late = (await call(assessment.app, 'GET', '/api/v2/milestone-checks/open', me)).body.check; assert.deepEqual([late.status, late.result.passed], ['graded', false]); await pump();
});

test('a recheck comes after a week; one that fails asks for a review and keeps the day it was done', async () => {
  const done = (await stage('m1')).doneAt; clock += 7 * DAY; assert.equal((await stage('m1')).check, 'recheck');
  const c = (await begin('m1')).body; assert.deepEqual([c.mode, c.items.length], ['recheck', 2]); await finish(c, () => true); assert.equal((await stage('m1')).state, 'done');
  clock += 14 * DAY; await finish((await begin('m1')).body, (i) => i.topicId === topics[0]);
  const s = await stage('m1'); assert.deepEqual([s.state, s.check, s.doneAt, s.place], ['needs_review', 'recovery', done, 1]);
  assert.equal((await lite.query<any>(`SELECT count(*)::int n FROM progress.notifications WHERE user_id = $1 AND kind = 'milestone_review'`, [user])).rows[0].n, 1);
  await lite.query(`UPDATE assessment.milestone_checks SET graded_at = graded_at - interval '2 days' WHERE milestone_id = 'm1'`); assert.equal((await begin('m1')).body.error, 'practise_first');
  await emit(dbs.content!, 'config.changed', randomUUID(), { key: 'learning.checks', value: { ...settings, retakeAnswers: 0 }, revision: 1_000_000 }); await pump();
  const back = (await begin('m1')).body; assert.deepEqual([back.mode, back.items.length, back.items.every((i: any) => i.topicId === topics[1])], ['recovery', 5, true]); await finish(back, () => true);
  assert.deepEqual([(await stage('m1')).state, (await stage('m1')).doneAt], ['done', done]);
});

test('weak answers after it was done ask for a review too', async () => {
  clock += DAY; await practised([topics[0]!], 10, 0.3); const s = await stage('m1'); assert.equal(s.state, 'needs_review'); assert.equal(s.topics.find((t: any) => t.topicId === topics[0]).open, true);
});

test('a deleted learner leaves no checks behind', async () => {
  await emit(dbs.assessment!, 'user.deleted', user, { userId: user }); await pump();
  for (const t of ['assessment.milestone_checks', 'assessment.milestone_states', 'progress.milestone_states']) assert.equal((await lite.query<any>(`SELECT count(*)::int n FROM ${t} WHERE user_id = $1`, [user])).rows[0].n, 0, t);
});
