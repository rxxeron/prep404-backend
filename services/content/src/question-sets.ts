// Model tests, past papers (question sets), and shared reading/cloze passages.
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../../../packages/platform/src/db.ts';
import { audit, emit } from '../../../packages/platform/src/events.ts';
import { PassageSaved, Topics } from '../../../packages/platform/src/contracts.ts';
import { AppError, conflict, notFound, requirePermission } from '../../../packages/platform/src/http.ts';

const SET_ROLES = ['question_setter', 'reviewer', 'content_lead', 'admin'] as const;
const EXAM_ROLES = ['content_lead', 'admin'] as const;

const SetCode = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{1,62}$/);
const SectionSchema = z.object({
  code: z.string().trim().min(1).max(40),
  title: z.string().trim().min(1).max(120),
  subjectCode: z.string().trim().max(40).nullish(),
  questionIds: z.array(z.string().uuid()).max(200),
});
const QuestionSetIn = z.object({
  title: z.string().trim().min(3).max(160),
  institutionCode: z.string().trim().min(2).max(20).transform((s) => s.toUpperCase()),
  sourceKind: z.enum(['past_paper', 'model_test', 'book', 'original']),
  examYear: z.number().int().min(1990).max(2100).nullish(),
  session: z.enum(['spring', 'summer', 'fall']).nullish(),
  edition: z.string().trim().max(80).nullish(),
  blueprintCode: z.string().trim().max(64).nullish(),
  status: z.enum(['draft', 'ready', 'retired']).default('draft'),
  sections: z.array(SectionSchema).max(20).default([]),
});

const PassageIn = z.object({
  kind: z.enum(['cloze', 'reading', 'word_box', 'data_table', 'figure']),
  title: z.string().trim().max(160).optional(),
  instructions: z.string().trim().max(1000).optional(),
  body: z.string().trim().min(5).max(12000),
  wordBox: z.array(z.string().trim().min(1).max(80)).max(60).optional(),
  subjectCode: z.string().trim().max(40).optional(),
});

export function questionSets(app: FastifyInstance, deps: { db: Db; now: () => Date }) {
  const { db, now } = deps;

  app.get('/api/v2/management/passages', async (req) => {
    requirePermission(req, ['questions', 'stats'], ...SET_ROLES, 'analyst');
    const f = z.object({ subjectCode: z.string().trim().max(40).optional(), limit: z.coerce.number().int().min(1).max(100).default(50) }).parse(req.query);
    const { rows } = await db.query(
      `SELECT id, kind, title, instructions, body, word_box, subject_code, created_at
         FROM passages
        WHERE ($1::text IS NULL OR subject_code = $1)
        ORDER BY created_at DESC LIMIT $2`,
      [f.subjectCode ?? null, f.limit],
    );
    return { items: rows };
  });

  app.post('/api/v2/management/passages', async (req, reply) => {
    const me = requirePermission(req, 'questions', ...SET_ROLES);
    const b = PassageIn.parse(req.body);
    const p = await db.tx(async (t) => {
      const { rows: [p] } = await t.query<any>(
      `INSERT INTO passages (kind, title, instructions, body, word_box, subject_code, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [b.kind, b.title ?? null, b.instructions ?? null, b.body, b.wordBox ?? [], b.subjectCode ?? null, me.userId],
    );
      await emit(t, Topics.passageSaved, p.id, PassageSaved.parse({ passageId: p.id, title: b.title ?? null, instructions: b.instructions ?? null, body: b.body, wordBox: b.wordBox ?? [] }));
      await audit(t, 'content', me.userId, 'passage.create', 'passage', p.id, { after: { kind: b.kind, title: b.title ?? null } });
      return p;
    });
    return reply.status(201).send({ id: p.id });
  });

  app.get('/api/v2/management/question-sets', async (req) => {
    requirePermission(req, ['questions', 'exams', 'stats'], ...SET_ROLES, 'analyst');
    const f = z.object({
      institution: z.string().trim().max(20).optional(),
      sourceKind: z.enum(['past_paper', 'model_test', 'book', 'original']).optional(),
      status: z.enum(['draft', 'ready', 'retired']).optional(),
    }).parse(req.query);
    const inst = f.institution ? f.institution.toUpperCase() : null;
    const { rows } = await db.query(
      `SELECT s.code, s.title, s.institution_code, s.source_kind, s.exam_year, s.session, s.edition, s.blueprint_code, s.status, s.sections, s.updated_at,
              count(i.question_id)::int AS question_count,
              count(q.id) FILTER (WHERE q.status = 'approved')::int AS approved_count
         FROM question_sets s
         LEFT JOIN question_set_items i ON i.set_code = s.code
         LEFT JOIN questions q ON q.id = i.question_id
        WHERE ($1::text IS NULL OR s.institution_code = $1)
          AND ($2::text IS NULL OR s.source_kind = $2)
          AND ($3::text IS NULL OR s.status = $3)
        GROUP BY s.code
        ORDER BY s.updated_at DESC, s.code LIMIT 200`,
      [inst, f.sourceKind ?? null, f.status ?? null],
    );
    return { items: rows };
  });

  app.put('/api/v2/management/question-sets/:code', async (req) => {
    const me = requirePermission(req, 'questions', ...SET_ROLES);
    const { code } = z.object({ code: SetCode }).parse(req.params);
    const b = QuestionSetIn.parse(req.body);

    const flat: Array<{ sectionCode: string; questionId: string }> = [];
    const seen = new Set<string>();
    for (const sec of b.sections) {
      for (const qid of sec.questionIds) {
        if (seen.has(qid)) continue;
        seen.add(qid);
        flat.push({ sectionCode: sec.code, questionId: qid });
      }
    }

    return db.tx(async (t) => {
      if (flat.length > 0) {
        const ids = flat.map((x) => x.questionId);
        const { rows: found } = await t.query<{ id: string }>(`SELECT id FROM questions WHERE id = ANY($1::uuid[])`, [ids]);
        if (found.length !== ids.length) {
          throw new AppError(400, 'unknown_question', 'one or more questionIds do not exist in the bank');
        }
      }

      await t.query(
        `INSERT INTO question_sets (code, title, institution_code, source_kind, exam_year, session, edition, blueprint_code, status, sections, created_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12)
         ON CONFLICT (code) DO UPDATE SET
           title = EXCLUDED.title,
           institution_code = EXCLUDED.institution_code,
           source_kind = EXCLUDED.source_kind,
           exam_year = EXCLUDED.exam_year,
           session = EXCLUDED.session,
           edition = EXCLUDED.edition,
           blueprint_code = EXCLUDED.blueprint_code,
           status = EXCLUDED.status,
           sections = EXCLUDED.sections,
           updated_at = EXCLUDED.updated_at`,
        [code, b.title, b.institutionCode, b.sourceKind, b.examYear ?? null, b.session ?? null, b.edition ?? null,
          b.blueprintCode ?? null, b.status, JSON.stringify(b.sections), me.userId, now()],
      );

      await t.query(`DELETE FROM question_set_items WHERE set_code = $1`, [code]);
      for (const [idx, item] of flat.entries()) {
        await t.query(
          `INSERT INTO question_set_items (set_code, section_code, position, question_id) VALUES ($1, $2, $3, $4)`,
          [code, item.sectionCode, idx + 1, item.questionId],
        );
      }

      await audit(t, 'content', me.userId, 'question_set.save', 'question_set', code, {
        after: { title: b.title, institutionCode: b.institutionCode, sourceKind: b.sourceKind, questionCount: flat.length, status: b.status },
      });
      return { code, questionCount: flat.length };
    });
  });

  app.post('/api/v2/management/question-sets/:code/exams', async (req, reply) => {
    const me = requirePermission(req, 'exams', ...EXAM_ROLES);
    const { code } = z.object({ code: SetCode }).parse(req.params);
    const b = z.object({
      slug: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{2,78}$/),
      categorySlug: z.string().trim().regex(/^[a-z0-9_]{2,40}$/),
      durationSec: z.number().int().min(300).max(18000),
      title: z.string().trim().min(3).max(160).optional(),
    }).parse(req.body);

    const out = await db.tx(async (t) => {
      const { rows: [setRow] } = await t.query<any>(`SELECT * FROM question_sets WHERE code = $1`, [code]);
      if (!setRow) throw notFound('question set');

      const { rows: [cat] } = await t.query<any>(`SELECT slug FROM exam_categories WHERE slug = $1`, [b.categorySlug]);
      if (!cat) throw new AppError(400, 'unknown_category', `exam category '${b.categorySlug}' does not exist`);

      const { rows: items } = await t.query<{ question_id: string; version: number; section_code: string }>(
        `SELECT i.question_id, q.approved_version AS version, i.section_code
           FROM question_set_items i
           JOIN questions q ON q.id = i.question_id
          WHERE i.set_code = $1 AND q.status = 'approved' AND q.approved_version IS NOT NULL
          ORDER BY i.position`,
        [code],
      );
      if (!items.length) {
        throw conflict('no_approved_questions', 'approve at least one question in this set before creating an exam');
      }

      const opensAt = new Date(now().getTime() + 3_600_000);
      const closesAt = new Date(opensAt.getTime() + Math.max(b.durationSec * 1000, 7_200_000));

      const { rows: [ex] } = await t.query<any>(
        `INSERT INTO exams (slug, title, category_slug, institution_code, opens_at, closes_at, duration_sec, status, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'draft', $8)
         ON CONFLICT (slug) DO NOTHING
         RETURNING id`,
        [b.slug, b.title ?? setRow.title, b.categorySlug, setRow.institution_code, opensAt, closesAt, b.durationSec, me.userId],
      );
      if (!ex) throw conflict('slug_taken', 'an exam with this slug already exists');

      const rawSections: Array<{ code?: string; title?: string }> = Array.isArray(setRow.sections) ? setRow.sections : [];
      const sectionTitleByCode = new Map<string, string>();
      for (const s of rawSections) {
        if (s?.code) sectionTitleByCode.set(s.code, s.title || s.code);
      }
      const sectionPosByCode = new Map<string, number>();
      for (const it of items) {
        if (!sectionPosByCode.has(it.section_code)) {
          const pos = sectionPosByCode.size + 1;
          sectionPosByCode.set(it.section_code, pos);
          await t.query(
            `INSERT INTO exam_sections (exam_id, position, title) VALUES ($1, $2, $3)`,
            [ex.id, pos, sectionTitleByCode.get(it.section_code) || it.section_code || `Section ${pos}`],
          );
        }
      }

      for (const [idx, it] of items.entries()) {
        await t.query(
          `INSERT INTO exam_items (exam_id, position, section_pos, question_id, version) VALUES ($1, $2, $3, $4, $5)`,
          [ex.id, idx + 1, sectionPosByCode.get(it.section_code) ?? 1, it.question_id, it.version],
        );
      }

      await audit(t, 'content', me.userId, 'question_set.create_exam', 'exam', ex.id, {
        after: { setCode: code, slug: b.slug, itemCount: items.length },
      });
      return { id: ex.id as string, itemCount: items.length };
    });

    return reply.status(201).send(out);
  });
}
