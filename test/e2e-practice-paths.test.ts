// A practice path: its own chapters over the same questions, those at its level first, and a session that counts like any other practice.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb } from '../packages/platform/src/db.ts';
import { memoryKv } from '../packages/platform/src/kv.ts';
import { memoryBus } from '../packages/platform/src/events.ts';
import { toPrincipal } from '../packages/platform/src/http.ts';
import { createAssessment } from '../services/assessment/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!'); const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
let lite: PGlite; let app: any; let clock = 0; const P = 'private-university';
const token = () => new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(randomUUID()).setAudience('authenticated').setExpirationTime('2h').sign(secret);
async function call(t: string, method: string, url: string, body?: unknown) {
  const r = await app.inject({ method, url, payload: body as any, headers: { authorization: `Bearer ${t}` } }); return { status: r.statusCode, body: JSON.parse(r.body) };
}
async function load(lines: object[], sql: string) {
  await lite.exec(`DROP TABLE IF EXISTS load_in; CREATE TEMP TABLE load_in (line jsonb)`); for (const l of lines) await lite.query(`INSERT INTO load_in VALUES ($1)`, [JSON.stringify(l)]);
  return Object.fromEntries((await lite.query<any>(sql)).rows.map((r) => [r.what, r.n === null ? null : Number(r.n)]));
}
const chapter = (code: string, position: number, name: string) => ({ chapter: { code, position, subject: 'english', number: position, name, nameBn: '', about: 'About it' } });
const q = (n: number, c: string, basic = true) => ({ in: { q: uid(n), c, basic } });
const SET = () => [chapter('tag', 1, 'Tag questions'), chapter('essay', 2, 'Essay'), ...[1, 2, 3].map((n) => q(n, 'tag', n !== 1)), q(99, 'tag')];

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } }); const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (let n = 1; n <= 4; n++) await lite.query(`INSERT INTO assessment.question_versions (question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, is_current, trust, topic_sure)
    VALUES ($1, 1, $2, 'english', 'easy', $3, '[{"pos":1,"body":"a"},{"pos":2,"body":"b"}]', 2, true, 2, false)`, [uid(n), n, `Q${n}`]);
  const verify = async (t: string) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
  app = createAssessment({ db: pgliteDb(lite, 'assessment'), kv: memoryKv(), bus: memoryBus(), verify, now: () => new Date(Date.now() + clock) }).app;
});

test('a load that differs from the trial stops, and questions that are not shown are left out', async () => {
  await assert.rejects(load(SET(), `SELECT * FROM assessment.path_load_apply('${P}', '9/9')`), /run a new trial/);
  const r = await load(SET(), `SELECT * FROM assessment.path_load_apply('${P}', '2/3')`);
  assert.deepEqual([r['01 Tag questions (2 basic)'], r['02 Essay (0 basic)'], r['left out: the question is not shown any more']], [3, 0, 1]);
});

test('the chapters come in order with their questions; a session gives the easier ones first and counts as done', async () => {
  const [t, other] = [await token(), await token()]; const chapters = async (who = t) => (await call(who, 'GET', `/api/v2/practice/paths/${P}`)).body.chapters;
  assert.deepEqual((await chapters()).map((c: any) => [c.code, c.name, c.questions, c.basic, c.done]), [['tag', 'Tag questions', 3, 2, 0], ['essay', 'Essay', 0, 0, 0]]);
  const start = (chapterCode: string, size: number) => call(t, 'POST', '/api/v2/practice/sessions', { mode: 'path', path: P, chapter: chapterCode, size });
  const s = await start('tag', 2); assert.equal(s.status, 201, JSON.stringify(s.body)); assert.deepEqual(s.body.items.map((i: any) => i.stem).sort(), ['Q2', 'Q3']);
  const done = await call(t, 'POST', `/api/v2/practice/sessions/${s.body.sessionId}/submit`, { answers: [2, 0], answerMs: [900, 0] }); assert.deepEqual([done.status, done.body.correct], [200, 1], JSON.stringify(done.body));
  assert.equal((await chapters())[0].done, 1, 'a skipped question is not done'); assert.equal((await chapters(other))[0].done, 0);
  assert.equal((await start('tag', 1)).body.items[0].stem, 'Q1', 'one that was never shown comes before a repeat, also when it is harder');
  assert.equal((await start('essay', 5)).body.error, 'no_questions'); assert.equal((await start('gone', 5)).body.error, 'no_questions');
  assert.equal((await call(t, 'GET', '/api/v2/practice/paths/no-such-path')).status, 404);
  assert.deepEqual((await lite.query<any>(`SELECT DISTINCT mode FROM assessment.practice_sessions`)).rows, [{ mode: 'mixed' }]);
});

test('a new version takes the place of the old one', async () => {
  await load([chapter('tag', 1, 'Tag question'), q(4, 'tag')], `SELECT * FROM assessment.path_load_apply('${P}', '1/1')`); clock += 600_000;
  assert.deepEqual((await call(await token(), 'GET', `/api/v2/practice/paths/${P}`)).body.chapters.map((c: any) => [c.name, c.questions]), [['Tag question', 1]]);
});
