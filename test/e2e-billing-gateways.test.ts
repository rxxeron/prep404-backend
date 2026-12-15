// Billing parity: SSLCommerz hosted checkout (validated server-to-server), bKash/Nagad SMS auto-match, cancel.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb } from '../packages/platform/src/db.ts';
import { memoryBus } from '../packages/platform/src/events.ts';
import { toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { createBilling, trxTag } from '../services/billing/src/app.ts';
import { parsePaymentSms, judge } from '../services/billing/src/gateways.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);
async function call(app: any, method: string, url: string, auth?: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await app.inject({ method, url, payload: body as any, headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...headers } });
  return { status: r.statusCode, body: r.body && r.headers['content-type']?.toString().includes('json') ? JSON.parse(r.body) : r.body, headers: r.headers };
}
const form = (o: Record<string, string>) => ({ body: new URLSearchParams(o).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } });

// fake SSLCommerz: init returns a page; validation answers from `validations`
const validations = new Map<string, Record<string, string>>(); const sslCalls: string[] = []; let initFails = false;
const fakeFetch: typeof fetch = async (input: any, init?: any) => {
  const url = new URL(String(input)); sslCalls.push(url.pathname);
  if (url.pathname.endsWith('/api.php')) {
    if (initFails) return new Response(JSON.stringify({ status: 'FAILED', failedreason: 'store inactive' }), { status: 200 });
    const tran = new URLSearchParams(init.body).get('tran_id');
    return new Response(JSON.stringify({ status: 'SUCCESS', GatewayPageURL: `https://sandbox.sslcommerz.com/pay/${tran}` }));
  }
  const v = validations.get(url.searchParams.get('val_id')!);
  return new Response(JSON.stringify(v ?? { status: 'INVALID_TRANSACTION' }));
};

let lite: PGlite; let billing: any; let noGw: any; let clock = Date.parse('2026-12-12T10:00:00Z');
const A = randomUUID(), B = randomUUID();
let aTok: string, bTok: string, fin: string, admin: string;
before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  const db = pgliteDb(lite, 'billing');
  billing = createBilling({ db, bus: memoryBus(), verify, webhookSecrets: {}, now: () => new Date(clock),
    sslcommerz: { storeId: 's', storePassword: 'p', sandbox: true, fetch: fakeFetch }, publicApiBase: 'https://api.prep404.com', payResultUrl: 'https://pay.prep404.com/result' });
  noGw = createBilling({ db, bus: memoryBus(), verify, webhookSecrets: {} });
  [aTok, bTok, fin, admin] = await Promise.all([token(A), token(B), token(randomUUID(), 'finance'), token(randomUUID(), 'admin')]);
  await lite.exec(`INSERT INTO billing.plans VALUES ('pro_monthly', 'Pro Monthly', 29900, 30, '{ai_tutor}', true)`);
});

test('judge: status, tran_id, currency and exact amount all have to match', () => {
  const ok = { status: 'VALID', tran_id: 't', currency_type: 'BDT', currency_amount: '299.00', bank_tran_id: 'BT1' };
  assert.deepEqual(judge(ok, { tranId: 't', amountPaisa: 29900 }), { ok: true, txnId: 'BT1', risky: false });
  assert.equal(judge({ ...ok, currency_amount: '298.99' }, { tranId: 't', amountPaisa: 29900 }).ok, false);
  assert.equal(judge({ ...ok, tran_id: 'x' }, { tranId: 't', amountPaisa: 29900 }).ok, false);
  assert.equal(judge({ ...ok, currency_type: 'USD' }, { tranId: 't', amountPaisa: 29900 }).ok, false);
  assert.equal(judge({ ...ok, status: 'FAILED' }, { tranId: 't', amountPaisa: 29900 }).ok, false);
  assert.equal((judge({ ...ok, risk_level: '1' }, { tranId: 't', amountPaisa: 29900 }) as any).risky, true);
});

test('sslcommerz: checkout returns the hosted page; a forged IPN changes nothing; a validated one grants once', async () => {
  assert.equal((await call(noGw.app, 'POST', '/api/v2/billing/checkout', aTok, { planCode: 'pro_monthly', provider: 'sslcommerz' })).body.error, 'gateway_unavailable');
  const co = await call(billing.app, 'POST', '/api/v2/billing/checkout', aTok, { planCode: 'pro_monthly', provider: 'sslcommerz', phone: '01712345678' });
  assert.equal(co.status, 201); assert.equal(co.body.gatewayUrl, `https://sandbox.sslcommerz.com/pay/${co.body.paymentId}`);
  const pid = co.body.paymentId;
  const ipn = async (o: Record<string, string>) => { const f = form(o); return call(billing.app, 'POST', '/api/v2/billing/gateway/sslcommerz/ipn', undefined, f.body, f.headers); };
  assert.equal((await ipn({ tran_id: pid, status: 'FAILED' })).body.result, 'ignored', 'no val_id: unverifiable');
  assert.equal((await ipn({ tran_id: pid, val_id: 'forged', status: 'VALID' })).body.result, 'rejected', 'validator says no');
  validations.set('short', { status: 'VALID', tran_id: pid, currency_type: 'BDT', currency_amount: '1.00', bank_tran_id: 'X' });
  assert.equal((await ipn({ tran_id: pid, val_id: 'short' })).body.result, 'rejected', 'short amount');
  assert.equal((await call(billing.app, 'GET', '/api/v2/billing/me', aTok)).body.entitlements.features.length, 0);
  validations.set('good', { status: 'VALID', tran_id: pid, currency_type: 'BDT', currency_amount: '299.00', bank_tran_id: 'BANK77' });
  assert.equal((await ipn({ tran_id: pid, val_id: 'good' })).body.result, 'succeeded');
  assert.equal((await ipn({ tran_id: pid, val_id: 'good' })).body.result, 'succeeded', 'replay is harmless');
  const f = form({ tran_id: pid, val_id: 'good' });
  const ret = await call(billing.app, 'POST', '/api/v2/billing/gateway/sslcommerz/return/success', undefined, f.body, f.headers);
  assert.equal(ret.status, 303); assert.equal(ret.headers.location, `https://pay.prep404.com/result?paymentId=${pid}&status=succeeded`);
  const { rows } = await lite.query<any>(`SELECT count(*)::int n FROM billing.subscriptions WHERE payment_id = $1`, [pid]);
  assert.equal(rows[0].n, 1);
  assert.deepEqual((await call(billing.app, 'GET', '/api/v2/billing/me', aTok)).body.entitlements.features, ['ai_tutor']);
});

test('sslcommerz: risky payments go to finance, gateway outage marks the payment failed, abandoned ones are closed', async () => {
  const co = await call(billing.app, 'POST', '/api/v2/billing/checkout', bTok, { planCode: 'pro_monthly', provider: 'sslcommerz' });
  validations.set('risky', { status: 'VALID', tran_id: co.body.paymentId, currency_type: 'BDT', currency_amount: '299.00', bank_tran_id: 'R1', risk_level: '1' });
  const f = form({ tran_id: co.body.paymentId, val_id: 'risky' });
  assert.equal((await call(billing.app, 'POST', '/api/v2/billing/gateway/sslcommerz/ipn', undefined, f.body, f.headers)).body.result, 'under_review');
  assert.ok((await call(billing.app, 'GET', '/api/v2/management/billing/review', fin)).body.payments.some((p: any) => p.id === co.body.paymentId && p.review_reason === 'gateway_risk_flag'));
  initFails = true;
  const bad = await call(billing.app, 'POST', '/api/v2/billing/checkout', bTok, { planCode: 'pro_monthly', provider: 'sslcommerz' });
  initFails = false;
  assert.equal(bad.status, 502);
  const left = await call(billing.app, 'POST', '/api/v2/billing/checkout', bTok, { planCode: 'pro_monthly', provider: 'sslcommerz' });
  clock += 31 * 60_000;
  await call(billing.app, 'POST', '/api/v2/billing/checkout', bTok, { planCode: 'pro_monthly', provider: 'sslcommerz' });
  const { rows } = await lite.query<any>(`SELECT status, review_reason FROM billing.payments WHERE id = $1`, [left.body.paymentId]);
  assert.deepEqual(rows[0], { status: 'failed', review_reason: 'abandoned' });
  const ret = await call(billing.app, 'POST', '/api/v2/billing/gateway/sslcommerz/return/cancel', undefined, form({ tran_id: 'not-a-uuid' }).body, form({}).headers);
  assert.equal(ret.headers.location, 'https://pay.prep404.com/result?status=cancelled', 'junk ids are not echoed');
});

test('sms parsing: official senders only, bKash and Nagad formats, paisa exact', () => {
  assert.deepEqual(parsePaymentSms('bKash', 'You have received Tk 299.00 from 01812555019. Fee Tk 0.00. Balance Tk 18,240.50. TrxID BKC7H2Q9XL at 11/12/2026 21:27'),
    { wallet: 'bkash', amountPaisa: 29900, senderNumber: '01812555019', trxId: 'BKC7H2Q9XL', balancePaisa: 1824050 });
  assert.deepEqual(parsePaymentSms('NAGAD', 'Money Received. Amount: Tk 299.00 Sender: 8801812555019 Ref: x TxnID: 73A9K2M1 Balance: Tk 1,234.00'),
    { wallet: 'nagad', amountPaisa: 29900, senderNumber: '01812555019', trxId: '73A9K2M1', balancePaisa: 123400 });
  assert.equal(parsePaymentSms('01812555019', 'You have received Tk 299.00 from 0181. TrxID BKC7H2Q9XL'), null, 'spoofed sender');
  assert.equal(parsePaymentSms('bKash', 'Your OTP is 123456'), null);
});

test('sms auto-match: device token, balance chain, TrxID reuse, SMS before or after the learner submits', async () => {
  assert.equal((await call(billing.app, 'POST', '/api/v2/management/billing/sms-devices', fin, { label: 'x', wallet: 'bkash', walletNumber: '01711111111' })).status, 403);
  const dev = await call(billing.app, 'POST', '/api/v2/management/billing/sms-devices', admin, { label: 'Office phone', wallet: 'bkash', walletNumber: '01711111111' });
  assert.equal(dev.status, 201); const dt = { 'x-device-token': dev.body.token };
  const sms = (trx: string, amt: string, bal: string) => ({ sender: 'bKash', body: `You have received Tk ${amt} from 01812555019. Fee Tk 0.00. Balance Tk ${bal}. TrxID ${trx} at 11/12/2026 21:27` });
  assert.equal((await call(billing.app, 'POST', '/api/v2/billing/sms/ingest', undefined, sms('AAAA1111', '299.00', '1,000.00'), { 'x-device-token': 'p404sms_wrong_token_xxxxxxxxxxxx' })).status, 401);
  assert.equal((await call(billing.app, 'POST', '/api/v2/management/billing/sms-devices', admin, { label: 'y', wallet: 'bkash', walletNumber: '123' })).status, 400);

  // 1. learner submits first, SMS arrives later → auto-verified
  assert.equal((await call(billing.app, 'POST', '/api/v2/billing/checkout', aTok, { planCode: 'pro_monthly', provider: 'manual' })).body.error, 'wallet_required');
  const p1 = (await call(billing.app, 'POST', '/api/v2/billing/checkout', aTok, { planCode: 'pro_monthly', provider: 'manual', wallet: 'bkash' })).body.paymentId;
  assert.equal((await call(billing.app, 'POST', `/api/v2/billing/payments/${p1}/manual`, aTok, { txnId: 'bkc7h2q9xl' })).body.status, 'under_review');
  const first = await call(billing.app, 'POST', '/api/v2/billing/sms/ingest', undefined, sms('BKC7H2Q9XL', '299.00', '1,000.00'), dt);
  assert.deepEqual([first.body.balanceChainOk, first.body.matchedPaymentId], [null, p1], 'first SMS: chain unknown but not broken');
  assert.equal((await call(billing.app, 'POST', '/api/v2/billing/sms/ingest', undefined, sms('BKC7H2Q9XL', '299.00', '1,000.00'), dt)).body.duplicate, true);

  // 2. SMS arrives first, learner submits later → settles on submit
  await call(billing.app, 'POST', '/api/v2/billing/sms/ingest', undefined, sms('BBBB2222', '299.00', '1,299.00'), dt);
  const p2 = (await call(billing.app, 'POST', '/api/v2/billing/checkout', bTok, { planCode: 'pro_monthly', provider: 'manual', wallet: 'bkash' })).body.paymentId;
  assert.equal((await call(billing.app, 'POST', `/api/v2/billing/payments/${p2}/manual`, bTok, { txnId: 'BBBB2222' })).body.status, 'succeeded');

  // 3. someone else re-submits a used TrxID
  const p3 = (await call(billing.app, 'POST', '/api/v2/billing/checkout', aTok, { planCode: 'pro_monthly', provider: 'manual', wallet: 'bkash' })).body.paymentId;
  assert.equal((await call(billing.app, 'POST', `/api/v2/billing/payments/${p3}/manual`, aTok, { txnId: 'BBBB2222' })).body.error, 'txn_already_used');

  // 4. broken balance chain (balance should be 1,598.00) → never auto, finance sees it with the SMS details
  assert.equal((await call(billing.app, 'POST', `/api/v2/billing/payments/${p3}/manual`, aTok, { txnId: 'CCCC3333' })).body.status, 'under_review');
  const fake = await call(billing.app, 'POST', '/api/v2/billing/sms/ingest', undefined, sms('CCCC3333', '299.00', '9,999.00'), dt);
  assert.deepEqual([fake.body.balanceChainOk, fake.body.matchedPaymentId], [false, null]);
  const review = (await call(billing.app, 'GET', '/api/v2/management/billing/review', fin)).body.payments.find((p: any) => p.id === p3);
  assert.deepEqual([review.sms_amount_paisa, review.sms_chain_ok], [29900, false]);

  // 5. short payment never matches; Nagad SMS on a bKash device is refused
  const p4 = (await call(billing.app, 'POST', '/api/v2/billing/checkout', bTok, { planCode: 'pro_monthly', provider: 'manual', wallet: 'bkash' })).body.paymentId;
  await call(billing.app, 'POST', `/api/v2/billing/payments/${p4}/manual`, bTok, { txnId: 'DDDD4444' });
  assert.equal((await call(billing.app, 'POST', '/api/v2/billing/sms/ingest', undefined, sms('DDDD4444', '29.90', '9,999.00'.replace('9,999.00', '10,028.90')), dt)).body.matchedPaymentId, null);
  assert.equal((await call(billing.app, 'POST', '/api/v2/billing/sms/ingest', undefined, { sender: 'NAGAD', body: 'Money Received. Amount: Tk 5.00 Sender: 01812555019 TxnID: N1234567 Balance: Tk 5.00' }, dt)).body.reason, 'wrong_wallet_for_device');

  const devs = await call(billing.app, 'GET', '/api/v2/management/billing/sms-devices', fin);
  assert.equal(devs.body.devices[0].broken_chain_count, 1); assert.ok(!JSON.stringify(devs.body).includes(dev.body.token), 'token never shown again');
  await call(billing.app, 'POST', `/api/v2/management/billing/sms-devices/${dev.body.id}/disable`, admin);
  assert.equal((await call(billing.app, 'POST', '/api/v2/billing/sms/ingest', undefined, sms('EEEE5555', '1.00', '1.00'), dt)).status, 401);
});

test('receiver phone: own key registered on first connect, then every request signed; scrambled TrxIDs; admin reset', async () => {
  const dev = await call(billing.app, 'POST', '/api/v2/management/billing/sms-devices', admin, { label: 'Nagad phone', wallet: 'nagad', walletNumber: '01722222222' });
  let token: string = dev.body.token;
  const phoneKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = phoneKey.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  const signed = (method: string, path: string, raw: string, ts = String(clock), key = phoneKey.privateKey) => ({ 'x-device-token': token, 'x-device-timestamp': ts,
    'x-device-signature': cryptoSign('sha256', Buffer.from(`${ts}\n${method}\n${path}\n${raw}`), { key, dsaEncoding: 'der' }).toString('base64'), 'content-type': 'application/json' });
  const ING = '/api/v2/billing/sms/ingest', REC = '/api/v2/billing/sms/recent', KEY = '/api/v2/billing/sms/key';
  const msg = (trx: string) => JSON.stringify({ sender: 'NAGAD', body: `Money Received. Amount: Tk 299.00 Sender: 01812555019 Ref: x TxnID: ${trx} Balance: Tk 299.00`, batteryPct: 80 });
  // no key yet: the token alone still works (an older forwarder), but signing without a registered key is refused
  assert.equal((await call(billing.app, 'GET', REC, undefined, undefined, { 'x-device-token': token })).status, 200);
  assert.equal((await call(billing.app, 'GET', REC, undefined, undefined, signed('GET', REC, ''))).body.error, 'key_not_registered');
  // register: the body must be signed by the key it registers
  const keyBody = JSON.stringify({ publicKey: spki });
  const other = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  assert.equal((await call(billing.app, 'POST', KEY, undefined, keyBody, signed('POST', KEY, keyBody, String(clock), other.privateKey))).body.error, 'bad_signature', 'proof of holding the key');
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
  assert.equal((await call(billing.app, 'POST', KEY, undefined, JSON.stringify({ publicKey: rsa }), { 'x-device-token': token, 'content-type': 'application/json' })).body.error, 'bad_key');
  const reg = await call(billing.app, 'POST', KEY, undefined, keyBody, signed('POST', KEY, keyBody));
  assert.deepEqual([reg.status, reg.body.registered, reg.body.device.wallet], [200, true, 'nagad']);
  assert.equal((await call(billing.app, 'POST', KEY, undefined, keyBody, signed('POST', KEY, keyBody))).body.registered, true, 'same key again is fine');
  const otherBody = JSON.stringify({ publicKey: other.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') });
  const steal = await call(billing.app, 'POST', KEY, undefined, otherBody, signed('POST', KEY, otherBody, String(clock), other.privateKey));
  assert.deepEqual([steal.status, steal.body.error], [409, 'key_already_registered'], 'a copied token cannot swap in another key');
  // now the token alone is useless
  const raw = msg('N7777777');
  for (const r of [await call(billing.app, 'POST', ING, undefined, raw, { 'x-device-token': token, 'content-type': 'application/json' }),
    await call(billing.app, 'GET', REC, undefined, undefined, { 'x-device-token': token })]) assert.deepEqual([r.status, r.body.error], [401, 'signature_required']);
  const ok = await call(billing.app, 'POST', ING, undefined, raw, signed('POST', ING, raw));
  assert.deepEqual([ok.status, ok.body.accepted, ok.body.trxId], [200, true, 'N7777777']);
  assert.equal((await call(billing.app, 'POST', ING, undefined, raw, signed('POST', ING, raw))).body.duplicate, true, 'a resend is harmless');
  const raw2 = msg('N8888888');
  assert.equal((await call(billing.app, 'POST', ING, undefined, raw2, signed('POST', ING, msg('N9999999')))).body.error, 'bad_signature', 'signature covers the body');
  assert.equal((await call(billing.app, 'POST', ING, undefined, raw2, signed('POST', REC, raw2))).body.error, 'bad_signature', 'and the route');
  assert.equal((await call(billing.app, 'POST', ING, undefined, raw2, { ...signed('POST', ING, raw2), 'x-device-signature': 'é'.repeat(96) })).body.error, 'bad_signature', 'not base64');
  assert.equal((await call(billing.app, 'POST', ING, undefined, raw2, signed('POST', ING, raw2, String(clock - 10 * 60_000)))).body.error, 'stale_request');
  assert.equal((await call(billing.app, 'POST', ING, undefined, raw2, { ...signed('POST', ING, raw2), 'x-device-token': 'p404sms_not_a_real_device_token' })).status, 401);
  // recent: tags, not TrxIDs; the phone recomputes the tag for the SMS it holds
  const recent = await call(billing.app, 'GET', REC, undefined, undefined, signed('GET', REC, ''));
  assert.equal(recent.status, 200); assert.equal(recent.body.device.wallet, 'nagad'); assert.equal(recent.body.device.keyRegistered, true);
  assert.match(recent.body.salt, /^[0-9a-f]{32}$/);
  assert.deepEqual(recent.body.sms.map((x: any) => [x.tag, x.amountPaisa, x.matched]), [[trxTag(recent.body.salt, 'nagad', 'N7777777'), 29900, false]]);
  const again = await call(billing.app, 'GET', REC, undefined, undefined, signed('GET', REC, ''));
  assert.notEqual(again.body.sms[0].tag, recent.body.sms[0].tag, 'a fresh salt each time, so tags cannot be lined up across answers');
  const text = JSON.stringify(recent.body);
  assert.ok(!text.includes('N7777777') && !text.includes('01812555019'), 'no TrxIDs, payer numbers or payment ids go back to the phone');
  const devs = (await call(billing.app, 'GET', '/api/v2/management/billing/sms-devices', fin)).body.devices;
  assert.equal(devs.find((d: any) => d.id === dev.body.id).key_registered, true);
  // reset: admin only; new token, old token dead, key cleared so the phone registers again
  assert.equal((await call(billing.app, 'POST', `/api/v2/management/billing/sms-devices/${dev.body.id}/reset-key`, fin)).status, 403);
  const reset = await call(billing.app, 'POST', `/api/v2/management/billing/sms-devices/${dev.body.id}/reset-key`, admin);
  assert.equal(reset.status, 200); assert.match(reset.body.token, /^p404sms_/);
  assert.equal((await call(billing.app, 'GET', REC, undefined, undefined, signed('GET', REC, ''))).status, 401, 'old token stops working');
  token = reset.body.token;
  const fresh = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const freshBody = JSON.stringify({ publicKey: fresh.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') });
  assert.equal((await call(billing.app, 'POST', KEY, undefined, freshBody, signed('POST', KEY, freshBody, String(clock), fresh.privateKey))).body.registered, true);
  assert.equal((await call(billing.app, 'GET', REC, undefined, undefined, signed('GET', REC, '', String(clock), fresh.privateKey))).status, 200);
});

test('cancel: needs confirm, ends paid access now, back to free', async () => {
  assert.equal((await call(billing.app, 'POST', '/api/v2/billing/cancel', aTok, {})).status, 400);
  const c = await call(billing.app, 'POST', '/api/v2/billing/cancel', aTok, { confirm: true });
  assert.equal(c.status, 200); assert.deepEqual(c.body.entitlements.features, []);
  assert.equal((await call(billing.app, 'POST', '/api/v2/billing/cancel', aTok, { confirm: true })).status, 404);
  const { rows } = await lite.query<any>(`SELECT count(*)::int n FROM billing.outbox WHERE topic = 'billing.entitlement_changed' AND aggregate_id = $1`, [A]);
  assert.ok(rows[0].n >= 2, 'grant and cancel both published');
});
