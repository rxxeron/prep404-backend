// Exam-day port: app bootstrap/config, curriculum read, review queue, question edit, today/past feeds.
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

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);

let clockOffset = 0; const now = () => new Date(Date.now() + clockOffset);
let lite: PGlite; const dbs: Record<string, Db> = {};
const bus = memoryBus();
let identity: ReturnType<typeof createIdentity>, content: ReturnType<typeof createContent>, assessment: ReturnType<typeof createAssessment>;
async function pump() { for (let i = 0; i < 5; i++) { let n = 0; for (const s of ['identity', 'content', 'assessment']) n += await relayOnce(dbs[s], bus); n += await bus.drain(); if (!n) return; } }
async function call(app: any, method: string, url: string, auth?: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await app.inject({ method, url, payload: body as any, headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...headers } });
  return { status: r.statusCode, headers: r.headers, body: r.body ? JSON.parse(r.body) : null };
}
const mcq = (stem: string, correct: number, topicId = 1) => ({ stem, topicId, explanation: 'why',
  options: [1, 2, 3, 4].map((o) => ({ body: `${stem} option ${o}`, isCorrect: o === correct })) });

let admin: string, lead: string, setter: string, reviewer: string, learner: string, learnerId: string;
before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of ['identity', 'content', 'assessment']) dbs[s] = pgliteDb(lite, s);
  identity = createIdentity({ db: dbs.identity, verify });
  content = createContent({ db: dbs.content, verify });
  assessment = createAssessment({ db: dbs.assessment, kv: memoryKv(), bus, verify, now });
  learnerId = randomUUID();
  [admin, lead, setter, reviewer, learner] = await Promise.all([token(randomUUID(), 'admin'), token(randomUUID(), 'content_lead'),
    token(randomUUID(), 'question_setter'), token(randomUUID(), 'reviewer'), token(learnerId)]);
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('physics', 'Physics'), ('chemistry', 'Chemistry');
    INSERT INTO content.chapters (subject_id, paper, code, name, sort_order) VALUES (1, 1, 'vectors', 'Vectors', 1), (1, 1, 'motion', 'Motion', 2);
    INSERT INTO content.topics (chapter_id, code, name) VALUES (1, 'dot', 'Dot product'), (1, 'cross', 'Cross product'), (2, 'kinematics', 'Kinematics');
    INSERT INTO content.exam_categories VALUES ('daily_live', 'Daily Live', 'home_hero', true, 1, 0);`);
});

test('bootstrap works signed out and serves only public config', async () => {
  const r = await call(identity.app, 'GET', '/api/v2/app/bootstrap');
  assert.equal(r.status, 200); assert.equal(r.body.config['app.min_version'], '1.0.0'); assert.equal(r.body.me, null);
  assert.match(String(r.headers['cache-control']), /public/);
  await lite.exec(`INSERT INTO identity.app_config (key, value) VALUES ('secret.thing', '"hidden"')`);
  assert.equal((await call(identity.app, 'GET', '/api/v2/app/bootstrap')).body.config['secret.thing'], undefined, 'private keys never leak');
  const signedIn = await call(identity.app, 'GET', '/api/v2/app/bootstrap', learner);
  assert.deepEqual(signedIn.body.me, { onboarded: false, isGuest: false, staffRole: null });
  assert.match(String(signedIn.headers['cache-control']), /no-store/);
});

test('app config: only admins change it, every change is audited, bootstrap reflects it', async () => {
  assert.equal((await call(identity.app, 'PUT', '/api/v2/management/app-config/app.maintenance', learner, { value: true })).status, 403);
  assert.equal((await call(identity.app, 'PUT', '/api/v2/management/app-config/app.maintenance', lead, { value: true })).status, 403);
  assert.equal((await call(identity.app, 'PUT', '/api/v2/management/app-config/Bad-Key', admin, { value: 1 })).status, 400);
  const r = await call(identity.app, 'PUT', '/api/v2/management/app-config/app.maintenance', admin, { value: true });
  assert.equal(r.status, 200); assert.equal(r.body.is_public, true, 'existing visibility is kept');
  await call(identity.app, 'PUT', '/api/v2/management/app-config/feature.omr', admin, { value: { enabled: false }, isPublic: true });
  const b = await call(identity.app, 'GET', '/api/v2/app/bootstrap');
  assert.equal(b.body.config['app.maintenance'], true); assert.deepEqual(b.body.config['feature.omr'], { enabled: false });
  const list = await call(identity.app, 'GET', '/api/v2/management/app-config', admin);
  assert.ok(list.body.items.some((i: any) => i.key === 'secret.thing'), 'admins see private keys');
  const { rows } = await lite.query<any>(`SELECT count(*)::int n FROM identity.audit_log WHERE action = 'app_config.set'`);
  assert.equal(rows[0].n, 2);
});

const qids: string[] = [];
test('review queue: staff only, oldest first, paginated', async () => {
  for (let i = 0; i < 5; i++) qids.push((await call(content.app, 'POST', '/api/v2/management/questions', setter, mcq(`Q${i} what is |a.b|?`, 1 + (i % 4), 1 + (i % 2)))).body.id);
  assert.equal((await call(content.app, 'GET', '/api/v2/management/questions/review-queue', learner)).status, 403);
  const p1 = await call(content.app, 'GET', '/api/v2/management/questions/review-queue?limit=3', reviewer);
  assert.equal(p1.status, 200); assert.equal(p1.body.items.length, 3); assert.ok(p1.body.next);
  assert.equal(p1.body.items[0].id, qids[0]); assert.equal(p1.body.items[0].options.length, 4);
  assert.equal(p1.body.items[0].options.filter((o: any) => o.isCorrect).length, 1, 'reviewers see the key');
  const p2 = await call(content.app, 'GET', `/api/v2/management/questions/review-queue?limit=3&after=${p1.body.next}`, reviewer);
  assert.deepEqual(p2.body.items.map((q: any) => q.id), qids.slice(3)); assert.equal(p2.body.next, null);
  const byTopic = await call(content.app, 'GET', '/api/v2/management/questions/review-queue?topicId=2', reviewer);
  assert.equal(byTopic.body.items.length, 2);
  // the list says why a question is there
  assert.equal(p1.body.items[0].review_note, null);
  await call(content.app, 'POST', `/api/v2/management/questions/${qids[0]}/review`, reviewer, { decision: 'request_changes', version: 1, note: 'The key looks wrong' });
  assert.deepEqual((await call(content.app, 'GET', '/api/v2/management/questions/review-queue?status=draft', reviewer)).body.items.map((q: any) => [q.id, q.review_note]), [[qids[0], 'The key looks wrong']]);
  // the key in one step: another one is a new version, the same one is only confirmed
  const key = (id: string, correct: number, version = 1, who = reviewer) => call(content.app, 'POST', `/api/v2/management/questions/${id}/key`, who, { correct, version });
  const right = p1.body.items[1].options.find((o: any) => o.isCorrect).position; const other = right === 1 ? 2 : 1;
  assert.deepEqual([(await key(qids[1]!, other, 1, learner)).status, (await key(qids[1]!, 6)).body.error, (await key(qids[1]!, other, 9)).body.error], [403, 'no_such_option', 'version_changed']);
  assert.deepEqual((await key(qids[1]!, other)).body, { id: qids[1], status: 'approved', version: 2, correct: other });
  assert.equal((await key(qids[2]!, p1.body.items[2].options.find((o: any) => o.isCorrect).position)).body.version, 1);
  const seen = (await call(content.app, 'GET', `/api/v2/management/questions/${qids[1]}`, reviewer)).body;
  assert.deepEqual([seen.approved_version, seen.options.filter((o: any) => o.isCorrect).map((o: any) => o.position), seen.reviews[0].note], [2, [other], `The key was changed from ${'ABCD'[right - 1]} to ${'ABCD'[other - 1]}.`]);
  assert.equal((await key(qids[1]!, right, 2)).status, 404, 'it is no longer in the list');
  for (const id of [qids[0], qids[3], qids[4]]) await call(content.app, 'POST', `/api/v2/management/questions/${id}/review`, reviewer, { decision: 'approve', version: 1 });
  assert.equal((await call(content.app, 'GET', '/api/v2/management/questions/review-queue', reviewer)).body.items.length, 0);
});

test('curriculum read is public and counts approved questions per topic', async () => {
  const s = await call(content.app, 'GET', '/api/v2/curriculum/subjects');
  assert.equal(s.status, 200); assert.deepEqual(s.body.subjects.map((x: any) => [x.code, x.chapters]), [['chemistry', 0], ['physics', 2]]);
  const c = await call(content.app, 'GET', '/api/v2/curriculum/subjects/1/chapters');
  assert.deepEqual(c.body.chapters.map((x: any) => x.code), ['vectors', 'motion']);
  const vectors = c.body.chapters[0];
  assert.deepEqual(vectors.topics.map((t: any) => [t.code, t.approvedQuestions]), [['cross', 2], ['dot', 3]]);
  assert.deepEqual(c.body.chapters[1].topics.map((t: any) => t.approvedQuestions), [0]);
  assert.equal((await call(content.app, 'GET', '/api/v2/curriculum/subjects/99/chapters')).status, 404);
  assert.equal((await call(content.app, 'GET', '/api/v2/curriculum/subjects/abc/chapters')).status, 400);
});

test('edit: keeps a revision, bumps version, sends back to review; reviewers cannot edit', async () => {
  const id = qids[0];
  assert.equal((await call(content.app, 'PUT', `/api/v2/management/questions/${id}`, reviewer, mcq('Q0 edited', 2))).status, 403);
  const r = await call(content.app, 'PUT', `/api/v2/management/questions/${id}`, setter, { ...mcq('Q0 edited: what is |a.b|?', 2), note: 'fixed key' });
  assert.equal(r.status, 200); assert.deepEqual([r.body.version, r.body.status], [2, 'in_review']);
  const d = await call(content.app, 'GET', `/api/v2/management/questions/${id}`, reviewer);
  assert.equal(d.body.stem, 'Q0 edited: what is |a.b|?'); assert.equal(d.body.options.find((o: any) => o.isCorrect).position, 2);
  assert.equal(d.body.revisions.length, 1); assert.equal(d.body.revisions[0].version, 1); assert.equal(d.body.revisions[0].note, 'fixed key');
  const { rows: [rev] } = await lite.query<any>(`SELECT snapshot FROM content.question_revisions WHERE question_id = $1`, [id]);
  assert.equal(rev.snapshot.stem, 'Q0 what is |a.b|?'); assert.equal(rev.snapshot.options.find((o: any) => o.isCorrect).position, 1);
  const dup = await call(content.app, 'PUT', `/api/v2/management/questions/${id}`, setter, mcq('Q1 what is |a.b|?', 2));
  assert.equal(dup.status, 409, 'cannot edit into a duplicate of another live question');
  assert.equal((await call(content.app, 'PUT', `/api/v2/management/questions/${randomUUID()}`, setter, mcq('x', 1))).status, 404);
  // the edit made version 2; approving the version the reviewer did not read is refused
  assert.equal((await call(content.app, 'POST', `/api/v2/management/questions/${id}/review`, reviewer, { decision: 'approve', version: 1 })).body.error, 'version_changed');
  assert.equal((await call(content.app, 'POST', `/api/v2/management/questions/${id}/review`, reviewer, { decision: 'approve', version: 2 })).status, 200);
});

let liveExam: string;
test('a question in a scheduled exam is locked against edits', async () => {
  const ex = await call(content.app, 'POST', '/api/v2/management/exams', lead, { slug: 'today-live', title: 'Today', categorySlug: 'daily_live',
    institutionCode: 'DU', opensAt: new Date(Date.now() - 60_000).toISOString(), closesAt: new Date(Date.now() + 3_600_000).toISOString(),
    durationSec: 1800, questionIds: qids.slice(0, 4) });
  liveExam = ex.body.id;
  assert.equal((await call(content.app, 'POST', `/api/v2/management/exams/${liveExam}/publish`, lead)).status, 200);
  const r = await call(content.app, 'PUT', `/api/v2/management/questions/${qids[1]}`, setter, mcq('Q1 changed after publish', 1));
  assert.equal(r.status, 409); assert.equal(r.body.error, 'in_active_exam');
  assert.equal((await call(content.app, 'PUT', `/api/v2/management/questions/${qids[4]}`, setter, mcq('Q4 not in any exam', 3))).status, 200);
  await pump();
});

test('feed views: today shows the live exam; past shows closed exams with my result', async () => {
  const today = await call(assessment.app, 'GET', '/api/v2/exams/feed?view=today');
  assert.deepEqual(today.body.exams.map((e: any) => [e.id, e.state]), [[liveExam, 'live']]);
  assert.equal((await call(assessment.app, 'GET', '/api/v2/exams/feed?view=past')).body.exams.length, 0);
  const a = await call(assessment.app, 'POST', `/api/v2/exams/${liveExam}/attempts`, learner);
  await call(assessment.app, 'POST', `/api/v2/attempts/${a.body.attemptId}/submit`, learner, { answers: [1, 2, 3, 4], answerMs: [900, 900, 900, 900] }, { 'idempotency-key': 'submit-feed-1' });
  while (await assessment.workOnce());
  clockOffset = 2 * 3_600_000;                       // the exam has closed
  try {
    assert.equal((await call(assessment.app, 'GET', '/api/v2/exams/feed?view=today')).body.exams.length, 0);
    const anon = await call(assessment.app, 'GET', '/api/v2/exams/feed?view=past');
    assert.equal(anon.body.exams[0].id, liveExam); assert.equal(anon.body.exams[0].mine, null);
    const mine = await call(assessment.app, 'GET', '/api/v2/exams/feed?view=past', learner);
    assert.equal(mine.body.exams[0].mine.status, 'graded'); assert.equal(typeof mine.body.exams[0].mine.score, 'number');
    assert.equal((await call(assessment.app, 'GET', '/api/v2/exams/feed?view=past&days=1', learner)).body.exams.length, 1);
    assert.equal((await call(assessment.app, 'GET', '/api/v2/exams/feed?view=bogus')).status, 400);
  } finally { clockOffset = 0; }
});
