// Run by logs.sh against the running stack. No packages needed: Node 24 reads this file as it is.
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const base = 'http://127.0.0.1:4140';
const [docker, ...compose] = process.env.C!.split(' ');
const run = (...args: string[]) => execFileSync(docker!, [...compose, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
const token = (sub: string, role?: string) => {
  const head = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, aud: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600, app_metadata: role ? { prep404_staff_role: role, prep404_staff_version: 1 } : {} })}`;
  return `${head}.${createHmac('sha256', 'local-dev-secret-local-dev-secret-0001').update(head).digest('base64url')}`;
};
const admin = randomUUID(), learner = randomUUID();
const ask = async (path: string, who?: string, body?: unknown) => {
  const r = await fetch(base + path, { method: body ? 'POST' : 'GET', signal: AbortSignal.timeout(20_000), ...(body ? { body: JSON.stringify(body) } : {}),
    headers: { ...(who ? { authorization: `Bearer ${who}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}), origin: 'https://app.prep404.app' } });
  const text = await r.text(); let json: any = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: r.status, json };
};
const until = async <T>(what: string, seconds: number, fn: () => Promise<T | null | undefined | false>): Promise<T> => {
  let last: unknown;
  for (let i = 0; i < seconds; i++) { try { const v = await fn(); if (v) return v; } catch (e) { last = e; } await new Promise((r) => setTimeout(r, 1000)); }
  throw new Error(`${what}: not within ${seconds} seconds${last ? ` (${(last as Error).message})` : ''}`);
};
type Line = { source: string; level: string; event: string | null; message: string; data: any; at: string };
const search = async (query: string): Promise<Line[]> => {
  const r = await ask(`/api/v2/management/logs?again=true&${query}`, token(admin, 'admin'));
  assert.equal(r.status, 200, JSON.stringify(r.json)); return r.json.items;
};
const find = (what: string, query: string, test: (l: Line) => boolean = () => true) => until(what, 40, async () => (await search(query)).find(test));

run('exec', '-T', 'redis', 'redis-cli', 'set', `staff:${admin}`, '{"v":1,"active":true}');
await until('identity answers', 60, async () => (await ask('/api/v2/app/bootstrap')).status === 200);
await until('the store answers', 90, async () => (await ask('/api/v2/management/logs', token(admin, 'admin'))).status === 200);

// things happen
assert.equal((await ask('/api/v2/management/staff?token=geheim', token(learner))).status, 403);
assert.equal((await ask('/api/v2/community/circles?token=geheim')).status, 503, 'nobody is there: the gateway answers');
assert.equal((await ask('/api/v2/client-logs', token(learner), { app: 'app', version: '1.4.0', platform: 'android', entries: [{ level: 'error', event: 'request_failed', message: 'The tutor did not answer', page: '/chat', data: { status: 502 } }] })).status, 204);
assert.ok((await ask('/api/v2/ai/fleet/status')).status < 500);
run('exec', '-T', '-e', 'PGPASSWORD=only-in-this-test', 'postgres', 'psql', '-U', 'postgres', '-c', 'SELECT 1 AS slow,\n  pg_sleep(0.7)\n    AS sleepy');
try { run('exec', '-T', '-e', 'PGPASSWORD=only-in-this-test', 'postgres', 'psql', '-U', 'postgres', '-c', 'SELECT 1/0'); } catch { /* that is the point */ }

// and an admin can read them
const refused = await find('a refused request', 'sources=identity&levels=warn&events=request', (l) => l.data.route === '/api/v2/management/staff');
assert.deepEqual([refused.data.status, refused.data.userId, refused.data.method, refused.data.from, typeof refused.data.ms], [403, learner, 'GET', 'app.prep404.app', 'number']);
const atGateway = await find('the gateway without a service', 'sources=gateway&levels=error&events=gateway');
assert.deepEqual([atGateway.data.status, atGateway.data.path, atGateway.data.from], [503, '/api/v2/community/circles', 'app.prep404.app']);
assert.ok(await find('why the gateway had nobody', 'sources=gateway&levels=error&text=could%20not%20be%20resolved'));
assert.equal((await find('one request in two places', `sources=gateway&requestId=${refused.data.reqId}`)).data.upstream, 'identity');
const phone = await find('an error on a phone', 'sources=app&levels=error&text=tutor%20did%20NOT');
assert.deepEqual([phone.event, phone.data.userId, phone.data.page, phone.data.data.status, phone.data.version], ['client.request_failed', learner, '/chat', 502, '1.4.0']);
assert.equal((await search(`userId=${learner}`)).length >= 3, true, 'everything of one person');
assert.match((await find('a slow query', 'sources=postgres&text=duration')).message, /pg_sleep\(0\.7\)\s+AS sleepy/, 'all lines of the query are together');
assert.equal((await find('an error of the database', 'sources=postgres&levels=error&text=division')).level, 'error');
assert.ok(await find('a service that starts', 'sources=ai&events=start'));
const all = await search('limit=500'); assert.ok(all.length > 20, `only ${all.length} lines`);
assert.deepEqual(all.map((l) => l.at), all.map((l) => l.at).toSorted().reverse(), 'newest first');
const text = JSON.stringify(all);
assert.doesNotMatch(text, /geheim/, 'nothing that stands behind a "?"');
assert.deepEqual(text.match(/\b\d{1,3}(\.\d{1,3}){3}\b/g), null, 'no internet addresses');
for (const other of ['loki', 'logs', 'unknown']) assert.ok(!all.some((l) => l.source === other), `nothing from ${other}`);

// the store is away: the page says so, and nothing is lost
run('stop', 'loki');
assert.deepEqual((({ status, json }) => [status, json.error])(await ask('/api/v2/management/logs?again=true', token(admin, 'admin'))), [503, 'logs_unavailable']);
await ask('/api/v2/client-logs', undefined, { app: 'landing', entries: [{ event: 'while_away', message: 'Written while the store was away' }] });
await new Promise((r) => setTimeout(r, 6_000));
run('start', 'loki');
await until('a line from while the store was away', 90, async () => { const r = await ask('/api/v2/management/logs?again=true&sources=landing', token(admin, 'admin')); return r.status === 200 && r.json.items.length === 1; });
console.log(`passed: ${all.length} lines of ${new Set(all.map((l) => l.source)).size} sources (${[...new Set(all.map((l) => l.source))].join(', ')})`);
