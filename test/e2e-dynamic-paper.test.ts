// Dynamic papers (v1 dynamic-session): an exam built from a blueprint gives each learner their own paper drawn from
// the approved bank, frozen at start, graded against that paper's own key, never using a live fixed exam's questions.
// Printable OMR packs: closed fixed exams only, shuffled per pack, graded on the server (the key never leaves it).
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

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);

let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus();
let content: any, assessment: any;
const SVC = ['content', 'assessment'];
async function pump() { for (let i = 0; i < 6; i++) { let n = 0; for (const s of SVC) n += await relayOnce(dbs[s], bus); n += await bus.drain(); if (!n) return; } }
async function call(app: any, method: string, url: string, auth?: string, body?: unknown, extra: Record<string, string> = {}) {
  const r = await app.inject({ method, url, payload: body as any, headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...extra } });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}
// keys differ across questions (PHY-0 → 1, PHY-1 → 2, …), so grading against the wrong paper gives a different score
const keyOf = (stem: string) => 1 + (Number(stem.split('-')[1]) % 4);
const mcq = (stem: string, topicId: number) => ({ stem, topicId, explanation: 'x', options: [1, 2, 3, 4].map((o) => ({ body: `${stem}/${o}`, isCorrect: o === keyOf(stem) })) });

const A = randomUUID(), B = randomUUID();
let lead: string, aTok: string, bTok: string; const reserved: string[] = []; let dyn: string;
const window = () => ({ opensAt: new Date(Date.now() - 60_000).toISOString(), closesAt: new Date(Date.now() + 3_600_000).toISOString() });
before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of SVC) dbs[s] = pgliteDb(lite, s);
  content = createContent({ db: dbs.content, verify });
  assessment = createAssessment({ db: dbs.assessment, kv: memoryKv(), bus, verify });
  [lead, aTok, bTok] = await Promise.all([token(randomUUID(), 'content_lead'), token(A), token(B)]);
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('physics', 'Physics'), ('chemistry', 'Chemistry');
    INSERT INTO content.chapters (subject_id, code, name) VALUES (1, 'p', 'P'), (2, 'c', 'C');
    INSERT INTO content.topics (chapter_id, code, name) VALUES (1, 'p1', 'P1'), (2, 'c1', 'C1');
    INSERT INTO content.exam_categories VALUES ('daily_live', 'Daily Live', 'home_hero', true, 1, 0), ('mock_a', 'Mock A', 'home_hero', true, 2, 0), ('mock_b', 'Mock B', 'home_hero', true, 3, 0);`);
  const ids: string[] = [];
  for (const [subj, topic, n] of [['PHY', 1, 12], ['CHE', 2, 4]] as const)
    for (let i = 0; i < n; i++) ids.push((await call(content.app, 'POST', '/api/v2/management/questions', lead, mcq(`${subj}-${i}`, topic))).body.id);
  for (const id of ids) await call(content.app, 'POST', `/api/v2/management/questions/${id}/review`, await token(randomUUID(), 'content_lead'), { decision: 'approve', version: 1 });
  reserved.push(...ids.slice(0, 4));                                         // PHY-0..3 sit in a live fixed exam
  const fx = await call(content.app, 'POST', '/api/v2/management/exams', lead, { slug: 'fixed-live', title: 'Fixed', categorySlug: 'daily_live', ...window(), durationSec: 600, questionIds: reserved });
  await call(content.app, 'POST', `/api/v2/management/exams/${fx.body.id}/publish`, lead);
  await pump();
});

test('publishing a dynamic exam needs one paper source and enough approved questions per section', async () => {
  const base = { title: 'DU KA mock', categorySlug: 'mock_a', ...window(), durationSec: 900 };
  assert.equal((await call(content.app, 'POST', '/api/v2/management/exams', lead, { ...base, slug: 'none' })).body.error, 'paper_source');
  await call(content.app, 'PUT', '/api/v2/management/blueprints/too-big', lead, { name: 'Big', sections: [{ subjectCode: 'chemistry', count: 9 }] });
  const big = await call(content.app, 'POST', '/api/v2/management/exams', lead, { ...base, slug: 'too-big', blueprintCode: 'too-big' });
  assert.equal((await call(content.app, 'POST', `/api/v2/management/exams/${big.body.id}/publish`, lead)).body.error, 'not_enough_questions');
  await call(content.app, 'PUT', '/api/v2/management/blueprints/du-ka', lead, { name: 'DU KA', sections: [{ subjectCode: 'physics', count: 6 }, { subjectCode: 'chemistry', count: 2 }] });
  const ex = await call(content.app, 'POST', '/api/v2/management/exams', lead, { ...base, categorySlug: 'mock_b', slug: 'du-ka-mock', blueprintCode: 'du-ka' });
  assert.equal(ex.status, 201); dyn = ex.body.id;
  assert.equal((await call(content.app, 'POST', `/api/v2/management/exams/${dyn}/publish`, lead)).status, 200);
  await pump();
  assert.equal((await lite.query<any>(`SELECT item_count FROM assessment.exam_projection WHERE exam_id = $1`, [dyn])).rows[0].item_count, 8);
});

test('each learner gets their own frozen paper: right sections, no live-exam questions, no key', async () => {
  const a = await call(assessment.app, 'POST', `/api/v2/exams/${dyn}/attempts`, aTok, undefined, { 'idempotency-key': 'dyn-start-a' });
  assert.equal(a.status, 201); assert.equal(a.body.items.length, 8);
  const stems = a.body.items.map((i: any) => i.stem);
  assert.equal(stems.filter((s: string) => s.startsWith('PHY')).length, 6); assert.equal(stems.filter((s: string) => s.startsWith('CHE')).length, 2);
  assert.ok(!stems.some((s: string) => ['PHY-0', 'PHY-1', 'PHY-2', 'PHY-3'].includes(s)), 'a live exam question was drawn');
  assert.equal(new Set(stems).size, 8, 'no repeats');
  assert.ok(!JSON.stringify(a.body).includes('correct'), 'key leaked');
  const again = await call(assessment.app, 'POST', `/api/v2/exams/${dyn}/attempts`, aTok, undefined, { 'idempotency-key': 'dyn-start-a' });
  assert.equal(again.status, 200); assert.deepEqual(again.body.items.map((i: any) => i.stem), stems, 'resume gives the same frozen paper');
  const b = await call(assessment.app, 'POST', `/api/v2/exams/${dyn}/attempts`, bTok, undefined, { 'idempotency-key': 'dyn-start-b' });
  assert.equal(b.status, 201); assert.equal(b.body.items.length, 8);
  assert.equal((await lite.query<any>(`SELECT count(DISTINCT attempt_id)::int n FROM assessment.attempt_papers ap JOIN assessment.attempts a ON a.id = ap.attempt_id JOIN assessment.exam_projection p ON p.exam_id = a.exam_id WHERE p.dynamic_sections IS NOT NULL`)).rows[0].n, 2, 'one frozen paper per attempt');
  assert.notDeepEqual(b.body.items.map((i: any) => i.stem), stems, 'B drew a different paper');
  // grade A against A's own paper: right on every question but the last
  const keys = a.body.items.map((i: any) => keyOf(i.stem));
  const answers = keys.map((k: number, i: number) => (i === 7 ? (k % 4) + 1 : k));
  await call(assessment.app, 'POST', `/api/v2/attempts/${a.body.attemptId}/submit`, aTok, { answers, answerMs: answers.map(() => 1000) }, { 'idempotency-key': 'dyn-submit-a' });
  while (await assessment.workOnce()) { /* grade */ }
  const { rows: [g] } = await lite.query<any>(`SELECT status, correct_count, wrong_count FROM assessment.attempts WHERE id = $1`, [a.body.attemptId]);
  assert.deepEqual([g.status, g.correct_count, g.wrong_count], ['graded', 7, 1]);
});

test('OMR packs: only closed fixed exams, shuffled print without key, server-side grading, owner only', async () => {
  const gen = (examId: string, t = aTok, extra = {}) => call(assessment.app, 'POST', '/api/v2/omr-packs/generate', t, { examId, ...extra });
  const live = (await lite.query<any>(`SELECT exam_id FROM assessment.exam_projection WHERE slug = 'fixed-live'`)).rows[0].exam_id;
  assert.equal((await gen(live)).body.error, 'exam_open');
  assert.equal((await gen(dyn)).body.error, 'dynamic_exam');
  const qids = (await lite.query<any>(`SELECT question_id FROM assessment.question_versions WHERE is_current AND stem LIKE 'CHE-%' ORDER BY stem`)).rows.map((r) => r.question_id);
  const past = await call(content.app, 'POST', '/api/v2/management/exams', lead, { slug: 'last-week', title: 'Last week', categorySlug: 'mock_a',
    opensAt: new Date(Date.now() - 7_200_000).toISOString(), closesAt: new Date(Date.now() - 3_600_000).toISOString(), durationSec: 600, questionIds: qids, negativeMark: 0.25 });
  await call(content.app, 'POST', `/api/v2/management/exams/${past.body.id}/publish`, lead); await pump();
  const p = await gen(past.body.id, aTok, { shuffleOptions: true, setLabel: 'SET-B' });
  assert.equal(p.status, 201); assert.match(p.body.code, /^P404-[A-HJ-NP-Z2-9]{6}$/); assert.equal(p.body.qrPayload, `prep404://omr/${p.body.code}`);
  assert.equal(p.body.questions.length, 4); assert.deepEqual(p.body.questions[0].options.map((o: any) => o.letter), ['A', 'B', 'C', 'D']);
  assert.ok(!/correct|answer|key/i.test(JSON.stringify(p.body.questions)) && !('correctLetters' in p.body) && !('answerKey' in p.body), 'printed pack leaked the key');
  // the right letter is wherever the question's correct option landed after shuffling
  const right = p.body.questions.map((q: any) => q.options.find((o: any) => o.body.endsWith(`/${keyOf(q.stem)}`)).letter);
  const wrongOf = (l: string) => (l === 'A' ? 'B' : 'A');
  assert.equal((await call(assessment.app, 'GET', `/api/v2/omr-packs/${p.body.code}`, bTok)).status, 404, 'not your pack');
  const sub = await call(assessment.app, 'POST', `/api/v2/omr-packs/${encodeURIComponent('prep404://omr/' + p.body.code.toLowerCase())}/attempts`, aTok,
    { answers: { 1: right[0], 2: right[1], 3: wrongOf(right[2]), 4: '' }, timeSpentMinutes: 9 });
  assert.equal(sub.status, 201);
  assert.deepEqual([sub.body.correct, sub.body.wrong, sub.body.skipped, sub.body.score], [2, 1, 1, 1.75]);
  assert.equal(sub.body.review[3].correct, right[3]);
  const hist = await call(assessment.app, 'GET', '/api/v2/omr-packs/my-history', aTok);
  assert.equal(hist.body.items.length, 1); assert.equal(Number(hist.body.items[0].lastAttempt.score), 1.75);
  assert.equal((await call(assessment.app, 'GET', '/api/v2/omr-packs/my-history', bTok)).body.items.length, 0);
});
