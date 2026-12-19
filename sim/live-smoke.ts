// Live smoke for the docker stack (npm run live): drives the newest ported flows through the gateway on :4140 against
// real Postgres 17, Redis Streams and the relays. Seeds its own data under a unique run tag, so it can be rerun.
// Needs: docker compose up -d (local dev JWT secret). Exits non-zero on the first failed check.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { staffMetadata } from './staff.ts';

const DOCKER = '/usr/bin/docker';
const gatewayUrl = new URL(process.env.GATEWAY ?? 'http://localhost:4140');
if (!['localhost', '127.0.0.1'].includes(gatewayUrl.hostname)) throw new Error('local gateway only');
const BASE = gatewayUrl.origin;
const secret = new TextEncoder().encode(process.env.JWT_SECRET ?? 'local-dev-secret-local-dev-secret-0001');
const tag = Date.now().toString(36);
const token = (sub: string, role?: string) => new SignJWT({ app_metadata: staffMetadata(sub, role), user_metadata: { full_name: `Live ${tag}` } })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);
const sql = (q: string) => execFileSync(DOCKER, ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', 'prep404', '-tAq', '-v', 'ON_ERROR_STOP=1'], { input: q, encoding: 'utf8' }).trim();
async function call(method: string, path: string, auth?: string, body?: unknown, headers: Record<string, string> = {}) {
  if (!path.startsWith('/') || path.includes('..')) throw new Error('invalid path');
  const url = new URL(path, BASE);
  const r = await fetch(url, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined });
  const text = await r.text(); return { status: r.status, body: text ? JSON.parse(text) : null };
}
let failed = 0, passed = 0;
const cleanLog = (v: unknown) => String(v ?? '').replace(/[\r\n]/g, ' ');
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) { passed++; console.log(`  ok  ${cleanLog(name)}`); } else { failed++; console.log(`  FAIL ${cleanLog(name)}`, cleanLog(detail)); }
}
const until = async <T>(f: () => Promise<T>, ok: (v: T) => boolean, ms = 15_000) => {
  const end = Date.now() + ms; let v = await f();
  while (!ok(v) && Date.now() < end) { await new Promise((r) => setTimeout(r, 300)); v = await f(); }
  return v;
};

const L1 = randomUUID(), L2 = randomUUID();
const [lead, mod, mentor, t1, t2] = await Promise.all([token(randomUUID(), 'content_lead'), token(randomUUID(), 'support'), token(randomUUID(), 'reviewer'), token(L1), token(L2)]);

console.log(`live smoke ${tag} against ${BASE}`);
// --- seed: two subjects with approved questions (content → bus → assessment bank)
const subj = sql(`INSERT INTO content.subjects (code, name) VALUES ('ls_${tag}', 'Live ${tag}') RETURNING id`);
const chap = sql(`INSERT INTO content.chapters (subject_id, code, name) VALUES (${subj}, 'c_${tag}', 'C') RETURNING id`);
const topic = Number(sql(`INSERT INTO content.topics (chapter_id, code, name) VALUES (${chap}, 't_${tag}', 'T') RETURNING id`));
sql(`INSERT INTO content.exam_categories VALUES ('ls_dyn_${tag}', 'Live dyn', 'home_hero', true, 90, 0), ('ls_fix_${tag}', 'Live fixed', 'home_hero', true, 91, 0)`);
const qids: string[] = [];
for (let i = 0; i < 8; i++) {
  const q = await call('POST', '/api/v2/management/questions', lead, { stem: `LS-${tag}-${i}`, topicId: topic, explanation: 'x',
    options: [1, 2, 3, 4].map((o) => ({ body: `LS-${i}/${o}`, isCorrect: o === 2 })) });
  qids.push(q.body.id); await call('POST', `/api/v2/management/questions/${q.body.id}/review`, lead, { decision: 'approve', version: 1 });
}
const bank = await until(() => Promise.resolve(Number(sql(`SELECT count(*) FROM assessment.question_versions WHERE is_current AND subject_code = 'ls_${tag}'`))), (n) => n === 8);
check('approved questions reach the assessment bank with their subject over the bus', bank === 8, bank);

// --- dynamic paper
console.log('dynamic papers');
check('blueprint saved', (await call('PUT', `/api/v2/management/blueprints/ls-${tag}`, lead, { name: 'Live', sections: [{ subjectCode: `ls_${tag}`, count: 5 }] })).status === 200);
const win = { opensAt: new Date(Date.now() - 60_000).toISOString(), closesAt: new Date(Date.now() + 3_600_000).toISOString() };
const ex = await call('POST', '/api/v2/management/exams', lead, { slug: `ls-dyn-${tag}`, title: 'Live dynamic', categorySlug: `ls_dyn_${tag}`, ...win, durationSec: 600, blueprintCode: `ls-${tag}` });
check('dynamic exam created', ex.status === 201, ex.body);
check('dynamic exam published', (await call('POST', `/api/v2/management/exams/${ex.body.id}/publish`, lead)).status === 200);
await until(() => Promise.resolve(sql(`SELECT count(*) FROM assessment.exam_projection WHERE exam_id = '${ex.body.id}' AND dynamic_sections IS NOT NULL`)), (n) => n === '1');
const a = await call('POST', `/api/v2/exams/${ex.body.id}/attempts`, t1, undefined, { 'idempotency-key': `ls-a-${tag}` });
check('learner gets a 5-question drawn paper with no key', a.status === 201 && a.body.items?.length === 5 && !JSON.stringify(a.body).includes('correct'), a.body);
const again = await call('POST', `/api/v2/exams/${ex.body.id}/attempts`, t1, undefined, { 'idempotency-key': `ls-a-${tag}` });
check('resume returns the same frozen paper', JSON.stringify(again.body.items) === JSON.stringify(a.body.items));
const answers = a.body.items.map((_: any, i: number) => (i === 0 ? 1 : 2));
const sub = await call('POST', `/api/v2/attempts/${a.body.attemptId}/submit`, t1, { answers, answerMs: answers.map(() => 2000) }, { 'idempotency-key': `ls-s-${tag}` });
check('submit accepted', sub.status === 202 || sub.status === 200, sub.body);
const graded = await until(() => call('GET', `/api/v2/attempts/${a.body.attemptId}`, t1), (r) => r.body?.status === 'graded');
check('graded by the worker against the drawn key: 4 right, 1 wrong', graded.body.correct === 4 && graded.body.wrong === 1, graded.body);

// --- OMR pack from a closed fixed exam
console.log('OMR packs');
const past = await call('POST', '/api/v2/management/exams', lead, { slug: `ls-fix-${tag}`, title: 'Live closed', categorySlug: `ls_fix_${tag}`,
  opensAt: new Date(Date.now() - 7_200_000).toISOString(), closesAt: new Date(Date.now() - 3_600_000).toISOString(), durationSec: 600, questionIds: qids.slice(5, 8) });
await call('POST', `/api/v2/management/exams/${past.body.id}/publish`, lead);
await until(() => Promise.resolve(sql(`SELECT count(*) FROM assessment.exam_items WHERE exam_id = '${past.body.id}'`)), (n) => n === '3');
check('a live exam cannot be printed', (await call('POST', '/api/v2/omr-packs/generate', t1, { examId: ex.body.id })).status >= 400);
const pack = await call('POST', '/api/v2/omr-packs/generate', t1, { examId: past.body.id, shuffleOptions: true });
check('pack printed with a P404 code and no key', pack.status === 201 && /^P404-/.test(pack.body.code) && !('correctLetters' in pack.body), pack.body);
const right = pack.body.questions.map((q: any) => q.options.find((o: any) => o.body.endsWith('/2')).letter);
const graded2 = await call('POST', `/api/v2/omr-packs/${pack.body.code}/attempts`, t1, { answers: { 1: right[0], 2: right[1], 3: '' } });
check('OMR sheet graded on the server: 2 right, 1 blank', graded2.body.correct === 2 && graded2.body.skipped === 1, graded2.body);
check('another learner cannot open the pack', (await call('GET', `/api/v2/omr-packs/${pack.body.code}`, t2)).status === 404);

// --- community + mentors
console.log('community and mentors');
check('community projected the learner from the live attempt.graded event', (await until(() => Promise.resolve(sql(`SELECT count(*) FROM community.learners WHERE user_id = '${L1}'`)), (n) => n === '1')) === '1');
for (const u of [[L1, 'Nusrat Jahan'], [L2, 'Rafi Ahmed']]) sql(`INSERT INTO community.learners (user_id, display_name, last_active_at) VALUES ('${u[0]}', '${u[1]}', now())
  ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name, last_active_at = now()`);   // L1 may already be projected from its graded attempt
const circle = await call('POST', '/api/v2/management/community/circles', mod, { slug: `ls-${tag}`, name: `Live circle ${tag}`, track: 'engineering', levelBand: 'foundation' });
check('staff created a circle', circle.status === 201, circle.body);
for (const t of [t1, t2]) await call('POST', `/api/v2/community/circles/${circle.body.id}/join`, t);
const board = await call('GET', `/api/v2/community/circles/${circle.body.id}`, t1);
check('members-only board shows "Rafi A." and peers near my level', board.status === 200 && board.body.board.some((b: any) => b.name === 'Rafi A.') && board.body.peersNearYou.length === 1, board.body);
const ch = await call('POST', '/api/v2/community/challenges', t1, { circleId: circle.body.id, toUserId: L2, roomPin: '482913' });
check('challenge sent', ch.status === 201, ch.body);
check('invitee accepts and gets the room PIN', (await call('POST', `/api/v2/community/challenges/${ch.body.id}/respond`, t2, { accept: true })).body?.roomPin === '482913');
check('mentor request with a phone number is refused', (await call('POST', '/api/v2/mentor/requests', t1, { subject: 'Physics', message: 'call me on 01712345678 please' })).status === 400);
const mr = await call('POST', '/api/v2/mentor/requests', t1, { subject: 'Torque', message: 'Why is torque a cross product of r and F?' });
check('mentor request opened', mr.status === 201, mr.body);
await call('POST', `/api/v2/management/mentor/requests/${mr.body.id}/claim`, mentor);
await call('POST', `/api/v2/management/mentor/requests/${mr.body.id}/reply`, mentor, { body: 'Think of the right-hand rule. Mail me at m@x.com' });
const thread = await call('GET', `/api/v2/mentor/requests/${mr.body.id}`, t1);
check('mentor reply arrives with contact details redacted', thread.body.status === 'answered' && thread.body.messages.at(-1).body.includes('[contact removed]'), thread.body);
check('learner rates and closes', (await call('POST', `/api/v2/mentor/requests/${mr.body.id}/rate`, t1, { rating: 5 })).body?.status === 'closed');

// --- private-university catalog
console.log('catalog');
const code = `L${tag.slice(-5).toUpperCase()}`;
check('institution saved in content', (await call('PUT', `/api/v2/management/catalog/institutions/${code}`, lead, { name: `Live Private University ${tag}`, kind: 'private_university' })).status === 200);
check('admission unit saved', (await call('PUT', `/api/v2/management/catalog/institutions/${code}/units/A`, lead, { name: 'Undergraduate' })).status === 200);
const unitCopy = await until(() => Promise.resolve(sql(`SELECT count(*) FROM identity.catalog_units WHERE institution_code = '${code}'`)), (n) => n === '1');
check('catalog.changed reaches identity over the bus', unitCopy === '1', unitCopy);
await call('PUT', `/api/v2/management/catalog/institutions/${code}/programs/cse`, lead, { name: 'BSc in CSE', degree: 'bachelor', track: 'engineering', durationYears: 4 });
check('unofficial cycle source refused', (await call('PUT', `/api/v2/management/catalog/institutions/${code}/cycles`, lead, { label: 'Spring 2027', sourceUrl: 'https://blog.example.com/x' })).status === 400);
await call('PUT', `/api/v2/management/catalog/institutions/${code}/cycles`, lead, { label: 'Spring 2027', examDate: '2027-01-10', sourceUrl: 'https://www.example.edu/admission' });
const cat = (await call('GET', '/api/v2/catalog/institutions')).body.institutions.find((i: any) => i.code === code);
check('catalog lists programs and the sourced cycle', cat?.programs?.length === 1 && cat?.admission_cycles?.[0]?.label === 'Spring 2027', cat);

// --- redesign: daily goal, Today, instant practice feedback, spaced review, coupons (through the gateway)
console.log('goal, today, review, coupons');
const L3 = randomUUID(); const t3 = await token(L3);
check('goal saved through the gateway', (await call('PUT', '/api/v2/me/goal', t3, { dailyMinutes: 25, reminderAt: '20:00' })).body?.goal?.dailyMinutes === 25);
const ps = await call('POST', '/api/v2/practice/sessions', t3, { mode: 'topic', topicId: topic, size: 2 });
check('practice session started', ps.status === 201, ps.body);
const pick = await call('PUT', `/api/v2/practice/sessions/${ps.body.sessionId}/items/1`, t3, { chosen: 1, ms: 3000 });
check('one answer checked at once', typeof pick.body?.correct === 'boolean' && pick.body?.correctOption === 2, pick.body);   // every seeded key is option 2
await call('POST', `/api/v2/practice/sessions/${ps.body.sessionId}/submit`, t3, { answers: [1, 1], answerMs: [3000, 3000] });
const card = await until(() => Promise.resolve(Number(sql(`SELECT count(*) FROM progress.fsrs_cards WHERE user_id = '${L3}'`))), (n) => n === 2);
check('both misses became review cards over the bus', card === 2, card);
const today = await call('GET', '/api/v2/me/today', t3);
check('today: goal, streak and a next step from the misses', today.body?.goal?.dailyMinutes === 25 && today.body?.nextStep?.mode === 'vault' && today.body?.streak?.activeToday === true, today.body);
sql(`UPDATE progress.fsrs_cards SET due_at = now() - interval '1 minute' WHERE user_id = '${L3}'`);
const due = await call('GET', '/api/v2/me/review/due', t3);
check('review cards due', due.body?.total === 2, due.body);
const rc = await call('GET', `/api/v2/questions/review-cards?ids=${due.body.cards.map((c: any) => c.questionId).join(',')}`, t3);
check('card text and answer from assessment', rc.body?.cards?.every((c: any) => c.status === 'ok' && c.correctOption === 2), rc.body);
check('rating schedules the next review', (await call('POST', `/api/v2/me/review/${due.body.cards[0].questionId}`, t3, { rating: 'good' })).body?.changed === true);
sql(`INSERT INTO billing.plans VALUES ('pro_season', 'Pro Season', 99900, 120, '{ai_tutor}', true) ON CONFLICT DO NOTHING`);
const fin = await token(randomUUID(), 'finance'); const cc = `LS${tag.slice(-6).toUpperCase()}`;
check('finance creates a coupon', (await call('POST', '/api/v2/management/coupons', fin, { code: cc, kind: 'percent', value: 20, endsAt: new Date(Date.now() + 86_400_000).toISOString() })).status === 201);
check('coupon checked: 20% off', (await call('POST', '/api/v2/billing/coupons/check', t3, { code: cc.toLowerCase(), planCode: 'pro_season' })).body?.coupon?.amountPaisa === 79920);
const mc = await call('POST', '/api/v2/billing/checkout', t3, { planCode: 'pro_season', provider: 'manual', wallet: 'bkash', phone: '01812555019', couponCode: cc });
// each open manual checkout holds one of the wallet's few amounts until it expires, so this run closes its own checkout
// once checked and reruns never use them up
if (mc.status === 503) console.log('  (all bKash amounts are held by open checkouts; older runs left them, they free up after the expiry window)');
check('manual checkout opened', mc.status === 201, mc.body);
const mco = mc.body;
// a manual checkout also takes a few taka off (matchDiscountPaisa) so the wallet SMS amount pins it
check('checkout charges the discounted price', mco?.amountPaisa + mco?.matchDiscountPaisa === 79920 && mco?.matchDiscountPaisa > 0);
if (mco?.paymentId) sql(`UPDATE billing.payments SET status = 'failed', review_reason = 'smoke_fixture' WHERE id = '${mco.paymentId}' AND status = 'pending'`);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
