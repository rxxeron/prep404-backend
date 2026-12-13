// Teachers and mentors: apply → staff approve; classes joined by code with consent; exam and topic assignments filled
// from graded events (each source once); a teacher sees only active members; leaving deletes results; deletion.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb } from '../packages/platform/src/db.ts';
import { memoryBus, relayOnce } from '../packages/platform/src/events.ts';
import { toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { createCommunity } from '../services/community/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string, guest = false) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {}, is_anonymous: guest })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);
let lite: PGlite; const bus = memoryBus(); let c: any; const clock = Date.parse('2026-12-12T10:00:00Z');
const call = async (method: string, url: string, auth?: string, body?: unknown) => {
  const r = await c.app.inject({ method, url, payload: body as any, headers: auth ? { authorization: `Bearer ${auth}` } : {} });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
const publish = async (topic: string, payload: unknown) => { await lite.query(`INSERT INTO community.outbox (topic, aggregate_id, payload) VALUES ($1, $2, $3)`,
  [topic, randomUUID(), JSON.stringify(payload)]); await relayOnce(pgliteDb(lite, 'community'), bus); await bus.drain(); };
const T = randomUUID(), M = randomUUID(), S = [randomUUID(), randomUUID(), randomUUID()], EXAM = randomUUID();
let teacher: string, mentorTok: string, admin: string, guest: string, st: string[];
const at = (min: number) => new Date(clock + min * 60_000).toISOString();
const graded = (u: string, correct: number, wrong: number, id = randomUUID()) => ({ attemptId: id, examId: EXAM, userId: u, isRanked: true, score: correct - wrong * 0.25,
  correct, wrong, skipped: 0, gradedAt: at(30), durationMs: 600_000, items: [] });
const practice = (u: string, items: [number, boolean][], id = randomUUID()) => ({ sessionId: id, userId: u, mode: 'topic', correct: 0, wrong: 0, skipped: 0,
  gradedAt: at(30), durationMs: 1000, items: items.map(([topicId, ok]) => ({ questionId: randomUUID(), version: 1, topicId, chosen: ok ? 1 : 2, correctOption: 1, ms: 1 })) });

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  c = createCommunity({ db: pgliteDb(lite, 'community'), bus, verify, now: () => new Date(clock) });
  [teacher, mentorTok, admin, guest] = await Promise.all([token(T), token(M), token(randomUUID(), 'admin'), token(randomUUID(), undefined, true)]);
  st = await Promise.all(S.map((u) => token(u)));
  for (const [i, u] of S.entries()) await publish('user.registered', { userId: u, displayName: ['Nusrat Jahan', 'Rafi', 'Tanvir'][i] });
  await publish('exam.published', { examId: EXAM, version: 1, slug: 'mock-1', title: 'Mock 1', categorySlug: 'mock', institutionCode: null, isRanked: true,
    maxAttempts: 2, opensAt: at(-60), closesAt: at(600), durationSec: 3600, marksPerCorrect: 1, negativeMark: 0.25, shuffleOptions: true, isPublic: false,
    items: [], dynamic: { blueprintCode: 'du-ka', sections: [{ subjectCode: 'physics', count: 10 }] } });
});

test('apply and approval: not usable until approved; guests cannot apply; staff decide with a reason', async () => {
  assert.equal((await call('POST', '/api/v2/teaching/classes', teacher, { name: 'Physics A' })).status, 403);
  assert.equal((await call('POST', '/api/v2/educators/apply', guest, { role: 'teacher', displayName: 'Guest' })).status, 403);
  assert.equal((await call('POST', '/api/v2/educators/apply', teacher, { role: 'teacher', displayName: 'Mr Karim', subjects: ['physics'] })).status, 201);
  assert.equal((await call('POST', '/api/v2/educators/apply', teacher, { role: 'teacher', displayName: 'Again' })).body.error, 'already_applied');
  await call('POST', '/api/v2/educators/apply', mentorTok, { role: 'mentor', displayName: 'Ms Lina', languages: ['bn', 'en'] });
  assert.equal((await call('GET', '/api/v2/management/educators', teacher)).status, 403);
  assert.equal((await call('GET', '/api/v2/management/educators', admin)).body.items.length, 2);
  assert.equal((await call('POST', `/api/v2/management/educators/${M}/mentor/decide`, admin, { status: 'rejected' })).body.error, 'reason_required');
  for (const [u, r] of [[T, 'teacher'], [M, 'mentor']]) assert.equal((await call('POST', `/api/v2/management/educators/${u}/${r}/decide`, admin, { status: 'approved' })).body.status, 'approved');
  assert.deepEqual((await call('GET', '/api/v2/educators/me', teacher)).body.roles.map((r: any) => r.status), ['approved']);
});

let classId: string, code: string;
test('classes: join by code with consent, no guests, removed students cannot rejoin', async () => {
  const r = await call('POST', '/api/v2/teaching/classes', teacher, { name: 'Physics A', subject: 'physics', track: 'engineering' });
  assert.equal(r.status, 201); classId = r.body.id; code = r.body.joinCode; assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/);
  assert.equal((await call('POST', '/api/v2/classes/join', st[0], { code })).status, 400, 'consent is required');
  assert.equal((await call('POST', '/api/v2/classes/join', guest, { code, agreeToShareResults: true })).status, 403);
  for (const t of st) assert.equal((await call('POST', '/api/v2/classes/join', t, { code: code.toLowerCase(), agreeToShareResults: true })).body.teacher, 'Mr Karim');
  assert.equal((await call('POST', `/api/v2/teaching/classes/${classId}/students/${S[2]}/remove`, teacher)).status, 200);
  assert.equal((await call('POST', '/api/v2/classes/join', st[2], { code, agreeToShareResults: true })).status, 403);
  assert.equal((await call('GET', `/api/v2/teaching/classes/${classId}`, mentorTok)).status, 403, 'only the class teacher');
  assert.equal((await call('GET', `/api/v2/teaching/classes/${classId}`, teacher)).body.students.length, 2);
});

let examA: string, topicA: string;
test('assignments: results from graded events, first exam attempt counts, practice adds up once per session', async () => {
  examA = (await call('POST', `/api/v2/teaching/classes/${classId}/assignments`, teacher, { kind: 'exam', title: 'Mock 1', examId: EXAM })).body.id;
  topicA = (await call('POST', `/api/v2/teaching/classes/${classId}/assignments`, teacher, { kind: 'topic_practice', title: 'Vectors', topicIds: [7], questionTarget: 5, dueAt: at(300) })).body.id;
  assert.ok(examA && topicA);
  assert.equal((await call('POST', `/api/v2/teaching/classes/${classId}/assignments`, teacher, { kind: 'topic_practice', title: 'Past', topicIds: [7], questionTarget: 5, dueAt: at(-5) })).body.error, 'bad_due');
  const first = graded(S[0], 8, 2);
  await publish('attempt.graded', first); await publish('attempt.graded', first); await publish('attempt.graded', graded(S[0], 10, 0));
  await publish('attempt.graded', graded(S[2], 9, 0));       // removed student: not counted
  const p = practice(S[1], [[7, true], [7, true], [7, false], [9, true]]);
  await publish('practice.graded', p); await publish('practice.graded', { ...p });
  let r = (await call('GET', `/api/v2/teaching/assignments/${topicA}/results`, teacher)).body.results;
  assert.deepEqual(r.find((x: any) => x.user_id === S[1]), { ...r.find((x: any) => x.user_id === S[1]), answered: 3, correct: 2, completed_at: null });
  await publish('practice.graded', practice(S[1], [[7, true], [7, true]]));
  r = (await call('GET', `/api/v2/teaching/assignments/${topicA}/results`, teacher)).body.results;
  assert.equal(r.find((x: any) => x.user_id === S[1]).answered, 5); assert.ok(r.find((x: any) => x.user_id === S[1]).completed_at);
  const e = (await call('GET', `/api/v2/teaching/assignments/${examA}/results`, teacher)).body.results;
  assert.equal(e.length, 2, 'only active members');
  assert.deepEqual([e[0].user_id, e[0].correct, e[0].accuracy], [S[0], 8, 80]);
  const mine = (await call('GET', '/api/v2/classes', st[0])).body.classes[0];
  assert.equal(mine.assignments.find((a: any) => a.id === examA).correct, 8);
});

test('leaving deletes that class\'s results; exam cancellation cancels the assignment', async () => {
  assert.equal((await call('POST', `/api/v2/classes/${classId}/leave`, st[0])).status, 200);
  assert.equal((await lite.query(`SELECT 1 FROM community.assignment_results WHERE learner_id = $1`, [S[0]])).rows.length, 0);
  assert.equal((await call('GET', `/api/v2/teaching/assignments/${examA}/results`, teacher)).body.results.length, 1);
  await publish('exam.cancelled', { examId: EXAM, reason: 'leak', version: 2 });
  assert.ok((await call('GET', `/api/v2/teaching/assignments/${examA}/results`, teacher)).body.assignment.cancelledAt);
});

test('mentors: an approved mentor can claim requests; suspension removes access', async () => {
  await call('POST', '/api/v2/mentor/requests', st[1], { subject: 'physics', message: 'How do I resolve vectors into parts?' });
  assert.equal((await call('GET', '/api/v2/management/mentor/requests', mentorTok)).status, 200);
  assert.equal((await call('GET', '/api/v2/management/mentor/requests', teacher)).status, 403);
  await call('POST', `/api/v2/management/educators/${M}/mentor/decide`, admin, { status: 'suspended', reason: 'complaint' });
  assert.equal((await call('GET', '/api/v2/management/mentor/requests', mentorTok)).status, 403);
});

test('deleting a teacher removes their classes and results; deleting a student removes theirs', async () => {
  await publish('user.deleted', { userId: S[1] });
  assert.equal((await lite.query(`SELECT 1 FROM community.assignment_results WHERE learner_id = $1`, [S[1]])).rows.length, 0);
  await publish('user.deleted', { userId: T });
  for (const t of ['classes', 'assignments', 'class_members', 'educators'])
    assert.equal((await lite.query(`SELECT 1 FROM community.${t} ${t === 'educators' ? `WHERE user_id = '${T}'` : ''}`)).rows.length, 0, t);
});
