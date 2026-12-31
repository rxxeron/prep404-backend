// Admin panel routes that v1 had and v2 lacked: question bank browse, exam list/detail/draft edit, catalog with inactive
// rows and cycle removal, exam telemetry, dashboard stats, learner directory and history, broadcasts, payment list.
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

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);
async function call(app: any, method: string, url: string, auth?: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await app.inject({ method, url, payload: body as any, headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...headers } });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}
const mcq = (stem: string, topicId = 1) => ({ stem, topicId, explanation: 'x', options: [1, 2, 3, 4].map((o) => ({ body: `${stem}/${o}`, isCorrect: o === 1 })) });

const SVC = ['content', 'assessment', 'identity', 'progress', 'billing'];
let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus();
let content: any, assessment: any, identity: any, progress: any, billing: any;
async function pump() { for (let i = 0; i < 6; i++) { let n = 0; for (const s of SVC) n += await relayOnce(dbs[s], bus); n += await bus.drain(); if (!n) return; } }
const L1 = randomUUID(), L2 = randomUUID();
let lead: string, admin: string, support: string, fin: string, l1: string, l2: string;
const qs: string[] = [];

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of SVC) dbs[s] = pgliteDb(lite, s);
  content = createContent({ db: dbs.content, verify });
  assessment = createAssessment({ db: dbs.assessment, kv: memoryKv(), bus, verify });
  identity = createIdentity({ db: dbs.identity, verify, bus, pii: piiFromEnv({}) });
  progress = createProgress({ db: dbs.progress, bus, verify });
  billing = createBilling({ db: dbs.billing, bus, verify, webhookSecrets: {} });
  [lead, admin, support, fin, l1, l2] = await Promise.all([token(randomUUID(), 'content_lead'), token(randomUUID(), 'admin'),
    token(randomUUID(), 'support'), token(randomUUID(), 'finance'), token(L1), token(L2)]);
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('physics', 'Physics'), ('biology', 'Biology');
    INSERT INTO content.chapters (subject_id, code, name) VALUES (1, 'p', 'P'), (2, 'b', 'B');
    INSERT INTO content.topics (chapter_id, code, name) VALUES (1, 'a', 'A'), (2, 'b1', 'B1');
    INSERT INTO content.exam_categories VALUES ('daily_live', 'Daily Live', 'home_hero', true, 1, 0);`);
  for (let i = 0; i < 4; i++) qs.push((await call(content.app, 'POST', '/api/v2/management/questions', lead, mcq(`Newton ${i}`))).body.id);
  qs.push((await call(content.app, 'POST', '/api/v2/management/questions', lead, mcq('Cell 100%_done', 2))).body.id);
  for (const id of qs.slice(0, 4)) await call(content.app, 'POST', `/api/v2/management/questions/${id}/review`, await token(randomUUID(), 'content_lead'), { decision: 'approve', version: 1 });
  await call(identity.app, 'PUT', '/api/v2/me/profile', l1, { displayName: 'Mitu', phone: '+8801712345678' });
  await call(identity.app, 'PUT', '/api/v2/me/profile', l2, { displayName: 'Rafi' });
  await pump();
});

test('question bank: filters, literal search, total, roles', async () => {
  const twice = await call(content.app, 'POST', '/api/v2/management/questions', lead, { stem: 'Which unit is force in?', topicId: 1,
    options: [{ body: 'newton', isCorrect: true }, { body: ' newton ', isCorrect: false }] });
  assert.equal(twice.status, 400, 'two options that read the same are refused');
  assert.match(twice.body.issues[0].message, /every option must be different/);
  const all = await call(content.app, 'GET', '/api/v2/management/questions', lead);
  assert.equal(all.status, 200); assert.equal(all.body.total, 5);
  assert.equal(all.body.questions[0].options.length, 4);
  assert.equal((await call(content.app, 'GET', '/api/v2/management/questions?subjectId=2', lead)).body.total, 1);
  assert.equal((await call(content.app, 'GET', '/api/v2/management/questions?status=approved', lead)).body.total, 4);
  assert.equal((await call(content.app, 'GET', '/api/v2/management/questions?search=100%25_', lead)).body.total, 1, '% and _ are literal');
  assert.equal((await call(content.app, 'GET', '/api/v2/management/questions?search=n%25w', lead)).body.total, 0, 'a %% does not match any text');
  const page = await call(content.app, 'GET', '/api/v2/management/questions?limit=2&offset=2', lead);
  assert.deepEqual([page.body.questions.length, page.body.total], [2, 5]);
  assert.equal((await call(content.app, 'GET', '/api/v2/management/questions', l1)).status, 403);
});

let examId: string;
test('exams: list, detail with questions, draft-only edit, telemetry', async () => {
  const soon = Date.now() + 3_600_000;
  examId = (await call(content.app, 'POST', '/api/v2/management/exams', lead, { slug: 'gap-1', title: 'Gap 1', categorySlug: 'daily_live',
    opensAt: new Date(soon).toISOString(), closesAt: new Date(soon + 7_200_000).toISOString(), durationSec: 600, questionIds: qs.slice(0, 2) })).body.id;
  const list = await call(content.app, 'GET', '/api/v2/management/exams?status=draft', admin);
  assert.equal(list.body.exams[0].question_count, 2);
  const edit = await call(content.app, 'PUT', `/api/v2/management/exams/${examId}`, lead, { title: 'Gap one', questionIds: qs.slice(0, 3) });
  assert.equal(edit.status, 200);
  const d = await call(content.app, 'GET', `/api/v2/management/exams/${examId}`, lead);
  assert.deepEqual([d.body.exam.title, d.body.questions.length], ['Gap one', 3]);
  assert.equal((await call(content.app, 'PUT', `/api/v2/management/exams/${examId}`, lead, { closesAt: new Date(soon - 1000).toISOString() })).body.error, 'invalid_window');
  assert.equal((await call(content.app, 'PUT', `/api/v2/management/exams/${examId}`, lead, {})).status, 400);
  assert.equal((await call(content.app, 'POST', `/api/v2/management/exams/${examId}/publish`, lead)).status, 200);
  assert.equal((await call(content.app, 'PUT', `/api/v2/management/exams/${examId}`, lead, { title: 'Late' })).body.error, 'not_draft');
  await pump();
  const t = await call(assessment.app, 'GET', `/api/v2/management/exams/${examId}/telemetry`, admin);
  assert.equal(t.status, 200); assert.equal(t.body.telemetry.started, 0);
  assert.equal((await call(assessment.app, 'GET', `/api/v2/management/exams/${examId}/telemetry`, l1)).status, 403);
});

test('catalog: inactive rows are listed; cycles can be removed, audited', async () => {
  await call(content.app, 'PUT', '/api/v2/management/catalog/institutions/DU', admin, { name: 'University of Dhaka', kind: 'public_university' });
  await call(content.app, 'PUT', '/api/v2/management/catalog/institutions/DU/units/KA', admin, { name: 'Science', isActive: false });
  await call(content.app, 'PUT', '/api/v2/management/catalog/institutions/DU/cycles', admin, { label: 'Spring 2027', sourceUrl: 'https://admission.eis.du.ac.bd/' });
  const m = await call(content.app, 'GET', '/api/v2/management/catalog/institutions', admin);
  const du = m.body.institutions.find((i: any) => i.code === 'DU');
  assert.deepEqual([du.units[0].isActive, du.cycles.length], [false, 1]);
  assert.equal((await call(content.app, 'GET', '/api/v2/catalog/institutions')).body.institutions[0].units.length, 0, 'public list hides it');
  assert.equal((await call(content.app, 'DELETE', '/api/v2/management/catalog/institutions/du/cycles/Spring%202027', admin)).status, 200);
  assert.equal((await call(content.app, 'DELETE', '/api/v2/management/catalog/institutions/du/cycles/Spring%202027', admin)).status, 404);
  assert.equal((await call(content.app, 'GET', '/api/v2/management/catalog/institutions', support)).status, 403);
});

test('dashboard stats and learner directory: no name search, last 4 digits only, audited', async () => {
  const s = await call(identity.app, 'GET', '/api/v2/management/stats', admin);
  assert.equal(s.status, 200); assert.ok(s.body.learners >= 2);
  const l = await call(identity.app, 'GET', '/api/v2/management/learners', support);
  assert.equal(l.status, 200); assert.ok(l.body.total >= 2);
  const mitu = l.body.learners.find((x: any) => x.id === L1);
  assert.equal(mitu.phone_last_four, '5678'); assert.equal(JSON.stringify(l.body).includes('1712345678'), false);
  assert.equal((await call(identity.app, 'GET', '/api/v2/management/learners', lead)).status, 403);
  const find = (q: string) => call(identity.app, 'GET', `/api/v2/management/learners?q=${encodeURIComponent(q)}`, support);
  for (const q of ['01712-345678', '+8801712345678', L1]) {
    const r = await find(q);
    assert.deepEqual([r.body.total, r.body.learners.map((x: any) => x.id)], [1, [L1]], q);
  }
  assert.equal((await find('nobody@example.com')).body.total, 0);
  for (const q of ['Mitu', '5678', '%']) assert.equal((await find(q)).status, 400, 'names and partial numbers are refused');
  assert.equal((await call(identity.app, 'GET', '/api/v2/management/learners?curriculum=ib', support)).body.total, 0);
  const { rows: [seen] } = await lite.query<any>(`SELECT bool_or(concat(before::text, after::text) LIKE '%345678%') leaked FROM identity.audit_log`);
  assert.equal(seen.leaked, false, 'the audit log never stores what was typed');
  const { rows } = await lite.query<any>(`SELECT count(*)::int n FROM identity.audit_log WHERE action LIKE '%learners.list_view'`);
  assert.ok(rows[0].n >= 1);
  assert.equal((await call(progress.app, 'GET', '/api/v2/management/activity-stats', admin)).status, 200);
});

test('learner history: attempts and progress, audited', async () => {
  const a = await call(assessment.app, 'GET', `/api/v2/management/learners/${L1}/attempts`, support);
  assert.deepEqual([a.status, a.body.attempts.length], [200, 0]);
  const p = await call(progress.app, 'GET', `/api/v2/management/learners/${L1}/progress`, support);
  assert.equal(p.status, 200); assert.ok(p.body.stats);
  assert.equal((await call(progress.app, 'GET', `/api/v2/management/learners/${L1}/progress`, lead)).status, 403);
  await pump();
  const { rows } = await lite.query<any>(`SELECT count(*)::int n FROM identity.audit_log WHERE action IN ('assessment:learner.attempts_view', 'progress:learner.progress_view')`);
  assert.equal(rows[0].n, 2);
});

test('broadcast: reaches every learner once, recorded, only https links', async () => {
  const b = await call(progress.app, 'POST', '/api/v2/management/notifications/broadcast', admin, { title: 'Mock tonight', body: 'Full mock at 9pm', targetRoute: '/exams' });
  assert.equal(b.status, 201); assert.equal(b.body.recipients, 2);
  assert.equal((await call(progress.app, 'GET', '/api/v2/me/notifications', l1)).body.items.some((n: any) => n.title === 'Mock tonight'), true);
  assert.equal((await call(progress.app, 'POST', '/api/v2/management/notifications/broadcast', admin, { title: 'x', body: 'y', externalUrl: 'http://evil' })).status, 400);
  assert.equal((await call(progress.app, 'POST', '/api/v2/management/notifications/broadcast', support, { title: 'x', body: 'y' })).status, 403);
  const h = await call(progress.app, 'GET', '/api/v2/management/notifications/history', support);
  assert.deepEqual([h.body.broadcasts.length, h.body.broadcasts[0].recipients], [1, 2]);
});

test('payments list: filters and 30-day totals for finance', async () => {
  await lite.exec(`INSERT INTO billing.plans (code, name, price_paisa, period_days, features) VALUES ('pro_monthly', 'Pro', 49900, 30, '{ai_tutor}');
    INSERT INTO billing.payments (user_id, plan_code, provider, amount_paisa, list_price_paisa, status, settled_at)
      VALUES ('${L1}', 'pro_monthly', 'sslcommerz', 49900, 49900, 'succeeded', now()), ('${L2}', 'pro_monthly', 'sslcommerz', 49900, 49900, 'failed', NULL);`);
  const r = await call(billing.app, 'GET', '/api/v2/management/billing/payments', fin);
  assert.equal(r.status, 200); assert.equal(r.body.total, 2);
  assert.deepEqual([r.body.summary.revenue_30d_paisa, r.body.summary.succeeded_30d], [49900, 1]);
  assert.equal((await call(billing.app, 'GET', '/api/v2/management/billing/payments?status=failed', fin)).body.payments[0].user_id, L2);
  assert.equal((await call(billing.app, 'GET', '/api/v2/management/billing/payments', support)).status, 403);
});

test('exam telemetry: leaderboard, tie-break by time, distribution, median and avg time', async () => {
  const L3 = randomUUID();
  const t0 = new Date('2026-12-13T10:00:00Z');
  const addSec = (s: number) => new Date(t0.getTime() + s * 1000).toISOString();
  const dl = addSec(600);
  await lite.exec(`INSERT INTO assessment.attempts (id, exam_id, exam_version, user_id, status, score, started_at, deadline_at, submitted_at, graded_at) VALUES
    ('${randomUUID()}', '${examId}', 1, '${L1}', 'graded', 60, '${t0.toISOString()}', '${dl}', '${addSec(100)}', '${addSec(101)}'),
    ('${randomUUID()}', '${examId}', 1, '${L1}', 'graded', 90, '${t0.toISOString()}', '${dl}', '${addSec(180)}', '${addSec(181)}'),
    ('${randomUUID()}', '${examId}', 1, '${L2}', 'graded', 90, '${t0.toISOString()}', '${dl}', '${addSec(120)}', '${addSec(121)}'),
    ('${randomUUID()}', '${examId}', 1, '${L3}', 'graded', 30, '${t0.toISOString()}', '${dl}', '${addSec(300)}', '${addSec(301)}');`);
  const res = await call(assessment.app, 'GET', `/api/v2/management/exams/${examId}/telemetry`, admin);
  assert.equal(res.status, 200);
  assert.equal(res.body.telemetry.median_score, 90);
  assert.equal(res.body.telemetry.avg_time_sec, 200);
  assert.equal(res.body.leaderboard.length, 3);
  assert.deepEqual(res.body.leaderboard.map((r: any) => [r.rank, r.userId, r.score, r.timeTakenSec]), [
    [1, L2, 90, 120],
    [2, L1, 90, 180],
    [3, L3, 30, 300],
  ]);
  assert.equal(res.body.leaderboard[0].name, 'Rafi');
  assert.equal(res.body.leaderboard[1].name, 'Mitu');
  assert.equal(res.body.leaderboard[2].name, 'Deleted learner');
  assert.equal(res.body.distribution.length, 10);
  assert.equal(res.body.distribution.reduce((n: number, b: any) => n + b.count, 0), 3);
  assert.ok(typeof res.body.generatedAt === 'string');
});

test('audit: reviews, coupons and names show up, so the log answers who did what', async () => {
  const LEAD = randomUUID(); const named = await token(LEAD, 'content_lead');
  await call(identity.app, 'PUT', '/api/v2/me/profile', named, { displayName: 'Nadia' });
  const id = (await call(content.app, 'POST', '/api/v2/management/questions', named, mcq('Unclear question'))).body.id;
  assert.equal((await call(content.app, 'POST', `/api/v2/management/questions/${id}/review`, named, { decision: 'reject', version: 1, note: 'no unit given' })).status, 200);
  const endsAt = new Date(Date.now() + 86_400_000).toISOString();
  assert.equal((await call(billing.app, 'POST', '/api/v2/management/coupons', fin, { code: 'AUDIT10', kind: 'percent', value: 10, endsAt })).status, 201);
  assert.equal((await call(billing.app, 'POST', '/api/v2/management/coupons/AUDIT10/deactivate', fin)).status, 200);
  assert.equal((await call(billing.app, 'POST', '/api/v2/management/coupons/AUDIT10/deactivate', fin)).status, 404, 'already off: nothing to record');
  await pump();
  const items = async (q: string) => (await call(identity.app, 'GET', `/api/v2/management/audit-log?${q}`, admin)).body.items;
  const [review] = await items(`targetId=${id}&action=content:question.`);
  assert.deepEqual([review.action, review.actor_name, review.after.status, review.after.note], ['content:question.reject', 'Nadia', 'rejected', 'no unit given']);
  assert.deepEqual((await items('targetId=AUDIT10')).map((e: any) => e.action), ['billing:coupon.deactivate', 'billing:coupon.create']);
});
