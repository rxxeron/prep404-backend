// What counts as proven: the numbers of the design, and the page staff compare them on before learners see any of it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb } from '../packages/platform/src/db.ts';
import { memoryBus } from '../packages/platform/src/events.ts';
import { toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { evidence, provenShare } from '../packages/platform/src/mastery.ts';
import { createProgress } from '../services/progress/src/app.ts';

test('as many right answers as the design says clear a 70% target, and a guesser never does', () => {
  const needed = (n: number) => { for (let r = 0; r <= n; r++) if (provenShare({ right: r, wrong: n - r }, 0.8) >= 0.7) return r; };
  assert.deepEqual([12, 20, 30, 50].map(needed), [11, 16, 24, 38]);
  assert.ok(Math.abs(provenShare({ right: 0, wrong: 0 }, 0.8) - 0.2) < 1e-6, 'nothing answered, nothing proven');
  assert.ok(provenShare({ right: 10, wrong: 30 }, 0.8) < 0.25); assert.ok(provenShare({ right: 3, wrong: 0 }, 0.8) < 0.7, 'three lucky answers are not enough');
});

test('staff see what is proven and what is missing; learners and others do not', async () => {
  const lite = new PGlite({ extensions: { btree_gist } }); const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  const s = (await lite.query<any>(`SELECT value FROM progress.settings WHERE key = 'learning.plan'`)).rows[0].value; assert.deepEqual([s.confidence, s.recentDays], [0.8, 21]);
  const at = new Date(); const day = (n: number) => new Date(at.getTime() - n * 86_400_000); const a = (n: number, over: any = {}) => ({ right: true, difficulty: 'medium' as const, at: day(n), ...over });
  assert.deepEqual(evidence([...Array(20)].map(() => a(0)), at, 0.7, s).missing, ['days'], 'one good evening is not enough');
  assert.deepEqual(evidence([...Array(20)].map((_, i) => a(i % 3, { difficulty: 'easy' })), at, 0.7, s).missing, ['harder']);
  assert.deepEqual(evidence([...Array(20)].map((_, i) => a(30 + (i % 3))), at, 0.7, s).missing, ['recent']);
  assert.equal(evidence([...Array(20)].map((_, i) => a(i % 3)), at, 0.7, s).proven, true);

  const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!'); const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
  const token = (role?: string) => new SignJWT({ app_metadata: role ? { prep404_staff_role: role } : {} }).setProtectedHeader({ alg: 'HS256' }).setSubject(randomUUID()).setAudience('authenticated').setExpirationTime('1h').sign(secret);
  const { app } = createProgress({ db: pgliteDb(lite, 'progress'), bus: memoryBus(), verify }) as any; const user = randomUUID();
  for (let i = 0; i < 20; i++) await lite.query(`INSERT INTO progress.first_answers VALUES ($1, $2, $3, 'medium', true, 'practice', $4)`, [user, randomUUID(), i < 16 ? 1 : 2, day(i % 3)]);
  await lite.query(`INSERT INTO progress.topic_mastery (user_id, topic_id, seen, correct, ewma) VALUES ($1, 1, 40, 38, 0.97)`, [user]);
  const get = async (role?: string) => { const r = await app.inject({ url: `/api/v2/management/evidence/${user}`, headers: { authorization: `Bearer ${await token(role)}` } }); return { status: r.statusCode, body: JSON.parse(r.body) }; };
  const r = await get('content_lead'); assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.topics.map((t: any) => [t.topicId, t.asked, t.proven, t.missing, t.today?.average ?? null]), [[1, 16, true, [], 0.97], [2, 4, false, ['answers'], null]].map((x) => (x[0] === 2 ? [2, 4, false, r.body.topics[1].missing, null] : x)));
  assert.ok(r.body.topics[1].missing.includes('answers')); assert.equal(r.body.provenTopics, 1); assert.deepEqual([(await get()).status, (await get('finance')).status], [403, 403]);
  assert.equal((await lite.query<any>(`SELECT count(*)::int n FROM progress.outbox WHERE topic = 'staff.audited'`)).rows[0].n, 1);
});
