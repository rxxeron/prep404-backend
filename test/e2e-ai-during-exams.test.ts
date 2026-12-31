// The tutor and a ranked exam: it answers before and after, not while the exam is being written. And the model server's
// verdict on its own reply is read by the names it really uses.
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
import { createAi, modalLlm, type Llm } from '../services/ai/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('2h').sign(secret);
async function call(app: any, method: string, url: string, auth: string, body?: unknown, extra: Record<string, string> = {}) {
  const r = await app.inject({ method, url, payload: body as any, headers: { authorization: `Bearer ${auth}`, ...extra } });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}

let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus(); const kv = memoryKv();
let assessment: any, ai: any; let examId: string; let clock = 0; let answer: Awaited<ReturnType<Llm>> = { text: 'a reply', model: 'm' };
const used = async (id: string) => Number((await lite.query<any>(`SELECT coalesce(sum(requests), 0)::int n FROM ai.usage_daily WHERE user_id = $1`, [id])).rows[0].n);
async function learner() {
  const id = randomUUID(); const t = await token(id);
  const c = await call(ai.app, 'POST', '/api/v2/ai/conversations', t, { persona: 'tutor' });
  return { id, t, ask: (body = 'What is the unit of force?') => call(ai.app, 'POST', `/api/v2/ai/conversations/${c.body.conversationId}/messages`, t, { body }) };
}
const start = (t: string) => call(assessment.app, 'POST', `/api/v2/exams/${examId}/attempts`, t);
const handIn = (t: string, id: string, key: string) => call(assessment.app, 'POST', `/api/v2/attempts/${id}/submit`, t, { answers: [1, 1], answerMs: [900, 900] }, { 'idempotency-key': key });

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of ['content', 'assessment', 'ai']) dbs[s] = pgliteDb(lite, s);
  const now = () => new Date(Date.now() + clock);
  const content = createContent({ db: dbs.content, verify });
  assessment = createAssessment({ db: dbs.assessment, kv, bus, verify, now });
  ai = createAi({ db: dbs.ai, bus, verify, kv, llm: async () => answer, now });
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('physics', 'Physics'); INSERT INTO content.chapters (subject_id, code, name) VALUES (1, 'p', 'P');
    INSERT INTO content.topics (chapter_id, code, name) VALUES (1, 'p1', 'P1'); INSERT INTO content.exam_categories VALUES ('daily_live', 'Daily', 'home_hero', true, 3, 0);
    INSERT INTO ai.fleet_nodes (id, base_url, priority) VALUES ('lab1', 'https://lab1.example', 100);`);
  const lead = await token(randomUUID(), 'content_lead'); const ids: string[] = [];
  for (let i = 0; i < 2; i++) {
    const q = await call(content.app, 'POST', '/api/v2/management/questions', lead, { stem: `Q-${i}`, topicId: 1, explanation: 'why', options: [1, 2, 3, 4].map((o) => ({ body: `${i}/${o}`, isCorrect: o === 3 })) });
    ids.push(q.body.id); await call(content.app, 'POST', `/api/v2/management/questions/${q.body.id}/review`, await token(randomUUID(), 'content_lead'), { decision: 'approve', version: 1 });
  }
  examId = (await call(content.app, 'POST', '/api/v2/management/exams', lead, { slug: 'daily', title: 'Daily', categorySlug: 'daily_live', durationSec: 600,
    opensAt: new Date(Date.now() - 60_000).toISOString(), closesAt: new Date(Date.now() + 7_200_000).toISOString(), questionIds: ids })).body.id;
  await call(content.app, 'POST', `/api/v2/management/exams/${examId}/publish`, lead);
  for (let i = 0; i < 4; i++) { await relayOnce(dbs.content, bus); await bus.drain(); }
});

test('no answers while a ranked exam runs, nothing is charged, and the tutor is back once it is handed in', async () => {
  const { id, t, ask } = await learner();
  assert.equal((await ask()).status, 200);
  const a = await start(t); assert.deepEqual([a.status, a.body.isRanked], [201, true]);
  const during = await ask();
  assert.deepEqual([during.status, during.body.error], [409, 'exam_running']);
  assert.equal(await used(id), 1, 'the refused message is not counted');
  assert.equal((await handIn(t, a.body.attemptId, 'hand-in-1')).status, 202);
  assert.equal((await ask()).status, 200);
});

test('a second, unranked try does not switch the tutor off', async () => {
  const { t, ask } = await learner();
  const first = await start(t); await handIn(t, first.body.attemptId, 'hand-in-a');
  for (let i = 0; i < 4; i++) await assessment.workOnce();
  const again = await start(t); assert.deepEqual([again.status, again.body.isRanked], [201, false]);
  assert.equal((await ask()).status, 200);
});

test('an exam that was never handed in stops counting at its deadline; without Redis the tutor stays available', async () => {
  const { t, ask } = await learner(); await start(t);
  assert.equal((await ask()).status, 409);
  clock = 11 * 60_000; try { assert.equal((await ask()).status, 200); } finally { clock = 0; }
  kv.down = true; try { assert.equal((await ask()).status, 200); } finally { kv.down = false; }
});

test('a hint that gave the answer away is never shown', async () => {
  const { t, ask } = await learner(); answer = { text: 'The correct answer is C.', model: 'm', leakDetected: true, verificationPassed: false };
  try {
    const en = await ask('Give me a hint'); assert.ok(!/correct answer/.test(en.body.reply)); assert.match(en.body.reply, /first step/);
    assert.match((await ask('একটা হিন্ট দাও')).body.reply, /[\u0980-\u09FF]/);
  } finally { answer = { text: 'a reply', model: 'm' }; }
  assert.equal((await lite.query(`SELECT 1 FROM ai.messages WHERE body LIKE '%correct answer is C%'`)).rows.length, 0, 'nor kept in the history'); void t;
});

test("the model server's own field names are read, and its apologies are failures, not answers", async () => {
  const real = globalThis.fetch; const llm = modalLlm({ baseUrl: 'https://modal.example' });
  const say = (meta: unknown) => { globalThis.fetch = (async () => Response.json({ choices: [{ message: { content: 'text' } }], prep404_meta: meta })) as typeof fetch;
    return llm({ id: 'n', baseUrl: '' }, [], new AbortController().signal); };
  try {
    const leak = await say({ error_kind: 'verification_failed', leaked_answer: true });
    assert.deepEqual([leak.leakDetected, leak.verificationPassed], [true, false]);
    const fine = await say({ error_kind: null, leaked_answer: false });
    assert.deepEqual([fine.leakDetected, fine.verificationPassed], [false, true]);
    for (const kind of ['timeout', 'runtime_error', 'empty_output']) await assert.rejects(say({ error_kind: kind, leaked_answer: false }), new RegExp(kind));
  } finally { globalThis.fetch = real; }
});
