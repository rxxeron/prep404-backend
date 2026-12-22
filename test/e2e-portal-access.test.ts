// A super admin chooses which portals a person may enter and which tabs they get. Someone without an account is invited.
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb, type Db } from '../packages/platform/src/db.ts';
import { memoryKv } from '../packages/platform/src/kv.ts';
import { memoryBus, relayOnce } from '../packages/platform/src/events.ts';
import { staffChecked, toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { createIdentity, supabaseInvite, supabaseStaffClaim, supabaseVerifyEmail } from '../services/identity/src/app.ts';
import { createCommunity } from '../services/community/src/app.ts';
import { createContent } from '../services/content/src/app.ts';
import { createBilling } from '../services/billing/src/app.ts';
import { piiFromEnv } from '../packages/platform/src/pii.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const kv = memoryKv(); const bus = memoryBus(); const pii = piiFromEnv({});
const raw: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const verify = staffChecked(raw, (k) => kv.get(k));
const claims = new Map<string, [string | null, number]>();
/** A fresh sign-in: carries whatever the sign-in service holds for this person now. */
const signIn = (sub: string) => new SignJWT({ app_metadata: claims.get(sub)?.[0] ? { prep404_staff_role: claims.get(sub)![0], prep404_staff_version: claims.get(sub)![1] } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);
const call = async (svc: any, method: string, url: string, auth?: string, body?: unknown) => {
  const r = await svc.app.inject({ method, url, payload: body as any, headers: auth ? { authorization: `Bearer ${auth}` } : {} });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};

let lite: PGlite; const dbs: Record<string, Db> = {};
let identity: any, community: any, content: any, billing: any, root: string;
const SUPER = randomUUID();
const accounts = new Map<string, { id: string; confirmed: boolean }>();   // the sign-in service's accounts, by email
let mails: { email: string; redirectTo: string }[] = [], resets: { email: string; redirectTo: string }[] = [];
const settle = async () => { for (let i = 0; i < 3; i++) { await relayOnce(dbs.identity, bus); await relayOnce(dbs.community, bus); await bus.drain(); } };
const add = async (email: string, access: unknown) => { const r = await call(identity, 'POST', '/api/v2/management/staff', root, { email, access }); await settle(); return r; };
const set = async (id: string, body: unknown) => { const r = await call(identity, 'PUT', `/api/v2/management/staff/${id}`, root, body); await settle(); return r; };
const learner = async (email: string, name = 'Rafi') => {
  const id = randomUUID(); accounts.set(email, { id, confirmed: true });
  await lite.query(`INSERT INTO identity.users (id, email_enc, email_lookup) VALUES ($1, $2, $3)`, [id, pii.seal(email, 'email'), pii.lookup(email, 'email')]);
  await lite.query(`INSERT INTO identity.profiles (user_id, display_name) VALUES ($1, $2)`, [id, name]);
  return id;
};

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of ['identity', 'community', 'content', 'billing']) dbs[s] = pgliteDb(lite, s);
  identity = createIdentity({ db: dbs.identity, verify, bus, kv, pii,
    setStaffClaim: async (u: string, r: string | null, v: number) => { claims.set(u, [r, v]); },
    verifyEmail: async (id: string, email: string) => accounts.get(email)?.id === id && accounts.get(email)!.confirmed,
    sendPasswordReset: async (email: string, redirectTo: string) => { resets.push({ email, redirectTo }); },
    invite: async (email: string, redirectTo: string) => {
      const a = accounts.get(email);
      if (a?.confirmed) return { userId: a.id, invited: false };
      const id = a?.id ?? randomUUID(); accounts.set(email, { id, confirmed: false }); mails.push({ email, redirectTo });
      return { userId: id, invited: true };
    } } as any);
  community = createCommunity({ db: dbs.community, bus, verify });
  content = createContent({ db: dbs.content, verify });
  billing = createBilling({ db: dbs.billing, bus, verify } as any);
  await lite.query(`INSERT INTO identity.users (id) VALUES ($1)`, [SUPER]);
  await lite.query(`INSERT INTO identity.staff_members (user_id, role) VALUES ($1, 'super_admin')`, [SUPER]);
  claims.set(SUPER, ['super_admin', 1]); await identity.syncStaffState(); root = await signIn(SUPER);
});
beforeEach(() => { mails = []; resets = []; });

test('someone without an account is invited, and has exactly the chosen access after accepting', async () => {
  const r = await add(' New.Teacher@Example.com ', { staff: ['classes', 'setter'] });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.invited, true);
  assert.deepEqual(mails, [{ email: 'new.teacher@example.com', redirectTo: 'https://staff.prep404.app/set-password' }]);
  const id = r.body.userId;
  const row = async () => (await call(identity, 'GET', '/api/v2/management/staff', root)).body.items.find((i: any) => i.user_id === id);
  assert.equal((await row()).email, 'new.teacher@example.com');
  assert.ok((await row()).invited_at); assert.equal((await row()).accepted_at, null, 'still waiting');

  accounts.get('new.teacher@example.com')!.confirmed = true;                 // opens the link, sets a password, signs in
  const t = await signIn(id);
  const me = (await call(identity, 'GET', '/api/v2/staff/me', t)).body;
  assert.deepEqual(me.access, { staff: ['classes', 'setter'] });
  assert.equal(me.sessionInSync, true);
  assert.ok((await row()).accepted_at, 'the admin sees they joined');

  assert.equal((await call(community, 'POST', '/api/v2/teaching/classes', t, { name: 'Batch A' })).status, 201);
  assert.equal((await call(content, 'GET', '/api/v2/management/questions', t)).status, 200);
  assert.equal((await call(community, 'GET', '/api/v2/management/mentor/requests', t)).status, 403, 'no mentor portal');
  assert.equal((await call(identity, 'GET', '/api/v2/management/audit-log', t)).status, 403, 'no admin tabs');
  assert.equal((await call(identity, 'GET', '/api/v2/management/staff', t)).status, 403);
});

test('an existing account gets access at once, without an invitation', async () => {
  const id = await learner('mitu@example.com', 'Mitu');
  const r = await add('mitu@example.com', { mentor: ['open', 'mine'] });
  assert.deepEqual([r.status, r.body.invited, r.body.userId, mails.length], [201, false, id, 0]);
  const t = await signIn(id);
  const q = (s: string) => call(community, 'GET', `/api/v2/management/mentor/requests${s}`, t);
  assert.deepEqual([(await q('?status=open')).status, (await q('?status=claimed&mine=true')).status], [200, 200]);
  assert.deepEqual([(await q('?status=answered')).status, (await q('')).status, (await q('?status=claimed')).status], [403, 403, 403], 'tabs not chosen are refused by the server too');
  assert.equal((await call(community, 'POST', '/api/v2/teaching/classes', t, { name: 'Nope' })).status, 403);
  const { body: { roles } } = await call(community, 'GET', '/api/v2/educators/me', t);
  assert.deepEqual(roles.map((x: any) => [x.role, x.status, x.display_name]), [['mentor', 'approved', 'Mitu']]);
  assert.equal((await add('mitu@example.com', { staff: ['stats'] })).body.error, 'already_staff');
});

test('an account the sign-in service knows but Prep404 does not is added, not invited', async () => {
  accounts.set('google@example.com', { id: randomUUID(), confirmed: true });
  const r = await add('google@example.com', { admin: ['overview'] });
  assert.deepEqual([r.status, r.body.invited, r.body.userId], [201, false, accounts.get('google@example.com')!.id]);
});

test('an address another account typed without owning it does not hand that account the access', async () => {
  const squatter = randomUUID();
  await lite.query(`INSERT INTO identity.users (id, email_enc, email_lookup) VALUES ($1, $2, $3)`, [squatter, pii.seal('boss@example.com', 'email'), pii.lookup('boss@example.com', 'email')]);
  const r = await add('boss@example.com', { admin: ['billing'] });
  assert.equal(r.status, 201); assert.equal(r.body.invited, true);
  assert.notEqual(r.body.userId, squatter);
  assert.equal((await call(identity, 'GET', '/api/v2/staff/me', await signIn(squatter))).body.isStaff, false);
});

test('removing access ends it in every portal, also for a teacher and mentor approved earlier', async () => {
  const id = await learner('sumi@example.com', 'Sumi');
  for (const role of ['teacher', 'mentor']) {
    await call(community, 'POST', '/api/v2/educators/apply', await signIn(id), { role, displayName: 'Sumi' });
    await call(community, 'POST', `/api/v2/management/educators/${id}/${role}/decide`, root, { status: 'approved' });
  }
  await add('sumi@example.com', { staff: ['classes'], mentor: ['all'] });
  const before = await signIn(id);
  assert.equal((await call(community, 'GET', '/api/v2/management/mentor/requests', before)).status, 200);
  const LEARNER = randomUUID();
  await lite.query(`INSERT INTO community.learners (user_id) VALUES ($1)`, [LEARNER]);
  const { rows: [req] } = await lite.query<any>(`INSERT INTO community.mentor_requests (learner_id, subject, language, status, mentor_id) VALUES ($1, 'Help', 'bn', 'claimed', $2) RETURNING id`, [LEARNER, id]);

  await set(id, { access: { staff: ['classes'] } });                          // mentor portal taken away
  const mid = await signIn(id);
  assert.equal((await call(community, 'GET', '/api/v2/management/mentor/requests', mid)).status, 403);
  assert.equal((await call(community, 'GET', '/api/v2/teaching/classes', mid)).status, 200);
  assert.deepEqual((await lite.query(`SELECT status, mentor_id FROM community.mentor_requests WHERE id = $1`, [req.id])).rows, [{ status: 'open', mentor_id: null }], 'their question goes back to the queue');

  await set(id, { access: { staff: ['classes'] }, active: false });
  for (const t of [mid, await signIn(id)]) {
    assert.equal((await call(community, 'GET', '/api/v2/teaching/classes', t)).status, 403);
    assert.equal((await call(community, 'GET', '/api/v2/management/mentor/requests', t)).status, 403);
  }
  await set(id, { access: { staff: ['classes'] }, active: true });
  assert.equal((await call(community, 'GET', '/api/v2/teaching/classes', await signIn(id))).status, 200, 'and it can be given back');
});

test('an older access change that arrives late does not bring access back', async () => {
  const id = randomUUID();
  const ev = (version: number, teacher: boolean) => community.onEvent({ id: randomUUID(), eventId: randomUUID(), topic: 'staff.role_changed', aggregateId: id, at: new Date().toISOString(),
    payload: { userId: id, role: null, portals: { version, teacher, mentor: false, displayName: null, by: SUPER } } });
  await ev(3, false); await ev(2, true);
  assert.deepEqual((await lite.query(`SELECT 1 FROM community.educators WHERE user_id = $1 AND status = 'approved'`, [id])).rows, []);
});

test('only the admin Billing tab may decide payments', async () => {
  const a = await learner('plans@example.com'), b = await learner('money@example.com');
  await add('plans@example.com', { staff: ['cohorts'] }); await add('money@example.com', { admin: ['billing'] });
  const verifyPay = async (id: string) => (await call(billing, 'POST', `/api/v2/management/billing/payments/${randomUUID()}/link-sms`, await signIn(id), { smsId: randomUUID() })).status;
  assert.equal(await verifyPay(a), 403);
  assert.notEqual(await verifyPay(b), 403);
});

test('invitations can be sent again and the reset email goes to a page where a password can be set', async () => {
  const id = (await add('late@example.com', { mentor: ['open'] })).body.userId;
  assert.equal((await call(identity, 'POST', `/api/v2/management/staff/${id}/invite`, root)).body.error, 'not_waiting', 'not twice within a minute');
  await lite.query(`UPDATE identity.staff_members SET invited_at = now() - interval '2 minutes' WHERE user_id = $1`, [id]);
  assert.deepEqual((await call(identity, 'POST', `/api/v2/management/staff/${id}/invite`, root)).body, { sent: true });
  assert.deepEqual(mails.map((m) => m.redirectTo), Array(2).fill('https://mentor.prep404.app/set-password'));
  assert.equal((await call(identity, 'POST', `/api/v2/management/staff/${id}/reset-password`, root)).status, 200);
  assert.equal(resets[0].redirectTo, 'https://mentor.prep404.app/set-password');
  assert.equal((await call(identity, 'POST', `/api/v2/management/staff/${id}/invite`, await signIn(id))).status, 403, 'only a super admin');
});

test('full access is a super admin; bad or empty choices are refused', async () => {
  const id = await learner('boss2@example.com');
  assert.equal((await add('boss2@example.com', {})).status, 400);
  assert.equal((await add('boss2@example.com', { staff: [] })).status, 400);
  assert.equal((await add('boss2@example.com', { admin: ['staff'] })).status, 400, 'giving access is for full admins only');
  assert.equal((await add('boss2@example.com', { shop: ['x'] })).status, 400);
  assert.equal((await add('boss2@example.com', 'full')).body.role, 'super_admin');
  assert.equal((await call(identity, 'GET', '/api/v2/management/staff', await signIn(id))).status, 200);
  assert.equal((await call(identity, 'POST', '/api/v2/management/staff', undefined, { email: 'a@b.co', access: 'full' })).status, 401);
});

test('Supabase invitation: replaces a password set by a stranger; an existing account is looked up, not mailed', async () => {
  const seen: [string, string, any][] = [];
  const fake = (answers: Record<string, [number, unknown]>) => (async (url: any, init: any) => {
    const u = new URL(String(url)); seen.push([init.method, u.pathname + u.search, JSON.parse(init.body)]);
    const [status, body] = answers[u.pathname.replace('/auth/v1', '')] ?? [404, {}];
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  const r = await supabaseInvite('https://x.supabase.co/', 'k', fake({ '/invite': [200, { id: 'u1' }], '/admin/users/u1': [200, {}] }))('a@b.co', 'https://staff.prep404.app/set-password');
  assert.deepEqual(r, { userId: 'u1', invited: true });
  assert.equal(seen[0][1], '/auth/v1/invite?redirect_to=https%3A%2F%2Fstaff.prep404.app%2Fset-password');
  assert.ok(seen[1][2].password.length >= 40);
  const exists = await supabaseInvite('https://x.supabase.co', 'k', fake({ '/invite': [422, { error_code: 'email_exists' }], '/admin/generate_link': [200, { id: 'u2', action_link: 'secret' }] }))('a@b.co', 'x');
  assert.deepEqual(exists, { userId: 'u2', invited: false });
  await assert.rejects(supabaseInvite('https://x.supabase.co', 'k', fake({ '/invite': [429, {}] }))('a@b.co', 'x'), { code: 'too_many_invites' });
  await assert.rejects(supabaseInvite('https://x.supabase.co', 'k', fake({ '/invite': [200, { id: 'u1' }], '/admin/users/u1': [500, {}] }))('a@b.co', 'x'), { code: 'auth_provider_error' });
});

test('management/staff returns public profile fields (avatar_url, university, subjects) without leaking private details', async () => {
  const id = await learner('prof@example.com', 'Dr. Tasnim');
  await lite.query(`UPDATE identity.profiles SET avatar_url = $1 WHERE user_id = $2`, ['https://api.prep404.app/api/v2/avatars/u.jpg', id]);
  await lite.query(
    `INSERT INTO identity.profile_details (user_id, university, subjects, private_enc) VALUES ($1, $2, $3, $4)`,
    [id, 'BUET', ['Physics', 'Higher Math'], pii.seal(JSON.stringify({ address: 'Secret Lane', whatsapp: '+8801711111111' }), 'profile')],
  );
  await add('prof@example.com', { staff: ['classes', 'setter'] });
  const { status, body } = await call(identity, 'GET', '/api/v2/management/staff', root);
  assert.equal(status, 200);
  const item = body.items.find((i: any) => i.user_id === id);
  assert.ok(item);
  assert.equal(item.display_name, 'Dr. Tasnim');
  assert.equal(item.avatar_url, 'https://api.prep404.app/api/v2/avatars/u.jpg');
  assert.equal(item.university, 'BUET');
  assert.deepEqual(item.subjects, ['Physics', 'Higher Math']);
  assert.equal('private_enc' in item, false);
  assert.equal('address' in item, false);
  assert.equal('whatsapp' in item, false);
});

test('gateway.nginx.conf routes /api/v2/staff/me/resync and /api/v2/management/staff/ to identity', () => {
  const conf = readFileSync(new URL('../deploy/gateway.nginx.conf', import.meta.url), 'utf8');
  assert.match(conf, /location\s+(?:=\s+)?\/api\/v2\/staff\/me\/resync\s+[^}]*http:\/\/identity:4141/);
  assert.match(conf, /location\s+\/api\/v2\/management\/staff\/\s+[^}]*http:\/\/identity:4141/);
});

test('Supabase admin calls omit Authorization Bearer for sb_secret_ keys and strip trailing slashes', async () => {
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const fakeFetch = (async (url: any, init: any) => {
    seen.push({ url: String(url), headers: Object.fromEntries(Object.entries(init?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)])) });
    return new Response(JSON.stringify({ id: 'u1', email: 'a@b.co', email_confirmed_at: '2026-01-01T00:00:00Z' }), { status: 200 });
  }) as typeof fetch;

  await supabaseStaffClaim('https://x.supabase.co/', 'sb_secret_test_123', fakeFetch)('u1', 'super_admin', 2);
  await supabaseVerifyEmail('https://x.supabase.co/', 'sb_secret_test_123', fakeFetch)('u1', 'a@b.co');
  await supabaseInvite('https://x.supabase.co/', 'sb_secret_test_123', fakeFetch)('a@b.co', 'https://admin.prep404.app/set-password');

  assert.equal(seen[0].url, 'https://x.supabase.co/auth/v1/admin/users/u1');
  for (const req of seen) {
    assert.equal(req.headers.apikey, 'sb_secret_test_123');
    assert.equal(req.headers.authorization, undefined, `sb_secret_ key must not be sent in Authorization header (${req.url})`);
  }

  seen.length = 0;
  await supabaseStaffClaim('https://x.supabase.co', 'eyJhbGciOiJIUzI1NiJ9.legacy', fakeFetch)('u1', 'super_admin', 2);
  assert.equal(seen[0].headers.authorization, 'Bearer eyJhbGciOiJIUzI1NiJ9.legacy');
});
