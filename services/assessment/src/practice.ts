// Practice: unranked sessions over the approved question bank, graded on submit with keys and explanations shown at once.
// The bank is assessment's copy of content's question versions; is_current marks the one in use.
// Rule: a question that sits in an exam that has not closed yet is never served here, so practice cannot reveal a live key.
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { emit, type EventEnvelope } from '../../../packages/platform/src/events.ts';
import { user, notFound, conflict, AppError } from '../../../packages/platform/src/http.ts';
import { QuestionApproved, QuestionWithdrawn, PracticeGraded, Topics } from '../../../packages/platform/src/contracts.ts';
import { grade } from './grading.ts';
import { NOT_HELD } from './pools.ts';
import type { passageTexts } from './passages.ts';
import { familiesFor, markFresh, seenFamilies } from './seen.ts';

const PathName = z.string().regex(/^[a-z0-9-]{3,40}$/);
const StartIn = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('topic'), topicId: z.number().int(), size: z.number().int().min(1).max(50).default(10),
    difficulty: z.enum(['easy', 'medium', 'hard']).optional() }),
  z.object({ mode: z.literal('mixed'), topicIds: z.array(z.number().int()).min(1).max(20), size: z.number().int().min(1).max(50).default(20) }),
  // vault: the client sends question ids from GET /api/v2/me/vault (progress owns the vault; practice is unranked, so ownership is not a risk)
  // The learner gets other questions on the same topics, so remembering one answer is not enough. A single id is given back as it is
  // unless `newQuestions` asks otherwise: older apps grade a question that is already on the screen that way.
  z.object({ mode: z.literal('vault'), questionIds: z.array(z.string().uuid()).min(1).max(50), newQuestions: z.boolean().optional() }),
  // paper: every question of a closed exam, in its order (exam id or slug), or only those of one subject
  z.object({ mode: z.literal('paper'), examId: z.string().regex(/^[a-z0-9-]{3,80}$/), subjectCode: z.string().regex(/^[a-z_]{2,40}$/).optional(),
    /** a printed section of the paper, 1 = the first */ section: z.number().int().min(1).max(30).optional() }),
  // path: one chapter of a syllabus of its own, such as the private universities' (GET /api/v2/practice/paths/:path)
  z.object({ mode: z.literal('path'), path: PathName, chapter: z.string().regex(/^[a-z0-9-]{2,40}$/), size: z.number().int().min(1).max(50).default(10) }),
]);
const LONGEST = 300;                                        // questions in one session: a whole paper
const SubmitIn = z.object({ answers: z.array(z.number().int().min(0).max(6)).max(LONGEST), answerMs: z.array(z.number().int().min(0).max(3_600_000)).max(LONGEST) });

/** Questions in an exam that has not closed yet are reserved: a fixed paper's items, and any question drawn into a
 *  learner's paper for a dynamic exam that is still open. Practice never shows them, nor their keys. */
export const NOT_RESERVED = `NOT EXISTS (SELECT 1 FROM exam_items ei JOIN exam_projection p ON p.exam_id = ei.exam_id
  WHERE ei.question_id = b.question_id AND ei.exam_version = p.version AND p.status IN ('scheduled', 'live') AND p.closes_at > $1)
  AND NOT EXISTS (SELECT 1 FROM attempt_papers ap JOIN attempts a ON a.id = ap.attempt_id AND a.started_at = ap.started_at
    JOIN exam_projection p ON p.exam_id = a.exam_id
  WHERE ap.question_id = b.question_id AND p.status IN ('scheduled', 'live') AND p.closes_at > $1)`;
/** Stores a version (its text never changes, so a replay is a no-op). A version nobody vouches for, such as one from a
 *  bulk clean-up, keeps what was known about the version before it. */
export async function upsertVersion(q: Queryable, v: { questionId: string; version: number; topicId: number; subjectCode: string; difficulty: string;
  passageId: string | null; stem: string; options: unknown; correctOption: number; explanation: string | null; hints: string[]; trust?: number }) {
  const { rows: [old] } = v.trust ? { rows: [] as any[] } : await q.query<any>(`SELECT trust, topic_sure OR topic_id <> $3 AS topic_sure FROM question_versions
    WHERE question_id = $1 AND version < $2 ORDER BY version DESC LIMIT 1`, [v.questionId, v.version, v.topicId]);
  await q.query(`INSERT INTO question_versions (question_id, version, topic_id, subject_code, difficulty, passage_id, stem, options, correct_option, explanation, hints, trust, topic_sure)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
    ON CONFLICT (question_id, version) DO UPDATE SET trust = EXCLUDED.trust, topic_sure = true WHERE question_versions.trust < EXCLUDED.trust`,
    [v.questionId, v.version, v.topicId, v.subjectCode, v.difficulty, v.passageId, v.stem, JSON.stringify(v.options), v.correctOption, v.explanation, v.hints,
     v.trust ?? old?.trust ?? 0, old?.topic_sure ?? true]);
}

export function practice(app: FastifyInstance, deps: { db: Db; now: () => Date; texts: ReturnType<typeof passageTexts>; draw: (sections: { subjectCode: string; count: number }[]) => Promise<{ questionId: string; version: number }[]> }) {
  const { db, now } = deps;

  async function onBankEvent(q: Queryable, env: EventEnvelope) {
    if (env.topic === Topics.questionApproved) {
      const p = QuestionApproved.parse(env.payload);
      await upsertVersion(q, p);
      // the newest approved version is current; a replayed older one never takes over
      const { rows: [newer] } = await q.query(`SELECT 1 FROM question_versions WHERE question_id = $1 AND version > $2 AND is_current`, [p.questionId, p.version]);
      if (newer) return;
      // a withdrawal that arrived first wins: a late approval of the withdrawn version never makes it current again
      const { rows: [gone] } = await q.query(`SELECT 1 FROM question_withdrawals WHERE question_id = $1 AND version >= $2`, [p.questionId, p.version]);
      if (gone) return;
      await q.query(`UPDATE question_versions SET is_current = false WHERE question_id = $1 AND is_current AND version <> $2`, [p.questionId, p.version]);
      await q.query(`UPDATE question_versions SET is_current = true WHERE question_id = $1 AND version = $2`, [p.questionId, p.version]);
    } else if (env.topic === Topics.questionWithdrawn) {
      const p = QuestionWithdrawn.parse(env.payload);
      await q.query(`INSERT INTO question_withdrawals VALUES ($1, $2) ON CONFLICT (question_id) DO UPDATE SET version = greatest(question_withdrawals.version, EXCLUDED.version)`,
        [p.questionId, p.version]);
      await q.query(`UPDATE question_versions SET is_current = false WHERE question_id = $1 AND version <= $2 AND is_current`, [p.questionId, p.version]);
    }
  }

  /** A session's items in order, with their exact versions. */
  const itemsOf = async (sessionId: string) => (await db.query<any>(`SELECT i.position, i.chosen, v.question_id, v.version, v.topic_id, v.passage_id, v.stem, v.options,
      v.correct_option, v.explanation FROM practice_items i JOIN question_versions v ON v.question_id = i.question_id AND v.version = i.version
    WHERE i.session_id = $1 ORDER BY i.position`, [sessionId])).rows;
  async function view(s: any) {
    const rows = await itemsOf(s.id);
    const items = await deps.texts.attach(rows.map((r) => ({ position: r.position, questionId: r.question_id, topicId: r.topic_id, passageId: r.passage_id as string | null, stem: r.stem,
      options: typeof r.options === 'string' ? JSON.parse(r.options) : r.options })));
    const family = await familiesFor(db, rows.map((r) => r.question_id)); const seen = await seenFamilies(db, s.user_id, s.id);
    const base = { sessionId: s.id, mode: s.mode, status: s.status, startedAt: s.started_at, items,
      /** how many of these the learner has met before: they help to remember, but do not count for the plan */
      seenBefore: rows.filter((r) => seen.has(family.get(r.question_id)!)).length };
    if (s.status !== 'graded') {
      // resuming: answers already checked one at a time come back with their feedback (keys of reserved questions stay hidden)
      const done = rows.filter((r) => r.chosen != null);
      if (!done.length) return base;
      const hidden = await reservedOf(db, done.map((r) => r.question_id));
      return { ...base, answered: done.map((r) => feedback(r, r.chosen, hidden.has(r.question_id))) };
    }
    // a question reserved since the session was made (it is now in an open exam) keeps its key hidden until that closes
    const { rows: open } = await db.query<{ question_id: string }>(`SELECT b.question_id FROM unnest($2::uuid[]) b(question_id) WHERE NOT (${NOT_RESERVED})`,
      [now(), rows.map((r) => r.question_id)]);
    const hidden = new Set(open.map((r) => r.question_id));
    return { ...base, gradedAt: s.graded_at, correct: s.correct_count, wrong: s.wrong_count, skipped: s.skipped_count,
      review: rows.map((r, i) => hidden.has(r.question_id)
        ? { position: r.position, questionId: r.question_id, chosen: s.answers[i], correctOption: null, explanation: null, reserved: true }
        : { position: r.position, questionId: r.question_id, chosen: s.answers[i], correctOption: r.correct_option, explanation: r.explanation }) };
  }

  app.post('/api/v2/practice/sessions', async (req, reply) => {
    const me = user(req); const b = StartIn.parse(req.body);
    const idem = z.string().min(8).max(128).optional().parse(req.headers['idempotency-key']);
    if (idem) {
      const { rows: [old] } = await db.query<any>(`SELECT * FROM practice_sessions WHERE user_id = $1 AND idempotency_key = $2`, [me.userId, idem]);
      if (old) return reply.status(200).send(await view(old));
    }
    const t = now(); let rows: any[]; let examId: string | null = null; const subject = b.mode === 'paper' ? b.subjectCode ?? null : null; const section = b.mode === 'paper' ? b.section ?? null : null;
    if (b.mode === 'paper') {
      ({ examId, rows } = await closedPaper(b.examId, me.userId, t, section));
      if (subject) rows = rows.filter((r) => r.subject_code === subject);
      // a paper is long: one that was left half way is picked up again until it is handed in
      const { rows: [left] } = await db.query<any>(`SELECT s.* FROM practice_sessions s WHERE s.user_id = $1 AND s.exam_id = $2 AND s.subject_code IS NOT DISTINCT FROM $3 AND s.section IS NOT DISTINCT FROM $4 AND s.status <> 'graded'
        AND EXISTS (SELECT 1 FROM practice_items i WHERE i.session_id = s.id AND i.chosen IS NOT NULL) ORDER BY s.started_at DESC LIMIT 1`, [me.userId, examId, subject, section]);
      if (left) return reply.status(200).send(await view(left));
    } else if (b.mode === 'vault') {
      ({ rows } = await db.query(`SELECT b.question_id, b.version, b.topic_id, b.difficulty, coalesce(f.family_id, b.question_id) family FROM question_versions b
          LEFT JOIN question_families f ON f.question_id = b.question_id
        WHERE b.question_id = ANY($2::uuid[]) AND b.is_current AND ${NOT_RESERVED}`, [t, b.questionIds]));
      const order = new Map(b.questionIds.map((id, i) => [id, i])); rows.sort((x, y) => order.get(x.question_id)! - order.get(y.question_id)!);
      if (b.newQuestions ?? b.questionIds.length > 1) rows = await newOnesFor(rows, me.userId, t);
    } else if (b.mode === 'path') {
      // never shown ones first, and among those the ones at the level of the path, then trusted answers
      const { rows: all } = await db.query<any>(`SELECT b.question_id, b.version, b.topic_id, p.basic, b.trust = 0 plain, coalesce(f.family_id, b.question_id) family
        FROM path_questions p JOIN question_versions b ON b.question_id = p.question_id AND b.is_current LEFT JOIN question_families f ON f.question_id = b.question_id
        WHERE p.path = $2 AND p.code = $3 AND ${NOT_RESERVED} AND ${NOT_HELD} ORDER BY random()`, [t, b.path, b.chapter]);
      const seen = await seenFamilies(db, me.userId); const when = (r: any) => seen.get(r.family)?.last.getTime() ?? 0; const taken = new Set<string>();
      rows = all.sort((x, y) => when(x) - when(y) || Number(y.basic) - Number(x.basic) || Number(x.plain) - Number(y.plain)).filter((r) => !taken.has(r.family) && taken.add(r.family)).slice(0, b.size);
    } else {
      const topics = b.mode === 'topic' ? [b.topicId] : b.topicIds;
      // questions known to be about the topic; first ones never shown to this learner in any mode, trusted before others. When those run
      // out the ones seen longest ago come back, and the session says how many: those answers no longer count for the plan.
      const all = await bankOf(topics, t, b.mode === 'topic' ? b.difficulty ?? null : null);
      const seen = await seenFamilies(db, me.userId); const when = (r: any) => seen.get(r.family)?.last.getTime() ?? 0; const taken = new Set<string>();
      rows = all.sort((x, y) => when(x) - when(y) || Number(x.plain) - Number(y.plain)).filter((r) => !taken.has(r.family) && taken.add(r.family)).slice(0, b.size);
    }
    if (!rows.length) throw new AppError(409, 'no_questions', 'no practice questions are available for this selection yet');
    const id = randomUUID();
    const s = await db.tx(async (q) => {
      const { rows: [s] } = await q.query<any>(`INSERT INTO practice_sessions (id, user_id, mode, topic_ids, item_count, idempotency_key, started_at, exam_id, subject_code, section)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING RETURNING *`,
        [id, me.userId, b.mode === 'path' ? 'mixed' : b.mode, b.mode === 'topic' ? [b.topicId] : b.mode === 'mixed' ? b.topicIds : [...new Set(rows.map((r) => r.topic_id))],
         rows.length, idem ?? null, t, examId, subject, section]);
      if (s) await q.query(`INSERT INTO practice_items (session_id, position, question_id, version, stands_for) SELECT $1, p, qid, v, sf FROM unnest($2::int[], $3::uuid[], $4::int[], $5::uuid[]) AS x(p, qid, v, sf)`,
        [id, rows.map((_, i) => i + 1), rows.map((r) => r.question_id), rows.map((r) => r.version), rows.map((r) => r.stands_for ?? null)]);
      return s;
    });
    if (!s) {                                                                    // lost a race with the same idempotency key
      const { rows: [old] } = await db.query<any>(`SELECT * FROM practice_sessions WHERE user_id = $1 AND idempotency_key = $2`, [me.userId, idem]);
      return reply.status(200).send(await view(old));
    }
    return reply.status(201).send(await view(s));
  });

  /** The chapters of a path in their order, with their questions and how many of them this learner has answered. */
  const sizes = new Map<string, { at: number; chapters: any[] }>();
  app.get('/api/v2/practice/paths/:path', async (req) => {
    const me = user(req); const { path } = z.object({ path: PathName }).parse(req.params);
    let known = sizes.get(path);
    if (!known || now().getTime() - known.at > 300_000) {                        // the counts change only when questions are loaded or withdrawn
      const { rows } = await db.query<any>(`SELECT c.code, c.subject_code, c.number, c.name, c.name_bn, c.about, count(v.question_id)::int questions, count(v.question_id) FILTER (WHERE p.basic)::int basic
        FROM path_chapters c LEFT JOIN path_questions p USING (path, code) LEFT JOIN question_versions v ON v.question_id = p.question_id AND v.is_current
        WHERE c.path = $1 GROUP BY c.path, c.code ORDER BY c.position`, [path]);
      if (!rows.length) throw notFound('practice path');
      known = { at: now().getTime(), chapters: rows }; if (sizes.size > 50) sizes.clear(); sizes.set(path, known);
    }
    const { rows: mine } = await db.query<any>(`SELECT p.code, count(DISTINCT i.question_id)::int done FROM practice_sessions s JOIN practice_items i ON i.session_id = s.id
        JOIN path_questions p ON p.path = $2 AND p.question_id = i.question_id
      WHERE s.user_id = $1 AND (i.chosen IS NOT NULL OR s.answers[i.position] > 0) GROUP BY p.code`, [me.userId, path]);
    const done = new Map(mine.map((r) => [r.code, r.done]));
    return { path, chapters: known.chapters.map((c) => ({ code: c.code, subjectCode: c.subject_code, number: c.number, name: c.name, nameBn: c.name_bn, about: c.about,
      questions: c.questions, basic: c.basic, done: done.get(c.code) ?? 0 })) };
  });

  /** Every question practice may give on these topics, in random order. */
  const bankOf = async (topicIds: number[], t: Date, difficulty: string | null) => (await db.query<any>(`SELECT b.question_id, b.version, b.topic_id, b.difficulty,
      b.trust = 0 plain, coalesce(f.family_id, b.question_id) family FROM question_versions b LEFT JOIN question_families f ON f.question_id = b.question_id
    WHERE b.topic_id = ANY($2::int[]) AND b.is_current AND b.topic_sure AND ($3::text IS NULL OR b.difficulty = $3) AND ${NOT_RESERVED} AND ${NOT_HELD} ORDER BY random()`,
    [t, topicIds, difficulty])).rows;

  /** For each missed question another one on its topic, never a copy of one that was missed: first those this learner has not seen, then
   *  the same difficulty, then trusted ones. A topic with nothing else to give keeps the missed question itself. */
  async function newOnesFor(missed: any[], userId: string, t: Date) {
    const bank = await bankOf([...new Set(missed.map((m) => m.topic_id as number))], t, null); const seen = await seenFamilies(db, userId);
    const taken = new Set<string>(missed.map((m) => m.family)); const when = (r: any) => seen.get(r.family)?.last.getTime() ?? 0;
    return missed.map((m) => {
      const better = (x: any, y: any) => when(x) - when(y) || Number(y.difficulty === m.difficulty) - Number(x.difficulty === m.difficulty) || Number(x.plain) - Number(y.plain);
      let best: any = null;
      for (const r of bank) if (r.topic_id === m.topic_id && !taken.has(r.family) && (!best || better(r, best) < 0)) best = r;
      if (!best) return m;
      taken.add(best.family); return { ...best, stands_for: m.question_id };
    });
  }

  /** The paper of an exam that has closed, for practice. Questions come in their corrected version; one that was withdrawn, or
   *  sits in another exam that is still open, is left out. An exam that drew a paper per learner gives back the learner's own,
   *  or draws one for somebody who missed it. */
  async function closedPaper(idOrSlug: string, userId: string, t: Date, section: number | null) {
    const { rows: [e] } = await db.query<any>(`SELECT exam_id, version, closes_at, dynamic_sections, paper->'sections'->($2::int - 1) part FROM exam_projection
      WHERE (exam_id::text = $1 OR slug = $1) AND status <> 'cancelled'`, [idOrSlug, section]);
    if (!e) throw notFound('exam');
    const part = typeof e.part === 'string' ? JSON.parse(e.part) : e.part;
    if (section && !part) throw notFound('section');
    if (new Date(e.closes_at) > t) throw conflict('exam_still_open', 'this exam is still open; its paper can be practised after it closes');
    const current = `SELECT b.question_id, b.version, b.topic_id, b.subject_code FROM question_versions b JOIN`;
    if (!e.dynamic_sections) {
      return { examId: e.exam_id as string, rows: (await db.query<any>(`${current} exam_items i ON i.question_id = b.question_id AND i.exam_id = $2 AND i.exam_version = $3
        WHERE b.is_current AND ${NOT_RESERVED} AND ($4::int IS NULL OR i.position BETWEEN $4 AND $5::int) ORDER BY i.position LIMIT ${LONGEST}`, [t, e.exam_id, e.version, part?.from ?? null, part?.to ?? null])).rows };
    }
    const own = (await db.query<any>(`${current} attempt_papers i ON i.question_id = b.question_id WHERE b.is_current AND ${NOT_RESERVED}
      AND i.attempt_id = (SELECT id FROM attempts WHERE user_id = $2 AND exam_id = $3 ORDER BY is_ranked DESC, started_at DESC LIMIT 1) ORDER BY i.position`, [t, userId, e.exam_id])).rows;
    if (own.length) return { examId: e.exam_id as string, rows: own };
    const drawn = await deps.draw(typeof e.dynamic_sections === 'string' ? JSON.parse(e.dynamic_sections) : e.dynamic_sections);
    return { examId: e.exam_id as string, rows: (await db.query<any>(`SELECT b.question_id, b.version, b.topic_id, b.subject_code FROM question_versions b
      JOIN unnest($1::uuid[], $2::int[]) WITH ORDINALITY AS d(qid, v, p) ON b.question_id = d.qid AND b.version = d.v ORDER BY d.p`,
      [drawn.map((d) => d.questionId), drawn.map((d) => d.version)])).rows };
  }

  async function reservedOf(q: Queryable, ids: string[]) {
    const { rows } = await q.query<{ question_id: string }>(`SELECT b.question_id FROM unnest($2::uuid[]) b(question_id) WHERE NOT (${NOT_RESERVED})`, [now(), ids]);
    return new Set(rows.map((r) => r.question_id));
  }
  const feedback = (r: any, chosen: number, reserved: boolean) => reserved
    ? { position: r.position, questionId: r.question_id, chosen, correct: null, correctOption: null, explanation: null, reserved: true }
    : { position: r.position, questionId: r.question_id, chosen, correct: chosen === r.correct_option, correctOption: r.correct_option, explanation: r.explanation };

  /** Answer one question and get the verdict at once (the Figma answer-feedback sheet). The answer is then fixed: a
   *  second call with the same choice returns the same verdict, a different choice is refused. Submit still closes the
   *  session; it keeps these answers whatever it is sent for them. */
  app.put('/api/v2/practice/sessions/:id/items/:position', async (req) => {
    const me = user(req);
    const { id, position } = z.object({ id: z.string().uuid(), position: z.coerce.number().int().min(1).max(LONGEST) }).parse(req.params);
    const b = z.object({ chosen: z.number().int().min(1).max(6), ms: z.number().int().min(0).max(3_600_000) }).parse(req.body);
    return db.tx(async (q) => {
      const { rows: [s] } = await q.query<any>(`SELECT user_id, status, mode FROM practice_sessions WHERE id = $1 FOR UPDATE`, [id]);
      if (!s || s.user_id !== me.userId) throw notFound('practice session');
      if (s.status === 'graded') throw conflict('session_closed', 'this session is already submitted');
      if (s.mode === 'mock') throw conflict('real_exam', 'a real exam gives no answers before it is handed in');
      const { rows: [r] } = await q.query<any>(`SELECT i.position, i.chosen, v.question_id, v.correct_option, v.explanation, jsonb_array_length(v.options) n_options
        FROM practice_items i JOIN question_versions v ON v.question_id = i.question_id AND v.version = i.version
        WHERE i.session_id = $1 AND i.position = $2`, [id, position]);
      if (!r) throw notFound('question in this session');
      if (b.chosen > r.n_options) throw new AppError(400, 'invalid_option', `this question has ${r.n_options} options`);
      if (r.chosen != null && r.chosen !== b.chosen) throw conflict('already_answered', 'this question was already answered');
      if (r.chosen == null) await q.query(`UPDATE practice_items SET chosen = $3, answer_ms = $4, answered_at = $5 WHERE session_id = $1 AND position = $2`, [id, position, b.chosen, b.ms, now()]);
      return feedback(r, b.chosen, (await reservedOf(q, [r.question_id])).has(r.question_id));
    });
  });

  app.post('/api/v2/practice/sessions/:id/submit', async (req) => {
    const me = user(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const a = SubmitIn.parse(req.body);
    const s = await db.tx(async (q) => {
      const { rows: [s] } = await q.query<any>(`SELECT * FROM practice_sessions WHERE id = $1 FOR UPDATE`, [id]);
      if (!s || s.user_id !== me.userId) throw notFound('practice session');
      if (s.mode === 'mock' && s.status !== 'graded') throw conflict('real_exam', 'hand in a real exam where it was started');
      if (s.status === 'graded') return s;                                     // resubmit returns the stored result
      if (a.answers.length !== s.item_count || a.answerMs.length !== s.item_count)
        throw new AppError(400, 'invalid_answers', `expected ${s.item_count} answers`);
      const { rows: its } = await q.query<any>(`SELECT v.question_id, v.version, v.topic_id, v.correct_option, v.difficulty, i.chosen, i.answer_ms, i.answered_at, i.stands_for FROM practice_items i
        JOIN question_versions v ON v.question_id = i.question_id AND v.version = i.version WHERE i.session_id = $1 ORDER BY i.position`, [id]);
      // answers already checked one at a time are final: the learner saw the key, so they can't be changed now
      a.answers = a.answers.map((x, i) => its[i].chosen ?? x);
      a.answerMs = a.answerMs.map((x, i) => its[i].answer_ms ?? x);
      const key = { examId: id, version: 1, marksPerCorrect: 1, negativeMark: 0,
        items: its.map((r) => ({ questionId: r.question_id, version: r.version, topicId: r.topic_id, correctOption: r.correct_option, difficulty: r.difficulty })) };
      const g = grade(key, a.answers, a.answerMs); const at = now();
      const { rows: [u] } = await q.query<any>(`UPDATE practice_sessions SET status = 'graded', answers = $2, answer_ms = $3, correct_count = $4,
        wrong_count = $5, skipped_count = $6, graded_at = $7 WHERE id = $1 RETURNING *`, [id, a.answers, a.answerMs, g.correct, g.wrong, g.skipped, at]);
      await emit(q, Topics.practiceGraded, id, PracticeGraded.parse({ sessionId: id, userId: me.userId, mode: s.mode, correct: g.correct,
        wrong: g.wrong, skipped: g.skipped, gradedAt: at.toISOString(), durationMs: a.answerMs.reduce((x, y) => x + y, 0), items: (await markFresh(q, me.userId, id, g.items, its.map((r) => r.answered_at)))
          .map((x, i) => (its[i].stands_for ? { ...x, standsFor: its[i].stands_for } : x)) }));
      return u;
    });
    return view(s);
  });

  app.get('/api/v2/practice/sessions/:id', async (req) => {
    const me = user(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { rows: [s] } = await db.query<any>(`SELECT * FROM practice_sessions WHERE id = $1`, [id]);
    if (!s || s.user_id !== me.userId) throw notFound('practice session');
    if (s.mode === 'mock' && s.status !== 'graded') throw conflict('real_exam', 'this real exam is still running');
    return view(s);
  });

  app.get('/api/v2/practice/sessions', async (req) => {
    const me = user(req); const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(50).default(20) }).parse(req.query);
    const { rows } = await db.query(`SELECT id session_id, mode, exam_id, topic_ids, status, item_count size, correct_count correct,
        wrong_count wrong, skipped_count skipped, started_at, graded_at
      FROM practice_sessions WHERE user_id = $1 ORDER BY started_at DESC LIMIT $2`, [me.userId, limit]);
    return { items: rows };
  });

  /** v1's "doubt solver": authored hints, one level at a time. Same rule as practice: nothing for a question in an open exam.
   *  Asking for level n also reveals 1..n-1 (the app shows them stacked). Never returns the key or the explanation. */
  /** Review cards (the spaced-review screen): the current text, answer and explanation of questions the learner
   *  has been given before, in a graded exam or practice session. Each id comes back with a status:
   *   ok        – with the key and explanation
   *   reserved  – in an exam that has not closed: no text, try later
   *   gone      – withdrawn: the app drops the card (DELETE /api/v2/me/review/:id)
   *   not_seen  – the learner was never given it: nothing is revealed */
  app.get('/api/v2/questions/review-cards', async (req) => {
    const me = user(req);
    const { ids } = z.object({ ids: z.string().transform((v) => v.split(',').filter(Boolean)).pipe(z.array(z.string().uuid()).min(1).max(50)) }).parse(req.query);
    const uniq = [...new Set(ids)];
    const { rows } = await db.query<any>(`
      SELECT x.qid question_id, b.version, b.topic_id, b.stem, b.options, b.correct_option, b.explanation, b.passage_id,
        (b.question_id IS NOT NULL AND NOT (${NOT_RESERVED})) reserved,
        (EXISTS (SELECT 1 FROM practice_items i JOIN practice_sessions s ON s.id = i.session_id
                 WHERE s.user_id = $2 AND s.status = 'graded' AND i.question_id = x.qid)
         OR EXISTS (SELECT 1 FROM attempts a JOIN exam_items ei ON ei.exam_id = a.exam_id AND ei.exam_version = a.exam_version
                 WHERE a.user_id = $2 AND a.status = 'graded' AND ei.question_id = x.qid)
         OR EXISTS (SELECT 1 FROM attempt_papers ap JOIN attempts a ON a.id = ap.attempt_id AND a.started_at = ap.started_at
                 WHERE a.user_id = $2 AND a.status = 'graded' AND ap.question_id = x.qid)) seen
      FROM unnest($3::uuid[]) x(qid)
      LEFT JOIN question_versions b ON b.question_id = x.qid AND b.is_current`, [now(), me.userId, uniq]);
    const by = new Map(rows.map((r) => [r.question_id, r]));
    return { cards: await deps.texts.attach(uniq.map((id): { questionId: string; status: string; passageId?: string | null; [k: string]: unknown } => {
      const r = by.get(id);
      if (!r?.seen) return { questionId: id, status: 'not_seen' };
      if (r.version == null) return { questionId: id, status: 'gone' };
      if (r.reserved) return { questionId: id, status: 'reserved' };
      return { questionId: id, status: 'ok', version: r.version, topicId: r.topic_id, stem: r.stem, options: r.options,
        correctOption: r.correct_option, explanation: r.explanation, passageId: r.passage_id };
    })) };
  });

  const SUBJECT_ID_TO_CODE: Record<string, string> = {
    '1': 'english',
    '2': 'general_mathematics',
    '3': 'higher_mathematics',
    '4': 'physics',
    '5': 'chemistry',
    '6': 'biology',
    '7': 'analytical',
    '8': 'bangla',
    '9': 'ict',
    '10': 'gk',
    '91': 'gk',
  };

  const normalizeSubjectCodes = (raw?: string): string[] | null => {
    const v = raw?.trim().toLowerCase();
    if (!v || v === 'all' || v === 'any') return null;
    if (SUBJECT_ID_TO_CODE[v]) return [SUBJECT_ID_TO_CODE[v]];
    if (v.includes('higher') && v.includes('math')) return ['higher_mathematics'];
    if (v.includes('general') && v.includes('math')) return ['general_mathematics'];
    if (v === 'math' || v === 'mathematics') return ['higher_mathematics', 'general_mathematics'];
    if (v.includes('phys')) return ['physics'];
    if (v.includes('chem')) return ['chemistry'];
    if (v.includes('bio')) return ['biology'];
    if (v.includes('eng')) return ['english'];
    if (v.includes('bangla') || v.includes('bengali')) return ['bangla'];
    if (v.includes('analyt') || v.includes('reason') || v.includes('iq')) return ['analytical'];
    if (v === 'ict' || v.includes('information')) return ['ict'];
    if (v === 'gk' || v.includes('general_knowledge') || v.includes('knowledge')) return ['gk'];
    return [v];
  };

  const UNI_SUBJECTS: Record<string, string[]> = {
    BUET: ['physics', 'chemistry', 'higher_mathematics'],
    CKRUET: ['physics', 'chemistry', 'higher_mathematics'],
    RUET: ['physics', 'chemistry', 'higher_mathematics'],
    KUET: ['physics', 'chemistry', 'higher_mathematics'],
    CUET: ['physics', 'chemistry', 'higher_mathematics'],
    AUST: ['physics', 'chemistry', 'higher_mathematics', 'english'],
    MEDICAL: ['biology', 'chemistry', 'physics', 'english', 'gk'],
    MBBS: ['biology', 'chemistry', 'physics', 'english', 'gk'],
    DU: ['physics', 'chemistry', 'higher_mathematics', 'biology', 'english', 'bangla'],
    DU_KA: ['physics', 'chemistry', 'higher_mathematics', 'biology', 'english', 'bangla'],
    DU_KHA: ['english', 'bangla', 'gk', 'analytical'],
    DU_GA: ['english', 'bangla', 'general_mathematics', 'analytical', 'gk'],
    GST: ['physics', 'chemistry', 'higher_mathematics', 'biology', 'english', 'bangla'],
    NSU: ['english', 'general_mathematics', 'higher_mathematics', 'analytical'],
    BRACU: ['english', 'general_mathematics', 'higher_mathematics', 'physics', 'analytical'],
    EWU: ['english', 'general_mathematics', 'higher_mathematics', 'analytical'],
    IUB: ['english', 'general_mathematics', 'higher_mathematics', 'analytical'],
    AIUB: ['english', 'general_mathematics', 'higher_mathematics', 'physics', 'ict'],
    UIU: ['english', 'general_mathematics', 'higher_mathematics', 'physics', 'ict'],
    BUP: ['english', 'general_mathematics', 'analytical', 'gk'],
  };

  const universitySubjects = (raw?: string): string[] | null => {
    const key = raw?.trim().toUpperCase().replace(/[^A-Z0-9_]/g, '');
    if (!key || key === 'ALL') return null;
    if (UNI_SUBJECTS[key]) return UNI_SUBJECTS[key];
    for (const [k, list] of Object.entries(UNI_SUBJECTS)) {
      if (key.startsWith(k) || k.startsWith(key)) return list;
    }
    return null;
  };

  /** Learner question browse (v1 GET /questions): approved bank, nothing from an exam that has not closed. */
  app.get('/api/v2/questions', async (req) => {
    user(req);
    const raw = (req.query ?? {}) as Record<string, unknown>;
    const cleanStr = (v: unknown) => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined);
    const rawTopicId = cleanStr(raw.topicId);
    const parsedTopicId = rawTopicId && /^\d+$/.test(rawTopicId) && Number(rawTopicId) > 0 ? Number(rawTopicId) : undefined;
    const rawTopicIds = cleanStr(raw.topicIds);
    const parsedTopicIds = rawTopicIds && /^\d+(,\d+){0,49}$/.test(rawTopicIds) ? rawTopicIds.split(',').map(Number) : undefined;
    const rawDiff = cleanStr(raw.difficulty)?.toLowerCase();
    const difficulty = rawDiff === 'easy' || rawDiff === 'medium' || rawDiff === 'hard' ? rawDiff : null;
    const rawQ = cleanStr(raw.q);
    if (rawQ !== undefined && rawQ.length < 2) {
      throw new AppError(400, 'invalid_request', 'search query q must be at least 2 characters');
    }
    const searchQ = rawQ ? rawQ.slice(0, 80) : undefined;
    const rawAfter = cleanStr(raw.after);
    const after = rawAfter && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rawAfter) ? rawAfter : null;
    const rawLimit = Number(raw.limit ?? 20);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.trunc(rawLimit))) : 20;

    const subjectCodes =
      normalizeSubjectCodes(cleanStr(raw.subjectCode) ?? cleanStr(raw.subject) ?? cleanStr(raw.subjectId))
      ?? universitySubjects(cleanStr(raw.targetUni) ?? cleanStr(raw.university) ?? cleanStr(raw.institutionCode));

    const topics = parsedTopicIds ?? (parsedTopicId ? [parsedTopicId] : null);
    const like = searchQ ? `%${searchQ.replace(/[\\%_]/g, (c) => '\\' + c)}%` : null;
    const { rows } = await db.query<any>(`SELECT question_id, topic_id, subject_code, difficulty, passage_id, stem, options, cardinality(hints) hint_levels
      FROM question_versions b WHERE is_current AND ${NOT_RESERVED} AND ${NOT_HELD}
        AND ($2::int[] IS NULL OR topic_id = ANY($2)) AND ($3::text IS NULL OR difficulty = $3)
        AND ($4::text IS NULL OR stem ILIKE $4) AND ($5::uuid IS NULL OR question_id > $5)
        AND ($7::text[] IS NULL OR subject_code = ANY($7))
      ORDER BY question_id LIMIT $6`, [deps.now(), topics, difficulty, like, after, limit + 1, subjectCodes]);
    const page = rows.slice(0, limit);
    const items = await deps.texts.attach(page.map((r) => {
      const parsedOpts: any[] = typeof r.options === 'string' ? JSON.parse(r.options) : (Array.isArray(r.options) ? r.options : []);
      const enrichedOpts = parsedOpts.map((o: any, idx: number) => {
        const pos = Number(o?.position ?? idx + 1);
        const letter = pos >= 1 && pos <= 26 ? String.fromCharCode(64 + pos) : String(pos);
        const text = String(o?.body ?? o?.text ?? '');
        return { ...o, position: pos, body: text, id: letter, key_original: letter, text };
      });
      return {
        id: r.question_id,
        questionId: r.question_id,
        topicId: r.topic_id,
        subjectCode: r.subject_code,
        subject: r.subject_code,
        subjectName: r.subject_code,
        subjectId: r.subject_code,
        difficulty: r.difficulty,
        passageId: r.passage_id,
        stem: r.stem,
        stem_primary: r.stem,
        text: r.stem,
        question_text: r.stem,
        options: enrichedOpts,
        hintLevels: r.hint_levels ?? 0,
      };
    }));
    return { items, questions: items, next: rows.length > limit ? page.at(-1).question_id : null };
  });

  app.get('/api/v2/me/question-reports', async (req) => {
    const me = user(req);
    const { rows } = await db.query(`SELECT id, question_id, version, exam_id, reason, note, status, resolution, created_at
      FROM question_reports WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100`, [me.userId]);
    return { items: rows };
  });

  app.post('/api/v2/questions/:id/hint', async (req) => {
    const me = user(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { level } = z.object({ level: z.number().int().min(1).max(5).default(1) }).parse(req.body ?? {});
    const { rows: [b] } = await db.query<any>(`SELECT b.version, b.hints FROM question_versions b WHERE b.question_id = $2 AND b.is_current AND ${NOT_RESERVED}`, [now(), id]);
    if (!b) throw notFound('question');
    const total = b.hints.length;
    if (!total) return { questionId: id, level: 0, totalLevels: 0, hints: [] };
    const upto = Math.min(level, total);
    await db.query(`INSERT INTO hint_reveals (user_id, question_id, version, level) SELECT $1, $2, $3, g FROM generate_series(1, $4::int) g ON CONFLICT DO NOTHING`, [me.userId, id, b.version, upto]);
    return { questionId: id, level: upto, totalLevels: total, hints: b.hints.slice(0, upto) };
  });

  return { onBankEvent };
}
