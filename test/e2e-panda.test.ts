// The panda's events and gifts: the server counts the study of the event's days, gives the prize once, and never takes it back.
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
import { Topics } from '../packages/platform/src/contracts.ts';
import { createProgress } from '../services/progress/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, role?: string) => new SignJWT({ app_metadata: role ? { prep404_staff_role: role } : {} }).setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);
let clock = 0; const dhaka = (day: string, hhmm = '18:00') => { clock = Date.parse(`${day}T${hhmm}:00+06:00`); };
let lite: PGlite; let svc: any; let admin: string; const sql = (q: string, p: unknown[] = []) => lite.query<any>(q, p);
async function call(method: string, url: string, auth?: string, body?: unknown) {
  const r = await svc.app.inject({ method, url, payload: body as any, headers: auth ? { authorization: `Bearer ${auth}` } : {} });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}
before(async () => {
  lite = new PGlite({ extensions: { btree_gist } }); const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  svc = createProgress({ db: pgliteDb(lite, 'progress'), bus: memoryBus(), verify, now: () => new Date(clock) }); admin = await token(randomUUID(), 'admin');
});
const newLearner = async () => { const id = randomUUID(); await sql(`INSERT INTO progress.learner_stats (user_id) VALUES ($1)`, [id]); return { id, tok: await token(id) }; };
const send = (topic: string, userId: string, payload: object) => svc.onEvent({ eventId: randomUUID(), topic, aggregateId: userId, payload, occurredAt: new Date(clock).toISOString() });
/** A finished practice session at the clock's time. */
const practise = (userId: string, answered: number, minutes = 1) => send(Topics.practiceGraded, userId, { sessionId: randomUUID(), userId, mode: 'mixed', correct: 0, wrong: answered, skipped: 0,
  gradedAt: new Date(clock).toISOString(), durationMs: minutes * 60_000, items: [] });
const panda = async (tok: string) => (await call('GET', '/api/v2/me/panda', tok)).body;
const event = async (tok: string, id: string) => (await panda(tok)).events.find((e: any) => e.id === id);
const things = async (tok: string) => (await panda(tok)).owned.map((o: any) => o.id);

test('the look follows the learner, the last one saved counts, and it goes with the account', async () => {
  dhaka('2026-12-13'); const a = await newLearner(), b = await newLearner(); const url = '/api/v2/me/panda/look';
  assert.equal((await panda(a.tok)).look, null);
  const look = { items: { head: 'cap_graduate', face: 'glasses_round' }, room: 'room_night' };
  assert.deepEqual((await call('PUT', url, a.tok, look)).body, { look }); assert.deepEqual((await panda(a.tok)).look, look); assert.equal((await panda(b.tok)).look, null);
  const plain = { items: {}, room: 'room_study' }; await call('PUT', url, a.tok, plain); assert.deepEqual((await panda(a.tok)).look, plain);
  for (const bad of [{}, { items: {} }, { ...look, items: { head: 'Bad Id' } }, { ...look, items: { 'he ad': 'x1' } }, { ...look, room: '' }, { ...look, extra: 1 },
    { ...look, items: Object.fromEntries([...'abcdefghijk'].map((c) => [c + c, 'thing'])) }]) assert.equal((await call('PUT', url, a.tok, bad)).status, 400, JSON.stringify(bad));
  assert.equal((await call('PUT', url, undefined, look)).status, 401);
  await send(Topics.userDeleted, a.id, { userId: a.id });
  assert.equal((await sql(`SELECT count(*)::int n FROM progress.panda_looks WHERE user_id = $1`, [a.id])).rows[0].n, 0); assert.equal((await call('PUT', url, a.tok, look)).status, 410);
});

test('an event counts the questions of its own days and gives its prize once', async () => {
  const { id, tok } = await newLearner();
  dhaka('2026-12-13', '23:59'); await practise(id, 50);
  assert.deepEqual((await panda(tok)).events, [], 'nothing runs yet');
  dhaka('2026-12-14', '00:01'); await practise(id, 70);
  const e = await event(tok, 'victory_2026');
  assert.deepEqual(e, { id: 'victory_2026', name: { en: 'Victory Day', bn: 'বিজয় দিবস' }, startsOn: '2026-12-14', endsOn: '2026-12-31', prize: 'band_victory',
    tasks: [{ count: 'questions', goal: 71, done: 70 }], done: false });
  assert.deepEqual(await things(tok), []);
  await practise(id, 5);
  const p = await panda(tok);
  assert.deepEqual([p.events[0].tasks[0].done, p.events[0].done], [71, true]);
  assert.deepEqual(p.owned.map(({ at, ...o }: any) => o), [{ id: 'band_victory', from: 'event', eventId: 'victory_2026' }]);
  await Promise.all([panda(tok), panda(tok)]); assert.equal((await things(tok)).length, 1);
  assert.equal((await call('GET', '/api/v2/me/panda')).status, 401);
  assert.deepEqual((await panda((await newLearner()).tok)).owned, [], 'somebody else has nothing');
});

test('goal days: every task is needed, and a higher goal later takes no day away', async () => {
  const { id, tok } = await newLearner(); const days = ['2026-12-20', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24'];
  for (const d of days) { dhaka(d); await practise(id, 10, 20); }
  const goalDays = async () => (await event(tok, 'new_year_2027')).tasks.find((t: any) => t.count === 'goalDays').done;
  assert.equal(await goalDays(), 5, '20 minutes is the goal of somebody who set none');
  assert.equal((await event(tok, 'new_year_2027')).done, false, '50 of 100 questions');
  assert.equal((await call('PUT', '/api/v2/me/goal', tok, { dailyMinutes: 60, reminderAt: null })).status, 200);
  assert.equal(await goalDays(), 5);
  dhaka('2026-12-25'); await practise(id, 50, 30);
  const now = await panda(tok);
  assert.ok(now.owned.some((o: any) => o.id === 'hat_party')); assert.ok(now.owned.some((o: any) => o.id === 'band_victory'), '100 questions also meet Victory Day');

  const b = await newLearner(); await call('PUT', '/api/v2/me/goal', b.tok, { dailyMinutes: 60, reminderAt: null });
  await practise(b.id, 1, 30); const met = async () => (await event(b.tok, 'new_year_2027')).tasks[0].done;
  assert.equal(await met(), 0); await call('PUT', '/api/v2/me/goal', b.tok, { dailyMinutes: 30, reminderAt: null });
  assert.equal(await met(), 1, 'a lower goal counts for today, as on the Today screen');
});

test('reviews count once per card that was due', async () => {
  dhaka('2027-04-15'); const { id, tok } = await newLearner(); const q = randomUUID();
  await sql(`INSERT INTO progress.fsrs_cards VALUES ($1, $2, 1, 5, 1, 0, $3, $3, 1, 'practice', $3)`, [id, q, new Date(clock - 86_400_000)]);
  for (let i = 0; i < 2; i++) assert.equal((await call('POST', `/api/v2/me/review/${q}`, tok, { rating: 'good' })).status, 200);
  assert.deepEqual((await event(tok, 'boishakh_2027')).tasks.find((t: any) => t.count === 'reviews'), { count: 'reviews', goal: 20, done: 1 });
});

test('a finished event still gives its prize to somebody who comes back later', async () => {
  const { id, tok } = await newLearner(); dhaka('2026-12-31'); await practise(id, 80);
  dhaka('2027-01-20'); const p = await panda(tok);
  assert.deepEqual(p.events, [], 'it is over'); assert.deepEqual(p.owned.map((o: any) => o.id), ['band_victory']);
});

test('staff make, change and stop events; a prize that was won stays', async () => {
  dhaka('2027-02-01'); const { id, tok } = await newLearner(); const url = '/api/v2/management/panda/events/language_2027';
  const good = { nameEn: 'Language week', nameBn: 'ভাষা সপ্তাহ', startsOn: '2027-02-01', endsOn: '2027-02-21', tasks: [{ count: 'questions', goal: 21 }], prize: 'badge_language' };
  assert.equal((await call('PUT', url, tok, good)).status, 403);
  assert.equal((await call('PUT', url, admin, good)).status, 200);
  await practise(id, 21); assert.ok((await things(tok)).includes('badge_language'));
  assert.equal((await call('PUT', url, admin, { ...good, tasks: [{ count: 'questions', goal: 500 }] })).status, 200);
  assert.equal((await event(tok, 'language_2027')).done, true);
  await call('PUT', url, admin, { ...good, active: false });
  assert.equal(await event(tok, 'language_2027'), undefined); assert.ok((await things(tok)).includes('badge_language'));
  const listed = (await call('GET', '/api/v2/management/panda/events', admin)).body.events.find((e: any) => e.id === 'language_2027');
  assert.deepEqual([listed.active, listed.winners], [false, 1]);
  for (const bad of [{ endsOn: '2027-01-31' }, { startsOn: '2027-02-30' }, { endsOn: '2027-12-31' }, { tasks: [] }, { tasks: [{ count: 'xp', goal: 5 }] }, { tasks: [{ count: 'goalDays', goal: 22 }] },
    { tasks: [{ count: 'questions', goal: 5 }, { count: 'questions', goal: 6 }] }, { prize: 'Bad Id' }]) assert.equal((await call('PUT', url, admin, { ...good, ...bad })).status, 400, JSON.stringify(bad));
  const { rows } = await sql(`SELECT count(*)::int n FROM progress.outbox WHERE payload::text LIKE '%panda.event_save%'`); assert.equal(rows[0].n, 3, 'each change is audited');
});

test('a gift reaches the chosen learners once, with a note; deleting the account removes it', async () => {
  dhaka('2027-02-10'); const a = await newLearner(), b = await newLearner(); const url = '/api/v2/management/panda/gifts';
  assert.equal((await call('POST', url, a.tok, { thingId: 'hat_party', audience: 'all' })).status, 403);
  assert.equal((await call('POST', url, admin, { thingId: 'hat_party', audience: 'users' })).status, 400);
  const give = () => call('POST', url, admin, { thingId: 'hat_party', audience: 'users', userIds: [a.id, a.id, randomUUID()] });
  assert.deepEqual((await give()).body, { thingId: 'hat_party', recipients: 1 }); assert.equal((await give()).body.recipients, 0);
  assert.deepEqual(await things(a.tok), ['hat_party']); assert.deepEqual(await things(b.tok), []);
  assert.equal((await call('GET', '/api/v2/me/notifications', a.tok)).body.items.filter((n: any) => n.kind === 'panda_gift').length, 1);
  await send(Topics.userDeleted, a.id, { userId: a.id });
  assert.equal((await sql(`SELECT count(*)::int n FROM progress.panda_things WHERE user_id = $1`, [a.id])).rows[0].n, 0);
  assert.ok((await call('POST', url, admin, { thingId: 'balloon_gold', audience: 'all' })).body.recipients >= 1);
  assert.equal((await sql(`SELECT count(*)::int n FROM progress.panda_things WHERE user_id = $1`, [a.id])).rows[0].n, 0, 'never for a deleted account');
});
