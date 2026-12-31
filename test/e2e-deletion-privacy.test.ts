// What a learner is promised about their data: deleting the account removes the sign-in and the history, activity is
// recorded only with consent, and other learners see "Nusrat J.", never a full name.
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
import { createIdentity, supabaseDeleteUser } from '../services/identity/src/app.ts';
import { createContent } from '../services/content/src/app.ts';
import { createAssessment } from '../services/assessment/src/app.ts';
import { createProgress } from '../services/progress/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);
async function call(app: any, method: string, url: string, auth?: string, body?: unknown, extra: Record<string, string> = {}) {
  const r = await app.inject({ method, url, payload: body as any, headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...extra } });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}

let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus();
const SVC = ['identity', 'content', 'assessment', 'progress'];
async function pump() { for (let i = 0; i < 6; i++) { let n = 0; for (const s of SVC) n += await relayOnce(dbs[s], bus); n += await bus.drain(); if (!n) return; } }
const one = async (sql: string, p: unknown[] = []) => (await lite.query<any>(sql, p)).rows[0];
const count = async (table: string, id: string) => (await one(`SELECT count(*)::int n FROM ${table} WHERE user_id = $1`, [id])).n as number;

let identity: any, content: any, assessment: any, progress: any; let lead: string; let examId: string;
let providerDown = false; const removed: string[] = [];
async function learner(displayName = 'Nusrat Jahan Mim') {
  const id = randomUUID(); const t = await token(id);
  assert.equal((await call(identity.app, 'PUT', '/api/v2/me/profile', t, { displayName })).status, 200);
  await pump(); return { id, t };
}
/** One ranked exam and one practice session, both finished. */
async function studied(t: string) {
  const a = await call(assessment.app, 'POST', `/api/v2/exams/${examId}/attempts`, t); assert.equal(a.status, 201);
  await call(assessment.app, 'POST', `/api/v2/attempts/${a.body.attemptId}/submit`, t, { answers: Array(4).fill(3), answerMs: Array(4).fill(900) }, { 'idempotency-key': 'submit-exam-1' });
  for (let i = 0; i < 4; i++) await assessment.workOnce();
  const p = await call(assessment.app, 'POST', '/api/v2/practice/sessions', t, { mode: 'topic', topicId: 1, size: 5 }); assert.equal(p.status, 201, JSON.stringify(p.body));
  await pump();
}
const event = { events: [{ eventName: 'screen_viewed', screenName: 'home' }] };

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of SVC) dbs[s] = pgliteDb(lite, s);
  const kv = memoryKv();
  identity = createIdentity({ db: dbs.identity, bus, verify, kv,
    deleteAuthUser: async (id) => { if (providerDown) throw new Error('auth provider down'); removed.push(id); } });
  content = createContent({ db: dbs.content, verify });
  assessment = createAssessment({ db: dbs.assessment, kv, bus, verify });
  progress = createProgress({ db: dbs.progress, bus, verify });
  lead = await token(randomUUID(), 'content_lead');
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('physics', 'Physics');
    INSERT INTO content.chapters (subject_id, code, name) VALUES (1, 'p', 'P');
    INSERT INTO content.topics (chapter_id, code, name) VALUES (1, 'p1', 'P1');
    INSERT INTO content.exam_categories VALUES ('daily_live', 'Daily Live', 'home_hero', true, 1, 0);
    INSERT INTO content.books (external_book_id, slug, title, series_or_publisher, source_dataset) VALUES ('b1', 'scan-1', 'A scanned book', 'A publisher', 'test');`);
  const ids: string[] = [];
  for (let i = 0; i < 12; i++) {
    const q = await call(content.app, 'POST', '/api/v2/management/questions', lead,
      { stem: `Q-${i}`, topicId: 1, explanation: 'why', options: [1, 2, 3, 4].map((o) => ({ body: `Q-${i}/${o}`, isCorrect: o === 3 })) });
    ids.push(q.body.id); await call(content.app, 'POST', `/api/v2/management/questions/${q.body.id}/review`, await token(randomUUID(), 'content_lead'), { decision: 'approve', version: 1 });
  }
  examId = (await call(content.app, 'POST', '/api/v2/management/exams', lead, { slug: 'daily', title: 'Daily', categorySlug: 'daily_live', durationSec: 600,
    opensAt: new Date(Date.now() - 60_000).toISOString(), closesAt: new Date(Date.now() + 3_600_000).toISOString(), questionIds: ids.slice(0, 4) })).body.id;
  await call(content.app, 'POST', `/api/v2/management/exams/${examId}/publish`, lead);
  await pump();
});

test('deleting an account removes the sign-in, so the same Google account can start again', async () => {
  const { id, t } = await learner();
  assert.equal((await call(identity.app, 'DELETE', '/api/v2/me', t)).status, 202);
  await identity.removeSignIns();
  assert.deepEqual(removed.filter((x) => x === id), [id], 'removed once');
  assert.ok((await one(`SELECT auth_removed_at FROM identity.users WHERE id = $1`, [id])).auth_removed_at);
  await identity.removeSignIns();
  assert.equal(removed.filter((x) => x === id).length, 1, 'and never asked for again');
});

test('the auth provider being down does not stop a deletion; the sign-in goes on the next run', async () => {
  const { id, t } = await learner(); providerDown = true;
  try {
    assert.equal((await call(identity.app, 'DELETE', '/api/v2/me', t)).status, 202);
    await identity.removeSignIns();
    assert.equal((await one(`SELECT status, auth_removed_at FROM identity.users WHERE id = $1`, [id])).auth_removed_at, null);
  } finally { providerDown = false; }
  await identity.removeSignIns();
  assert.ok(removed.includes(id));
});

test('someone who still works on a portal keeps their sign-in and is told why', async () => {
  const { id, t } = await learner('Staff Person');
  await lite.query(`INSERT INTO identity.staff_members (user_id, role, is_active) VALUES ($1, 'support', true)`, [id]);
  const r = await call(identity.app, 'DELETE', '/api/v2/me', t);
  assert.deepEqual([r.status, r.body.error], [409, 'staff_account']);
  await lite.query(`UPDATE identity.users SET status = 'deleted', deleted_at = now() WHERE id = $1`, [id]);   // deleted before this rule
  await identity.removeSignIns();
  assert.ok(!removed.includes(id), 'an active staff sign-in is never removed');
});

test('practice history goes with the account; an exam result stays without a name', async () => {
  const { id, t } = await learner(); await studied(t);
  assert.deepEqual([await count('assessment.practice_sessions', id), await count('assessment.attempts', id)], [1, 1]);
  await call(identity.app, 'DELETE', '/api/v2/me', t); await pump();
  assert.equal(await count('assessment.practice_sessions', id), 0);
  assert.equal(await count('assessment.attempts', id), 1, "removing it would change everyone else's rank");
  assert.equal(await count('assessment.learner_names', id), 0);
});

test('activity is recorded only with consent, and goes when consent or the account goes', async () => {
  const { id, t } = await learner();
  const consent = async (granted: boolean) => { await call(identity.app, 'PUT', '/api/v2/me/consents/analytics', t, { granted }); await pump(); };
  const send = async () => (await call(progress.app, 'POST', '/api/v2/telemetry/events', t, event)).body;
  assert.deepEqual(await send(), { accepted: 0, reason: 'no_consent' });
  assert.equal(await count('progress.learner_behavior_events', id), 0);
  await consent(true); assert.equal((await send()).accepted, 1);
  await consent(false); assert.equal(await count('progress.learner_behavior_events', id), 0, 'withdrawn: what was kept is removed');
  await consent(true); await send();
  await call(identity.app, 'DELETE', '/api/v2/me', t); await pump();
  assert.equal(await count('progress.learner_behavior_events', id), 0, 'deleted with the account');
});

test('leaderboards need a sign-in and show a first name and an initial; staff still see the full name', async () => {
  const { id, t } = await learner(); await studied(t);
  for (const url of [`/api/v2/exams/${examId}/leaderboard`, '/api/v2/leaderboard/overall']) {
    assert.equal((await call(assessment.app, 'GET', url)).status, 401, url);
    const mine = (await call(assessment.app, 'GET', url, t)).body.entries.find((e: any) => e.userId === id);
    assert.equal(mine.name, 'Nusrat M.', url);
  }
  const staffView = await call(assessment.app, 'GET', `/api/v2/management/exams/${examId}/telemetry`, lead);
  assert.equal(staffView.body.leaderboard.find((e: any) => e.userId === id).name, 'Nusrat Jahan Mim');
});

test('the list of source books is for content staff', async () => {
  const { t } = await learner();
  assert.deepEqual([(await call(content.app, 'GET', '/api/v2/books')).status, (await call(content.app, 'GET', '/api/v2/books', t)).status], [401, 403]);
  assert.equal((await call(content.app, 'GET', '/api/v2/books', lead)).body.books.length, 1);
});

test('the provider call: gone counts as done, and a blocked delete falls back to a soft one', async () => {
  const seen: { method?: string; body: any }[] = []; const answers = [404, 500, 200, 500, 500];
  const fake = (async (_u: string, init: RequestInit) => { seen.push({ method: init.method, body: JSON.parse(String(init.body)) }); return new Response('{}', { status: answers.shift()! }); }) as typeof fetch;
  const del = supabaseDeleteUser('https://auth.example.test', 'sb_secret_test', fake);
  await del('u1'); assert.equal(seen.length, 1);
  await del('u2'); assert.deepEqual(seen.slice(1).map((s) => [s.method, s.body.should_soft_delete]), [['DELETE', false], ['DELETE', true]]);
  await assert.rejects(del('u3'), /500/);
});
