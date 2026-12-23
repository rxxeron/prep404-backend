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
const validations = new Map<string, Record<string, string>>(); const sslCalls: string[] = []; let initFails = false; let sentEmail: string | null = null;
const fakeFetch: typeof fetch = async (input: any, init?: any) => {
  const url = new URL(String(input)); sslCalls.push(url.pathname);
  if (url.pathname.endsWith('/api.php')) {
    if (initFails) return new Response(JSON.stringify({ status: 'FAILED', failedreason: 'store inactive' }), { status: 200 });
    const sent = new URLSearchParams(init.body); const tran = sent.get('tran_id'); sentEmail = sent.get('cus_email');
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
  assert.match(sentEmail ?? '', /@prep404\.app$/, 'receipts for a buyer without an email go to a domain we own');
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

test('manual payments: own amount per checkout, SMS window, payer number, balance chain, two finance people', async () => {
  assert.equal((await call(billing.app, 'POST', '/api/v2/management/billing/sms-devices', fin, { label: 'x', wallet: 'bkash', walletNumber: '01711111111' })).status, 403);
  const dev = await call(billing.app, 'POST', '/api/v2/management/billing/sms-devices', admin, { label: 'Office phone', wallet: 'bkash', walletNumber: '01711111111' });
  assert.equal(dev.status, 201); const dt = { 'x-device-token': dev.body.token };
  assert.equal((await call(billing.app, 'POST', '/api/v2/management/billing/sms-devices', admin, { label: 'y', wallet: 'bkash', walletNumber: '123' })).status, 400);
  // a running wallet balance, so each SMS keeps the balance chain unless a test breaks it on purpose
  let balance = 100_000;
  const tk = (paisa: number) => (paisa / 100).toLocaleString('en-US', { minimumFractionDigits: 2 });
  const sms = (trx: string, amount: number, from = '01812555019', bal?: number) => {
    const b = bal ?? (balance += amount);
    return { sender: 'bKash', body: `You have received Tk ${tk(amount)} from ${from}. Fee Tk 0.00. Balance Tk ${tk(b)}. TrxID ${trx} at 12/12/2026 10:00` };
  };
  const ingest = (body: unknown) => call(billing.app, 'POST', '/api/v2/billing/sms/ingest', undefined, body, dt);
  const open = async (tok: string, phone = '01812555019', wallet = 'bkash') => {
    const r = await call(billing.app, 'POST', '/api/v2/billing/checkout', tok, { planCode: 'pro_monthly', provider: 'manual', wallet, phone });
    assert.equal(r.status, 201, JSON.stringify(r.body)); return r.body as { paymentId: string; amountPaisa: number; matchDiscountPaisa: number; expiresAt: string };
  };
  const submit = (tok: string, id: string, txnId: string) => call(billing.app, 'POST', `/api/v2/billing/payments/${id}/manual`, tok, { txnId });
  const reason = async (id: string) => (await lite.query<any>(`SELECT review_reason FROM billing.payments WHERE id = $1`, [id])).rows[0].review_reason;
  assert.equal((await ingest(sms('AAAA1111', 29900))).status, 200);
  assert.equal((await call(billing.app, 'POST', '/api/v2/billing/sms/ingest', undefined, sms('AAAA1111', 29900, undefined, balance), { 'x-device-token': 'p404sms_wrong_token_xxxxxxxxxxxx' })).status, 401);

  // the checkout asks for its own amount: 1 to 9 taka off, different from other open checkouts, with a deadline
  assert.equal((await call(billing.app, 'POST', '/api/v2/billing/checkout', aTok, { planCode: 'pro_monthly', provider: 'manual' })).body.error, 'wallet_required');
  assert.equal((await call(billing.app, 'POST', '/api/v2/billing/checkout', aTok, { planCode: 'pro_monthly', provider: 'manual', wallet: 'bkash' })).body.error, 'phone_required');
  const c1 = await open(aTok);
  assert.ok(c1.matchDiscountPaisa >= 100 && c1.matchDiscountPaisa <= 900 && c1.matchDiscountPaisa % 100 === 0);
  assert.equal(c1.amountPaisa, 29900 - c1.matchDiscountPaisa);
  assert.equal(Date.parse(c1.expiresAt), clock + 30 * 60_000);

  // 1. learner submits first, the SMS for exactly that amount arrives later → settles on its own
  assert.equal((await submit(aTok, c1.paymentId, 'bkc7h2q9xl')).body.status, 'under_review');
  const first = await ingest(sms('BKC7H2Q9XL', c1.amountPaisa));
  assert.deepEqual([first.body.balanceChainOk, first.body.matchedPaymentId], [true, c1.paymentId]);
  assert.equal((await ingest(sms('BKC7H2Q9XL', c1.amountPaisa, undefined, balance))).body.duplicate, true);

  // 2. SMS arrives after the checkout opened but before the learner submits → settles on submit
  const c2 = await open(bTok);
  await ingest(sms('BBBB2222', c2.amountPaisa));
  assert.equal((await submit(bTok, c2.paymentId, 'BBBB2222')).body.status, 'succeeded');

  // 3. a TrxID that was already used
  const c3 = await open(aTok);
  assert.equal((await submit(aTok, c3.paymentId, 'BBBB2222')).body.error, 'txn_already_used');

  // 4. the old way: paid the full price before opening a checkout → no longer settles on its own
  const early = sms('EARLY001', 29900); await ingest(early);
  const c4 = await open(bTok);
  assert.equal((await submit(bTok, c4.paymentId, 'EARLY001')).body.status, 'under_review');
  assert.equal(await reason(c4.paymentId), 'sms_amount_differs');

  // 5. right amount, but the SMS came before the checkout opened → finance
  const c5 = await open(aTok);
  clock += 5 * 60_000;
  const c5b = await open(bTok);                                  // a second open checkout gets a different amount
  assert.notEqual(c5b.amountPaisa, c5.amountPaisa);
  // (an SMS stamped before c5b opened)
  await call(billing.app, 'POST', '/api/v2/billing/sms/ingest', undefined, { ...sms('PRE00001', c5b.amountPaisa), receivedAt: new Date(clock - 10 * 60_000).toISOString() }, dt);
  assert.equal((await submit(bTok, c5b.paymentId, 'PRE00001')).body.status, 'under_review');
  assert.equal(await reason(c5b.paymentId), 'sms_before_checkout');

  // 6. late: the SMS comes after the checkout expired → finance, not straight through
  assert.equal((await submit(aTok, c5.paymentId, 'LATE0001')).body.status, 'under_review');
  clock += 31 * 60_000;
  const late = await ingest(sms('LATE0001', c5.amountPaisa));
  assert.deepEqual([late.body.accepted, late.body.matchedPaymentId], [true, null]);
  assert.equal(await reason(c5.paymentId), 'sms_after_expiry');

  // 7. broken balance chain → never on its own; finance sees it with the SMS details
  const c7 = await open(aTok);
  assert.equal((await submit(aTok, c7.paymentId, 'CCCC3333')).body.status, 'under_review');
  const fake = await ingest(sms('CCCC3333', c7.amountPaisa, undefined, 999_900));
  assert.deepEqual([fake.body.balanceChainOk, fake.body.matchedPaymentId], [false, null]);
  balance = 999_900;
  const review = (await call(billing.app, 'GET', '/api/v2/management/billing/review', fin)).body.payments.find((p: any) => p.id === c7.paymentId);
  assert.deepEqual([review.sms_amount_paisa, review.sms_chain_ok], [c7.amountPaisa, false]);

  // 8. short payment never matches; Nagad SMS on a bKash device is refused
  const c8 = await open(bTok);
  await submit(bTok, c8.paymentId, 'DDDD4444');
  assert.equal((await ingest(sms('DDDD4444', 2990))).body.matchedPaymentId, null);
  assert.equal((await ingest({ sender: 'NAGAD', body: 'Money Received. Amount: Tk 5.00 Sender: 01812555019 TxnID: N1234567 Balance: Tk 5.00' })).body.reason, 'wrong_wallet_for_device');

  // 9. the money came from a different number than the learner gave → finance sees both
  const c9 = await open(aTok, '01999999999');
  assert.equal((await submit(aTok, c9.paymentId, 'FFFF6666')).body.status, 'under_review');
  const other = await ingest(sms('FFFF6666', c9.amountPaisa));
  assert.deepEqual([other.body.balanceChainOk, other.body.matchedPaymentId], [true, null], 'sender number differs: waits for finance');
  const r9 = (await call(billing.app, 'GET', '/api/v2/management/billing/review', fin)).body.payments.find((p: any) => p.id === c9.paymentId);
  assert.deepEqual([r9.payer_phone, r9.sms_sender, r9.sms_sender_matches], ['01999999999', '01812555019', false]);
  assert.equal(await reason(c9.paymentId), 'sms_sender_differs');

  // 10. finance: only against the receiving wallet's SMS, and two different finance people
  const fin2 = await token(randomUUID(), 'finance');
  const c10 = await open(aTok);
  await submit(aTok, c10.paymentId, 'HHHH8888');
  const noSms = await call(billing.app, 'POST', `/api/v2/management/billing/payments/${c10.paymentId}/verify`, fin, { approve: true });
  assert.deepEqual([noSms.status, noSms.body.error], [409, 'sms_required']);
  assert.equal((await call(billing.app, 'GET', '/api/v2/management/billing/review', fin)).body.payments.some((p: any) => p.id === c10.paymentId), true, 'still in review');
  assert.equal((await call(billing.app, 'POST', `/api/v2/management/billing/payments/${c8.paymentId}/verify`, fin, { approve: true })).body.error, 'amount_short');
  const verify = (id: string, who: string, approve: boolean) => call(billing.app, 'POST', `/api/v2/management/billing/payments/${id}/verify`, who, { approve, note: 'checked the wallet' });
  const prop = await verify(c9.paymentId, fin, true);
  assert.deepEqual([prop.status, prop.body.status, prop.body.action], [200, 'awaiting_second_approval', 'approve'], 'the first person only proposes');
  assert.equal((await lite.query<any>(`SELECT status FROM billing.payments WHERE id = $1`, [c9.paymentId])).rows[0].status, 'under_review');
  assert.equal((await verify(c9.paymentId, fin, true)).body.error, 'needs_second_person', 'the same person cannot confirm');
  assert.equal((await verify(c9.paymentId, fin2, false)).body.error, 'other_decision_open', 'a different decision needs the proposal withdrawn first');
  const r10 = (await call(billing.app, 'GET', '/api/v2/management/billing/review', fin2)).body.payments.find((p: any) => p.id === c9.paymentId);
  assert.deepEqual([r10.decision_action, r10.decision_id], ['approve', prop.body.decisionId], 'the review list shows the open proposal');
  assert.equal((await verify(c9.paymentId, fin2, true)).body.status, 'succeeded', 'a second finance person confirms; a sender mismatch is accepted after two people looked');
  assert.equal((await lite.query<any>(`SELECT matched_payment_id FROM billing.sms_inbox WHERE trx_id = 'FFFF6666'`)).rows[0].matched_payment_id, c9.paymentId);
  const d = (await lite.query<any>(`SELECT status, proposed_by, closed_by FROM billing.finance_decisions WHERE id = $1`, [prop.body.decisionId])).rows[0];
  assert.equal(d.status, 'confirmed'); assert.notEqual(d.proposed_by, d.closed_by);
  // reject also takes two; withdraw puts it back
  assert.equal((await verify(c10.paymentId, fin, false)).body.status, 'awaiting_second_approval');
  assert.equal((await call(billing.app, 'POST', `/api/v2/management/billing/payments/${c10.paymentId}/decision/withdraw`, fin2)).body.withdrawn, true);
  assert.equal((await call(billing.app, 'POST', `/api/v2/management/billing/payments/${c10.paymentId}/decision/withdraw`, fin2)).status, 404);
  assert.equal((await verify(c10.paymentId, fin2, false)).body.status, 'awaiting_second_approval');
  assert.equal((await verify(c10.paymentId, fin, false)).body.status, 'failed', 'rejecting needs no SMS, but two people');
  // late SMS: two finance people can still approve it after looking
  assert.equal((await verify(c5.paymentId, fin, true)).body.status, 'awaiting_second_approval');
  assert.equal((await verify(c5.paymentId, fin2, true)).body.status, 'succeeded');
  // a proposal still open when the SMS settles the payment on its own is closed as superseded
  const c11 = await open(bTok); await submit(bTok, c11.paymentId, 'JJJJ9999');
  await ingest({ ...sms('KKKK0000', c11.amountPaisa) });            // not this TrxID; nothing to approve against yet
  assert.equal((await call(billing.app, 'POST', `/api/v2/management/billing/payments/${c11.paymentId}/verify`, fin, { approve: false })).body.status, 'awaiting_second_approval');
  assert.equal((await ingest(sms('JJJJ9999', c11.amountPaisa))).body.matchedPaymentId, c11.paymentId);
  assert.equal((await lite.query<any>(`SELECT status FROM billing.finance_decisions WHERE payment_id = $1`, [c11.paymentId])).rows[0].status, 'superseded');
  // a decision row can't be edited or deleted
  await assert.rejects(lite.query(`DELETE FROM billing.finance_decisions WHERE id = $1`, [prop.body.decisionId]));
  await assert.rejects(lite.query(`UPDATE billing.finance_decisions SET status = 'withdrawn' WHERE id = $1`, [prop.body.decisionId]));

  const devs = await call(billing.app, 'GET', '/api/v2/management/billing/sms-devices', fin);
  assert.equal(devs.body.devices[0].broken_chain_count, 1); assert.ok(!JSON.stringify(devs.body).includes(dev.body.token), 'token never shown again');
  await call(billing.app, 'POST', `/api/v2/management/billing/sms-devices/${dev.body.id}/disable`, admin);
  assert.equal((await ingest(sms('EEEE5555', 100))).status, 401);
});

test('manual checkout: amounts run out when too many are open on one wallet', async () => {
  const opened: number[] = [];
  for (let i = 0; i < 9; i++) {
    // nine different learners (one learner asking again gets their own open checkout back)
    const r = await call(billing.app, 'POST', '/api/v2/billing/checkout', await token(randomUUID()), { planCode: 'pro_monthly', provider: 'manual', wallet: 'nagad', phone: '01812555019' });
    assert.equal(r.status, 201); opened.push(r.body.amountPaisa);
  }
  assert.equal(new Set(opened).size, 9, 'every open checkout has its own amount');
  const busy = await call(billing.app, 'POST', '/api/v2/billing/checkout', bTok, { planCode: 'pro_monthly', provider: 'manual', wallet: 'nagad', phone: '01812555019' });
  assert.deepEqual([busy.status, busy.body.error], [503, 'manual_busy']);
  clock += 31 * 60_000;                                       // expired checkouts free their amounts
  assert.equal((await call(billing.app, 'POST', '/api/v2/billing/checkout', bTok, { planCode: 'pro_monthly', provider: 'manual', wallet: 'nagad', phone: '01812555019' })).status, 201);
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
