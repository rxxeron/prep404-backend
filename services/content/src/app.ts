// content service: catalog, question bank with immutable approved versions, blueprints and exam authoring (staff).
// Approving a question writes question_versions (never changed again); publishing an exam pins each item's version.
import { kept } from '../../../packages/platform/src/kept.ts';
import { z } from 'zod';
import { milestoneMaps } from './milestones.ts';
import { createHash } from 'node:crypto';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { emit, audit } from '../../../packages/platform/src/events.ts';
import { buildApp, requirePermission, notFound, conflict, AppError, type Verifier } from '../../../packages/platform/src/http.ts';
import { ExamPublished, QuestionApproved, QuestionWithdrawn, BlueprintPublished, Topics } from '../../../packages/platform/src/contracts.ts';
import { catalog } from './catalog.ts';
import { examRules } from './exam-rules.ts';
import { contentAdmin } from './admin.ts';
import { schedules } from './schedules.ts';
import { questionSets } from './question-sets.ts';

const QuestionIn = z.object({
  stem: z.string().min(1).max(10_000), explanation: z.string().max(20_000).nullish(),
  topicId: z.number().int(), difficulty: z.enum(['easy', 'medium', 'hard']).default('medium'),
  passageId: z.string().uuid().nullish(),
  hints: z.array(z.string().trim().min(1).max(2_000)).max(5).default([]),   // revealed one level at a time
  options: z.array(z.object({ body: z.string().min(1).max(2_000), isCorrect: z.boolean() })).min(2).max(6)
    .refine((o) => o.filter((x) => x.isCorrect).length === 1, 'exactly one option must be correct')
    // case and symbols matter in science (P and p, x² and x2), so only spacing is ignored
    .refine((o) => new Set(o.map((x) => x.body.replace(/\s+/g, ' ').trim())).size === o.length, 'every option must be different'),
  sources: z.array(z.object({ institutionCode: z.string(), unitCode: z.string().nullish(), examYear: z.number().int().nullish(), bookRef: z.string().nullish() })).default([]),
});
const ExamIn = z.object({
  slug: z.string().regex(/^[a-z0-9-]{3,80}$/), title: z.string().min(1).max(200), categorySlug: z.string(),
  institutionCode: z.string().nullish(), unitCode: z.string().nullish(),
  opensAt: z.string().datetime({ offset: true }), closesAt: z.string().datetime({ offset: true }),
  durationSec: z.number().int().min(60).max(18_000), marksPerCorrect: z.number().positive().default(1),
  // negativeMark missing = not stated: the catalog value applies at publish
  negativeMark: z.number().min(0).nullish(), shuffleOptions: z.boolean().default(false), isPublic: z.boolean().default(false),
  questionIds: z.array(z.string().uuid()).min(1).max(300).optional(),
  blueprintCode: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,62}$/).optional(),     // dynamic paper: drawn per learner
  topicIds: z.array(z.number().int().positive()).min(1).max(100).optional(),    // curated topics paper
  questionCount: z.number().int().min(1).max(300).optional(),
});

const normalise = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
const contentHash = (q: z.infer<typeof QuestionIn>) =>
  createHash('sha256').update(normalise(q.stem) + '\u0000' + q.options.map((o) => normalise(o.body)).join('\u0000')).digest();
/** Stable UUID for a text key (outbox.aggregate_id is a uuid): name-based, same key → same id. */
const keyUuid = (key: string) => { const h = createHash('sha256').update(key).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`; };
const CONTENT_ROLES = ['content_lead', 'question_setter', 'reviewer', 'admin'] as const;

/** Options and sources are replaced wholesale on create and edit. */
async function writeChildren(t: { query: Db['query'] }, qid: string, q: z.infer<typeof QuestionIn>) {
  await t.query(`DELETE FROM question_options WHERE question_id = $1`, [qid]);
  await t.query(`DELETE FROM question_sources WHERE question_id = $1`, [qid]);
  for (const [i, o] of q.options.entries())
    await t.query(`INSERT INTO question_options VALUES ($1, $2, $3, $4)`, [qid, i + 1, o.body, o.isCorrect]);
  for (const s of q.sources)
    await t.query(`INSERT INTO question_sources VALUES ($1, $2, $3, $4, $5)`, [qid, s.institutionCode, s.unitCode ?? null, s.examYear ?? 0, s.bookRef ?? null]);
}
const QUESTION_DETAIL = `SELECT q.id, q.kind, q.stem, q.explanation, q.topic_id, q.difficulty, q.status, q.passage_id, q.hints, q.version, q.approved_version, q.created_by, q.created_at, q.updated_at,
  (SELECT coalesce(json_agg(json_build_object('position', o.position, 'body', o.body, 'isCorrect', o.is_correct) ORDER BY o.position), '[]') FROM question_options o WHERE o.question_id = q.id) options,
  (SELECT coalesce(json_agg(json_build_object('institutionCode', s.institution_code, 'unitCode', s.unit_code, 'examYear', nullif(s.exam_year, 0), 'bookRef', s.book_ref)), '[]') FROM question_sources s WHERE s.question_id = q.id) sources
  FROM questions q`;

/** Freezes the working copy as an approved version (never changed again) and makes it the live one. */
async function approveVersion(t: Queryable, id: string, reviewerId: string) {
  await t.query(`INSERT INTO question_versions (question_id, version, topic_id, subject_code, difficulty, passage_id, stem, options, correct_option, explanation, hints, approved_by)
    SELECT q.id, q.version, q.topic_id,
      (SELECT s.code FROM topics tp JOIN chapters c ON c.id = tp.chapter_id JOIN subjects s ON s.id = c.subject_id WHERE tp.id = q.topic_id),
      q.difficulty, q.passage_id, q.stem,
      (SELECT json_agg(json_build_object('pos', o.position, 'body', o.body) ORDER BY o.position) FROM question_options o WHERE o.question_id = q.id),
      (SELECT o.position FROM question_options o WHERE o.question_id = q.id AND o.is_correct), q.explanation, q.hints, $2
    FROM questions q WHERE q.id = $1 AND q.kind = 'mcq'
    ON CONFLICT (question_id, version) DO NOTHING`, [id, reviewerId]);
  await t.query(`UPDATE questions SET approved_version = version WHERE id = $1 AND kind = 'mcq'`, [id]);
}
const VERSION_JSON = `SELECT question_id, version, topic_id, subject_code, difficulty::text difficulty, passage_id, stem, options, correct_option, explanation, hints FROM question_versions`;
const toVersion = (v: any) => ({ questionId: v.question_id, version: v.version, topicId: v.topic_id, subjectCode: v.subject_code, difficulty: v.difficulty,
  passageId: v.passage_id, stem: v.stem, options: typeof v.options === 'string' ? JSON.parse(v.options) : v.options, correctOption: v.correct_option,
  explanation: v.explanation, hints: v.hints ?? [] });

/** The import and the bulk clean-ups act under this id: nobody read the question. */
const SYSTEM_ACTOR = '00000000-0000-0000-0000-000000000001';
/** Announces a question's live version (assessment's bank, battle's pool). Reads inside the caller's transaction. */
async function emitApproved(t: Queryable, id: string) {
  const { rows: [v] } = await t.query<any>(`${VERSION_JSON} WHERE (question_id, version) = (SELECT id, approved_version FROM questions WHERE id = $1 AND status = 'approved')`, [id]);
  if (!v) return false;
  const { rows: [who] } = await t.query<any>(`SELECT v.approved_by, q.created_by FROM question_versions v JOIN questions q ON q.id = v.question_id WHERE v.question_id = $1 AND v.version = $2`,
    [id, v.version]);
  const trust = !who?.approved_by || who.approved_by === SYSTEM_ACTOR ? undefined : who.approved_by === who.created_by ? 1 : 2;
  await emit(t, Topics.questionApproved, id, QuestionApproved.parse({ ...toVersion(v), trust }));
  return true;
}

export function createContent(deps: { db: Db; verify: Verifier; now?: () => Date }) {
  const { db } = deps; const app = buildApp('content', deps.verify);
  catalog(app, { db }); contentAdmin(app, { db });
  examRules(app, { db, uuid: keyUuid });

  app.post('/api/v2/management/questions', async (req, reply) => {
    const me = requirePermission(req, 'questions', 'content_lead', 'question_setter'); const q = QuestionIn.parse(req.body);
    const hash = contentHash(q);
    const id = await db.tx(async (t) => {
      const { rows } = await t.query<{ id: string }>(
        `INSERT INTO questions (stem, explanation, topic_id, difficulty, passage_id, content_hash, created_by, status, hints)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'in_review', $8) RETURNING id`,
        [q.stem, q.explanation ?? null, q.topicId, q.difficulty, q.passageId ?? null, hash, me.userId, q.hints]);
      await writeChildren(t, rows[0].id, q);
      return rows[0].id;
    });
    return reply.status(201).send({ id, status: 'in_review' });
  });

  // ---------- curriculum & books (public read) ----------
  // The questions are counted in one pass, by topic, from an index alone (questions_counts). Counting topic by topic read almost every
  // question from the disk, and on a busy server that took longer than the database allows (24 Dec: 10 s, and the list failed).
  // The lists change a few times a day, and browsers keep them for 5 minutes as well.
  const COUNTS = `counted AS MATERIALIZED (SELECT topic_id, count(*)::int total, count(*) FILTER (WHERE status = 'approved')::int approved,
        count(*) FILTER (WHERE status = 'approved' AND approved_version IS NOT NULL)::int usable FROM questions GROUP BY topic_id)`;
  const subjectList = kept(async () => (await db.query(`WITH ${COUNTS}
      SELECT s.id, s.code, s.code AS slug, s.name, count(DISTINCT c.id)::int chapters, count(t.id)::int topics,
        coalesce(sum(n.usable), 0)::int approved_questions, coalesce(sum(n.total), 0)::int total_questions
      FROM subjects s LEFT JOIN chapters c ON c.subject_id = s.id LEFT JOIN topics t ON t.chapter_id = c.id LEFT JOIN counted n ON n.topic_id = t.id
      GROUP BY s.id ORDER BY s.name`)).rows, 300_000);
  app.get('/api/v2/curriculum/subjects', async (_req, reply) => reply.header('cache-control', 'public, max-age=300').send({ subjects: await subjectList() }));

  const topicTree = kept(async () => (await db.query(`WITH ${COUNTS}
      SELECT s.id, s.code, s.name,
        coalesce(json_agg(json_build_object(
          'id', c.id, 'code', c.code, 'name', c.name, 'nameBn', c.name_bn, 'paper', c.paper, 'chapterNumber', c.chapter_number,
          'topics', coalesce((SELECT json_agg(json_build_object(
            'id', t.id, 'code', t.code, 'name', t.name, 'nameBn', t.name_bn,
            'approvedQuestions', coalesce(n.approved, 0), 'totalQuestions', coalesce(n.total, 0)
          ) ORDER BY t.sort_order, t.name) FROM topics t LEFT JOIN counted n ON n.topic_id = t.id WHERE t.chapter_id = c.id), '[]')
        ) ORDER BY c.paper NULLS FIRST, c.sort_order, c.name) FILTER (WHERE c.id IS NOT NULL), '[]') chapters
      FROM subjects s LEFT JOIN chapters c ON c.subject_id = s.id
      GROUP BY s.id ORDER BY s.name`)).rows, 300_000);
  app.get('/api/v2/curriculum/tree', async (_req, reply) => reply.header('cache-control', 'public, max-age=300').send({ tree: await topicTree() }));

  app.get('/api/v2/curriculum/subjects/:id/chapters', async (req, reply) => {
    const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.params);
    const { rows: [subject] } = await db.query(`SELECT id, code, name FROM subjects WHERE id = $1`, [id]);
    if (!subject) throw notFound('subject');
    const { rows } = await db.query(`SELECT c.id, c.code, c.name, c.name_bn, c.paper, c.chapter_number,
        coalesce(json_agg(json_build_object('id', t.id, 'code', t.code, 'name', t.name, 'nameBn', t.name_bn,
          'approvedQuestions', (SELECT count(*)::int FROM questions q WHERE q.topic_id = t.id AND q.status = 'approved'),
          'totalQuestions', (SELECT count(*)::int FROM questions q WHERE q.topic_id = t.id)) ORDER BY t.sort_order, t.name)
          FILTER (WHERE t.id IS NOT NULL), '[]') topics
      FROM chapters c LEFT JOIN topics t ON t.chapter_id = c.id WHERE c.subject_id = $1
      GROUP BY c.id ORDER BY c.paper NULLS FIRST, c.sort_order, c.name`, [id]);
    return reply.header('cache-control', 'public, max-age=300').send({ subject, chapters: rows });
  });

  /** The source books behind the bank, with publishers and folders: for content staff only. */
  app.get('/api/v2/books', async (req, reply) => {
    requirePermission(req, 'questions', ...CONTENT_ROLES);
    const q = z.object({
      subject: z.string().max(40).optional(),
      track: z.string().max(40).optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50),
      offset: z.coerce.number().int().min(0).default(0),
    }).parse(req.query);
    const { rows } = await db.query(`SELECT b.id, b.external_book_id, b.slug, b.title, b.series_or_publisher, s.code AS subject_code,
        b.paper, b.exam_track, b.content_type, b.language, b.total_pages, b.source_dataset, b.folder_hierarchy,
        (SELECT count(*)::int FROM book_chapters bc WHERE bc.book_id = b.id) chapter_count,
        (SELECT count(*)::int FROM questions qn WHERE qn.book_id = b.id) question_count
      FROM books b LEFT JOIN subjects s ON s.id = b.subject_id
      WHERE ($1::text IS NULL OR s.code = $1) AND ($2::text IS NULL OR b.exam_track = $2)
      ORDER BY question_count DESC, b.title LIMIT $3 OFFSET $4`,
      [q.subject ?? null, q.track ?? null, q.limit, q.offset]);
    return reply.header('cache-control', 'private, max-age=300').send({ books: rows });
  });

  // ---------- question review queue, detail and edit (staff) ----------
  app.get('/api/v2/management/questions/review-queue', async (req) => {
    requirePermission(req, 'questions', ...CONTENT_ROLES);
    const f = z.object({ status: z.enum(['draft', 'in_review', 'rejected']).default('in_review'), topicId: z.coerce.number().int().optional(),
      limit: z.coerce.number().int().min(1).max(100).default(25), after: z.string().optional() }).parse(req.query);
    const [afterAt, afterId] = f.after ? Buffer.from(f.after, 'base64url').toString().split('|') : [null, null];
    // the cursor carries the stored time as text (microseconds), so paging never repeats or skips a row
    // why it is here: a clean-up or a reviewer wrote it down ("The book prints A as the answer, the bank marks D")
    const { rows } = await db.query<any>(`SELECT x.*, x.created_at::text cursor_at,
        (SELECT r.note FROM question_reviews r WHERE r.question_id = x.id ORDER BY r.at DESC, r.id DESC LIMIT 1) review_note FROM (${QUESTION_DETAIL}
      WHERE q.status = $1 AND ($2::int IS NULL OR q.topic_id = $2)
        AND ($3::timestamptz IS NULL OR (q.created_at, q.id) > ($3::timestamptz, $4::uuid))
      ORDER BY q.created_at, q.id LIMIT $5) x ORDER BY x.created_at, x.id`, [f.status, f.topicId ?? null, afterAt, afterId, f.limit]);
    const last = rows.at(-1);
    return { items: rows.map(({ cursor_at, ...r }) => r), next: rows.length === f.limit ? Buffer.from(`${last.cursor_at}|${last.id}`).toString('base64url') : null };
  });

  app.get('/api/v2/management/questions/:id', async (req) => {
    requirePermission(req, 'questions', ...CONTENT_ROLES); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { rows: [q] } = await db.query<any>(`${QUESTION_DETAIL} WHERE q.id = $1`, [id]);
    if (!q) throw notFound('question');
    const { rows: reviews } = await db.query(`SELECT reviewer_id, decision, note, at FROM question_reviews WHERE question_id = $1 ORDER BY at DESC LIMIT 20`, [id]);
    const { rows: revisions } = await db.query(`SELECT version, edited_by, note, at FROM question_revisions WHERE question_id = $1 ORDER BY version DESC`, [id]);
    return { ...q, reviews, revisions };
  });

  /** Edit saves the old version to question_revisions, bumps the version and sends the question back to review.
   *  A question in a scheduled or live exam is locked: its paper was already sent to assessment. */
  app.put('/api/v2/management/questions/:id', async (req) => {
    const me = requirePermission(req, 'questions', 'content_lead', 'question_setter'); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const q = QuestionIn.extend({ note: z.string().max(500).optional() }).parse(req.body);
    return db.tx(async (t) => {
      const { rows: [cur] } = await t.query<any>(`${QUESTION_DETAIL} WHERE q.id = $1 FOR UPDATE OF q`, [id]);
      if (!cur) throw notFound('question');
      if (cur.status === 'retired') throw conflict('retired', 'a retired question cannot be edited');
      const { rows: locked } = await t.query(`SELECT e.slug FROM exam_items ei JOIN exams e ON e.id = ei.exam_id
        WHERE ei.question_id = $1 AND e.status IN ('scheduled', 'live') LIMIT 1`, [id]);
      if (locked.length) throw conflict('in_active_exam', `question is in exam ${locked[0].slug}; cancel or close it first`);
      const snapshot = { stem: cur.stem, explanation: cur.explanation, hints: cur.hints, topicId: cur.topic_id, difficulty: cur.difficulty, passageId: cur.passage_id,
        options: typeof cur.options === 'string' ? JSON.parse(cur.options) : cur.options, sources: typeof cur.sources === 'string' ? JSON.parse(cur.sources) : cur.sources };
      await t.query(`INSERT INTO question_revisions (question_id, version, snapshot, edited_by, note) VALUES ($1, $2, $3, $4, $5)`,
        [id, cur.version, JSON.stringify(snapshot), me.userId, q.note ?? null]);
      // status goes to in_review before options are replaced, so the approval trigger never sees a half-written MCQ
      const { rows: [u] } = await t.query<any>(`UPDATE questions SET stem = $2, explanation = $3, topic_id = $4, difficulty = $5, passage_id = $6,
          content_hash = $7, hints = $8, version = version + 1, status = 'in_review', approved_version = NULL WHERE id = $1 RETURNING version`,
        [id, q.stem, q.explanation ?? null, q.topicId, q.difficulty, q.passageId ?? null, contentHash(q), q.hints]);
      await writeChildren(t, id, q);
      if (cur.approved_version) await emit(t, Topics.questionWithdrawn, id, QuestionWithdrawn.parse({ questionId: id, version: cur.approved_version }));
      return { id, version: u.version, status: 'in_review' };
    });
  });

  /** Re-sends approved questions to the practice bank: a backfill after a v1 import, or to rebuild assessment's copy.
   *  Batched by id so a large bank is sent over several calls; consumers ignore versions they already hold. */
  app.post('/api/v2/management/questions/republish', async (req) => {
    requirePermission(req, 'questions', 'content_lead');
    const b = z.object({ after: z.string().uuid().optional(), limit: z.number().int().min(1).max(2_000).default(500) }).parse(req.body ?? {});
    return db.tx(async (t) => {
      const { rows } = await t.query<{ id: string }>(`SELECT id FROM questions WHERE status = 'approved' AND approved_version IS NOT NULL
        AND ($1::uuid IS NULL OR id > $1) ORDER BY id LIMIT $2`, [b.after ?? null, b.limit]);
      let sent = 0; for (const r of rows) if (await emitApproved(t, r.id)) sent++;
      return { sent, next: rows.length === b.limit ? rows.at(-1)!.id : null };
    });
  });

  // ---------- blueprints: paper layouts per unit (battle formats, dynamic papers) ----------
  const MAX_PAPER = 300;                               // assessment's limit on one paper (exam_projection.item_count)
  const items_over = (r: { rows: { n: number }[] }) => r.rows[0].n > MAX_PAPER;
  const BlueprintIn = z.object({
    name: z.string().min(2).max(120),
    institutionCode: z.string().max(20).nullish(),
    unitCode: z.string().max(20).nullish(),
    description: z.string().trim().max(1_000).nullish(),
    semester: z.string().trim().max(40).nullish(),
    requirements: z.record(z.unknown()).default({}),
    questionTypes: z.array(z.object({
      type: z.string().trim().min(1).max(40),
      count: z.number().int().min(0).max(300).optional(),
      marks: z.number().min(0).max(500).optional(),
    })).max(12).default([]),
    sections: z.array(z.object({ subjectCode: z.string().min(1).max(40), count: z.number().int().min(1).max(100),
      marks: z.number().positive().max(1_000).nullish() })).min(1).max(12)                      // marks: for the whole section
      .refine((xs) => new Set(xs.map((x) => x.subjectCode)).size === xs.length, 'each subject once')
      .refine((xs) => xs.reduce((n, x) => n + x.count, 0) <= MAX_PAPER, `a paper has at most ${MAX_PAPER} questions`),
    isActive: z.boolean().default(true),
  });
  const BLUEPRINT_SELECT = `SELECT b.code, b.name, b.description, b.semester, b.requirements, b.question_types, b.unit_id, b.is_active, b.version, b.updated_by, b.updated_at, i.code institution_code, u.code unit_code,
      (SELECT json_agg(json_build_object('subjectCode', s.code, 'count', x.count, 'marks', x.marks) ORDER BY x.position) FROM blueprint_sections x JOIN subjects s ON s.id = x.subject_id
        WHERE x.blueprint_code = b.code) sections
    FROM blueprints b LEFT JOIN admission_units u ON u.id = b.unit_id LEFT JOIN institutions i ON i.id = u.institution_id`;
  const parseSections = (v: any) => (typeof v === 'string' ? JSON.parse(v) : v ?? []) as { subjectCode: string; count: number; marks: number | null }[];

  app.get('/api/v2/management/blueprints', async (req) => {
    requirePermission(req, ['blueprints', 'exams', 'stats'], ...CONTENT_ROLES, 'admin');
    // the bank is counted once, not again for every section of every blueprint
    const { rows } = await db.query<any>(`WITH approved AS MATERIALIZED (SELECT c.subject_id, count(*)::int n FROM questions q JOIN topics tp ON tp.id = q.topic_id
        JOIN chapters c ON c.id = tp.chapter_id WHERE q.approved_version IS NOT NULL GROUP BY c.subject_id)
      SELECT x.*, (SELECT json_object_agg(s.code, COALESCE(a.n, 0)) FROM blueprint_sections bs JOIN subjects s ON s.id = bs.subject_id
        LEFT JOIN approved a ON a.subject_id = s.id WHERE bs.blueprint_code = x.code) approved_by_subject
      FROM (${BLUEPRINT_SELECT}) x ORDER BY x.institution_code NULLS LAST, x.code`);
    return { items: rows.map((r) => ({ ...r, sections: parseSections(r.sections) })) };
  });

  app.put('/api/v2/management/blueprints/:code', async (req) => {
    const me = requirePermission(req, 'blueprints', 'content_lead', 'admin');
    const { code } = z.object({ code: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,62}$/) }).parse(req.params);
    const b = BlueprintIn.parse(req.body);
    return db.tx(async (t) => {
      const { rows: known } = await t.query<{ id: number; code: string }>(`SELECT id, code FROM subjects WHERE code = ANY($1::text[])`, [b.sections.map((s) => s.subjectCode)]);
      const unknown = b.sections.map((s) => s.subjectCode).filter((c) => !known.some((k) => k.code === c));
      if (unknown.length) throw new AppError(400, 'unknown_subject', `unknown subject(s): ${unknown.join(', ')}`);
      let unitId: string | null = null;
      if (b.institutionCode || b.unitCode) {
        const { rows: [u] } = await t.query<any>(`SELECT u.id FROM admission_units u JOIN institutions i ON i.id = u.institution_id
          WHERE i.code = upper($1) AND u.code = upper($2)`, [b.institutionCode ?? '', b.unitCode ?? '']);
        if (!u) throw new AppError(400, 'unknown_unit', 'no such admission unit in the catalog; add it first');
        unitId = u.id;
      }
      await t.query(`INSERT INTO blueprints (code, name, description, semester, requirements, question_types, unit_id, is_active, updated_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description, semester = EXCLUDED.semester,
          requirements = EXCLUDED.requirements, question_types = EXCLUDED.question_types, unit_id = EXCLUDED.unit_id,
          is_active = EXCLUDED.is_active, updated_by = EXCLUDED.updated_by, version = blueprints.version + 1, updated_at = now()`,
        [code, b.name, b.description ?? null, b.semester ?? null, JSON.stringify(b.requirements), JSON.stringify(b.questionTypes), unitId, b.isActive, me.userId]);
      await t.query(`DELETE FROM blueprint_sections WHERE blueprint_code = $1`, [code]);
      for (const [i, x] of b.sections.entries())
        await t.query(`INSERT INTO blueprint_sections (blueprint_code, position, subject_id, count, marks) VALUES ($1, $2, $3, $4, $5)`,
          [code, i + 1, known.find((k) => k.code === x.subjectCode)!.id, x.count, x.marks ?? null]);
      const { rows: [bp] } = await t.query<any>(`${BLUEPRINT_SELECT} WHERE b.code = $1`, [code]);
      await emit(t, Topics.blueprintPublished, keyUuid(`blueprint:${code}`), BlueprintPublished.parse({ code, version: bp.version, name: bp.name, unitId: bp.unit_id,
        institutionCode: bp.institution_code, unitCode: bp.unit_code, sections: parseSections(bp.sections), isActive: bp.is_active }));
      await audit(t, 'content', me.userId, 'blueprint.upsert', 'blueprint', code, { after: b });
      return { ...bp, sections: parseSections(bp.sections) };
    });
  });

  /** Settles the answer key of a question in the review list, and publishes it: "the book prints A, the bank marks D". One step, because
   *  nothing else about it is in doubt; the text stays on the server. */
  app.post('/api/v2/management/questions/:id/key', async (req) => {
    const me = requirePermission(req, 'questions', 'content_lead', 'reviewer', 'admin'); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({ correct: z.number().int().min(1).max(6), version: z.number().int().min(1) }).parse(req.body);
    return db.tx(async (t) => {
      const { rows: [cur] } = await t.query<any>(`${QUESTION_DETAIL} WHERE q.id = $1 FOR UPDATE OF q`, [id]);
      if (!cur || cur.kind !== 'mcq' || !['draft', 'in_review'].includes(cur.status)) throw notFound('reviewable question');
      if (cur.version !== b.version) throw conflict('version_changed', `the question is now at version ${cur.version}; reload it before reviewing`);
      const options = (typeof cur.options === 'string' ? JSON.parse(cur.options) : cur.options) as { position: number; body: string; isCorrect: boolean }[];
      if (!options.some((o) => o.position === b.correct)) throw new AppError(422, 'no_such_option', 'this question has no such option');
      const was = options.find((o) => o.isCorrect)?.position ?? null; const letter = (n: number | null) => (n ? 'ABCDEF'[n - 1] : 'none');
      const note = was === b.correct ? `The key was checked: ${letter(was)} is right.` : `The key was changed from ${letter(was)} to ${letter(b.correct)}.`;
      if (was !== b.correct) {
        await t.query(`INSERT INTO question_revisions (question_id, version, snapshot, edited_by, note) VALUES ($1, $2, $3, $4, $5)`,
          [id, cur.version, JSON.stringify({ stem: cur.stem, explanation: cur.explanation, hints: cur.hints, topicId: cur.topic_id, difficulty: cur.difficulty, passageId: cur.passage_id, options, sources: cur.sources }), me.userId, note]);
        await t.query(`UPDATE question_options SET is_correct = false WHERE question_id = $1 AND is_correct`, [id]);
        await t.query(`UPDATE question_options SET is_correct = true WHERE question_id = $1 AND position = $2`, [id, b.correct]);
        await t.query(`UPDATE questions SET version = version + 1 WHERE id = $1`, [id]);
      }
      const { rows: [now] } = await t.query<any>(`UPDATE questions SET status = 'approved' WHERE id = $1 RETURNING version`, [id]);
      await t.query(`INSERT INTO question_reviews (question_id, version, reviewer_id, decision, note) VALUES ($1, $2, $3, 'approve', $4)`, [id, now.version, me.userId, note]);
      await audit(t, 'content', me.userId, 'question.key', 'question', id, { before: { status: cur.status, correct: was }, after: { status: 'approved', correct: b.correct, version: now.version } });
      await approveVersion(t, id, me.userId); await emitApproved(t, id);
      return { id, status: 'approved', version: now.version, correct: b.correct };
    });
  });

  app.post('/api/v2/management/questions/:id/review', async (req) => {
    const me = requirePermission(req, 'questions', 'content_lead', 'reviewer', 'admin'); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    // the reviewer names the version they read; a save in between makes this a conflict, not an approval of unseen text
    const b = z.object({ decision: z.enum(['approve', 'reject', 'request_changes']), version: z.number().int().min(1),
      note: z.string().max(2_000).optional() }).parse(req.body);
    const status = b.decision === 'approve' ? 'approved' : b.decision === 'reject' ? 'rejected' : 'draft';
    return db.tx(async (t) => {
      const { rows: [cur] } = await t.query<any>(`SELECT version, status FROM questions WHERE id = $1 FOR UPDATE`, [id]);
      if (!cur || !['draft', 'in_review'].includes(cur.status)) throw notFound('reviewable question');
      if (cur.version !== b.version) throw conflict('version_changed', `the question is now at version ${cur.version}; reload it before reviewing`);
      await t.query(`UPDATE questions SET status = $2 WHERE id = $1`, [id, status]);
      await t.query(`INSERT INTO question_reviews (question_id, version, reviewer_id, decision, note) SELECT $1, version, $2, $3, $4 FROM questions WHERE id = $1`,
        [id, me.userId, b.decision, b.note ?? null]);
      await audit(t, 'content', me.userId, `question.${b.decision}`, 'question', id, { before: { status: cur.status }, after: { status, version: cur.version, note: b.note ?? null } });
      if (status === 'approved') { await approveVersion(t, id, me.userId); await emitApproved(t, id); }
      return { id, status };
    });
  });

  app.post('/api/v2/management/exams', async (req, reply) => {
    const me = requirePermission(req, 'exams', 'content_lead', 'admin'); const e = ExamIn.parse(req.body);
    const sources = [Boolean(e.questionIds), Boolean(e.blueprintCode), Boolean(e.topicIds)].filter(Boolean).length;
    if (sources !== 1) throw new AppError(400, 'paper_source', 'give exactly one of questionIds (fixed paper), blueprintCode (dynamic paper), or topicIds (curated topics)');
    if (new Date(e.closesAt) <= new Date(e.opensAt)) throw new AppError(400, 'invalid_window', 'closesAt must be after opensAt');
    const id = await db.tx(async (t) => {
      let pickedIds = e.questionIds ?? [];
      if (e.topicIds) {
        const want = e.questionCount ?? 30;
        const { rows: pool } = await t.query<{ id: string }>(
          `SELECT id FROM questions WHERE topic_id = ANY($1::int[]) AND status = 'approved' AND kind = 'mcq' AND approved_version IS NOT NULL ORDER BY random() LIMIT $2`,
          [e.topicIds, want],
        );
        if (!pool.length) throw conflict('not_enough_questions', 'no approved MCQ questions found for the curated topics');
        if (e.questionCount && pool.length < e.questionCount) {
          throw conflict('not_enough_questions', `requested ${e.questionCount} approved questions in curated topics, found ${pool.length}`);
        }
        pickedIds = pool.map((r) => r.id);
      }
      const { rows } = await t.query<{ id: string }>(
        `INSERT INTO exams (slug, title, category_slug, institution_code, unit_code, opens_at, closes_at, duration_sec,
           marks_per_correct, negative_mark, shuffle_options, created_by, is_public, blueprint_code, curated_topic_ids)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
        [e.slug, e.title, e.categorySlug, e.institutionCode ?? null, e.unitCode ?? null, e.opensAt, e.closesAt, e.durationSec,
         e.marksPerCorrect, e.negativeMark ?? null, e.shuffleOptions, me.userId, e.isPublic, e.blueprintCode ?? null, e.topicIds ?? []]);
      await t.query(`INSERT INTO exam_sections VALUES ($1, 1, 'All')`, [rows[0].id]);
      for (const [i, qid] of pickedIds.entries()) await t.query(`INSERT INTO exam_items (exam_id, position, section_pos, question_id) VALUES ($1, $2, 1, $3)`, [rows[0].id, i + 1, qid]);
      return rows[0].id;
    });
    return reply.status(201).send({ id, status: 'draft' });
  });

  /** Bump the version and (re)emit exam.published. Assessment and battle keep only the newest version. */
  async function publishExam(t: Queryable, id: string, opts: { statuses: string[]; opensAt?: string; closesAt?: string; windowOnly?: boolean }) {
    const { rows: [ex] } = await t.query<any>(
      `UPDATE exams SET status = 'scheduled', version = version + 1, opens_at = coalesce($3, opens_at), closes_at = coalesce($4, closes_at), updated_at = now()
       WHERE id = $1 AND status::text = ANY($2::text[])
       RETURNING *, (SELECT is_ranked FROM exam_categories c WHERE c.slug = category_slug) is_ranked,
                    (SELECT max_attempts FROM exam_categories c WHERE c.slug = category_slug) max_attempts`, [id, opts.statuses, opts.opensAt ?? null, opts.closesAt ?? null]);
    if (!ex) throw notFound('publishable exam');

      // pin every item to the version that is live now; the published paper never changes after this. A window-only
      // change (reschedule) keeps the pinned versions and the published dynamic layout as they are.
      if (!opts.windowOnly) await t.query(`UPDATE exam_items ei SET version = q.approved_version FROM questions q
        WHERE ei.exam_id = $1 AND q.id = ei.question_id AND q.status = 'approved'`, [id]);
      if (items_over(await t.query<any>(`SELECT count(*)::int n FROM exam_items WHERE exam_id = $1`, [id])))
        throw conflict('paper_too_long', `a paper has at most ${MAX_PAPER} questions`);
      const { rows: items } = await t.query<any>(`SELECT ei.position, ei.version, v.* FROM exam_items ei
        LEFT JOIN (${VERSION_JSON}) v ON v.question_id = ei.question_id AND v.version = ei.version
        WHERE ei.exam_id = $1 ORDER BY ei.position`, [id]);
      const bad = items.filter((i) => !i.version || !i.question_id);
      if (bad.length) throw conflict('unapproved_items', `${bad.length} item(s) are not approved MCQs with a key`);
      let dynamic: { blueprintCode: string; sections: { subjectCode: string; count: number }[] } | null = null;
      if (ex.blueprint_code) {
        const { rows: [bp] } = await t.query<any>(`${BLUEPRINT_SELECT} WHERE b.code = $1 AND b.is_active`, [ex.blueprint_code]);
        if (!bp && !(opts.windowOnly && ex.published_sections)) throw conflict('blueprint_inactive', 'the exam blueprint is missing or inactive');
        const sections: { subjectCode: string; count: number }[] = opts.windowOnly && ex.published_sections
          ? (typeof ex.published_sections === 'string' ? JSON.parse(ex.published_sections) : ex.published_sections) : parseSections(bp.sections);
        if (sections.reduce((n, x) => n + x.count, 0) > MAX_PAPER) throw conflict('paper_too_long', `a paper has at most ${MAX_PAPER} questions`);
        // every learner must be able to get a full paper: each section needs at least `count` live versions that no
        // open fixed exam reserves (the same rule assessment applies when it draws)
        const { rows: have } = await t.query<any>(`SELECT subject_code code, count(*)::int n FROM question_versions v
          JOIN questions q ON q.id = v.question_id AND q.approved_version = v.version WHERE v.subject_code = ANY($1::text[])
          AND NOT EXISTS (SELECT 1 FROM exam_items ei JOIN exams e ON e.id = ei.exam_id
            WHERE ei.question_id = v.question_id AND e.id <> $2 AND e.blueprint_code IS NULL AND e.status IN ('scheduled', 'live') AND e.closes_at > now())
          GROUP BY subject_code`, [sections.map((x) => x.subjectCode), id]);
        const short = sections.filter((x) => (have.find((h) => h.code === x.subjectCode)?.n ?? 0) < x.count);
        if (short.length) throw conflict('not_enough_questions', `not enough approved questions for: ${short.map((x) => x.subjectCode).join(', ')}`);
        dynamic = { blueprintCode: ex.blueprint_code, sections };
        await t.query(`UPDATE exams SET published_sections = $2 WHERE id = $1`, [id, JSON.stringify(sections)]);
      } else if (!items.length) throw conflict('no_items', 'the exam has no questions');
      // not stated on the exam -> the catalog's value for its university (BRAC: 0) -> 0, never an assumed 0.25
      const { rows: [nm] } = await t.query<any>(`SELECT coalesce($1::numeric, content.catalog_negative_mark($2, $3, $4), 0) v`,
        [ex.negative_mark, ex.institution_code, ex.unit_code, ex.blueprint_code]);
      const payload = ExamPublished.parse({
        examId: ex.id, version: ex.version, slug: ex.slug, title: ex.title, categorySlug: ex.category_slug,
        institutionCode: ex.institution_code, isRanked: ex.is_ranked, maxAttempts: ex.max_attempts, isPublic: ex.is_public,
        opensAt: new Date(ex.opens_at).toISOString(), closesAt: new Date(ex.closes_at).toISOString(), durationSec: ex.duration_sec,
        marksPerCorrect: Number(ex.marks_per_correct), negativeMark: Number(nm.v), shuffleOptions: ex.shuffle_options,
        items: items.map((i) => ({ position: i.position, ...toVersion(i) })),
        dynamic,
      });
      await emit(t, Topics.examPublished, ex.id, payload);
      return { id, status: 'scheduled', version: ex.version as number, items: items.length };
  }

  app.post('/api/v2/management/exams/:id/publish', async (req) => {
    requirePermission(req, 'exams', 'content_lead', 'admin'); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    return db.tx((t) => publishExam(t, id, { statuses: ['draft', 'scheduled'] }));
  });

  /** Move an exam's window. Once it has opened, only the close time can change, and never to the past. In-progress
   *  attempts keep the deadline they started with. */
  app.post('/api/v2/management/exams/:id/reschedule', async (req) => {
    const me = requirePermission(req, 'exams', 'content_lead', 'admin'); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({ opensAt: z.string().datetime({ offset: true }), closesAt: z.string().datetime({ offset: true }), reason: z.string().trim().min(3).max(500) }).parse(req.body);
    const opens = new Date(b.opensAt), closes = new Date(b.closesAt);
    if (closes <= opens) throw new AppError(400, 'bad_window', 'closesAt must be after opensAt');
    return db.tx(async (t) => {
      const { rows: [cur] } = await t.query<any>(`SELECT status, opens_at, closes_at, version FROM exams WHERE id = $1 FOR UPDATE`, [id]);
      if (!cur) throw notFound('exam');
      const t0 = new Date();                          // read after the lock: a request that waited may now be past opening
      if (cur.status !== 'scheduled') throw conflict('not_reschedulable', `a ${cur.status} exam cannot be rescheduled`);
      if (new Date(cur.opens_at) <= t0 && opens.getTime() !== new Date(cur.opens_at).getTime())
        throw conflict('already_open', 'the exam has opened; only closesAt can change');
      if (closes <= t0) throw new AppError(400, 'bad_window', 'closesAt must be in the future');
      const out = await publishExam(t, id, { statuses: ['scheduled'], opensAt: b.opensAt, closesAt: b.closesAt, windowOnly: true });
      await t.query(`INSERT INTO exam_reschedules VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [id, out.version, cur.opens_at, cur.closes_at, opens, closes, b.reason, me.userId]);
      await audit(t, 'content', me.userId, 'exam.reschedule', 'exam', id, { before: { opensAt: cur.opens_at, closesAt: cur.closes_at }, after: { opensAt: b.opensAt, closesAt: b.closesAt, reason: b.reason } });
      return out;
    });
  });

  // ---------- exam incidents (leaks, wrong keys, outages) ----------
  const CONTACT = /(\+?88)?01[3-9]\d{8}|[\w.+-]+@[\w-]+\.[\w.]+/;
  app.post('/api/v2/management/exams/:id/incidents', async (req, reply) => {
    const me = requirePermission(req, ['audit', 'exams', 'support'], 'content_lead', 'admin', 'support'); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({ kind: z.enum(['leak', 'wrong_key', 'outage', 'cheating', 'other']), severity: z.enum(['low', 'medium', 'high']),
      description: z.string().trim().min(3).max(2000) }).parse(req.body);
    const i = await db.tx(async (t) => {
      const { rows: [ex] } = await t.query(`SELECT 1 FROM exams WHERE id = $1`, [id]); if (!ex) throw notFound('exam');
      const { rows: [i] } = await t.query<any>(`INSERT INTO exam_incidents (exam_id, kind, severity, description, reported_by) VALUES ($1,$2,$3,$4,$5) RETURNING *`,
        [id, b.kind, b.severity, b.description, me.userId]);
      await audit(t, 'content', me.userId, 'exam.incident.report', 'exam_incident', String(i.id), { after: { examId: id, kind: b.kind, severity: b.severity } });
      return i;
    });
    return reply.status(201).send(i);                 // only after the commit
  });
  app.get('/api/v2/management/exam-incidents', async (req) => {
    requirePermission(req, ['audit', 'exams', 'stats', 'support'], 'content_lead', 'admin', 'support', 'analyst');
    const f = z.object({ status: z.enum(['all', 'open', 'acknowledged', 'resolved']).default('all'), examId: z.string().uuid().optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
    const { rows } = await db.query(`SELECT i.*, e.slug exam_slug, e.title exam_title FROM exam_incidents i JOIN exams e ON e.id = i.exam_id
      WHERE ($1 = 'all' OR i.status = $1) AND ($2::uuid IS NULL OR i.exam_id = $2) ORDER BY i.created_at DESC LIMIT $3`, [f.status, f.examId ?? null, f.limit]);
    return { items: rows };
  });
  app.post('/api/v2/management/exam-incidents/:id/status', async (req) => {
    const me = requirePermission(req, ['audit', 'exams', 'support'], 'content_lead', 'admin', 'support'); const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.params);
    const b = z.object({ status: z.enum(['acknowledged', 'resolved']),
      note: z.string().trim().min(3).max(1000).refine((v) => !CONTACT.test(v), 'do not include phone numbers or email addresses') }).parse(req.body);
    return db.tx(async (t) => {
      const { rows: [i] } = await t.query<any>(`UPDATE exam_incidents SET status = $2, status_note = $3, updated_by = $4, updated_at = now()
        WHERE id = $1 AND status <> 'resolved' AND NOT (status = 'acknowledged' AND $2 = 'acknowledged') RETURNING id, status`, [id, b.status, b.note, me.userId]);
      if (!i) throw conflict('bad_transition', 'incident not found, already resolved, or already acknowledged');
      await audit(t, 'content', me.userId, 'exam.incident.status', 'exam_incident', String(id), { after: { status: b.status, note: b.note } });
      return i;
    });
  });

  /** Question-bank coverage: approved MCQs per topic, and how many full papers each blueprint can make today. */
  app.get('/api/v2/management/coverage', async (req) => {
    requirePermission(req, ['stats', 'exams', 'blueprints', 'questions'], ...CONTENT_ROLES, 'admin', 'analyst');
    const { rows: topics } = await db.query<any>(`SELECT s.code subject_code, s.name subject_name,
        c.id chapter_id, c.code chapter_code, c.name chapter_name, c.paper,
        t.id topic_id, t.code topic_code, t.name topic_name,
        count(q.id) FILTER (WHERE q.status = 'approved')::int approved, count(q.id) FILTER (WHERE q.status = 'in_review')::int in_review,
        count(q.id) FILTER (WHERE q.status = 'approved' AND q.difficulty = 'easy')::int easy,
        count(q.id) FILTER (WHERE q.status = 'approved' AND q.difficulty = 'medium')::int medium,
        count(q.id) FILTER (WHERE q.status = 'approved' AND q.difficulty = 'hard')::int hard
      FROM subjects s JOIN chapters c ON c.subject_id = s.id JOIN topics t ON t.chapter_id = c.id LEFT JOIN questions q ON q.topic_id = t.id AND q.kind = 'mcq'
      GROUP BY s.code, s.name, c.id, c.code, c.name, c.paper, c.sort_order, t.id, t.code, t.name
      ORDER BY s.code, c.paper NULLS LAST, c.sort_order, c.code, t.code`);
    const bySubject = new Map<string, number>();
    for (const t of topics) bySubject.set(t.subject_code, (bySubject.get(t.subject_code) ?? 0) + t.approved);
    const { rows: bps } = await db.query<any>(`${BLUEPRINT_SELECT} WHERE b.is_active ORDER BY b.code`);
    const blueprints = bps.map((b) => {
      const sections = parseSections(b.sections);
      const papers = Math.min(...sections.map((x) => Math.floor((bySubject.get(x.subjectCode) ?? 0) / x.count)));
      return { code: b.code, name: b.name, fullPapers: papers, shortest: sections.map((x) => ({ ...x, approved: bySubject.get(x.subjectCode) ?? 0 }))
        .sort((p, q) => p.approved / p.count - q.approved / q.count)[0] };
    });
    return { topics, emptyTopics: topics.filter((t) => t.approved === 0).length, blueprints };
  });

  app.post('/api/v2/management/exams/:id/cancel', async (req) => {
    requirePermission(req, 'exams', 'content_lead', 'admin'); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { reason } = z.object({ reason: z.string().min(3).max(500) }).parse(req.body);
    return db.tx(async (t) => {
      const { rows } = await t.query<any>(`UPDATE exams SET status = 'cancelled' WHERE id = $1 AND status IN ('scheduled', 'live') RETURNING id, version`, [id]);
      if (!rows.length) throw notFound('active exam');
      // the version lets consumers ignore a publication of this or any older version that arrives after the cancel
      await emit(t, Topics.examCancelled, id, { examId: id, reason, version: rows[0].version });
      return { id, status: 'cancelled' };
    });
  });

  const nowFn = deps.now ?? (() => new Date());
  const sched = schedules(app, { db, publish: publishExam, now: nowFn });
  questionSets(app, { db, now: nowFn });
  milestoneMaps(app, { db, uuid: keyUuid });
  return { app, generateSchedules: sched.generateAll };
}
