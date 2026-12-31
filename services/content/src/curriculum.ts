// The curriculum as staff keep it: subjects, their chapters (by HSC paper) and topics. Staff add and rename; nothing is deleted here,
// because questions, plans and practice paths point at these ids.
import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { audit } from '../../../packages/platform/src/events.ts';
import { AppError, conflict, notFound, requirePermission } from '../../../packages/platform/src/http.ts';

const Name = z.string().trim().min(2).max(120); const NameBn = z.string().trim().min(2).max(120).nullish();
const Id = z.object({ id: z.coerce.number().int().positive().max(2_147_483_647) }); const ParentId = z.number().int().positive().max(2_147_483_647);
const Paper = z.union([z.literal(1), z.literal(2)]).nullish(); const ChapterNumber = z.number().int().min(1).max(99).nullish();
const SubjectIn = z.object({ name: Name }).strict();
const ChapterIn = z.object({ subjectId: ParentId, name: Name, nameBn: NameBn, paper: Paper, chapterNumber: ChapterNumber }).strict();
const TopicIn = z.object({ chapterId: ParentId, name: Name, nameBn: NameBn }).strict();

/** A code from the English name ("Newton's Laws" -> newton_s_laws). A name without Latin letters gets one from its hash. */
export function codeFor(kind: string, name: string): string {
  const code = name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^[^a-z]+|_+$/g, '').slice(0, 38).replace(/_+$/, '');
  return code.length >= 2 ? code : `${kind}_${createHash('sha256').update(name).digest('hex').slice(0, 10)}`;
}
/** Two names are the same when only capitals, spacing or punctuation differ. */
const SAME = (column: string, param: string) => `regexp_replace(lower(${column}), '[[:space:][:punct:]]+', '', 'g') = regexp_replace(lower(${param}::text), '[[:space:][:punct:]]+', '', 'g')`;

export function curriculum(app: FastifyInstance, deps: { db: Db }) {
  const { db } = deps;
  const READERS = ['content_lead', 'question_setter', 'reviewer', 'admin'] as const; const WRITERS = ['content_lead', 'admin'] as const;

  /** Everything, also subjects without chapters and chapters without topics, and never from a cache: staff must see what they just added. */
  app.get('/api/v2/management/curriculum', async (req, reply) => {
    requirePermission(req, ['questions', 'exams', 'blueprints'], ...READERS);
    // "questions" is what learners can get; "drawable" leaves out those that need a reading text, which a drawn paper cannot use
    const { rows } = await db.query<any>(`WITH counted AS MATERIALIZED (SELECT topic_id, count(*) FILTER (WHERE status = 'approved' AND approved_version IS NOT NULL)::int usable,
          count(*) FILTER (WHERE status = 'in_review')::int in_review FROM questions GROUP BY topic_id),
        drawn AS MATERIALIZED (SELECT q.topic_id, count(*)::int n FROM questions q WHERE ${DRAWABLE} GROUP BY q.topic_id)
      SELECT s.id, s.code, s.name, coalesce((SELECT json_agg(json_build_object('id', c.id, 'code', c.code, 'name', c.name, 'nameBn', c.name_bn, 'paper', c.paper, 'chapterNumber', c.chapter_number,
          'topics', coalesce((SELECT json_agg(json_build_object('id', t.id, 'code', t.code, 'name', t.name, 'nameBn', t.name_bn, 'questions', coalesce(n.usable, 0), 'drawable', coalesce(d.n, 0), 'inReview', coalesce(n.in_review, 0))
            ORDER BY t.sort_order, t.name) FROM topics t LEFT JOIN counted n ON n.topic_id = t.id LEFT JOIN drawn d ON d.topic_id = t.id WHERE t.chapter_id = c.id), '[]'))
          ORDER BY c.paper NULLS FIRST, c.sort_order, c.name) FROM chapters c WHERE c.subject_id = s.id), '[]') chapters
      FROM subjects s ORDER BY s.name`);
    return reply.header('cache-control', 'no-store').send({ subjects: rows.map((r) => ({ ...r, chapters: typeof r.chapters === 'string' ? JSON.parse(r.chapters) : r.chapters })) });
  });

  /** The parent row is locked first, so two people adding the same name at once cannot both succeed. */
  async function lockParent(t: Queryable, table: 'subjects' | 'chapters', id: number) {
    const { rows } = await t.query(`SELECT 1 FROM ${table} WHERE id = $1::int FOR UPDATE`, [id]);
    if (!rows.length) throw notFound(table === 'subjects' ? 'subject' : 'chapter');
  }
  async function refuseTwin(t: Queryable, what: string, sql: string, args: unknown[]) {
    const { rows: [twin] } = await t.query<{ name: string }>(sql, args);
    if (twin) throw conflict('already_exists', `this ${what} is already there: ${twin.name}`);
  }

  /** A code may be taken by a longer name cut at the same place, or by the same chapter name in the other paper: then it gets a number. */
  async function freeCode(t: Queryable, code: string, sql: string, args: unknown[]) {
    const taken = new Set((await t.query<{ code: string }>(sql, args)).rows.map((r) => r.code));
    let out = code; for (let n = 2; taken.has(out); n++) out = `${code}_${n}`; return out;
  }

  app.post('/api/v2/management/curriculum/subjects', async (req, reply) => {
    const me = requirePermission(req, 'questions', ...WRITERS); const b = SubjectIn.parse(req.body);
    const out = await db.tx(async (t) => {
      await t.query(`LOCK TABLE subjects IN SHARE ROW EXCLUSIVE MODE`);
      await refuseTwin(t, 'subject', `SELECT name FROM subjects WHERE ${SAME('name', '$1')}`, [b.name]);
      const code = await freeCode(t, codeFor('subject', b.name), `SELECT code FROM subjects`, []);
      const { rows: [s] } = await t.query<any>(`INSERT INTO subjects (code, name) VALUES ($1, $2) RETURNING id, code, name`, [code, b.name]);
      await audit(t, 'content', me.userId, 'subject.add', 'subject', String(s.id), { after: s }); return s;
    });
    return reply.status(201).send(out);
  });

  app.post('/api/v2/management/curriculum/chapters', async (req, reply) => {
    const me = requirePermission(req, 'questions', ...WRITERS); const b = ChapterIn.parse(req.body);
    const out = await db.tx(async (t) => {
      await lockParent(t, 'subjects', b.subjectId);
      await refuseTwin(t, 'chapter', `SELECT name FROM chapters WHERE subject_id = $1 AND paper IS NOT DISTINCT FROM $3::smallint AND ${SAME('name', '$2')}`, [b.subjectId, b.name, b.paper ?? null]);
      const code = await freeCode(t, codeFor('chapter', b.name), `SELECT code FROM chapters WHERE subject_id = $1`, [b.subjectId]);
      const { rows: [c] } = await t.query<any>(`INSERT INTO chapters (subject_id, paper, chapter_number, code, name, name_bn, sort_order)
        SELECT $1, $2::smallint, $3::smallint, $4, $5, $6,
          (SELECT coalesce(max(sort_order), 0) + 1 FROM chapters WHERE subject_id = $1 AND paper IS NOT DISTINCT FROM $2::smallint)
        RETURNING id, code, name, name_bn "nameBn", paper, chapter_number "chapterNumber"`, [b.subjectId, b.paper ?? null, b.chapterNumber ?? null, code, b.name, b.nameBn ?? null]);
      await audit(t, 'content', me.userId, 'chapter.add', 'chapter', String(c.id), { after: { ...c, subjectId: b.subjectId } }); return c;
    });
    return reply.status(201).send(out);
  });

  app.post('/api/v2/management/curriculum/topics', async (req, reply) => {
    const me = requirePermission(req, 'questions', ...WRITERS); const b = TopicIn.parse(req.body);
    const out = await db.tx(async (t) => {
      await lockParent(t, 'chapters', b.chapterId);
      await refuseTwin(t, 'topic', `SELECT name FROM topics WHERE chapter_id = $1 AND ${SAME('name', '$2')}`, [b.chapterId, b.name]);
      const code = await freeCode(t, codeFor('topic', b.name), `SELECT code FROM topics WHERE chapter_id = $1`, [b.chapterId]);
      const { rows: [x] } = await t.query<any>(`INSERT INTO topics (chapter_id, code, name, name_bn, sort_order)
        VALUES ($1, $2, $3, $4, (SELECT coalesce(max(sort_order), 0) + 1 FROM topics WHERE chapter_id = $1)) RETURNING id, code, name, name_bn "nameBn"`, [b.chapterId, code, b.name, b.nameBn ?? null]);
      await audit(t, 'content', me.userId, 'topic.add', 'topic', String(x.id), { after: { ...x, chapterId: b.chapterId } }); return x;
    });
    return reply.status(201).send(out);
  });

  // ---------- renaming; codes and ids stay, because other data points at them ----------
  const KINDS = {
    subjects: { what: 'subject', parent: null, body: z.object({ name: Name }).strict() },
    chapters: { what: 'chapter', parent: 'subject_id', body: z.object({ name: Name, nameBn: NameBn, paper: Paper, chapterNumber: ChapterNumber }).strict() },
    topics: { what: 'topic', parent: 'chapter_id', body: z.object({ name: Name, nameBn: NameBn }).strict() },
  } as const;
  async function rename(req: any, table: keyof typeof KINDS) {
    const me = requirePermission(req, 'questions', ...WRITERS); const { id } = Id.parse(req.params); const k = KINDS[table];
    const b = k.body.parse(req.body) as { name: string; nameBn?: string | null; paper?: 1 | 2 | null; chapterNumber?: number | null };
    return db.tx(async (t) => {
      // the same lock as adding takes, parent before child, so two renames cannot end in one name
      if (table === 'subjects') await t.query(`LOCK TABLE subjects IN SHARE ROW EXCLUSIVE MODE`);
      else {
        const { rows: [at] } = await t.query<{ parent: number }>(`SELECT ${k.parent} parent FROM ${table} WHERE id = $1::int`, [id]); if (!at) throw notFound(k.what);
        await lockParent(t, table === 'chapters' ? 'subjects' : 'chapters', at.parent);
      }
      const { rows: [old] } = await t.query<any>(`SELECT * FROM ${table} WHERE id = $1::int FOR UPDATE`, [id]); if (!old) throw notFound(k.what);
      const paper = b.paper === undefined ? old.paper : b.paper;
      await refuseTwin(t, k.what, `SELECT name FROM ${table} WHERE id <> $1 AND ${SAME('name', '$2')}${k.parent ? ` AND ${k.parent} = $3` : ''}${table === 'chapters' ? ' AND paper IS NOT DISTINCT FROM $4::smallint' : ''}`,
        [id, b.name, ...(k.parent ? [old[k.parent]] : []), ...(table === 'chapters' ? [paper ?? null] : [])]);
      const after: Record<string, unknown> = { name: b.name };
      if (b.nameBn !== undefined) after.name_bn = b.nameBn; if (b.paper !== undefined) after.paper = b.paper; if (b.chapterNumber !== undefined) after.chapter_number = b.chapterNumber;
      const cols = Object.keys(after);
      await t.query(`UPDATE ${table} SET ${cols.map((c, i) => `${c} = $${i + 2}`).join(', ')} WHERE id = $1`, [id, ...Object.values(after)]);
      await audit(t, 'content', me.userId, `${k.what}.rename`, k.what, String(id), { before: Object.fromEntries(cols.map((c) => [c, old[c]])), after });
      return { id, name: b.name };
    });
  }
  app.put('/api/v2/management/curriculum/subjects/:id', (req) => rename(req, 'subjects'));
  app.put('/api/v2/management/curriculum/chapters/:id', (req) => rename(req, 'chapters'));
  app.put('/api/v2/management/curriculum/topics/:id', (req) => rename(req, 'topics'));
}

// ---------- papers made of parts ----------
/** One part of a paper: so many questions from these topics. A chapter test has one part per chapter, a model test one per subject. */
export const PaperPart = z.object({ title: z.string().trim().min(1).max(120), topicIds: z.array(ParentId).min(1).max(400), count: z.number().int().min(1).max(300) });
export const PaperParts = z.array(PaperPart).min(1).max(60).refine((p) => p.reduce((n, x) => n + x.count, 0) <= 300, 'a paper has at most 300 questions')
  // parts that share a topic could take each other's questions, and then the check and the saving would not agree
  .refine((p) => { const all = p.flatMap((x) => [...new Set(x.topicIds)]); return new Set(all).size === all.length; }, 'a topic can be in one part only');
export const Level = z.enum(['mixed', 'easy', 'medium', 'hard']).default('mixed');
type Part = z.infer<typeof PaperPart>;
/** Word for word the condition of the index questions_drawable. */
const DRAWABLE = `q.status = 'approved' AND q.approved_version IS NOT NULL AND q.kind = 'mcq' AND q.passage_id IS NULL`;

/** Draws the questions of every part, shared evenly over its topics. No question comes twice, as a topic is in one part only. Left out: questions of another exam that is not
 *  over yet (a draft too: both could be published later), questions that need a text of their own, and ones misread from a book (the next question stuck on, or a formula full of false signs). */
export async function drawParts(q: Queryable, parts: Part[], level: z.infer<typeof Level>): Promise<{ title: string; wanted: number; ids: string[] }[]> {
  const out = [];
  for (const p of parts) {
    // in every topic it starts at a random id and reads on, round to where it began: an index gives those rows without reading the topic
    const from = (part: 0 | 1) => `(SELECT ${part} half, q.id FROM questions q WHERE q.topic_id = s.topic AND ${DRAWABLE} AND q.id ${part ? '<' : '>='} s.start
            AND ($2 = 'mixed' OR q.difficulty::text = $2) AND q.stem !~ '\\|\\s*[0O০]?[0-9০-৯]{1,3}\\s*[.)।]' AND q.stem !~ '∀|\\\\forall'
            AND NOT EXISTS (SELECT 1 FROM exam_items ei JOIN exams e ON e.id = ei.exam_id WHERE ei.question_id = q.id AND e.status IN ('draft', 'scheduled', 'live') AND e.closes_at > now())
          ORDER BY q.id LIMIT $3)`;
    const { rows } = await q.query<{ id: string }>(`WITH s AS MATERIALIZED (SELECT topic, gen_random_uuid() AS start FROM unnest($1::int[]) topic)
      SELECT id FROM (SELECT c.id, row_number() OVER (PARTITION BY s.topic ORDER BY c.half, c.id) turn FROM s CROSS JOIN LATERAL (${from(0)} UNION ALL ${from(1)}) c) y
      ORDER BY turn, random() LIMIT $3`, [[...new Set(p.topicIds)], level, p.count]);
    out.push({ title: p.title, wanted: p.count, ids: rows.map((r) => r.id) });
  }
  return out;
}
export function refuseShort(drawn: { title: string; wanted: number; ids: string[] }[]) {
  const short = drawn.filter((d) => d.ids.length < d.wanted);
  if (short.length) throw new AppError(409, 'not_enough_questions', `not enough questions for ${short.slice(0, 5).map((d) => `${d.title} (${d.ids.length} of ${d.wanted})`).join(', ')}`);
}
