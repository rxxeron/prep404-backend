// Battle parity: blueprint formats (v1 university programs), format-only matchmaking, bank-fed pool that never
// serves an open exam's questions, report moderation, named overall + exam leaderboards.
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
import { createBattle } from '../services/battle/src/app.ts';
import { createIdentity } from '../services/identity/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);

let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus();
let content: any, assessment: any, battle: any, identity: any;
const SVC = ['content', 'assessment', 'battle', 'identity'];
async function pump() { for (let i = 0; i < 6; i++) { let n = 0; for (const s of SVC) n += await relayOnce(dbs[s], bus); n += await bus.drain(); if (!n) return; } }
async function call(app: any, method: string, url: string, auth?: string, body?: unknown) {
  const r = await app.inject({ method, url, payload: body as any, headers: auth ? { authorization: `Bearer ${auth}` } : {} });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}
const mcq = (stem: string, topicId: number) => ({ stem, topicId, explanation: 'x', options: [1, 2, 3, 4].map((o) => ({ body: `${stem}/${o}`, isCorrect: o === 2 })) });
const noTimers = () => () => {};

const A = randomUUID(), B = randomUUID(), C = randomUUID();
let lead: string, admin: string, aTok: string, bTok: string, cTok: string;
const reserved: string[] = [];
before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of SVC) dbs[s] = pgliteDb(lite, s);
  content = createContent({ db: dbs.content, verify });
  assessment = createAssessment({ db: dbs.assessment, kv: memoryKv(), bus, verify });
  battle = createBattle({ db: dbs.battle, bus, verify, schedule: noTimers });
  identity = createIdentity({ db: dbs.identity, verify });
  [lead, admin, aTok, bTok, cTok] = await Promise.all([token(randomUUID(), 'content_lead'), token(randomUUID(), 'admin'), token(A), token(B), token(C)]);
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('physics', 'Physics'), ('chemistry', 'Chemistry'), ('biology', 'Biology');
    INSERT INTO content.chapters (subject_id, code, name) VALUES (1, 'p', 'P'), (2, 'c', 'C'), (3, 'b', 'B');
    INSERT INTO content.topics (chapter_id, code, name) VALUES (1, 'p1', 'P1'), (2, 'c1', 'C1'), (3, 'b1', 'B1');
    INSERT INTO content.exam_categories VALUES ('daily_live', 'Daily Live', 'home_hero', true, 1, 0);
    INSERT INTO content.institutions (code, name, kind) VALUES ('DU', 'University of Dhaka', 'public_university');
    INSERT INTO content.admission_units (institution_id, code, name) SELECT id, 'KA', 'KA unit' FROM content.institutions WHERE code = 'DU';`);
  const ids: string[] = [];
  for (const [subj, topic, n] of [['PHY', 1, 10], ['CHE', 2, 10], ['BIO', 3, 4]] as const)
    for (let i = 0; i < n; i++) ids.push((await call(content.app, 'POST', '/api/v2/management/questions', lead, mcq(`${subj}-${i}`, topic))).body.id);
  for (const id of ids) await call(content.app, 'POST', `/api/v2/management/questions/${id}/review`, await token(randomUUID(), 'content_lead'), { decision: 'approve', version: 1 });
  reserved.push(...ids.slice(0, 3));                                          // PHY-0..2 go into a live exam
  const ex = await call(content.app, 'POST', '/api/v2/management/exams', lead, { slug: 'live-now', title: 'Live', categorySlug: 'daily_live',
    opensAt: new Date(Date.now() - 60_000).toISOString(), closesAt: new Date(Date.now() + 3_600_000).toISOString(), durationSec: 600, questionIds: reserved });
  await call(content.app, 'POST', `/api/v2/management/exams/${ex.body.id}/publish`, lead);
  await pump();
});

test('approved bank questions reach battle with their subject; open-exam questions are never picked', async () => {
  const { rows } = await lite.query<any>(`SELECT subject_code, count(*)::int n FROM battle.question_versions WHERE is_current GROUP BY 1 ORDER BY 1`);
  assert.deepEqual(rows, [{ subject_code: 'biology', n: 4 }, { subject_code: 'chemistry', n: 10 }, { subject_code: 'physics', n: 10 }]);
  for (let i = 0; i < 5; i++) {
    const qs = await battle.pickQuestions(10, null);
    assert.equal(qs.length, 10); assert.ok(!qs.some((q: any) => reserved.includes(q.questionId)), 'reserved question leaked into battle');
  }
});

test('blueprints: staff-only, validated, become battle formats grouped by institution', async () => {
  const bp = { name: 'DU KA unit', institutionCode: 'DU', unitCode: 'KA', sections: [{ subjectCode: 'physics', count: 30 }, { subjectCode: 'chemistry', count: 20 }] };
  assert.equal((await call(content.app, 'PUT', '/api/v2/management/blueprints/du-ka', aTok, bp)).status, 403);
  assert.equal((await call(content.app, 'PUT', '/api/v2/management/blueprints/du-ka', lead, { ...bp, sections: [{ subjectCode: 'alchemy', count: 3 }] })).body.error, 'unknown_subject');
  assert.equal((await call(content.app, 'PUT', '/api/v2/management/blueprints/Bad Code', lead, bp)).status, 400);
  assert.equal((await call(content.app, 'PUT', '/api/v2/management/blueprints/du-ka', lead, bp)).body.version, 1);
  assert.equal((await call(content.app, 'PUT', '/api/v2/management/blueprints/du-ka', lead, { ...bp, name: 'DU KA (science)' })).body.version, 2);
  await call(content.app, 'PUT', '/api/v2/management/blueprints/med', lead, { name: 'Medical', sections: [{ subjectCode: 'biology', count: 1 }] });
  await pump();
  const list = await call(content.app, 'GET', '/api/v2/management/blueprints', lead);
  assert.deepEqual(list.body.items.find((b: any) => b.code === 'du-ka').approved_by_subject, { physics: 10, chemistry: 10 });
  // a subject without one approved question is counted as 0, not left out
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('empty_subject', 'Empty'); INSERT INTO content.blueprints (code, name, updated_by) VALUES ('empty-bp', 'Empty', '00000000-0000-4000-8000-000000000001');
    INSERT INTO content.blueprint_sections SELECT 'empty-bp', 1, id, 5 FROM content.subjects WHERE code = 'empty_subject'`);
  const withEmpty = await call(content.app, 'GET', '/api/v2/management/blueprints', lead);
  assert.deepEqual(withEmpty.body.items.find((b: any) => b.code === 'empty-bp').approved_by_subject, { 'empty_subject': 0 });
  await lite.exec(`DELETE FROM content.blueprints WHERE code = 'empty-bp'; DELETE FROM content.subjects WHERE code = 'empty_subject'`);
  const f = await call(battle.app, 'GET', '/api/v2/battle/formats');
  assert.deepEqual(f.body.institutions.map((i: any) => i.institutionCode), ['DU', 'GENERAL']);
  assert.equal(f.body.institutions[0].formats[0].name, 'DU KA (science)', 'latest version wins');
});

test('format rounds follow the blueprint mix and top up from its other subjects when one runs short', async () => {
  const qs = await battle.pickQuestions(10, 'du-ka');
  const by = (p: string) => qs.filter((q: any) => q.stem.startsWith(p)).length;
  assert.deepEqual([qs.length, by('PHY'), by('CHE'), by('BIO')], [10, 6, 4, 0], '30:20 → 6:4, never another subject');
  const med = await battle.pickQuestions(10, 'med');
  assert.equal(med.length, 4, 'only 4 biology questions exist, so the match cannot start');
  assert.deepEqual(await battle.pickQuestions(10, 'nope'), []);
});

test('queue only matches players who picked the same format', async () => {
  const inbox: Record<string, any[]> = { [A]: [], [B]: [], [C]: [] };
  const send = (u: string) => (m: any) => inbox[u].push(m);
  await battle.handle(A, send(A), { type: 'QUEUE', format: 'du-ka' });
  await battle.handle(B, send(B), { type: 'QUEUE' });
  assert.deepEqual([inbox[A].at(-1).type, inbox[B].at(-1).type], ['QUEUED', 'QUEUED'], 'different formats: no match');
  await battle.handle(C, send(C), { type: 'QUEUE', format: 'ghost' });
  assert.equal(inbox[C].at(-1).code, 'unknown_format');
  await battle.handle(C, send(C), { type: 'QUEUE', format: 'du-ka' });
  const found = inbox[C].find((m) => m.type === 'MATCH_FOUND');
  assert.ok(found); assert.equal(found.format, 'du-ka'); assert.deepEqual(found.players.sort(), [A, C].sort());
  const r0 = inbox[A].find((m) => m.type === 'ROUND_START');
  assert.ok(/^(PHY|CHE)-/.test(r0.question.stem) && !JSON.stringify(r0).includes('correct'));
  battle.engine.leave(B);
});

test('report moderation: support/admin only, contact details refused, closed reports stay closed', async () => {
  const mid = randomUUID();
  await lite.exec(`INSERT INTO battle.matches (id, mode, rounds, started_at, finished_at, outcome, format_code)
      VALUES ('${mid}', 'queue', 10, now(), now(), 'completed', 'du-ka');
    INSERT INTO battle.match_players VALUES ('${mid}', '${A}', 1, 900, 1000, 1016), ('${mid}', '${B}', 2, 100, 1000, 984);`);
  assert.equal((await call(battle.app, 'POST', '/api/v2/battle/reports', bTok, { matchId: mid, reportedId: A, reason: 'cheating' })).status, 201);
  assert.equal((await call(battle.app, 'GET', '/api/v2/management/battle-reports', aTok)).status, 403);
  const q = await call(battle.app, 'GET', '/api/v2/management/battle-reports', admin);
  assert.equal(q.body.items.length, 1); const r = q.body.items[0];
  assert.deepEqual([r.reported_id, r.format_code, r.reports_against_player], [A, 'du-ka', 1]);
  assert.equal((await call(battle.app, 'POST', `/api/v2/management/battle-reports/${r.id}/review`, admin, { status: 'resolved', note: 'call me 01712345678' })).status, 400);
  assert.equal((await call(battle.app, 'POST', `/api/v2/management/battle-reports/${r.id}/review`, admin, { status: 'in_review', note: 'checking answer times' })).body.status, 'in_review');
  assert.equal((await call(battle.app, 'POST', `/api/v2/management/battle-reports/${r.id}/review`, admin, { status: 'resolved', note: 'answer times were normal' })).body.status, 'resolved');
  assert.equal((await call(battle.app, 'POST', `/api/v2/management/battle-reports/${r.id}/review`, admin, { status: 'dismissed', note: 'again' })).status, 409);
  assert.equal((await call(battle.app, 'GET', '/api/v2/management/battle-reports', admin)).body.items.length, 0, 'open queue is empty');
  assert.equal((await call(battle.app, 'GET', '/api/v2/management/battle-reports?status=all', admin)).body.items[0].review_note, 'answer times were normal');
});

test('overall leaderboard: v1 prep rating, ranked exams only, names from identity, deleted learners anonymised', async () => {
  await call(identity.app, 'PUT', '/api/v2/me/profile', aTok, { displayName: 'Ayesha', locale: 'bn' });
  await call(identity.app, 'PUT', '/api/v2/me/profile', bTok, { displayName: 'Bilal', locale: 'en' });
  await pump();
  await call(identity.app, 'PUT', '/api/v2/me/profile', bTok, { displayName: 'Bilal R.', locale: 'en' });
  await pump();
  const ex1 = randomUUID(), ex2 = randomUUID(), ex3 = randomUUID(), E = randomUUID();
  const att = (u: string, ex: string, score: number, ranked = true) => `('${randomUUID()}', '${ex}', 1, '${u}', 'graded', ${ranked}, now(), now(), now(), now(), 8, 2, 0, ${score})`;
  await lite.exec(`INSERT INTO assessment.attempts (id, exam_id, exam_version, user_id, status, is_ranked, started_at, deadline_at, submitted_at, graded_at,
    correct_count, wrong_count, skipped_count, score) VALUES ${[att(A, ex1, 70), att(A, ex2, 80), att(B, ex1, 95), att(C, ex1, 100, false),
    att(C, ex3, 0), att(C, ex2, 0), att(E, ex3, 1.5)].join(',')}`);
  const lb = await call(assessment.app, 'GET', '/api/v2/leaderboard/overall', aTok);
  // A: 150*1.5 + 75*5 + 2*20 = 640; B: 95*1.5 + 95*5 + 20 = 637.5 → 638; C is unranked
  assert.deepEqual(lb.body.entries.slice(0, 2).map((e: any) => [e.name, e.prepRating, e.exams]), [['Ayesha', 640, 2], ['Bilal R.', 638, 1]]);
  // Second QA pass, 21 Dec: two score-0 tests (rating 40) ranked above a real score of 1.5 (rating 30). Score ranks first.
  assert.deepEqual(lb.body.entries.slice(2).map((e: any) => [e.userId, e.totalScore, e.prepRating]), [[E, 1.5, 30], [C, 0, 40]]);
  assert.equal(lb.body.entries[0].accuracyPct, 80);
  await call(identity.app, 'DELETE', '/api/v2/me', bTok); await pump();
  const exLb = await call(assessment.app, 'GET', `/api/v2/exams/${ex1}/leaderboard`, aTok);
  assert.deepEqual(exLb.body.entries.map((e: any) => e.name), ['Deleted learner', 'Ayesha'], 'results stay, name goes');
});
