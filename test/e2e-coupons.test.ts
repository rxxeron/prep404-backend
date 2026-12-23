// Coupons: staff create codes; learners check them (the Figma coupon sheet states: not found, expired, wrong plan,
// applied) and pay the discounted price; a code's per-learner and overall caps hold under concurrent checkouts.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb } from '../packages/platform/src/db.ts';
import { memoryBus } from '../packages/platform/src/events.ts';
import { toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { createBilling } from '../services/billing/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);
async function call(app: any, method: string, url: string, auth?: string, body?: unknown) {
  const r = await app.inject({ method, url, payload: body as any, headers: auth ? { authorization: `Bearer ${auth}` } : {} });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null, headers: r.headers };
}

let lite: PGlite; let billing: any; let clock = Date.parse('2026-12-12T10:00:00Z');
let fin: string, fin2: string, learner: () => Promise<string>;
const iso = (ms: number) => new Date(ms).toISOString();
const DAY = 86_400_000;
before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  billing = createBilling({ db: pgliteDb(lite, 'billing'), bus: memoryBus(), verify, webhookSecrets: {}, now: () => new Date(clock) });
  fin = await token(randomUUID(), 'finance'); fin2 = await token(randomUUID(), 'finance');
  learner = () => token(randomUUID());
  await lite.exec(`INSERT INTO billing.plans VALUES ('pro_monthly', 'Pro Monthly', 29900, 30, '{ai_tutor}', true),
    ('pro_season', 'Pro Season', 99900, 120, '{ai_tutor,unlimited_mocks}', true), ('free', 'Free', 0, 3650, '{}', true)`);
});
const mk = (body: Record<string, unknown>) => call(billing.app, 'POST', '/api/v2/management/coupons', fin, { endsAt: iso(clock + 30 * DAY), ...body });
const check = (tok: string, code: string, planCode = 'pro_season') => call(billing.app, 'POST', '/api/v2/billing/coupons/check', tok, { code, planCode });
// The receiving wallet's forwarded SMS for a TrxID, as the forwarder phone would leave it (finance approves only against one).
const receiverSms = (trxId: string, amountPaisa: number) => lite.query(`WITH d AS (INSERT INTO billing.sms_devices (label, wallet, wallet_number, token_hash, created_by)
    VALUES ('test phone', 'bkash', '01711111111', convert_to(gen_random_uuid()::text, 'UTF8'), gen_random_uuid()) RETURNING id)
  INSERT INTO billing.sms_inbox (device_id, wallet, amount_paisa, trx_id, received_at, raw_text) SELECT d.id, 'bkash', $2, $1, now(), 'test sms' FROM d`, [trxId, amountPaisa]);
const checkout = (tok: string, couponCode?: string, planCode = 'pro_season') =>
  call(billing.app, 'POST', '/api/v2/billing/checkout', tok, { planCode, provider: 'manual', wallet: 'bkash', phone: '01812555019', ...(couponCode ? { couponCode } : {}) });

test('staff create codes; only finance or admin; codes are upper-cased, never re-used, and percentages are capped', async () => {
  assert.equal((await call(billing.app, 'POST', '/api/v2/management/coupons', await learner(), { code: 'NOPE1', kind: 'fixed', value: 100, endsAt: iso(clock + DAY) })).status, 403);
  const c = await mk({ code: 'hsc26', kind: 'percent', value: 20 });
  assert.equal(c.status, 201); assert.equal(c.body.coupon.code, 'HSC26');
  assert.equal((await mk({ code: 'HSC26', kind: 'fixed', value: 5000 })).status, 409, 'a code is never re-used for another discount');
  assert.equal((await mk({ code: 'GREEDY', kind: 'percent', value: 95 })).status, 400);
  assert.equal((await mk({ code: 'NOPLAN', kind: 'fixed', value: 100, planCodes: ['free'] })).status, 400, 'free or unknown plans are refused');
  assert.equal((await mk({ code: 'BAD CODE', kind: 'fixed', value: 100 })).status, 400);
  const past = await mk({ code: 'PASTEND', kind: 'fixed', value: 100, endsAt: iso(clock - DAY) });
  assert.equal(past.status, 400, 'an end date in the past is refused, not a server error');
  assert.match(past.body.message, /later end date/);
  assert.equal((await mk({ code: 'REVERSED', kind: 'fixed', value: 100, startsAt: iso(clock + 5 * DAY), endsAt: iso(clock + DAY) })).status, 400);
});

test('check: every coupon-sheet state the app shows', async () => {
  await mk({ code: 'SEASON50', kind: 'fixed', value: 50000, planCodes: ['pro_season'] });
  await mk({ code: 'OLDCODE', kind: 'percent', value: 10, startsAt: iso(clock - 10 * DAY), endsAt: iso(clock - DAY) });
  await mk({ code: 'LATER1', kind: 'percent', value: 10, startsAt: iso(clock + DAY), endsAt: iso(clock + 5 * DAY) });
  const t = await learner();
  const ok = await check(t, ' season50 ');
  assert.equal(ok.status, 200);
  assert.deepEqual([ok.body.coupon.listPricePaisa, ok.body.coupon.discountPaisa, ok.body.coupon.amountPaisa], [99900, 50000, 49900]);
  assert.equal((await check(t, 'NOSUCH')).body.error, 'coupon_not_found');
  assert.equal((await check(t, 'LATER1')).body.error, 'coupon_not_found', 'a code that has not started looks like no code');
  const old = await check(t, 'OLDCODE'); assert.equal(old.status, 410); assert.equal(old.body.error, 'coupon_expired');
  const wrong = await check(t, 'SEASON50', 'pro_monthly'); assert.equal(wrong.status, 409); assert.equal(wrong.body.error, 'coupon_wrong_plan');
  assert.match(wrong.body.message, /pro_season/, 'the sheet can say which plan the code is for');
  assert.equal((await check(t, 'HSC26', 'free')).status, 404, 'no coupons on the free plan');
});

test('checkout charges the discounted price, and a fixed discount never takes a plan below 1 taka', async () => {
  const t = await learner();
  const p = await checkout(t, 'HSC26');
  assert.equal(p.status, 201);
  // a manual checkout also takes a few taka off (matchDiscountPaisa) so the wallet SMS amount pins it
  assert.deepEqual([p.body.listPricePaisa, p.body.discountPaisa, p.body.amountPaisa + p.body.matchDiscountPaisa, p.body.couponCode], [99900, 19980, 79920, 'HSC26']);
  assert.ok(p.body.matchDiscountPaisa >= 100 && p.body.matchDiscountPaisa <= 900);
  await mk({ code: 'HUGE1', kind: 'fixed', value: 10_000_000 });
  const h = await checkout(await learner(), 'HUGE1', 'pro_monthly');
  assert.equal(h.body.amountPaisa, 100); assert.equal(h.body.discountPaisa, 29800); assert.equal(h.body.matchDiscountPaisa, 0, 'already at the minimum: nothing more off');
  assert.equal((await checkout(await learner(), 'HUGE1', 'pro_monthly')).body.error, 'manual_busy', 'and only one open checkout at that amount');
  const plain = await checkout(t); assert.deepEqual([plain.body.amountPaisa + plain.body.matchDiscountPaisa, plain.body.discountPaisa, plain.body.couponCode], [99900, 0, null]);
  const me = await call(billing.app, 'GET', '/api/v2/billing/me', t);
  assert.ok(me.body.payments.some((x: any) => x.coupon_code === 'HSC26' && Number(x.discount_paisa) === 19980));
});

test('one use per learner; a failed payment gives the use back; approving the discounted amount grants the plan', async () => {
  await mk({ code: 'ONCE1', kind: 'fixed', value: 10000 });
  const t = await learner();
  const first = await checkout(t, 'ONCE1'); assert.equal(first.status, 201);
  const again = await check(t, 'ONCE1'); assert.equal(again.status, 409); assert.equal(again.body.error, 'coupon_used');
  // asking again for the same checkout (a reload) gives the same one back, with the same amount to send
  const reload = await checkout(t, 'ONCE1');
  assert.deepEqual([reload.body.paymentId, reload.body.amountPaisa, reload.body.resumed, first.body.resumed], [first.body.paymentId, first.body.amountPaisa, true, false]);
  const otherWallet = await call(billing.app, 'POST', '/api/v2/billing/checkout', t, { planCode: 'pro_season', provider: 'manual', wallet: 'nagad', phone: '01812555019', couponCode: 'ONCE1' });
  assert.equal(otherWallet.body.error, 'coupon_used', 'a second, different checkout still counts the first one');
  // the learner sends money, finance rejects it: the code is free for them again
  assert.equal((await call(billing.app, 'POST', `/api/v2/billing/payments/${first.body.paymentId}/manual`, t, { txnId: 'TRXONCE001' })).status, 200);
  assert.equal((await call(billing.app, 'POST', `/api/v2/management/billing/payments/${first.body.paymentId}/verify`, fin, { approve: false })).body.status, 'awaiting_second_approval');
  assert.equal((await call(billing.app, 'POST', `/api/v2/management/billing/payments/${first.body.paymentId}/verify`, fin2, { approve: false })).body.status, 'failed');
  const retry = await checkout(t, 'ONCE1'); assert.equal(retry.status, 201);
  await call(billing.app, 'POST', `/api/v2/billing/payments/${retry.body.paymentId}/manual`, t, { txnId: 'TRXONCE002' });
  await receiverSms('TRXONCE002', Number(retry.body.amountPaisa));
  assert.equal((await call(billing.app, 'POST', `/api/v2/management/billing/payments/${retry.body.paymentId}/verify`, fin, { approve: true })).body.status, 'awaiting_second_approval');
  assert.equal((await call(billing.app, 'POST', `/api/v2/management/billing/payments/${retry.body.paymentId}/verify`, fin2, { approve: true })).body.status, 'succeeded');
  const me = await call(billing.app, 'GET', '/api/v2/billing/me', t);
  assert.ok(me.body.entitlements.features.includes('unlimited_mocks'), 'paying the discounted amount is a full payment');
});

test('overall cap holds when many learners check out at once', async () => {
  await mk({ code: 'FIRST3', kind: 'percent', value: 50, maxRedemptions: 3 });
  const toks = await Promise.all(Array.from({ length: 8 }, learner));
  const res = await Promise.all(toks.map((t) => checkout(t, 'FIRST3')));
  assert.equal(res.filter((r) => r.status === 201).length, 3);
  assert.ok(res.filter((r) => r.status !== 201).every((r) => r.body.error === 'coupon_used_up'));
  const list = await call(billing.app, 'GET', '/api/v2/management/coupons', fin);
  const row = list.body.coupons.find((c: any) => c.code === 'FIRST3');
  assert.deepEqual([row.redeemed, row.held], [0, 3], 'pending payments hold their use until they settle or fail');
});

test('deactivating a code stops new checkouts; history records who did it; coupons cannot be deleted or rewritten', async () => {
  await mk({ code: 'STOPME', kind: 'fixed', value: 1000 });
  assert.equal((await call(billing.app, 'POST', '/api/v2/management/coupons/stopme/deactivate', fin)).status, 200);
  assert.equal((await check(await learner(), 'STOPME')).body.error, 'coupon_not_found');
  assert.equal((await call(billing.app, 'POST', '/api/v2/management/coupons/STOPME/deactivate', fin)).status, 404);
  const { rows } = await lite.query<any>(`SELECT op, actor_id IS NOT NULL by_staff FROM billing.payment_events WHERE entity = 'coupon'
    AND entity_id = (SELECT id FROM billing.coupons WHERE code = 'STOPME') ORDER BY id`);
  assert.deepEqual(rows.map((r) => [r.op, r.by_staff]), [['insert', true], ['update', true]]);
  await assert.rejects(lite.query(`UPDATE billing.coupons SET value = 1 WHERE code = 'STOPME'`), /cannot be changed/);
  await assert.rejects(lite.query(`DELETE FROM billing.coupons WHERE code = 'STOPME'`), /never deleted/);
});

test('guessing codes is slowed down', async () => {
  const t = await learner(); const codes = [];
  for (let i = 0; i < 12; i++) codes.push((await check(t, `GUESS${i}`)).status);
  assert.deepEqual(codes.slice(0, 10), Array(10).fill(404));
  assert.equal(codes[10], 429);
});
