// QA, 21 Dec 2026: BRAC tests showed -0.25 negative marking though BRAC has none, because an exam created without a
// value got 0.25. A missing value now means "not stated", and the university's catalog value applies.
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
import { toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { createContent } from '../services/content/src/app.ts';
import { createAssessment } from '../services/assessment/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (sub: string, staffRole?: string) => new SignJWT({ app_metadata: staffRole ? { prep404_staff_role: staffRole } : {} })
  .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setAudience('authenticated').setExpirationTime('1h').sign(secret);

let lite: PGlite; const dbs: Record<string, Db> = {}; const bus = memoryBus();
let content: any, assessment: any, lead: string;
const SVC = ['content', 'assessment'];
async function pump() { for (let i = 0; i < 6; i++) { let n = 0; for (const s of SVC) n += await relayOnce(dbs[s], bus); n += await bus.drain(); if (!n) return; } }
async function call(app: any, method: string, url: string, auth?: string, body?: unknown) {
  const r = await app.inject({ method, url, payload: body as any, headers: auth ? { authorization: `Bearer ${auth}` } : {} });
  return { status: r.statusCode, body: r.body ? JSON.parse(r.body) : null };
}
// one exam per category may be scheduled at a time, so each test exam gets its own hour
let slot = 0;
const window = () => { const at = Date.now() + 3_600_000 * 2 * ++slot;
  return { opensAt: new Date(at).toISOString(), closesAt: new Date(at + 3_600_000).toISOString() }; };
const mcq = (stem: string) => ({ stem, topicId: 1, explanation: 'x', options: [1, 2, 3, 4].map((o) => ({ body: `${stem}/${o}`, isCorrect: o === 1 })) });

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  for (const s of SVC) dbs[s] = pgliteDb(lite, s);
  content = createContent({ db: dbs.content, verify });
  assessment = createAssessment({ db: dbs.assessment, kv: memoryKv(), bus, verify });
  lead = await token(randomUUID(), 'content_lead');
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('english', 'English');
    INSERT INTO content.chapters (subject_id, code, name) VALUES (1, 'e', 'E');
    INSERT INTO content.topics (chapter_id, code, name) VALUES (1, 'e1', 'E1');
    INSERT INTO content.exam_categories VALUES ('model_test', 'Model Test', 'home_hero', true, 1, 0);
    INSERT INTO content.institutions (code, name, kind) VALUES ('BRACU', 'BRAC University', 'private_university'), ('DU', 'University of Dhaka', 'public_university'), ('XYZ', 'Unstated', 'private_university');
    INSERT INTO content.admission_units (institution_id, code, name, exam_format)
      SELECT id, 'SDS', 'Engineering', '{}'::jsonb FROM content.institutions WHERE code = 'BRACU';
    INSERT INTO content.admission_units (institution_id, code, name, exam_format)
      SELECT id, 'KA', 'Science', '{"negative_marking": -0.25}'::jsonb FROM content.institutions WHERE code = 'DU';
    INSERT INTO content.blueprints (code, name, unit_id, updated_by, requirements)
      SELECT 'bracu-cse-eng', 'BRACU Engineering', u.id, gen_random_uuid(), '{"negativeMark": 0}'::jsonb FROM content.admission_units u WHERE u.code = 'SDS';`);
});

async function publishedMark(slug: string, extra: Record<string, unknown>) {
  // each exam gets its own question: an open fixed exam reserves its questions
  const q = (await call(content.app, 'POST', '/api/v2/management/questions', lead, mcq(slug))).body.id;
  await call(content.app, 'POST', `/api/v2/management/questions/${q}/review`, await token(randomUUID(), 'content_lead'), { decision: 'approve', version: 1 });
  const qids = [q];
  const ex = await call(content.app, 'POST', '/api/v2/management/exams', lead,
    { slug, title: slug, categorySlug: 'model_test', ...window(), durationSec: 600, questionIds: qids, ...extra });
  assert.equal(ex.status, 201, JSON.stringify(ex.body));
  const pub = await call(content.app, 'POST', `/api/v2/management/exams/${ex.body.id}/publish`, lead);
  assert.equal(pub.status, 200, JSON.stringify(pub.body));
  await pump();
  const { rows: [p] } = await lite.query<any>(`SELECT negative_mark FROM assessment.exam_projection WHERE exam_id = $1`, [ex.body.id]);
  const { rows: [c] } = await lite.query<any>(`SELECT negative_mark FROM content.exams WHERE id = $1`, [ex.body.id]);
  return { shown: Number(p.negative_mark), stored: c.negative_mark };
}

test('a BRAC test created without a negative mark uses BRAC\'s catalog value, 0, not 0.25', async () => {
  const r = await publishedMark('bracu-model-1', { institutionCode: 'BRACU', unitCode: 'SDS' });
  assert.equal(r.stored, null, 'stored as not stated');
  assert.equal(r.shown, 0);
});

test('the unit\'s stated negative marking applies when the exam states none', async () => {
  assert.equal((await publishedMark('du-ka-model', { institutionCode: 'DU', unitCode: 'KA' })).shown, 0.25);
});

test('nothing stated anywhere means no penalty, and a value set on the exam wins', async () => {
  assert.equal((await publishedMark('xyz-model', { institutionCode: 'XYZ' })).shown, 0);
  assert.equal((await publishedMark('bracu-explicit', { institutionCode: 'BRACU', unitCode: 'SDS', negativeMark: 0.5 })).shown, 0.5);
});
