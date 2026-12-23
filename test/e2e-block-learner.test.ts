// Blocking a learner: refused by every service on the next request, reversible, recorded, and never locks out staff.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb, type Db } from '../packages/platform/src/db.ts';
import { memoryKv } from '../packages/platform/src/kv.ts';
import { memoryBus } from '../packages/platform/src/events.ts';
import { blockChecked, toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { piiFromEnv } from '../packages/platform/src/pii.ts';
import { createIdentity } from '../services/identity/src/app.ts';
import { createProgress } from '../services/progress/src/app.ts';
import { createBattle } from '../services/battle/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const kv = memoryKv(); let redisDown = false;
const raw: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const down = () => { if (redisDown) throw new Error('redis down'); };
const verify = blockChecked(raw, async (k) => { down(); return kv.get(k); });
const guarded = { get: async (k: string) => { down(); return kv.get(k); }, set: async (k: string, v: string) => { down(); return kv.set(k, v); } };
const token = (sub: string, role?: string) => new SignJWT({ app_metadata: role ? { prep404_staff_role: role } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);
async function call(app: any, method: string, url: string, auth: string, body?: unknown) {
  const r = await app.inject({ method, url, payload: body as any, headers: { authorization: `Bearer ${auth}` } });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}

const L1 = randomUUID(), L2 = randomUUID(), S1 = randomUUID();
let lite: PGlite, identity: any, progress: any, battle: any, admin: string, support: string, l1: string, l2: string;
const db = (s: string): Db => pgliteDb(lite, s);
const change = (id: string, status: string, who = admin, reason = 'cheating in a ranked exam') =>
  call(identity.app, 'POST', `/api/v2/management/learners/${id}/status`, who, { status, reason });

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  const bus = memoryBus();
  identity = createIdentity({ db: db('identity'), verify, bus, pii: piiFromEnv({}), kv: guarded } as any);
  progress = createProgress({ db: db('progress'), bus, verify });
  battle = createBattle({ db: db('battle'), kv, bus, verify } as any);
  [admin, support, l1, l2] = await Promise.all([token(randomUUID(), 'admin'), token(randomUUID(), 'support'), token(L1), token(L2)]);
  for (const [t, displayName] of [[l1, 'Mitu'], [l2, 'Rafi']]) await call(identity.app, 'PUT', '/api/v2/me/profile', t, { displayName });
  await lite.exec(`INSERT INTO identity.users (id) VALUES ('${S1}'); INSERT INTO identity.staff_members (user_id, role) VALUES ('${S1}', 'reviewer');`);
});

test('a block takes effect in every service at once, and unblocking restores the account', async () => {
  assert.equal((await call(progress.app, 'GET', '/api/v2/me/progress', l1)).status, 200);
  assert.deepEqual((await change(L1, 'suspended')).body, { userId: L1, status: 'suspended' });
  for (const [app, url] of [[identity.app, '/api/v2/me'], [progress.app, '/api/v2/me/progress'], [battle.app, '/api/v2/battle/history']] as const) {
    const r = await call(app, 'GET', url, l1);
    assert.deepEqual([r.status, r.body.error], [403, 'account_suspended'], url);
  }
  assert.equal((await call(identity.app, 'GET', '/api/v2/me', l2)).status, 200, 'nobody else is affected');
  assert.equal((await call(identity.app, 'GET', '/api/v2/management/learners?status=suspended', admin)).body.total, 1);
  assert.equal((await change(L1, 'active')).status, 200);
  assert.equal((await call(progress.app, 'GET', '/api/v2/me/progress', l1)).status, 200);
  const { rows } = await lite.query<any>(`SELECT action, after FROM identity.audit_log WHERE target_id = $1 AND action LIKE '%learner.%block' ORDER BY id`, [L1]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].after.reason, 'cheating in a ranked exam');
});

test('who may block, and whom', async () => {
  assert.equal((await change(L1, 'suspended', support)).status, 403);
  assert.equal((await change(L1, 'suspended', l2)).status, 403);
  assert.equal((await change(L1, 'suspended', admin, '')).status, 400, 'a reason is needed');
  assert.equal((await change(randomUUID(), 'suspended')).status, 404);
  assert.deepEqual([(await change(S1, 'suspended')).status, (await change(S1, 'suspended')).body.error], [409, 'is_staff']);
});

test('Redis down: nothing is half done, and learners are not locked out', async () => {
  redisDown = true;
  try {
    assert.equal((await change(L2, 'suspended')).status, 503);
    assert.equal((await call(identity.app, 'GET', '/api/v2/me', l2)).status, 200);
  } finally { redisDown = false; }
  const { rows: [u] } = await lite.query<any>(`SELECT status FROM identity.users WHERE id = $1`, [L2]);
  assert.equal(u.status, 'active');
});

test('blocks are restored when Redis starts empty', async () => {
  await change(L2, 'suspended');
  await kv.del(`blocked:${L2}`);
  assert.equal((await call(identity.app, 'GET', '/api/v2/me', l2)).status, 200);
  await identity.syncStaffState();
  assert.equal((await call(identity.app, 'GET', '/api/v2/me', l2)).status, 403);
});
