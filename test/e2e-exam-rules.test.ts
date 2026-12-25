// The admission tests of the eight private universities, as the guide and the official pages give them.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { SignJWT, jwtVerify } from 'jose';
import { pgliteDb } from '../packages/platform/src/db.ts';
import { toPrincipal, type Verifier } from '../packages/platform/src/http.ts';
import { createContent } from '../services/content/src/app.ts';

const secret = new TextEncoder().encode('test-secret-test-secret-test-secret!!');
const verify: Verifier = async (t) => toPrincipal((await jwtVerify(t, secret, { audience: 'authenticated' })).payload);
const token = (role?: string) => new SignJWT({ app_metadata: role ? { prep404_staff_role: role } : {} }).setProtectedHeader({ alg: 'HS256' }).setSubject(randomUUID()).setAudience('authenticated').setExpirationTime('1h').sign(secret);
let content: ReturnType<typeof createContent>; let admin: string; let learner: string;
const get = async (url: string) => { const r = await content.app.inject({ method: 'GET', url }); assert.equal(r.statusCode, 200, r.body); return JSON.parse(r.body); };
const put = async (code: string, payload: object, t = admin) => { const r = await content.app.inject({ method: 'PUT', url: `/api/v2/management/admission-exams/${code}`, headers: { authorization: `Bearer ${t}` }, payload }); return { status: r.statusCode, body: JSON.parse(r.body) }; };

before(async () => {
  const lite = new PGlite({ extensions: { btree_gist } }); const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  content = createContent({ db: pgliteDb(lite, 'content'), verify }); admin = await token('admin'); learner = await token();
  await lite.exec(`INSERT INTO content.subjects (code, name) VALUES ('english', 'English'), ('general_mathematics', 'General Mathematics') ON CONFLICT DO NOTHING;
    INSERT INTO content.institutions (code, name, kind) VALUES ('AIUB', 'AIUB', 'private_university') ON CONFLICT DO NOTHING;
    INSERT INTO content.programs (institution_id, slug, name, degree, track) SELECT id, s, s, 'bachelor', 'other' FROM content.institutions, unnest(ARRAY['cis', 'bba']) s WHERE code = 'AIUB' ON CONFLICT DO NOTHING;`);
});

test('the totals are the printed ones', async () => {
  const { exams } = await get('/api/v2/catalog/admission-exams'); const of = (c: string) => exams.find((e: any) => e.code === c);
  assert.equal(new Set(exams.map((e: any) => e.institutionCode)).size, 8);
  for (const [code, minutes, marks] of [['bracu-hum', 60, 60], ['bracu-bba', 90, 75], ['bracu-cse-eng', 110, 85], ['bracu-bio-pharm', 110, 85], ['bracu-arch', 130, 135], ['ewu-flass', 60, 50], ['ewu-fbe', 120, 100],
    ['ewu-fse', 120, 100], ['ewu-bio-pharm', 120, 100], ['ewu-math-ds', 80, 50], ['uiu-sobe', 75, 75], ['uiu-sose', 75, 75], ['uiu-sohss', 75, 75], ['uiu-pharm', 75, 75], ['aust-eng', 105, 320], ['aust-eng-arch', 195, 640],
    ['aust-bba', 105, 100], ['uap-cse', 60, 50], ['uap-ce', 90, 100], ['iub-bio', 90, 70]] as const) assert.deepEqual([code, of(code).minutes, of(code).marks], [code, minutes, marks]);
  assert.equal(of('nsu-unified').timedSections, true); assert.equal(of('nsu-unified').minutes, 150); assert.equal(of('nsu-unified').marks, null, 'marks nobody published stay unknown');
  assert.equal(of('bracu-bba').timedSections, false); assert.equal(of('bracu-bba').calculator, true); assert.equal(of('nsu-unified').calculator, false); assert.equal(of('aust-eng').calculator, null);
  assert.ok(exams.every((e: any) => e.confirmed)); assert.equal(of('aust-eng').questions, null); assert.ok(of('aust-eng').note.includes('does not publish')); assert.equal(of('iub-pharm').questions, 75);
  const programs = exams.flatMap((e: any) => e.programs); assert.equal(new Set(programs).size, programs.length, 'a program sits one test');
  assert.equal(programs.length, 95);
});

test('a learner gets one entry for programs that share a test, and hears which program has none', async () => {
  const r = await get('/api/v2/catalog/admission-exams?programs=AUST_cse,AUST_eee,AIUB_cse,AIUB_bba,aiub_cis,AUST_me');
  assert.deepEqual(r.exams.map((e: any) => e.code), ['aust-eng', 'aiub-fst-fe', 'aiub-bba']); assert.deepEqual(r.unknown, ['aiub_cis']);
  assert.deepEqual((await get('/api/v2/catalog/admission-exams?institution=nsu')).exams.map((e: any) => e.code), ['nsu-arch', 'nsu-unified']);
  assert.deepEqual(await get('/api/v2/catalog/admission-exams?programs='), { exams: [], unknown: [] });
});

test('staff can add or correct a test; what does not add up is refused', async () => {
  const rule = { institutionCode: 'aiub', name: 'AIUB CIS', programs: ['cis'], minutes: 100, source: 'Admission circular', checkedOn: '2026-12-25',
    sections: [{ name: 'Verbal', kind: 'mcq', subjects: ['english'], questions: 25, marks: 50 }, { name: 'Quantitative', kind: 'mcq', subjects: ['general_mathematics'], questions: 25, marks: 50 }] };
  assert.equal((await put('aiub-cis', rule, learner)).status, 403);
  assert.equal((await put('aiub-cis', { ...rule, programs: ['cis', 'bba'] })).body.error, 'program_has_a_test');
  assert.equal((await put('aiub-cis', { ...rule, programs: ['nope'] })).body.error, 'unknown_program');
  assert.equal((await put('aiub-cis', { ...rule, institutionCode: 'XX' })).body.error, 'unknown_institution');
  assert.equal((await put('aiub-cis', { ...rule, sections: [{ ...rule.sections[0], subjects: ['magic'] }] })).body.error, 'unknown_subject');
  assert.equal((await put('aiub-cis', { ...rule, sections: rule.sections.map((s) => ({ ...s, minutes: 60 })) })).body.error, 'time_does_not_add_up');
  const ok = await put('aiub-cis', rule); assert.equal(ok.status, 200, JSON.stringify(ok.body)); assert.deepEqual([ok.body.marks, ok.body.confirmed], [100, true]);
  assert.equal((await put('aiub-cis', { ...rule, openPoints: ['The time is not certain.'] })).body.confirmed, false);
  assert.deepEqual((await get('/api/v2/catalog/admission-exams?programs=AIUB_cis')).unknown, []);
  const call = async (method: 'GET' | 'DELETE', path: string, t: string) => { const r = await content.app.inject({ method, url: `/api/v2/management/admission-exams${path}`, headers: { authorization: `Bearer ${t}` } }); return { status: r.statusCode, body: JSON.parse(r.body) }; };
  assert.equal((await call('GET', '', learner)).status, 403); assert.equal((await call('GET', '', admin)).body.exams.length, 38);
  assert.equal((await call('DELETE', '/aiub-cis', learner)).status, 403); assert.equal((await call('DELETE', '/aiub-cis', admin)).status, 200);
  assert.equal((await call('DELETE', '/aiub-cis', admin)).status, 404); assert.deepEqual((await get('/api/v2/catalog/admission-exams?programs=AIUB_cis')).unknown, ['AIUB_cis']);
});
