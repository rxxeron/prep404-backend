// The starting test ("Find your starting point"): right after onboarding, for one exam the learner aims at. One question at a time,
// because each answer decides how hard the next one is. No negative marking, no rank, no pass or fail. It takes only trusted questions
// the learner has never been shown. When it is done, progress builds the plan from it (start_test.graded).
import { z } from 'zod';
import { createHash, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { emit } from '../../../packages/platform/src/events.ts';
import { user, requirePermission, notFound, conflict, AppError } from '../../../packages/platform/src/http.ts';
import { BlueprintPublished, ExamMapChanged, StartTestGraded, Topics } from '../../../packages/platform/src/contracts.ts';
import type { settingsStore } from '../../../packages/platform/src/settings.ts';
import { isRight, levelOf, subjectEstimate, targetOf, type Difficulty } from '../../../packages/platform/src/mastery.ts';
import { LEVELS, nextAsk, settingsFor, shareOut, type Part, type StartSettings } from './start-rules.ts';
import { NOT_RESERVED } from './practice.ts';
import { NOT_HELD } from './pools.ts';

interface Pooled { id: string; version: number; topicId: number; level: number; trust: number; english: boolean }
type Section = { subjectCode: string; count: number };
type TopicMarks = { topicId: number; subjectCode: string; marks: number; from: 'past_papers' | 'even' };
const list = <T>(v: T[] | string): T[] => (typeof v === 'string' ? JSON.parse(v) : v);
const POOL_MS = 10 * 60_000;
/** Events are filed under a uuid; an exam's code always gives the same one. */
const mapId = (code: string) => { const h = createHash('sha256').update(`exam_map:${code}`).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`; };

export function startTest(app: FastifyInstance, deps: { db: Db; now: () => Date; cfg: ReturnType<typeof settingsStore>; random?: () => number }) {
  const { db, now, cfg } = deps; const random = deps.random ?? Math.random;

  // ---------- the trusted questions of a subject, kept for ten minutes ----------
  const pools = new Map<string, { at: number; items: Promise<Pooled[]> }>();
  /** `q`: the caller's connection. Inside a transaction a second one is never waited for. */
  function pool(q: Queryable, subjectCode: string): Promise<Pooled[]> {
    const hit = pools.get(subjectCode); if (hit && now().getTime() - hit.at < POOL_MS) return hit.items;
    // no passage: the text it belongs to is not part of the question; topic_sure: a level per topic needs a topic somebody knows
    const items = q.query<any>(`SELECT v.question_id, v.version, v.topic_id, coalesce(l.level, v.difficulty::text) difficulty, v.trust, (v.stem || v.options::text) !~ '[ঀ-৿]' english
      FROM question_versions v LEFT JOIN question_levels l ON l.question_id = v.question_id
      WHERE v.subject_code = $1 AND v.is_current AND v.topic_sure AND v.trust > 0 AND v.passage_id IS NULL AND ${NOT_HELD.replaceAll('b.question_id', 'v.question_id')}`, [subjectCode])
      .then(({ rows }) => rows.map((r) => ({ id: r.question_id, version: r.version, topicId: r.topic_id, level: LEVELS.indexOf(r.difficulty), trust: r.trust, english: r.english })));
    pools.set(subjectCode, { at: now().getTime(), items }); items.catch(() => pools.delete(subjectCode));
    return items;
  }
  const usable = async (q: Queryable, subjectCode: string, s: StartSettings) => (await pool(q, subjectCode)).filter((p) => p.trust >= s.minTrust && (p.english || !s.englishOnly));

  /** Without easy and hard questions the test could not adapt, and would only look as if it did. */
  const enough = (u: Pooled[], s: StartSettings) => LEVELS.every((_, level) => u.filter((p) => p.level === level).length >= s.minPerLevel);

  // ---------- how an exam's marks are spread over topics ----------
  /** Like the university's own past papers, as far as their topics are known. Every topic counts as seen once more than it was, so one
   *  that did not come up yet still gets a little. Without past papers every topic of a subject counts the same. */
  async function topicMarks(q: Queryable, b: { institution_code: string | null; sections: Section[] }): Promise<TopicMarks[]> {
    const { rows: seen } = await q.query<any>(`SELECT v.subject_code, v.topic_id, count(*)::int n FROM exam_projection p
      JOIN exam_items i ON i.exam_id = p.exam_id AND i.exam_version = p.version
      JOIN question_versions v ON v.question_id = i.question_id AND v.version = i.version
      WHERE p.institution_code = $1 AND p.status <> 'cancelled' AND v.topic_sure GROUP BY 1, 2`, [b.institution_code]);
    const { rows: topics } = await q.query<any>(`SELECT DISTINCT subject_code, topic_id FROM question_versions
      WHERE subject_code = ANY($1::text[]) AND is_current AND topic_sure ORDER BY 1, 2`, [b.sections.map((s) => s.subjectCode)]);
    return b.sections.flatMap((s) => {
      const mine = topics.filter((t) => t.subject_code === s.subjectCode).map((t) => ({ topicId: t.topic_id as number, n: seen.find((x) => x.subject_code === s.subjectCode && x.topic_id === t.topic_id)?.n ?? 0 }));
      const all = mine.reduce((n, t) => n + t.n + 1, 0); const known = mine.some((t) => t.n > 0);
      return mine.map((t) => ({ topicId: t.topicId, subjectCode: s.subjectCode, marks: Math.round((s.count * (t.n + 1) / all) * 100) / 100, from: known ? 'past_papers' as const : 'even' as const }));
    });
  }
  /** Sends the map of every exam whose map changed: at start, and after a new blueprint or paper. */
  async function sendMaps(where: { code?: string; institution?: string | null } = {}) {
    const { rows } = await db.query<any>(`SELECT code FROM blueprints WHERE ($1::text IS NULL OR code = $1) AND ($2::text IS NULL OR institution_code = $2) ORDER BY code`, [where.code ?? null, where.institution ?? null]);
    let sent = 0;
    for (const { code } of rows) await db.tx(async (q) => {
      const { rows: [b] } = await q.query<any>(`SELECT * FROM blueprints WHERE code = $1 FOR UPDATE`, [code]);
      const map = { name: b.name, institutionCode: b.institution_code, isActive: b.is_active, sections: list<Section>(b.sections), topics: await topicMarks(q, { ...b, sections: list<Section>(b.sections) }) };
      const hash = createHash('sha256').update(JSON.stringify(map)).digest('hex'); if (hash === b.map_hash) return;
      await q.query(`UPDATE blueprints SET map_hash = $2, map_revision = map_revision + 1 WHERE code = $1`, [code, hash]);
      await emit(q, Topics.examMapChanged, mapId(code), ExamMapChanged.parse({ blueprintCode: code, revision: b.map_revision + 1, ...map })); sent++;
    });
    return sent;
  }
  async function onBlueprint(q: Queryable, payload: unknown) {
    const p = BlueprintPublished.parse(payload);
    await q.query(`INSERT INTO blueprints (code, version, name, institution_code, unit_code, sections, is_active) VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (code) DO UPDATE SET version = EXCLUDED.version, name = EXCLUDED.name, institution_code = EXCLUDED.institution_code, unit_code = EXCLUDED.unit_code,
        sections = EXCLUDED.sections, is_active = EXCLUDED.is_active WHERE blueprints.version <= EXCLUDED.version`,
      [p.code, p.version, p.name, p.institutionCode, p.unitCode, JSON.stringify(p.sections), p.isActive]);
  }

  // ---------- picking ----------
  /** One question the learner has never been shown, as near to the wanted level as there is, checked twice if possible. Topics that
   *  carry more marks come up more often, and no topic twice while another one is left. */
  async function pick(q: Queryable, userId: string, testId: string, b: { code: string; institution_code: string | null; sections: Section[] }, ask: { subjectCode: string; level: Difficulty }, s: StartSettings) {
    const want = LEVELS.indexOf(ask.level); const marks = new Map((await marksOf(q, b)).map((t) => [t.topicId, t.marks]));
    const { rows: used } = await q.query<any>(`SELECT v.topic_id, count(*)::int n FROM start_test_items i JOIN question_versions v ON v.question_id = i.question_id AND v.version = i.version WHERE i.test_id = $1 GROUP BY 1`, [testId]);
    const times = new Map(used.map((u) => [u.topic_id as number, u.n as number]));
    const all = (await usable(q, ask.subjectCode, s)).map((p) => ({ ...p, off: Math.abs(p.level - want), again: times.get(p.topicId) ?? 0 }));
    // the draw: first a topic by its marks, then any question of it
    const perTopic = new Map<number, number>(); for (const p of all) perTopic.set(p.topicId, (perTopic.get(p.topicId) ?? 0) + 1);
    const luck = (p: Pooled) => -Math.log(1 - random()) / ((marks.get(p.topicId) ?? 0.1) / perTopic.get(p.topicId)!);
    const ordered = all.map((p) => ({ p, luck: luck(p) })).sort((x, y) => x.p.off - y.p.off || y.p.trust - x.p.trust || x.p.again - y.p.again || x.luck - y.luck);
    for (let i = 0; i < ordered.length; i += 40) {
      const some = ordered.slice(i, i + 40).map((o) => o.p);
      const { rows } = await q.query<{ question_id: string }>(`SELECT b.question_id FROM unnest($2::uuid[], $3::int[]) b(question_id, version)
        JOIN question_versions v ON v.question_id = b.question_id AND v.version = b.version AND v.is_current
        WHERE ${NOT_RESERVED}
          AND NOT EXISTS (SELECT 1 FROM practice_items i JOIN practice_sessions s ON s.id = i.session_id WHERE s.user_id = $4 AND i.question_id = b.question_id)
          AND NOT EXISTS (SELECT 1 FROM start_test_items i JOIN start_tests t ON t.id = i.test_id WHERE t.user_id = $4 AND i.question_id = b.question_id)
          AND NOT EXISTS (SELECT 1 FROM attempt_papers ap JOIN attempts a ON a.id = ap.attempt_id AND a.started_at = ap.started_at WHERE a.user_id = $4 AND ap.question_id = b.question_id)
          AND NOT EXISTS (SELECT 1 FROM attempts a JOIN exam_items ei ON ei.exam_id = a.exam_id AND ei.exam_version = a.exam_version WHERE a.user_id = $4 AND ei.question_id = b.question_id)`,
        [now(), some.map((p) => p.id), some.map((p) => p.version), userId]);
      const free = new Set(rows.map((r) => r.question_id)); const found = some.find((p) => free.has(p.id)); if (found) return found;
    }
    return null;
  }
  const maps = new Map<string, { at: number; marks: Promise<TopicMarks[]> }>();
  function marksOf(q: Queryable, b: { code: string; institution_code: string | null; sections: Section[] }) {
    const hit = maps.get(b.code); if (hit && now().getTime() - hit.at < POOL_MS) return hit.marks;
    const marks = topicMarks(q, b); maps.set(b.code, { at: now().getTime(), marks }); marks.catch(() => maps.delete(b.code)); return marks;
  }

  // ---------- one test ----------
  const itemsOf = async (q: Queryable, id: string) => (await q.query<any>(`SELECT i.position, i.subject_code, i.asked_level, i.chosen, i.answer_ms, v.question_id, v.version, v.topic_id, coalesce(l.level, v.difficulty::text) difficulty, v.stem, v.options, v.correct_option
    FROM start_test_items i JOIN question_versions v ON v.question_id = i.question_id AND v.version = i.version LEFT JOIN question_levels l ON l.question_id = i.question_id WHERE i.test_id = $1 ORDER BY i.position`, [id])).rows;
  const blueprint = async (q: Queryable, code: string) => {
    const { rows: [b] } = await q.query<any>(`SELECT * FROM blueprints WHERE code = $1`, [code]);
    return b ? { ...b, sections: list<Section>(b.sections) } : null;
  };
  /** Never says whether an answer was right: the test is not over yet. */
  async function view(q: Queryable, t: any) {
    const b = await blueprint(q, t.blueprint_code); const items = await itemsOf(q, t.id); const plan = list<Part>(t.plan); const s = t.settings as StartSettings;
    const open = items.find((i) => i.chosen == null); const total = plan.reduce((n, p) => n + p.questions, 0);
    return { testId: t.id, blueprintCode: t.blueprint_code, name: b?.name ?? t.blueprint_code, institutionCode: b?.institution_code ?? null, status: t.status, startedAt: t.started_at,
      questions: total, minutes: Math.ceil((total * s.secondsPerQuestion) / 60), answered: items.filter((i) => i.chosen != null).length, subjects: plan,
      question: open && t.status === 'open' ? { position: open.position, subjectCode: open.subject_code, stem: open.stem, options: list<any>(open.options) } : null,
      result: t.result ?? null };
  }
  /** Puts the next question on the table, or closes the test when nothing is left to ask. */
  async function goOn(q: Queryable, t: any) {
    const s = t.settings as StartSettings; const p = await cfg.get('learning.plan', q); let plan = list<Part>(t.plan); const items = await itemsOf(q, t.id);
    if (items.some((i) => i.chosen == null)) return t;
    const given = items.map((i) => ({ subjectCode: i.subject_code, right: isRight({ chosen: i.chosen, correctOption: i.correct_option, ms: i.answer_ms }, p) }));
    const b = await blueprint(q, t.blueprint_code);
    for (let ask = nextAsk(plan, given, s); ask; ask = nextAsk(plan, given, s)) {
      const found = await pick(q, t.user_id, t.id, b, ask, s);
      if (found) {
        await q.query(`INSERT INTO start_test_items (test_id, position, question_id, version, subject_code, asked_level) VALUES ($1, $2, $3, $4, $5, $6)`, [t.id, items.length + 1, found.id, found.version, ask.subjectCode, ask.level]);
        return t;
      }
      // this subject has nothing new left for this learner: go on with what was answered
      plan = plan.map((x) => (x.subjectCode === ask!.subjectCode ? { ...x, questions: given.filter((g) => g.subjectCode === x.subjectCode).length } : x));
      await q.query(`UPDATE start_tests SET plan = $2 WHERE id = $1`, [t.id, JSON.stringify(plan)]);
    }
    return finish(q, { ...t, plan }, items);
  }
  async function finish(q: Queryable, t: any, items: any[]) {
    const p = await cfg.get('learning.plan', q); const at = now(); const target = targetOf(t.blueprint_code, p); const marks = new Map((await marksOf(q, await blueprint(q, t.blueprint_code))).map((m) => [m.topicId, m.marks]));
    const answers = items.map((i) => ({ ...i, right: isRight({ chosen: i.chosen, correctOption: i.correct_option, ms: i.answer_ms }, p) }));
    const subjects = list<Part>(t.plan).filter((x) => x.questions > 0).map(({ subjectCode }) => {
      const mine = answers.filter((a) => a.subject_code === subjectCode);
      const share = subjectEstimate(mine.map((a) => ({ right: a.right, difficulty: a.difficulty, at })), at, p);
      return { subjectCode, asked: mine.length, right: mine.filter((a) => a.right).length, share: Math.round(share * 100) / 100, level: levelOf(share, target, p) };
    });
    const topics = new Map<number, { topicId: number; subjectCode: string; asked: number; right: number }>();
    for (const a of answers) { const x = topics.get(a.topic_id) ?? { topicId: a.topic_id, subjectCode: a.subject_code, asked: 0, right: 0 }; x.asked++; if (a.right) x.right++; topics.set(a.topic_id, x); }
    const result = { target, subjects,
      /** topics with a wrong answer, the ones that carry most marks first */
      weakTopics: [...topics.values()].filter((x) => x.right < x.asked).sort((a, b) => (marks.get(b.topicId) ?? 0) * (1 - b.right / b.asked) - (marks.get(a.topicId) ?? 0) * (1 - a.right / a.asked) || a.topicId - b.topicId),
      right: answers.filter((a) => a.right).length, asked: answers.length, tooFast: answers.filter((a) => a.chosen === a.correct_option && !a.right).length };
    const { rows: [done] } = await q.query<any>(`UPDATE start_tests SET status = 'graded', result = $2, graded_at = $3 WHERE id = $1 RETURNING *`, [t.id, JSON.stringify(result), at]);
    const wrong = answers.filter((a) => a.chosen !== 0 && a.chosen !== a.correct_option).length, skipped = answers.filter((a) => a.chosen === 0).length;
    await emit(q, Topics.startTestGraded, t.id, StartTestGraded.parse({ testId: t.id, userId: t.user_id, blueprintCode: t.blueprint_code, correct: answers.length - wrong - skipped, wrong, skipped,
      gradedAt: at.toISOString(), durationMs: answers.reduce((n, a) => n + a.answer_ms, 0),
      items: answers.map((a) => ({ questionId: a.question_id, version: a.version, topicId: a.topic_id, chosen: a.chosen, correctOption: a.correct_option, ms: a.answer_ms, difficulty: a.difficulty })) }));
    return done;
  }

  // ---------- learner API ----------
  /** The exams a starting test can be taken for. `institutions`: the codes the learner aims at, first choice first. An exam is only
   *  listed when every subject has enough trusted questions of each level. */
  app.get('/api/v2/start-test/options', async (req) => {
    user(req); const { institutions } = z.object({ institutions: z.string().max(400).default('').transform((v) => v.split(',').map((x) => x.trim().toUpperCase()).filter(Boolean)) }).parse(req.query);
    const s = await cfg.get('learning.start_test'); const wanted = institutions.length ? institutions.filter((i) => s.institutions.includes(i)) : s.institutions;
    const { rows } = await db.query<any>(`SELECT * FROM blueprints WHERE is_active AND institution_code = ANY($1::text[]) ORDER BY array_position($1::text[], institution_code), code`, [wanted]);
    const exams = [];
    for (const r of rows) {
      const mine = settingsFor(r.code, s); const sections = list<Section>(r.sections); const ok = await Promise.all(sections.map(async (x) => enough(await usable(db, x.subjectCode, mine), s)));
      if (ok.includes(false)) continue;
      const plan = shareOut(sections, mine); const questions = plan.reduce((n, p) => n + p.questions, 0);
      exams.push({ blueprintCode: r.code, name: r.name, institutionCode: r.institution_code, unitCode: r.unit_code, questions, minutes: Math.ceil((questions * mine.secondsPerQuestion) / 60), subjects: plan });
    }
    return { exams };
  });

  /** The test that is open, otherwise the last finished one. */
  app.get('/api/v2/start-test', async (req) => {
    const me = user(req);
    const { rows: [t] } = await db.query<any>(`SELECT * FROM start_tests WHERE user_id = $1 AND status <> 'left' ORDER BY status = 'open' DESC, graded_at DESC LIMIT 1`, [me.userId]);
    return { test: t ? await view(db, t) : null };
  });

  /** Starts a test, or goes on with the one that is open for this exam. An open test for another exam is left. */
  app.post('/api/v2/start-test', async (req, reply) => {
    const me = user(req); const { blueprintCode } = z.object({ blueprintCode: z.string().max(64) }).parse(req.body);
    const all = await cfg.get('learning.start_test'); const s = settingsFor(blueprintCode, all);
    const out = await db.tx(async (q) => {
      await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('start-test:' || $1, 0))`, [me.userId]);     // two taps make one test
      const { rows: [open] } = await q.query<any>(`SELECT * FROM start_tests WHERE user_id = $1 AND status = 'open'`, [me.userId]);
      if (open?.blueprint_code === blueprintCode) return { status: 200, body: await view(q, open) };
      const b = await blueprint(q, blueprintCode);
      if (!b?.is_active || !all.institutions.includes(b.institution_code)) throw notFound('starting test for this exam');
      for (const x of b.sections) if (!enough(await usable(q, x.subjectCode, s), all)) throw notFound('starting test for this exam');
      const { rows: [last] } = await q.query<any>(`SELECT graded_at FROM start_tests WHERE user_id = $1 AND blueprint_code = $2 AND status = 'graded' ORDER BY graded_at DESC LIMIT 1`, [me.userId, blueprintCode]);
      if (last && now().getTime() - new Date(last.graded_at).getTime() < s.retakeAfterDays * 86_400_000) throw conflict('taken_recently', `this test can be taken again ${s.retakeAfterDays} days after the last time`);
      if (open) await q.query(`UPDATE start_tests SET status = 'left' WHERE id = $1`, [open.id]);
      const { rows: [t] } = await q.query<any>(`INSERT INTO start_tests (id, user_id, blueprint_code, plan, settings, started_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
        [randomUUID(), me.userId, blueprintCode, JSON.stringify(shareOut(b.sections, s)), JSON.stringify({ ...s, perBlueprint: {} }), now()]);
      const after = await goOn(q, t);
      if (after.status === 'graded') throw new AppError(409, 'no_questions', 'there are no new questions for this test');
      const { rows: [fresh] } = await q.query<any>(`SELECT * FROM start_tests WHERE id = $1`, [t.id]);
      return { status: 201, body: await view(q, fresh) };
    });
    return reply.status(out.status).send(out.body);
  });

  /** Answers the open question and gets the next one, or the result after the last. `chosen: 0` is "I don't know". An answer is final;
   *  sending the same one again (a lost connection) gives the same reply. */
  app.put('/api/v2/start-test/:id/answers/:position', async (req) => {
    const me = user(req); const { id, position } = z.object({ id: z.string().uuid(), position: z.coerce.number().int().min(1).max(500) }).parse(req.params);
    const a = z.object({ chosen: z.number().int().min(0).max(6), ms: z.number().int().min(0).max(3_600_000) }).parse(req.body);
    return db.tx(async (q) => {
      const { rows: [t] } = await q.query<any>(`SELECT * FROM start_tests WHERE id = $1 FOR UPDATE`, [id]);
      if (!t || t.user_id !== me.userId) throw notFound('starting test');
      const { rows: [i] } = await q.query<any>(`SELECT i.chosen, jsonb_array_length(v.options) options FROM start_test_items i JOIN question_versions v ON v.question_id = i.question_id AND v.version = i.version
        WHERE i.test_id = $1 AND i.position = $2`, [id, position]);
      if (!i) throw notFound('question in this test');
      if (i.chosen != null && i.chosen !== a.chosen) throw conflict('already_answered', 'this question was already answered');
      if (i.chosen == null) {
        if (t.status !== 'open') throw conflict('test_closed', 'this test is over');
        if (a.chosen > i.options) throw new AppError(400, 'invalid_option', `this question has ${i.options} options`);
        await q.query(`UPDATE start_test_items SET chosen = $3, answer_ms = $4 WHERE test_id = $1 AND position = $2`, [id, position, a.chosen, a.ms]);
        await goOn(q, t);
      }
      const { rows: [fresh] } = await q.query<any>(`SELECT * FROM start_tests WHERE id = $1`, [id]);
      return view(q, fresh);
    });
  });

  /** For staff: which exams can have a starting test, and how many trusted questions of each level every subject has. */
  app.get('/api/v2/management/start-test/readiness', async (req) => {
    requirePermission(req, ['blueprints', 'questions', 'exams'], 'content_lead', 'admin', 'analyst');
    const s = await cfg.get('learning.start_test'); const { rows } = await db.query<any>(`SELECT * FROM blueprints WHERE is_active ORDER BY institution_code NULLS LAST, code`); const exams = [];
    for (const r of rows) {
      const mine = settingsFor(r.code, s); const sections = list<Section>(r.sections); const plan = shareOut(sections, mine);
      const subjects = await Promise.all(sections.map(async (x) => { const u = await usable(db, x.subjectCode, mine);
        return { subjectCode: x.subjectCode, marks: x.count, asks: plan.find((p) => p.subjectCode === x.subjectCode)!.questions, trusted: u.length, topics: new Set(u.map((p) => p.topicId)).size,
          easy: u.filter((p) => p.level === 0).length, medium: u.filter((p) => p.level === 1).length, hard: u.filter((p) => p.level === 2).length, enough: enough(u, s) }; }));
      exams.push({ blueprintCode: r.code, name: r.name, institutionCode: r.institution_code, offered: s.institutions.includes(r.institution_code) && subjects.every((x) => x.enough), subjects });
    }
    return { minPerLevel: s.minPerLevel, exams };
  });

  return { onBlueprint, sendMaps, forget: async (q: Queryable, userId: string) => { await q.query(`DELETE FROM start_tests WHERE user_id = $1`, [userId]); },
    forgetPools: () => { pools.clear(); maps.clear(); } };
}
