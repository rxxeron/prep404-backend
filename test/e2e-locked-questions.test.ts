// 23 Dec, live: 16 model tests are open until 14 January. Mistakes from them were counted everywhere, but their questions
// are hidden until then, so "Start session", "4 cards to review" and the Mistake Vault all led to an empty page.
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
import { createProgress } from '../services/progress/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const HOUR = 3_600_000; let clock = 0; const now = () => new Date(Date.now() + clock);
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('4h').sign(secret);
async function call(app: any, method: string, url: string, auth: string, body?: unknown, extra: Record<string, string> = {}) {
  const r = await app.inject({ method, url, payload: body as any, headers: { authorization: `Bearer ${auth}`, ...extra } });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}
const migrations = new URL('../db/migrations/', import.meta.url);
async function world() {
  const lite = new PGlite({ extensions: { btree_gist } }); const dbs: Record<string, Db> = {}; const bus = memoryBus();
  for (const f of readdirSync(migrations).sort()) await lite.exec(readFileSync(new URL(f, migrations), 'utf8'));
  const SVC = ['content', 'assessment', 'progress']; for (const s of SVC) dbs[s] = pgliteDb(lite, s);
  const content = createContent({ db: dbs.content, verify }) as any, assessment = createAssessment({ db: dbs.assessment, kv: memoryKv(), bus, verify, now }) as any, progress = createProgress({ db: dbs.progress, bus, verify, now }) as any;
  const pump = async () => { for (let i = 0; i < 8; i++) { let n = 0; for (const s of SVC) n += await relayOnce(dbs[s], bus); n += await bus.drain(); if (!n) return; } };
  return { lite, content, assessment, progress, pump };
}
let w: Awaited<ReturnType<typeof world>>; let lead: string; const ids: string[] = []; let test30: string, daily: string; let me: string; const meId = randomUUID();
const seen = async (t: string) => { const g = async (u: string) => (await call(w.progress.app, 'GET', u, t)).body;
  const [today, due, vault, sum, map] = [await g('/api/v2/me/today'), await g('/api/v2/me/review/due'), await g('/api/v2/me/vault'), await g('/api/v2/me/vault/summary'), await g('/api/v2/me/practice-map')];
  return { step: today.nextStep.mode, stepTopic: today.nextStep.topicId, todayDue: today.review.due, todayLocked: today.locked.questions, due: due.total, dueCards: due.cards.length, dueLocked: due.locked.cards,
    vault: vault.items.length, open: sum.totals.open, locked: sum.locked.questions, until: sum.locked.until, map: map.nodes.reduce((a: number, n: any) => a + n.openMistakes, 0) }; };
/** Writes an exam with every answer wrong. */
async function fail(exam: string, t: string, key: string) {
  const a = await call(w.assessment.app, 'POST', `/api/v2/exams/${exam}/attempts`, t); assert.equal(a.status, 201, JSON.stringify(a.body)); const n = a.body.items.length;
  await call(w.assessment.app, 'POST', `/api/v2/attempts/${a.body.attemptId}/submit`, t, { answers: Array(n).fill(1), answerMs: Array(n).fill(900) }, { 'idempotency-key': key });
  for (let i = 0; i < 4; i++) await w.assessment.workOnce(); await w.pump(); return a.body.items.map((i: any) => i.questionId) as string[];
}
const publish = async (body: object, hours: number) => {
  const e = await call(w.content.app, 'POST', '/api/v2/management/exams', lead, { title: 'T', durationSec: 600, opensAt: new Date(Date.now() - 60_000).toISOString(), closesAt: new Date(Date.now() + hours * HOUR).toISOString(), ...body });
  const p = await call(w.content.app, 'POST', `/api/v2/management/exams/${e.body.id}/publish`, lead); assert.ok(p.status < 300, JSON.stringify(p.body)); await w.pump(); return e.body.id as string;
};

before(async () => {
  w = await world(); lead = await token(randomUUID(), 'content_lead'); me = await token(meId);
  await w.lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('physics', 'Physics'), ('chemistry', 'Chemistry'); INSERT INTO content.chapters (subject_id, code, name) VALUES (1, 'p', 'P'), (2, 'c', 'C');
    INSERT INTO content.topics (chapter_id, code, name) VALUES (1, 'p1', 'P1'), (2, 'c1', 'C1');
    INSERT INTO content.exam_categories VALUES ('daily_live', 'Daily', 'home_hero', true, 3, 0), ('model_test', 'Model tests', 'home_hero', true, 3, 0);`);
  for (let i = 0; i < 12; i++) {
    const q = await call(w.content.app, 'POST', '/api/v2/management/questions', lead, { stem: `Q-${i}`, topicId: i < 6 ? 1 : 2, explanation: 'why', options: [1, 2, 3, 4].map((o) => ({ body: `${i}/${o}`, isCorrect: o === 3 })) });
    ids.push(q.body.id); await call(w.content.app, 'POST', `/api/v2/management/questions/${q.body.id}/review`, await token(randomUUID(), 'content_lead'), { decision: 'approve', version: 1 });
  }
  test30 = await publish({ slug: 'model-test', categorySlug: 'model_test', questionIds: ids.slice(0, 4) }, 30 * 24);
});

test('mistakes from an exam that is still open are neither offered nor counted, but named with their date', async () => {
  await fail(test30, me, 'fail-model-test');
  clock = 26 * HOUR;                                            // the next day: every review card is due
  try {
    const s = await seen(me);
    assert.deepEqual([s.step, s.todayDue, s.due, s.dueCards, s.vault, s.open, s.map], ['topic', 0, 0, 0, 0, 0, 0]);
    assert.deepEqual([s.todayLocked, s.dueLocked, s.locked], [4, 4, 4]);
    assert.ok(Math.abs(new Date(s.until).getTime() - (Date.now() + 30 * 24 * HOUR)) < HOUR, 'the day they open');
  } finally { clock = 0; }
});

test('a mistake that can be practised is the next step, also when more of them are locked', async () => {
  const p = await call(w.assessment.app, 'POST', '/api/v2/practice/sessions', me, { mode: 'topic', topicId: 2, size: 2 });
  await call(w.assessment.app, 'POST', `/api/v2/practice/sessions/${p.body.sessionId}/submit`, me, { answers: [1, 1], answerMs: [900, 900] }); await w.pump();
  const s = await seen(me);
  assert.deepEqual([s.step, s.stepTopic, s.vault, s.open, s.locked], ['vault', 2, 2, 2, 4]);
});

test('questions drawn for one learner are locked for everyone until that exam closes, then free again', async () => {
  await call(w.content.app, 'PUT', '/api/v2/management/blueprints/daily', lead, { name: 'Daily', sections: [{ subjectCode: 'chemistry', count: 6 }] });
  daily = await publish({ slug: 'daily', categorySlug: 'daily_live', blueprintCode: 'daily' }, 5);
  await fail(daily, await token(randomUUID()), 'someone-else-fails');
  assert.deepEqual([(await seen(me)).vault, (await seen(me)).locked], [0, 6], 'my two chemistry mistakes are in that paper');
  clock = 6 * HOUR; try { assert.deepEqual([(await seen(me)).vault, (await seen(me)).locked], [2, 4]); } finally { clock = 0; }
});

test('an exam that is cancelled frees its questions', async () => {
  await call(w.content.app, 'POST', `/api/v2/management/exams/${test30}/cancel`, lead, { reason: 'wrong paper' }); await w.pump();
  assert.equal((await seen(me)).locked, 2, 'only the ones in the daily exam');
});

test('the exams that were open before this release are known from the start', async () => {
  const { rows } = await w.lite.query<any>(`SELECT count(*)::int n FROM progress.question_locks WHERE exam_id = $1`, [daily]);
  await w.lite.exec(`DROP TABLE progress.question_locks; DROP TABLE progress.exam_ends;` + readFileSync(new URL('0037_question_locks.sql', migrations), 'utf8'));
  assert.deepEqual((await w.lite.query<any>(`SELECT count(*)::int n FROM progress.question_locks WHERE exam_id = $1`, [daily])).rows, rows);
});
