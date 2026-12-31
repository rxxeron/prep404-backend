// People whose tabs were chosen one by one can do on the server only what those tabs have a button for.
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { pgliteDb } from '../packages/platform/src/db.ts';
import { ACTION_TABS, accessPermissions, normalizeAccess, PORTAL_TABS, tabAllows, type PortalAccess } from '../packages/platform/src/access.ts';
import type { StaffRole, Verifier } from '../packages/platform/src/http.ts';
import { createContent } from '../services/content/src/app.ts';

const people: Record<string, { id: string; role: StaffRole; access?: PortalAccess }> = {
  root: { id: randomUUID(), role: 'super_admin' }, lead: { id: randomUUID(), role: 'content_lead' }, setterRole: { id: randomUUID(), role: 'question_setter' },
  studio: { id: randomUUID(), role: 'analyst', access: { staff: ['setter'] } }, queue: { id: randomUUID(), role: 'analyst', access: { admin: ['review'] } },
  both: { id: randomUUID(), role: 'analyst', access: { admin: ['review'], staff: ['setter'] } }, list: { id: randomUUID(), role: 'analyst', access: { staff: ['curriculum'] } },
};
const verify: Verifier = async (t) => { const p = people[t]!; return { userId: p.id, staffRole: p.role, ...(p.access ? { access: p.access, hasExplicitPermissions: true, staffPermissions: accessPermissions(p.access) } : {}) }; };
let content: any; let topic: number; let n = 0;
const call = async (method: string, path: string, who: string, body?: unknown) => {
  const r = await content.app.inject({ method, url: `/api/v2/management${path}`, payload: body, headers: { authorization: `Bearer ${who}` } }); return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};
const write = async (who: string) => call('POST', '/questions', who, { stem: `Question ${++n}`, topicId: topic, options: ['a', 'b', 'c', 'd'].map((body, i) => ({ body, isCorrect: i === 0 })) });
const approve = async (who: string, id: string) => call('POST', `/questions/${id}/review`, who, { decision: 'approve', version: 1 });

before(async () => {
  const lite = new PGlite({ extensions: { btree_gist } }); const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  content = createContent({ db: pgliteDb(lite, 'content'), verify });
  const { rows: [s] } = await lite.query<any>(`INSERT INTO content.subjects (code, name) VALUES ('t_subject', 'T') RETURNING id`);
  const { rows: [c] } = await lite.query<any>(`INSERT INTO content.chapters (subject_id, code, name, sort_order) VALUES ($1, 'c', 'C', 1) RETURNING id`, [s.id]);
  topic = (await lite.query<any>(`INSERT INTO content.topics (chapter_id, code, name, sort_order) VALUES ($1, 't', 'T', 1) RETURNING id`, [c.id])).rows[0].id;
});

test('every staff action that changes something names its tabs, and nothing else is listed', () => {
  const root = new URL('../services/', import.meta.url); const real = new Set<string>();
  for (const service of readdirSync(root)) for (const f of readdirSync(new URL(`${service}/src/`, root)).filter((x) => x.endsWith('.ts'))) {
    const code = readFileSync(new URL(`${service}/src/${f}`, root), 'utf8'); const found = [...code.matchAll(/app\.(get|post|put|patch|delete)(?:<[^>]*>)?\(\s*'([^']+)'/g)];
    for (const [i, m] of found.entries()) if (/requirePermission\(|rename\(req/.test(code.slice(m.index, found[i + 1]?.index)) && m[2]!.startsWith('/api/v2/management/')) real.add(`${m[1]!.toUpperCase()} ${m[2]}`);
  }
  assert.ok(real.size > 90, `only ${real.size} found`);
  assert.deepEqual([...real].filter((r) => !r.startsWith('GET ') && !ACTION_TABS[r]), [], 'actions without tabs');
  assert.deepEqual(Object.keys(ACTION_TABS).filter((r) => !real.has(r)), [], 'listed, but no such action');
  for (const [action, list] of Object.entries(ACTION_TABS)) for (const x of list) { const [portal, tab] = x.split('.') as ['admin', string]; assert.ok(tab in PORTAL_TABS[portal], `${action}: ${x}`); }
});

test('approving needs the review tab, and never one’s own question', async () => {
  const one = await write('studio'); assert.equal(one.status, 201, JSON.stringify(one.body));
  assert.equal((await approve('studio', one.body.id)).status, 403); assert.equal((await approve('list', one.body.id)).status, 403); assert.equal((await approve('setterRole', one.body.id)).status, 403);
  assert.equal((await approve('queue', one.body.id)).status, 200); assert.equal((await write('queue')).status, 403);
  for (const who of ['both', 'lead']) {
    const mine = await write(who); const no = await approve(who, mine.body.id); assert.deepEqual([no.status, no.body.error], [403, 'own_question']);
    assert.equal((await call('POST', `/questions/${mine.body.id}/review`, who, { decision: 'request_changes', version: 1 })).status, 200, 'taking it back is fine');
    assert.equal((await approve('queue', mine.body.id)).status, 200);
  }
  const own = await write('root'); assert.equal((await approve('root', own.body.id)).status, 200, 'a super admin may');
});

test('the subject list is changed only with its own tab, read with any question tab', async () => {
  assert.equal((await call('POST', '/curriculum/subjects', 'studio', { name: 'Art' })).status, 403); assert.equal((await call('GET', '/curriculum', 'studio')).status, 200);
  assert.equal((await call('POST', '/curriculum/subjects', 'list', { name: 'Art' })).status, 201); assert.equal((await write('list')).status, 403);
});

test('the exam tab does not send notifications or gifts; roles without chosen tabs are not touched', () => {
  const path = (x: string) => `/api/v2/management/${x}`; const exams = { staff: ['exams'] };
  assert.equal(tabAllows(exams, 'POST', path('exams')), true);
  for (const x of ['notifications/broadcast', 'panda/gifts']) { assert.equal(tabAllows(exams, 'POST', path(x)), false); assert.equal(tabAllows(undefined, 'POST', path(x)), true); }
  assert.equal(tabAllows({ admin: ['incidents'] }, 'PUT', path('app-config/:key')), false); assert.equal(tabAllows({ admin: ['settings'] }, 'PUT', path('app-config/:key')), true);
  assert.deepEqual(normalizeAccess({ admin: ['aiWork'] }), { admin: ['aiWork'] });
});
