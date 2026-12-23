// Daily goal, reminder and the Today screen (Figma R02 goal, R03 Today, A05 reminder): one call gives the goal so far,
// the streak, reviews due and one next step; reminders arrive once, on time, only while the goal is unmet.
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
const token = (sub: string) => new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);
async function call(app: any, method: string, url: string, auth?: string, body?: unknown) {
  const r = await app.inject({ method, url, payload: body as any, headers: auth ? { authorization: `Bearer ${auth}` } : {} });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}

// 2026-12-12 18:00 in Dhaka = 12:00 UTC
let clock = Date.parse('2026-12-12T12:00:00Z');
const dhaka = (hhmm: string, day = '2026-12-12') => { clock = Date.parse(`${day}T${hhmm}:00+06:00`); };
let lite: PGlite; let svc: any; const sql = (q: string, p: unknown[] = []) => lite.query<any>(q, p);
before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  svc = createProgress({ db: pgliteDb(lite, 'progress'), bus: memoryBus(), verify, now: () => new Date(clock) });
});
const newLearner = async () => { const id = randomUUID(); return { id, tok: await token(id) }; };

test('goal: 20 minutes by default, saved and validated; the reminder is optional', async () => {
  const { tok } = await newLearner();
  assert.deepEqual((await call(svc.app, 'GET', '/api/v2/me/goal', tok)).body.goal, { dailyMinutes: 20, reminderAt: null, isSet: false });
  const put = await call(svc.app, 'PUT', '/api/v2/me/goal', tok, { dailyMinutes: 30, reminderAt: '19:30' });
  assert.deepEqual(put.body.goal, { dailyMinutes: 30, reminderAt: '19:30', isSet: true });
  for (const bad of [{ dailyMinutes: 2, reminderAt: null }, { dailyMinutes: 30, reminderAt: '25:00' }, { dailyMinutes: 30, reminderAt: '7pm' }])
    assert.equal((await call(svc.app, 'PUT', '/api/v2/me/goal', tok, bad)).status, 400);
  assert.equal((await call(svc.app, 'PUT', '/api/v2/me/goal', tok, { dailyMinutes: 15, reminderAt: null })).body.goal.reminderAt, null);
});

test('today: goal so far, live streak, reviews due and a next step from the last mistakes', async () => {
  dhaka('18:00'); const { id, tok } = await newLearner();
  const empty = (await call(svc.app, 'GET', '/api/v2/me/today', tok)).body;
  assert.equal(empty.day, '2026-12-12');
  assert.deepEqual(empty.goal, { dailyMinutes: 20, reminderAt: null, isSet: false, doneMinutes: 0, met: false });
  assert.deepEqual(empty.streak, { current: 0, activeToday: false });
  assert.equal(empty.nextStep.mode, 'mixed', 'a new learner gets a mixed starter session');

  await sql(`INSERT INTO progress.daily_activity (user_id, day, questions, correct, seconds) VALUES ($1, '2026-12-12', 14, 10, 735)`, [id]);
  await sql(`INSERT INTO progress.learner_stats (user_id, current_streak, longest_streak, last_active_day) VALUES ($1, 12, 12, '2026-12-12')`, [id]);
  for (let i = 0; i < 8; i++) await sql(`INSERT INTO progress.fsrs_cards VALUES ($1, gen_random_uuid(), 1, 5, 1, 0, now(), $2, 1, 'attempt', now())`, [id, new Date(clock - 60_000)]);
  await sql(`INSERT INTO progress.fsrs_cards VALUES ($1, gen_random_uuid(), 1, 5, 1, 0, now(), $2, 1, 'attempt', now())`, [id, new Date(clock + 86_400_000)]);
  await sql(`INSERT INTO progress.topic_mastery (user_id, topic_id, seen, correct, ewma) VALUES ($1, 7, 10, 3, 0.3)`, [id]);
  for (let i = 0; i < 4; i++) await sql(`INSERT INTO progress.mistake_vault (user_id, question_id, version, topic_id, kind) VALUES ($1, gen_random_uuid(), 1, 42, 'wrong')`, [id]);

  const t = (await call(svc.app, 'GET', '/api/v2/me/today', tok)).body;
  assert.deepEqual([t.goal.doneMinutes, t.goal.met], [12, false], '735 s = 12 of 20 min');
  assert.deepEqual(t.streak, { current: 12, activeToday: true });
  assert.deepEqual(t.review, { due: 8, minutes: 4 }, 'only cards already due; about 4 min');
  assert.deepEqual([t.nextStep.mode, t.nextStep.topicId, t.nextStep.questions, t.nextStep.reason], ['vault', 42, 4, 'last_mistakes']);

  await sql(`UPDATE progress.mistake_vault SET resolved_at = now() WHERE user_id = $1`, [id]);
  const w = (await call(svc.app, 'GET', '/api/v2/me/today', tok)).body;
  assert.deepEqual([w.nextStep.mode, w.nextStep.topicId], ['topic', 7], 'no open mistakes: the weakest topic');

  dhaka('09:00', '2026-12-14');
  assert.equal((await call(svc.app, 'GET', '/api/v2/me/today', tok)).body.streak.current, 0, 'a day missed: the streak shows as broken');
});

test('notification switches: all on at first, saved with the account, one at a time; a switched-off reminder is not sent', async () => {
  dhaka('18:00', '2026-12-20'); const a = await newLearner(); const url = '/api/v2/me/notification-settings';
  const on = { practiceReminders: true, streakAlerts: true, circularAlerts: true, examScheduleAlerts: true, contentUpdates: true, weeklySummary: true };
  assert.deepEqual((await call(svc.app, 'GET', url, a.tok)).body.settings, { ...on, isSet: false });
  await call(svc.app, 'PUT', url, a.tok, { weeklySummary: false });
  assert.deepEqual((await call(svc.app, 'PUT', url, a.tok, { practiceReminders: false })).body.settings, { ...on, weeklySummary: false, practiceReminders: false, isSet: true });
  assert.deepEqual((await call(svc.app, 'GET', url, a.tok)).body.settings, { ...on, weeklySummary: false, practiceReminders: false, isSet: true });
  for (const bad of [{}, { weeklySummary: 'no' }, { unknown: true }]) assert.equal((await call(svc.app, 'PUT', url, a.tok, bad)).status, 400);
  assert.equal((await call(svc.app, 'GET', url)).status, 401);

  await call(svc.app, 'PUT', '/api/v2/me/goal', a.tok, { dailyMinutes: 20, reminderAt: '19:30' });
  const sent = async () => (await sql(`SELECT count(*)::int n FROM progress.notifications WHERE user_id = $1 AND kind = 'goal_reminder'`, [a.id])).rows[0].n;
  dhaka('19:31', '2026-12-20'); await svc.sendReminders(); assert.equal(await sent(), 0, 'switched off');
  await call(svc.app, 'PUT', url, a.tok, { practiceReminders: true });
  await svc.sendReminders(); assert.equal(await sent(), 1, 'switched on again');
  await svc.onEvent({ eventId: randomUUID(), topic: Topics.userDeleted, aggregateId: a.id, payload: { userId: a.id }, occurredAt: new Date().toISOString() });
  assert.equal((await sql(`SELECT count(*)::int n FROM progress.notification_settings WHERE user_id = $1`, [a.id])).rows[0].n, 0, 'removed with the account');
  assert.equal((await call(svc.app, 'PUT', url, a.tok, { weeklySummary: true })).status, 410);
});

test('reminders: on time, once a day, not when the goal is met, never more than an hour late', async () => {
  const a = await newLearner(), met = await newLearner(), late = await newLearner(), night = await newLearner();
  for (const [l, at] of [[a, '19:30'], [met, '19:30'], [late, '17:00'], [night, '23:50']] as const)
    await call(svc.app, 'PUT', '/api/v2/me/goal', l.tok, { dailyMinutes: 20, reminderAt: at });
  await sql(`INSERT INTO progress.daily_activity (user_id, day, seconds) VALUES ($1, '2026-12-12', 1500)`, [met.id]);
  const reminded = async (id: string) => (await sql(`SELECT count(*)::int n FROM progress.notifications WHERE user_id = $1 AND kind = 'goal_reminder'`, [id])).rows[0].n;

  dhaka('19:29'); await svc.sendReminders();
  assert.equal(await reminded(a.id), 0, 'not before the time');
  dhaka('19:31'); await svc.sendReminders(); await svc.sendReminders();
  assert.equal(await reminded(a.id), 1, 'once, however many ticks');
  assert.equal(await reminded(met.id), 0, 'goal already met');
  assert.equal(await reminded(late.id), 0, '17:00 is more than an hour ago');
  dhaka('23:55'); await svc.sendReminders();
  assert.equal(await reminded(night.id), 1);
  dhaka('00:10', '2026-12-13'); await svc.sendReminders();
  assert.equal(await reminded(night.id), 1, 'yesterday\'s late-night reminder is not sent again after midnight');
  dhaka('19:30', '2026-12-13'); await svc.sendReminders();
  assert.equal(await reminded(a.id), 2, 'and again the next day');
  const n = (await call(svc.app, 'GET', '/api/v2/me/notifications', a.tok)).body;
  assert.ok(JSON.stringify(n).includes('goal_reminder'), 'it shows in the in-app inbox');
});

test('a deleted account loses its goal and cannot save a new one', async () => {
  const { id, tok } = await newLearner();
  await call(svc.app, 'PUT', '/api/v2/me/goal', tok, { dailyMinutes: 40, reminderAt: '07:00' });
  await svc.onEvent({ eventId: randomUUID(), topic: Topics.userDeleted, aggregateId: id, payload: { userId: id }, occurredAt: new Date().toISOString() });
  assert.equal((await sql(`SELECT count(*)::int n FROM progress.learner_goals WHERE user_id = $1`, [id])).rows[0].n, 0);
  assert.equal((await call(svc.app, 'PUT', '/api/v2/me/goal', tok, { dailyMinutes: 40, reminderAt: null })).status, 410);
});

test('study days: a year of the learner\'s own days, newest first, for the streak calendar', async () => {
  dhaka('18:00'); const { id, tok } = await newLearner(); const other = await newLearner();
  assert.deepEqual((await call(svc.app, 'GET', '/api/v2/me/progress/days', tok)).body, { days: [] });
  for (const [day, q] of [['2026-12-12', 5], ['2026-12-11', 3], ['2026-10-02', 7], ['2025-12-01', 9]] as const)
    await sql(`INSERT INTO progress.daily_activity (user_id, day, questions, correct, xp) VALUES ($1, $2, $3, 1, 2)`, [id, day, q]);
  await sql(`INSERT INTO progress.daily_activity (user_id, day, questions) VALUES ($1, '2026-12-10', 4)`, [other.id]);
  assert.deepEqual((await call(svc.app, 'GET', '/api/v2/me/progress/days', tok)).body.days, [
    { day: '2026-12-12', questions: 5, correct: 1, xp: 2 }, { day: '2026-12-11', questions: 3, correct: 1, xp: 2 },
    { day: '2026-10-02', questions: 7, correct: 1, xp: 2 }]);
  assert.equal((await call(svc.app, 'GET', '/api/v2/me/progress/days')).status, 401);
});
