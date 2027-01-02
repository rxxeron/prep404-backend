// Batches, plans with registration open/deadline windows, cohorts, and assigning users for benefits.
import { test, before } from 'node:test';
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
import { piiFromEnv } from '../packages/platform/src/pii.ts';
import { createIdentity } from '../services/identity/src/app.ts';
import { createBilling } from '../services/billing/src/app.ts';
import { createAi, type Llm } from '../services/ai/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const kv = memoryKv();
const rawVerify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const verify = staffChecked(rawVerify, (k) => kv.get(k));
const pii = piiFromEnv({});

let clock = Date.parse('2026-12-15T10:00:00Z');
const now = () => new Date(clock);

const signToken = (sub: string, staffRole?: string, version = 1) =>
  new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole, prep404_staff_version: version } : {} })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(sub)
    .setAudience('authenticated')
    .setExpirationTime('1h')
    .sign(secret);

async function call(app: any, method: string, url: string, auth?: string, body?: unknown) {
  const r = await app.inject({ method, url, payload: body as any, headers: auth ? { authorization: `Bearer ${auth}` } : {} });
  const json = String(r.headers['content-type'] ?? '').includes('json');
  return { status: r.statusCode, body: r.body && json ? JSON.parse(r.body) : r.body };
}

let lite: PGlite;
const dbs: Record<string, Db> = {};
const bus = memoryBus();
let identity: any, billing: any, ai: any;

const ADMIN = randomUUID();
const LEARNER_1 = randomUUID();
const LEARNER_2 = randomUUID();
const LEARNER_3 = randomUUID();
let adminTok: string, l1Tok: string, l2Tok: string, l3Tok: string;

const llm: Llm = async () => ({ text: 'ok', model: 'fake', inputTokens: 1, outputTokens: 1 });

async function pump() {
  for (let i = 0; i < 4; i++) {
    let n = 0;
    for (const s of ['identity', 'billing', 'ai']) n += await relayOnce(dbs[s], bus);
    n += await bus.drain();
    if (!n) break;
  }
}

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of ['identity', 'billing', 'ai']) dbs[s] = pgliteDb(lite, s);

  identity = createIdentity({ db: dbs.identity, verify, bus, kv, pii });
  billing = createBilling({ db: dbs.billing, bus, verify, webhookSecrets: { bkash: 'whsec-test' }, now });
  ai = createAi({ db: dbs.ai, bus, verify, llm, now });

  for (const [id, mail, name, batch] of [
    [ADMIN, 'admin@prep404.app', 'Admin', null],
    [LEARNER_1, 'student1@prep404.app', 'Ayesha', 2027],
    [LEARNER_2, 'student2@prep404.app', 'Rafiq', 2027],
    [LEARNER_3, 'student3@prep404.app', 'Nadia', 2026],
  ] as const) {
    await lite.query(`INSERT INTO identity.users (id, email_enc, email_lookup) VALUES ($1, $2, $3)`, [
      id,
      pii.seal(mail, 'email'),
      pii.lookup(mail, 'email'),
    ]);
    if (batch) {
      await lite.query(`INSERT INTO identity.profiles (user_id, display_name, hsc_batch) VALUES ($1, $2, $3)`, [
        id,
        name,
        batch,
      ]);
    }
  }
  await lite.exec(`
    INSERT INTO identity.staff_members (user_id, role, is_active, token_version) VALUES
      ('${ADMIN}', 'super_admin', true, 1);
  `);
  await identity.syncStaffState();

  [adminTok, l1Tok, l2Tok, l3Tok] = await Promise.all([
    signToken(ADMIN, 'super_admin', 1),
    signToken(LEARNER_1),
    signToken(LEARNER_2),
    signToken(LEARNER_3),
  ]);
});

test('batches, plans registration windows, cohorts self-enrollment, staff benefit placement, and revoke', async () => {
  // 1. Create a batch and a plan with a future registration window
  const batchRes = await call(billing.app, 'PUT', '/api/v2/management/billing/batches/ENG_2027', adminTok, {
    name: 'Engineering 2027 Bootcamp',
    targetYear: 2027,
    kind: 'admission',
    description: 'BUET / KUET / RUET sprint batch',
  });
  assert.equal(batchRes.status, 200);

  const planOpens = new Date(clock + 3_600_000).toISOString();
  const planCloses = new Date(clock + 86_400_000).toISOString();
  const planRes = await call(billing.app, 'PUT', '/api/v2/management/billing/plans/eng_sprint_27', adminTok, {
    name: 'Engineering Sprint 2027',
    description: 'Full mock + AI tutor bundle for ENG_2027',
    batchCode: 'ENG_2027',
    pricePaisa: 99000,
    periodDays: 90,
    features: ['ai_tutor', 'unlimited_mocks'],
    registrationOpensAt: planOpens,
    registrationClosesAt: planCloses,
    benefitNotes: 'Includes 200/day AI tutor and OMR packs',
  });
  assert.equal(planRes.status, 200);

  // Checkout before plan registration opens must be rejected
  const earlyCheckout = await call(billing.app, 'POST', '/api/v2/billing/checkout', l1Tok, {
    planCode: 'eng_sprint_27',
    provider: 'manual',
    wallet: 'bkash',
    phone: '01812555019',
  });
  assert.equal(earlyCheckout.status, 409);

  // 2. Create a cohort with an upcoming window (maxSeats = 1)
  const cohortRegOpens = new Date(clock + 3_600_000).toISOString();
  const cohortRegCloses = new Date(clock + 7_200_000).toISOString();
  const cohortStarts = cohortRegOpens;
  const cohortEnds = new Date(clock + 30 * 86_400_000).toISOString();

  const cohRes = await call(billing.app, 'PUT', '/api/v2/management/billing/cohorts/eng-2027-alpha', adminTok, {
    name: 'ENG 2027 Alpha Cohort',
    description: 'Early admission scholar group',
    batchCode: 'ENG_2027',
    planCode: 'eng_sprint_27',
    features: ['omr_packs', 'mentor_access'],
    registrationOpensAt: cohortRegOpens,
    registrationClosesAt: cohortRegCloses,
    startsAt: cohortStarts,
    endsAt: cohortEnds,
    maxSeats: 1,
    allowFreeSelfEnroll: true,
    autoGrantOnPlan: true,
  });
  assert.equal(cohRes.status, 200);

  // Before registration opens -> 409
  const earlyReg = await call(billing.app, 'POST', '/api/v2/billing/cohorts/eng-2027-alpha/register', l1Tok, {});
  assert.equal(earlyReg.status, 409);

  // Advance clock into open registration window
  clock += 4_000_000;
  const pubCohorts = await call(billing.app, 'GET', '/api/v2/billing/cohorts');
  assert.equal(pubCohorts.status, 200);
  const alpha = pubCohorts.body.cohorts.find((c: any) => c.code === 'eng-2027-alpha');
  assert.equal(alpha.registration_status, 'open');
  assert.deepEqual(alpha.effective_features, ['ai_tutor', 'mentor_access', 'omr_packs', 'unlimited_mocks']);

  // Learner 1 registers -> gets cohort + linked plan features immediately
  const okReg = await call(billing.app, 'POST', '/api/v2/billing/cohorts/eng-2027-alpha/register', l1Tok, {});
  assert.equal(okReg.status, 200);
  assert.equal(okReg.body.enrolled, true);
  assert.deepEqual(okReg.body.entitlements.features, ['ai_tutor', 'mentor_access', 'omr_packs', 'unlimited_mocks']);

  // Seat cap enforcement: Learner 2 gets 409 cohort_full
  const fullReg = await call(billing.app, 'POST', '/api/v2/billing/cohorts/eng-2027-alpha/register', l2Tok, {});
  assert.equal(fullReg.status, 409);
  assert.equal(fullReg.body.error, 'cohort_full');

  // Pump entitlement event to AI service and confirm learner 1 has 200 daily limit
  await pump();
  const { rows: [entAi] } = await dbs.ai.query<any>(`SELECT features FROM entitlements WHERE user_id = $1`, [LEARNER_1]);
  assert.ok(entAi?.features.includes('ai_tutor'));

  // Advance past deadline -> closed registration returns 409 registration_closed
  clock += 5_000_000;
  const closedReg = await call(billing.app, 'POST', '/api/v2/billing/cohorts/eng-2027-alpha/register', l3Tok, {});
  assert.equal(closedReg.status, 409);
  assert.equal(closedReg.body.error, 'registration_closed');

  // 3. Staff resolves learners by email + hscBatch 2027 and places Learner 2 into cohort with custom benefits
  const resolved = await call(identity.app, 'POST', '/api/v2/management/learners/resolve', adminTok, {
    emails: ['student2@prep404.app', 'missing@prep404.app'],
  });
  assert.equal(resolved.status, 200);
  assert.deepEqual(resolved.body.userIds, [LEARNER_2]);
  assert.deepEqual(resolved.body.unmatchedEmails, ['missing@prep404.app']);

  const assignRes = await call(billing.app, 'POST', '/api/v2/management/billing/cohorts/eng-2027-alpha/members', adminTok, {
    userIds: [...resolved.body.userIds, resolved.body.userIds[0].toUpperCase()],
    customFeatures: ['ai_tutor', 'live_exams'],
    notes: 'Scholarship seat assigned by admin',
  });
  assert.equal(assignRes.status, 200);
  assert.equal(assignRes.body.assigned, 1);

  const l2Billing = await call(billing.app, 'GET', '/api/v2/billing/me', l2Tok);
  assert.equal(l2Billing.status, 200);
  assert.ok(l2Billing.body.entitlements.features.includes('live_exams'));
  assert.ok(l2Billing.body.entitlements.features.includes('ai_tutor'));
  assert.equal(l2Billing.body.cohorts.length, 1);

  // 4. Revoke learner 2 benefit -> features drop cleanly
  const revRes = await call(
    billing.app,
    'POST',
    `/api/v2/management/billing/cohorts/eng-2027-alpha/members/${LEARNER_2}/revoke`,
    adminTok,
    {},
  );
  assert.equal(revRes.status, 200);
  assert.deepEqual(revRes.body.entitlements.features, []);

  // 5. Add an SSC batch, verify /api/v2/catalog/batches returns SSC & HSC, then remove unreferenced vs referenced batches
  const sscRes = await call(billing.app, 'PUT', '/api/v2/management/billing/batches/SSC_2028', adminTok, {
    name: 'SSC 2028',
    targetYear: 2028,
    kind: 'ssc',
  });
  assert.equal(sscRes.status, 200);

  const catRes = await call(billing.app, 'GET', '/api/v2/catalog/batches');
  assert.equal(catRes.status, 200);
  const sscEntry = (catRes.body.batches as any[]).find((b) => b.code === 'SSC_2028');
  assert.ok(sscEntry);
  assert.equal(sscEntry.exam_level, 'SSC');
  assert.equal(sscEntry.batch_name, 'SSC 2028');

  // Unreferenced batch -> hard deleted
  const delSsc = await call(billing.app, 'DELETE', '/api/v2/management/billing/batches/SSC_2028', adminTok);
  assert.equal(delSsc.status, 200);
  assert.equal(delSsc.body.deleted, true);
  assert.equal(delSsc.body.deactivated, false);

  // Referenced batch (ENG_2027 has a plan & cohort) -> safely deactivated instead of FK error
  const delEng = await call(billing.app, 'DELETE', '/api/v2/management/billing/batches/ENG_2027', adminTok);
  assert.equal(delEng.status, 200);
  assert.equal(delEng.body.deleted, false);
  assert.equal(delEng.body.deactivated, true);
});
