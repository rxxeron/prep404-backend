// Staff add subjects, chapters and topics, and make a paper by subject, HSC paper, chapter or topic, or a model test over several subjects.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { pgliteDb } from '../packages/platform/src/db.ts';
import type { Verifier } from '../packages/platform/src/http.ts';
import { createContent } from '../services/content/src/app.ts';
import { codeFor } from '../services/content/src/curriculum.ts';

const LEAD = '10000000-0000-4000-8000-000000000001';
const who: Record<string, any> = {
  lead: { userId: LEAD, staffRole: 'content_lead' }, setter: { userId: LEAD, staffRole: 'question_setter' },
  granted: { userId: LEAD, staffRole: 'analyst', hasExplicitPermissions: true, staffPermissions: ['questions'] }, learner: { userId: LEAD, staffRole: null },
};
const verify = (async (t: string) => who[t]) as unknown as Verifier;
let lite: PGlite; let app: any;
const call = async (method: string, path: string, as: string, body?: unknown) => {
  const r = await app.inject({ method, url: `/api/v2/management${path}`, payload: body as any, headers: { authorization: `Bearer ${as}` } });
  return { status: r.statusCode, body: JSON.parse(r.body) };
};
const tree = async () => (await call('GET', '/curriculum', 'lead')).body.subjects as any[];
const ids: Record<string, number> = {};

/** n approved questions in a topic. */
async function questions(topic: number, n: number, over: { difficulty?: string; stem?: string; passage?: boolean } = {}) {
  await lite.query(`WITH q AS (INSERT INTO content.questions (stem, topic_id, difficulty, status, content_hash, created_by, passage_id)
      SELECT $3 || ' ' || g, $1::int, $4::text::content.difficulty, 'draft', sha256(convert_to($3 || $1::int::text || $4::text || g::text, 'UTF8')), $5, CASE WHEN $6 THEN gen_random_uuid() END FROM generate_series(1, $2::int) g RETURNING id, topic_id, stem, difficulty, passage_id),
    o AS (INSERT INTO content.question_options SELECT q.id, p, 'option ' || p, p = 1 FROM q, generate_series(1, 4) p)
    INSERT INTO content.question_versions (question_id, version, topic_id, subject_code, difficulty, passage_id, stem, options, correct_option, approved_by)
      SELECT q.id, 1, q.topic_id, s.code, q.difficulty, q.passage_id, q.stem, '[{"pos":1,"body":"a"},{"pos":2,"body":"b"}]', 1, $5 FROM q JOIN content.topics t ON t.id = q.topic_id JOIN content.chapters c ON c.id = t.chapter_id JOIN content.subjects s ON s.id = c.subject_id`,
  [topic, n, over.stem ?? 'Question', over.difficulty ?? 'medium', LEAD, over.passage ?? false]);
  await lite.exec(`UPDATE content.questions SET status = 'approved', approved_version = 1 WHERE status = 'draft'`);
}
let hour = 0;
const exam = (slug: string, over: object) => { hour += 3; return { slug, title: slug, categorySlug: 'section_exam', durationSec: 1800,
  opensAt: new Date(Date.now() + hour * 3_600_000).toISOString(), closesAt: new Date(Date.now() + (hour + 2) * 3_600_000).toISOString(), ...over }; };

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } }); const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  await lite.exec(`INSERT INTO content.exam_categories VALUES ('section_exam', 'Section exam', 'catalog', false, 3, 0)`);
  app = createContent({ db: pgliteDb(lite, 'content'), verify }).app;
});

test('codes come from the English name, and a Bangla name gets one too', () => {
  assert.equal(codeFor('topic', "Newton's Laws & Friction"), 'newton_s_laws_friction'); assert.equal(codeFor('topic', '2D Motion'), 'd_motion');
  assert.match(codeFor('topic', 'ভেক্টর'), /^topic_[0-9a-f]{10}$/); assert.ok(codeFor('topic', 'a'.repeat(120)).length <= 38);
});

test('staff add a subject, chapters in both papers and topics, and see them at once', async () => {
  const s = await call('POST', '/curriculum/subjects', 'lead', { name: 'Physics' }); assert.equal(s.status, 201); assert.equal(s.body.code, 'physics'); ids.physics = s.body.id;
  assert.deepEqual((await tree()).map((x) => [x.name, x.chapters]), [['Physics', []]], 'a subject without chapters is listed');
  const c1 = await call('POST', '/curriculum/chapters', 'granted', { subjectId: ids.physics, name: 'Vectors', nameBn: 'ভেক্টর', paper: 1, chapterNumber: 2 }); assert.equal(c1.status, 201);
  const c2 = await call('POST', '/curriculum/chapters', 'lead', { subjectId: ids.physics, name: 'Vectors', paper: 2 }); assert.equal(c2.status, 201, JSON.stringify(c2.body)); assert.equal(c2.body.code, 'vectors_2');
  ids.vectors = c1.body.id; ids.second = c2.body.id;
  for (const [key, chapterId, name] of [['dot', ids.vectors, 'Dot product'], ['cross', ids.vectors, 'Cross product'], ['heat', ids.second, 'Heat']] as const) {
    const t = await call('POST', '/curriculum/topics', 'lead', { chapterId, name }); assert.equal(t.status, 201); ids[key] = t.body.id;
  }
  const [p] = await tree(); assert.deepEqual(p.chapters.map((c: any) => [c.paper, c.name, c.nameBn, c.topics.map((t: any) => t.name)]), [[1, 'Vectors', 'ভেক্টর', ['Dot product', 'Cross product']], [2, 'Vectors', null, ['Heat']]]);
  const { rows } = await lite.query<any>(`SELECT payload->>'action' a FROM content.outbox WHERE topic = 'staff.audited'`); assert.equal(rows.length, 6);
});

test('the same name twice is refused, whatever its capitals; two long names with one beginning are not', async () => {
  for (const [path, body] of [['subjects', { name: ' PHYSICS ' }], ['chapters', { subjectId: ids.physics, name: 'vectors', paper: 1 }], ['topics', { chapterId: ids.vectors, name: 'dot-product' }]] as const) {
    const r = await call('POST', `/curriculum/${path}`, 'lead', body); assert.equal(r.status, 409); assert.equal(r.body.error, 'already_exists');
  }
  const long = 'A very long topic name that goes on and on until its end: part'; const [a, b] = [await call('POST', '/curriculum/topics', 'lead', { chapterId: ids.second, name: `${long} one` }), await call('POST', '/curriculum/topics', 'lead', { chapterId: ids.second, name: `${long} two` })];
  assert.deepEqual([a.status, b.status], [201, 201]); assert.notEqual(a.body.code, b.body.code);
  assert.equal((await call('POST', '/curriculum/topics', 'lead', { chapterId: 999, name: 'Nowhere' })).status, 404);
  assert.equal((await call('POST', '/curriculum/chapters', 'lead', { subjectId: ids.physics, name: 'Third', paper: 3 })).status, 400);
});

test('a wrong name is put right; its code stays', async () => {
  assert.equal((await call('PUT', `/curriculum/topics/${ids.heat}`, 'lead', { name: 'Thermodynamics', nameBn: 'তাপ' })).status, 200);
  assert.equal((await call('PUT', `/curriculum/topics/${ids.dot}`, 'lead', { name: 'Cross Product' })).status, 409);
  assert.equal((await call('PUT', `/curriculum/chapters/${ids.second}`, 'lead', { name: 'Heat engines' })).status, 200);
  assert.equal((await call('PUT', `/curriculum/subjects/${ids.physics}`, 'lead', { name: 'Physics!' })).status, 200); await call('PUT', `/curriculum/subjects/${ids.physics}`, 'lead', { name: 'Physics' });
  const [p] = await tree(); const c = p.chapters.find((x: any) => x.id === ids.second); assert.deepEqual([c.name, c.paper, c.code], ['Heat engines', 2, 'vectors_2']);
  const t = c.topics.find((x: any) => x.id === ids.heat); assert.deepEqual([t.name, t.nameBn, t.code], ['Thermodynamics', 'তাপ', 'heat']);
});

test('only staff who may change questions add to the curriculum', async () => {
  assert.equal((await call('POST', '/curriculum/subjects', 'setter', { name: 'Art' })).status, 403); assert.equal((await call('POST', '/curriculum/subjects', 'learner', { name: 'Art' })).status, 403);
  assert.equal((await call('GET', '/curriculum', 'setter')).status, 200); assert.equal((await call('GET', '/curriculum', 'learner')).status, 403);
});

test('a paper of parts takes the asked number from each, spread over its topics, no question twice', async () => {
  await questions(ids.dot!, 12); await questions(ids.cross!, 3); await questions(ids.heat!, 10);
  await questions(ids.heat!, 4, { passage: true, stem: 'With a text' }); await questions(ids.heat!, 4, { stem: 'Misread | 02. next question' });
  const heat = (await tree())[0].chapters[1].topics.find((t: any) => t.id === ids.heat); assert.deepEqual([heat.questions, heat.drawable], [18, 14]);
  const parts = [{ title: 'Vectors', topicIds: [ids.dot, ids.cross, ids.dot], count: 14 }, { title: 'Heat', topicIds: [ids.heat], count: 10 }];
  const body = exam('by-chapter', { parts }); const check = await call('POST', '/exams/check', 'lead', { ...body, title: undefined });
  assert.equal(check.status, 200, JSON.stringify(check.body)); assert.deepEqual([check.body.slugFree, check.body.clash, check.body.parts.map((p: any) => p.found)], [true, null, [14, 10]]);
  const made = await call('POST', '/exams', 'lead', body); assert.equal(made.status, 201, JSON.stringify(made.body));
  const { rows } = await lite.query<any>(`SELECT i.position, s.title, q.topic_id, q.passage_id, q.stem, q.id FROM content.exam_items i JOIN content.exam_sections s ON s.exam_id = i.exam_id AND s.position = i.section_pos JOIN content.questions q ON q.id = i.question_id WHERE i.exam_id = $1 ORDER BY i.position`, [made.body.id]);
  assert.deepEqual(rows.map((r) => r.position), Array.from({ length: 24 }, (_, i) => i + 1)); assert.equal(new Set(rows.map((r) => r.id)).size, 24);
  assert.deepEqual([rows.filter((r) => r.title === 'Vectors' && r.topic_id === ids.cross).length, rows.filter((r) => r.title === 'Heat').length], [3, 10]);
  assert.ok(rows.every((r) => !r.passage_id && !r.stem.startsWith('Misread')));
  assert.equal((await call('POST', '/exams/check', 'lead', exam('second-draft', { parts: [{ title: 'Heat', topicIds: [ids.heat], count: 10 }] }))).body.parts[0].found, 0, 'a draft keeps its questions');
  const pub = await call('POST', `/exams/${made.body.id}/publish`, 'lead'); assert.equal(pub.status, 200, JSON.stringify(pub.body)); assert.equal(pub.body.items, 24);
});

test('a topic stands in one part only, and an id that cannot exist is refused', async () => {
  for (const parts of [[{ title: 'A', topicIds: [ids.dot, ids.cross], count: 1 }, { title: 'B', topicIds: [ids.dot], count: 1 }], [{ title: 'A', topicIds: [2_147_483_648], count: 1 }]])
    for (const path of ['/exams/check', '/exams']) assert.equal((await call('POST', path, 'lead', exam('refused', { parts }))).status, 400);
  assert.equal((await call('PUT', '/curriculum/topics/999999', 'lead', { name: 'Nowhere' })).status, 404); assert.equal((await call('PUT', '/curriculum/subjects/999999', 'lead', { name: 'Nowhere' })).status, 404);
});

test('questions of an open exam are not used again, and too few are named before and at saving', async () => {
  const body = exam('short', { parts: [{ title: 'Heat', topicIds: [ids.heat], count: 5 }] });
  assert.deepEqual((await call('POST', '/exams/check', 'lead', body)).body.parts, [{ title: 'Heat', wanted: 5, found: 0 }]);
  const r = await call('POST', '/exams', 'lead', body); assert.equal(r.status, 409); assert.match(r.body.message, /Heat \(0 of 5\)/);
});

test('a level is kept to, and the check names a taken address and another exam at that time', async () => {
  await questions(ids.heat!, 4, { difficulty: 'hard' });
  const part = (count: number) => [{ title: 'Heat', topicIds: [ids.heat], count }];
  assert.equal((await call('POST', '/exams/check', 'lead', exam('hard', { parts: part(9), level: 'hard' }))).body.parts[0].found, 4);
  const { rows: [e] } = await lite.query<any>(`SELECT opens_at, closes_at FROM content.exams WHERE slug = 'by-chapter'`);
  const c = (await call('POST', '/exams/check', 'lead', { slug: 'by-chapter', categorySlug: 'section_exam', opensAt: new Date(e.opens_at).toISOString(), closesAt: new Date(e.closes_at).toISOString() })).body;
  assert.equal(c.slugFree, false); assert.equal(c.clash.title, 'by-chapter');
  assert.equal((await call('POST', '/exams', 'lead', exam('two-sources', { parts: part(1), topicIds: [ids.heat] }))).status, 400);
  assert.equal((await call('POST', '/exams/check', 'learner', exam('x', {}))).status, 403);
});
