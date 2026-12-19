// The audit guarantees of the new schema: consent ledger, account deletion that keeps the paper trail, money tables
// that cannot be edited or deleted, hash chains that expose tampering, and the archive → verify → detach → restore drill.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID, randomBytes } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb, type Db } from '../packages/platform/src/db.ts';
import { memoryBus, relayOnce } from '../packages/platform/src/events.ts';
import { toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { createIdentity } from '../services/identity/src/app.ts';
import { createBilling } from '../services/billing/src/app.ts';
import { createProgress } from '../services/progress/src/app.ts';
import { archiveMonth, restoreMonth, verifyChains, parseKeyring, ARCHIVE_TABLES } from '../db/archive.ts';
import { replay } from '../db/replay.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);
async function call(app: any, method: string, url: string, auth?: string, body?: unknown) {
  const r = await app.inject({ method, url, payload: body as any, headers: auth ? { authorization: `Bearer ${auth}` } : {} });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}
let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus();
const SVC = ['identity', 'billing', 'progress'];
async function pump() { for (let i = 0; i < 6; i++) { let n = 0; for (const s of SVC) n += await relayOnce(dbs[s], bus); n += await bus.drain(); if (!n) return; } }
const one = async (sql: string, p: unknown[] = []) => (await lite.query<any>(sql, p)).rows[0];
const fails = async (sql: string, p: unknown[] = []) => { try { await lite.query(sql, p); return null; } catch (e: any) { return String(e.message); } };
const raw = { query: (s: string, p?: unknown[]) => lite.query(s, p as any[]) as any };

let identity: any, billing: any; const U = randomUUID(); let uTok: string, fin: string, fin2: string; let dir: string;
before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const d = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(d).sort()) await lite.exec(readFileSync(new URL(f, d), 'utf8'));
  for (const s of SVC) dbs[s] = pgliteDb(lite, s);
  identity = createIdentity({ db: dbs.identity, bus, verify });
  billing = createBilling({ db: dbs.billing, bus, verify, webhookSecrets: {} });
  createProgress({ db: dbs.progress, bus, verify });
  [uTok, fin, fin2] = await Promise.all([token(U), token(randomUUID(), 'finance'), token(randomUUID(), 'finance')]);
  await lite.exec(`INSERT INTO billing.plans VALUES ('pro_monthly', 'Pro', 29900, 30, '{ai_tutor}', true)`);
  dir = mkdtempSync(join(tmpdir(), 'prep404-archive-'));
});
after(() => rmSync(dir, { recursive: true, force: true }));

test('consent ledger: one row per real change, never edited, chained, reset of AI training on sign-out', async () => {
  assert.equal((await call(identity.app, 'PUT', '/api/v2/me/consents/analytics', uTok, { granted: true })).body.error, 'not_onboarded');
  await call(identity.app, 'PUT', '/api/v2/me/profile', uTok, { displayName: 'Rafi', email: 'rafi@example.com', phone: '+8801712345678' });
  // contact details: ciphertext at rest, readable only through the service
  const row = await one(`SELECT email_enc, phone_enc, phone_last4 FROM identity.users WHERE id = $1`, [U]);
  assert.ok(!Buffer.from(row.email_enc).includes('rafi') && !Buffer.from(row.phone_enc).includes('1712345678'), 'stored encrypted');
  assert.equal(row.phone_last4, '5678');
  const me = await call(identity.app, 'GET', '/api/v2/me', uTok);
  assert.deepEqual([me.body.profile.email, me.body.profile.phone_e164], ['rafi@example.com', '+8801712345678']);
  const other = randomUUID(); const oTok = await token(other);
  assert.equal((await call(identity.app, 'PUT', '/api/v2/me/profile', oTok, { displayName: 'X', email: 'rafi@example.com' })).status, 409, 'an email belongs to one account');
  assert.equal((await call(identity.app, 'PUT', '/api/v2/me/consents/analytics', uTok, { granted: true })).body.changed, true);
  assert.equal((await call(identity.app, 'PUT', '/api/v2/me/consents/analytics', uTok, { granted: true })).body.changed, false, 'same choice: no new row');
  await call(identity.app, 'PUT', '/api/v2/me/consents/ai_training', uTok, { granted: true });
  const c = await call(identity.app, 'GET', '/api/v2/me/consents', uTok);
  assert.deepEqual(c.body.purposes.map((p: any) => [p.purpose, p.granted]), [['analytics', true], ['ai_training', true], ['marketing', false]]);
  assert.equal((await call(identity.app, 'POST', '/api/v2/me/sign-out', uTok)).body.aiTrainingReset, true);
  assert.equal((await one(`SELECT source FROM identity.consents WHERE purpose = 'ai_training' ORDER BY id DESC LIMIT 1`)).source, 'sign_out_reset');
  assert.equal((await one(`SELECT count(*)::int n FROM identity.consents`)).n, 3);
  assert.match((await fails(`UPDATE identity.consents SET granted = false`))!, /append-only|not allowed|cannot/i);
  assert.match((await fails(`DELETE FROM identity.consents`))!, /append-only|not allowed|cannot/i);
  await pump();
  assert.equal((await one(`SELECT analytics FROM progress.consent_state WHERE user_id = $1`, [U])).analytics, true, 'progress got the analytics choice');
  assert.equal((await call(identity.app, 'GET', '/api/v2/me/analytics-consent', uTok)).body.enabled, true, 'v1 route reads the ledger');
});

let paymentId: string;
// The receiving wallet's forwarded SMS for a TrxID, as the forwarder phone would leave it (finance approves only against one).
const receiverSms = (trxId: string, amountPaisa: number) => lite.query(`WITH d AS (INSERT INTO billing.sms_devices (label, wallet, wallet_number, token_hash, created_by)
    VALUES ('test phone', 'bkash', '01711111111', convert_to(gen_random_uuid()::text, 'UTF8'), gen_random_uuid()) RETURNING id)
  INSERT INTO billing.sms_inbox (device_id, wallet, amount_paisa, trx_id, received_at, raw_text) SELECT d.id, 'bkash', $2, $1, now(), 'test sms' FROM d`, [trxId, amountPaisa]);
// Fixtures a test needs, created on demand, so each test also runs on its own (node --test --test-name-pattern …).
// In a full run the money test's own payment is reused, so nothing is created twice.
const onboard = () => call(identity.app, 'PUT', '/api/v2/me/profile', uTok, { displayName: 'Rafi', email: 'rafi@example.com', phone: '+8801712345678' });
let paid: Promise<string> | undefined;
const paidPayment = () => paid ??= (async () => {
  const co = await call(billing.app, 'POST', '/api/v2/billing/checkout', uTok, { planCode: 'pro_monthly', provider: 'manual', wallet: 'bkash', phone: '01812555019' });
  await call(billing.app, 'POST', `/api/v2/billing/payments/${co.body.paymentId}/manual`, uTok, { txnId: 'TRX9A1B2C4' });
  await receiverSms('TRX9A1B2C4', 29900);
  await call(billing.app, 'POST', `/api/v2/management/billing/payments/${co.body.paymentId}/verify`, fin, { approve: true });
  await call(billing.app, 'POST', `/api/v2/management/billing/payments/${co.body.paymentId}/verify`, fin2, { approve: true });
  return co.body.paymentId as string;
})();
test('money: amounts and parties are fixed, nothing is deleted, every change is in the chained history with who made it', async () => {
  const co = await call(billing.app, 'POST', '/api/v2/billing/checkout', uTok, { planCode: 'pro_monthly', provider: 'manual', wallet: 'bkash', phone: '01812555019' });
  assert.equal(co.status, 201); paymentId = co.body.paymentId;
  assert.equal((await call(billing.app, 'POST', `/api/v2/billing/payments/${paymentId}/manual`, uTok, { txnId: 'TRX9A1B2C3' })).body.status, 'under_review');
  assert.match((await fails(`UPDATE billing.payments SET amount_paisa = 1 WHERE id = $1`, [paymentId]))!, /cannot be changed/);
  assert.match((await fails(`UPDATE billing.payments SET user_id = gen_random_uuid() WHERE id = $1`, [paymentId]))!, /cannot be changed/);
  assert.match((await fails(`DELETE FROM billing.payments WHERE id = $1`, [paymentId]))!, /never deleted/);
  await receiverSms('TRX9A1B2C3', 29900);
  assert.equal((await call(billing.app, 'POST', `/api/v2/management/billing/payments/${paymentId}/verify`, fin, { approve: true })).body.status, 'awaiting_second_approval');
  assert.equal((await call(billing.app, 'POST', `/api/v2/management/billing/payments/${paymentId}/verify`, fin2, { approve: true })).body.status, 'succeeded');
  const hist = (await lite.query<any>(`SELECT op, changes, actor_id FROM billing.payment_events WHERE entity = 'payment' AND entity_id = $1 ORDER BY id`, [paymentId])).rows;
  assert.equal(hist[0].op, 'insert'); assert.equal(Number(hist[0].changes.amount_paisa), co.body.amountPaisa);
  assert.deepEqual(hist.slice(1).map((h) => h.changes.status?.[1]).filter(Boolean), ['under_review', 'succeeded']);
  assert.ok(hist.find((h) => h.changes.status?.[1] === 'succeeded').actor_id, 'the approval names the finance user');
  assert.equal((await one(`SELECT count(*)::int n FROM billing.payment_events WHERE entity = 'subscription'`)).n, 1);
  assert.match((await fails(`UPDATE billing.payment_events SET changes = '{}'`))!, /append-only|not allowed|cannot/i);
  assert.match((await fails(`DELETE FROM billing.payment_events`))!, /append-only|not allowed|cannot/i);
  paid = Promise.resolve(paymentId);
});

test('hash chains: intact chains verify; an edit made around the triggers is found', async () => {
  await onboard(); await paidPayment();                                     // something in every chain
  for (const r of await verifyChains(raw)) assert.ok(r.ok, `${r.table}: ${r.problem}`);
  // a superuser can switch triggers off; the chain still shows the edit
  await lite.exec(`ALTER TABLE billing.payment_events DISABLE TRIGGER payment_events_append_only;
    UPDATE billing.payment_events SET changes = changes || '{"amount_paisa": 1}' WHERE id = (SELECT min(id) FROM billing.payment_events);
    ALTER TABLE billing.payment_events ENABLE TRIGGER payment_events_append_only;`);
  const bad = (await verifyChains(raw)).find((r) => r.table === 'billing.payment_events')!;
  assert.equal(bad.ok, false); assert.match(bad.problem!, /changed or removed/);
});

test('account deletion erases personal data but keeps the user row, the consent trail and every payment', async () => {
  await onboard(); await paidPayment();
  await call(identity.app, 'POST', '/api/v2/support/requests', uTok, { category: 'payment', subject: 'Refund?', body: 'My number is in this message, please call.' });
  assert.equal((await call(identity.app, 'DELETE', '/api/v2/me', uTok)).status, 202);
  await pump();
  const u = await one(`SELECT status, email_enc, email_lookup, phone_last4 FROM identity.users WHERE id = $1`, [U]);
  assert.deepEqual([u.status, u.email_enc, u.email_lookup, u.phone_last4], ['deleted', null, null, null]);
  assert.equal((await one(`SELECT count(*)::int n FROM identity.profiles WHERE user_id = $1`, [U])).n, 0);
  assert.equal((await one(`SELECT body FROM identity.support_requests WHERE user_id = $1`, [U])).body, '[deleted by the learner]');
  const last = (await lite.query<any>(`SELECT DISTINCT ON (purpose) purpose, granted FROM identity.consents WHERE user_id = $1 ORDER BY purpose, id DESC`, [U])).rows;
  assert.ok(last.every((c) => !c.granted), 'every consent withdrawn, as new rows');
  assert.equal((await one(`SELECT count(*)::int n FROM billing.payments WHERE user_id = $1`, [U])).n, 1, 'payments stay for the accounts');
  assert.equal((await one(`SELECT count(*)::int n FROM progress.consent_state WHERE user_id = $1`, [U])).n, 0);
});

test('event replay: re-sends published events, and consumers that already applied them change nothing', async () => {
  await onboard(); await pump();
  const before = await one(`SELECT count(*)::int n FROM progress.consent_state`);
  const dry = await replay(raw, { schema: 'identity', since: new Date(0), dryRun: true });
  const total = dry.wouldReplay!.reduce((n: number, r: any) => n + r.n, 0);
  assert.ok(total > 0); assert.equal((await one(`SELECT count(*)::int n FROM identity.outbox WHERE published_at IS NULL`)).n, 0, 'a dry run changes nothing');
  const r = await replay(raw, { schema: 'identity', since: new Date(0) });
  assert.equal(r.replayed, total);
  await pump();
  assert.equal((await one(`SELECT count(*)::int n FROM identity.outbox WHERE published_at IS NULL`)).n, 0, 'all sent again');
  assert.deepEqual(await one(`SELECT count(*)::int n FROM progress.consent_state`), before, 'already-applied events are skipped');
  await assert.rejects(replay(raw, { schema: 'public; drop', since: new Date(0) }), /unknown schema/);
});

test('archive drill: export a closed month, verify, detach, keep the chain, restore for an auditor', async () => {
  // a fresh database, so the audit log's rows are in time order as in production
  const db2 = new PGlite({ extensions: { btree_gist } });
  const d = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(d).sort()) await db2.exec(readFileSync(new URL(f, d), 'utf8'));
  const q = { query: (s: string, p?: unknown[]) => db2.query(s, p as any[]) as any };
  await db2.query(`SELECT public.ensure_monthly_partitions('identity.audit_log', '2025-01-01', 2)`);   // made ahead, as the monthly job does
  const add = (at: string, action: string) => db2.query(`INSERT INTO identity.audit_log (actor_id, action, target_type, at) VALUES (gen_random_uuid(), $1, 'x', $2)`, [action, at]);
  for (const [i, at] of ['2025-01-03T10:00:00Z', '2025-01-15T09:30:00+06:00', '2025-01-31T23:59:59Z'].entries()) await add(at, `jan.${i}`);
  await add('2025-02-01T00:00:01Z', 'feb.0');
  await add(new Date().toISOString(), 'now.0');

  await assert.rejects(archiveMonth(q, ARCHIVE_TABLES[0], new Date().toISOString().slice(0, 7), dir), /not closed yet/);
  const keys = parseKeyring(`k2025:${randomBytes(32).toString('base64')}`);
  const jan = await archiveMonth(q, ARCHIVE_TABLES[0], '2025-01', dir, { keys });
  assert.deepEqual([jan.rows, jan.detached, jan.dropped], [3, true, false]);
  const m = (await db2.query<any>(`SELECT row_count, verified_at, detached_at, encode(sha256, 'hex') h, compression, encryption, key_id FROM public.archive_manifest WHERE table_name = 'audit_log'`)).rows[0];
  assert.deepEqual([m.compression, m.encryption, m.key_id], ['gzip', 'aes-256-gcm', 'k2025']);
  const file = join(dir, 'identity', 'audit_log', '2025-01.ndjson.gz.enc');
  assert.ok(!readFileSync(file).includes('jan.1'), 'the stored file does not show its contents');
  assert.equal(Number(m.row_count), 3); assert.ok(m.verified_at && m.detached_at); assert.equal(m.h, jan.sha256);
  assert.deepEqual((await db2.query<any>(`SELECT action FROM identity.audit_log ORDER BY id`)).rows.map((r) => r.action), ['feb.0', 'now.0'], 'January left the live table');
  assert.equal((await db2.query<any>(`SELECT count(*)::int n FROM identity.audit_log_2025_01`)).rows[0].n, 3, 'the detached table is kept until --drop');
  assert.equal((await archiveMonth(q, ARCHIVE_TABLES[0], '2025-01', dir, { keys })).skipped, 'already archived', 'safe to re-run');

  // the chain is followed from the archive's last hash into the rows still live
  const audit = (await verifyChains(q)).find((r) => r.table === 'identity.audit_log')!;
  assert.deepEqual([audit.ok, audit.checked], [true, 2]);
  // and still links after every live row is archived too: the next row continues from the archive
  await archiveMonth(q, ARCHIVE_TABLES[0], '2025-02', dir, { drop: true, keys });
  assert.equal((await db2.query<any>(`SELECT count(*)::int n FROM pg_class WHERE relname = 'audit_log_2025_02'`)).rows[0].n, 0, '--drop removes it');
  await add(new Date().toISOString(), 'now.1');
  assert.ok((await verifyChains(q)).find((r) => r.table === 'identity.audit_log')!.ok);

  // restore for an auditor: same rows, same hashes
  await assert.rejects(restoreMonth(q, 'identity.audit_log', '2025-01', dir), /not in ARCHIVE_KEYS/, 'no key, no data');
  const wrong = parseKeyring(`k2025:${randomBytes(32).toString('base64')}`);
  await assert.rejects(restoreMonth(q, 'identity.audit_log', '2025-01', dir, wrong), /failed decryption/);
  // after rotation the old key is still in the ring and still opens old files
  const rotated = [...parseKeyring(`k2027:${randomBytes(32).toString('base64')}`), ...keys];
  const r = await restoreMonth(q, 'identity.audit_log', '2025-01', dir, rotated);
  assert.equal(r.rows, 3);
  const restored = (await db2.query<any>(`SELECT action, at FROM restore.identity_audit_log_2025_01 ORDER BY id`)).rows;
  assert.deepEqual(restored.map((x) => x.action), ['jan.0', 'jan.1', 'jan.2']);
  assert.equal(new Date(restored[1].at).toISOString(), '2025-01-15T03:30:00.000Z', 'times survive the round trip');
  // an altered archive file is refused
  const bytes = readFileSync(file); bytes[bytes.length - 20] ^= 1; writeFileSync(file, bytes);
  await assert.rejects(restoreMonth(q, 'identity.audit_log', '2025-01', dir, keys), /does not match its manifest hash/);

  // money is copied, never detached
  assert.equal(ARCHIVE_TABLES.filter((t) => t.table.startsWith('billing.') && t.table !== 'billing.outbox').every((t) => t.mode === 'copy'), true);
  assert.equal(ARCHIVE_TABLES.some((t) => t.table === 'progress.learner_events'), false, 'consent-bound events are never archived');
});
