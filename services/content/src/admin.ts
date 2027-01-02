// Content reads and edits the admin panel needs: browse the question bank, list and edit exams, and manage the
// catalog including inactive rows. Writes follow the same rules as the rest of content: only drafts change freely.
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../../../packages/platform/src/db.ts';
import { audit } from '../../../packages/platform/src/events.ts';
import { requirePermission, notFound, conflict, AppError } from '../../../packages/platform/src/http.ts';

const CONTENT_ROLES = ['content_lead', 'question_setter', 'reviewer'] as const;
const EXAM_ROLES = ['content_lead', 'admin'] as const;
const CATALOG_ROLES = ['content_lead', 'admin', 'super_admin'] as const;
const uuid = z.object({ id: z.string().uuid() });

const BankQuery = z.object({
  subjectId: z.coerce.number().int().optional(), topicId: z.coerce.number().int().optional(),
  difficulty: z.enum(['easy', 'medium', 'hard']).optional(), status: z.enum(['draft', 'in_review', 'approved', 'rejected', 'retired']).optional(),
  search: z.string().trim().min(2).max(100).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50), offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
const ExamEdit = z.object({
  title: z.string().min(1).max(200).optional(), opensAt: z.string().datetime({ offset: true }).optional(),
  closesAt: z.string().datetime({ offset: true }).optional(), durationSec: z.number().int().min(60).max(18_000).optional(),
  marksPerCorrect: z.number().positive().optional(), negativeMark: z.number().min(0).optional(),
  shuffleOptions: z.boolean().optional(), isPublic: z.boolean().optional(),
  questionIds: z.array(z.string().uuid()).min(1).max(300).optional(),
}).refine((b) => Object.keys(b).length > 0, 'nothing to change');

/** Escapes LIKE wildcards so a search is always literal text. */
const literal = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export function contentAdmin(app: FastifyInstance, deps: { db: Db }) {
  const { db } = deps;
  let statsCache: { at: number; value: Record<string, unknown> } | null = null;
  const STATS_TTL_MS = 30_000;

  /** Headline numbers for the admin home: the bank, the calendar and each subject's live questions. */
  app.get('/api/v2/management/content-stats', async (req) => {
    requirePermission(req, ['stats', 'questions', 'blueprints', 'exams'], 'content_lead', 'admin', 'question_setter', 'reviewer', 'support', 'analyst');
    const nowMs = Date.now();
    if (statsCache && nowMs - statsCache.at < STATS_TTL_MS) return statsCache.value;
    const at = new Date(nowMs);
    const [{ rows: [t] }, { rows: subjects }, { rows: recentExams }] = await Promise.all([
      db.query<any>(`SELECT count(*)::int total_questions,
          count(*) FILTER (WHERE approved_version IS NOT NULL AND status <> 'retired')::int live_questions,
          count(*) FILTER (WHERE status = 'in_review')::int in_review,
          (SELECT count(*)::int FROM exams WHERE status IN ('scheduled', 'live') AND closes_at > $1) active_exams,
          (SELECT count(*)::int FROM exams WHERE status = 'draft') draft_exams
        FROM questions`, [at]),
      db.query(`WITH q_by_topic AS (
          SELECT topic_id,
                 count(*) FILTER (WHERE approved_version IS NOT NULL AND status <> 'retired')::int AS live,
                 count(*)::int AS total
            FROM questions
           GROUP BY topic_id
        )
        SELECT s.code, s.name,
               coalesce(sum(q.live), 0)::int AS live,
               coalesce(sum(q.total), 0)::int AS total
          FROM subjects s
          LEFT JOIN chapters c ON c.subject_id = s.id
          LEFT JOIN topics tp ON tp.chapter_id = c.id
          LEFT JOIN q_by_topic q ON q.topic_id = tp.id
         GROUP BY s.id
         ORDER BY s.name`),
      db.query(`SELECT id, slug, title, category_slug, status, opens_at, closes_at FROM exams
        ORDER BY opens_at DESC NULLS LAST LIMIT 8`),
    ]);
    const value = { ...t, subjects, recentExams };
    statsCache = { at: nowMs, value };
    return value;
  });

  app.get('/api/v2/management/questions', async (req) => {
    requirePermission(req, 'questions', ...CONTENT_ROLES, 'admin');
    const f = BankQuery.parse(req.query);
    const where = `($1::int IS NULL OR s.id = $1) AND ($2::int IS NULL OR q.topic_id = $2) AND ($3::text IS NULL OR q.difficulty::text = $3)
      AND ($4::text IS NULL OR q.status::text = $4) AND ($5::text IS NULL OR q.stem ILIKE $5)`;
    const args = [f.subjectId ?? null, f.topicId ?? null, f.difficulty ?? null, f.status ?? null, f.search ? literal(f.search) : null];
    const from = `FROM questions q JOIN topics t ON t.id = q.topic_id JOIN chapters c ON c.id = t.chapter_id JOIN subjects s ON s.id = c.subject_id`;
    const { rows: [{ total }] } = await db.query<any>(`SELECT count(*)::int total ${from} WHERE ${where}`, args);
    const { rows } = await db.query(`SELECT q.id, q.kind, q.stem, q.explanation, q.hints, q.difficulty, q.status, q.version, q.approved_version,
        q.topic_id, t.name topic_name, s.id subject_id, s.name subject_name, q.created_by, q.created_at, q.updated_at,
        (SELECT coalesce(json_agg(json_build_object('position', o.position, 'body', o.body, 'isCorrect', o.is_correct) ORDER BY o.position), '[]')
          FROM question_options o WHERE o.question_id = q.id) options,
        (SELECT coalesce(json_agg(json_build_object('examId', e.id, 'title', e.title, 'status', e.status)), '[]')
          FROM exam_items ei JOIN exams e ON e.id = ei.exam_id WHERE ei.question_id = q.id) exams
      ${from} WHERE ${where} ORDER BY q.created_at DESC, q.id LIMIT $6 OFFSET $7`, [...args, f.limit, f.offset]);
    return { questions: rows, total };
  });

  app.get('/api/v2/management/exams', async (req) => {
    requirePermission(req, ['exams', 'stats'], ...EXAM_ROLES, 'support', 'analyst');
    const f = z.object({ status: z.enum(['draft', 'scheduled', 'live', 'closed', 'cancelled']).optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).default(0) }).parse(req.query);
    const { rows } = await db.query(`SELECT * FROM (
        SELECT e.id, e.slug, e.title, e.category_slug, e.institution_code, e.unit_code, e.blueprint_code,
          CASE WHEN e.status = 'scheduled' AND e.closes_at <= now() THEN 'closed'
               WHEN e.status = 'scheduled' AND e.opens_at <= now() THEN 'live'
               ELSE e.status::text END AS status,
          e.opens_at, e.closes_at, e.duration_sec, e.marks_per_correct, e.negative_mark, e.is_public, e.version, e.updated_at,
          GREATEST(
            (SELECT count(*)::int FROM exam_items i WHERE i.exam_id = e.id),
            coalesce((SELECT sum(bs.count)::int FROM blueprint_sections bs WHERE bs.blueprint_code = e.blueprint_code), 0)
          ) AS question_count
        FROM exams e
      ) x WHERE ($1::text IS NULL OR x.status = $1) ORDER BY coalesce(x.opens_at, x.updated_at) DESC LIMIT $2 OFFSET $3`,
      [f.status ?? null, f.limit, f.offset]);
    return { exams: rows };
  });

  app.get('/api/v2/management/exams/:id', async (req) => {
    requirePermission(req, ['exams', 'questions'], ...EXAM_ROLES); const { id } = uuid.parse(req.params);
    const { rows: [exam] } = await db.query<any>(`SELECT * FROM exams WHERE id = $1`, [id]);
    if (!exam) throw notFound('exam');
    const { rows: questions } = await db.query(`SELECT i.position, i.version pinned_version, q.id, q.stem, q.difficulty, q.status, q.approved_version,
        (SELECT coalesce(json_agg(json_build_object('position', o.position, 'body', o.body, 'isCorrect', o.is_correct) ORDER BY o.position), '[]')
          FROM question_options o WHERE o.question_id = q.id) options
      FROM exam_items i JOIN questions q ON q.id = i.question_id WHERE i.exam_id = $1 ORDER BY i.position`, [id]);
    return { exam, questions };
  });

  /** Only a draft changes here. A scheduled exam changes through reschedule, so learners never see a paper move under them. */
  app.put('/api/v2/management/exams/:id', async (req) => {
    const me = requirePermission(req, 'exams', ...EXAM_ROLES); const { id } = uuid.parse(req.params); const b = ExamEdit.parse(req.body);
    return db.tx(async (t) => {
      const { rows: [ex] } = await t.query<any>(`SELECT status, blueprint_code, opens_at, closes_at FROM exams WHERE id = $1 FOR UPDATE`, [id]);
      if (!ex) throw notFound('exam');
      if (ex.status !== 'draft') throw conflict('not_draft', 'only a draft exam can be edited; use reschedule for a scheduled one');
      if (b.questionIds && ex.blueprint_code) throw new AppError(400, 'paper_source', 'this exam draws its paper from a blueprint');
      const opens = b.opensAt ?? ex.opens_at; const closes = b.closesAt ?? ex.closes_at;
      if (opens && closes && new Date(closes) <= new Date(opens)) throw new AppError(400, 'invalid_window', 'closesAt must be after opensAt');
      await t.query(`UPDATE exams SET title = coalesce($2, title), opens_at = coalesce($3, opens_at), closes_at = coalesce($4, closes_at),
          duration_sec = coalesce($5, duration_sec), marks_per_correct = coalesce($6, marks_per_correct), negative_mark = coalesce($7, negative_mark),
          shuffle_options = coalesce($8, shuffle_options), is_public = coalesce($9, is_public), updated_at = now() WHERE id = $1`,
        [id, b.title ?? null, b.opensAt ?? null, b.closesAt ?? null, b.durationSec ?? null, b.marksPerCorrect ?? null, b.negativeMark ?? null,
         b.shuffleOptions ?? null, b.isPublic ?? null]);
      if (b.questionIds) {
        await t.query(`DELETE FROM exam_items WHERE exam_id = $1`, [id]);
        for (const [i, qid] of b.questionIds.entries())
          await t.query(`INSERT INTO exam_items (exam_id, position, section_pos, question_id) VALUES ($1, $2, 1, $3)`, [id, i + 1, qid]);
      }
      await audit(t, 'content', me.userId, 'exam.draft_edit', 'exam', id, { after: b });
      return { id, status: 'draft' };
    });
  });

  // ---------- catalog management: everything, including inactive rows ----------
  app.get('/api/v2/management/catalog/institutions', async (req) => {
    requirePermission(req, ['blueprints', 'exams'], ...CATALOG_ROLES);
    const { rows } = await db.query(`SELECT i.id, i.code, i.name, i.kind, i.website, i.admission_url, i.campus, i.logo_url,
        i.exam_format_type, i.exam_pattern_summary, i.is_active, i.updated_at,
        coalesce((SELECT json_agg(json_build_object('id', u.id, 'code', u.code, 'name', u.name, 'examFormat', u.exam_format, 'examDate', u.exam_date,
          'examDateSource', u.exam_date_source, 'isActive', u.is_active) ORDER BY u.code) FROM admission_units u WHERE u.institution_id = i.id), '[]') units,
        coalesce((SELECT json_agg(json_build_object('id', p.id, 'slug', p.slug, 'name', p.name, 'degree', p.degree, 'track', p.track,
          'academicUnitId', p.academic_unit_id, 'durationYears', p.duration_years, 'totalCredits', p.total_credits, 'isActive', p.is_active) ORDER BY p.name) FROM programs p WHERE p.institution_id = i.id), '[]') programs,
        coalesce((SELECT json_agg(json_build_object('id', c.id, 'label', c.label, 'semester', c.semester, 'applicationsOpen', c.applications_open, 'applicationsClose', c.applications_close,
          'examDate', c.exam_date, 'applicationFeePaisa', c.application_fee_paisa, 'sourceUrl', c.source_url, 'requirements', c.requirements, 'questionTypes', c.question_types) ORDER BY c.label)
          FROM admission_cycles c WHERE c.institution_id = i.id), '[]') cycles,
        (SELECT count(*)::int FROM blueprints b JOIN admission_units u ON u.id = b.unit_id WHERE u.institution_id = i.id AND b.is_active) AS pattern_count,
        (SELECT count(*)::int FROM exams e WHERE e.institution_code = i.code AND e.status != 'draft') AS exam_count
      FROM institutions i ORDER BY i.name`);
    return { institutions: rows };
  });

  /** Units and programs are switched off (PUT with isActive: false), never deleted: targets and exams point at them.
   *  A cycle holds only dates, so it can be removed. */
  app.delete('/api/v2/management/catalog/institutions/:code/cycles/:label', async (req) => {
    const me = requirePermission(req, 'blueprints', ...CATALOG_ROLES);
    const { code, label } = z.object({ code: z.string(), label: z.string().min(1).max(40) }).parse(req.params);
    return db.tx(async (t) => {
      const { rows: [c] } = await t.query<any>(`DELETE FROM admission_cycles c USING institutions i
        WHERE c.institution_id = i.id AND i.code = $1 AND c.label = $2 RETURNING c.id`, [code.toUpperCase(), label]);
      if (!c) throw notFound('admission cycle');
      await audit(t, 'content', me.userId, 'catalog.cycle_delete', 'admission_cycle', c.id, { before: { code, label } });
      return { deleted: true };
    });
  });
}
