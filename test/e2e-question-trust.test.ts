// Which questions learners get first. The import holds 168,622 questions; an AI worked out most answers, and 59% of them
// sit under a topic nobody chose. Exams, practice and battles must reach for the good ones first.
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
async function call(app: any, method: string, url: string, auth: string, body?: unknown) {
  const r = await app.inject({ method, url, payload: body as any, headers: { authorization: `Bearer ${auth}` } });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}

let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus(); let content: any, assessment: any; let lead: string, second: string;
const migrations = new URL('../db/migrations/', import.meta.url);
const run = (f: string) => lite.exec(readFileSync(new URL(f, migrations), 'utf8'));
async function pump() { for (let i = 0; i < 6; i++) { let n = 0; for (const s of ['content', 'assessment']) n += await relayOnce(dbs[s], bus); n += await bus.drain(); if (!n) return; } }
const row = async (id: string) => (await lite.query<any>(`SELECT trust, topic_sure FROM assessment.question_versions WHERE question_id = $1 AND is_current`, [id])).rows[0];

/** A question as the import left it: already in both services, before 0034 ran. */
type Imported = { stem: string; options?: string[]; key?: number; why?: string | null; source?: string; topicId?: number; subject?: string };
async function imported(q: Imported) {
  const id = randomUUID(); const { stem, options = ['2 m/s', '4 m/s', '6 m/s', '8 m/s'], key = 2, why = 'The speed is 4 m/s because the distance is 8 m.', source = 'DU Admission Test 2019-20', topicId = 2, subject = 'physics' } = q;
  await lite.query(`INSERT INTO content.questions (id, kind, stem, topic_id, difficulty, status, content_hash, created_by) VALUES ($1, 'mcq', $2, $3, 'medium', 'draft', decode(md5($4), 'hex'), '00000000-0000-0000-0000-000000000001')`, [id, stem, topicId, id]);
  await lite.query(`INSERT INTO content.question_sources (question_id, institution_code, exam_year, book_ref) VALUES ($1, 'DU', 2019, $2)`, [id, source]);
  await lite.query(`INSERT INTO assessment.question_versions (question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, explanation, is_current)
    VALUES ($1, 1, $2, $3, 'medium', $4, $5, $6, $7, true)`, [id, topicId, subject, stem, JSON.stringify(options.map((body, i) => ({ pos: i + 1, body }))), key, why]);
  return id;
}
const good = 'A car covers a distance of 8 m in 2 s. What is its speed?';
const ids: Record<string, string> = {};

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const files = readdirSync(migrations).sort();
  for (const f of files.filter((f) => f < '0034')) await run(f);
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('physics', 'Physics'), ('english', 'English');
    INSERT INTO content.chapters (subject_id, code, name) VALUES ((SELECT id FROM content.subjects WHERE code = 'physics'), 'p', 'P'), ((SELECT id FROM content.subjects WHERE code = 'english'), 'e', 'E');
    INSERT INTO content.topics (id, chapter_id, code, name) OVERRIDING SYSTEM VALUE VALUES (901, 1, 'measurement_units_vectors', 'Units & Dimensions'), (902, 1, 'motion', 'Motion'), (903, 2, 'vocabulary', 'Vocabulary');
    INSERT INTO content.exam_categories VALUES ('mock_a', 'Mock A', 'home_hero', true, 5, 0), ('mock_b', 'Mock B', 'home_hero', true, 5, 0);`);
  const add = async (name: string, q: Imported) => { ids[name] = await imported({ topicId: 902, ...q }); };
  await add('clean', { stem: good });
  await add('an AI answer', { stem: good, source: 'duet_pack:questions_part_01_solved.jsonl' });
  await add('two equal options', { stem: good, options: ['4 m/s', '4  m/s.', '6 m/s', '8 m/s'] });
  await add('an explanation about something else', { stem: good, why: 'Einstein explained the photoelectric effect.' });
  await add('no explanation', { stem: good, why: null });
  await add('a matrix without its separators', { stem: 'If $A = \\begin{pmatrix} 1 2 3 4 \\end{pmatrix}$ then what is the distance covered in 2 s?' });
  await add('a missing passage', { stem: 'According to the passage, what distance does the car cover in 2 s?' });
  await add('the answer inside the question', { stem: `${good} [Ans: 4 m/s]` });
  await add('general knowledge filed under English', { stem: 'Which country won the world cup in 2 different years?', subject: 'english', topicId: 903, options: ['Brazil', 'Qatar', 'Ghana', 'Nepal'], why: 'Brazil won the world cup.' });
  await add('an English question', { stem: "What is the synonym of 'courteous'?", subject: 'english', topicId: 903, options: ['Polite', 'Rude', 'Loud', 'Slow'], why: 'Courteous means polite.' });
  await add('milk fat', { stem: 'Which milk has the most fat?', topicId: 901, options: ['Camel', 'Cow', 'Goat', 'Human'] });
  await add('dimension', { stem: 'What is the dimension of force?', topicId: 901, options: ['MLT', 'ML', 'LT', 'MT'] });
  await add('temperature', { stem: 'বস্তুটির তাপমাত্রা কত ডিগ্রি?', topicId: 901 });
  await add('dimension in Bangla', { stem: 'বলের মাত্রা সমীকরণ কোনটি?', topicId: 901 });
  for (const f of files.filter((f) => f >= '0034')) await run(f);
  for (const s of ['content', 'assessment']) dbs[s] = pgliteDb(lite, s);
  content = createContent({ db: dbs.content, verify }); assessment = createAssessment({ db: dbs.assessment, kv: memoryKv(), bus, verify });
  [lead, second] = await Promise.all([token(randomUUID(), 'super_admin'), token(randomUUID(), 'content_lead')]);
});

test('the import: only clean questions with an answer from the source are trusted', async () => {
  const trusted = []; for (const [name, id] of Object.entries(ids)) if ((await row(id)).trust > 0) trusted.push(name);
  assert.deepEqual(trusted.filter((n) => !/dimension|milk|temperature/.test(n)).sort(), ['an English question', 'clean']);
});

test('the import: questions left under the first topic of a subject count for it only when they are about it', async () => {
  const sure = async (n: string) => (await row(ids[n])).topic_sure;
  assert.deepEqual([await sure('milk fat'), await sure('temperature'), await sure('dimension'), await sure('dimension in Bangla'), await sure('clean')], [false, false, true, true, true]);
  const t = await token(randomUUID());
  const s = await call(assessment.app, 'POST', '/api/v2/practice/sessions', t, { mode: 'topic', topicId: 901, size: 10 });
  assert.deepEqual(s.body.items.map((i: any) => i.questionId).sort(), [ids['dimension'], ids['dimension in Bangla']].sort(), 'practice stays on the topic');
});

test('practice gives trusted questions first', async () => {
  const t = await token(randomUUID());
  const s = await call(assessment.app, 'POST', '/api/v2/practice/sessions', t, { mode: 'topic', topicId: 902, size: 5 });
  assert.equal(s.body.items[0].questionId, ids['clean']);
});

const author = async (tok: string, n: string) => (await call(content.app, 'POST', '/api/v2/management/questions', tok, { stem: `What is the synonym of 'word ${n}'?`, topicId: 903, explanation: 'why',
  options: [1, 2, 3, 4].map((o) => ({ body: `${n}/${o}`, isCorrect: o === 3 })) })).body.id as string;
const approve = async (tok: string, id: string) => { assert.equal((await call(content.app, 'POST', `/api/v2/management/questions/${id}/review`, tok, { decision: 'approve', version: 1 })).status, 200); await pump(); };

test('a question approved by someone else counts more than one its author, a super admin, approved', async () => {
  const [mine, checked] = [await author(lead, 'mine'), await author(lead, 'checked')];
  await approve(lead, mine); await approve(second, checked);
  assert.deepEqual([(await row(mine)).trust, (await row(checked)).trust], [1, 2]);
});

test('an exam draws the checked questions while there are enough, then trusted ones, then any', async () => {
  const window = { opensAt: new Date(Date.now() - 60_000).toISOString(), closesAt: new Date(Date.now() + 3_600_000).toISOString() };
  const exam = async (slug: string, categorySlug: string, count: number) => {
    await call(content.app, 'PUT', `/api/v2/management/blueprints/${slug}`, lead, { name: slug, sections: [{ subjectCode: 'english', count }] });
    const id = (await call(content.app, 'POST', '/api/v2/management/exams', lead, { slug, title: slug, categorySlug, ...window, durationSec: 600, blueprintCode: slug })).body.id;
    const p = await call(content.app, 'POST', `/api/v2/management/exams/${id}/publish`, lead); assert.ok(p.status < 300, JSON.stringify(p.body)); await pump(); return id;
  };
  const drawn = async (id: string) => {
    const seen = new Set<number>();
    for (let i = 0; i < 12; i++) {
      const r = await call(assessment.app, 'POST', `/api/v2/exams/${id}/attempts`, await token(randomUUID())); assert.equal(r.status, 201, JSON.stringify(r.body));
      for (const it of r.body.items) seen.add((await row(it.questionId)).trust);
    }
    return [...seen].sort();
  };
  for (let i = 0; i < 3; i++) await approve(second, await author(lead, `c${i}`));          // with the one above: 4 checked, 1 + 1 trusted
  assert.deepEqual(await drawn(await exam('one-question', 'mock_a', 1)), [2]);
  await author(lead, 'x').then((id) => approve(lead, id)); await author(lead, 'y').then((id) => approve(lead, id));   // 8 trusted in all
  assert.deepEqual(await drawn(await exam('two-questions', 'mock_b', 2)), [1, 2], '4 checked ones are too few for papers of 2 to differ');
});

test('a clean-up version keeps what was known about the question', async () => {
  const { upsertVersion } = await import('../services/assessment/src/practice.ts');
  const next = (id: string, topicId: number) => upsertVersion(dbs.assessment, { questionId: id, version: 2, topicId, subjectCode: 'physics', difficulty: 'medium', passageId: null, stem: 's', options: [], correctOption: 1, explanation: null, hints: [] });
  await next(ids['clean'], 902); await next(ids['milk fat'], 901); await next(ids['temperature'], 902);
  const { rows } = await lite.query<any>(`SELECT question_id, trust, topic_sure FROM assessment.question_versions WHERE version = 2`);
  const of = (n: string) => { const r = rows.find((x) => x.question_id === ids[n]); return [r.trust, r.topic_sure]; };
  assert.equal(of('clean')[0], 1); assert.equal(of('milk fat')[1], false); assert.equal(of('temperature')[1], true, 'moved to another topic on purpose');
});
