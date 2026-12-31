// Analytics parity: opt-in consent with a versioned policy, consented app-open events (deleted on withdrawal),
// profile edits no longer reset consent, my submission analytics, notification tracking, client log sink.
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
import { createIdentity } from '../services/identity/src/app.ts';
import { createProgress } from '../services/progress/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);
let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus();
let content: any, assessment: any, identity: any, progress: any;
const SVC = ['content', 'assessment', 'identity', 'progress'];
async function pump() { for (let i = 0; i < 6; i++) { let n = 0; for (const s of SVC) n += await relayOnce(dbs[s], bus); n += await bus.drain(); if (!n) return; } }
async function call(app: any, method: string, url: string, auth?: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await app.inject({ method, url, payload: body as any, headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...headers } });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}
const n = async (sql: string, p: unknown[]) => (await lite.query<any>(sql, p)).rows[0].n;
const A = randomUUID(), B = randomUUID();
let a: string, b: string, lead: string; const logs: any[] = [];
before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of SVC) dbs[s] = pgliteDb(lite, s);
  content = createContent({ db: dbs.content, verify });
  assessment = createAssessment({ db: dbs.assessment, kv: memoryKv(), bus, verify });
  identity = createIdentity({ db: dbs.identity, verify, bus });
  progress = createProgress({ db: dbs.progress, bus, verify });
  for (const lvl of ['info', 'warn', 'error'] as const) { const orig = progress.app.log[lvl].bind(progress.app.log); progress.app.log[lvl] = (o: any, m?: string) => { if (o?.client) logs.push(o); return orig(o, m); }; }
  [a, b, lead] = await Promise.all([token(A), token(B), token(randomUUID(), 'content_lead')]);
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('physics', 'Physics');
    INSERT INTO content.chapters (subject_id, code, name) VALUES (1, 'p', 'P'); INSERT INTO content.topics (chapter_id, code, name) VALUES (1, 'a', 'A');
    INSERT INTO content.exam_categories VALUES ('daily_live', 'Daily Live', 'home_hero', true, 1, 0);`);
});

test('consent: opt-in, versioned, a profile edit no longer resets it, withdrawal deletes events', async () => {
  assert.equal((await call(identity.app, 'PUT', '/api/v2/me/analytics-consent', a, { enabled: true })).body.error, 'not_onboarded');
  await call(identity.app, 'PUT', '/api/v2/me/profile', a, { displayName: 'Anika' }); await pump();
  assert.equal((await call(identity.app, 'GET', '/api/v2/me/analytics-consent', a)).body.enabled, false, 'off by default');
  assert.deepEqual((await call(progress.app, 'POST', '/api/v2/me/events/app-open', a, { deviceType: 'android' })).body, { accepted: false, reason: 'no_consent' });
  assert.equal((await call(identity.app, 'PUT', '/api/v2/me/analytics-consent', a, { enabled: true, extra: 1 })).status, 400, 'strict body');
  await call(identity.app, 'PUT', '/api/v2/me/analytics-consent', a, { enabled: true }); await pump();
  const c = await call(identity.app, 'GET', '/api/v2/me/analytics-consent', a);
  assert.deepEqual([c.body.enabled, c.body.policyVersion, c.body.needsReconsent], [true, c.body.currentPolicyVersion, false]);
  await call(identity.app, 'PUT', '/api/v2/me/profile', a, { displayName: 'Anika R.' }); await pump();
  assert.equal((await call(identity.app, 'GET', '/api/v2/me/analytics-consent', a)).body.enabled, true, 'name change kept consent');
  assert.equal((await call(progress.app, 'POST', '/api/v2/me/events/app-open', a, { deviceType: 'android', appVersion: '2.4.1+77', locale: 'bn-bd' })).body.accepted, true);
  assert.equal((await call(progress.app, 'POST', '/api/v2/me/events/app-open', a, { appVersion: 'latest' })).status, 400);
  assert.equal(await n(`SELECT count(*)::int n FROM progress.learner_events WHERE user_id = $1`, [A]), 2, 'grant + app_open');
  for (let i = 0; i < 31; i++) await call(progress.app, 'POST', '/api/v2/me/events/app-open', a, {});
  assert.equal(await n(`SELECT count(*)::int n FROM progress.learner_events WHERE user_id = $1 AND name = 'app_open'`, [A]), 30, 'capped at 30 a minute');
  await call(identity.app, 'PUT', '/api/v2/me/profile', a, { displayName: 'Anika R.', analyticsConsent: false }); await pump();
  assert.equal(await n(`SELECT count(*)::int n FROM progress.learner_events WHERE user_id = $1`, [A]), 0, 'withdrawal deletes everything');
  assert.equal((await call(progress.app, 'POST', '/api/v2/me/events/app-open', a, {})).body.accepted, false);
  await call(identity.app, 'PUT', '/api/v2/me/profile', b, { displayName: 'Babu', analyticsConsent: true }); await pump();
  assert.equal((await call(progress.app, 'POST', '/api/v2/me/events/app-open', b, {})).body.accepted, true, 'consent at sign-up works too');
});

test('my submission analytics: rank among ranked candidates, percent, percentile, trend', async () => {
  const qs: string[] = [];
  for (let i = 0; i < 4; i++) qs.push((await call(content.app, 'POST', '/api/v2/management/questions', lead, { stem: `Q${i}`, topicId: 1, explanation: 'x',
    options: [1, 2, 3, 4].map((o) => ({ body: `${i}/${o}`, isCorrect: o === 1 })) })).body.id);
  for (const id of qs) await call(content.app, 'POST', `/api/v2/management/questions/${id}/review`, await token(randomUUID(), 'content_lead'), { decision: 'approve', version: 1 });
  const ex = await call(content.app, 'POST', '/api/v2/management/exams', lead, { slug: 'an-1', title: 'Analytics 1', categorySlug: 'daily_live', negativeMark: 0,
    opensAt: new Date(Date.now() - 60_000).toISOString(), closesAt: new Date(Date.now() + 3_600_000).toISOString(), durationSec: 600, questionIds: qs });
  await call(content.app, 'POST', `/api/v2/management/exams/${ex.body.id}/publish`, lead); await pump();
  for (const [tok, answers, key] of [[a, [1, 1, 1, 2], 'anlytc-a-1'], [b, [1, 1, 1, 1], 'anlytc-b-1']] as const) {
    const s = await call(assessment.app, 'POST', `/api/v2/exams/${ex.body.id}/attempts`, tok, undefined, { 'idempotency-key': key });
    await call(assessment.app, 'POST', `/api/v2/attempts/${s.body.attemptId}/submit`, tok, { answers, answerMs: [1000, 1000, 1000, 1000] }, { 'idempotency-key': key + '-s' });
  }
  while (await assessment.workOnce()) { /* grade */ }
  const r = await call(assessment.app, 'GET', '/api/v2/me/analytics/submissions', a);
  assert.equal(r.status, 200); const it = r.body.items[0];
  assert.deepEqual([it.title, it.score, it.maxScore, it.percent, it.rank, it.candidates, it.percentile], ['Analytics 1', 3, 4, 75, 2, 2, 0]);
  assert.deepEqual(r.body.totals, { exams: 1, correct: 3, wrong: 1, skipped: 0, averagePercent: 75, bestPercent: 75 });
  assert.equal((await call(assessment.app, 'GET', '/api/v2/me/analytics/submissions', b)).body.items[0].percentile, 100);
});

test('a notification can be marked read, and apps with the old event name are understood', async () => {
  const add = async () => (await lite.query<any>(`INSERT INTO progress.notifications (user_id, kind, title, body) VALUES ($1, 'x', 't', 'b') RETURNING id`, [B])).rows[0].id;
  const isRead = async (id: string) => (await lite.query<any>(`SELECT read_at FROM progress.notifications WHERE id = $1`, [id])).rows[0].read_at !== null;
  const [one, two] = [await add(), await add()];
  assert.equal((await call(progress.app, 'POST', `/api/v2/me/notifications/${one}/read`, a)).status, 404, 'somebody else\'s'); assert.equal(await isRead(one), false);
  assert.equal((await call(progress.app, 'POST', `/api/v2/me/notifications/${one}/read`, b)).status, 204); assert.equal(await isRead(one), true);
  assert.equal((await call(progress.app, 'POST', `/api/v2/me/notifications/${two}/events`, b, { event: 'tap' })).status, 202); assert.equal(await isRead(two), true);
  assert.equal((await call(progress.app, 'POST', '/api/v2/me/notifications/12/read', b)).status, 400);
});

test('notification events: own only, v1 names, opened marks read, once per event', async () => {
  const { rows: [nf] } = await lite.query<any>(`INSERT INTO progress.notifications (user_id, kind, title, body) VALUES ($1, 'x', 't', 'b') RETURNING id`, [B]);
  assert.equal((await call(progress.app, 'POST', `/api/v2/me/notifications/${nf.id}/events`, a, { event: 'opened' })).status, 404);
  for (const e of ['delivered', 'delivered', 'opened']) assert.equal((await call(progress.app, 'POST', `/api/v2/me/notifications/${nf.id}/events`, b, { event: e, appState: 'terminated' })).status, 202);
  const { rows } = await lite.query<any>(`SELECT event, app_state FROM progress.notification_events WHERE notification_id = $1 ORDER BY id`, [nf.id]);
  assert.deepEqual(rows.map((x) => [x.event, x.app_state]), [['delivered', 'killed'], ['tap', 'killed']]);
  assert.ok((await lite.query<any>(`SELECT read_at FROM progress.notifications WHERE id = $1`, [nf.id])).rows[0].read_at);
});

test('client logs: go to the service log, scrubbed, capped, signed out allowed', async () => {
  const jwt = await token(A);
  const r = await call(progress.app, 'POST', '/api/v2/telemetry/logs', undefined, { entries: [
    { level: 'error', message: `crash for rafi@example.com on 01712345678 with Bearer ${jwt}`, context: { token: jwt, screen: 'exam' }, appVersion: '2.4.1' }] });
  assert.equal(r.status, 202);
  const line = JSON.stringify(logs.at(-1));
  assert.ok(line.includes('[email]') && line.includes('[phone]') && !line.includes(jwt) && !line.includes('rafi@'), line);
  assert.equal((await call(progress.app, 'POST', '/api/v2/telemetry/logs', undefined, { entries: Array(51).fill({ level: 'info', message: 'x' }) })).status, 400);
  let last = 202;
  for (let i = 0; i < 5; i++) last = (await call(progress.app, 'POST', '/api/v2/telemetry/logs', undefined, { entries: Array(50).fill({ level: 'info', message: 'spam' }) })).status;
  assert.equal(last, 429, '200 entries a minute per address');
  assert.equal(await n(`SELECT count(*)::int n FROM progress.learner_events WHERE props::text LIKE '%crash%'`, []), 0, 'logs never stored in Postgres');
});
