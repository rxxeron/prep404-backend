import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb, type Db } from '../packages/platform/src/db.ts';
import { toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { createContent } from '../services/content/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);

let lite: PGlite;
let db: Db;
let content: ReturnType<typeof createContent>;
let admin: string;

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  db = pgliteDb(lite, 'content');
  content = createContent({ db, verify });
  admin = await token(randomUUID(), 'admin');
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('physics', 'Physics'), ('math', 'Math');`);
});

test('public catalog blueprints, batches, and locations work without auth', async () => {
  await content.app.inject({
    method: 'PUT',
    url: '/api/v2/management/catalog/institutions/DU',
    headers: { authorization: `Bearer ${admin}` },
    payload: { name: 'University of Dhaka', kind: 'public_university' },
  });
  await content.app.inject({
    method: 'PUT',
    url: '/api/v2/management/catalog/institutions/DU/units/KA',
    headers: { authorization: `Bearer ${admin}` },
    payload: { name: 'Science Unit' },
  });
  await content.app.inject({
    method: 'PUT',
    url: '/api/v2/management/blueprints/du_ka',
    headers: { authorization: `Bearer ${admin}` },
    payload: { name: 'DU Ka Standard', institutionCode: 'DU', unitCode: 'KA', sections: [{ subjectCode: 'physics', count: 25 }, { subjectCode: 'math', count: 25 }] },
  });

  const bp = await content.app.inject({ method: 'GET', url: '/api/v2/catalog/blueprints' });
  assert.equal(bp.statusCode, 200);
  const bpBody = JSON.parse(bp.body);
  assert.equal(bpBody.blueprints.length, 1);
  assert.equal(bpBody.blueprints[0].code, 'du_ka');
  assert.equal(bpBody.blueprints[0].sections.length, 2);

  const batches = await content.app.inject({ method: 'GET', url: '/api/v2/catalog/batches' });
  assert.equal(batches.statusCode, 200);
  assert.equal(JSON.parse(batches.body).batches.length, 4);

  const locs = await content.app.inject({ method: 'GET', url: '/api/v2/catalog/locations' });
  assert.equal(locs.statusCode, 200);
  const locsBody = JSON.parse(locs.body);
  assert.equal(locsBody.divisions.length, 8);
  assert.equal(locsBody.districts.length, 64);

  const dhaka = await content.app.inject({ method: 'GET', url: '/api/v2/catalog/locations?division=dhaka' });
  assert.equal(dhaka.statusCode, 200);
  assert.equal(JSON.parse(dhaka.body).districts.length, 13);
});

test('a blueprint keeps the marks of each section, and a section without them says so', async () => {
  const call = async (method: string, url: string, payload?: object) => { const r = await content.app.inject({ method: method as any, url, payload, headers: { authorization: `Bearer ${admin}` } }); return { status: r.statusCode, body: JSON.parse(r.body) }; };
  const put = (sections: object[]) => call('PUT', '/api/v2/management/blueprints/du_ka', { name: 'DU Ka Standard', institutionCode: 'DU', unitCode: 'KA', sections });
  const saved = await put([{ subjectCode: 'physics', count: 20, marks: 30 }, { subjectCode: 'math', count: 10 }]);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.deepEqual(saved.body.sections, [{ subjectCode: 'physics', count: 20, marks: 30 }, { subjectCode: 'math', count: 10, marks: null }]);
  assert.deepEqual((await call('GET', '/api/v2/management/blueprints')).body.items[0].sections, saved.body.sections);
  assert.equal((await put([{ subjectCode: 'physics', count: 20, marks: 0 }])).status, 400);
});
