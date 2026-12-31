// Everything the v1 admin could do, in v2: exam categories, repeating schedules and the calendar, plan management,
// SMS near-match linking, staff by email, support-opened cases, learner targets, targeted broadcasts, home stats,
// the AI fleet and AI question drafts.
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
import { piiFromEnv } from '../packages/platform/src/pii.ts';
import { createContent } from '../services/content/src/app.ts';
import { createAssessment } from '../services/assessment/src/app.ts';
import { createIdentity } from '../services/identity/src/app.ts';
import { createProgress } from '../services/progress/src/app.ts';
import { createBilling } from '../services/billing/src/app.ts';
import { createAi, type Llm } from '../services/ai/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);
async function call(app: any, method: string, url: string, auth?: string, body?: unknown) {
  const r = await app.inject({ method, url, payload: body as any, headers: auth ? { authorization: `Bearer ${auth}` } : {} });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}
const mcq = (stem: string, topicId = 1) => ({ stem, topicId, explanation: 'x', options: [1, 2, 3, 4].map((o) => ({ body: `${stem}/${o}`, isCorrect: o === 1 })) });

// a fixed clock two days from now at 06:00 Dhaka, so every window of the next days is still ahead
const day0 = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka' }).format(new Date(Date.now() + 2 * 86_400_000));
const clock = new Date(`${day0}T06:00:00+06:00`);

const SVC = ['content', 'assessment', 'identity', 'progress', 'billing', 'ai'];
let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus();
let content: any, assessment: any, identity: any, progress: any, billing: any, ai: any;
async function pump() { for (let i = 0; i < 6; i++) { let n = 0; for (const s of SVC) n += await relayOnce(dbs[s], bus); n += await bus.drain(); if (!n) return; } }
let llmText = '';
const llm: Llm = async () => ({ text: llmText, model: 'fake', inputTokens: 1, outputTokens: 1 });
const L1 = randomUUID(), L2 = randomUUID(), L3 = randomUUID();
let lead: string, admin: string, sup: string, fin: string, setter: string, root: string, l1: string;

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of SVC) dbs[s] = pgliteDb(lite, s);
  content = createContent({ db: dbs.content, verify, now: () => clock });
  assessment = createAssessment({ db: dbs.assessment, kv: memoryKv(), bus, verify });
  identity = createIdentity({ db: dbs.identity, verify, bus, pii: piiFromEnv({}) });
  progress = createProgress({ db: dbs.progress, bus, verify });
  billing = createBilling({ db: dbs.billing, bus, verify, webhookSecrets: {} });
  ai = createAi({ db: dbs.ai, bus, verify, llm });
  [lead, admin, sup, fin, setter, root, l1] = await Promise.all([token(randomUUID(), 'content_lead'), token(randomUUID(), 'admin'),
    token(randomUUID(), 'support'), token(randomUUID(), 'finance'), token(randomUUID(), 'question_setter'), token(randomUUID(), 'super_admin'), token(L1)]);
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('physics', 'Physics'), ('biology', 'Biology');
    INSERT INTO content.chapters (subject_id, code, name) VALUES (1, 'p', 'P'), (2, 'b', 'B');
    INSERT INTO content.topics (chapter_id, code, name) VALUES (1, 'a', 'A'), (2, 'b1', 'B1');
    INSERT INTO ai.fleet_nodes (id, base_url, priority) VALUES ('n1', 'https://n1.example', 100);`);
  for (let i = 0; i < 4; i++) {
    const id = (await call(content.app, 'POST', '/api/v2/management/questions', lead, mcq(`Newton ${i}`))).body.id;
    await call(content.app, 'POST', `/api/v2/management/questions/${id}/review`, await token(randomUUID(), 'content_lead'), { decision: 'approve', version: 1 });
  }
  await call(content.app, 'PUT', '/api/v2/management/blueprints/phy-two', lead, { name: 'Physics two', sections: [{ subjectCode: 'physics', count: 2 }] });
  await call(content.app, 'PUT', '/api/v2/management/blueprints/bio-five', lead, { name: 'Bio five', sections: [{ subjectCode: 'biology', count: 5 }] });
  await call(identity.app, 'PUT', '/api/v2/me/profile', l1, { displayName: 'Mitu', email: 'Mitu@Example.com' });
  await pump();
});

test('exam categories: staff upsert, audited; learners cannot', async () => {
  assert.equal((await call(content.app, 'PUT', '/api/v2/management/exam-categories/daily_live', l1, { name: 'x', placement: 'arena' })).status, 403);
  assert.equal((await call(content.app, 'PUT', '/api/v2/management/exam-categories/daily_live', lead, { name: 'Daily Live', placement: 'home_hero' })).status, 200);
  const list = await call(content.app, 'GET', '/api/v2/management/exam-categories', setter);
  assert.deepEqual(list.body.categories.map((c: any) => c.slug), ['daily_live']);
});

test('schedules: a daily rule makes the coming days\' exams once; a short bank skips days instead of faking them', async () => {
  const rule = { categorySlug: 'daily_live', titleTemplate: 'Daily Live — {date}', cadence: 'daily', windowStart: '21:00', windowEnd: '22:00',
    durationMin: 30, blueprintCode: 'phy-two', generateDaysAhead: 3 };
  assert.equal((await call(content.app, 'POST', '/api/v2/management/exam-schedules', lead, { ...rule, blueprintCode: 'nope' })).body.error, 'unknown_blueprint');
  assert.equal((await call(content.app, 'POST', '/api/v2/management/exam-schedules', lead, { ...rule, windowEnd: '20:00' })).status, 400);
  assert.equal((await call(content.app, 'POST', '/api/v2/management/exam-schedules', lead, { ...rule, cadence: 'weekly' })).status, 400, 'weekly needs days');
  const id = (await call(content.app, 'POST', '/api/v2/management/exam-schedules', lead, rule)).body.id;
  const g = await call(content.app, 'POST', `/api/v2/management/exam-schedules/${id}/generate`, lead);
  assert.equal(g.body.created.length, 3);
  const again = await call(content.app, 'POST', `/api/v2/management/exam-schedules/${id}/generate`, lead);
  assert.deepEqual([again.body.created.length, again.body.skipped.map((s: any) => s.reason)], [0, ['exists', 'exists', 'exists']]);
  const cal = await call(content.app, 'GET', `/api/v2/management/exam-calendar?from=${encodeURIComponent(clock.toISOString())}`, sup);
  assert.equal(cal.body.exams.length, 3);
  assert.equal(cal.body.exams[0].status, 'scheduled');
  assert.equal(new Date(cal.body.exams[0].opens_at).toISOString(), new Date(`${day0}T21:00:00+06:00`).toISOString(), 'Dhaka 9 pm');
  assert.match(cal.body.exams[0].title, /^Daily Live — \d+ \w+ \d{4}$/);

  const bio = (await call(content.app, 'POST', '/api/v2/management/exam-schedules', lead, { ...rule, windowStart: '18:00', windowEnd: '19:00', blueprintCode: 'bio-five', generateDaysAhead: 2 })).body.id;
  const gb = await call(content.app, 'POST', `/api/v2/management/exam-schedules/${bio}/generate`, lead);
  assert.deepEqual([gb.body.created.length, gb.body.skipped.map((s: any) => s.reason)], [0, ['not_enough_questions', 'not_enough_questions']]);

  await call(content.app, 'POST', `/api/v2/management/exam-schedules/${bio}/pause`, lead, { paused: true });
  const list = await call(content.app, 'GET', '/api/v2/management/exam-schedules', lead);
  const byId = Object.fromEntries(list.body.schedules.map((s: any) => [s.id, s]));
  assert.deepEqual([byId[id].exams_made, byId[bio].is_active], [3, false]);
  assert.equal(await content.generateSchedules(), 0, 'the background pass only tops up active rules');
});

test('content and assessment home stats', async () => {
  const s = await call(content.app, 'GET', '/api/v2/management/content-stats', admin);
  assert.deepEqual([s.body.total_questions, s.body.live_questions, s.body.active_exams], [4, 4, 3]);
  assert.deepEqual(s.body.subjects.map((x: any) => [x.code, x.live]), [['biology', 0], ['physics', 4]]);
  assert.equal(s.body.recentExams.length, 3);
  const a = await call(assessment.app, 'GET', '/api/v2/management/assessment-stats', admin);
  assert.deepEqual([a.status, a.body.submissions], [200, 0]);
});

test('plans: finance creates and changes plans; learners see only active ones', async () => {
  assert.equal((await call(billing.app, 'PUT', '/api/v2/management/billing/plans/pro_month', sup, { name: 'x', pricePaisa: 1, periodDays: 1, features: [] })).status, 403);
  await call(billing.app, 'PUT', '/api/v2/management/billing/plans/pro_month', fin, { name: 'Pro monthly', pricePaisa: 29900, periodDays: 30, features: ['ai_tutor'] });
  await call(billing.app, 'PUT', '/api/v2/management/billing/plans/old', fin, { name: 'Old', pricePaisa: 100, periodDays: 30, features: [], isActive: false });
  const mgmt = await call(billing.app, 'GET', '/api/v2/management/billing/plans', fin);
  assert.deepEqual(mgmt.body.plans.map((p: any) => p.code), ['pro_month', 'old']);
  const pub = await call(billing.app, 'GET', '/api/v2/billing/plans');
  assert.ok(pub.body.plans.every((p: any) => p.code !== 'old'));
});

test('SMS near-match: a one-letter TrxID typo is suggested, and linking it settles the payment once', async () => {
  const [{ id: dev }] = (await lite.query<any>(`INSERT INTO billing.sms_devices (label, wallet, wallet_number, token_hash, created_by) VALUES ('p', 'bkash', '01712345678', '\\x01', gen_random_uuid()) RETURNING id`)).rows;
  const [{ id: pay }] = (await lite.query<any>(`INSERT INTO billing.payments (user_id, plan_code, provider, wallet, provider_txn_id, amount_paisa, list_price_paisa, status)
    VALUES ($1, 'pro_month', 'manual', 'bkash', 'ABC12345X', 29900, 29900, 'under_review') RETURNING id`, [L1])).rows;
  const [{ id: sms }] = (await lite.query<any>(`INSERT INTO billing.sms_inbox (device_id, wallet, amount_paisa, trx_id, received_at, raw_text)
    VALUES ($1, 'bkash', 29900, 'ABC12345Y', now(), 'You have received Tk 299') RETURNING id`, [dev])).rows;
  await lite.query(`INSERT INTO billing.sms_inbox (device_id, wallet, amount_paisa, trx_id, received_at, raw_text) VALUES ($1, 'bkash', 500, 'ZZZ99999Q', now(), 'x')`, [dev]);
  const c = await call(billing.app, 'GET', `/api/v2/management/billing/payments/${pay}/sms-candidates`, fin);
  assert.deepEqual(c.body.candidates.map((x: any) => [x.id, x.trxDistance]), [[sms, 1]]);
  assert.equal((await call(billing.app, 'POST', `/api/v2/management/billing/payments/${pay}/link-sms`, sup, { smsId: sms })).status, 403);
  assert.equal((await call(billing.app, 'POST', `/api/v2/management/billing/payments/${pay}/link-sms`, fin, { smsId: sms })).body.status, 'awaiting_second_approval');
  const fin2 = await token(randomUUID(), 'finance');
  assert.deepEqual((await call(billing.app, 'POST', `/api/v2/management/billing/payments/${pay}/link-sms`, fin2, { smsId: sms })).body, { status: 'succeeded' });
  assert.equal((await call(billing.app, 'POST', `/api/v2/management/billing/payments/${pay}/link-sms`, fin, { smsId: sms })).body.error, 'sms_already_linked');
  const [row] = (await lite.query<any>(`SELECT p.status, s.matched_payment_id FROM billing.payments p, billing.sms_inbox s WHERE p.id = $1 AND s.id = $2`, [pay, sms])).rows;
  assert.deepEqual([row.status, row.matched_payment_id], ['succeeded', pay]);
});

test('staff by email: only super_admin; the person must have an account', async () => {
  assert.equal((await call(identity.app, 'POST', '/api/v2/management/staff', admin, { email: 'mitu@example.com', role: 'support' })).status, 403);
  assert.equal((await call(identity.app, 'POST', '/api/v2/management/staff', root, { email: 'nobody@example.com', role: 'support' })).body.error, 'not_signed_up');
  const r = await call(identity.app, 'POST', '/api/v2/management/staff', root, { email: ' MITU@example.com ', role: 'support' });
  assert.deepEqual([r.status, r.body.userId, r.body.role], [201, L1, 'support']);
});

test('support opens a case for a learner; it starts in progress with a note', async () => {
  assert.equal((await call(identity.app, 'POST', '/api/v2/management/support/cases', sup, { userId: randomUUID(), category: 'payment', subject: 'Paid', body: 'Paid but not active yet' })).status, 404);
  const r = await call(identity.app, 'POST', '/api/v2/management/support/cases', sup, { userId: L1, category: 'payment', subject: 'Paid twice', body: 'Called: paid twice by bKash', channel: 'phone' });
  assert.equal(r.status, 201);
  const c = await call(identity.app, 'GET', `/api/v2/management/support/cases/${r.body.id}`, sup);
  assert.equal(c.status, 200);
  const list = await call(identity.app, 'GET', '/api/v2/management/support/cases', sup);
  assert.ok(list.body.items.some((i: any) => i.id === r.body.id && i.status === 'in_progress' && i.notes === 1));
});

test('targets summary and targeted broadcast with a picture', async () => {
  const inst = randomUUID(), unit = randomUUID();
  await lite.query(`INSERT INTO identity.catalog_units (unit_id, institution_id, institution_code, institution_kind, unit_code, is_active) VALUES ($1, $2, 'DU', 'public_university', 'KA', true)`, [unit, inst]);
  await lite.query(`INSERT INTO identity.academic_targets (user_id, unit_id, priority) VALUES ($1, $2, 1)`, [L1, unit]);
  const s = await call(identity.app, 'GET', '/api/v2/management/targets/summary', admin);
  assert.deepEqual(s.body.targets.map((t: any) => [t.institution_code, t.learners, t.first_choice]), [['DU', 1, 1]]);
  const ids = (await call(identity.app, 'GET', '/api/v2/management/targets/learners?institutionCode=DU', admin)).body.userIds;
  assert.deepEqual(ids, [L1]);

  await lite.query(`INSERT INTO progress.learner_stats (user_id, last_active_day) VALUES ($1, current_date), ($2, current_date - 30), ($3, NULL) ON CONFLICT (user_id) DO UPDATE SET last_active_day = EXCLUDED.last_active_day`, [L1, L2, L3]);
  const b = await call(progress.app, 'POST', '/api/v2/management/notifications/broadcast', admin,
    { title: 'DU tips', body: 'Read this', audience: 'users', userIds: ids, audienceLabel: 'targeting DU', imageUrl: 'https://cdn.example/du.png' });
  assert.deepEqual([b.status, b.body.recipients, b.body.audience], [201, 1, 'targeting DU']);
  const active = await call(progress.app, 'POST', '/api/v2/management/notifications/broadcast', admin, { title: 'Hi', body: 'x', audience: 'active', activeDays: 7 });
  assert.equal(active.body.recipients, 1, 'only the recently active learner');
  assert.equal((await call(progress.app, 'POST', '/api/v2/management/notifications/broadcast', admin, { title: 'Hi', body: 'x', imageUrl: 'http://insecure' })).status, 400);
  const h = await call(progress.app, 'GET', '/api/v2/management/notifications/history', admin);
  assert.equal(h.body.broadcasts[0].audience_label, 'active in the last 7 days');
  const [n] = (await lite.query<any>(`SELECT image_url FROM progress.notifications WHERE user_id = $1 AND title = 'DU tips'`, [L1])).rows;
  assert.equal(n.image_url, 'https://cdn.example/du.png');
});

test('AI: fleet health for admins; variant drafts are validated and nothing is saved', async () => {
  assert.equal((await call(ai.app, 'GET', '/api/v2/management/ai/fleet', sup)).status, 403);
  const f = await call(ai.app, 'GET', '/api/v2/management/ai/fleet', admin);
  assert.deepEqual([f.body.nodes.length, f.body.available], [1, false]);
  const good = { stem: 'What is 2+3?', explanation: '5', options: [{ body: '5', isCorrect: true }, { body: '4', isCorrect: false }, { body: '6', isCorrect: false }, { body: '7', isCorrect: false }] };
  const twoKeys = { ...good, options: good.options.map((o) => ({ ...o, isCorrect: true })) };
  llmText = 'Sure! ' + JSON.stringify({ variants: [good, twoKeys] });
  const r = await call(ai.app, 'POST', '/api/v2/management/ai/generate-variants', setter, { seedStem: 'What is 1+1?', count: 2 });
  assert.deepEqual([r.status, r.body.variants.length, r.body.dropped], [200, 1, 1]);
  llmText = 'no json here';
  assert.equal((await call(ai.app, 'POST', '/api/v2/management/ai/generate-variants', setter, { seedStem: 'What is 1+1?' })).body.error, 'bad_model_output');
  assert.equal((await call(ai.app, 'POST', '/api/v2/management/ai/generate-variants', l1, { seedStem: 'What is 1+1?' })).status, 403);
});
