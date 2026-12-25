// "Real exam": a mock of an admission test, with its sections, marks and clocks.
import { test, before, beforeEach } from 'node:test';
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
import { createProgress } from '../services/progress/src/app.ts';
import { clockAt, markSections, planOf, type Rule } from '../services/assessment/src/mocks.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, role?: string) => new SignJWT({ app_metadata: role ? { prep404_staff_role: role } : {} }).setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('9h').sign(secret);
let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus(); let at = new Date('2026-12-26T04:00:00Z'); const later = (minutes: number) => { at = new Date(at.getTime() + minutes * 60_000); };
let content: ReturnType<typeof createContent>, assessment: ReturnType<typeof createAssessment>, progress: ReturnType<typeof createProgress>; let me: string, lead: string, myId: string;
const pump = async () => { for (let i = 0; i < 6; i++) { let n = 0; for (const s of ['content', 'assessment', 'progress']) n += await relayOnce(dbs[s], bus); n += await bus.drain(); if (!n) return; } };
const call = async (method: string, url: string, body?: unknown, t = me, app: any = assessment.app) => { const r = await app.inject({ method, url: `/api/v2/${url}`, payload: body as any, headers: { authorization: `Bearer ${t}` } }); return { status: r.statusCode as number, body: r.body ? JSON.parse(r.body) : null }; };
const rows = async (sql: string, p: unknown[] = []) => (await lite.query<any>(sql, p)).rows;
const start = async (examCode: string, choices?: object, t = me) => call('POST', 'mocks', { examCode, ...(choices ? { choices } : {}) }, t);
const keysOf = async (id: string) => (await rows(`SELECT v.correct_option k, v.subject_code s, v.topic_id t, v.passage_id p, v.stem, v.question_id q FROM assessment.practice_items i JOIN assessment.question_versions v USING (question_id, version) WHERE i.session_id = $1 ORDER BY i.position`, [id]));

const TOPICS = { english: ['noun_pronoun_determiner', 'vocabulary_idioms', 'reading_comprehension', 'translation_analogy'], general_mathematics: ['algebra'], higher_mathematics: ['calculus'], physics: ['motion'], chemistry: ['atoms'], biology: ['cells'], analytical: ['logic'], gk: ['bangladesh'], ict: ['logic_gates'] };
before(async () => {
  lite = new PGlite({ extensions: { btree_gist } }); const dir = new URL('../db/migrations/', import.meta.url); const files = readdirSync(dir).sort();
  // the bank is there before the copy for the mocks is made, as on the server
  for (const f of files) {
    if (f.startsWith('0063')) for (const [subject, topics] of Object.entries(TOPICS)) {
      await lite.query(`INSERT INTO content.subjects (code, name) VALUES ($1, $1)`, [subject]); await lite.query(`INSERT INTO content.chapters (subject_id, code, name) SELECT id, $1, $1 FROM content.subjects WHERE code = $1`, [subject]);
      for (const t of topics) await lite.query(`INSERT INTO content.topics (chapter_id, code, name) SELECT id, $2, $2 FROM content.chapters WHERE code = $1`, [subject, t]);
    }
    await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  }
  for (const s of ['content', 'assessment', 'progress']) dbs[s] = pgliteDb(lite, s);
  content = createContent({ db: dbs.content, verify }); assessment = createAssessment({ db: dbs.assessment, kv: memoryKv(), bus, verify, now: () => at }); progress = createProgress({ db: dbs.progress, bus, verify });
  lead = await token(randomUUID(), 'content_lead');
  await lite.exec(`INSERT INTO assessment.passages (id, body) SELECT gen_random_uuid(), 'Text ' || i FROM generate_series(1, 8) i;
    INSERT INTO assessment.question_versions (question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, explanation, is_current, trust, topic_sure, passage_id)
    SELECT gen_random_uuid(), 1, t.id, s.code, 'medium', CASE WHEN i % 5 = 0 THEN 'বাংলা ' ELSE 'Q ' END || t.code || ' ' || i, '[{"pos":1,"body":"a"},{"pos":2,"body":"b"},{"pos":3,"body":"c"},{"pos":4,"body":"d"}]', 1 + i % 4, 'because', true, 1, true,
      CASE WHEN t.code = 'reading_comprehension' AND i <= 40 THEN (SELECT id FROM assessment.passages WHERE body = 'Text ' || (1 + i % 8)) END
    FROM content.topics t JOIN content.chapters c ON c.id = t.chapter_id JOIN content.subjects s ON s.id = c.subject_id, generate_series(1, 90) i;`);
});
beforeEach(async () => { myId = randomUUID(); me = await token(myId); later(60); });

test('BRACU Engineering: the real sections, one clock, marks by section, and nothing given away before', async () => {
  const s = await start('bracu-cse-eng'); assert.equal(s.status, 201, JSON.stringify(s.body)); const m = s.body;
  assert.deepEqual(m.sections.map((x: any) => [x.name, x.kind, x.from, x.to, x.marks, x.subjects]), [['English Language', 'mcq', 1, 20, 20, ['english']], ['English Composition', 'written', 0, 0, 40, []], ['Mathematics', 'mcq', 21, 35, 15, ['general_mathematics']], ['Higher Mathematics & Physics', 'mcq', 36, 45, 10, ['higher_mathematics', 'physics']]]);
  assert.match(m.sections[1].task, /^Write an essay: .+ Use about 200 words\.$/); assert.equal(m.timed, false); assert.equal(new Date(m.deadlineAt).getTime() - at.getTime(), 110 * 60_000);
  assert.equal(m.items.length, 45); assert.doesNotMatch(s.body && JSON.stringify(m.items), /correctOption|explanation|because/);
  const k = await keysOf(m.mockId); assert.deepEqual([...new Set(k.slice(35).map((x) => x.s))].sort(), ['higher_mathematics', 'physics']); assert.equal(k.slice(35).filter((x) => x.s === 'physics').length, 5);
  assert.equal(new Set(k.map((x) => x.q)).size, 45); const topics = await rows(`SELECT id, code FROM content.topics`); const code = (id: number) => topics.find((t) => t.id === id).code;
  assert.ok(k.slice(0, 20).every((x) => ['noun_pronoun_determiner', 'vocabulary_idioms'].includes(code(x.t))), 'no translation and no reading in the grammar section');
  // the practice doors stay shut for it
  assert.equal((await call('PUT', `practice/sessions/${m.mockId}/items/1`, { chosen: 1, ms: 5 })).body.error, 'real_exam'); assert.equal((await call('POST', `practice/sessions/${m.mockId}/submit`, { answers: [], answerMs: [] })).body.error, 'real_exam'); assert.equal((await call('GET', `practice/sessions/${m.mockId}`)).body.error, 'real_exam');
  // left and opened again: the same paper, with what was saved
  const answers = k.map((x, i) => (i < 10 ? x.k : i < 12 ? (x.k % 4) + 1 : i >= 40 ? x.k : 0)); const ms = k.map(() => 20_000);
  assert.equal((await call('PUT', `mocks/${m.mockId}/answers`, { answers, answerMs: ms })).body.status, 'open'); later(30);
  assert.deepEqual((await call('GET', 'mocks/open')).body.mock.answers, answers); assert.equal((await start('bracu-cse-eng')).body.mockId, m.mockId); assert.equal((await start('bracu-bba')).body.error, 'exam_running');
  assert.equal((await call('GET', `mocks/${m.mockId}`, undefined, await token(randomUUID()))).status, 404);
  const r = (await call('POST', `mocks/${m.mockId}/submit`, { answers, answerMs: ms })).body; assert.equal(r.status, 'graded');
  assert.deepEqual(r.result.sections.map((x: any) => [x.right, x.wrong, x.skipped, x.marks, x.outOf]), [[10, 2, 8, 10, 20], [0, 0, 0, null, 40], [0, 0, 15, 0, 15], [5, 0, 5, 5, 10]]); assert.deepEqual([r.result.marks, r.result.outOf], [15, 45], 'the essay is not counted');
  assert.equal(r.items[0].correctOption, k[0].k); assert.equal(r.items[0].chosen, k[0].k); assert.equal(r.items[0].explanation, 'because');
  assert.equal((await call('POST', `mocks/${m.mockId}/submit`, { answers: k.map(() => 0), answerMs: ms })).body.result.marks, 15, 'handing in twice changes nothing');
  assert.equal((await call('GET', 'mocks/open')).body.mock, null); assert.deepEqual((await call('GET', 'mocks')).body.items.map((x: any) => [x.name, x.marks, x.outOf]), [['BRACU Engineering, Computing & Science', 15, 45]]);
  await pump(); assert.equal((await call('GET', 'me/vault/summary', undefined, me, progress.app)).body.totals.open > 0, true, 'its mistakes are in Review');
});

test('NSU: every section has its own time, and one that is over stays closed', async () => {
  const m = (await start('nsu-unified')).body; assert.equal(m.timed, true); assert.deepEqual(m.sections.map((x: any) => [x.from, x.to, x.minutes]), [[1, 40, 25], [41, 90, 75], [91, 110, 30], [0, 0, 20]]);
  assert.deepEqual([m.section, m.items.length, m.items[0].position], [0, 40, 1]); const k = await keysOf(m.mockId); const right = k.map((x) => x.k), ms = k.map(() => 9_000);
  assert.ok(k.every((x) => !/[ঀ-৿]/.test(x.stem)), 'the paper is in English'); assert.ok(k.slice(90).every((x) => x.p), 'reading questions come with their text');
  // answers of a section that is not open are not taken
  await call('PUT', `mocks/${m.mockId}/answers`, { answers: right, answerMs: ms }); let v = (await call('GET', `mocks/${m.mockId}`)).body; assert.equal(v.answers.filter(Boolean).length, 40);
  later(10); v = (await call('POST', `mocks/${m.mockId}/next`, { answers: right, answerMs: ms, section: 0 })).body; assert.deepEqual([v.section, v.items[0].position], [1, 41]); assert.equal(new Date(v.sectionDeadlineAt).getTime() - at.getTime(), 75 * 60_000); assert.equal(new Date(v.deadlineAt).getTime() - at.getTime(), 125 * 60_000);
  assert.equal((await call('POST', `mocks/${m.mockId}/next`, { answers: right, answerMs: ms, section: 0 })).body.section, 1, 'a second tap does not close another section');
  // the time of mathematics runs out while the learner is away; the next section has been running since then
  later(80); v = (await call('GET', 'mocks/open')).body.mock; assert.deepEqual([v.section, v.items[0].position], [2, 91]); assert.ok(v.items[0].passage.startsWith('Text ')); assert.equal(Math.round((new Date(v.sectionDeadlineAt).getTime() - at.getTime()) / 60_000), 25);
  await call('PUT', `mocks/${m.mockId}/answers`, { answers: right, answerMs: ms }); v = (await call('POST', `mocks/${m.mockId}/next`, { answers: right, answerMs: ms, section: 2 })).body; assert.equal(v.section, 3); assert.equal(v.items.length, 0); assert.match(v.sections[3].task, /250 words/);
  assert.equal((await call('POST', `mocks/${m.mockId}/next`, { answers: right, answerMs: ms, section: 3 })).body.error, 'last_section');
  const r = (await call('POST', `mocks/${m.mockId}/submit`, { answers: right, answerMs: ms })).body.result; assert.deepEqual(r.sections.map((x: any) => x.right), [40, 0, 20, 0]); assert.deepEqual([r.marks, r.outOf], [60, 110]);
});

test('answers on their way when a section ends still count; an exam nobody hands in is marked from what was saved', async () => {
  const m = (await start('nsu-unified')).body; const k = await keysOf(m.mockId); const right = k.map((x) => x.k), ms = k.map(() => 9_000);
  later(25.2); const c = (await call('PUT', `mocks/${m.mockId}/answers`, { answers: right, answerMs: ms })).body; assert.equal(c.section, 1); assert.equal((await rows(`SELECT answers FROM assessment.mocks WHERE session_id = $1`, [m.mockId]))[0].answers.filter(Boolean).length, 40);
  later(200); assert.equal((await call('GET', 'mocks/open')).body.mock, null); const v = (await call('GET', `mocks/${m.mockId}`)).body; assert.deepEqual([v.status, v.result.marks], ['graded', 40]);
  assert.equal((await start('bracu-bba')).status, 201, 'and the next one can start');
});

test('AUST: the number of questions is ours and says so; Bangla questions may come; new questions first', async () => {
  const a = (await start('aust-eng')).body; assert.equal(a.items.length, 61); assert.ok(a.sections.every((x: any) => x.estimated)); assert.deepEqual(a.sections.map((x: any) => [x.questions, x.marks]), [[20, 100], [18, 100], [18, 100], [5, 20]]);
  const k = await keysOf(a.mockId); const r = (await call('POST', `mocks/${a.mockId}/submit`, { answers: k.map((x) => x.k), answerMs: k.map(() => 1) })).body.result; assert.deepEqual([r.marks, r.outOf], [320, 320]);
  const b = (await start('aust-eng')).body; const second = await keysOf(b.mockId); assert.equal(second.filter((x) => k.some((y) => y.q === x.q)).length, 0);
});

test('EWU Pharmacy: the learner chooses two of three sciences; an unknown test and a removed one cannot start', async () => {
  assert.equal((await start('ewu-bio-pharm')).body.error, 'choose_subjects'); assert.equal((await start('ewu-bio-pharm', { 5: ['physics', 'english'] })).body.error, 'choose_subjects');
  const m = (await start('ewu-bio-pharm', { 5: ['physics', 'chemistry'] })).body; assert.deepEqual(m.sections[4].subjects, ['physics', 'chemistry']); assert.equal(m.items.length, 90);
  me = await token(randomUUID()); assert.equal((await start('nope')).status, 404);
  assert.equal((await call('DELETE', 'management/admission-exams/uap-llb', undefined, lead, content.app)).status, 200); await pump(); assert.equal((await start('uap-llb')).status, 404);
  const law = { institutionCode: 'UAP', name: 'UAP Law', programs: ['llb'], minutes: 30, source: 'Circular', checkedOn: '2026-12-26', sections: [{ name: 'English', kind: 'mcq', subjects: ['english'], topics: ['vocabulary_idioms'], questions: 6 }] };
  await lite.exec(`INSERT INTO content.institutions (code, name, kind) VALUES ('UAP', 'UAP', 'private_university') ON CONFLICT DO NOTHING; INSERT INTO content.programs (institution_id, slug, name, degree, track) SELECT id, 'llb', 'Law', 'bachelor', 'law' FROM content.institutions WHERE code = 'UAP' ON CONFLICT DO NOTHING;`);
  assert.equal((await call('PUT', 'management/admission-exams/uap-llb', { ...law, sections: [{ ...law.sections[0], topics: ['nope'] }] }, lead, content.app)).body.error, 'unknown_topic');
  const saved = await call('PUT', 'management/admission-exams/uap-llb', law, lead, content.app); assert.equal(saved.status, 200, JSON.stringify(saved.body)); await pump();
  const s = await start('uap-llb'); assert.equal(s.status, 201, JSON.stringify(s.body)); const k = await keysOf(s.body.mockId); assert.equal(new Set(k.map((x) => x.t)).size, 1); assert.equal(k.length, 6);
});

test('every test in the list can really be held', async () => {
  const codes = (await rows(`SELECT code FROM assessment.mock_rules WHERE rule IS NOT NULL ORDER BY code`)).map((r) => r.code); assert.equal(codes.length, 37);
  for (const c of codes) { const t = await token(randomUUID()); const s = await start(c, c === 'ewu-bio-pharm' ? { 5: ['physics', 'chemistry'] } : undefined, t); assert.equal(s.status, 201, `${c}: ${JSON.stringify(s.body)}`); assert.ok(s.body.sections.every((x: any) => x.questions || x.task), c); }
});

test('the best checked questions come first, and misread ones never', async () => {
  const { id } = (await rows(`SELECT t.id FROM content.topics t WHERE code = 'algebra'`))[0];
  await lite.query(`UPDATE assessment.question_versions SET stem = CASE WHEN n % 2 = 0 THEN 'Area? | 02. $\\int a^x dx$' ELSE '$\\forall n$ find x' END FROM (SELECT question_id q, row_number() OVER () n FROM assessment.question_versions WHERE topic_id = $1) x WHERE question_id = q AND n <= 40`, [id]);
  await lite.query(`UPDATE assessment.question_versions SET trust = 2 WHERE question_id IN (SELECT question_id FROM assessment.question_versions WHERE topic_id = $1 AND stem LIKE 'Q %' ORDER BY question_id LIMIT 15)`, [id]);
  const m = (await start('bracu-bba')).body; const math = (await rows(`SELECT v.stem, v.trust FROM assessment.practice_items i JOIN assessment.question_versions v USING (question_id, version) WHERE i.session_id = $1 AND v.topic_id = $2`, [m.mockId, id]));
  assert.equal(math.length, 15); assert.ok(math.every((q) => q.trust === 2)); assert.ok(math.every((q) => q.stem.startsWith('Q ')));
});

test('marks and clocks, on paper', () => {
  const rule: Rule = { name: 'T', institutionCode: 'X', minutes: null, negativeMark: 0.25, paperLanguage: 'en', sections: [{ name: 'A', kind: 'mcq', subjects: ['p', 'q'], questions: 5, marks: 10, topicIds: [] }, { name: 'B', kind: 'mixed', subjects: ['p'], estimate: 2, topicIds: [] }] };
  const plan = planOf(rule); assert.deepEqual([plan.minutes, plan.timeEstimated, plan.sections[0]!.parts], [11, true, [{ subject: 'p', count: 3 }, { subject: 'q', count: 2 }]]);
  assert.deepEqual(markSections(plan, [1, 1, 1, 1, 1, 2, 2], [1, 1, 2, 0, 1, 2, 1]).sections.map((s) => s.marks), [5.75, 0.75]);
  assert.throws(() => planOf({ ...rule, sections: [{ name: 'A', kind: 'mcq', subjects: ['p'], topicIds: [] }] }), /how many questions/);
  const timed = planOf({ ...rule, minutes: 30, sections: rule.sections.map((s) => ({ ...s, minutes: 15 })) }); const t0 = new Date(0); const c = { section: 0, sectionDeadline: new Date(15 * 60_000), deadline: new Date(30 * 60_000) };
  assert.equal(clockAt(timed, c, t0).section, 0); assert.deepEqual([clockAt(timed, c, new Date(16 * 60_000)).section, clockAt(timed, c, new Date(16 * 60_000)).sectionDeadline!.getTime()], [1, 30 * 60_000]);
});
