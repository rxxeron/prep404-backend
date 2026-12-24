// "Learn this first": mistakes in a chapter point the learner to the chapter it builds on (links from the syllabus graph).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb } from '../packages/platform/src/db.ts';
import { memoryBus } from '../packages/platform/src/events.ts';
import { toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { createProgress } from '../services/progress/src/app.ts';
import { seedCatalogIfEmpty } from '../services/content/src/seed.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
let lite: PGlite; let svc: any; const sql = async (q: string, p: unknown[] = []) => (await lite.query<any>(q, p)).rows;
const topic = async (code: string) => (await sql(`SELECT id FROM content.topics WHERE code = $1`, [code]))[0].id as number;
before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  await seedCatalogIfEmpty(pgliteDb(lite, 'content'));
  svc = createProgress({ db: pgliteDb(lite, 'progress'), bus: memoryBus(), verify });
});
const learner = async () => {
  const id = randomUUID(); const tok = await new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(id).setAudience('authenticated').setExpirationTime('1h').sign(secret);
  return { id, recs: async () => JSON.parse((await svc.app.inject({ url: '/api/v2/me/insights', headers: { authorization: `Bearer ${tok}` } })).body).recommendations };
};
const miss = (id: string, topicId: number, n: number, kind = 'wrong') => sql(`INSERT INTO progress.mistake_vault (user_id, question_id, version, topic_id, kind) SELECT $1, gen_random_uuid(), 1, $2, $3 FROM generate_series(1, $4::int)`, [id, topicId, kind, n]);
/** Make the topic one that can be practised. */
const stock = async (topicId: number) => {
  const [{ id }] = await sql(`INSERT INTO content.questions (stem, topic_id, content_hash, created_by) VALUES ('q', $1, sha256($2::text::bytea), gen_random_uuid()) RETURNING id`, [topicId, `q${topicId}`]);
  await sql(`INSERT INTO content.question_options (question_id, position, body, is_correct) VALUES ($1, 1, 'a', true), ($1, 2, 'b', false)`, [id]);
  await sql(`UPDATE content.questions SET status = 'approved' WHERE id = $1`, [id]);
};

test('every link names two chapters that exist in the curriculum', async () => {
  const lost = await sql(`SELECT * FROM progress.chapter_links l WHERE NOT EXISTS (SELECT 1 FROM progress.topic_chapters c WHERE (c.subject, c.paper, c.chapter) = (l.subject, l.paper, l.chapter))
    OR NOT EXISTS (SELECT 1 FROM progress.topic_chapters c WHERE (c.subject, c.paper, c.chapter) = (l.first_subject, l.first_paper, l.first_chapter))`);
  assert.deepEqual(lost, []); assert.equal((await sql(`SELECT count(*)::int n FROM progress.chapter_links`))[0].n, 79);
});

test('the progress role may read the topic view but not change curriculum through it', async () => {
  await lite.exec('SET ROLE svc_progress');
  try {
    assert.ok((await sql(`SELECT topic_id, questions FROM progress.topic_chapters LIMIT 1`)).length);
    await assert.rejects(sql(`DELETE FROM progress.topic_chapters`)); await assert.rejects(sql(`SELECT 1 FROM content.questions`), /permission denied/);
  } finally { await lite.exec('RESET ROLE'); }
});

test('mistakes in Dynamics: start with Vectors, not with the merely helpful Differentiation', async () => {
  const a = await learner(); const vectors = await topic('phys1_vectors_core'); await stock(vectors); await stock(await topic('limits_differentiation'));
  await miss(a.id, await topic('phys1_projectiles'), 1); assert.deepEqual(await a.recs(), [], 'one mistake says nothing yet');
  await miss(a.id, await topic('phys1_projectiles'), 2);
  const recs = await a.recs(); assert.equal(recs.length, 1);
  assert.deepEqual([recs[0].kind, recs[0].topicId, recs[0].practice], ['practice_topic', vectors, { mode: 'topic', topicId: vectors, size: 10 }]);
  assert.equal(recs[0].reason, 'You have 3 mistakes in Dynamics. It builds on Vectors, so start here.');
});

test('not suggested when the earlier chapter is already known, or too few were skipped, or has no questions', async () => {
  const projectiles = await topic('phys1_projectiles'), vectors = await topic('phys1_vectors_core');
  const known = await learner(); await miss(known.id, projectiles, 3);
  await sql(`INSERT INTO progress.topic_mastery (user_id, topic_id, seen, correct, ewma) VALUES ($1, $2, 10, 9, 0.9)`, [known.id, vectors]);
  assert.deepEqual((await known.recs()).filter((r: any) => /builds on/.test(r.reason)), []);
  const skipped = await learner(); await miss(skipped.id, projectiles, 3, 'skipped'); assert.deepEqual(await skipped.recs(), []);
  const empty = await learner(); await miss(empty.id, await topic('calculus'), 3); assert.equal((await empty.recs()).length, 1);
  await sql(`UPDATE content.questions SET status = 'draft' WHERE topic_id = $1`, [await topic('limits_differentiation')]); assert.deepEqual(await empty.recs(), []);
});

test('the weakest topics still follow, each with a request that practice accepts', async () => {
  const a = await learner(); const t = await topic('phys1_surface_viscosity');
  await sql(`INSERT INTO progress.topic_mastery (user_id, topic_id, seen, correct, ewma) VALUES ($1, $2, 8, 2, 0.25)`, [a.id, t]);
  assert.deepEqual(await a.recs(), [{ kind: 'practice_topic', reason: 'You are at 25% here after 8 questions.', topicId: t, subjectCode: null, practice: { mode: 'topic', topicId: t, size: 10 } }]);
});

const mastery = (id: string, topicId: number, seen: number, correct: number) => sql(`INSERT INTO progress.topic_mastery (user_id, topic_id, seen, correct, ewma) VALUES ($1, $2, $3::int, $4::int, $4::numeric / $3)`, [id, topicId, seen, correct]);
const builds = (recs: any[]) => recs.filter((r) => /build/.test(r.reason));

test('topic links: every topic exists once in the curriculum and no link leads back to itself', async () => {
  assert.equal((await sql(`SELECT count(*)::int n FROM progress.topic_links`))[0].n, 264);
  assert.deepEqual(await sql(`SELECT topic FROM (SELECT topic FROM progress.topic_links UNION SELECT first_topic FROM progress.topic_links) l
    WHERE (SELECT count(*) FROM content.topics t WHERE t.code = l.topic) <> 1`), []);
  assert.deepEqual(await sql(`WITH RECURSIVE w (a, b) AS (SELECT topic, first_topic FROM progress.topic_links UNION SELECT w.a, l.first_topic FROM w JOIN progress.topic_links l ON l.topic = w.b)
    SELECT a FROM w WHERE a = b`), []);
});

test('every link is marked as reviewed', async () => {
  assert.equal((await sql(`SELECT count(*)::int n FROM (SELECT reviewed FROM progress.chapter_links UNION ALL SELECT reviewed FROM progress.topic_links) l WHERE NOT reviewed`))[0].n, 0);
});

test('second pass on the links: vectors and optics build on basic trigonometry, not on radians', async () => {
  const before = async (t: string) => (await sql(`SELECT first_topic FROM progress.topic_links WHERE topic = $1 AND strength = 'must' ORDER BY 1`, [t])).map((r) => r.first_topic);
  for (const t of ['vectors', 'phys1_vectors_core', 'optics']) assert.deepEqual(await before(t), ['trigonometry']);
  assert.deepEqual(await before('permutations_combinations'), []); assert.deepEqual(await before('hm1_vectors_cross'), ['vectors']);
});

test('by topic: the topic directly before, or deeper down one the learner was already weak in', async () => {
  const escape = await topic('phys1_satellites_escape'), gravity = await topic('phys1_gravitation_core'), laws = await topic('phys1_newtonian_core');
  await stock(gravity); await stock(laws);
  const a = await learner(); await miss(a.id, escape, 3);
  assert.deepEqual((await a.recs()).map((r: any) => [r.topicId, r.reason]), [[gravity, 'You have 3 mistakes in Escape Velocity. It builds on Gravitation Law, so start here.']]);
  await mastery(a.id, laws, 6, 2);
  const deep = builds(await a.recs()); assert.deepEqual([deep[0].topicId, deep[1].topicId], [laws, gravity]);
  assert.equal(deep[0].reason, 'You have 3 mistakes in Escape Velocity. It builds on Newton’s Laws, where you got 33% right, so start here.');
  assert.equal((await a.recs()).filter((r: any) => r.topicId === laws).length, 1, 'not listed again as a weak topic');
});

test('by topic: a known topic ends the walk, so nothing below it is suggested', async () => {
  const b = await learner(); await miss(b.id, await topic('phys2_kirchhoff_bridges'), 2); const ohm = await topic('electricity'); await stock(ohm);
  await mastery(b.id, await topic('phys1_vectors_products'), 6, 1); await stock(await topic('phys1_vectors_products'));
  assert.equal(builds(await b.recs())[0].topicId, await topic('phys1_vectors_products'));
  await mastery(b.id, ohm, 10, 9); assert.deepEqual(builds(await b.recs()).filter((r) => /Kirchhoff/.test(r.reason)), []);
});

test('skipped questions count half: four alone, or two with one mistake; the card says which', async () => {
  const escape = await topic('phys1_satellites_escape'), projectiles = await topic('phys1_projectiles');
  const four = await learner(); await miss(four.id, escape, 3, 'skipped'); assert.deepEqual(await four.recs(), []);
  await miss(four.id, escape, 1, 'skipped'); assert.equal((await four.recs())[0].reason, 'You skipped 4 questions in Escape Velocity. It builds on Gravitation Law, so start here.');
  const mix = await learner(); await miss(mix.id, escape, 1); await miss(mix.id, escape, 1, 'skipped'); assert.deepEqual(await mix.recs(), []);
  await miss(mix.id, escape, 1, 'skipped'); assert.equal((await mix.recs())[0].reason, 'You have 1 mistake and 2 skipped questions in Escape Velocity. It builds on Gravitation Law, so start here.');
  const chapter = await learner(); await miss(chapter.id, projectiles, 4, 'skipped');
  assert.equal((await chapter.recs())[0].reason, 'You skipped 4 questions in Dynamics. It builds on Vectors, so start here.', 'the chapter suggestion counts them too');
});
