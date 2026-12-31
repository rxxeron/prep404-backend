// Question sets (model tests & past papers) and shared reading/cloze passages.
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
let contentDb: Db;
let content: ReturnType<typeof createContent>;
let lead: string, setter: string, learner: string;
const approvedQs: string[] = [];
let draftQ: string;

async function call(method: string, url: string, auth?: string, body?: unknown) {
  const r = await content.app.inject({
    method,
    url,
    payload: body as any,
    headers: auth ? { authorization: `Bearer ${auth}` } : {},
  });
  const json = String(r.headers['content-type'] ?? '').includes('json');
  return { status: r.statusCode, body: r.body && json ? JSON.parse(r.body) : r.body };
}

const mcq = (stem: string) => ({
  stem,
  topicId: 1,
  explanation: 'Because physics.',
  options: [1, 2, 3, 4].map((o) => ({ body: `${stem}/${o}`, isCorrect: o === 1 })),
});

before(async () => {
  lite = new PGlite({ extensions: { btree_gist } });
  const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  contentDb = pgliteDb(lite, 'content');
  content = createContent({ db: contentDb, verify });

  [lead, setter, learner] = await Promise.all([
    token(randomUUID(), 'content_lead'),
    token(randomUUID(), 'question_setter'),
    token(randomUUID()),
  ]);

  await lite.exec(`
    INSERT INTO content.subjects (code, name) VALUES ('physics', 'Physics'), ('english', 'English');
    INSERT INTO content.chapters (subject_id, code, name) VALUES (1, 'p1', 'Mechanics');
    INSERT INTO content.topics (chapter_id, code, name) VALUES (1, 't1', 'Kinematics');
    INSERT INTO content.exam_categories VALUES ('weekly_mock', 'Weekly Mock', 'home_hero', true, 1, 0);
  `);

  for (let i = 0; i < 3; i++) {
    const res = await call('POST', '/api/v2/management/questions', setter, mcq(`Approved Q${i}`));
    approvedQs.push(res.body.id);
    await call('POST', `/api/v2/management/questions/${res.body.id}/review`, await token(randomUUID(), 'content_lead'), { decision: 'approve', version: 1 });
  }
  draftQ = (await call('POST', '/api/v2/management/questions', setter, mcq('Draft Q'))).body.id;
});

test('passages: create, list, and enforce staff auth', async () => {
  assert.equal((await call('POST', '/api/v2/management/passages', learner, { kind: 'reading', body: 'Blocked' })).status, 403);

  const created = await call('POST', '/api/v2/management/passages', setter, {
    kind: 'cloze',
    title: 'DU Cloze 2025',
    instructions: 'Fill in the blanks.',
    body: 'Water [1] at 100 degrees Celsius.',
    wordBox: ['boils', 'freezes', 'melts'],
    subjectCode: 'english',
  });
  assert.equal(created.status, 201);
  assert.ok(created.body.id);

  const listed = await call('GET', '/api/v2/management/passages?subjectCode=english', setter);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.items.length, 1);
  assert.equal(listed.body.items[0].title, 'DU Cloze 2025');
  assert.deepEqual(listed.body.items[0].word_box, ['boils', 'freezes', 'melts']);
});

test('question sets: save, filter, count approved questions, and create draft exam', async () => {
  const saved = await call('PUT', '/api/v2/management/question-sets/du-2025-a', setter, {
    title: 'DU A-Unit 2025 Past Paper',
    institutionCode: 'du',
    sourceKind: 'past_paper',
    examYear: 2025,
    status: 'ready',
    sections: [
      { code: 'physics', title: 'Physics', subjectCode: 'physics', questionIds: [approvedQs[0], approvedQs[1], draftQ] },
      { code: 'bonus', title: 'Bonus', subjectCode: 'physics', questionIds: [approvedQs[2]] },
    ],
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.code, 'du-2025-a');
  assert.equal(saved.body.questionCount, 4);

  const listed = await call('GET', '/api/v2/management/question-sets?institution=DU&sourceKind=past_paper', lead);
  assert.equal(listed.status, 200);
  assert.equal(listed.body.items.length, 1);
  assert.equal(listed.body.items[0].question_count, 4);
  assert.equal(listed.body.items[0].approved_count, 3);

  // Question setter cannot create exam (requires exams / content_lead)
  const forbidden = await call('POST', '/api/v2/management/question-sets/du-2025-a/exams', setter, {
    slug: 'du-2025-a-mock',
    categorySlug: 'weekly_mock',
    durationSec: 3600,
  });
  assert.equal(forbidden.status, 403);

  // Content lead creates draft exam — only the 3 approved questions are included
  const createdExam = await call('POST', '/api/v2/management/question-sets/du-2025-a/exams', lead, {
    slug: 'du-2025-a-mock',
    categorySlug: 'weekly_mock',
    durationSec: 3600,
  });
  assert.equal(createdExam.status, 201);
  assert.equal(createdExam.body.itemCount, 3);
  assert.ok(createdExam.body.id);

  // Duplicate slug rejected with 409
  const dup = await call('POST', '/api/v2/management/question-sets/du-2025-a/exams', lead, {
    slug: 'du-2025-a-mock',
    categorySlug: 'weekly_mock',
    durationSec: 3600,
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.body.error, 'slug_taken');

  // Verify sections & items exist in DB
  const { rows: secRows } = await lite.query<any>(`SELECT position, title FROM content.exam_sections WHERE exam_id = $1 ORDER BY position`, [createdExam.body.id]);
  assert.equal(secRows.length, 2);
  assert.equal(secRows[0].title, 'Physics');
  assert.equal(secRows[1].title, 'Bonus');

  const { rows: itemRows } = await lite.query<any>(`SELECT position, section_pos, version FROM content.exam_items WHERE exam_id = $1 ORDER BY position`, [createdExam.body.id]);
  assert.equal(itemRows.length, 3);
  assert.deepEqual(itemRows.map((r: any) => r.section_pos), [1, 1, 2]);
});
