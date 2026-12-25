// "Real exam": a full mock of an admission test, as the university holds it: the same sections, number of questions, marks and time. Nothing
// is given away before it is handed in. The clock is the server's: leaving the app does not stop it, and where every section has its own
// time a section that is over stays closed. Writing and drawing get their time and a task, but nobody marks them.
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { emit } from '../../../packages/platform/src/events.ts';
import { user, notFound, conflict, AppError } from '../../../packages/platform/src/http.ts';
import { ExamRuleSaved, PracticeGraded, Topics } from '../../../packages/platform/src/contracts.ts';
import { grade } from './grading.ts';
import { NOT_RESERVED } from './practice.ts';
import { NOT_HELD } from './pools.ts';
import type { passageTexts } from './passages.ts';
import { markFresh, seenFamilies } from './seen.ts';
import { taskFor } from './mock-tasks.ts';

export type Rule = NonNullable<z.infer<typeof ExamRuleSaved>['rule']>;
type RuleSection = Rule['sections'][number];
export interface PlanSection { name: string; kind: RuleSection['kind']; /** first and last question of the section; none for writing and drawing */ from: number; to: number; questions: number;
  /** the number or time is ours: the university does not publish it */ estimated: boolean; marks: number | null; minutes: number | null; task?: string; parts: { subject: string; count: number }[]; topicIds: number[]; reading: boolean }
export interface Plan { name: string; minutes: number; timeEstimated: boolean; negativeMark: number; timed: boolean; sections: PlanSection[] }

const GRACE = 30_000, MOST_A_DAY = 10, TRIES = 60;
const parsed = <T>(v: unknown): T => (typeof v === 'string' ? JSON.parse(v) : v) as T;
const round = (n: number) => Math.round(n * 100) / 100;
const byHand = (s: { kind: string }) => s.kind === 'written' || s.kind === 'drawing';

/** The paper to make: `choices` says which subjects the learner takes where the test lets them choose (section number → subjects). */
export function planOf(rule: Rule, choices: Record<string, string[]> = {}, random = Math.random): Plan {
  let at = 0;
  const sections = rule.sections.map((s, i): PlanSection => {
    if (byHand(s)) return { name: s.name, kind: s.kind, from: 0, to: 0, questions: 0, estimated: false, marks: s.marks ?? null, minutes: s.minutes ?? null, task: taskFor(s, random), parts: [], topicIds: [], reading: false };
    const n = s.questions ?? s.estimate; if (!n) throw new AppError(409, 'pattern_incomplete', `nobody has said how many questions "${s.name}" has`);
    let subjects = s.subjects;
    if (s.choose) { const mine = [...new Set(choices[String(i + 1)] ?? [])]; if (mine.length !== s.choose || mine.some((x) => !s.subjects.includes(x))) throw new AppError(400, 'choose_subjects', `choose ${s.choose} subjects for "${s.name}"`); subjects = mine; }
    const parts = subjects.map((subject, k) => ({ subject, count: Math.floor(n / subjects.length) + (k < n % subjects.length ? 1 : 0) })).filter((p) => p.count > 0);
    const from = at + 1; at += n;
    return { name: s.name, kind: s.kind, from, to: at, questions: n, estimated: s.questions === undefined, marks: s.marks ?? null, minutes: s.minutes ?? null, parts, topicIds: s.topicIds, reading: !!s.reading };
  });
  if (!at) throw new AppError(409, 'pattern_incomplete', 'this test has no questions that can be marked');
  // no published time: a minute and a half for each question
  const minutes = rule.minutes ?? Math.ceil(at * 1.5);
  return { name: rule.name, minutes, timeEstimated: rule.minutes === null, negativeMark: rule.negativeMark ?? 0, timed: sections.length > 1 && sections.every((s) => s.minutes !== null), sections };
}

/** Marks by section. Marks nobody published count 1 for each question. */
export function markSections(plan: Plan, keys: number[], answers: number[]) {
  const sections = plan.sections.map((s) => {
    if (!s.questions) return { name: s.name, kind: s.kind, questions: 0, right: 0, wrong: 0, skipped: 0, marks: null, outOf: s.marks };
    const mine = keys.slice(s.from - 1, s.to).map((key, i) => ({ key, chosen: answers[s.from - 1 + i] ?? 0 }));
    const right = mine.filter((a) => a.chosen === a.key).length, skipped = mine.filter((a) => a.chosen === 0).length, wrong = mine.length - right - skipped; const outOf = s.marks ?? s.questions;
    return { name: s.name, kind: s.kind, questions: s.questions, right, wrong, skipped, marks: round((right * outOf) / s.questions - wrong * plan.negativeMark), outOf };
  });
  const marked = sections.filter((s) => s.marks !== null);
  return { sections, marks: round(marked.reduce((n, s) => n + s.marks!, 0)), outOf: round(marked.reduce((n, s) => n + s.outOf!, 0)) };
}

type Clock = { section: number | null; sectionDeadline: Date | null; deadline: Date };
/** Where the clocks stand: a section whose time is over gives way to the next one, which has been running since then. */
export function clockAt(plan: Plan, c: Clock, t: Date): Clock {
  if (!plan.timed || c.section === null) return c;
  let { section } = c; let end = c.sectionDeadline!;
  while (t > end && section < plan.sections.length - 1) { section++; end = new Date(end.getTime() + plan.sections[section]!.minutes! * 60_000); }
  return { section, sectionDeadline: end, deadline: c.deadline };
}
const rest = (plan: Plan, from: number) => plan.sections.slice(from).reduce((n, s) => n + (s.minutes ?? 0), 0) * 60_000;

export function mocks(app: FastifyInstance, deps: { db: Db; now: () => Date; texts: ReturnType<typeof passageTexts> }) {
  const { db, now, texts } = deps;

  // ---------- drawing the paper ----------
  type Row = { question_id: string; version: number; topic_id: number; passage_id: string | null; family: string; trust: number };
  /** Misread from a book: the next question stuck on ("… | 02. …"), or a formula full of signs that were never there. */
  const READABLE = `b.stem !~ '\\|\\s*[0O০]?[0-9০-৯]{1,3}\\s*[.)।]' AND b.stem !~ '∀|\\\\forall'`;
  const ENGLISH = `(b.stem || b.options::text) !~ '[ঀ-৿]'`;
  const FROM = `FROM question_versions b LEFT JOIN question_families f ON f.question_id = b.question_id WHERE b.is_current AND b.topic_sure AND ${READABLE} AND ${NOT_RESERVED} AND ${NOT_HELD}`;

  /** How often each topic of a subject comes up: as in the university's past papers, and every topic once more than it did. */
  async function topicsOf(q: Queryable, institution: string, subject: string, only: number[]) {
    const { rows } = await q.query<any>(`SELECT t.topic_id, (SELECT count(*)::int FROM exam_projection p JOIN exam_items i ON i.exam_id = p.exam_id AND i.exam_version = p.version
        JOIN question_versions v ON v.question_id = i.question_id AND v.version = i.version WHERE p.institution_code = $1 AND p.status <> 'cancelled' AND v.topic_id = t.topic_id AND v.topic_sure) n
      FROM (SELECT DISTINCT topic_id FROM question_versions WHERE subject_code = $2 AND is_current AND topic_sure AND (cardinality($3::int[]) = 0 OR topic_id = ANY($3::int[]))) t`, [institution, subject, only]);
    return rows.map((r) => ({ topicId: r.topic_id as number, weight: r.n + 1 }));
  }
  /** Shares `count` questions over the topics by luck, the likely ones more often. */
  function share(topics: { topicId: number; weight: number }[], count: number) {
    const all = topics.reduce((n, t) => n + t.weight, 0); const out = new Map<number, number>();
    for (let i = 0; i < count && all; i++) { let x = Math.random() * all; const t = topics.find((y) => (x -= y.weight) < 0) ?? topics[topics.length - 1]!; out.set(t.topicId, (out.get(t.topicId) ?? 0) + 1); }
    return out;
  }
  async function draw(q: Queryable, rule: Rule, plan: Plan, userId: string, t: Date): Promise<Row[]> {
    const seen = await seenFamilies(q, userId); const used = new Set<string>(); const paper: Row[] = []; const when = (r: Row) => seen.get(r.family)?.last.getTime() ?? 0;
    const take = (rows: Row[], n: number) => {
      const out: Row[] = [];
      for (const r of [...rows].sort((a, b) => when(a) - when(b) || b.trust - a.trust)) { if (out.length === n) break; if (!used.has(r.family)) { used.add(r.family); out.push(r); } }
      return out;
    };
    const english = rule.paperLanguage === 'en';
    for (const s of plan.sections) for (const part of s.parts) {
      const mine: Row[] = [];
      if (s.reading) {                                                  // whole texts first, each with its questions together
        const { rows } = await q.query<Row>(`SELECT b.question_id, b.version, b.topic_id, b.passage_id, coalesce(f.family_id, b.question_id) family, b.trust ${FROM} AND b.subject_code = $2 AND b.passage_id IN (
            SELECT p.id FROM passages p WHERE EXISTS (SELECT 1 FROM question_versions x WHERE x.passage_id = p.id AND x.is_current AND x.subject_code = $2) ORDER BY random() LIMIT 40)
          AND ($3 = false OR ${ENGLISH}) ORDER BY b.question_id`, [t, part.subject, english]);
        const texts = new Map<string, Row[]>(); for (const r of rows) texts.set(r.passage_id!, [...(texts.get(r.passage_id!) ?? []), r]);
        const groups = [...texts.values()].sort((a, b) => Math.max(...a.map(when)) - Math.max(...b.map(when)) || b.length - a.length);
        for (const g of groups) { if (mine.length === part.count) break; mine.push(...take(g, part.count - mine.length)); }
      }
      const topics = mine.length < part.count ? await topicsOf(q, rule.institutionCode, part.subject, s.topicIds) : [];
      // questions of the topics luck chose; then of any topic of the section, when those have too few
      for (const only of [share(topics, part.count - mine.length), null]) {
        const missing = part.count - mine.length; if (!missing || !topics.length) break; const ids = only ? [...only.keys()] : topics.map((x) => x.topicId);
        const { rows } = await q.query<Row>(`SELECT * FROM (SELECT b.question_id, b.version, b.topic_id, b.passage_id, coalesce(f.family_id, b.question_id) family, b.trust, row_number() OVER (PARTITION BY b.topic_id ORDER BY b.trust DESC, random()) k
          ${FROM} AND b.topic_id = ANY($2::int[]) AND b.passage_id IS NULL AND ($3 = false OR ${ENGLISH})) x WHERE k <= $4`, [t, ids, english, TRIES]);
        if (only) for (const [topic, n] of only) mine.push(...take(rows.filter((r) => r.topic_id === topic), n)); else mine.push(...take(rows, missing));
      }
      if (mine.length < part.count) throw new AppError(409, 'not_enough_questions', `there are not enough questions for "${s.name}" yet`);
      if (!s.reading) mine.sort(() => Math.random() - 0.5);
      paper.push(...mine);
    }
    return paper;
  }

  // ---------- one mock ----------
  const clockOf = (m: any): Clock => ({ section: m.section, sectionDeadline: m.section_deadline ? new Date(m.section_deadline) : null, deadline: new Date(m.deadline_at) });
  const find = async (q: Queryable, id: string, userId: string) => {
    const { rows: [m] } = await q.query<any>(`SELECT m.*, s.started_at, s.graded_at FROM mocks m JOIN practice_sessions s ON s.id = m.session_id WHERE m.session_id = $1 FOR UPDATE OF m`, [id]);
    if (!m || m.user_id !== userId) throw notFound('real exam'); return m;
  };
  const itemsOf = async (q: Queryable, id: string) => (await q.query<any>(`SELECT i.position, v.question_id, v.version, v.topic_id, v.passage_id, v.difficulty, v.stem, v.options, v.correct_option, v.explanation FROM practice_items i
    JOIN question_versions v ON v.question_id = i.question_id AND v.version = i.version WHERE i.session_id = $1 ORDER BY i.position`, [id])).rows;

  /** Keeps the answers that may still be given: where sections have their own time, only those of the open one. */
  function merge(plan: Plan, m: any, c: Clock, answers: number[], ms: number[]) {
    const n = m.answers.length; if (answers.length !== n || ms.length !== n) throw new AppError(400, 'invalid_answers', `expected ${n} answers`);
    const s = plan.timed ? plan.sections[c.section!]! : null; const open = (i: number) => !s || (s.questions > 0 && i + 1 >= s.from && i + 1 <= s.to);
    m.answers = (m.answers as number[]).map((x, i) => (open(i) ? answers[i]! : x)); m.answer_ms = (m.answer_ms as number[]).map((x, i) => (open(i) ? ms[i]! : x));
  }
  const store = (q: Queryable, m: any, c: Clock) => { m.section = c.section; m.section_deadline = c.sectionDeadline; m.deadline_at = c.deadline;
    return q.query(`UPDATE mocks SET answers = $2, answer_ms = $3, section = $4, section_deadline = $5, deadline_at = $6 WHERE session_id = $1`, [m.session_id, m.answers, m.answer_ms, c.section, c.sectionDeadline, c.deadline]); };
  const over = (m: any, t: Date) => t.getTime() > new Date(m.deadline_at).getTime() + GRACE;

  async function finish(q: Queryable, m: any) {
    const plan = parsed<Plan>(m.plan); const items = await itemsOf(q, m.session_id); const at = now();
    const g = grade({ examId: m.session_id, version: 1, marksPerCorrect: 1, negativeMark: 0, items: items.map((i) => ({ questionId: i.question_id, version: i.version, topicId: i.topic_id, correctOption: i.correct_option, difficulty: i.difficulty })) }, m.answers, m.answer_ms);
    m.result = markSections(plan, items.map((i) => i.correct_option), m.answers); m.graded_at = at;
    await q.query(`UPDATE mocks SET result = $2, answers = $3, answer_ms = $4 WHERE session_id = $1`, [m.session_id, JSON.stringify(m.result), m.answers, m.answer_ms]);
    await q.query(`UPDATE practice_sessions SET status = 'graded', answers = $2, answer_ms = $3, correct_count = $4, wrong_count = $5, skipped_count = $6, graded_at = $7 WHERE id = $1`, [m.session_id, m.answers, m.answer_ms, g.correct, g.wrong, g.skipped, at]);
    await emit(q, Topics.practiceGraded, m.session_id, PracticeGraded.parse({ sessionId: m.session_id, userId: m.user_id, mode: 'mock', correct: g.correct, wrong: g.wrong, skipped: g.skipped, gradedAt: at.toISOString(),
      durationMs: (m.answer_ms as number[]).reduce((x, y) => x + y, 0), items: await markFresh(q, m.user_id, m.session_id, g.items) }));
  }

  async function view(q: Queryable, m: any) {
    const plan = parsed<Plan>(m.plan); const done = m.result !== null; const c = clockOf(m); const rows = await itemsOf(q, m.session_id);
    const s = plan.timed && !done ? plan.sections[c.section!]! : null; const shown = s ? rows.filter((r) => s.questions > 0 && r.position >= s.from && r.position <= s.to) : rows;
    // a question that an open exam uses by now keeps its key to itself
    const hidden = new Set(done ? (await q.query<any>(`SELECT b.question_id FROM unnest($2::uuid[]) b(question_id) WHERE NOT (${NOT_RESERVED})`, [now(), rows.map((r) => r.question_id)])).rows.map((r) => r.question_id) : []);
    const items = await texts.attach(shown.map((r) => ({ position: r.position as number, questionId: r.question_id as string, topicId: r.topic_id as number, passageId: r.passage_id as string | null, stem: r.stem as string, options: parsed<unknown[]>(r.options),
      ...(done ? hidden.has(r.question_id) ? { chosen: m.answers[r.position - 1], correctOption: null, explanation: null, reserved: true } : { chosen: m.answers[r.position - 1], correctOption: r.correct_option, explanation: r.explanation } : {}) })), q);
    return { mockId: m.session_id, examCode: m.exam_code, name: plan.name, status: done ? 'graded' : 'open', now: now(), startedAt: m.started_at, gradedAt: m.graded_at, deadlineAt: c.deadline, minutes: plan.minutes, timeEstimated: plan.timeEstimated,
      negativeMark: plan.negativeMark, timed: plan.timed, section: done ? null : c.section, sectionDeadlineAt: done ? null : c.sectionDeadline, sections: plan.sections.map(({ parts, topicIds, reading, ...x }) => ({ ...x, subjects: parts.map((p) => p.subject) })),
      items, answers: m.answers, result: done ? parsed(m.result) : null };
  }
  /** Brings a mock up to date before anything is done with it: closes sections whose time is over, and hands it in when all of it is. */
  async function fresh(q: Queryable, m: any) {
    if (m.result !== null) return m; const t = now();
    if (over(m, t)) await finish(q, m);
    else { const was = clockOf(m), c = clockAt(parsed<Plan>(m.plan), was, t); if (c.section !== was.section) await store(q, m, c); }
    return m;
  }

  // ---------- learner API ----------
  app.get('/api/v2/mocks/open', async (req, reply) => {
    const me = user(req); reply.header('cache-control', 'no-store');
    return db.tx(async (q) => { const { rows: [o] } = await q.query<any>(`SELECT session_id FROM mocks WHERE user_id = $1 AND result IS NULL`, [me.userId]);
      if (!o) return { mock: null }; const m = await fresh(q, await find(q, o.session_id, me.userId)); return { mock: m.result === null ? await view(q, m) : null }; });
  });

  /** Finished ones, newest first. */
  app.get('/api/v2/mocks', async (req) => {
    const me = user(req); const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(50).default(20) }).parse(req.query);
    const { rows } = await db.query<any>(`SELECT m.session_id, m.exam_code, m.plan->>'name' name, m.result, s.started_at, s.graded_at FROM mocks m JOIN practice_sessions s ON s.id = m.session_id WHERE m.user_id = $1 AND m.result IS NOT NULL ORDER BY s.started_at DESC LIMIT $2`, [me.userId, limit]);
    return { items: rows.map((r) => { const x = parsed<ReturnType<typeof markSections>>(r.result); return { mockId: r.session_id, examCode: r.exam_code, name: r.name, startedAt: r.started_at, gradedAt: r.graded_at, marks: x.marks, outOf: x.outOf }; }) };
  });

  /** Starts a real exam, or gives back the one that is running. */
  app.post('/api/v2/mocks', async (req, reply) => {
    const me = user(req); const b = z.object({ examCode: z.string().max(64), choices: z.record(z.string().regex(/^\d{1,2}$/), z.array(z.string().max(40)).max(6)).default({}) }).parse(req.body);
    const out = await db.tx(async (q) => {
      await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('mock:' || $1, 0))`, [me.userId]);                              // two taps make one exam
      const { rows: [o] } = await q.query<any>(`SELECT session_id FROM mocks WHERE user_id = $1 AND result IS NULL`, [me.userId]);
      if (o) { const m = await fresh(q, await find(q, o.session_id, me.userId)); if (m.result === null) { if (m.exam_code !== b.examCode) throw conflict('exam_running', `"${parsed<Plan>(m.plan).name}" is still running; finish it first`); return { code: 200, body: await view(q, m) }; } }
      const { rows: [r] } = await q.query<any>(`SELECT rule FROM mock_rules WHERE code = $1`, [b.examCode]); if (!r?.rule) throw notFound('admission test');
      const t = now(); const { rows: [n] } = await q.query<any>(`SELECT count(*)::int n FROM practice_sessions WHERE user_id = $1 AND mode = 'mock' AND started_at > $2`, [me.userId, new Date(t.getTime() - 86_400_000)]);
      if (n.n >= MOST_A_DAY) throw new AppError(429, 'too_many_today', `at most ${MOST_A_DAY} real exams in a day`);
      const rule = parsed<Rule>(r.rule); const plan = planOf(rule, b.choices); const paper = await draw(q, rule, plan, me.userId, t); const id = randomUUID();
      await q.query(`INSERT INTO practice_sessions (id, user_id, mode, topic_ids, item_count, started_at) VALUES ($1, $2, 'mock', $3, $4, $5)`, [id, me.userId, [...new Set(paper.map((p) => p.topic_id))], paper.length, t]);
      await q.query(`INSERT INTO practice_items (session_id, position, question_id, version) SELECT $1, p, qid, v FROM unnest($2::int[], $3::uuid[], $4::int[]) AS x(p, qid, v)`, [id, paper.map((_, i) => i + 1), paper.map((p) => p.question_id), paper.map((p) => p.version)]);
      const first = plan.timed ? new Date(t.getTime() + plan.sections[0]!.minutes! * 60_000) : null; const none = paper.map(() => 0);
      await q.query(`INSERT INTO mocks (session_id, user_id, exam_code, plan, section, section_deadline, deadline_at, answers, answer_ms) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [id, me.userId, b.examCode, JSON.stringify(plan), plan.timed ? 0 : null, first, new Date(t.getTime() + (plan.timed ? rest(plan, 0) : plan.minutes * 60_000)), none, none]);
      return { code: 201, body: await view(q, await find(q, id, me.userId)) };
    });
    return reply.status(out.code).send(out.body);
  });

  const Id = z.object({ id: z.string().uuid() }); const Answers = z.object({ answers: z.array(z.number().int().min(0).max(6)).max(300), answerMs: z.array(z.number().int().min(0).max(18_000_000)).max(300) });
  app.get('/api/v2/mocks/:id', async (req, reply) => {
    const me = user(req); const { id } = Id.parse(req.params); reply.header('cache-control', 'no-store');
    return db.tx(async (q) => view(q, await fresh(q, await find(q, id, me.userId))));
  });

  /** The clocks after a save, without the paper. */
  const clocks = (m: any) => ({ status: m.result === null ? 'open' : 'graded', now: now(), section: m.result === null ? m.section : null, sectionDeadlineAt: m.result === null ? m.section_deadline : null, deadlineAt: m.deadline_at });
  /** The section the learner's answers belong to: one that ended a moment ago still takes what was on its way. */
  const openFor = (plan: Plan, m: any, t: Date) => clockAt(plan, clockOf(m), new Date(t.getTime() - GRACE));

  /** Saves the answers so far. Those of a section that is over are left as they were. */
  app.put('/api/v2/mocks/:id/answers', async (req) => {
    const me = user(req); const { id } = Id.parse(req.params); const a = Answers.parse(req.body);
    return db.tx(async (q) => {
      const m = await find(q, id, me.userId); const t = now(); if (m.result !== null) return clocks(m); if (over(m, t)) { await finish(q, m); return clocks(m); }
      const plan = parsed<Plan>(m.plan); merge(plan, m, openFor(plan, m, t), a.answers, a.answerMs); await store(q, m, clockAt(plan, clockOf(m), t)); return clocks(m);
    });
  });
  /** Closes the open section early. The next one starts now; the time that was left is gone, as in the exam hall. */
  app.post('/api/v2/mocks/:id/next', async (req) => {
    const me = user(req); const { id } = Id.parse(req.params); const a = Answers.extend({ section: z.number().int().min(0) }).parse(req.body);
    return db.tx(async (q) => {
      const m = await find(q, id, me.userId); const t = now(); if (m.result !== null) return view(q, m); if (over(m, t)) { await finish(q, m); return view(q, m); }
      const plan = parsed<Plan>(m.plan); if (!plan.timed) throw conflict('one_clock', 'this test has one time for all sections');
      // a late second tap carries the answers of a section that is closed by now, and nothing for the one that opened
      const open = openFor(plan, m, t); if (open.section === a.section) merge(plan, m, open, a.answers, a.answerMs); let c = clockAt(plan, clockOf(m), t);
      // the section may have ended by itself on the way here: then nothing more is closed
      if (c.section === a.section) { if (c.section === plan.sections.length - 1) throw conflict('last_section', 'this is the last section; hand the exam in');
        const next = c.section! + 1; c = { section: next, sectionDeadline: new Date(t.getTime() + plan.sections[next]!.minutes! * 60_000), deadline: new Date(t.getTime() + rest(plan, next)) }; }
      await store(q, m, c); return view(q, m);
    });
  });
  app.post('/api/v2/mocks/:id/submit', async (req) => {
    const me = user(req); const { id } = Id.parse(req.params); const a = Answers.parse(req.body);
    return db.tx(async (q) => {
      const m = await find(q, id, me.userId); const t = now(); if (m.result !== null) return view(q, m);
      if (!over(m, t)) { const plan = parsed<Plan>(m.plan); merge(plan, m, openFor(plan, m, t), a.answers, a.answerMs); }
      await finish(q, m); return view(q, m);
    });
  });

  return { onRule: async (q: Queryable, payload: unknown) => { const p = ExamRuleSaved.parse(payload);
    await q.query(`INSERT INTO mock_rules (code, revision, rule) VALUES ($1, $2, $3) ON CONFLICT (code) DO UPDATE SET revision = EXCLUDED.revision, rule = EXCLUDED.rule WHERE mock_rules.revision < EXCLUDED.revision`, [p.code, p.revision, p.rule && JSON.stringify(p.rule)]); } };
}
