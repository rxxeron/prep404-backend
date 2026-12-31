// Admin and ops parity: reschedule, incidents, coverage, results CSV, report triage, one audit log across services,
// staff list + reset, support desk, audited learner lookup, health dashboard, AI reply moderation, learning analytics.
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
import { piiFromEnv } from '../packages/platform/src/pii.ts';

// one PII instance seeds fixtures and runs identity, whatever keys the environment has
const pii = piiFromEnv({});
import { createAi, type Llm } from '../services/ai/src/app.ts';
import { createProgress } from '../services/progress/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);

let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus();
let content: any, assessment: any, identity: any, ai: any, progress: any;
const SVC = ['content', 'assessment', 'identity', 'ai', 'progress'];
async function pump() { for (let i = 0; i < 6; i++) { let n = 0; for (const s of SVC) n += await relayOnce(dbs[s], bus); n += await bus.drain(); if (!n) return; } }
async function call(app: any, method: string, url: string, auth?: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await app.inject({ method, url, payload: body as any, headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...headers } });
  const json = String(r.headers['content-type'] ?? '').includes('json');
  return { status: r.statusCode, body: r.body && json ? JSON.parse(r.body) : r.body, headers: r.headers };
}
const mcq = (stem: string) => ({ stem, topicId: 1, explanation: 'x', options: [1, 2, 3, 4].map((o) => ({ body: `${stem}/${o}`, isCorrect: o === 1 })) });
const llm: Llm = async () => ({ text: 'The answer is 42.', model: 'fake', inputTokens: 1, outputTokens: 1 });
const resets: string[] = [];

const LEAD = randomUUID(), ADMIN = randomUUID(), SUPPORT = randomUUID(), L1 = randomUUID(), L2 = randomUUID();
let lead: string, admin: string, support: string, sup: string, l1: string, l2: string, analyst: string;
const qs: string[] = [];
before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of SVC) dbs[s] = pgliteDb(lite, s);
  content = createContent({ db: dbs.content, verify });
  assessment = createAssessment({ db: dbs.assessment, kv: memoryKv(), bus, verify });
  const fakeFetch: typeof fetch = async (u: any) => String(u).includes('down') ? Promise.reject(new Error('ECONNREFUSED'))
    : new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  identity = createIdentity({ db: dbs.identity, verify, bus, pii, sendPasswordReset: async (e) => { resets.push(e); }, setStaffClaim: async (u, r) => { if (claimDown) throw new Error('supabase down'); claims.set(u, r); },
    serviceUrls: { content: 'http://content:4142', ai: 'http://down:4146' }, fetchImpl: fakeFetch });
  ai = createAi({ db: dbs.ai, bus, verify, llm });
  progress = createProgress({ db: dbs.progress, bus, verify });
  [lead, admin, support, sup, l1, l2, analyst] = await Promise.all([token(LEAD, 'content_lead'), token(ADMIN, 'admin'), token(SUPPORT, 'support'),
    token(randomUUID(), 'super_admin'), token(L1), token(L2), token(randomUUID(), 'analyst')]);
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('physics', 'Physics'), ('biology', 'Biology');
    INSERT INTO content.chapters (subject_id, code, name) VALUES (1, 'p', 'P'), (2, 'b', 'B');
    INSERT INTO content.topics (chapter_id, code, name) VALUES (1, 'a', 'A'), (2, 'b1', 'B1');
    INSERT INTO content.exam_categories VALUES ('daily_live', 'Daily Live', 'home_hero', true, 1, 0);
    INSERT INTO ai.fleet_nodes (id, base_url, priority) VALUES ('n1', 'https://n1.example', 100);`);
  for (let i = 0; i < 6; i++) qs.push((await call(content.app, 'POST', '/api/v2/management/questions', lead, mcq(`Q${i}`))).body.id);
  for (const id of qs) await call(content.app, 'POST', `/api/v2/management/questions/${id}/review`, await token(randomUUID(), 'content_lead'), { decision: 'approve', version: 1 });
  await call(identity.app, 'PUT', '/api/v2/me/profile', l1, { displayName: '=HYPERLINK("x")', phone: '+8801712345678' });
  await call(identity.app, 'PUT', '/api/v2/me/profile', l2, { displayName: 'Rafi' });
  await pump();
});

let examId: string;
test('reschedule: moves the window in assessment, guards an opened exam, lands in the shared audit log', async () => {
  const soon = Date.now() + 3_600_000;
  const ex = await call(content.app, 'POST', '/api/v2/management/exams', lead, { slug: 'mock-1', title: 'Mock 1', categorySlug: 'daily_live',
    opensAt: new Date(soon).toISOString(), closesAt: new Date(soon + 7_200_000).toISOString(), durationSec: 600, questionIds: qs.slice(0, 3) });
  examId = ex.body.id;
  await call(content.app, 'POST', `/api/v2/management/exams/${examId}/publish`, lead); await pump();
  const opens = new Date(Date.now() - 60_000).toISOString(), closes = new Date(Date.now() + 3_600_000).toISOString();
  assert.equal((await call(content.app, 'POST', `/api/v2/management/exams/${examId}/reschedule`, l1, { opensAt: opens, closesAt: closes, reason: 'x' })).status, 403);
  assert.equal((await call(content.app, 'POST', `/api/v2/management/exams/${examId}/reschedule`, lead, { opensAt: closes, closesAt: opens, reason: 'swap' })).body.error, 'bad_window');
  const r = await call(content.app, 'POST', `/api/v2/management/exams/${examId}/reschedule`, lead, { opensAt: opens, closesAt: closes, reason: 'moved earlier for the holiday' });
  assert.equal(r.status, 200); assert.equal(r.body.version, 3);
  await pump();
  const { rows: [p] } = await lite.query<any>(`SELECT version, opens_at FROM assessment.exam_projection WHERE exam_id = $1`, [examId]);
  assert.deepEqual([p.version, new Date(p.opens_at).toISOString()], [3, opens], 'assessment has the new window');
  assert.equal((await call(assessment.app, 'POST', `/api/v2/exams/${examId}/attempts`, l1, undefined, { 'idempotency-key': 'admin-ops-a1' })).status, 201, 'now open');
  const moved = await call(content.app, 'POST', `/api/v2/management/exams/${examId}/reschedule`, lead,
    { opensAt: new Date(Date.now() + 60_000).toISOString(), closesAt: closes, reason: 'try to push back' });
  assert.equal(moved.body.error, 'already_open');
  const log = await call(identity.app, 'GET', '/api/v2/management/audit-log?action=content:exam', admin);
  assert.equal(log.body.items[0].action, 'content:exam.reschedule'); assert.equal(log.body.items[0].actor_id, LEAD);
  assert.equal((await call(identity.app, 'GET', '/api/v2/management/audit-log', lead)).status, 403);
});

test('incidents: report, list, acknowledge once, resolve, no contact details in notes', async () => {
  const i = await call(content.app, 'POST', `/api/v2/management/exams/${examId}/incidents`, support, { kind: 'leak', severity: 'high', description: 'Paper photo on Facebook group' });
  assert.equal(i.status, 201);
  assert.equal((await call(content.app, 'GET', '/api/v2/management/exam-incidents?status=open', analyst)).body.items[0].exam_slug, 'mock-1');
  const st = (status: string, note: string) => call(content.app, 'POST', `/api/v2/management/exam-incidents/${i.body.id}/status`, lead, { status, note });
  assert.equal((await st('acknowledged', 'mail me at x@y.com')).status, 400);
  assert.equal((await st('acknowledged', 'checking the group')).body.status, 'acknowledged');
  assert.equal((await st('acknowledged', 'again')).status, 409);
  assert.equal((await st('resolved', 'post removed, paper replaced')).body.status, 'resolved');
  assert.equal((await st('acknowledged', 'reopen?')).status, 409);
});

test('coverage: approved per topic, empty topics, full papers a blueprint can make', async () => {
  await call(content.app, 'PUT', '/api/v2/management/blueprints/phy-mini', lead, { name: 'Physics mini', sections: [{ subjectCode: 'physics', count: 2 }, { subjectCode: 'biology', count: 1 }] });
  const c = await call(content.app, 'GET', '/api/v2/management/coverage', analyst);
  assert.equal(c.body.topics.find((t: any) => t.topic_code === 'a').approved, 6);
  assert.equal(c.body.emptyTopics, 1);
  assert.deepEqual([c.body.blueprints[0].fullPapers, c.body.blueprints[0].shortest.subjectCode], [0, 'biology'], 'no biology questions yet');
});

test('results CSV: ranked first, names, no spreadsheet formulas, audited', async () => {
  const att = (await lite.query<any>(`SELECT id FROM assessment.attempts WHERE user_id = $1`, [L1])).rows[0].id;
  const sub = await call(assessment.app, 'POST', `/api/v2/attempts/${att}/submit`, l1, { answers: [1, 2, 0], answerMs: [3000, 4000, 0] }, { 'idempotency-key': 'admin-ops-s1' });
  assert.ok(sub.status < 300, JSON.stringify(sub.body));
  while (await assessment.workOnce()) { /* grade */ }
  await pump();
  assert.equal((await lite.query<any>(`SELECT status FROM assessment.attempts WHERE id = $1`, [att])).rows[0].status, 'graded');
  assert.equal((await call(assessment.app, 'GET', `/api/v2/management/exams/${examId}/export.csv`, l1)).status, 403);
  const csv = await call(assessment.app, 'GET', `/api/v2/management/exams/${examId}/export.csv`, analyst);
  assert.equal(csv.status, 200); assert.match(String(csv.headers['content-disposition']), /mock-1-results\.csv/);
  const lines = String(csv.body).replace(/^﻿/, '').trim().split('\r\n');
  assert.equal(lines.length, 2); assert.ok(lines[0].startsWith('rank,user_id,name'));
  assert.ok(lines[1].includes(`"'=HYPERLINK(""x"")"`), 'formula is neutralised and quoted: ' + lines[1]);
  await pump();
  assert.ok((await call(identity.app, 'GET', '/api/v2/management/audit-log?action=assessment:exam.export', admin)).body.items.length === 1);
});

test('question report triage: grouped per question, resolved all at once, learner sees the outcome', async () => {
  for (const [tok, reason] of [[l1, 'wrong_key'], [l2, 'wrong_key']] as const)
    await call(assessment.app, 'POST', '/api/v2/question-reports', tok, { questionId: qs[4], reason });
  await call(assessment.app, 'POST', '/api/v2/question-reports', l2, { questionId: qs[5], reason: 'typo' });
  const q = await call(assessment.app, 'GET', '/api/v2/management/question-reports', lead);
  assert.deepEqual(q.body.items.map((i: any) => [i.question_id, i.reports]), [[qs[4], 2], [qs[5], 1]]);
  assert.equal(q.body.items[0].stem, 'Q4');
  const r = await call(assessment.app, 'POST', `/api/v2/management/questions-reports-typo/x`, lead, {});
  assert.equal(r.status, 404);
  const res = await call(assessment.app, 'POST', `/api/v2/management/question-reports/${qs[4]}/resolve`, lead, { status: 'accepted', resolution: 'Key fixed to option 2' });
  assert.deepEqual([res.body.status, res.body.resolved], ['accepted', 2]);
  assert.equal((await call(assessment.app, 'POST', `/api/v2/management/question-reports/${qs[4]}/resolve`, lead, { status: 'accepted', resolution: 'again' })).status, 404);
  const mine = await call(assessment.app, 'GET', '/api/v2/me/question-reports', l1);
  assert.deepEqual([mine.body.items[0].status, mine.body.items[0].resolution], ['accepted', 'Key fixed to option 2']);
});

const claims = new Map<string, string | null>(); let claimDown = false;
test('staff role reaches the Supabase claim: set, changed, removed; retried while Supabase is down', async () => {
  const S = randomUUID();
  await lite.query(`INSERT INTO identity.users (id) VALUES ($1)`, [S]);
  assert.equal((await call(identity.app, 'PUT', `/api/v2/management/staff/${S}`, sup, { role: 'reviewer' })).status, 200);
  await pump();
  assert.equal(claims.get(S), 'reviewer');
  // Supabase down: the delivery fails and is not marked done, so a redelivery (as Redis Streams does) applies it
  claimDown = true;
  await call(identity.app, 'PUT', `/api/v2/management/staff/${S}`, sup, { role: 'support' });
  await relayOnce(dbs.identity, bus); const failed = bus.pending.filter((e) => e.topic === 'staff.role_changed');
  await bus.drain().catch(() => {});
  assert.equal(claims.get(S), 'reviewer', 'not applied while down');
  claimDown = false;
  for (const e of failed) await identity.onEvent(e);
  assert.equal(claims.get(S), 'support', 'applied on redelivery');
  await call(identity.app, 'PUT', `/api/v2/management/staff/${S}`, sup, { role: 'support', active: false }); await pump();
  assert.equal(claims.get(S), null, 'deactivated staff lose the claim');
});

test('staff list and password reset: super admin only, mail goes through the auth provider, audited', async () => {
  await lite.query(`INSERT INTO identity.users (id, email_enc, email_lookup) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET email_enc = EXCLUDED.email_enc, email_lookup = EXCLUDED.email_lookup`,
    [SUPPORT, pii.seal('support@prep404.com', 'email'), pii.lookup('support@prep404.com', 'email')]);
  await call(identity.app, 'PUT', `/api/v2/management/staff/${SUPPORT}`, sup, { role: 'support' });
  const list = await call(identity.app, 'GET', '/api/v2/management/staff', admin);
  assert.deepEqual(list.body.items.filter((s: any) => s.is_active).map((s: any) => [s.email, s.role]), [['support@prep404.com', 'support']]);
  assert.equal((await call(identity.app, 'POST', `/api/v2/management/staff/${SUPPORT}/reset-password`, admin)).status, 403);
  assert.equal((await call(identity.app, 'POST', `/api/v2/management/staff/${SUPPORT}/reset-password`, sup)).body.sent, true);
  assert.deepEqual(resets, ['support@prep404.com']);
  assert.equal((await call(identity.app, 'POST', `/api/v2/management/staff/${L1}/reset-password`, sup)).status, 404, 'learners are not staff');
  assert.equal((await call(identity.app, 'GET', '/api/v2/management/audit-log?action=staff.reset', sup)).body.items[0].target_id, SUPPORT);
});

test('support desk: learner opens, staff works it with notes, learner replies, limits and guards', async () => {
  assert.equal((await call(identity.app, 'POST', '/api/v2/support/requests', l1, { category: 'payment', subject: 'Paid', body: 'short' })).status, 400);
  const req1 = await call(identity.app, 'POST', '/api/v2/support/requests', l1, { category: 'payment', subject: 'Paid but no pro', body: 'I sent 299 via bKash yesterday', refId: 'BKC7H2Q9XL' }, { 'idempotency-key': 'support-1-abc' });
  assert.equal(req1.status, 201);
  assert.equal((await call(identity.app, 'POST', '/api/v2/support/requests', l1, { category: 'payment', subject: 'Paid but no pro', body: 'I sent 299 via bKash yesterday' }, { 'idempotency-key': 'support-1-abc' })).body.id, req1.body.id);
  const queue = await call(identity.app, 'GET', '/api/v2/management/support/cases', support);
  assert.equal(queue.body.items[0].display_name, '=HYPERLINK("x")');
  assert.equal((await call(identity.app, 'GET', '/api/v2/management/support/cases', l1)).status, 403);
  const set = (status: string, note: string) => call(identity.app, 'POST', `/api/v2/management/support/cases/${req1.body.id}/status`, support, { status, note });
  assert.equal((await set('in_progress', 'call 01712345678')).status, 400);
  assert.equal((await set('resolved', 'Found it, Pro is active now')).body.status, 'resolved');
  await call(identity.app, 'POST', `/api/v2/support/requests/${req1.body.id}/reply`, l1, { body: 'Still shows free' });
  const mine = await call(identity.app, 'GET', '/api/v2/support/requests', l1);
  assert.equal(mine.body.items[0].status, 'open', 'a learner reply reopens a resolved case');
  assert.deepEqual(mine.body.items[0].replies.map((r: any) => r.fromStaff), [true, false]);
  assert.equal((await call(identity.app, 'GET', '/api/v2/support/requests', l2)).body.items.length, 0);
  await set('closed', 'Fixed after app update');
  assert.equal((await set('in_progress', 'again')).body.error, 'closed');
  assert.equal((await call(identity.app, 'POST', `/api/v2/support/requests/${req1.body.id}/reply`, l1, { body: 'hello?' })).status, 404);
  for (let i = 0; i < 5; i++) await call(identity.app, 'POST', '/api/v2/support/requests', l2, { category: 'bug', subject: `Bug ${i}`, body: 'The app crashes on open' });
  assert.equal((await call(identity.app, 'POST', '/api/v2/support/requests', l2, { category: 'bug', subject: 'Bug 6', body: 'The app crashes on open' })).body.error, 'too_many_open');
});

test('learner lookup: by id or phone, last four digits only, every lookup audited', async () => {
  const byPhone = await call(identity.app, 'GET', '/api/v2/management/support/learners/lookup?q=01712345678', support);
  assert.equal(byPhone.body.id, L1); assert.equal(byPhone.body.phone_last_four, '5678');
  assert.ok(!JSON.stringify(byPhone.body).includes('01712345678') && !('email' in byPhone.body));
  assert.equal((await call(identity.app, 'GET', `/api/v2/management/support/learners/lookup?q=${L2}`, support)).body.display_name, 'Rafi');
  assert.equal((await call(identity.app, 'GET', '/api/v2/management/support/learners/lookup?q=01999999999', support)).status, 404);
  assert.equal((await call(identity.app, 'GET', '/api/v2/management/support/learners/lookup?q=rafi', support)).status, 400, 'no name search');
  const log = await call(identity.app, 'GET', `/api/v2/management/audit-log?action=support.learner_lookup&actorId=${SUPPORT}`, admin);
  assert.deepEqual(log.body.items.map((i: any) => i.after.result), ['not_found', 'found', 'found']);
});

test('health dashboard', async () => {
  const h = await call(identity.app, 'GET', '/api/v2/management/health', analyst);
  assert.equal(h.body.ok, false);
  assert.deepEqual(h.body.services.map((s: any) => [s.name, s.ok]), [['content', true], ['ai', false]]);
  assert.equal(h.body.services[1].error, 'unreachable');
});

test('AI reply moderation: queue shows the prompt and reply, review once, audited', async () => {
  const c = (await call(ai.app, 'POST', '/api/v2/ai/conversations', l2, { persona: 'tutor' })).body.conversationId;
  const m = await call(ai.app, 'POST', `/api/v2/ai/conversations/${c}/messages`, l2, { body: 'what is 6x7?' });
  await call(ai.app, 'POST', `/api/v2/ai/messages/${m.body.messageId}/report`, l2, { reason: 'wrong answer' });
  const q = await call(ai.app, 'GET', '/api/v2/management/ai-response-reports', support);
  assert.deepEqual([q.body.items[0].prompt, q.body.items[0].reply], ['what is 6x7?', 'The answer is 42.']);
  assert.ok(!('user_id' in q.body.items[0]), 'reporter not exposed');
  const id = q.body.items[0].id;
  assert.equal((await call(ai.app, 'POST', `/api/v2/management/ai-response-reports/${id}/review`, l2, { status: 'dismissed', note: 'nah' })).status, 403);
  assert.equal((await call(ai.app, 'POST', `/api/v2/management/ai-response-reports/${id}/review`, support, { status: 'dismissed', note: '42 is correct' })).body.status, 'dismissed');
  assert.equal((await call(ai.app, 'POST', `/api/v2/management/ai-response-reports/${id}/review`, support, { status: 'actioned', note: 'again' })).status, 409);
  await pump();
  assert.equal((await call(identity.app, 'GET', '/api/v2/management/audit-log?action=ai:', admin)).body.items.length, 1);
});

test('learning analytics: aggregates only, staff only', async () => {
  assert.equal((await call(progress.app, 'GET', '/api/v2/management/analytics/learning', l1)).status, 403);
  const a = await call(progress.app, 'GET', '/api/v2/management/analytics/learning?days=7', analyst);
  assert.equal(a.status, 200); assert.ok(a.body.totals.learners >= 1);
  assert.ok(a.body.daily.length >= 1 && a.body.daily[0].questions === 2);
  assert.ok(!JSON.stringify(a.body).includes(L1), 'no learner ids');
});

test('an attempt started before a reschedule saves and grades on the version it started on', async () => {
  const opens = new Date(Date.now() - 60_000).toISOString();
  const ex = await call(content.app, 'POST', '/api/v2/management/exams', lead, { slug: 'mock-late', title: 'Mock late', categorySlug: 'daily_live', institutionCode: 'DU',
    opensAt: opens, closesAt: new Date(Date.now() + 3_600_000).toISOString(), durationSec: 600, questionIds: qs.slice(3, 6) });
  assert.equal(ex.status, 201, JSON.stringify(ex.body));
  assert.equal((await call(content.app, 'POST', `/api/v2/management/exams/${ex.body.id}/publish`, lead)).status, 200); await pump();
  const l3 = await token(randomUUID());
  const started = await call(assessment.app, 'POST', `/api/v2/exams/${ex.body.id}/attempts`, l3, undefined, { 'idempotency-key': 'late-start-a3' });
  assert.equal(started.status, 201, JSON.stringify(started.body));
  // extending the close time publishes a newer version; the attempt keeps its own
  const r = await call(content.app, 'POST', `/api/v2/management/exams/${ex.body.id}/reschedule`, lead, { opensAt: opens, closesAt: new Date(Date.now() + 7_200_000).toISOString(), reason: 'more time' });
  assert.equal(r.status, 200); await pump();
  const set = { answers: [1, 0, 0], answerMs: [1000, 0, 0] };
  assert.equal((await call(assessment.app, 'PUT', `/api/v2/attempts/${started.body.attemptId}/answers`, l3, set)).status, 204);
  assert.equal((await call(assessment.app, 'POST', `/api/v2/attempts/${started.body.attemptId}/submit`, l3, set, { 'idempotency-key': 'late-submit-s3' })).status, 202);
  while (await assessment.workOnce()) { /* grade */ }
  assert.equal((await call(assessment.app, 'GET', `/api/v2/attempts/${started.body.attemptId}`, l3)).body.status, 'graded');
});
