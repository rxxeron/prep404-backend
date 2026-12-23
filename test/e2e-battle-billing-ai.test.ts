// End-to-end for battle, billing and ai on real Postgres (PGlite) with an in-memory bus and a manual clock.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID, createHmac } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb, type Db } from '../packages/platform/src/db.ts';
import { memoryBus, relayOnce } from '../packages/platform/src/events.ts';
import { toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { createBattle } from '../services/battle/src/app.ts';
import WebSocket from 'ws';
import { ROUNDS, ROUND_MS } from '../services/battle/src/engine.ts';
import { createBilling } from '../services/billing/src/app.ts';
import { createAi, type Llm } from '../services/ai/src/app.ts';
import { createProgress } from '../services/progress/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, role?: string) => new SignJWT({ app_metadata: role ? { prep404_staff_role: role } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);

// manual clock + scheduler: tests decide when round timers fire
let clock = Date.parse('2026-12-11T10:00:00Z');
let timers: { at: number; fn: () => void; id: number }[] = []; let tid = 0;
const schedule = (ms: number, fn: () => void) => { const id = ++tid; timers.push({ at: clock + ms, fn, id }); return () => { timers = timers.filter((t) => t.id !== id); }; };
const fireNext = () => { timers.sort((a, b) => a.at - b.at); const t = timers.shift(); if (!t) return false; clock = Math.max(clock, t.at); t.fn(); return true; };
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r)); };

let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus();
let battle: ReturnType<typeof createBattle>, billing: ReturnType<typeof createBilling>, ai: ReturnType<typeof createAi>, progress: ReturnType<typeof createProgress>;
const failing = new Set<string>(['n1']); let llmCalls: string[] = [];
const llm: Llm = async (node, turns) => { llmCalls.push(node.id); if (failing.has(node.id)) throw new Error('down');
  assert.equal(turns[0].role, 'system'); return { text: `hint for: ${turns.at(-1)!.content}`, model: 'fake', inputTokens: 5, outputTokens: 7 }; };
const BKASH_SECRET = 'whsec-bkash-test';

async function pump() { for (let i = 0; i < 5; i++) { let n = 0; for (const s of ['battle', 'billing', 'ai', 'progress']) n += await relayOnce(dbs[s], bus); n += await bus.drain(); if (!n) return; } }
async function call(app: any, method: string, url: string, auth?: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await app.inject({ method, url, payload: body as any, headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...headers } });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}
const A = randomUUID(), B = randomUUID(), C = randomUUID(), FIN = randomUUID();
let aTok: string, bTok: string, cTok: string, finTok: string;

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of ['battle', 'billing', 'ai', 'progress']) dbs[s] = pgliteDb(lite, s);
  battle = createBattle({ db: dbs.battle, bus, verify, schedule, now: () => clock });
  billing = createBilling({ db: dbs.billing, bus, verify, webhookSecrets: { bkash: BKASH_SECRET }, now: () => new Date(clock) });
  ai = createAi({ db: dbs.ai, bus, verify, llm, now: () => new Date(clock) });
  progress = createProgress({ db: dbs.progress, bus, verify });
  [aTok, bTok, cTok, finTok] = await Promise.all([token(A), token(B), token(C), token(FIN, 'finance')]);
  await lite.exec(`
    INSERT INTO battle.question_versions (question_id, version, subject_code, difficulty, stem, options, correct_option, is_current)
      SELECT gen_random_uuid(), 1, 'general', 'medium', 'Q' || g,
      '[{"pos":1,"body":"a"},{"pos":2,"body":"b"},{"pos":3,"body":"c"},{"pos":4,"body":"d"}]', 1, true FROM generate_series(1, 12) g;
    INSERT INTO billing.plans VALUES ('free', 'Free', 0, 3650, '{}', true), ('pro_monthly', 'Pro Monthly', 29900, 30, '{ai_tutor,unlimited_mocks}', true);
    INSERT INTO ai.fleet_nodes (id, base_url, priority) VALUES ('n1', 'https://n1.example', 100), ('n2', 'https://n2.example', 50);`);
});

// ---------------- battle ----------------
test('battle: 1v1 queue match is server-timed, key-safe, and persisted once with Elo + XP', async () => {
  const inbox: Record<string, any[]> = { [A]: [], [B]: [] };
  const sendTo = (u: string) => (m: any) => inbox[u].push(m);
  await battle.handle(A, sendTo(A), { type: 'QUEUE' });
  assert.equal(inbox[A][0].type, 'QUEUED');
  await battle.handle(A, sendTo(A), { type: 'QUEUE' });
  assert.equal(inbox[A].at(-1).code, 'already_playing');
  await battle.handle(B, sendTo(B), { type: 'QUEUE' });
  assert.ok(inbox[B].some((m) => m.type === 'MATCH_FOUND'));

  for (let r = 0; r < ROUNDS; r++) {
    const start = inbox[A].filter((m) => m.type === 'ROUND_START').at(-1);
    assert.equal(start.round, r); assert.ok(!('correctOption' in start.question) && !JSON.stringify(start).includes('correct'), 'no key during the round');
    clock += 2_000;
    await battle.handle(A, sendTo(A), { type: 'ANSWER', round: r, option: 1 });
    await battle.handle(A, sendTo(A), { type: 'ANSWER', round: r, option: 2 });            // duplicate ignored
    await battle.handle(A, sendTo(A), { type: 'ANSWER', round: r + 1, option: 2 });        // future round ignored
    if (r < ROUNDS - 1) await battle.handle(B, sendTo(B), { type: 'ANSWER', round: r, option: 2 });
    else { clock += ROUND_MS; fireNext(); }                                                // B times out on the last round
    await settle();                                                                        // the reveal waits for the reservation check
    const res = inbox[A].filter((m) => m.type === 'ROUND_RESULT').at(-1);
    assert.equal(res.round, r); assert.ok(res.correctOption >= 1);
    fireNext(); await settle();                                                            // reveal → next round / finish
  }
  const end = inbox[A].find((m) => m.type === "MATCH_END"); assert.ok(end, "match ended: " + JSON.stringify(inbox[A].filter((m) => m.type === "ERROR")));
  assert.equal(inbox[A].filter((m) => m.type === 'ANSWER_ACK').length, ROUNDS, 'one ack per round');

  const { rows } = await lite.query<any>(`SELECT user_id, rating, matches FROM battle.ratings ORDER BY rating DESC`);
  assert.equal(rows.length, 2); assert.equal(rows[0].matches, 1); assert.notEqual(rows[0].rating, rows[1].rating);
  assert.equal(rows[0].rating + rows[1].rating, 2000, 'Elo is zero-sum');
  await pump();
  const { rows: xp } = await lite.query<any>(`SELECT count(*)::int n FROM progress.xp_ledger WHERE reason = 'battle'`);
  assert.equal(xp[0].n, 2);
  const h = await call(battle.app, 'GET', '/api/v2/battle/history', aTok);
  assert.equal(h.body.matches.length, 1); assert.equal(h.body.matches[0].opponents.length, 1);

  const matchId = end.matchId;
  assert.equal((await call(battle.app, 'POST', '/api/v2/battle/reports', aTok, { matchId, reportedId: B, reason: 'cheating' })).status, 201);
  assert.equal((await call(battle.app, 'POST', '/api/v2/battle/reports', cTok, { matchId, reportedId: B, reason: 'cheating' })).status, 404, 'only participants report');
});

test('battle socket: token in a subprotocol (never the URL), checked before the upgrade, first QUEUE not lost', async () => {
  // a slow verifier: the upgrade must wait for it, so a QUEUE sent the moment the socket opens is still handled
  const slow: Verifier = async (t) => { await new Promise((r) => setTimeout(r, 150)); return verify(t); };
  const b2 = createBattle({ db: dbs.battle, bus: memoryBus(), verify: slow, schedule, now: () => clock });
  await b2.app.listen({ host: '127.0.0.1', port: 0 });
  const url = `ws://127.0.0.1:${(b2.app.server.address() as any).port}/ws/v2/battle`;
  try {
    const tok = await token(randomUUID());
    const ws = new WebSocket(url, ['prep404.bearer', tok]);
    const first = await new Promise<any>((resolve, reject) => {
      ws.on('open', () => ws.send(JSON.stringify({ type: 'QUEUE' })));
      ws.on('message', (m) => resolve(JSON.parse(String(m)))); ws.on('error', reject);
    });
    assert.equal(first.type, 'QUEUED'); assert.equal(ws.protocol, 'prep404.bearer', 'the server never echoes the token');
    ws.close();
    // a bad token gets a plain 401 and no socket
    const status = await new Promise<number>((resolve) => {
      const bad = new WebSocket(url, ['prep404.bearer', 'not-a-token']);
      bad.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0)); bad.on('open', () => resolve(101)); bad.on('error', () => {});
    });
    assert.equal(status, 401);
  } finally { await b2.app.close(); }
});

test('battle: PIN rooms enforce host start, capacity and lobby leave', async () => {
  const msgs: any[] = []; const s = (m: any) => msgs.push(m);
  await battle.handle(A, s, { type: 'CREATE_ROOM', capacity: 2 });
  const pin = msgs.find((m) => m.type === 'ROOM_CREATED').pin;
  await battle.handle(A, s, { type: 'START_ROOM' });
  assert.equal(msgs.at(-1).code, 'need_two_players');
  await battle.handle(B, s, { type: 'JOIN_ROOM', pin });
  await battle.handle(C, s, { type: 'JOIN_ROOM', pin });
  assert.equal(msgs.at(-1).code, 'room_full');
  await battle.handle(B, s, { type: 'START_ROOM' });
  assert.ok(!msgs.some((m) => m.type === 'MATCH_FOUND'), 'only the host can start');
  battle.engine.leave(B); battle.engine.leave(A);
  assert.equal(battle.engine.activeMatches, 0, 'empty lobby is disposed');
  await battle.handle(A, s, { type: 'BOGUS' });
  assert.equal(msgs.at(-1).code, 'bad_message');
});

// ---------------- billing ----------------
const sign = (body: object) => { const raw = JSON.stringify(body); return { raw, sig: createHmac('sha256', BKASH_SECRET).update(raw).digest('hex') }; };
async function webhook(body: object, sig?: string) {
  const s = sign(body);
  const r = await billing.app.inject({ method: 'POST', url: '/api/v2/billing/webhooks/bkash', payload: s.raw,
    headers: { 'content-type': 'application/json', 'x-prep404-signature': sig ?? s.sig } });
  return { status: r.statusCode, body: JSON.parse(r.body) };
}

test('billing: signed webhook settles once, grants entitlement, renewals stack', async () => {
  const co = await call(billing.app, 'POST', '/api/v2/billing/checkout', bTok, { planCode: 'pro_monthly', provider: 'bkash' });
  assert.equal(co.status, 201); assert.equal(co.body.amountPaisa, 29900);
  const evt = { eventId: 'evt-1', paymentId: co.body.paymentId, providerTxnId: 'BK123', status: 'succeeded', amountPaisa: 29900 };
  assert.equal((await webhook(evt, 'f'.repeat(64))).status, 401, 'bad signature rejected');
  assert.equal((await webhook(evt)).body.result, 'processed');
  assert.equal((await webhook(evt)).body.result, 'duplicate', 'replayed webhook ignored');
  const me = await call(billing.app, 'GET', '/api/v2/billing/me', bTok);
  assert.deepEqual(me.body.entitlements.features, ['ai_tutor', 'unlimited_mocks']);

  const co2 = await call(billing.app, 'POST', '/api/v2/billing/checkout', bTok, { planCode: 'pro_monthly', provider: 'bkash' });
  await webhook({ eventId: 'evt-2', paymentId: co2.body.paymentId, providerTxnId: 'BK124', status: 'succeeded', amountPaisa: 29900 });
  const until = Date.parse((await call(billing.app, 'GET', '/api/v2/billing/me', bTok)).body.entitlements.validUntil);
  assert.equal(Math.round((until - clock) / 86_400_000), 60, 'early renewal adds 30 days on top');

  const co3 = await call(billing.app, 'POST', '/api/v2/billing/checkout', cTok, { planCode: 'pro_monthly', provider: 'bkash' });
  await webhook({ eventId: 'evt-3', paymentId: co3.body.paymentId, providerTxnId: 'BK125', status: 'succeeded', amountPaisa: 100 });
  const c = await call(billing.app, 'GET', '/api/v2/billing/me', cTok);
  assert.deepEqual(c.body.entitlements.features, [], 'short payment grants nothing');
  assert.equal(c.body.payments[0].status, 'under_review');
  await pump();
});

// The receiving wallet's forwarded SMS for a TrxID, as the forwarder phone would leave it (finance approves only against one).
const receiverSms = (trxId: string, amountPaisa: number) => lite.query(`WITH d AS (INSERT INTO billing.sms_devices (label, wallet, wallet_number, token_hash, created_by)
    VALUES ('test phone', 'bkash', '01711111111', convert_to(gen_random_uuid()::text, 'UTF8'), gen_random_uuid()) RETURNING id)
  INSERT INTO billing.sms_inbox (device_id, wallet, amount_paisa, trx_id, received_at, raw_text) SELECT d.id, 'bkash', $2, $1, now(), 'test sms' FROM d`, [trxId, amountPaisa]);

test('billing: manual payment needs finance approval', async () => {
  const co = await call(billing.app, 'POST', '/api/v2/billing/checkout', aTok, { planCode: 'pro_monthly', provider: 'manual', wallet: 'bkash', phone: '01812555019' });
  assert.equal((await call(billing.app, 'POST', `/api/v2/billing/payments/${co.body.paymentId}/manual`, aTok, { txnId: 'TXN9ABC12' })).status, 200);
  assert.equal((await call(billing.app, 'POST', `/api/v2/management/billing/payments/${co.body.paymentId}/verify`, aTok, { approve: true })).status, 403);
  assert.equal((await call(billing.app, 'POST', `/api/v2/management/billing/payments/${co.body.paymentId}/verify`, finTok, { approve: true })).body.error, 'sms_required');
  await receiverSms('TXN9ABC12', 29900);
  const v1 = await call(billing.app, 'POST', `/api/v2/management/billing/payments/${co.body.paymentId}/verify`, finTok, { approve: true });
  assert.equal(v1.body.status, 'awaiting_second_approval', 'one finance person only proposes');
  const v = await call(billing.app, 'POST', `/api/v2/management/billing/payments/${co.body.paymentId}/verify`, await token(randomUUID(), 'finance'), { approve: true });
  assert.equal(v.body.status, 'succeeded');
  assert.equal((await call(billing.app, 'POST', `/api/v2/management/billing/payments/${co.body.paymentId}/verify`, finTok, { approve: true })).status, 409);
});

// ---------------- ai ----------------
test('ai: fails over across the fleet, enforces free quota, failures are not charged', async () => {
  const conv = await call(ai.app, 'POST', '/api/v2/ai/conversations', cTok, { persona: 'tutor' });
  const id = conv.body.conversationId;
  const r1 = await call(ai.app, 'POST', `/api/v2/ai/conversations/${id}/messages`, cTok, { body: 'why is v·w zero?' });
  assert.equal(r1.status, 200); assert.equal(r1.body.reply, 'hint for: why is v·w zero?');
  assert.deepEqual(llmCalls, ['n1', 'n2'], 'priority node failed, next node answered');
  failing.add('n2');
  assert.equal((await call(ai.app, 'POST', `/api/v2/ai/conversations/${id}/messages`, cTok, { body: 'x' })).status, 503);
  failing.delete('n2');
  for (let i = 0; i < 9; i++) assert.equal((await call(ai.app, 'POST', `/api/v2/ai/conversations/${id}/messages`, cTok, { body: `q${i}` })).status, 200);
  const over = await call(ai.app, 'POST', `/api/v2/ai/conversations/${id}/messages`, cTok, { body: 'one more' });
  assert.equal(over.status, 429, 'free limit is 10/day and the failed call was refunded');
  assert.equal((await call(ai.app, 'GET', `/api/v2/ai/conversations/${id}`, bTok)).status, 404, 'conversations are private');
  const st = await call(ai.app, 'GET', '/api/v2/ai/fleet/status');
  assert.deepEqual(Object.keys(st.body), ['available']);
});

test('ai: paid entitlement from billing raises the quota', async () => {
  const conv = await call(ai.app, 'POST', '/api/v2/ai/conversations', bTok, { persona: 'bhaiya_mentor' });
  const r = await call(ai.app, 'POST', `/api/v2/ai/conversations/${conv.body.conversationId}/messages`, bTok, { body: 'how to plan 30 days?' });
  assert.equal(r.status, 200); assert.equal(r.body.remainingToday, 199);
});

test('ai: conversation list (newest first, preview), soft delete, feedback, reports only on own replies', async () => {
  const c1 = (await call(ai.app, 'POST', '/api/v2/ai/conversations', aTok, { persona: 'tutor' })).body.conversationId;
  clock += 1000;
  const c2 = (await call(ai.app, 'POST', '/api/v2/ai/conversations', aTok, { persona: 'bhaiya_mentor' })).body.conversationId;
  clock += 1000;
  const r = await call(ai.app, 'POST', `/api/v2/ai/conversations/${c1}/messages`, aTok, { body: 'explain torque' });
  assert.equal(r.status, 200);
  const list = await call(ai.app, 'GET', '/api/v2/ai/conversations', aTok);
  assert.deepEqual(list.body.items.map((i: any) => i.id), [c1, c2], 'c1 has the latest activity');
  assert.equal(list.body.items[0].preview.role, 'assistant'); assert.equal(list.body.items[0].messages, 2);
  assert.equal(list.body.items[1].preview, null);
  assert.equal((await call(ai.app, 'GET', '/api/v2/ai/conversations', bTok)).body.items.some((i: any) => i.id === c1), false, 'only my own');
  const page = await call(ai.app, 'GET', '/api/v2/ai/conversations?limit=1', aTok);
  assert.equal(page.body.items.length, 1); assert.ok(page.body.next);
  assert.deepEqual((await call(ai.app, 'GET', `/api/v2/ai/conversations?limit=1&before=${encodeURIComponent(page.body.next)}`, aTok)).body.items.map((i: any) => i.id), [c2]);

  // the hint button's background question is not a chat the learner started
  const hint = (await call(ai.app, 'POST', '/api/v2/ai/conversations', aTok, { persona: 'bhaiya_mentor' })).body.conversationId;
  await call(ai.app, 'POST', `/api/v2/ai/conversations/${hint}/messages`, aTok, { body: 'Give exactly 3 short, progressive Socratic hints for this HSC/admission question' });
  assert.deepEqual((await call(ai.app, 'GET', '/api/v2/ai/conversations', aTok)).body.items.map((i: any) => i.id), [c1, c2]);

  const mid = r.body.messageId;
  assert.deepEqual((await call(ai.app, 'POST', `/api/v2/ai/messages/${mid}/feedback`, aTok, { feedback: 'down' })).body, { messageId: Number(mid), feedback: 'down' });
  assert.equal((await call(ai.app, 'POST', `/api/v2/ai/messages/${mid}/feedback`, bTok, { feedback: 'up' })).status, 404, 'not my reply');
  assert.equal((await call(ai.app, 'POST', `/api/v2/ai/messages/${mid}/feedback`, aTok, { feedback: 'meh' })).status, 400);
  const conv = await call(ai.app, 'GET', `/api/v2/ai/conversations/${c1}`, aTok);
  assert.equal(conv.body.messages.find((m: any) => m.role === 'assistant').feedback, 'down');
  assert.equal((await call(ai.app, 'POST', `/api/v2/ai/messages/${mid}/feedback`, aTok, { feedback: null })).body.feedback, null, 'cleared');

  assert.equal((await call(ai.app, 'POST', `/api/v2/ai/messages/${mid}/report`, bTok, { reason: 'wrong answer' })).status, 404, 'cannot report others');
  assert.equal((await call(ai.app, 'POST', `/api/v2/ai/messages/999999/report`, aTok, { reason: 'wrong answer' })).status, 404, 'no silent success');
  assert.equal((await call(ai.app, 'POST', `/api/v2/ai/messages/${mid}/report`, aTok, { reason: 'wrong answer' })).status, 201);

  assert.equal((await call(ai.app, 'DELETE', `/api/v2/ai/conversations/${c1}`, bTok)).status, 404);
  assert.equal((await call(ai.app, 'DELETE', `/api/v2/ai/conversations/${c1}`, aTok)).status, 204);
  assert.equal((await call(ai.app, 'DELETE', `/api/v2/ai/conversations/${c1}`, aTok)).status, 404, 'already deleted');
  assert.equal((await call(ai.app, 'GET', `/api/v2/ai/conversations/${c1}`, aTok)).status, 404);
  assert.equal((await call(ai.app, 'POST', `/api/v2/ai/conversations/${c1}/messages`, aTok, { body: 'still there?' })).status, 404);
  assert.deepEqual((await call(ai.app, 'GET', '/api/v2/ai/conversations', aTok)).body.items.map((i: any) => i.id), [c2]);
  const { rows: [kept] } = await lite.query<any>(`SELECT count(*)::int n FROM ai.response_reports rr JOIN ai.messages m ON m.id = rr.message_id WHERE m.conversation_id = $1`, [c1]);
  assert.equal(kept.n, 1, 'reported reply is kept for moderation');
});
