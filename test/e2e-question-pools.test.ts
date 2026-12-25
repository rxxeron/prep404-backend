// Near-copies count as one question, and some questions are held back for milestone checks: nothing else may show them.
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
import { createAssessment } from '../services/assessment/src/app.ts';
import { createBattle } from '../services/battle/src/app.ts';
import { familiesOf, type Text } from '../services/assessment/src/families.ts';

const q = (id: string, stem: string, key = 1, options = ['1.48', '2.48', '3.48', '4']): Text => ({ id, subject: 'c', topicId: 1, stem, options: options.map((body, i) => ({ pos: i + 1, body })), key });
const same = (a: Text, b: Text) => { const f = familiesOf([a, b], 0.6); return f.get(a.id)!.family === f.get(b.id)!.family; };

test('the same question typed differently is one family; a different question never joins it', () => {
  assert.ok(same(q('a', 'What is the pH if the concentration is 3.3 × 10⁻² M?'), q('b', 'What is the pH if the concentration is $3.3 \\times 10^{-2}\\text{ M}$?')));
  assert.ok(same(q('a', 'How many autosomes are there in a human somatic cell?'), q('b', 'How many autosomes are present in a human somatic cell?', 1, ['4', '3.48', '2.48', '1.48'])), 'options in another order');
  for (const [a, b] of [['What is the value of lim (tan x)/x?', 'What is the value of lim (sin x)/x?'], ['A car travels 5 m in one second', 'A car travels 6 m in one second'], ['The value of sin135 cos180 is', 'The value of cot135 cos180 is'],
    ['The word pride is used as an adjective in the sentence', 'The word pride is used as a noun in the sentence'], ['Which one is correct?', 'Which one is not correct?']]) assert.ok(!same(q('a', a!), q('b', b!)), `${a} / ${b}`);
  assert.ok(!same(q('a', 'Choose the synonym'), q('b', 'Choose the synonym', 1, ['w', 'x', 'y', 'z'])), 'other options, other question');
  const f = familiesOf([q('b', 'His yearly gain on a saree of 500 taka?', 1), q('a', 'His yearly gain on a sharee of 500 taka?', 2)], 0.5); assert.deepEqual(f.get('b'), { family: 'a', conflict: true }, 'two copies, two answers');
});

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, role?: string) => new SignJWT({ app_metadata: role ? { prep404_staff_role: role } : {} }).setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);
let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus(); let assessment: any, battle: any;
const pump = async () => { for (let i = 0; i < 5; i++) { const n = await relayOnce(dbs.assessment!, bus) + await bus.drain(); if (!n) return; } };
const call = async (method: string, url: string, tok: string, body?: unknown) => { const r = await assessment.app.inject({ method, url, payload: body, headers: { authorization: `Bearer ${tok}` } }); return { status: r.statusCode, body: JSON.parse(r.body) }; };
const held = async () => (await lite.query<any>(`SELECT question_id id, family_id f FROM assessment.question_families WHERE pool = 'check' ORDER BY 1`)).rows;
async function add(topic: number, stem: string, right = 1, trust = 1) {
  const id = randomUUID(); const options = JSON.stringify([1, 2, 3, 4].map((pos) => ({ pos, body: `${stem.length} option ${pos}` })));
  await lite.query(`INSERT INTO assessment.question_versions (question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, is_current, trust, topic_sure) VALUES ($1, 1, $2, 'physics', 'medium', $3, $4, $5, true, $6, true)`, [id, topic, stem, options, right, trust]);
  await lite.query(`INSERT INTO battle.question_versions (question_id, version, subject_code, difficulty, stem, options, correct_option, is_current, trust) VALUES ($1, 1, 'physics', 'medium', $2, $3, $4, true, $5)`, [id, stem, options, right, trust]); return id;
}
before(async () => {
  lite = new PGlite({ extensions: { btree_gist } }); const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of ['assessment', 'battle']) dbs[s] = pgliteDb(lite, s);
  assessment = createAssessment({ db: dbs.assessment!, kv: memoryKv(), bus, verify }); battle = createBattle({ db: dbs.battle!, bus, verify, kv: memoryKv() } as any);
  for (let i = 0; i < 100; i++) await add(1, `Rich topic number ${i} asks something`); for (let i = 0; i < 20; i++) await add(2, `Poor topic number ${i} asks something`);
});

test('a topic with enough questions holds a fifth back; practice, papers and battles never show them', async () => {
  const report = await assessment.refreshPools(); await pump(); const h = await held(); const ids = new Set(h.map((x) => x.id));
  // drawn by chance from random ids: about 20, and once in thousands of runs under 8
  assert.ok(ids.size >= 3 && ids.size <= 45, `${ids.size} of 100`); assert.equal(report.physics.held, ids.size);
  assert.equal((await lite.query<any>(`SELECT count(*)::int n FROM assessment.question_families WHERE topic_id = 2 AND pool = 'check'`)).rows[0].n, 0, 'a small topic keeps everything for practice');
  const tok = await token(randomUUID()); const seen = new Set<string>();
  for (let i = 0; i < 6; i++) for (const it of (await call('POST', '/api/v2/practice/sessions', tok, { mode: 'topic', topicId: 1, size: 50 })).body.items) seen.add(it.questionId);
  assert.equal(seen.size, 100 - ids.size, 'everything else came up'); assert.ok(![...seen].some((x) => ids.has(x)));
  assert.ok(!(await assessment.papers.pool('physics', 1)).some((r: any) => ids.has(r.questionId)));
  assert.equal((await lite.query<any>(`SELECT count(*)::int n FROM battle.held_questions`)).rows[0].n, ids.size);
  await assessment.refreshPools(); assert.deepEqual(await held(), h, 'the split is made once');
});

test('a copy of a question practice may show is not held; copies that disagree are left out and reported', async () => {
  const ids = await held(); const stemOf = async (id: string) => (await lite.query<any>(`SELECT stem FROM assessment.question_versions WHERE question_id = $1`, [id])).rows[0].stem;
  const wrong = await add(1, `${await stemOf(ids[0]!.id)}`, 2); await assessment.refreshPools(); await pump();
  assert.ok(!(await held()).some((x) => [wrong, ids[0]!.id].includes(x.id))); assert.equal((await lite.query<any>(`SELECT count(*)::int n FROM battle.held_questions WHERE question_id = $1`, [ids[0]!.id])).rows[0].n, 0, 'battle hears it too');
  const lead = await token(randomUUID(), 'content_lead'); const r = (await call('GET', '/api/v2/management/start-test/bank', lead)).body;
  assert.deepEqual(r.topics.map((t: any) => [t.topicId, t.questions, t.families, t.enough]), [[1, 101, 100, true], [2, 20, 20, false]]);
  assert.deepEqual(r.conflicts.map((c: any) => c.questions.map((x: any) => x.questionId).sort()), [[wrong, ids[0]!.id].sort()]);
  assert.equal((await call('GET', '/api/v2/management/start-test/bank', await token(randomUUID()))).status, 403);
});
