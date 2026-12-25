// How each university's admission test really looks (exam_rules): which programs sit the same test, its sections, questions, marks and time.
// A learner picks programs; this says which tests those are. A figure nobody published is null, and a test whose sources leave something
// open says so (`confirmed: false`), so the app never shows a guess as a fact.
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { audit, emit } from '../../../packages/platform/src/events.ts';
import { ExamRuleSaved, Topics } from '../../../packages/platform/src/contracts.ts';
import { requirePermission, notFound, AppError } from '../../../packages/platform/src/http.ts';

const Section = z.object({
  name: z.string().trim().min(2).max(80),
  /** mixed: the source does not say whether it is multiple choice */
  kind: z.enum(['mcq', 'written', 'drawing', 'mixed']),
  subjects: z.array(z.string().min(1).max(40)).max(6),
  /** the learner takes this many of `subjects` */
  choose: z.number().int().min(1).max(5).optional(),
  questions: z.number().int().min(1).max(300).optional(),
  marks: z.number().positive().max(1_000).optional(),
  minutes: z.number().int().min(1).max(400).optional(),
  words: z.number().int().min(1).max(2_000).optional(),
  /** codes of the topics this section asks; none: every topic of its subjects */
  topics: z.array(z.string().min(1).max(60)).max(60).optional(),
  /** questions about a text to read */
  reading: z.boolean().optional(),
  /** questions in our own mock when the university does not publish the number */
  estimate: z.number().int().min(1).max(300).optional(),
}).strict().refine((s) => s.choose === undefined || s.choose < s.subjects.length, 'choose fewer subjects than there are');
const RuleIn = z.object({
  institutionCode: z.string().regex(/^[A-Za-z0-9]{2,12}$/).transform((v) => v.toUpperCase()), name: z.string().trim().min(2).max(120),
  programs: z.array(z.string().regex(/^[a-z0-9-]{2,60}$/)).min(1).max(60).transform((v) => [...new Set(v)]),
  minutes: z.number().int().min(10).max(400).nullish(), negativeMark: z.number().min(0).max(5).nullish(), calculator: z.boolean().nullish(),
  viva: z.string().trim().max(300).nullish(), note: z.string().trim().max(600).nullish(), sections: z.array(Section).min(1).max(12),
  paperLanguage: z.enum(['en', 'any']).default('en'),
  openPoints: z.array(z.string().trim().min(3).max(400)).max(10).default([]),
  source: z.string().trim().min(3).max(300), sourceUrl: z.string().url().startsWith('https://').nullish(), checkedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});
type SectionRow = z.infer<typeof Section>;

const total = (sections: SectionRow[], field: 'questions' | 'marks' | 'minutes') =>
  (sections.every((s) => s[field] !== undefined) ? sections.reduce((n, s) => n + s[field]!, 0) : null);
const jsonOf = <T>(v: unknown): T => (typeof v === 'string' ? JSON.parse(v) : v) as T;
function view(r: any) {
  const sections = jsonOf<SectionRow[]>(r.sections);
  return { code: r.code, institutionCode: r.institution_code, name: r.name,
    /** the same ids a learner's targets use */
    programs: (r.programs as string[]).map((p) => `${r.institution_code}_${p}`), minutes: r.minutes, questions: total(sections, 'questions'), marks: total(sections, 'marks'),
    /** every section has its own clock */
    timedSections: sections.length > 1 && total(sections, 'minutes') !== null,
    negativeMark: r.negative_mark === null ? null : Number(r.negative_mark), calculator: r.calculator, viva: r.viva, note: r.note, sections, paperLanguage: r.paper_language,
    confirmed: r.open_points.length === 0, openPoints: r.open_points, source: r.source, sourceUrl: r.source_url, checkedOn: r.checked_day };
}
const COLUMNS = `code, institution_code, name, programs, minutes, negative_mark, calculator, viva, note, sections, open_points, source, source_url, checked_on::text checked_day, paper_language, revision`;

export function examRules(app: FastifyInstance, deps: { db: Db; uuid: (key: string) => string }) {
  const { db, uuid } = deps;

  /** Sends the test to assessment, which makes mocks of it. Topic codes become ids here, because only content knows them. */
  async function publish(q: Queryable, code: string, revision: number, r: any | null) {
    const sections = r ? jsonOf<SectionRow[]>(r.sections) : [];
    const { rows: topics } = await q.query<any>(`SELECT t.id, t.code, s.code subject FROM topics t JOIN chapters c ON c.id = t.chapter_id JOIN subjects s ON s.id = c.subject_id WHERE t.code = ANY($1::text[]) ORDER BY t.id`, [sections.flatMap((s) => s.topics ?? [])]);
    await emit(q, Topics.examRuleSaved, uuid(`exam_rule:${code}`), ExamRuleSaved.parse({ code, revision, rule: r && { name: r.name, institutionCode: r.institution_code, minutes: r.minutes,
      negativeMark: r.negative_mark === null ? null : Number(r.negative_mark), paperLanguage: r.paper_language,
      sections: sections.map((s) => ({ ...s, topicIds: topics.filter((t) => s.topics?.includes(t.code) && s.subjects.includes(t.subject)).map((t) => t.id) })) } }));
  }

  /** Public. All tests, or with `programs` (AUST_cse,EWU_bba) only the ones for those, in the order they were picked; programs that share a
   *  test give it once. `unknown`: programs nobody has written the test down for yet. */
  app.get('/api/v2/catalog/admission-exams', async (req, reply) => {
    const { programs, institution } = z.object({
      programs: z.string().max(4_000).transform((v) => [...new Set(v.split(',').map((x) => x.trim()).filter(Boolean))]).optional(),
      institution: z.string().max(12).transform((v) => v.toUpperCase()).optional() }).parse(req.query);
    reply.header('cache-control', 'public, max-age=300');
    const { rows } = await db.query<any>(`SELECT ${COLUMNS} FROM exam_rules WHERE $1::text IS NULL OR institution_code = $1 ORDER BY institution_code, code`, [institution ?? null]);
    const exams = rows.map(view); if (!programs) return { exams, unknown: [] };
    const of = (p: string) => exams.find((e) => e.programs.some((x) => x.toLowerCase() === p.toLowerCase()));
    return { exams: [...new Set(programs.map(of).filter((e) => e !== undefined))], unknown: programs.filter((p) => !of(p)) };
  });

  /** For the staff portal: always what is saved now. */
  app.get('/api/v2/management/admission-exams', async (req, reply) => {
    requirePermission(req, ['blueprints', 'exams'], 'content_lead', 'admin'); reply.header('cache-control', 'no-store');
    return { exams: (await db.query<any>(`SELECT ${COLUMNS} FROM exam_rules ORDER BY institution_code, name`)).rows.map(view) };
  });

  /** Its programs then have no test until another one takes them. The audit log keeps what it was. */
  app.delete('/api/v2/management/admission-exams/:code', async (req) => {
    const me = requirePermission(req, 'blueprints', 'content_lead', 'admin'); const { code } = req.params as { code: string };
    return db.tx(async (q) => {
      const { rows: [gone] } = await q.query<any>(`DELETE FROM exam_rules WHERE code = $1 RETURNING ${COLUMNS}`, [code]); if (!gone) throw notFound('admission test');
      await publish(q, code, Math.max(Date.now(), Number(gone.revision) + 1), null);
      await audit(q, 'content', me.userId, 'exam_rule.delete', 'exam_rule', code, { before: view(gone) });
      return { deleted: true };
    });
  });

  /** Corrects a test, or adds one. A program sits one test only, so it is refused while another test still has it. */
  app.put('/api/v2/management/admission-exams/:code', async (req) => {
    const me = requirePermission(req, 'blueprints', 'content_lead', 'admin'); const { code } = z.object({ code: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,62}$/) }).parse(req.params);
    const b = RuleIn.parse(req.body); const minutes = total(b.sections, 'minutes');
    if (b.minutes && minutes !== null && minutes !== b.minutes) throw new AppError(400, 'time_does_not_add_up', `the sections take ${minutes} minutes, the test ${b.minutes}`);
    return db.tx(async (q) => {
      await q.query(`SELECT pg_advisory_xact_lock(hashtext('exam_rules'))`);               // two saves at once cannot both claim a program
      const { rows: known } = await q.query<{ code: string }>(`SELECT code FROM subjects`); const wrong = b.sections.flatMap((s) => s.subjects).filter((s) => !known.some((k) => k.code === s));
      if (wrong.length) throw new AppError(400, 'unknown_subject', `unknown subject(s): ${[...new Set(wrong)].join(', ')}`);
      const { rows: [inst] } = await q.query<any>(`SELECT id FROM institutions WHERE code = $1`, [b.institutionCode]); if (!inst) throw new AppError(400, 'unknown_institution', 'no such institution in the catalog');
      const { rows: have } = await q.query<{ slug: string }>(`SELECT slug FROM programs WHERE institution_id = $1 AND slug = ANY($2::text[])`, [inst.id, b.programs]);
      const topics = [...new Set(b.sections.flatMap((s) => s.topics ?? []))]; const { rows: real } = await q.query<{ code: string }>(`SELECT DISTINCT code FROM topics WHERE code = ANY($1::text[])`, [topics]);
      const strange = topics.filter((t) => !real.some((x) => x.code === t)); if (strange.length) throw new AppError(400, 'unknown_topic', `unknown topic(s): ${strange.join(', ')}`);
      const missing = b.programs.filter((p) => !have.some((h) => h.slug === p)); if (missing.length) throw new AppError(400, 'unknown_program', `not in the catalog: ${missing.join(', ')}`);
      const { rows: [taken] } = await q.query<any>(`SELECT code, name FROM exam_rules WHERE institution_code = $1 AND code <> $2 AND programs && $3::text[] LIMIT 1`, [b.institutionCode, code, b.programs]);
      if (taken) throw new AppError(409, 'program_has_a_test', `one of these programs already sits "${taken.name}" (${taken.code})`);
      const { rows: [before] } = await q.query<any>(`SELECT ${COLUMNS} FROM exam_rules WHERE code = $1`, [code]);
      const { rows: [r] } = await q.query<any>(`INSERT INTO exam_rules (code, institution_code, name, programs, minutes, negative_mark, calculator, viva, note, sections, open_points, source, source_url, checked_on, updated_by, paper_language, revision)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) ON CONFLICT (code) DO UPDATE SET institution_code = EXCLUDED.institution_code, name = EXCLUDED.name, programs = EXCLUDED.programs,
          minutes = EXCLUDED.minutes, negative_mark = EXCLUDED.negative_mark, calculator = EXCLUDED.calculator, viva = EXCLUDED.viva, note = EXCLUDED.note, sections = EXCLUDED.sections,
          open_points = EXCLUDED.open_points, source = EXCLUDED.source, source_url = EXCLUDED.source_url, checked_on = EXCLUDED.checked_on, updated_by = EXCLUDED.updated_by, paper_language = EXCLUDED.paper_language, revision = greatest(EXCLUDED.revision, exam_rules.revision + 1), updated_at = now() RETURNING ${COLUMNS}`,
        [code, b.institutionCode, b.name, b.programs, b.minutes ?? null, b.negativeMark ?? null, b.calculator ?? null, b.viva ?? null, b.note ?? null, JSON.stringify(b.sections), b.openPoints, b.source, b.sourceUrl ?? null, b.checkedOn, me.userId, b.paperLanguage, Date.now()]);
      await publish(q, code, Number(r.revision), r);
      await audit(q, 'content', me.userId, 'exam_rule.upsert', 'exam_rule', code, { before: before ? view(before) : null, after: view(r) });
      return view(r);
    });
  });
}
