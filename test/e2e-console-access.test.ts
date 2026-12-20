// QA report, 20 Dec 2026: a mentor's name could not be changed after approval ("QA E2E Bot"), and a staff
// member whose sign-in carried an older staff version was refused everywhere with no way for an admin to fix it.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb } from '../packages/platform/src/db.ts';
import { memoryKv } from '../packages/platform/src/kv.ts';
import { memoryBus } from '../packages/platform/src/events.ts';
import { staffChecked, toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { createIdentity } from '../services/identity/src/app.ts';
import { createCommunity } from '../services/community/src/app.ts';
import { piiFromEnv } from '../packages/platform/src/pii.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const kv = memoryKv();
const raw: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const verify = staffChecked(raw, (k) => kv.get(k));
const tok = (sub: string, role?: string, version = 1) => new SignJWT({ app_metadata: role ? { prep404_staff_role: role, prep404_staff_version: version } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);
const inject = async (svc: any, method: string, url: string, auth?: string, body?: unknown) => {
  const r = await svc.app.inject({ method, url, payload: body as any, headers: auth ? { authorization: `Bearer ${auth}` } : {} });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
};

let lite: PGlite, identity: any, community: any;
const claims = new Map<string, [string | null, number]>(); let claimDown = false;
const SUPER = randomUUID(), REVIEWER = randomUUID(), MENTOR = randomUUID(), STALE_ADMIN = randomUUID(), LEARNER = randomUUID();

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  const bus = memoryBus();
  identity = createIdentity({ db: pgliteDb(lite, 'identity'), verify, bus, kv, pii: piiFromEnv({}),
    setStaffClaim: async (u, r, v) => { if (claimDown) throw new Error('supabase down'); claims.set(u, [r, v]); } });
  community = createCommunity({ db: pgliteDb(lite, 'community'), bus, verify });
  for (const id of [SUPER, REVIEWER, MENTOR, STALE_ADMIN, LEARNER]) await lite.query(`INSERT INTO identity.users (id) VALUES ($1)`, [id]);
  // the server's record is at version 4; the reviewer's sign-in still carries version 3
  await lite.exec(`INSERT INTO identity.staff_members (user_id, role, is_active, token_version) VALUES ('${SUPER}', 'super_admin', true, 1), ('${REVIEWER}', 'reviewer', true, 4), ('${STALE_ADMIN}', 'super_admin', true, 7)`);
  await identity.syncStaffState();
});

test('Resync access writes the server version to the sign-in claim and the staff check', async () => {
  const sup = await tok(SUPER, 'super_admin');
  const stale = await tok(REVIEWER, 'reviewer', 3);
  assert.equal((await inject(identity, 'GET', '/api/v2/management/staff', stale)).status, 403, 'an old sign-in is refused');
  assert.equal((await inject(identity, 'POST', `/api/v2/management/staff/${REVIEWER}/resync`, stale)).status, 403, 'only a super admin');

  claimDown = true;
  const failed = await inject(identity, 'POST', `/api/v2/management/staff/${REVIEWER}/resync`, sup);
  assert.equal(failed.status, 502, 'a failed claim update is reported, not hidden');
  claimDown = false;

  const ok = await inject(identity, 'POST', `/api/v2/management/staff/${REVIEWER}/resync`, sup);
  assert.equal(ok.status, 200);
  assert.deepEqual(claims.get(REVIEWER), ['reviewer', 4]);
  assert.deepEqual(JSON.parse((await kv.get(`staff:${REVIEWER}`))!).v, 4);
  assert.equal(ok.body.signInAgain, true);
  // after signing in again the token carries version 4 and the role is accepted
  const fresh = await tok(REVIEWER, 'reviewer', 4);
  assert.notEqual((await inject(identity, 'GET', '/api/v2/management/audit', fresh)).status, 401);
  const { rows } = await lite.query<any>(`SELECT action FROM identity.audit_log WHERE target_id = $1 ORDER BY id`, [REVIEWER]);
  assert.deepEqual(rows.map((r) => r.action), ['staff.resync.failed', 'staff.resync']);
  assert.equal((await inject(identity, 'POST', `/api/v2/management/staff/${randomUUID()}/resync`, sup)).status, 404);
});

test('a mentor can change the name shown on the mentor site after approval, and an admin can too', async () => {
  const m = await tok(MENTOR); const admin = await tok(SUPER, 'super_admin');
  assert.equal((await inject(community, 'PATCH', '/api/v2/educators/me/mentor', m, { displayName: 'Lina' })).status, 404, 'no record yet');
  await inject(community, 'POST', '/api/v2/educators/apply', m, { role: 'mentor', displayName: 'QA E2E Bot' });
  assert.equal((await inject(community, 'POST', `/api/v2/management/educators/${MENTOR}/mentor/decide`, admin, { status: 'approved' })).status, 200);

  const r = await inject(community, 'PATCH', '/api/v2/educators/me/mentor', m, { displayName: '  Prep404 QA Bot ' });
  assert.equal(r.status, 200);
  assert.equal(r.body.display_name, 'Prep404 QA Bot');
  assert.equal(r.body.status, 'approved', 'editing does not send it back for approval');
  assert.equal((await inject(community, 'GET', '/api/v2/educators/me', m)).body.roles[0].display_name, 'Prep404 QA Bot');
  assert.equal((await inject(community, 'PATCH', '/api/v2/educators/me/mentor', m, { displayName: 'x' })).status, 400);
  assert.equal((await inject(community, 'PATCH', '/api/v2/educators/me/mentor', m, {})).status, 400);

  assert.equal((await inject(community, 'PATCH', `/api/v2/management/educators/${MENTOR}/mentor`, m, { displayName: 'Self' })).status, 403);
  const a = await inject(community, 'PATCH', `/api/v2/management/educators/${MENTOR}/mentor`, admin, { displayName: 'Lina Rahman', bio: null });
  assert.equal(a.body.display_name, 'Lina Rahman');

  await inject(community, 'POST', `/api/v2/management/educators/${MENTOR}/mentor/decide`, admin, { status: 'suspended', reason: 'qa' });
  assert.equal((await inject(community, 'PATCH', '/api/v2/educators/me/mentor', m, { displayName: 'Back' })).body.error, 'not_editable');
});

// Second QA pass, 21 Dec: the QA account itself was refused on every staff page, and the only Resync button was in a tab
// its broken role could not open (and hidden on its own row). The person whose sign-in is stale must be able to repair it.
test('a staff member whose own sign-in is stale can resync their own access, even a super admin', async () => {
  const stale = await tok(STALE_ADMIN, 'super_admin', 6);   // no staff version claim at all behaves the same
  assert.equal((await inject(identity, 'GET', '/api/v2/management/staff', stale)).status, 403, 'refused before');
  assert.equal((await inject(identity, 'GET', '/api/v2/staff/me', stale)).body.sessionInSync, false, 'the sites can tell the sign-in is stale');
  const r = await inject(identity, 'POST', '/api/v2/staff/me/resync', stale);
  assert.equal(r.status, 200);
  assert.deepEqual(claims.get(STALE_ADMIN), ['super_admin', 7]);
  assert.equal(JSON.parse((await kv.get(`staff:${STALE_ADMIN}`))!).v, 7);
  assert.equal((await inject(identity, 'GET', '/api/v2/management/staff', await tok(STALE_ADMIN, 'super_admin', 7))).status, 200, 'accepted after refreshing the sign-in');
  assert.equal((await inject(identity, 'GET', '/api/v2/staff/me', await tok(STALE_ADMIN, 'super_admin', 7))).body.sessionInSync, true);
  const { rows } = await lite.query<any>(`SELECT action, actor_id FROM identity.audit_log WHERE target_id = $1`, [STALE_ADMIN]);
  assert.deepEqual(rows.map((x) => [x.action, x.actor_id]), [['staff.resync_self', STALE_ADMIN]]);
});

test('resyncing your own access cannot grant a role the database does not hold', async () => {
  const forged = await tok(LEARNER, 'super_admin', 99);   // a learner claiming a role they do not have
  assert.equal((await inject(identity, 'POST', '/api/v2/staff/me/resync', forged)).status, 404);
  assert.equal(claims.has(LEARNER), false);
  assert.equal((await inject(identity, 'POST', '/api/v2/staff/me/resync')).status, 401, 'a sign-in is required');
});
