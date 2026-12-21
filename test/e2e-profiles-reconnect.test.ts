// Full profiles (private fields encrypted and owner-only), profile pictures, the mentor card on replies, and reconnecting.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb } from '../packages/platform/src/db.ts';
import { memoryBus, relayOnce } from '../packages/platform/src/events.ts';
import { toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { createIdentity } from '../services/identity/src/app.ts';
import { createCommunity } from '../services/community/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string, extra: object = {}) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {}, ...extra })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);
let lite: PGlite, identity: any, community: any; const bus = memoryBus();
const L = randomUUID(), M = randomUUID(), M2 = randomUUID(); let learner: string, mentor: string, mentor2: string;
const pump = async () => { await relayOnce(pgliteDb(lite, 'identity'), bus); await bus.drain(); };
async function call(app: any, method: string, url: string, auth?: string, body?: unknown, type?: string) {
  const r = await app.inject({ method, url, payload: body as any, headers: { ...(auth ? { authorization: `Bearer ${auth}` } : {}), ...(type ? { 'content-type': type } : {}) } });
  return { status: r.statusCode, body: /json/.test(r.headers['content-type'] ?? '') ? JSON.parse(r.body) : r.rawPayload, headers: r.headers };
}
const details = (auth: string, body?: unknown) => call(identity.app, body ? 'PUT' : 'GET', '/api/v2/me/details', auth, body);
const segment = (marker: number, data: string) => { const d = Buffer.from(data); const h = Buffer.from([0xff, marker, 0, 0]); h.writeUInt16BE(d.length + 2, 2); return Buffer.concat([h, d]); };
const photo = Buffer.concat([Buffer.from([0xff, 0xd8]), segment(0xe0, 'JFIF'), segment(0xe1, 'Exif GPS 23.7,90.4'), segment(0xdb, 'table'), segment(0xda, 'x'), Buffer.from('pixels'), Buffer.from([0xff, 0xd9])]);

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } }); const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  identity = createIdentity({ db: pgliteDb(lite, 'identity'), bus, verify, verifyEmail: async (_id, email) => email === 'mentor@example.com' });
  community = createCommunity({ db: pgliteDb(lite, 'community'), bus, verify });
  [learner, mentor, mentor2] = await Promise.all([token(L), token(M, 'reviewer'), token(M2, 'reviewer')]);
  await call(identity.app, 'PUT', '/api/v2/me/profile', learner, { displayName: 'Nusrat Jahan' }); await pump();
});

test('a staff member who never used the student app can fill in a full profile, one part at a time', async () => {
  assert.equal((await details(mentor)).body.missing.length, 10);
  assert.equal((await details(mentor, { university: 'BUET' })).body.error, 'name_required');
  assert.equal((await details(mentor, { displayName: 'Arif Hossain', email: 'mentor@example.com', university: 'BUET', subjects: ['Physics', 'Math'], phone: '01712345678' })).status, 200);
  const all = (await details(mentor, { dateOfBirth: '2001-02-03', studentId: '1905001', address: 'Road 5, Dhanmondi', whatsapp: '01812345678' })).body;
  assert.deepEqual(all, { displayName: 'Arif Hossain', email: 'mentor@example.com', phone: '+8801712345678', avatarUrl: null, university: 'BUET', subjects: ['Physics', 'Math'],
    dateOfBirth: '2001-02-03', studentId: '1905001', address: 'Road 5, Dhanmondi', whatsapp: '+8801812345678', missing: ['avatarUrl'] });
  assert.equal((await details(mentor, { address: null })).body.address, null);
  assert.equal((await call(identity.app, 'GET', '/api/v2/me', mentor)).body.onboarded, false, 'still not a learner');
  for (const bad of [{ dateOfBirth: '2001-02-31' }, { dateOfBirth: '2999-01-01' }, { whatsapp: '12' }]) assert.equal((await details(mentor, bad)).status, 400);
  assert.equal((await details(learner, { email: 'someone-else@example.com' })).body.email, null, 'an email that is not confirmed is not saved');
  assert.equal((await details(await token(randomUUID(), undefined, { is_anonymous: true }))).status, 403);
});

test('private details are encrypted at rest and never leave identity', async () => {
  const { rows } = await lite.query<any>(`SELECT private_enc FROM identity.profile_details WHERE user_id = $1`, [M]);
  assert.ok(!Buffer.from(rows[0].private_enc).toString('latin1').includes('1905001'));
  const events = JSON.stringify((await lite.query<any>(`SELECT payload FROM identity.outbox`)).rows);
  for (const s of ['1905001', '2001-02-03', '1812345678', '1712345678', 'mentor@example.com']) assert.ok(!events.includes(s), s);
});

test('a picture loses its location data, gets a new address on every upload, and only JPEG is accepted', async () => {
  const first = await call(identity.app, 'PUT', '/api/v2/me/avatar', mentor, photo, 'image/jpeg');
  assert.match(first.body.avatarUrl, /^https:\/\/api\.prep404\.app\/api\/v2\/app\/avatars\//);
  const path = new URL(first.body.avatarUrl).pathname; const shown = await call(identity.app, 'GET', path);
  assert.equal(shown.headers['content-type'], 'image/jpeg');
  assert.ok(!shown.body.includes('GPS')); assert.ok(shown.body.includes('pixels'));
  const second = await call(identity.app, 'PUT', '/api/v2/me/avatar', mentor, photo, 'image/jpeg');
  assert.notEqual(second.body.avatarUrl, first.body.avatarUrl);
  assert.equal((await call(identity.app, 'GET', path)).status, 404);
  assert.equal((await call(identity.app, 'PUT', '/api/v2/me/avatar', mentor, Buffer.from('<svg onload=x>'), 'image/jpeg')).body.error, 'not_a_jpeg');
  assert.equal((await call(identity.app, 'PUT', '/api/v2/me/avatar', mentor, Buffer.alloc(200 * 1024), 'image/jpeg')).status, 413);
});

let id: string;
const mine = async () => (await call(community.app, 'GET', `/api/v2/mentor/requests/${id}`, learner)).body;
test('a learner sees the mentor’s name, picture and university on a reply, and nothing else about them', async () => {
  await pump();
  id = (await call(community.app, 'POST', '/api/v2/mentor/requests', learner, { subject: 'Torque', message: 'Why is torque r cross F?' })).body.id;
  assert.equal((await mine()).mentor, null);
  await call(community.app, 'POST', `/api/v2/management/mentor/requests/${id}/reply`, mentor, { body: 'Use the right-hand rule.' });
  const { avatarUrl } = (await details(mentor)).body; const card = { name: 'Arif Hossain', photoUrl: avatarUrl, university: 'BUET' };
  const t = await mine();
  assert.deepEqual([t.mentor, t.mentorName, t.messages[0].mentor, t.messages[1].mentor, t.messages[1].authorName], [card, 'Arif Hossain', null, card, 'Arif Hossain']);
  assert.deepEqual((await call(community.app, 'GET', '/api/v2/mentor/requests', learner)).body.items[0].mentor, card);
  assert.ok(!JSON.stringify(t).includes(M), 'no mentor id');
});

test('an ended session can be reopened at any time, with the same mentor', async () => {
  const again = (auth = learner, body = 'One more question about torque') => call(community.app, 'POST', `/api/v2/mentor/requests/${id}/reconnect`, auth, { body });
  assert.equal((await again()).body.error, 'still_open');
  await call(community.app, 'POST', `/api/v2/mentor/requests/${id}/rate`, learner, { rating: 5 });
  await lite.query(`UPDATE community.mentor_requests SET updated_at = now() - interval '200 days' WHERE id = $1`, [id]);
  assert.equal((await again(mentor2)).status, 404, 'only the learner who asked');
  assert.equal((await again(learner, 'call me 01712345678')).status, 400);
  assert.deepEqual((await again()).body, { status: 'claimed', sameMentor: true });
  assert.equal((await mine()).messages.at(-1).body, 'One more question about torque');
  assert.equal((await call(community.app, 'POST', `/api/v2/management/mentor/requests/${id}/reply`, mentor2, { body: 'Mine now' })).body.error, 'not_yours');
  assert.equal((await call(community.app, 'POST', `/api/v2/management/mentor/requests/${id}/reply`, mentor, { body: 'Welcome back!' })).status, 201);
  // the three-open limit counts reopened sessions too
  await call(community.app, 'POST', `/api/v2/management/mentor/requests/${id}/close`, mentor);
  for (let i = 0; i < 3; i++) await call(community.app, 'POST', '/api/v2/mentor/requests', learner, { subject: 'Another', message: 'Another long enough question' });
  assert.equal((await again()).body.error, 'too_many_open');
});

test('if the mentor has left, a reopened session waits for a new one; deletion removes the profile, picture and card', async () => {
  assert.equal((await call(identity.app, 'DELETE', '/api/v2/me', mentor)).status, 202); await pump();
  for (const t of ['identity.profiles', 'identity.profile_details', 'identity.avatars', 'community.people'])
    assert.equal((await lite.query(`SELECT 1 FROM ${t} WHERE user_id = $1`, [M])).rows.length, 0, t);
  await lite.query(`UPDATE community.mentor_requests SET status = 'closed' WHERE learner_id = $1`, [L]);
  assert.deepEqual((await call(community.app, 'POST', `/api/v2/mentor/requests/${id}/reconnect`, learner, { body: 'Are you there?' })).body, { status: 'open', sameMentor: false });
  assert.equal((await mine()).messages[1].mentor.name, 'Mentor');
});
