// "Every single thing that happens in the server, in any application, should be logged, and not in Postgres" (the owner, 24 Dec).
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb } from '../packages/platform/src/db.ts';
import { memoryBus, relayOnce } from '../packages/platform/src/events.ts';
import { toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { lineLog, type LogEntry, type LogSearch } from '../packages/platform/src/logs.ts';
import { logOutgoing } from '../packages/platform/src/outgoing.ts';
import { createIdentity } from '../services/identity/src/app.ts';
import { logQl, lokiStore } from '../services/identity/src/adapters/loki.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, role?: string) => new SignJWT({ app_metadata: role ? { prep404_staff_role: role } : {} }).setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);
const at = (iso: string) => new Date(iso);
const q = (over: Partial<LogSearch> = {}): LogSearch => ({ sources: [], levels: [], events: [], from: at('2026-12-24T00:00:00Z'), to: at('2026-12-24T01:00:00Z'), limit: 3, ...over });

test('a search becomes one query, and what a person types can never become part of its syntax', () => {
  assert.equal(logQl(q()), '{job="prep404"}');
  assert.equal(logQl(q({ sources: ['ai', 'app'], levels: ['error'] })), '{job="prep404", service=~"ai|app", level=~"error"}');
  assert.equal(logQl(q({ text: 'HTTP 502 (x)' })), '{job="prep404"} |~ "(?i)HTTP 502 \\\\(x\\\\)"');
  assert.equal(logQl(q({ events: ['ai.request'], userId: 'u-1' })), '{job="prep404"} | json event="event", userId="userId", reqId="reqId" | event=~"ai\\\\.request" | userId="u-1"');
  const nasty = '"} | line_format "{{.secret}}" |~ "';
  assert.equal(JSON.parse(/\|~ ("(?:[^"\\]|\\.)*")/.exec(logQl(q({ text: nasty })))![1]!), `(?i)${nasty.trim().replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}`, 'all of it stays inside the quotes');
});

test('lines of several streams come back as one list, newest first; a store that fails is an error, not an empty list', async () => {
  const asked: URL[] = [];
  const store = lokiStore('http://loki:3100', (async (u: URL) => { asked.push(u); return new Response(JSON.stringify({ data: { result: [
    { stream: { service: 'ai', level: 'error' }, values: [['1798070000000000003', '{"event":"ai.request","msg":"ai gave no answer","level":"error","service":"ai","reason":"timeout"}'], ['1798070000000000001', 'not json']] },
    { stream: { service: 'app', level: 'info' }, values: [['1798070000000000002', '{"event":"client.page","msg":"Home","userId":"u-1"}']] }] } })); }) as any);
  const got = await store.search(q());
  assert.deepEqual(got.map((e) => [e.source, e.level, e.event, e.message, e.data]), [['ai', 'error', 'ai.request', 'ai gave no answer', { reason: 'timeout' }], ['app', 'info', 'client.page', 'Home', { userId: 'u-1' }], ['ai', 'error', null, 'not json', {}]]);
  assert.deepEqual([asked[0]!.searchParams.get('limit'), asked[0]!.searchParams.get('direction'), asked[0]!.searchParams.get('start')], ['3', 'backward', `${at('2026-12-24T00:00:00Z').getTime()}000000`]);
  await assert.rejects(lokiStore('http://loki:3100', (async () => new Response('too many', { status: 429 })) as any).search(q()), /answered 429/);
});

let lite: PGlite; let svc: ReturnType<typeof createIdentity>; let down = false; const searches: LogSearch[] = []; const lines: any[] = []; let entries: LogEntry[] = [];
const admin = randomUUID(), learner = randomUUID(); let adminTok: string, supportTok: string, learnerTok: string;
const call = async (method: string, url: string, auth?: string, payload?: unknown, headers: Record<string, string> = {}) => { const r = await svc.app.inject({ method: method as any, url, payload: payload as any, headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...headers } }); return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null }; };
before(async () => {
  lite = new PGlite({ extensions: { btree_gist } }); const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  svc = createIdentity({ db: pgliteDb(lite, 'identity'), verify, bus: memoryBus(), logs: { search: async (s: LogSearch) => { if (down) throw new Error('connect ECONNREFUSED'); searches.push(s); return entries.slice(0, s.limit); } } } as any);
  adminTok = await token(admin, 'admin'); supportTok = await token(randomUUID(), 'support'); learnerTok = await token(learner);
  // what the services print is what the collector carries
  svc.app.addHook('onRequest', async (req) => { for (const l of ['info', 'warn', 'error'] as const) { const real = req.log[l].bind(req.log); (req.log as any)[l] = (o: any, m?: string) => { if (o?.event) lines.push({ level: l, ...o, msg: m }); return (real as any)(o, m); }; } });
});

test('admins search the log; nobody else does, and the search itself is recorded', async () => {
  entries = [{ at: '2026-12-24T01:44:00.000Z', source: 'gateway', level: 'error', event: 'gateway', message: 'POST /api/v2/ai 502', data: {} }];
  const r = await call('GET', '/api/v2/management/logs?sources=gateway,ai&levels=error&text=502&limit=1', adminTok);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.items, r.body.next, r.body.keptDays], [entries, '2026-12-24T01:44:00.000Z', 30]);
  assert.deepEqual([searches[0]!.sources, searches[0]!.levels, searches[0]!.text, searches[0]!.to.getTime() - searches[0]!.from.getTime()], [['gateway', 'ai'], ['error'], '502', 86_400_000]);
  const audits = async () => (await lite.query<any>(`SELECT payload FROM identity.outbox WHERE topic = 'staff.audited'`)).rows.map((x) => (typeof x.payload === 'string' ? JSON.parse(x.payload) : x.payload).action);
  assert.deepEqual(await audits(), ['logs.search']);
  await call('GET', '/api/v2/management/logs?again=true', adminTok); assert.equal((await audits()).length, 1, 'a page that refreshes itself is one look');
  assert.deepEqual([(await call('GET', '/api/v2/management/logs', supportTok)).status, (await call('GET', '/api/v2/management/logs', learnerTok)).status, (await call('GET', '/api/v2/management/logs')).status], [403, 403, 401]);
  assert.equal((await call('GET', '/api/v2/management/logs?sources=/etc/passwd', adminTok)).status, 400);
  await call('GET', '/api/v2/management/logs?from=2020-01-01T00:00:00Z', adminTok);
  assert.ok(Date.now() - searches.at(-1)!.from.getTime() < 31 * 86_400_000, 'never asks for what is thrown away already');
  down = true; assert.deepEqual([(await call('GET', '/api/v2/management/logs', adminTok)).status, (await call('GET', '/api/v2/management/logs', adminTok)).body.error], [503, 'logs_unavailable']); down = false;
});

test('every request leaves one line: what, who, how it ended, how long; no address, no body, no secret', async () => {
  lines.length = 0;
  await call('GET', '/api/v2/management/staff?token=abc', learnerTok, undefined, { origin: 'https://admin.prep404.app' });
  await call('GET', '/health');
  await call('GET', '/api/v2/nowhere');
  assert.deepEqual(lines.map((l) => [l.level, l.event, l.route, l.status, l.userId, l.from]), [['warn', 'request', '/api/v2/management/staff', 403, learner, 'admin.prep404.app'], ['warn', 'request', 'unknown address', 404, undefined, undefined]]);
  assert.equal(typeof lines[0].ms, 'number');
  assert.doesNotMatch(JSON.stringify(lines), /abc|127\.0\.0\.1|Bearer/);
});

test('apps send what happened on the phone; it becomes lines, with the learner when signed in', async () => {
  lines.length = 0;
  const entry = { level: 'error', event: 'request_failed', message: 'POST /api/v2/ai/conversations/:id/messages 502', page: '/chat', data: { status: 502, ms: 8100 } };
  assert.equal((await call('POST', '/api/v2/client-logs', undefined, { app: 'app', version: '1.4.0', platform: 'android', entries: [entry] })).status, 204);
  assert.equal((await call('POST', '/api/v2/client-logs', learnerTok, { app: 'app', entries: [{ event: 'page', message: 'Home' }] })).status, 204);
  const client = lines.filter((l) => l.event.startsWith('client.'));
  assert.deepEqual(client.map((l) => [l.level, l.event, l.app, l.msg, l.userId, l.data]), [['error', 'client.request_failed', 'app', entry.message, undefined, entry.data], ['info', 'client.page', 'app', 'Home', learner, undefined]]);
  for (const bad of [{ app: 'other', entries: [entry] }, { app: 'app', entries: [] }, { app: 'app', entries: [{ ...entry, data: { deep: { a: 1 } } }] }, { app: 'app', entries: [{ ...entry, event: 'a b\n' }] }]) assert.equal((await call('POST', '/api/v2/client-logs', undefined, bad)).status, 400);
});

test('events and staff actions are written when they are sent, without the values in them', async () => {
  const db = pgliteDb(lite, 'identity'); const said: any[] = [];
  await lite.query(`UPDATE identity.outbox SET published_at = now()`);
  await lite.query(`INSERT INTO identity.outbox (topic, aggregate_id, payload) VALUES ('staff.audited', $1, $2), ('exam.published', $1, $3)`,
    [admin, JSON.stringify({ actorId: admin, action: 'learner.block', targetType: 'user', targetId: learner, before: { email: 'a@b.co' }, after: { reason: 'private words' } }), JSON.stringify({ userId: learner, answers: [1, 2] })]);
  assert.equal(await relayOnce(db, memoryBus(), 500, { info: (o, m) => said.push({ ...o, m }) }), 2);
  assert.deepEqual(said.map((s) => [s.event, s.m, s.actorId ?? s.aggregateId, s.targetId ?? s.userId]), [['audit', 'learner.block', admin, learner], ['domain', 'exam.published', admin, learner]]);
  assert.doesNotMatch(JSON.stringify(said), /a@b\.co|private words|answers/);
});

test('code without a request writes lines the collector understands', () => {
  const out: string[] = []; const log = lineLog('ai', (l) => out.push(l));
  log.error({ err: new TypeError('fetch failed') }, 'outbox relay failed'); log.warn('[bus:ai] gone');
  assert.deepEqual(out.map((l) => JSON.parse(l)).map((l) => [l.level, l.service, l.msg, l.err?.type, l.err?.message]), [[50, 'ai', 'outbox relay failed', 'TypeError', 'fetch failed'], [40, 'ai', '[bus:ai] gone', undefined, undefined]]);
});

test('a call to somebody else leaves a line without anybody asking for it: where to, how it ended, how long', async () => {
  const out: any[] = []; const stop = logOutgoing(lineLog('ai', (l) => out.push(JSON.parse(l))));
  const other = createServer((req, res) => { res.statusCode = req.url?.startsWith('/busy') ? 503 : 200; res.end('ok'); }).listen(0, '127.0.0.1'); await once(other, 'listening');
  const url = `http://127.0.0.1:${(other.address() as any).port}`;
  await fetch(`${url}/auth/v1/admin/users?email=a@b.co`, { method: 'POST', body: '{}' }); await fetch(`${url}/busy`); await fetch(`${url}/health`);
  const nobody = createServer().listen(0, '127.0.0.1'); await once(nobody, 'listening'); const port = (nobody.address() as any).port; await new Promise((r) => nobody.close(r));
  await assert.rejects(fetch(`http://127.0.0.1:${port}/gone`)); stop(); await fetch(`${url}/later`); other.closeAllConnections(); other.close();
  assert.deepEqual(out.map((l) => [l.level, l.event, l.method, l.path, l.status, l.reason]), [[30, 'call', 'POST', '/auth/v1/admin/users', 200, undefined], [50, 'call', 'GET', '/busy', 503, undefined], [50, 'call', 'GET', '/gone', undefined, 'ECONNREFUSED']]);
  assert.ok(out.every((l) => typeof l.ms === 'number') && !JSON.stringify(out).includes('a@b.co'));
});
