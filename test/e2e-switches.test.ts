// 23 Dec: 11 of the 12 emergency switches in admin did nothing. The server refuses now what a switched-off part would begin.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb } from '../packages/platform/src/db.ts';
import { memoryBus } from '../packages/platform/src/events.ts';
import { toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { piiFromEnv } from '../packages/platform/src/pii.ts';
import { FEATURES, OFF_KEY, featureOf, isOff, offList, switchesFrom } from '../packages/platform/src/switches.ts';
import { createIdentity } from '../services/identity/src/app.ts';
import { createProgress } from '../services/progress/src/app.ts';
import { createBattle } from '../services/battle/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);
const call = async (app: any, method: string, url: string, auth?: string, body?: unknown) => {
  const r = await app.inject({ method, url, payload: body as any, headers: auth ? { authorization: `Bearer ${auth}` } : {} }); return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
const redis = new Map<string, string>(); let broken = false;
const kv = { get: async (k: string) => { if (broken) throw new Error('redis is away'); return redis.get(k) ?? null; }, set: async (k: string, v: string) => { if (broken) throw new Error('redis is away'); redis.set(k, v); return 'OK'; } } as any;
const fresh = () => switchesFrom(() => kv.get(OFF_KEY));
let lite: PGlite; let identity: any, progress: any, battle: any, admin: string;
const set = async (features: Record<string, unknown>) => { const r = await call(identity.app, 'PUT', '/api/v2/management/app-config/features', admin, { value: features, isPublic: true }); fresh(); return r; };

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } }); const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  const bus = memoryBus(); identity = createIdentity({ db: pgliteDb(lite, 'identity'), verify, bus, kv, pii: piiFromEnv({}) });
  progress = createProgress({ db: pgliteDb(lite, 'progress'), bus, verify }); battle = createBattle({ db: pgliteDb(lite, 'battle'), bus, verify });
  admin = await token(randomUUID(), 'admin'); fresh();
});
after(() => switchesFrom(null));

test('what each switch stops, and what goes on', () => {
  const id = randomUUID(); const begins: Record<string, string[]> = {
    exams: [`POST exams/${id}/attempts`], questionBank: ['POST practice/sessions', 'GET questions?topicId=1'], aiBhaiya: ['POST ai/conversations', `POST ai/conversations/${id}/messages`],
    leaderboard: ['GET leaderboard/overall', `GET exams/${id}/leaderboard`, 'GET me/league'], mistakeVault: ['GET me/vault', 'GET me/vault/summary', 'GET me/review/due?limit=5'],
    studyPlan: ['GET me/plan', 'POST start-test', 'POST milestone-checks'], mentorSupport: ['POST mentor/requests'], omrScanner: ['POST omr-packs/generate', 'GET omr-packs/P404-ABC123'],
    billingCheckout: ['POST billing/checkout', 'POST billing/coupons/check'], community: ['GET community/circles', `POST community/circles/${id}/join`, 'POST community/challenges'] };
  const ask = (s: string) => { const [m, u] = s.split(' '); return featureOf(m, `/api/v2/${u}`); };
  for (const [f, list] of Object.entries(begins)) for (const s of list) assert.equal(ask(s), f, s);
  assert.deepEqual(FEATURES.filter((f) => !begins[f]), ['battles', 'registration'], 'these two are checked in their own service');
  for (const s of [`PUT attempts/${id}/answers`, `POST attempts/${id}/submit`, `GET attempts/${id}`, `POST practice/sessions/${id}/submit`, `POST billing/payments/${id}/manual`, 'GET billing/me',
    `GET ai/conversations/${id}`, `POST mentor/requests/${id}/messages`, 'GET omr-packs/my-history', 'GET me', 'GET exams/feed', 'GET me/today', 'POST management/questions', `POST start-test/${id}/x`]) assert.equal(ask(s), null, s);
  assert.deepEqual(offList({ exams: false, battles: true, unknown: false }), ['exams']);
});

test('switched off in admin: refused with a reason, everywhere else as before; switched on again it works', async () => {
  const learner = await token(randomUUID());
  assert.equal((await call(progress.app, 'GET', '/api/v2/me/vault', learner)).status, 200);
  assert.equal((await set({ mistakeVault: false, exams: true })).status, 200);
  const no = await call(progress.app, 'GET', '/api/v2/me/vault', learner); assert.deepEqual([no.status, no.body.error], [403, 'feature_off']);
  assert.equal((await call(progress.app, 'GET', '/api/v2/me/today', learner)).status, 200);
  assert.equal((await call(identity.app, 'GET', '/api/v2/app/bootstrap')).body.config.features.mistakeVault, false, 'the app is told');
  await set({ mistakeVault: true }); assert.equal((await call(progress.app, 'GET', '/api/v2/me/vault', learner)).status, 200);
});

test('duels: no new one begins', async () => {
  const got: any[] = []; const send = (m: object) => { got.push(m); };
  await set({ battles: false }); for (const m of [{ type: 'QUEUE' }, { type: 'CREATE_ROOM' }, { type: 'JOIN_ROOM', pin: '123456' }]) await battle.handle(randomUUID(), send, m);
  assert.deepEqual(got.map((m) => [m.type, m.code]), Array(3).fill(['ERROR', 'feature_off'])); await set({ battles: true });
});

test('sign-ups: a new learner is refused, one who is already in can still change the profile', async () => {
  const old = await token(randomUUID()), late = await token(randomUUID()); const profile = { displayName: 'A Learner', curriculum: 'nctb_bangla', hscBatch: 2026 };
  assert.equal((await call(identity.app, 'PUT', '/api/v2/me/profile', old, profile)).status, 200); await set({ registration: false });
  const no = await call(identity.app, 'PUT', '/api/v2/me/profile', late, profile); assert.deepEqual([no.status, no.body.error], [403, 'feature_off']);
  assert.equal((await call(identity.app, 'PUT', '/api/v2/me/profile', old, { ...profile, displayName: 'New Name' })).status, 200);
  await set({ registration: true }); assert.equal((await call(identity.app, 'PUT', '/api/v2/me/profile', late, profile)).status, 200);
});

test('a typo is refused; without Redis nothing is off and a change says that it did not get through; a restart brings the list back', async () => {
  for (const bad of [{ exam: false }, { exams: 'no' }, 'off']) assert.equal((await set(bad as any)).status, 400);
  await set({ community: false }); assert.equal(await isOff('community'), true);
  broken = true; fresh(); assert.equal(await isOff('community'), false); assert.equal((await set({ community: true })).status, 503); broken = false;
  redis.clear(); await set({ omrScanner: false }); redis.clear(); fresh(); assert.equal(await isOff('omrScanner'), false);
  await identity.syncStaffState(); fresh(); assert.equal(await isOff('omrScanner'), true);
});
