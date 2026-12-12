// Exam-day rush against the docker stack (npm run rush): N learners start the same live exam at the same moment
// through the gateway. Measures latency and how often Postgres was asked for questions while it happened.
// Needs: docker compose up -d. RUSH=2000 by default.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { staffMetadata } from './staff.ts';

const DOCKER = '/usr/bin/docker';
const gatewayUrl = new URL(process.env.GATEWAY ?? 'http://localhost:4140');
if (!['localhost', '127.0.0.1'].includes(gatewayUrl.hostname)) throw new Error('local gateway only');
const BASE = gatewayUrl.origin; const N = Number(process.env.RUSH ?? 2000);
const secret = new TextEncoder().encode(process.env.JWT_SECRET ?? 'local-dev-secret-local-dev-secret-0001');
const tag = Date.now().toString(36);
const token = (sub: string, role?: string) => new SignJWT({ app_metadata: staffMetadata(sub, role) })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);
const sql = (q: string) => execFileSync(DOCKER, ['compose', 'exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', 'prep404', '-tAq'], { input: q, encoding: 'utf8' }).trim();
const call = async (method: string, path: string, auth?: string, body?: unknown) => {
  if (!path.startsWith('/') || path.includes('..')) throw new Error('invalid path');
  const url = new URL(path, BASE);
  const r = await fetch(url, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(auth ? { authorization: `Bearer ${auth}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text(); return { status: r.status, body: t ? JSON.parse(t) : null, bytes: t.length };
};
/** Service backends flush statistics late (at their next transaction after 1 s, or after 10 s idle): wait until the
 *  counter holds still across a full idle interval, so both samples include all work done before them. */
const settledScans = async () => {
  let last = scans();
  for (const until = Date.now() + 30_000; Date.now() < until;) {
    await new Promise((r) => setTimeout(r, 11_000)); const now = scans(); if (now === last) break; last = now;
  }
  return last;
};
const scans = () => Number(sql(`SELECT coalesce(sum(seq_scan + coalesce(idx_scan, 0)), 0) FROM pg_stat_user_tables
  WHERE schemaname = 'assessment' AND relname IN ('question_versions', 'exam_items', 'exam_projection')`));

const lead = await token(randomUUID(), 'content_lead');
const subj = sql(`INSERT INTO content.subjects (code, name) VALUES ('rush_${tag}', 'Rush') RETURNING id`);
const chap = sql(`INSERT INTO content.chapters (subject_id, code, name) VALUES (${subj}, 'c_${tag}', 'C') RETURNING id`);
const topic = Number(sql(`INSERT INTO content.topics (chapter_id, code, name) VALUES (${chap}, 't_${tag}', 'T') RETURNING id`));
sql(`INSERT INTO content.exam_categories VALUES ('rush_${tag}', 'Rush', 'home_hero', true, 99, 0)`);
const ids: string[] = [];
for (let i = 0; i < 100; i++) {
  const q = await call('POST', '/api/v2/management/questions', lead, { stem: `Rush ${tag} question ${i}: a stem of ordinary length, as a real one would be.`, topicId: topic, explanation: 'x',
    options: [1, 2, 3, 4].map((o) => ({ body: `answer option ${o} for question ${i}`, isCorrect: o === 2 })) });
  ids.push(q.body.id); await call('POST', `/api/v2/management/questions/${q.body.id}/review`, lead, { decision: 'approve', version: 1 });
}
const ex = await call('POST', '/api/v2/management/exams', lead, { slug: `rush-${tag}`, title: 'Rush', categorySlug: `rush_${tag}`,
  opensAt: new Date(Date.now() + 8_000).toISOString(), closesAt: new Date(Date.now() + 3_600_000).toISOString(), durationSec: 3600, questionIds: ids });
await call('POST', `/api/v2/management/exams/${ex.body.id}/publish`, lead);
const toks = await Promise.all(Array.from({ length: N }, () => token(randomUUID())));
for (let i = 0; i < 60 && sql(`SELECT count(*) FROM assessment.exam_items WHERE exam_id = '${ex.body.id}'`) !== '100'; i++) await new Promise((r) => setTimeout(r, 250));
await new Promise((r) => setTimeout(r, 9_000));   // wait for the exam to open

const before = await settledScans(); const t0 = performance.now(); const lat: number[] = []; let ok = 0, bytes = 0; const codes: Record<number, number> = {};
await Promise.all(toks.map(async (t) => {
  const s = performance.now();
  const r = await call('POST', `/api/v2/exams/${ex.body.id}/attempts`, t).catch((e) => ({ status: 0, body: null, bytes: 0, err: String(e.cause?.code ?? e) }));
  lat.push(performance.now() - s); codes[r.status] = (codes[r.status] ?? 0) + 1;
  if (r.status === 201 && r.body.items.length === 100) { ok++; bytes = r.bytes; }
}));
const wall = performance.now() - t0;
const after = await settledScans();
lat.sort((a, b) => a - b);
const pct = (p: number) => lat[Math.min(lat.length - 1, Math.floor(lat.length * p))].toFixed(0);
console.log(`${N} simultaneous starts of a 100-question exam: ${ok} got the whole paper (${(bytes / 1024).toFixed(0)} KB each), codes ${JSON.stringify(codes)}`);
console.log(`wall ${wall.toFixed(0)} ms, ${(N / (wall / 1000)).toFixed(0)} starts/s; latency p50 ${pct(0.5)} ms, p95 ${pct(0.95)} ms, p99 ${pct(0.99)} ms`);
console.log(`Postgres scans of questions, paper and exam tables during the rush: ${after - before} (for ${N} starts)`);
process.exit(ok === N ? 0 : 1);
