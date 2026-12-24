// Community parity: study circles (limit, members-only board, privacy-safe names, peers near your level), live
// challenges through a battle room PIN, human mentors (contact blocking/redaction, claim, reply, rate), deletion.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb } from '../packages/platform/src/db.ts';
import { memoryBus, relayOnce } from '../packages/platform/src/events.ts';
import { toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { createCommunity, weekStartDhaka, levelBand } from '../services/community/src/app.ts';
import { publicName } from '../packages/platform/src/names.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);
async function call(app: any, method: string, url: string, auth?: string, body?: unknown) {
  const r = await app.inject({ method, url, payload: body as any, headers: auth ? { authorization: `Bearer ${auth}` } : {} });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}
let lite: PGlite; const bus = memoryBus(); let community: any; let clock = Date.parse('2026-12-12T10:00:00Z');
const U = Array.from({ length: 4 }, () => randomUUID()); let tok: string[] = []; let mod: string, mentor: string, mentor2: string;
// events as other services would publish them
const publish = async (topic: string, payload: unknown) => { await lite.query(`INSERT INTO community.outbox (topic, aggregate_id, payload) VALUES ($1, $2, $3)`,
  [topic, randomUUID(), JSON.stringify(payload)]); await relayOnce(pgliteDb(lite, 'community'), bus); await bus.drain(); };
before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  community = createCommunity({ db: pgliteDb(lite, 'community'), bus, verify, now: () => new Date(clock) });
  tok = await Promise.all(U.map((u) => token(u)));
  [mod, mentor, mentor2] = await Promise.all([token(randomUUID(), 'support'), token(randomUUID(), 'question_setter'), token(randomUUID(), 'reviewer')]);
  const names = ['Nusrat Jahan', 'Rafi', 'Tanvir Ahmed Khan', ''];
  for (let i = 0; i < 4; i++) await publish('user.registered', { userId: U[i], displayName: names[i] || 'x' });
  await publish('battle.finished', { matchId: randomUUID(), finishedAt: new Date(clock).toISOString(), players: [
    { userId: U[0], placement: 1, score: 900, correct: 8, ratingAfter: 1200 }, { userId: U[1], placement: 2, score: 300, correct: 3, ratingAfter: 1100 },
    { userId: U[2], placement: 3, score: 0, correct: 0, ratingAfter: 1500 }] });
});

test('helpers: public names, Dhaka week starts Saturday, level bands', () => {
  assert.equal(publicName('Nusrat Jahan'), 'Nusrat J.'); assert.equal(publicName('  '), 'Learner'); assert.equal(publicName('Rafi'), 'Rafi');
  assert.equal(weekStartDhaka(new Date('2026-12-12T10:00:00Z')), '2026-12-12', 'a Saturday');
  assert.equal(weekStartDhaka(new Date('2026-12-11T19:00:00Z')), '2026-12-12', 'Fri 19:00 UTC is already Saturday in Dhaka');
  assert.equal(weekStartDhaka(new Date('2026-12-18T17:59:00Z')), '2026-12-12');
  assert.deepEqual([levelBand(1099), levelBand(1100), levelBand(1350)], ['foundation', 'core', 'advanced']);
});

let c1: string;
test('circles: staff create, learners join up to 3, members-only board with safe names and weekly points', async () => {
  assert.equal((await call(community.app, 'POST', '/api/v2/management/community/circles', tok[0], { slug: 'x-1', name: 'X', track: 'medical', levelBand: 'core' })).status, 403);
  const ids: string[] = [];
  for (const [i, band] of (['core', 'core', 'advanced', 'foundation'] as const).entries())
    ids.push((await call(community.app, 'POST', '/api/v2/management/community/circles', mod, { slug: `eng-${i}`, name: `Engineering ${i}`, track: 'engineering', levelBand: band })).body.id);
  c1 = ids[0];
  const list = await call(community.app, 'GET', '/api/v2/community/circles', tok[0]);
  assert.equal(list.body.myLevelBand, 'core'); assert.equal(list.body.circles.filter((c: any) => c.suggested).length, 2);
  for (const id of ids.slice(0, 3)) assert.equal((await call(community.app, 'POST', `/api/v2/community/circles/${id}/join`, tok[0])).status, 200);
  assert.equal((await call(community.app, 'POST', `/api/v2/community/circles/${ids[3]}/join`, tok[0])).body.error, 'circle_limit');
  assert.equal((await call(community.app, 'POST', `/api/v2/community/circles/${ids[0]}/join`, tok[0])).status, 200, 'rejoin is a no-op');
  for (const t of [tok[1], tok[2]]) await call(community.app, 'POST', `/api/v2/community/circles/${c1}/join`, t);
  assert.equal((await call(community.app, 'GET', `/api/v2/community/circles/${c1}`, tok[3])).body.error, 'not_a_member');
  await publish('attempt.graded', { attemptId: randomUUID(), examId: randomUUID(), userId: U[1], isRanked: true, score: 7, correct: 7, wrong: 1, skipped: 2,
    gradedAt: new Date(clock).toISOString(), durationMs: 1000, items: [] });
  await publish('practice.graded', { sessionId: randomUUID(), userId: U[1], mode: 'topic', correct: 2, wrong: 0, skipped: 0, gradedAt: new Date(clock).toISOString(), durationMs: 1, items: [] });
  const d = await call(community.app, 'GET', `/api/v2/community/circles/${c1}`, tok[0]);
  assert.deepEqual(d.body.board.map((b: any) => [b.name, b.points]), [['Rafi', 9], ['Nusrat J.', 0], ['Tanvir K.', 0]]);
  assert.ok(!JSON.stringify(d.body).includes('Jahan') && !JSON.stringify(d.body).includes('rating'), 'no full names, no raw rating');
  // peers within ±150 of 1200 and active in 14 days: Rafi (1100) yes, Tanvir (1500) no
  assert.deepEqual(d.body.peersNearYou.map((p: any) => p.name), ['Rafi']);
});

test('challenges: circle-mates only, PIN only while acceptable, expire after 85 s, one pending per pair', async () => {
  const ch = (to: number, pin = '123456') => call(community.app, 'POST', '/api/v2/community/challenges', tok[0], { circleId: c1, toUserId: U[to], roomPin: pin });
  assert.equal((await ch(3)).body.error, 'not_in_circle');
  assert.equal((await call(community.app, 'POST', '/api/v2/community/challenges', tok[0], { circleId: c1, toUserId: U[0], roomPin: '123456' })).body.error, 'self_challenge');
  const c = await ch(1); assert.equal(c.status, 201);
  assert.equal((await ch(1)).body.error, 'already_pending');
  const inbox = await call(community.app, 'GET', '/api/v2/community/challenges', tok[1]);
  assert.deepEqual([inbox.body.items[0].incoming, inbox.body.items[0].roomPin, inbox.body.items[0].from.name], [true, '123456', 'Nusrat J.']);
  assert.equal((await call(community.app, 'POST', `/api/v2/community/challenges/${c.body.id}/respond`, tok[2], { accept: true })).status, 410, 'not the invitee');
  assert.deepEqual((await call(community.app, 'POST', `/api/v2/community/challenges/${c.body.id}/respond`, tok[1], { accept: true })).body, { status: 'accepted', roomPin: '123456' });
  const late = await ch(2, '654321');
  clock += 86_000;
  assert.equal((await call(community.app, 'POST', `/api/v2/community/challenges/${late.body.id}/respond`, tok[2], { accept: true })).status, 410);
  const view = (await call(community.app, 'GET', '/api/v2/community/challenges', tok[2])).body.items[0];
  assert.deepEqual([view.status, view.roomPin], ['expired', null], 'expired PIN is hidden from the invitee');
});

let reqId: string;
test('mentors: contact details refused, limit of 3 open, claim, reply redacted, follow-up, rate after a reply', async () => {
  const ask = (subject: string, message: string) => call(community.app, 'POST', '/api/v2/mentor/requests', tok[1], { subject, message, hintsSeen: 2 });
  assert.equal((await ask('Help with torque', 'whatsapp me 01712345678 please')).status, 400);
  assert.equal((await ask('Help', 'mail me a@b.co thanks a lot')).status, 400);
  const r = await ask('Torque direction', 'Why is torque perpendicular to both r and F?'); assert.equal(r.status, 201); reqId = r.body.id;
  assert.equal((await call(community.app, 'POST', `/api/v2/mentor/requests/${reqId}/rate`, tok[1], { rating: 5 })).body.error, 'not_rateable', 'no reply yet');
  await ask('Second question', 'Another long enough question here'); await ask('Third question', 'Another long enough question here');
  assert.equal((await ask('Fourth question', 'Another long enough question here')).body.error, 'too_many_open');
  assert.equal((await call(community.app, 'GET', '/api/v2/management/mentor/requests', tok[0])).status, 403);
  const q = await call(community.app, 'GET', '/api/v2/management/mentor/requests?status=open', mentor);
  assert.equal(q.body.stats.open, 3); assert.ok(!JSON.stringify(q.body.items).includes(U[1]), 'mentors do not see the learner id');
  // the learner, given a mentor role, still can't handle their own question
  const self = await token(U[1], 'reviewer');
  for (const [step, payload] of [['claim', undefined], ['reply', { body: 'answering myself' }], ['close', undefined]] as const)
    assert.deepEqual([step, (await call(community.app, 'POST', `/api/v2/management/mentor/requests/${reqId}/${step}`, self, payload)).body.error], [step, 'own_request']);
  assert.equal((await call(community.app, 'POST', `/api/v2/management/mentor/requests/${reqId}/claim`, mentor)).body.status, 'claimed');
  assert.equal((await call(community.app, 'POST', `/api/v2/management/mentor/requests/${reqId}/claim`, mentor2)).status, 409);
  assert.equal((await call(community.app, 'POST', `/api/v2/management/mentor/requests/${reqId}/reply`, mentor2, { body: 'mine now' })).body.error, 'not_yours');
  await call(community.app, 'POST', `/api/v2/management/mentor/requests/${reqId}/reply`, mentor, { body: 'Cross product! Ping me at 01812345678 if stuck.' });
  const held = await call(community.app, 'GET', '/api/v2/management/mentor/requests?mine=true', mentor);
  assert.deepEqual([held.body.items.map((i: any) => [i.id, i.status, i.own]), held.body.stats.my_active], [[[reqId, 'answered', false]], 1], 'an answered session stays with its mentor');
  assert.ok((await call(community.app, 'GET', '/api/v2/management/mentor/requests?status=open', self)).body.items.every((i: any) => i.own), 'your own question is marked');
  const mine = await call(community.app, 'GET', `/api/v2/mentor/requests/${reqId}`, tok[1]);
  assert.equal(mine.body.status, 'answered');
  assert.equal(mine.body.messages.at(-1).body, 'Cross product! Ping me at [contact removed] if stuck.');
  assert.equal(mine.body.messages.at(-1).from, 'mentor'); assert.ok(!('author_id' in mine.body.messages.at(-1)));
  assert.equal((await call(community.app, 'GET', `/api/v2/mentor/requests/${reqId}`, tok[0])).status, 404, 'private');
  await call(community.app, 'POST', `/api/v2/mentor/requests/${reqId}/messages`, tok[1], { body: 'Thanks, and the right-hand rule?' });
  assert.equal((await call(community.app, 'GET', `/api/v2/mentor/requests/${reqId}`, tok[1])).body.status, 'claimed', 'follow-up goes back to the mentor');
  assert.deepEqual((await call(community.app, 'POST', `/api/v2/mentor/requests/${reqId}/rate`, tok[1], { rating: 5, comment: 'great, email x@y.com' })).body, { status: 'closed', rating: 5 });
  assert.equal((await lite.query<any>(`SELECT learner_comment FROM community.mentor_requests WHERE id = $1`, [reqId])).rows[0].learner_comment, 'great, email [contact removed]');
  assert.equal((await call(community.app, 'POST', `/api/v2/mentor/requests/${reqId}/messages`, tok[1], { body: 'one more' })).status, 404, 'closed');
  assert.deepEqual((await call(community.app, 'GET', '/api/v2/management/mentor/requests?mine=true', mentor)).body.items, [], 'a closed session leaves it');
  assert.equal((await call(community.app, 'GET', '/api/v2/management/mentor/requests?mine=true&status=closed', mentor)).body.items.length, 1);
  assert.equal((await call(community.app, 'GET', '/api/v2/management/mentor/requests', mentor)).body.stats.avg_rating, 5);
  assert.equal((await call(community.app, 'GET', '/api/v2/management/mentor/requests', mentor)).body.stats.my_replies, 1);
  assert.equal((await call(community.app, 'GET', '/api/v2/management/mentor/requests', mentor2)).body.stats.my_replies, 0, 'replies are counted per mentor');
  const stats = async (who: string) => (await call(community.app, 'GET', '/api/v2/management/mentor/requests', who)).body.stats;
  assert.deepEqual([(await stats(mentor)).my_rating, (await stats(mentor2)).my_rating], [5, null], 'a rating belongs to the mentor who earned it');
  const open = (await call(community.app, 'GET', '/api/v2/management/mentor/requests?status=open', mentor2)).body.items[0];
  await call(community.app, 'POST', `/api/v2/management/mentor/requests/${open.id}/claim`, mentor2);
  assert.deepEqual([(await stats(mentor)).my_claimed, (await stats(mentor2)).my_claimed], [0, 1]);
});

test('mentors: a question typed in Bangla is tagged Bangla whatever language the app is set to', async () => {
  const tag = async (body: object) => {
    const { id } = (await call(community.app, 'POST', '/api/v2/mentor/requests', tok[2], { subject: 'Torque direction', ...body })).body;
    return (await call(community.app, 'GET', `/api/v2/mentor/requests/${id}`, tok[2])).body.language;
  };
  assert.equal(await tag({ message: 'Torque এর দিক কীভাবে বের করব?', language: 'en' }), 'bn');
  assert.equal(await tag({ message: 'How do I find the direction?', myAttempt: 'আমি ডান হাতের নিয়ম চেষ্টা করেছি', language: 'en' }), 'bn');
  assert.equal(await tag({ message: 'How do I find the direction?', language: 'en' }), 'en');
});

test('account deletion removes community data', async () => {
  await publish('user.deleted', { userId: U[1] });
  for (const t of ['circle_members', 'weekly_points', 'learners']) assert.equal((await lite.query<any>(`SELECT count(*)::int n FROM community.${t} WHERE user_id = $1`, [U[1]])).rows[0].n, 0);
  assert.equal((await lite.query<any>(`SELECT count(*)::int n FROM community.mentor_requests WHERE learner_id = $1`, [U[1]])).rows[0].n, 0);
  assert.equal((await lite.query<any>(`SELECT count(*)::int n FROM community.challenges WHERE to_user_id = $1 OR from_user_id = $1`, [U[1]])).rows[0].n, 0);
});
