// Business settings: edited once in identity (admin, audited, range-checked), delivered to every service by event,
// used without a release. A late or replayed change never overwrites a newer one.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb, type Db } from '../packages/platform/src/db.ts';
import { memoryBus, relayOnce } from '../packages/platform/src/events.ts';
import { toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { piiFromEnv } from '../packages/platform/src/pii.ts';
import { CONFIG_TOPIC } from '../packages/platform/src/settings.ts';
import { createIdentity } from '../services/identity/src/app.ts';
import { createProgress } from '../services/progress/src/app.ts';
import { createBilling } from '../services/billing/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);
async function call(app: any, method: string, url: string, auth?: string, body?: unknown) {
  const r = await app.inject({ method, url, payload: body as any, headers: auth ? { authorization: `Bearer ${auth}` } : {} });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}
const SVC = ['identity', 'progress', 'billing'];
let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus();
let identity: any, progress: any, billing: any, admin: string, fin: string;
async function pump() { for (let i = 0; i < 6; i++) { let n = 0; for (const s of SVC) n += await relayOnce(dbs[s], bus); n += await bus.drain(); if (!n) return; } }
const set = (key: string, value: unknown) => call(identity.app, 'PUT', `/api/v2/management/app-config/${key}`, admin, { value });

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of SVC) dbs[s] = pgliteDb(lite, s);
  identity = createIdentity({ db: dbs.identity, verify, bus, pii: piiFromEnv({}) });
  progress = createProgress({ db: dbs.progress, bus, verify });
  billing = createBilling({ db: dbs.billing, bus, verify, webhookSecrets: {} });
  [admin, fin] = await Promise.all([token(randomUUID(), 'admin'), token(randomUUID(), 'finance')]);
  await lite.exec(`INSERT INTO billing.plans VALUES ('pro_monthly', 'Pro Monthly', 29900, 30, '{ai_tutor}', true)`);
});

test('every service starts with the values seeded in identity', async () => {
  const { rows } = await lite.query<any>(`SELECT (SELECT count(*) FROM progress.settings)::int p, (SELECT count(*) FROM billing.settings)::int b,
    (SELECT count(*) FROM identity.app_config WHERE key ~ '^(learning|reminders|billing)\\.')::int i`);
  assert.ok(rows[0].i >= 10); assert.equal(rows[0].p, rows[0].i); assert.equal(rows[0].b, rows[0].i);
  const tok = await token(randomUUID());
  assert.equal((await call(progress.app, 'GET', '/api/v2/me/goal', tok)).body.goal.dailyMinutes, 20);
  assert.equal((await call(identity.app, 'GET', '/api/v2/app/bootstrap')).body.config['learning.daily_goal_default_min'], 20, 'the app sees public ones too');
});

test('a change in identity reaches progress and billing without a release; it is audited', async () => {
  assert.equal((await set('learning.daily_goal_default_min', 30)).status, 200);
  assert.equal((await set('billing.coupon_max_percent', 50)).status, 200);
  await pump();
  await new Promise((r) => setTimeout(r, 0));
  const { rows: [p] } = await lite.query<any>(`SELECT value, revision FROM progress.settings WHERE key = 'learning.daily_goal_default_min'`);
  assert.deepEqual([p.value, Number(p.revision)], [30, 2]);
  // services cache for up to 30 s; the event clears the cache, so the next read is fresh
  assert.equal((await call(progress.app, 'GET', '/api/v2/me/goal', await token(randomUUID()))).body.goal.dailyMinutes, 30);
  const c = await call(billing.app, 'POST', '/api/v2/management/coupons', fin, { code: 'HALFPLUS', kind: 'percent', value: 60, endsAt: new Date(Date.now() + 86_400_000).toISOString() });
  assert.equal(c.status, 400); assert.match(c.body.message, /50%/);
  const audit = await lite.query<any>(`SELECT count(*)::int n FROM identity.audit_log WHERE action = 'app_config.set' AND target_id = 'billing.coupon_max_percent'`);
  assert.equal(audit.rows[0].n, 1);
});

test('values are checked against their allowed range before anything changes', async () => {
  for (const [k, v] of [['learning.daily_goal_default_min', 2], ['learning.daily_goal_default_min', 'twenty'], ['billing.coupon_max_percent', 100],
    ['reminders.goal_text', { en: { title: 'x', body: 'y' } }]] as const) {
    const r = await set(k, v); assert.equal(r.status, 400, `${k}=${JSON.stringify(v)}`); assert.equal(r.body.error, 'invalid_setting');
  }
  assert.equal((await set('billing.coupon_max_percent', 40)).status, 200);
  assert.equal((await call(identity.app, 'PUT', '/api/v2/management/app-config/billing.coupon_max_percent', fin, { value: 10 })).status, 403, 'admins only');
});

test('an old change delivered late never overwrites a newer one', async () => {
  await pump();
  await progress.onEvent({ eventId: randomUUID(), topic: CONFIG_TOPIC, aggregateId: randomUUID(), occurredAt: new Date().toISOString(),
    payload: { key: 'learning.daily_goal_default_min', value: 5, revision: 1 } });
  assert.equal((await lite.query<any>(`SELECT value FROM progress.settings WHERE key = 'learning.daily_goal_default_min'`)).rows[0].value, 30);
});
