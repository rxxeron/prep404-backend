// Guest mode, public exams (share links), learner question browse, own question reports.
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
import { createBilling } from '../services/billing/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, o: { staffRole?: string; anon?: boolean } = {}) => new SignJWT({ app_metadata: o.staffRole ? { prep404_staff_role: o.staffRole } : {}, is_anonymous: !!o.anon })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);

let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus();
let content: any, assessment: any, identity: any, billing: any;
const SVC = ['content', 'assessment', 'identity', 'billing'];
async function pump() { for (let i = 0; i < 6; i++) { let n = 0; for (const s of SVC) n += await relayOnce(dbs[s], bus); n += await bus.drain(); if (!n) return; } }
async function call(app: any, method: string, url: string, auth?: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await app.inject({ method, url, payload: body as any, headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...headers } });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null, headers: r.headers };
}
const mcq = (stem: string, topicId: number, difficulty = 'medium') => ({ stem, topicId, difficulty, explanation: 'x', options: [1, 2, 3, 4].map((o) => ({ body: `${stem}/${o}`, isCorrect: o === 1 })) });

const minted: string[] = [];
let lead: string, learner: string; const qs: string[] = [];
before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of SVC) dbs[s] = pgliteDb(lite, s);
  content = createContent({ db: dbs.content, verify });
  assessment = createAssessment({ db: dbs.assessment, kv: memoryKv(), bus, verify });
  identity = createIdentity({ db: dbs.identity, bus, verify, guestMaxPerHour: 2,
    anonSignup: async () => { const id = randomUUID(); minted.push(id); return { access_token: await token(id, { anon: true }), refresh_token: 'r', expires_in: 3600, user: { id } }; } });
  billing = createBilling({ db: dbs.billing, bus, verify, webhookSecrets: {} });
  [lead, learner] = await Promise.all([token(randomUUID(), { staffRole: 'content_lead' }), token(randomUUID())]);
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('physics', 'Physics');
    INSERT INTO content.chapters (subject_id, code, name) VALUES (1, 'p', 'P');
    INSERT INTO content.topics (chapter_id, code, name) VALUES (1, 'a', 'A'), (1, 'b', 'B');
    INSERT INTO content.exam_categories VALUES ('daily_live', 'Daily Live', 'home_hero', true, 1, 0);
    INSERT INTO content.exam_categories VALUES ('members_mock', 'Members Mock', 'home_hero', false, 1, 1);
    INSERT INTO billing.plans VALUES ('pro_monthly', 'Pro', 29900, 30, '{}', true);`);
  for (let i = 0; i < 7; i++) qs.push((await call(content.app, 'POST', '/api/v2/management/questions', lead, mcq(`Q${i} ${i < 5 ? 'vector' : 'heat'} 50%_off`, i < 5 ? 1 : 2, i === 0 ? 'hard' : 'medium'))).body.id);
  for (const id of qs) await call(content.app, 'POST', `/api/v2/management/questions/${id}/review`, await token(randomUUID(), { staffRole: 'content_lead' }), { decision: 'approve', version: 1 });
  await pump();
});

// Each test makes what it needs: a guest is just an anonymous token (the sign-in test owns the per-network limit),
// and the open/private exams are published once, by whichever test needs them first.
const newGuest = async () => { const id = randomUUID(); return { id, tok: await token(id, { anon: true }) }; };
let examId: string;
let published: Promise<string> | undefined;
const publishExams = () => published ??= (async () => {
  // different categories, so the two windows don't collide with the no-overlap rule and both really publish
  const mk = (slug: string, isPublic: boolean) => call(content.app, 'POST', '/api/v2/management/exams', lead, { slug, title: slug, categorySlug: isPublic ? 'daily_live' : 'members_mock', isPublic,
    opensAt: new Date(Date.now() - 60_000).toISOString(), closesAt: new Date(Date.now() + 3_600_000).toISOString(), durationSec: 600, questionIds: qs.slice(5) });
  const pub = await mk('open-mock', true), priv = await mk('members-only', false);
  for (const e of [pub, priv]) assert.equal((await call(content.app, 'POST', `/api/v2/management/exams/${e.body.id}/publish`, lead)).status, 200, 'both exams publish');
  await pump(); return pub.body.id as string;
})();

test('guest sign-in: minted server-side, flagged, limited per network', async () => {
  const g = await call(identity.app, 'POST', '/api/v2/auth/guest');
  assert.equal(g.status, 201); assert.equal(g.body.isGuest, true); assert.match(String(g.headers['cache-control']), /no-store/);
  const guestTok = g.body.accessToken, guestId = g.body.userId;
  assert.equal((await lite.query<any>(`SELECT is_guest FROM identity.users WHERE id = $1`, [guestId])).rows[0].is_guest, true);
  assert.equal((await call(identity.app, 'POST', '/api/v2/auth/guest')).status, 201);
  assert.equal((await call(identity.app, 'POST', '/api/v2/auth/guest')).body.error, 'too_many_guests');
  assert.equal(minted.length, 2, 'Supabase is not called once the limit is hit');
  assert.equal((await call(identity.app, 'GET', '/api/v2/app/bootstrap', guestTok)).body.me.isGuest, true);
  const off = createIdentity({ db: dbs.identity, verify });
  assert.equal((await call(off.app, 'POST', '/api/v2/auth/guest')).body.error, 'guest_unavailable');
});

test('public exam: share-link page without sign-in, guests take it unranked, private exams stay hidden', async () => {
  examId = await publishExams(); const { tok: guestTok } = await newGuest();
  const page = await call(assessment.app, 'GET', '/api/v2/public/exams/open-mock');
  assert.equal(page.status, 200); assert.equal(page.body.open, true); assert.equal(page.body.item_count, 2);
  assert.equal(page.body.startPath, `/api/v2/exams/${examId}/attempts`);
  assert.ok(!/correct_?option|correctOption|"stem"|options/.test(JSON.stringify(page.body)), 'no paper on the landing page');
  assert.equal((await call(assessment.app, 'GET', '/api/v2/public/exams/members-only')).status, 404);
  const a = await call(assessment.app, 'POST', `/api/v2/exams/${examId}/attempts`, guestTok, undefined, { 'idempotency-key': 'guest-attempt-1' });
  assert.equal(a.status, 201, JSON.stringify(a.body));
  const { rows: [row] } = await lite.query<any>(`SELECT is_ranked FROM assessment.attempts WHERE id = $1`, [a.body.attemptId]);
  assert.equal(row.is_ranked, false, 'guest attempts never reach a leaderboard');
  const m = await call(assessment.app, 'POST', `/api/v2/exams/${examId}/attempts`, learner, undefined, { 'idempotency-key': 'member-attempt-1' });
  assert.equal((await lite.query<any>(`SELECT is_ranked FROM assessment.attempts WHERE id = $1`, [m.body.attemptId])).rows[0].is_ranked, true);
});

test('guests cannot buy; upgrading (same id, non-anonymous token) clears the flag', async () => {
  const { id: guestId, tok: guestTok } = await newGuest();
  assert.equal((await call(billing.app, 'POST', '/api/v2/billing/checkout', guestTok, { planCode: 'pro_monthly', provider: 'bkash' })).body.error, 'guest_must_upgrade');
  await call(identity.app, 'PUT', '/api/v2/me/profile', guestTok, { displayName: 'Guest Explorer' });
  assert.equal((await lite.query<any>(`SELECT is_guest FROM identity.users WHERE id = $1`, [guestId])).rows[0].is_guest, true);
  const upgraded = await token(guestId);
  await call(identity.app, 'PUT', '/api/v2/me/profile', upgraded, { displayName: 'Nadia', email: 'nadia@example.com' });
  assert.equal((await lite.query<any>(`SELECT is_guest FROM identity.users WHERE id = $1`, [guestId])).rows[0].is_guest, false);
  assert.notEqual((await call(billing.app, 'POST', '/api/v2/billing/checkout', upgraded, { planCode: 'pro_monthly', provider: 'bkash' })).body?.error, 'guest_must_upgrade');
});

test('question browse: filters, safe search, paging, no key, nothing from an open exam', async () => {
  await publishExams(); const { tok: guestTok } = await newGuest();
  assert.equal((await call(assessment.app, 'GET', '/api/v2/questions')).status, 401);
  const all = await call(assessment.app, 'GET', '/api/v2/questions?limit=100', guestTok);
  assert.equal(all.body.items.length, 5, 'Q5 and Q6 are in the open exam');
  assert.ok(!all.body.items.some((i: any) => qs.slice(5).includes(i.questionId)));
  assert.ok(!/correct|explanation/i.test(JSON.stringify(all.body)));
  assert.equal((await call(assessment.app, 'GET', '/api/v2/questions?topicIds=2', learner)).body.items.length, 0);
  assert.equal((await call(assessment.app, 'GET', '/api/v2/questions?difficulty=hard', learner)).body.items.length, 1);
  assert.equal((await call(assessment.app, 'GET', `/api/v2/questions?q=${encodeURIComponent('50%_')}`, learner)).body.items.length, 5, '% and _ are literal');
  assert.equal((await call(assessment.app, 'GET', `/api/v2/questions?q=${encodeURIComponent('%')}`, learner)).status, 400);
  const p1 = await call(assessment.app, 'GET', '/api/v2/questions?limit=3', learner);
  const p2 = await call(assessment.app, 'GET', `/api/v2/questions?limit=3&after=${p1.body.next}`, learner);
  assert.deepEqual([p1.body.items.length, p2.body.items.length, p2.body.next], [3, 2, null]);
  assert.equal(new Set([...p1.body.items, ...p2.body.items].map((i: any) => i.questionId)).size, 5);
});

test('my question reports', async () => {
  const { tok: guestTok } = await newGuest();
  assert.equal((await call(assessment.app, 'POST', '/api/v2/question-reports', learner, { questionId: qs[0], reason: 'typo', note: 'spelling' })).status, 201);
  const mine = await call(assessment.app, 'GET', '/api/v2/me/question-reports', learner);
  assert.deepEqual(mine.body.items.map((r: any) => [r.question_id, r.status]), [[qs[0], 'open']]);
  assert.equal((await call(assessment.app, 'GET', '/api/v2/me/question-reports', guestTok)).body.items.length, 0);
});

test('catalog: private-university programs and admission cycles, staff-curated with an official source', async () => {
  const put = (url: string, body: unknown, t = lead) => call(content.app, 'PUT', `/api/v2/management/catalog/institutions/${url}`, t, body);
  assert.equal((await put('NSU', { name: 'North South University', kind: 'private_university', website: 'https://www.northsouth.edu' })).status, 200);
  assert.equal((await put('NSU/units/A', { name: 'Undergraduate', examDate: '2027-01-03' })).body.error, 'source_required', 'no date without its official source');
  assert.equal((await put('NSU/units/A', { name: 'Undergraduate' })).status, 200);
  await pump();
  // identity got the unit by catalog.changed and accepts it as a target
  const nsuUnit = (await lite.query<any>(`SELECT unit_id FROM identity.catalog_units WHERE institution_code = 'NSU'`)).rows[0]?.unit_id;
  assert.ok(nsuUnit, 'catalog.changed reached identity');
  await call(identity.app, 'PUT', '/api/v2/me/profile', learner, { displayName: 'Nadia' });
  assert.equal((await call(identity.app, 'PUT', '/api/v2/me/targets', learner, { unitIds: [nsuUnit] })).body.targets, 1);
  assert.equal((await call(identity.app, 'PUT', '/api/v2/me/targets', learner, { unitIds: [randomUUID()] })).body.error, 'unknown_unit');
  assert.equal((await put('nsu/programs/cse', { name: 'BSc in CSE', degree: 'bachelor', track: 'engineering' }, learner)).status, 403);
  assert.equal((await put('nsu/programs/cse', { name: 'BSc in CSE', degree: 'bachelor', track: 'engineering', durationYears: 4, totalCredits: 130 })).status, 200);
  assert.equal((await put('XYZ/programs/cse', { name: 'BSc', degree: 'bachelor', track: 'engineering' })).status, 404);
  const cycle = { label: 'Spring 2027', applicationsOpen: '2026-11-20', applicationsClose: '2026-12-28', examDate: '2027-01-03', applicationFeePaisa: 150_000 };
  assert.equal((await put('NSU/cycles', { ...cycle, sourceUrl: 'https://some-blog.com/nsu' })).status, 400, 'unofficial source');
  assert.equal((await put('NSU/cycles', { ...cycle, applicationsClose: '2026-11-01', sourceUrl: 'https://www.northsouth.edu/admission' })).body.error, 'invalid_dates');
  assert.equal((await put('NSU/cycles', { ...cycle, sourceUrl: 'https://www.northsouth.edu/admission' })).status, 200);
  const cat = await call(content.app, 'GET', '/api/v2/catalog/institutions');
  const nsu = cat.body.institutions.find((i: any) => i.code === 'NSU');
  assert.deepEqual(nsu.programs.map((p: any) => [p.slug, Number(p.durationYears), p.totalCredits]), [['cse', 4, 130]]);
  assert.equal(nsu.admission_cycles[0].label, 'Spring 2027'); assert.equal(nsu.admission_cycles[0].source, 'https://www.northsouth.edu/admission');
  assert.equal(nsu.units[0].code, 'A');
  await pump();   // staff actions in content reach identity's audit log as staff.audited
  assert.equal((await lite.query<any>(`SELECT count(*)::int n FROM identity.audit_log WHERE action LIKE 'content:catalog.%'`)).rows[0].n, 4);
});
