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
import { seedCatalogIfEmpty } from '../services/content/src/seed.ts';
import { createIdentity } from '../services/identity/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string) => new SignJWT({})
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);

let lite: PGlite;
let contentDb: Db;
let identityDb: Db;
let content: ReturnType<typeof createContent>;
let identity: ReturnType<typeof createIdentity>;
let learnerTok: string;

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  contentDb = pgliteDb(lite, 'content');
  identityDb = pgliteDb(lite, 'identity');
  content = createContent({ db: contentDb, verify });
  await seedCatalogIfEmpty(contentDb);
  identity = createIdentity({
    db: identityDb,
    verify,
    serviceUrls: { content: 'http://content.local' },
    fetchImpl: (async (url: string) => {
      const u = new URL(url);
      const res = await content.app.inject({ method: 'GET', url: u.pathname + u.search });
      return new Response(res.body, { status: res.statusCode, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch,
  });
  learnerTok = await token(randomUUID());
});

test('catalog institutions seeds private universities, BD schools/colleges, and English medium', async () => {
  const unisRes = await content.app.inject({ method: 'GET', url: '/api/v2/catalog/institutions' });
  assert.equal(unisRes.statusCode, 200);
  const unis = JSON.parse(unisRes.body).institutions;
  assert.ok(unis.length >= 8, '8 private universities seeded');
  const brac = unis.find((u: any) => u.code === 'BRACU');
  assert.ok(brac);
  assert.ok(brac.programs.length >= 5);
  assert.ok(brac.academic_units.length >= 5);
  assert.ok(brac.admission_cycles.length >= 1);

  await contentDb.query(
    `INSERT INTO admission_cycles (institution_id, label, semester, applications_open, applications_close, exam_date, application_fee_paisa, application_fee, source_url, updated_by)
     VALUES ($1, 'Summer 2027 (Fractional)', 'Summer', NULL, NULL, NULL, 150050, NULL, 'https://bracu.ac.bd/admissions', $2),
            ($1, 'Fall 2027 (Zero)', 'Fall', NULL, NULL, NULL, 0, NULL, 'https://bracu.ac.bd/admissions', $2)`,
    [brac.id, randomUUID()],
  );
  const feeRes = await content.app.inject({ method: 'GET', url: '/api/v2/catalog/institutions' });
  assert.equal(feeRes.statusCode, 200);
  const bracCycles = JSON.parse(feeRes.body).institutions.find((u: any) => u.code === 'BRACU').admission_cycles;
  assert.equal(bracCycles.find((c: any) => c.label === 'Summer 2027 (Fractional)').application_fee, 'BDT 1500.50');
  assert.equal(bracCycles.find((c: any) => c.label === 'Fall 2027 (Zero)').application_fee, 'BDT 0');

  const collegeRes = await content.app.inject({ method: 'GET', url: '/api/v2/catalog/institutions?q=notre%20dame&medium=hsc&isCollege=true&limit=20' });
  assert.equal(collegeRes.statusCode, 200);
  const colleges = JSON.parse(collegeRes.body).institutions;
  assert.ok(colleges.length >= 1, 'finds colleges matching query');
  assert.ok(colleges.some((c: any) => String(c.name_en).toUpperCase().includes('NOTRE DAME')));

  const schoolRes = await content.app.inject({ method: 'GET', url: '/api/v2/catalog/institutions?q=viqarunnisa&medium=hsc&isCollege=false&limit=20' });
  assert.equal(schoolRes.statusCode, 200);
  assert.ok(JSON.parse(schoolRes.body).institutions.length >= 1);

  const emRes = await content.app.inject({ method: 'GET', url: '/api/v2/catalog/institutions?q=&medium=english&isCollege=false&board=Cambridge%20International&limit=50' });
  assert.equal(emRes.statusCode, 200);
  assert.ok(JSON.parse(emRes.body).institutions.length >= 10);

  const bootRes = await identity.app.inject({ method: 'GET', url: '/api/v2/app/bootstrap' });
  assert.equal(bootRes.statusCode, 200);
  const bootBody = JSON.parse(bootRes.body);
  assert.ok(Array.isArray(bootBody.universities) && bootBody.universities.length >= 8);
});

test('PUT /api/v2/me/profile accepts full Flutter onboarding payload and GET /api/v2/me restores it', async () => {
  const payload = {
    name: 'Nadia Rahman',
    phone: '01712345678',
    gender: 'female',
    divisionId: 'Dhaka',
    divisionName: 'Dhaka',
    districtId: 'Dhaka',
    districtName: 'Dhaka',
    sscGroup: 'Science',
    sscYear: '2024',
    sscGpa: '5.00',
    sscInstitution: 'VIQARUNNISA NOON SCHOOL & COLLEGE',
    sscEiin: '108357',
    hscGroup: 'Science',
    hscBatch: "HSC '26",
    hscGpa: 'Appearing',
    hscInstitution: 'NOTRE DAME COLLEGE',
    hscEiin: '107977',
    medium: 'bangla',
    nctbVersion: 'bangla',
    academicBatch: "HSC '26",
    institutionName: 'NOTRE DAME COLLEGE',
    targetSelections: {
      brac: ['BRACU_cse', 'BRACU_cs'],
      nsu: ['NSU_cse'],
    },
  };

  const saveRes = await identity.app.inject({
    method: 'PUT',
    url: '/api/v2/me/profile',
    headers: { authorization: `Bearer ${learnerTok}`, 'content-type': 'application/json' },
    payload,
  });
  assert.equal(saveRes.statusCode, 200);
  assert.deepEqual(JSON.parse(saveRes.body), { ok: true, created: true });

  const meRes = await identity.app.inject({
    method: 'GET',
    url: '/api/v2/me',
    headers: { authorization: `Bearer ${learnerTok}` },
  });
  assert.equal(meRes.statusCode, 200);
  const me = JSON.parse(meRes.body);
  assert.equal(me.onboarded, true);
  assert.equal(me.profile.name, 'Nadia Rahman');
  assert.equal(me.profile.curriculum, 'nctb_bangla');
  assert.equal(me.profile.hsc_batch, 2026);
  assert.equal(me.profile.hscInstitution, 'NOTRE DAME COLLEGE');
  assert.equal(me.profile.sscInstitution, 'VIQARUNNISA NOON SCHOOL & COLLEGE');
  assert.deepEqual(me.profile.targetSelections, payload.targetSelections);

  for (const [label, phoneInput] of [
    ['10-digit missing zero', '1712345678'],
    ['double zero after 880', '+880 017-1234-5678'],
    ['Bangla numerals', '০১৭১২৩৪৫৬৭৮'],
    ['international E.164', '+1 415 555 1234'],
  ]) {
    const r = await identity.app.inject({
      method: 'PUT',
      url: '/api/v2/me/profile',
      headers: { authorization: `Bearer ${learnerTok}`, 'content-type': 'application/json' },
      payload: {
        ...payload,
        name: 'A'.repeat(59) + '🚀' + 'B'.repeat(10),
        districtName: 'D'.repeat(59) + '🚀',
        phone: phoneInput,
        collegeId: null,
        analyticsConsent: null,
        locale: null,
      },
    });
    assert.equal(r.statusCode, 200, `expected 200 for ${label}, got ${r.body}`);
  }

  const badPhone = await identity.app.inject({
    method: 'PUT',
    url: '/api/v2/me/profile',
    headers: { authorization: `Bearer ${learnerTok}`, 'content-type': 'application/json' },
    payload: { ...payload, phone: 'not-a-phone' },
  });
  assert.equal(badPhone.statusCode, 400);
});
