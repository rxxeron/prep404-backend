// Validates the v2 schema on a real Postgres (PGlite, in-process): migrations apply, service schemas
// are isolated, invariants hold under adversarial writes, and hot queries use indexes at load-test scale.
import { PGlite } from '@electric-sql/pglite';
import { btree_gist } from '@electric-sql/pglite/contrib/btree_gist';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';

const USERS = Number(process.env.VALIDATE_USERS ?? 20_000);
const db = new PGlite({ extensions: { btree_gist } });
const lines: string[] = []; let failures = 0;
const ok = (name: string, pass: boolean, detail = '') => {
  if (!pass) failures++; const l = `| ${pass ? 'PASS' : '**FAIL**'} | ${name} | ${detail.replace(/\|/g, '\\|')} |`;
  lines.push(l); console.log(l);
};
const mustFail = async (name: string, sql: string, code: string) => {
  try { await db.exec(`BEGIN; ${sql}; COMMIT;`); ok(name, false, 'statement succeeded'); }
  catch (e: any) { await db.exec('ROLLBACK').catch(() => {}); ok(name, e.code === code, `rejected with ${e.code}: ${String(e.message).slice(0, 90)}`); }
};

// 1. migrations
const dir = new URL('./migrations/', import.meta.url);
for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
  const t = Date.now(); await db.exec(readFileSync(new URL(f, dir), 'utf8')); await db.exec('SET search_path = public');
  ok(`migration ${f} applies`, true, `${Date.now() - t} ms`);
}

// 2. isolation: no foreign key may cross a service schema
const cross = await db.query<{ n: number }>(`
  SELECT count(*)::int n FROM pg_constraint c
  JOIN pg_class a ON a.oid = c.conrelid JOIN pg_namespace na ON na.oid = a.relnamespace
  JOIN pg_class b ON b.oid = c.confrelid JOIN pg_namespace nb ON nb.oid = b.relnamespace
  WHERE c.contype = 'f' AND na.nspname <> nb.nspname`);
ok('no cross-schema foreign keys', cross.rows[0].n === 0, `${cross.rows[0].n} found`);
// information_schema.usage_privileges has no schemas: ask has_schema_privilege for every role × other service schema
const grants = await db.query<{ n: number }>(`
  SELECT count(*)::int n FROM pg_roles r CROSS JOIN pg_namespace n
  WHERE r.rolname LIKE 'svc\\_%' AND n.nspname IN ('identity','content','assessment','battle','progress','billing','ai','community')
    AND 'svc_' || n.nspname <> r.rolname AND has_schema_privilege(r.oid, n.oid, 'USAGE')`);
ok('each service role can use only its own schema', grants.rows[0].n === 0, `${grants.rows[0].n} foreign grants`);
const outboxes = await db.query<{ n: number }>(`SELECT count(*)::int n FROM pg_tables WHERE tablename = 'outbox'`);
ok('every service schema has an outbox', outboxes.rows[0].n === 8, `${outboxes.rows[0].n}/8`);
const SVC_SCHEMAS = `('identity','content','assessment','battle','progress','billing','ai','community')`;
// every foreign key has an index that starts with its columns (deletes and joins on the parent stay fast)
const unindexed = await db.query<{ fk: string }>(`
  SELECT c.conrelid::regclass || '(' || array_to_string(ARRAY(SELECT attname FROM pg_attribute WHERE attrelid = c.conrelid AND attnum = ANY(c.conkey)), ',') || ')' fk
  FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
  WHERE c.contype = 'f' AND NOT t.relispartition
    AND NOT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid AND (i.indkey::int2[])[0:cardinality(c.conkey) - 1] @> c.conkey::int2[]
                    AND (i.indkey::int2[])[0:cardinality(c.conkey) - 1] <@ c.conkey::int2[])`);
ok('every foreign key is indexed', unindexed.rows.length === 0, unindexed.rows.length ? unindexed.rows.map((r) => r.fk).join(', ') : 'all indexed');
const nopk = await db.query<{ t: string }>(`SELECT n.nspname || '.' || c.relname t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND n.nspname IN ${SVC_SCHEMAS}
    AND NOT EXISTS (SELECT 1 FROM pg_constraint k WHERE k.conrelid = c.oid AND k.contype = 'p')`);
ok('every table has a primary key', nopk.rows.length === 0, nopk.rows.map((r) => r.t).join(', ') || 'all have one');
const notValid = await db.query<{ n: number }>(`SELECT count(*)::int n FROM pg_constraint WHERE NOT convalidated`);
ok('no NOT VALID constraints', notValid.rows[0].n === 0, `${notValid.rows[0].n} found`);
// nothing in a service schema is reachable by PUBLIC (and so not by Supabase's anon/authenticated roles)
const publicReach = await db.query<{ n: number }>(`SELECT count(*)::int n FROM information_schema.role_table_grants
  WHERE table_schema IN ${SVC_SCHEMAS} AND grantee IN ('PUBLIC', 'anon', 'authenticated')`);
const publicSchema = await db.query<{ n: number }>(`SELECT count(*)::int n FROM pg_namespace WHERE nspname IN ${SVC_SCHEMAS} AND has_schema_privilege('public', oid, 'USAGE')`);
ok('service schemas are not reachable by PUBLIC / anon / authenticated', publicReach.rows[0].n + publicSchema.rows[0].n === 0,
  `${publicReach.rows[0].n} table grants, ${publicSchema.rows[0].n} schemas usable`);

// 3. seed at scale
const t0 = Date.now();
await db.exec(`
  INSERT INTO content.subjects (code, name) SELECT 's' || g, 'Subject ' || g FROM generate_series(1, 6) g;
  INSERT INTO content.chapters (subject_id, code, name) SELECT s.id, 'c' || g, 'Chapter ' || g FROM content.subjects s, generate_series(1, 12) g;
  INSERT INTO content.topics (chapter_id, code, name) SELECT c.id, 't' || g, 'Topic ' || g FROM content.chapters c, generate_series(1, 5) g;
  INSERT INTO content.questions (stem, topic_id, content_hash, created_by)
    SELECT 'Q' || g, (SELECT id FROM content.topics ORDER BY id OFFSET (g % 360) LIMIT 1),
           sha256(('Q' || g)::bytea), '00000000-0000-0000-0000-000000000001'
    FROM generate_series(1, 5000) g;
  INSERT INTO content.question_options (question_id, position, body, is_correct)
    SELECT q.id, p, 'opt ' || p, p = 1 + (abs(hashtext(q.id::text)) % 4) FROM content.questions q, generate_series(1, 4) p;
  UPDATE content.questions SET status = 'approved';
  INSERT INTO content.question_versions (question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, approved_by)
    SELECT q.id, 1, q.topic_id, 's1', q.difficulty, q.stem,
      (SELECT jsonb_agg(jsonb_build_object('pos', position, 'body', body) ORDER BY position) FROM content.question_options WHERE question_id = q.id),
      (SELECT position FROM content.question_options WHERE question_id = q.id AND is_correct), q.created_by FROM content.questions q;
  UPDATE content.questions SET approved_version = 1;
  INSERT INTO content.exam_categories VALUES ('daily_live', 'Daily Live', 'home_hero', true, 1, 0);
  INSERT INTO content.exams (slug, title, category_slug, institution_code, status, opens_at, closes_at, duration_sec, created_by)
    VALUES ('du-ka-001', 'DU KA Daily', 'daily_live', 'DU', 'scheduled', '2026-12-11 08:00+06', '2026-12-11 09:00+06', 3600, '00000000-0000-0000-0000-000000000001');
  INSERT INTO content.exam_sections SELECT id, 1, 'All' FROM content.exams;
  INSERT INTO content.exam_items (exam_id, position, section_pos, question_id, version) SELECT e.id, row_number() OVER (), 1, q.id, 1 FROM content.exams e, (SELECT id FROM content.questions LIMIT 100) q;

  INSERT INTO assessment.question_versions (question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, is_current)
    SELECT question_id, version, topic_id, subject_code, difficulty, stem, options, correct_option, true FROM content.question_versions;
  INSERT INTO assessment.exam_projection (exam_id, version, slug, title, category_slug, institution_code, is_ranked, max_attempts, status,
      opens_at, closes_at, duration_sec, marks_per_correct, negative_mark, item_count, shuffle_options)
    SELECT id, 1, slug, title, category_slug, institution_code, true, 1, 'live', opens_at, closes_at, duration_sec, 1, 0.25, 100, false FROM content.exams;
  INSERT INTO assessment.exam_items SELECT exam_id, 1, position, question_id, version FROM content.exam_items;

  INSERT INTO identity.users (id, email_enc, email_lookup, status)
    SELECT gen_random_uuid(), sha512(('e' || g)::bytea), sha256(('u' || g)::bytea), 'active' FROM generate_series(1, ${USERS}) g;
`);
// one graded ranked attempt per user + 3 practice attempts for 10% of users, answers as compact arrays
await db.exec(`
  CREATE TEMP TABLE seed_attempts AS
    SELECT gen_random_uuid() id, e.exam_id, u.id user_id, (n = 0) ranked,
           timestamptz '2026-12-11 08:00+06' + (random() * interval '50 min') started
    FROM identity.users u, assessment.exam_projection e, generate_series(0, 3) n
    WHERE n = 0 OR abs(hashtext(u.id::text)) % 10 = 0;
  INSERT INTO assessment.attempt_guards (attempt_id, exam_id, user_id, started_at, is_ranked, idempotency_key)
    SELECT id, exam_id, user_id, started, ranked, md5(id::text) FROM seed_attempts;
  INSERT INTO assessment.attempts (id, exam_id, exam_version, user_id, status, is_ranked, started_at, deadline_at,
      submitted_at, graded_at, answers, answer_ms, correct_count, wrong_count, skipped_count, score, idempotency_key)
    SELECT id, exam_id, 1, user_id, 'graded', ranked, started, started + interval '1 hour', started + interval '55 min',
           started + interval '55 min',
           (SELECT array_agg((floor(random() * 5))::smallint) FROM generate_series(1, 100) WHERE id IS NOT NULL),
           (SELECT array_agg((random() * 60000)::int) FROM generate_series(1, 100) WHERE id IS NOT NULL),
           60, 30, 10, 52.5 + (random() * 40)::numeric(4,1), md5(id::text)
    FROM seed_attempts;
  -- fixed attempts keep no paper rows; 10% of learners also took a drawn (dynamic) paper
  INSERT INTO assessment.attempt_papers SELECT s.id, s.started, i.position, i.question_id, i.version FROM seed_attempts s JOIN assessment.exam_items i ON i.exam_id = s.exam_id WHERE NOT s.ranked;
  INSERT INTO progress.notifications (user_id, kind, title, body)
    SELECT user_id, 'attempt_graded', 'Result ready', 'Your score is in' FROM seed_attempts;
  INSERT INTO progress.mistake_vault (user_id, question_id, version, topic_id, kind)
    SELECT DISTINCT ON (s.user_id, i.question_id) s.user_id, i.question_id, i.version, v.topic_id, 'wrong'
    FROM seed_attempts s JOIN assessment.exam_items i ON i.position <= 20 JOIN assessment.question_versions v USING (question_id, version) WHERE s.ranked;
  INSERT INTO assessment.outbox (topic, aggregate_id, payload, published_at)
    SELECT 'attempt.graded', id, '{}', CASE WHEN random() < 0.999 THEN now() END FROM seed_attempts;
  ANALYZE;
`);
const counts = await db.query<any>(`SELECT (SELECT count(*) FROM assessment.attempts)::int attempts,
  (SELECT count(*) FROM content.questions)::int questions, (SELECT count(*) FROM progress.mistake_vault)::int vault,
  (SELECT sum(pg_total_relation_size(c.oid)) FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid WHERE i.inhparent = 'assessment.attempts'::regclass)::bigint bytes,
  (SELECT sum(pg_total_relation_size(c.oid)) FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid WHERE i.inhparent = 'assessment.attempt_papers'::regclass)::bigint paper_bytes`);
const c = counts.rows[0];
ok('seed at load-test scale', c.attempts >= USERS, `${USERS} users, ${c.attempts} attempts, ${c.questions} questions, ${c.vault} vault rows in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
ok('compact attempt storage ≤ 1.5 KB/attempt (incl. indexes)', c.bytes / c.attempts < 1536, `${(c.bytes / c.attempts).toFixed(0)} B per attempt (100 answers + timings)`);
ok('fixed papers are stored once per exam version, not per attempt', c.paper_bytes / c.attempts < 6_000, `${(c.paper_bytes / c.attempts).toFixed(0)} B per attempt on average (only drawn papers have rows)`);

// 4. invariants under adversarial writes
const any = (await db.query<any>(`SELECT attempt_id, exam_id, user_id, started_at FROM assessment.attempt_guards WHERE is_ranked LIMIT 1`)).rows[0];
await mustFail('one ranked attempt per learner per exam', `INSERT INTO assessment.attempt_guards VALUES (gen_random_uuid(), '${any.exam_id}', '${any.user_id}', now(), true, null)`, '23505');
await mustFail('idempotency key cannot be reused', `INSERT INTO assessment.attempt_guards VALUES (gen_random_uuid(), '${any.exam_id}', '${any.user_id}', now(), false, md5('${any.attempt_id}'))`, '23505');
await mustFail('graded attempt must carry a score', `UPDATE assessment.attempts SET score = NULL WHERE id = '${any.attempt_id}'`, '23514');
await mustFail('answers and timings stay aligned', `UPDATE assessment.attempts SET answer_ms = answer_ms[1:5] WHERE id = '${any.attempt_id}'`, '23514');
await mustFail('MCQ cannot be approved without a correct option', `
  INSERT INTO content.questions (id, stem, topic_id, content_hash, created_by) VALUES ('11111111-1111-1111-1111-111111111111', 'x', 1, sha256('x'::bytea), gen_random_uuid());
  INSERT INTO content.question_options VALUES ('11111111-1111-1111-1111-111111111111', 1, 'a', false), ('11111111-1111-1111-1111-111111111111', 2, 'b', false);
  UPDATE content.questions SET status = 'approved' WHERE id = '11111111-1111-1111-1111-111111111111'`, '23514');
await mustFail('MCQ cannot have two correct options', `
  INSERT INTO content.question_options SELECT question_id, 5, 'dup', true FROM content.question_options WHERE is_correct LIMIT 1`, '23505');
await mustFail('duplicate question text is rejected', `INSERT INTO content.questions (stem, topic_id, content_hash, created_by) VALUES ('Q1', 1, sha256('Q1'::bytea), gen_random_uuid())`, '23505');
await mustFail('overlapping live exams (same category + institution) are rejected', `
  INSERT INTO content.exams (slug, title, category_slug, institution_code, status, opens_at, closes_at, duration_sec, created_by)
  VALUES ('du-ka-002', 'Overlap', 'daily_live', 'DU', 'scheduled', '2026-12-11 08:30+06', '2026-12-11 09:30+06', 3600, gen_random_uuid())`, '23P01');
await db.exec(`INSERT INTO content.exams (slug, title, category_slug, institution_code, status, opens_at, closes_at, duration_sec, created_by)
  VALUES ('buet-001', 'Other institution, same time', 'daily_live', 'BUET', 'scheduled', '2026-12-11 08:30+06', '2026-12-11 09:30+06', 3600, gen_random_uuid())`);
ok('different institution may run at the same time', true);
await mustFail('admission date needs an official .edu/.ac.bd source', `
  INSERT INTO content.institutions (code, name, kind) VALUES ('DU', 'University of Dhaka', 'public_university');
  INSERT INTO content.admission_units (institution_id, code, name, exam_date) SELECT id, 'KA', 'Science', '2027-02-01' FROM content.institutions`, '23514');
await mustFail('an approved question version can never be edited', `UPDATE content.question_versions SET correct_option = 2 WHERE version = 1 AND question_id = (SELECT id FROM content.questions LIMIT 1)`, '42501');
await mustFail('a paper cannot point at a version that does not exist', `INSERT INTO assessment.attempt_papers SELECT attempt_id, started_at, 999, question_id, 42 FROM assessment.attempt_papers LIMIT 1`, '23503');
await mustFail('the audit log is append-only', `INSERT INTO identity.audit_log (actor_id, action, target_type) VALUES (gen_random_uuid(), 'x', 'y'); DELETE FROM identity.audit_log`, '42501');
await mustFail('last super_admin cannot be demoted', `
  INSERT INTO identity.staff_members (user_id, role) SELECT id, 'super_admin' FROM identity.users LIMIT 1;
  UPDATE identity.staff_members SET role = 'admin'`, '23514');
await mustFail('XP for the same source is awarded once', `
  INSERT INTO progress.xp_ledger (user_id, amount, reason, source_id) VALUES ('${any.user_id}', 50, 'attempt', '${any.attempt_id}'), ('${any.user_id}', 50, 'attempt', '${any.attempt_id}')`, '23505');
await mustFail('a provider transaction is recorded once', `
  INSERT INTO billing.plans VALUES ('pro_monthly', 'Pro', 29900, 30, '{ai_tutor}', true);
  INSERT INTO billing.payments (user_id, plan_code, provider, provider_txn_id, amount_paisa, list_price_paisa) VALUES ('${any.user_id}', 'pro_monthly', 'bkash', 'TX1', 29900, 29900), ('${any.user_id}', 'pro_monthly', 'bkash', 'TX1', 29900, 29900)`, '23505');
await db.exec(`INSERT INTO billing.plans VALUES ('pro_monthly', 'Pro', 29900, 30, '{ai_tutor}', true);
  INSERT INTO billing.payments (id, user_id, plan_code, provider, provider_txn_id, amount_paisa, list_price_paisa) VALUES ('22222222-2222-2222-2222-222222222222', '${any.user_id}', 'pro_monthly', 'bkash', 'TX2', 29900, 29900);
  UPDATE billing.payments SET status = 'succeeded', settled_at = now() WHERE id = '22222222-2222-2222-2222-222222222222';`);
await mustFail('a payment amount cannot change after it is written', `UPDATE billing.payments SET amount_paisa = 1 WHERE id = '22222222-2222-2222-2222-222222222222'`, '42501');
await mustFail('a payment is never deleted', `DELETE FROM billing.payments WHERE id = '22222222-2222-2222-2222-222222222222'`, '42501');
const hist = await db.query<{ n: number }>(`SELECT count(*)::int n FROM billing.payment_events WHERE entity_id = '22222222-2222-2222-2222-222222222222'`);
ok('every payment change is in the history', hist.rows[0].n === 2, `${hist.rows[0].n} events (insert + status change)`);
const chain = await db.query<any>(`SELECT checked, first_bad FROM public.verify_chain('billing.payment_events', 'chain_pos')`);
ok('payment history hash chain verifies', chain.rows[0].first_bad === null, `${chain.rows[0].checked} rows checked`);
await mustFail('a phone is stored only encrypted, with its lookup hash', `UPDATE identity.users SET phone_enc = '\\x00' WHERE id = '${any.user_id}'`, '23514');
// copy the lookup hash of a DIFFERENT user onto this one; the WHERE can't silently match nothing
await mustFail('an email belongs to one account (lookup hash is unique)', `UPDATE identity.users SET email_enc = '\\x00',
  email_lookup = (SELECT email_lookup FROM identity.users WHERE email_lookup IS NOT NULL AND id <> '${any.user_id}' LIMIT 1)
  WHERE id = '${any.user_id}' AND EXISTS (SELECT 1 FROM identity.users WHERE email_lookup IS NOT NULL AND id <> '${any.user_id}')`, '23505');

// 5. hot queries must use indexes at this scale
const plan = async (name: string, sql: string, forbid = /Seq Scan on (attempts|attempt_guards|notifications|mistake_vault|outbox|questions)/) => {
  const p = (await db.query<any>(`EXPLAIN (ANALYZE, FORMAT TEXT) ${sql}`)).rows.map(r => r['QUERY PLAN']).join('\n');
  const ms = Number(/Execution Time: ([\d.]+)/.exec(p)?.[1] ?? NaN);
  const seq = forbid.exec(p);
  ok(`index plan: ${name}`, !seq && ms < 50, `${ms.toFixed(2)} ms${seq ? ` — ${seq[0]}` : ''}`);
};
await plan('exam leaderboard top 100', `SELECT user_id, score FROM assessment.attempts WHERE exam_id = '${any.exam_id}' AND is_ranked AND status = 'graded' ORDER BY score DESC, graded_at LIMIT 100`);
await plan('learner rank lookup', `SELECT count(*) + 1 FROM assessment.attempts WHERE exam_id = '${any.exam_id}' AND is_ranked AND status = 'graded' AND score > 70`);
await plan('learner attempt history', `SELECT id, exam_id, score FROM assessment.attempts WHERE user_id = '${any.user_id}' ORDER BY started_at DESC LIMIT 20`);
await plan('ranked-attempt guard check', `SELECT 1 FROM assessment.attempt_guards WHERE exam_id = '${any.exam_id}' AND user_id = '${any.user_id}' AND is_ranked`);
await plan('open attempts past deadline (sweeper)', `SELECT id FROM assessment.attempts WHERE status IN ('in_progress','submitted') AND deadline_at < now() LIMIT 500`);
await plan('outbox relay batch', `SELECT id, topic, payload FROM assessment.outbox WHERE published_at IS NULL ORDER BY id LIMIT 500`);
await plan('notification inbox', `SELECT id, title FROM progress.notifications WHERE user_id = '${any.user_id}' ORDER BY created_at DESC LIMIT 30`);
await plan('open mistake vault', `SELECT question_id FROM progress.mistake_vault WHERE user_id = '${any.user_id}' AND resolved_at IS NULL ORDER BY last_at DESC LIMIT 50`);
await plan('question picker by topic', `SELECT id FROM content.questions WHERE topic_id = 7 AND status = 'approved' AND difficulty = 'medium' LIMIT 20`);
await plan('attempt paper with keys (grading)', `SELECT v.correct_option FROM assessment.attempt_papers ap JOIN assessment.question_versions v USING (question_id, version)
  WHERE ap.attempt_id = '${any.attempt_id}' ORDER BY ap.position`, /Seq Scan on attempt_papers/);
await plan('practice pick (current versions by topic)', `SELECT question_id FROM assessment.question_versions WHERE is_current AND subject_code = 's1' AND topic_id = 7 LIMIT 20`, /Seq Scan on question_versions/);

const md = `# Schema validation report — Prep404 Core v2\n\nGenerated by \`npm run db:validate\` on PGlite (Postgres ${(await db.query<any>('SHOW server_version')).rows[0].server_version}).\n\n| Result | Check | Detail |\n|---|---|---|\n${lines.join('\n')}\n\n**${failures === 0 ? 'All checks passed' : failures + ' check(s) failed'}.**\n`;
writeFileSync(new URL('../docs/SCHEMA_VALIDATION.md', import.meta.url), md);
await db.close();
process.exit(failures ? 1 : 0);
