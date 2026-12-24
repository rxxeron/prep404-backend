// Battle test against the docker-compose stack (real Postgres 17, real Redis 7, 7 service containers).
//   tsx test/live/battle.ts smoke          end-to-end flow over HTTP + cross-service event checks
//   tsx test/live/battle.ts practice       practice flow through the public gateway
//   tsx test/live/battle.ts burst [N]      N learners start, autosave, then all submit inside the deadline window
// Faults are injected from outside (docker compose stop/kill): see docs/BATTLE_TEST_REPORT.md.
import pg from 'pg';
import { SignJWT } from 'jose';
import { staffMetadata } from '../../sim/staff.ts';
import { randomUUID } from 'node:crypto';
import { Agent, setGlobalDispatcher } from 'undici';

setGlobalDispatcher(new Agent({ connections: 256, pipelining: 1, keepAliveTimeout: 30_000 }));
const SECRET = new TextEncoder().encode(process.env.JWT_SECRET ?? 'local-dev-secret-local-dev-secret-0001');
const URLS = { identity: 'http://localhost:4141', content: 'http://localhost:4142', assessment: 'http://localhost:4143', progress: 'http://localhost:4145' };
const sql = new pg.Pool({ connectionString: process.env.ADMIN_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:55432/prep404', max: 4 });

const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffMetadata(sub, staffRole) })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('2h').sign(SECRET);
async function call(base: string, method: string, path: string, tok?: string, body?: unknown, headers: Record<string, string> = {}) {
  const r = await fetch(base + path, { method, headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await r.text(); return { status: r.status, body: text ? JSON.parse(text) : null };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function check(cond: unknown, msg: string) { if (!cond) { console.error(`FAIL  ${msg}`); process.exitCode = 1; } else console.log(`PASS  ${msg}`); }
async function until<T>(fn: () => Promise<T | undefined | null | false>, ms = 15_000): Promise<T | undefined> {
  const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) return undefined; await sleep(200); }
}
const pct = (a: number[], p: number) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))] ?? NaN; };

/** Seeds taxonomy + a fresh category, authors Q questions, reviews and publishes; returns exam id and answer key. */
async function publishExam(staffTok: string, q: number, durationSec: number) {
  const run = randomUUID().slice(0, 8);
  await sql.query(`INSERT INTO content.subjects (code, name) VALUES ('physics','Physics') ON CONFLICT DO NOTHING`);
  const { rows: [s] } = await sql.query(`SELECT id FROM content.subjects WHERE code = 'physics'`);
  await sql.query(`INSERT INTO content.chapters (subject_id, code, name) VALUES ($1,'vectors','Vectors') ON CONFLICT DO NOTHING`, [s.id]);
  const { rows: [c] } = await sql.query(`SELECT id FROM content.chapters WHERE code = 'vectors'`);
  await sql.query(`INSERT INTO content.topics (chapter_id, code, name) VALUES ($1,'dot','Dot') ON CONFLICT DO NOTHING`, [c.id]);
  const { rows: [t] } = await sql.query(`SELECT id FROM content.topics WHERE code = 'dot'`);
  await sql.query(`INSERT INTO content.exam_categories VALUES ($1,'Battle test','hidden',true,1,0)`, [`bt_${run}`]);
  const ids: string[] = []; const key: number[] = [];
  for (let i = 0; i < q; i++) {
    const correct = 1 + (i % 4); key.push(correct);
    const r = await call(URLS.content, 'POST', '/api/v2/management/questions', staffTok, {
      stem: `[${run}] Q${i}: |a x b| for case ${i}?`, topicId: t.id, explanation: 'cross product magnitude',
      options: [1, 2, 3, 4].map((o) => ({ body: `option ${o} of ${i}`, isCorrect: o === correct })) });
    if (r.status !== 201) throw new Error(`question: ${r.status} ${JSON.stringify(r.body)}`);
    ids.push(r.body.id);
    await call(URLS.content, 'POST', `/api/v2/management/questions/${r.body.id}/review`, staffTok, { decision: 'approve', version: 1 });
  }
  const ex = await call(URLS.content, 'POST', '/api/v2/management/exams', staffTok, {
    slug: `bt-${run}`, title: `Battle test ${run}`, categorySlug: `bt_${run}`, institutionCode: 'DU',
    opensAt: new Date(Date.now() - 60_000).toISOString(), closesAt: new Date(Date.now() + 3_600_000).toISOString(), durationSec, questionIds: ids });
  if (ex.status !== 201) throw new Error(`exam: ${ex.status} ${JSON.stringify(ex.body)}`);
  const pub = await call(URLS.content, 'POST', `/api/v2/management/exams/${ex.body.id}/publish`, staffTok);
  if (pub.status !== 200) throw new Error(`publish: ${pub.status} ${JSON.stringify(pub.body)}`);
  const seen = await until(async () => (await sql.query(`SELECT 1 FROM assessment.exam_projection WHERE exam_id = $1`, [ex.body.id])).rowCount);
  return { examId: ex.body.id as string, key, projected: !!seen };
}

async function smoke() {
  const staffTok = await token(randomUUID(), 'content_lead');
  const { examId, projected } = await publishExam(staffTok, 4, 1800);
  check(projected, 'exam.published crossed content -> Redis Streams -> assessment');
  const alice = randomUUID(), at = await token(alice);
  check((await call(URLS.identity, 'PUT', '/api/v2/me/profile', at, { displayName: 'Alice', curriculum: 'nctb_bangla', hscBatch: 2026 })).status === 200, 'profile saved');
  const welcome = await until(async () => (await call(URLS.progress, 'GET', '/api/v2/me/notifications', at)).body?.items?.[0]?.kind === 'welcome');
  check(welcome, 'user.registered crossed identity -> progress (welcome notification)');
  const a = await call(URLS.assessment, 'POST', `/api/v2/exams/${examId}/attempts`, at, undefined, { 'idempotency-key': 'start-alice-1' });
  check(a.status === 201 && !/correct|explanation/i.test(JSON.stringify(a.body.items)), `attempt started; paper has no key (${a.status})`);
  check((await call(URLS.assessment, 'POST', `/api/v2/exams/${examId}/attempts`, at, undefined, { 'idempotency-key': 'start-alice-1' })).body.attemptId === a.body.attemptId, 'start replay returns the same attempt');
  const set = { answers: [1, 1, 0, 4], answerMs: [3000, 4000, 0, 5000] };
  check((await call(URLS.assessment, 'PUT', `/api/v2/attempts/${a.body.attemptId}/answers`, at, set)).status === 204, 'autosave -> Redis');
  const [s1, s2] = await Promise.all([1, 2].map(() => call(URLS.assessment, 'POST', `/api/v2/attempts/${a.body.attemptId}/submit`, at, set, { 'idempotency-key': 'submit-alice-1' })));
  // 202 = accepted for grading; 200 = the grader already finished and this is the graded replay. Both are right.
  check([s1, s2].every((s) => s.status === 202 || s.status === 200), `concurrent double submit both accepted (${s1.status}, ${s2.status})`);
  const graded = await until(async () => { const r = await call(URLS.assessment, 'GET', `/api/v2/attempts/${a.body.attemptId}`, at); return r.body.status === 'graded' && r.body; });
  check(graded && (graded as any).score === 1.75, `grader worker graded it (score ${(graded as any)?.score})`);
  const xp = await until(async () => { const r = await call(URLS.progress, 'GET', '/api/v2/me/progress', at); return r.body.xp > 0 && r.body.xp; });
  check(xp === 14, `attempt.graded crossed assessment -> progress (xp ${xp})`);
  const { rows: [o] } = await sql.query(`SELECT count(*)::int n FROM assessment.outbox WHERE aggregate_id = $1 AND topic = 'attempt.graded'`, [a.body.attemptId]);
  check(o.n === 1, 'graded exactly once (one outbox event)');
  check((await call(URLS.assessment, 'GET', `/api/v2/attempts/${a.body.attemptId}`, await token(randomUUID()))).status === 404, 'other learners cannot read the attempt');
  check((await call(URLS.assessment, 'GET', '/api/v2/attempts/not-a-uuid', at)).status === 400, 'malformed id -> 400, not 500');
  check((await call(URLS.identity, 'DELETE', '/api/v2/me', at)).status === 202, 'account deletion accepted');
  const gone = await until(async () => (await sql.query(`SELECT 1 FROM progress.learner_stats WHERE user_id = $1`, [alice])).rowCount === 0);
  check(gone, 'user.deleted crossed identity -> progress');
  const iso = new pg.Client({ connectionString: 'postgres://svc_progress:svcpass@localhost:55432/prep404' }); await iso.connect();
  const denied = await iso.query('SELECT 1 FROM assessment.attempts LIMIT 1').then(() => false, (e) => /permission denied/.test(e.message));
  await iso.end(); check(denied, 'svc_progress cannot read assessment schema');
}

async function burst(n: number) {
  const staffTok = await token(randomUUID(), 'content_lead');
  const Q = 25;
  const { examId, key } = await publishExam(staffTok, Q, 1800);
  console.log(`exam ${examId}: ${n} learners x ${Q} questions`);
  const users = await Promise.all(Array.from({ length: n }, async () => { const id = randomUUID(); return { id, tok: await token(id), attempt: '', ack: 0, status: 0 }; }));
  const pool = async <T>(items: T[], c: number, fn: (x: T) => Promise<void>) => { let i = 0; await Promise.all(Array.from({ length: c }, async () => { while (i < items.length) await fn(items[i++]); })); };

  let t0 = Date.now(); const startLat: number[] = []; let startErr = 0;
  await pool(users, 200, async (u) => { const s = Date.now(); const r = await call(URLS.assessment, 'POST', `/api/v2/exams/${examId}/attempts`, u.tok, undefined, { 'idempotency-key': `st-${u.id}` }).catch(() => ({ status: 0, body: null as any }));
    startLat.push(Date.now() - s); if (r.status === 201) u.attempt = r.body.attemptId; else startErr++; });
  console.log(`start:    ${n - startErr}/${n} ok in ${Date.now() - t0} ms; p50 ${pct(startLat, .5)} p99 ${pct(startLat, .99)} ms`);

  const answers = (u: { id: string }) => key.map((k, i) => ((u.id.charCodeAt(i % 36) + i) % 5 === 0 ? 0 : (u.id.charCodeAt(i % 30) % 3 === 0 ? (k % 4) + 1 : k)));
  t0 = Date.now(); const saveLat: number[] = [];
  await pool(users.filter((u) => u.attempt), 200, async (u) => { const s = Date.now(); await call(URLS.assessment, 'PUT', `/api/v2/attempts/${u.attempt}/answers`, u.tok, { answers: answers(u), answerMs: key.map(() => 2000) }); saveLat.push(Date.now() - s); });
  console.log(`autosave: ${saveLat.length} in ${Date.now() - t0} ms; p50 ${pct(saveLat, .5)} p99 ${pct(saveLat, .99)} ms`);

  // Deadline burst: every learner submits at once (the app's auto-submit at 00:00 left).
  t0 = Date.now(); const codes: Record<number, number> = {};
  await pool(users.filter((u) => u.attempt), 400, async (u) => {
    const s = Date.now();
    const r = await call(URLS.assessment, 'POST', `/api/v2/attempts/${u.attempt}/submit`, u.tok, { answers: answers(u), answerMs: key.map(() => 2000) }, { 'idempotency-key': `sb-${u.id}` }).catch(() => ({ status: 0, body: null }));
    u.ack = Date.now() - s; u.status = r.status; codes[r.status] = (codes[r.status] ?? 0) + 1;
  });
  const burstMs = Date.now() - t0; const acks = users.filter((u) => u.attempt).map((u) => u.ack);
  console.log(`submit:   ${JSON.stringify(codes)} in ${burstMs} ms (${Math.round(acks.length / (burstMs / 1000))}/s); ack p50 ${pct(acks, .5)} p99 ${pct(acks, .99)} max ${Math.max(...acks)} ms`);

  // Result latency: watch the DB (not the API) so polling adds no load to the service under test.
  const ids = users.filter((u) => u.attempt).map((u) => u.attempt);
  const gradedAt = new Map<string, number>();
  const end = Date.now() + 180_000;
  while (gradedAt.size < ids.length && Date.now() < end) {
    const { rows } = await sql.query(`SELECT id::text id FROM assessment.attempts WHERE exam_id = $1 AND status = 'graded'`, [examId]);
    for (const r of rows) if (!gradedAt.has(r.id)) gradedAt.set(r.id, Date.now() - t0);
    await sleep(100);
  }
  const res = [...gradedAt.values()];
  console.log(`graded:   ${res.length}/${ids.length}; result p50 ${pct(res, .5)} p99 ${pct(res, .99)} max ${Math.max(...res)} ms after the burst began`);

  const { rows: [dup] } = await sql.query(`SELECT count(*)::int events, count(DISTINCT aggregate_id)::int attempts FROM assessment.outbox WHERE topic = 'attempt.graded' AND aggregate_id = ANY($1::uuid[])`, [ids]);
  await until(async () => { const { rows: [x] } = await sql.query(`SELECT count(*)::int n FROM progress.xp_ledger WHERE source_id = ANY($1::uuid[])`, [ids]); return x.n >= ids.length; }, 90_000);
  const { rows: [x] } = await sql.query(`SELECT count(*)::int n, count(DISTINCT source_id)::int d FROM progress.xp_ledger WHERE source_id = ANY($1::uuid[])`, [ids]);
  const { rows: [conns] } = await sql.query(`SELECT count(*)::int n FROM pg_stat_activity WHERE usename LIKE 'svc_%'`);
  check(startErr === 0, 'every start succeeded');
  check((codes[202] ?? 0) + (codes[200] ?? 0) === ids.length, 'every submit acknowledged (202/200), none lost');
  check(res.length === ids.length, 'every attempt graded');
  check(dup.events === dup.attempts && dup.attempts === ids.length, `graded exactly once (${dup.events} events for ${dup.attempts} attempts)`);
  check(x.n === ids.length && x.n === x.d, `progress credited XP once per attempt (${x.n} rows, ${x.d} distinct)`);
  console.log(`postgres connections held by services after burst: ${conns.n} (budget 89)`);
  return { n: ids.length, burstMs, ackP50: pct(acks, .5), ackP99: pct(acks, .99), resP50: pct(res, .5), resP99: pct(res, .99), codes };
}

/** Practice over the public gateway (v1 :4040 forwards /api/v2 to the v2 gateway). */
async function practiceSmoke() {
  const GW = process.env.GATEWAY_URL ?? 'http://localhost:4040';
  const staffTok = await token(randomUUID(), 'content_lead');
  const { key } = await publishExam(staffTok, 4, 1800);            // its questions are reserved while the exam is open
  const run = randomUUID().slice(0, 8);
  const { rows: [t] } = await sql.query(`SELECT id FROM content.topics WHERE code = 'dot'`);
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) {
    const r = await call(GW, 'POST', '/api/v2/management/questions', staffTok, { stem: `[${run}] practice ${i}`, topicId: t.id, explanation: 'e',
      options: [1, 2, 3, 4].map((o) => ({ body: `p${i}-${o}-${run}`, isCorrect: o === 2 })) });
    ids.push(r.body.id); await call(GW, 'POST', `/api/v2/management/questions/${r.body.id}/review`, staffTok, { decision: 'approve', version: 1 });
  }
  const banked = await until(async () => (await sql.query(`SELECT count(*)::int n FROM (SELECT DISTINCT question_id FROM assessment.question_versions WHERE is_current AND question_id = ANY($1::uuid[])) x`, [ids])).rows[0].n === 3);
  check(banked, 'question.approved crossed content -> assessment practice bank');
  const me = randomUUID(), tok = await token(me);
  const s = await call(GW, 'POST', '/api/v2/practice/sessions', tok, { mode: 'vault', questionIds: ids, newQuestions: false });
  check(s.status === 201 && s.body.items.length === 3, `practice session via gateway (${s.status})`);
  const r = await call(GW, 'POST', `/api/v2/practice/sessions/${s.body.sessionId}/submit`, tok, { answers: [2, 1, 0], answerMs: [1000, 1000, 0] });
  check(r.status === 200 && r.body.correct === 1 && r.body.review.length === 3, 'instant grade with review');
  const vault = await until(async () => { const v = await call(GW, 'GET', '/api/v2/me/vault/summary', tok); return v.body?.totals?.open === 2 && v.body; });
  check(vault, 'practice.graded crossed assessment -> progress (vault summary)');
  const map = await call(GW, 'GET', '/api/v2/me/practice-map', tok);
  check(map.body.nodes?.[0]?.seen === 2, 'practice map via gateway');
  void key;
}

const [mode, arg] = process.argv.slice(2);
try {
  if (mode === 'smoke') await smoke();
  else if (mode === 'practice') await practiceSmoke();
  else if (mode === 'burst') console.log(JSON.stringify(await burst(Number(arg ?? 2000))));
  else { console.error('usage: battle.ts smoke | burst [N]'); process.exitCode = 2; }
} finally { await sql.end(); }
