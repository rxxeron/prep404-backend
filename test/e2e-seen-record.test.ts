// One record of every question a learner was shown: seen in one mode, it is never taken for new in another.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb, type Db } from '../packages/platform/src/db.ts';
import { memoryKv } from '../packages/platform/src/kv.ts';
import { emit, memoryBus, relayOnce } from '../packages/platform/src/events.ts';
import { toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { createAssessment } from '../services/assessment/src/app.ts';
import { createProgress } from '../services/progress/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string) => new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('9h').sign(secret);
let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus(); let app: any; let clock = Date.now(); const ids: string[] = [];
const now = () => new Date(clock += 1000);
const call = async (method: string, url: string, tok: string, body?: unknown) => { const r = await app.inject({ method, url, payload: body, headers: { authorization: `Bearer ${tok}` } }); return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null }; };
const pump = async () => { for (let i = 0; i < 6; i++) { let n = 0; for (const s of ['battle', 'assessment', 'progress']) n += await relayOnce(dbs[s]!, bus); n += await bus.drain(); if (!n) return; } };
const counted = async (user: string) => (await lite.query<any>(`SELECT question_id FROM progress.first_answers WHERE user_id = $1`, [user])).rows.map((r) => r.question_id);
const shown = (user: string, q: string[], place: 'battle' | 'chat') => emit(dbs.battle!, 'questions.shown', randomUUID(), { userIds: [user], questionIds: q, place, at: now().toISOString() });
const start = (tok: string, size: number) => call('POST', '/api/v2/practice/sessions', tok, { mode: 'topic', topicId: 1, size });
const submit = (tok: string, s: any) => call('POST', `/api/v2/practice/sessions/${s.sessionId}/submit`, tok, { answers: s.items.map(() => 1), answerMs: s.items.map(() => 9000) });
before(async () => {
  lite = new PGlite({ extensions: { btree_gist } }); const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of ['battle', 'assessment', 'progress']) dbs[s] = pgliteDb(lite, s);
  app = createAssessment({ db: dbs.assessment!, kv: memoryKv(), bus, verify, now }).app; createProgress({ db: dbs.progress!, bus, verify, now });
  for (let i = 0; i < 12; i++) { const id = randomUUID(); ids.push(id);
    await lite.query(`INSERT INTO assessment.question_versions (question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, hints, is_current, trust, topic_sure) VALUES ($1, 1, 1, 'physics', 'medium', $2, '[{"pos":1,"body":"a"},{"pos":2,"body":"b"}]', 1, '{"Think"}', true, 1, true)`, [id, `Question ${i}`]); }
});

test('new questions come first in practice, whatever mode the others were seen in', async () => {
  const user = randomUUID(), tok = await token(user); await shown(user, ids.slice(0, 3), 'battle'); await shown(user, ids.slice(3, 5), 'chat'); await pump();
  await lite.query(`INSERT INTO assessment.question_families (question_id, family_id, topic_id) VALUES ($1, $2, 1), ($2, $2, 1)`, [ids[5], ids[0]]);       // 5 is a copy of 0
  const s = (await start(tok, 6)).body; assert.deepEqual(s.items.map((i: any) => i.questionId).sort(), ids.slice(6).sort()); assert.equal(s.seenBefore, 0);
  await submit(tok, s); await pump(); assert.equal((await counted(user)).length, 6);
  const again = (await start(tok, 6)).body; assert.equal(again.seenBefore, 6, 'nothing new is left, and the session says so');
  assert.equal(again.items.filter((i: any) => ids.slice(6).includes(i.questionId)).length, 1, 'the five seen longest ago come back first (two of the six are copies)');
  await submit(tok, again); await pump(); assert.equal((await counted(user)).length, 6, 'and they count for nothing');
});

test('help before the answer makes it count for nothing; help after it does not', async () => {
  const user = randomUUID(), tok = await token(user); const s = (await start(tok, 3)).body; const [a, b, c] = s.items;
  const answer = (i: any) => call('PUT', `/api/v2/practice/sessions/${s.sessionId}/items/${i.position}`, tok, { chosen: 1, ms: 9000 });
  await answer(a); await shown(user, [a.questionId], 'chat'); await shown(user, [b.questionId], 'chat'); await pump(); await answer(b); await answer(c);
  await submit(tok, s); await pump(); assert.deepEqual((await counted(user)).sort(), [a.questionId, c.questionId].sort());
});

test('a deleted learner leaves no record of duels and chats', async () => {
  const user = randomUUID(); await shown(user, ids.slice(0, 2), 'battle'); await pump(); await emit(dbs.battle!, 'user.deleted', user, { userId: user }); await pump();
  assert.equal((await lite.query<any>(`SELECT count(*)::int n FROM assessment.shown_elsewhere WHERE user_id = $1`, [user])).rows[0].n, 0);
});
