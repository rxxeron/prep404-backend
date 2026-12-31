// Granular per-user staff permissions, upcoming university exam cycles/blueprints, and topic-curated exam scheduling.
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
import { createIdentity } from '../services/identity/src/app.ts';
import { createContent } from '../services/content/src/app.ts';
import { piiFromEnv } from '../packages/platform/src/pii.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const kv = memoryKv();
const rawVerify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const verify = staffChecked(rawVerify, (k) => kv.get(k));
const pii = piiFromEnv({});

const signStaffToken = (sub: string, staffRole: string, version: number) =>
  new SignJWT({ app_metadata: { prep404_staff_role: staffRole, prep404_staff_version: version } })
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
let identity: any, content: any;

const SUPER = randomUUID();
const LEAD = randomUUID();
const OPS_STAFF = randomUUID();
let superTok: string;
let leadTok: string;
let opsTok: string;

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  dbs.identity = pgliteDb(lite, 'identity');
  dbs.content = pgliteDb(lite, 'content');
  identity = createIdentity({ db: dbs.identity, verify, bus, kv, pii });
  content = createContent({ db: dbs.content, verify });

  for (const [id, mail] of [[SUPER, 'super@prep404.app'], [LEAD, 'lead@prep404.app'], [OPS_STAFF, 'ops@prep404.app']] as const) {
    await lite.query(`INSERT INTO identity.users (id, email_enc, email_lookup) VALUES ($1, $2, $3)`, [
      id,
      pii.seal(mail, 'email'),
      pii.lookup(mail, 'email'),
    ]);
  }
  await lite.exec(`
    INSERT INTO identity.staff_members (user_id, role, is_active, token_version) VALUES
      ('${SUPER}', 'super_admin', true, 1),
      ('${LEAD}', 'content_lead', true, 1),
      ('${OPS_STAFF}', 'question_setter', true, 1);
    INSERT INTO content.subjects (code, name) VALUES ('physics', 'Physics');
    INSERT INTO content.chapters (subject_id, code, name) VALUES (1, 'kinematics', 'Kinematics');
    INSERT INTO content.topics (chapter_id, code, name) VALUES (1, 'motion', '1D Motion');
    INSERT INTO content.exam_categories VALUES ('university_mock', 'University Mock', 'catalog', true, 1, 0);
  `);
  await identity.syncStaffState();

  [superTok, leadTok, opsTok] = await Promise.all([
    signStaffToken(SUPER, 'super_admin', 1),
    signStaffToken(LEAD, 'content_lead', 1),
    signStaffToken(OPS_STAFF, 'question_setter', 1),
  ]);

  // Seed 2 approved physics questions in topic 1
  for (let i = 1; i <= 2; i++) {
    const q = await call(content.app, 'POST', '/api/v2/management/questions', leadTok, {
      stem: `Velocity question ${i}`,
      topicId: 1,
      options: [
        { body: '10 m/s', isCorrect: true },
        { body: '20 m/s', isCorrect: false },
        { body: '30 m/s', isCorrect: false },
        { body: '40 m/s', isCorrect: false },
      ],
    });
    assert.equal(q.status, 201);
    await call(content.app, 'POST', `/api/v2/management/questions/${q.body.id}/review`, superTok, { decision: 'approve', version: 1 });
  }
  await relayOnce(dbs.content, bus);
});

test('admin grants granular staff permissions, staff schedules university blueprints & topic-curated exams', async () => {
  // Initially question_setter cannot edit blueprints or read platform stats
  assert.equal((await call(content.app, 'PUT', '/api/v2/management/blueprints/pre-check', opsTok, {
    name: 'Unauthorized check',
    sections: [{ subjectCode: 'physics', count: 1 }],
  })).status, 403);
  assert.equal((await call(identity.app, 'GET', '/api/v2/management/stats', opsTok)).status, 403);

  // Admin grants blueprints + exams + stats (and excludes questions)
  const grant = await call(identity.app, 'PUT', `/api/v2/management/staff/${OPS_STAFF}`, superTok, {
    role: 'question_setter',
    active: true,
    permissions: ['blueprints', 'exams', 'stats'],
  });
  assert.equal(grant.status, 200);
  assert.deepEqual(grant.body.effectivePermissions, ['blueprints', 'exams', 'stats']);

  const refreshedOpsTok = await signStaffToken(OPS_STAFF, 'question_setter', grant.body.tokenVersion);

  const me = await call(identity.app, 'GET', '/api/v2/staff/me', refreshedOpsTok);
  assert.equal(me.status, 200);
  assert.equal(me.body.isStaff, true);
  assert.deepEqual(me.body.permissions, ['blueprints', 'exams', 'stats']);

  // Excluded module is now forbidden even though base role is question_setter
  assert.equal((await call(content.app, 'GET', '/api/v2/management/questions', refreshedOpsTok)).status, 403);

  // Granted modules work: upserting university, cycle (semester/requirements/questionTypes), blueprint, curated-topic exam & reading stats
  const uni = await call(content.app, 'PUT', '/api/v2/management/catalog/institutions/NSU', refreshedOpsTok, {
    name: 'North South University',
    kind: 'private_university',
    website: 'https://www.northsouth.edu',
  });
  assert.equal(uni.status, 200);

  const cyc = await call(content.app, 'PUT', '/api/v2/management/catalog/institutions/NSU/cycles', refreshedOpsTok, {
    label: 'Spring 2027 Intake',
    semester: 'Spring 2027',
    examDate: '2027-01-22',
    sourceUrl: 'https://admissions.northsouth.edu/undergraduate',
    requirements: { minSscGpa: 3.5, minHscGpa: 3.5, calculatorAllowed: false },
    questionTypes: [{ type: 'MCQ', count: 50, marks: 50 }, { type: 'Short Essay', count: 2, marks: 30 }],
  });
  assert.equal(cyc.status, 200);

  const bp = await call(content.app, 'PUT', '/api/v2/management/blueprints/nsu-spring-27', refreshedOpsTok, {
    name: 'NSU Spring 2027 Admission Blueprint',
    semester: 'Spring 2027',
    description: 'Undergraduate admission written + MCQ pattern',
    requirements: { minCombinedGpa: 7.5 },
    questionTypes: [{ type: 'MCQ', count: 50, marks: 50 }],
    sections: [{ subjectCode: 'physics', count: 2 }],
  });
  assert.equal(bp.status, 200);
  assert.equal(bp.body.semester, 'Spring 2027');

  const now = Date.now();
  const exam = await call(content.app, 'POST', '/api/v2/management/exams', refreshedOpsTok, {
    slug: 'phy-topic-curated-1',
    title: 'Physics Kinematics Curated Mock',
    categorySlug: 'university_mock',
    institutionCode: 'NSU',
    opensAt: new Date(now + 60_000).toISOString(),
    closesAt: new Date(now + 3_600_000).toISOString(),
    durationSec: 900,
    topicIds: [1],
    questionCount: 2,
  });
  assert.equal(exam.status, 201);

  const pub = await call(content.app, 'POST', `/api/v2/management/exams/${exam.body.id}/publish`, refreshedOpsTok);
  assert.equal(pub.status, 200);
  assert.equal(pub.body.items, 2);

  const stats = await call(identity.app, 'GET', '/api/v2/management/stats', refreshedOpsTok);
  assert.equal(stats.status, 200);
});
