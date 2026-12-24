// 24 Dec, live: the list of subjects took over 10 seconds and failed. It counted the questions topic by topic and read almost all of them.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { pgliteDb } from '../packages/platform/src/db.ts';
import { createContent } from '../services/content/src/app.ts';

let lite: PGlite; let app: ReturnType<typeof createContent>['app'];
before(async () => {
  lite = new PGlite({ extensions: { btree_gist } }); const dir = new URL('../db/migrations/', import.meta.url);
  for (const f of readdirSync(dir).sort()) await lite.exec(readFileSync(new URL(f, dir), 'utf8'));
  // the rules for approving a question are tested elsewhere; here only the numbers matter
  await lite.exec(`SET session_replication_role = replica; SET search_path = content; DELETE FROM topics; DELETE FROM chapters; DELETE FROM subjects;
    INSERT INTO subjects (id, code, name) OVERRIDING SYSTEM VALUE VALUES (101, 'algebra', 'Algebra'), (102, 'botany', 'Botany'), (103, 'civics', 'Civics');
    INSERT INTO chapters (id, subject_id, code, name) OVERRIDING SYSTEM VALUE VALUES (1001, 101, 'a1', 'One'), (1002, 101, 'a2', 'Two'), (1003, 102, 'b1', 'Leaves');
    INSERT INTO topics (id, chapter_id, code, name) OVERRIDING SYSTEM VALUE VALUES (5001, 1001, 't1', 'First'), (5002, 1001, 't2', 'Second'), (5003, 1002, 't3', 'Third'), (5004, 1003, 't4', 'Green');
    INSERT INTO questions (stem, topic_id, content_hash, created_by, status, approved_version)
      SELECT 'q' || n, topic, decode(md5(n::text), 'hex'), gen_random_uuid(), status::question_status, version FROM (VALUES
        (1, 5001, 'approved', 1), (2, 5001, 'approved', 2), (3, 5001, 'draft', NULL), (4, 5003, 'approved', NULL), (5, 5003, 'retired', 1), (6, 5003, 'approved', 1)) v(n, topic, status, version);
    SET session_replication_role = origin; ANALYZE;`);
  app = createContent({ db: pgliteDb(lite, 'content'), verify: async () => { throw new Error('nobody signs in here'); } }).app;
});

test('every subject has its chapters, topics and questions counted once, also one with nothing in it', async () => {
  const { subjects } = (await app.inject('/api/v2/curriculum/subjects')).json();
  assert.deepEqual(subjects, [
    { id: 101, code: 'algebra', slug: 'algebra', name: 'Algebra', chapters: 2, topics: 3, approved_questions: 3, total_questions: 6 },
    { id: 102, code: 'botany', slug: 'botany', name: 'Botany', chapters: 1, topics: 1, approved_questions: 0, total_questions: 0 },
    { id: 103, code: 'civics', slug: 'civics', name: 'Civics', chapters: 0, topics: 0, approved_questions: 0, total_questions: 0 }], 'approved without a version is not for learners yet');
  const { tree } = (await app.inject('/api/v2/curriculum/tree')).json();
  assert.deepEqual(tree.map((s: any) => s.chapters.map((c: any) => c.topics.map((t: any) => [t.name, t.approvedQuestions, t.totalQuestions]))),
    [[[['First', 2, 3], ['Second', 0, 0]], [['Third', 2, 3]]], [[['Green', 0, 0]]], []]);
});

test('counting the questions never reads the questions themselves', async () => {
  await lite.exec(`SET enable_seqscan = off;`);
  const plan = JSON.stringify((await lite.query(`EXPLAIN (FORMAT JSON) SELECT topic_id, count(*), count(*) FILTER (WHERE status = 'approved' AND approved_version IS NOT NULL) FROM content.questions GROUP BY topic_id`)).rows);
  assert.match(plan, /"Index Only Scan".*"questions_counts"/); await lite.exec(`SET enable_seqscan = on;`);
});
