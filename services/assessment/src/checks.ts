// Milestone checks: a short timed test from questions nothing else ever shows. The same engine serves four of them, and the learner's
// state decides which: the check when a milestone is ready, a longer one to test out of it, a small recheck weeks later, and the one
// that brings a slipped milestone back.
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { emit } from '../../../packages/platform/src/events.ts';
import { user, notFound, conflict, AppError } from '../../../packages/platform/src/http.ts';
import { MilestoneCheckGraded, MilestoneMapApproved, MilestoneState, Topics } from '../../../packages/platform/src/contracts.ts';
import type { settingsStore, SettingValue } from '../../../packages/platform/src/settings.ts';
import { isRight, targetOf } from '../../../packages/platform/src/mastery.ts';
import { NOT_RESERVED } from './practice.ts';
import { seenFamilies } from './seen.ts';

export type Mode = 'check' | 'test_out' | 'recheck' | 'recovery';
type CheckSettings = SettingValue<'learning.checks'>;
const parsed = (v: any) => (typeof v === 'string' ? JSON.parse(v) : v); const GRACE = 30_000;

/** How many questions each topic gets. A check has between `min` and `max` in all; a recheck asks one per topic. */
export function planCheck(mode: Mode, topics: number[], weak: number[], s: CheckSettings): Map<number, number> {
  if (mode === 'recovery') return new Map(topics.filter((t) => weak.includes(t)).map((t) => [t, s.recoveryPerTopic]));
  if (mode === 'recheck') return new Map([...topics].sort((a, b) => Number(weak.includes(b)) - Number(weak.includes(a))).slice(0, s.recheckMax).map((t) => [t, 1]));
  const each = mode === 'test_out' ? s.testOutPerTopic : s.perTopic; const total = mode === 'test_out' ? each * topics.length : Math.max(s.min, Math.min(s.max, each * topics.length)); const out = new Map(topics.map((t) => [t, 0]));
  for (let i = 0; i < total; i++) { const t = topics[i % topics.length]!; out.set(t, out.get(t)! + 1); } return new Map([...out].filter(([, n]) => n > 0));
}
export function judge(mode: Mode, items: { topicId: number; right: boolean; tooFast: boolean }[], target: number, s: CheckSettings) {
  const topics = [...new Set(items.map((i) => i.topicId))].map((topicId) => { const m = items.filter((i) => i.topicId === topicId); return { topicId, asked: m.length, right: m.filter((i) => i.right).length }; });
  const share = items.filter((i) => i.right).length / items.length; const line = mode === 'recheck' ? s.slip : target;
  const weak = topics.filter((t) => t.right / t.asked < (mode === 'recovery' ? target : s.topicFloor)).map((t) => t.topicId);
  return { void: items.filter((i) => i.tooFast).length / items.length > s.tooFastShare, passed: share >= line && !weak.length, share, topics, weak };
}

export function milestoneChecks(app: FastifyInstance, deps: { db: Db; now: () => Date; cfg: ReturnType<typeof settingsStore> }) {
  const { db, now, cfg } = deps;
  const itemsOf = async (q: Queryable, id: string) => (await q.query<any>(`SELECT i.position, i.chosen, i.answer_ms, v.question_id, v.version, v.topic_id, v.stem, v.options, v.correct_option, v.explanation, coalesce(l.level, v.difficulty::text) difficulty
    FROM milestone_check_items i JOIN question_versions v ON v.question_id = i.question_id AND v.version = i.version LEFT JOIN question_levels l ON l.question_id = i.question_id WHERE i.check_id = $1 ORDER BY i.position`, [id])).rows;
  async function view(q: Queryable, c: any) {
    const items = await itemsOf(q, c.id); const over = c.status !== 'open';
    // the questions are used again for others: no keys, only what was right
    return { checkId: c.id, blueprintCode: c.blueprint_code, milestoneId: c.milestone_id, mode: c.mode, status: c.status, startedAt: c.started_at, deadlineAt: c.deadline_at, result: c.result ? parsed(c.result) : null,
      items: over ? [] : items.map((i) => ({ position: i.position, topicId: i.topic_id, stem: i.stem, options: parsed(i.options) })) };
  }
  async function grade(q: Queryable, c: any, answers: number[], ms: number[]) {
    const p = await cfg.get('learning.plan', q), s = await cfg.get('learning.checks', q); const items = await itemsOf(q, c.id); const at = now();
    const done = items.map((i, n) => ({ ...i, chosen: answers[n] ?? 0, ms: ms[n] ?? 0 }));
    const r = judge(c.mode, done.map((i) => ({ topicId: i.topic_id, right: isRight({ chosen: i.chosen, correctOption: i.correct_option, ms: i.ms }, p), tooFast: i.chosen !== 0 && i.ms < p.tooFastMs })), targetOf(c.blueprint_code, p), s);
    for (const i of done) await q.query(`UPDATE milestone_check_items SET chosen = $3, answer_ms = $4 WHERE check_id = $1 AND position = $2`, [c.id, i.position, i.chosen, i.ms]);
    const result = { passed: r.passed && !r.void, void: r.void, share: Math.round(r.share * 100) / 100, topics: r.topics, weakTopics: r.weak };
    const { rows: [g] } = await q.query<any>(`UPDATE milestone_checks SET status = $2, result = $3, graded_at = $4 WHERE id = $1 RETURNING *`, [c.id, r.void ? 'void' : 'graded', JSON.stringify(result), at]);
    if (!r.void) await emit(q, Topics.milestoneCheckGraded, c.id, MilestoneCheckGraded.parse({ checkId: c.id, userId: c.user_id, blueprintCode: c.blueprint_code, milestoneId: c.milestone_id, mode: c.mode, passed: result.passed, weakTopics: r.weak,
      correct: done.filter((i) => i.chosen === i.correct_option).length, wrong: done.filter((i) => i.chosen !== 0 && i.chosen !== i.correct_option).length, skipped: done.filter((i) => i.chosen === 0).length, gradedAt: at.toISOString(), durationMs: done.reduce((n, i) => n + i.ms, 0),
      items: done.map((i) => ({ questionId: i.question_id, version: i.version, topicId: i.topic_id, chosen: i.chosen, correctOption: i.correct_option, ms: i.ms, difficulty: i.difficulty, fresh: true })) }));
    return g;
  }
  const late = (c: any) => now().getTime() > new Date(c.deadline_at).getTime() + GRACE;

  app.get('/api/v2/milestone-checks/open', async (req) => {
    const me = user(req); return db.tx(async (q) => {
      const { rows: [c] } = await q.query<any>(`SELECT * FROM milestone_checks WHERE user_id = $1 AND status = 'open' FOR UPDATE`, [me.userId]); if (!c) return { check: null };
      return { check: await view(q, late(c) ? await grade(q, c, [], []) : c) }; });
  });
  /** Starts the check this milestone is at, or gives back the open one. */
  app.post('/api/v2/milestone-checks', async (req, reply) => {
    const me = user(req); const b = z.object({ blueprintCode: z.string().max(64), milestoneId: z.string().max(40) }).parse(req.body);
    const out = await db.tx(async (q) => {
      await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('milestone-check:' || $1, 0))`, [me.userId]);
      const { rows: [open] } = await q.query<any>(`SELECT * FROM milestone_checks WHERE user_id = $1 AND status = 'open'`, [me.userId]);
      if (open && late(open)) await grade(q, open, [], []);
      else if (open) { if (open.blueprint_code === b.blueprintCode && open.milestone_id === b.milestoneId) return { code: 200, body: await view(q, open) }; throw conflict('check_open', 'finish the check you started first'); }
      const { rows: [map] } = await q.query<any>(`SELECT milestones FROM milestone_maps WHERE blueprint_code = $1`, [b.blueprintCode]); const m = map && parsed(map.milestones).find((x: any) => x.id === b.milestoneId); if (!m) throw notFound('milestone');
      const s = await cfg.get('learning.checks', q); const { rows: [st] } = await q.query<any>(`SELECT * FROM milestone_states WHERE user_id = $1 AND blueprint_code = $2 AND milestone_id = $3`, [me.userId, b.blueprintCode, b.milestoneId]);
      const state = st?.state ?? 'building'; if (state === 'done' && (!st.recheck_at || new Date(st.recheck_at) > now())) throw conflict('nothing_to_check', 'this milestone is done, and its next recheck is not due yet');
      const mode: Mode = state === 'done' ? 'recheck' : state === 'needs_review' ? 'recovery' : state === 'ready' ? 'check' : 'test_out';
      const { rows: [last] } = await q.query<any>(`SELECT graded_at, status, result FROM milestone_checks WHERE user_id = $1 AND blueprint_code = $2 AND milestone_id = $3 AND status <> 'open' ORDER BY started_at DESC LIMIT 1`, [me.userId, b.blueprintCode, b.milestoneId]);
      if (last && mode !== 'recheck' && !parsed(last.result).passed) {
        const again = new Date(new Date(last.graded_at).getTime() + s.retakeHours * 3_600_000); if (now() < again) throw new AppError(409, 'too_soon', `this check opens again at ${again.toISOString()}`);
        const weak = parsed(last.result).weakTopics; const { rows: [n] } = await q.query<any>(`SELECT count(*)::int n FROM practice_items i JOIN practice_sessions p ON p.id = i.session_id JOIN question_versions v ON v.question_id = i.question_id AND v.version = i.version
          WHERE p.user_id = $1 AND p.status = 'graded' AND p.graded_at > $2 AND v.topic_id = ANY($3::int[])`, [me.userId, last.graded_at, weak.length ? weak : m.topicIds]);
        if (n.n < s.retakeAnswers) throw new AppError(409, 'practise_first', `practise ${s.retakeAnswers - n.n} more questions on the weak topics first`);
      }
      const want = planCheck(mode, m.topicIds, st?.weak_topics ?? [], s); const seen = await seenFamilies(q, me.userId);
      const { rows } = await q.query<any>(`SELECT b.question_id, b.version, b.topic_id, f.family_id FROM question_families f JOIN question_versions b ON b.question_id = f.question_id AND b.is_current
        WHERE f.pool = 'check' AND b.topic_id = ANY($2::int[]) AND b.trust >= $3 AND ($4 = false OR (b.stem || b.options::text) !~ '[ঀ-৿]') AND ${NOT_RESERVED} ORDER BY b.trust DESC, random()`, [now(), [...want.keys()], s.minTrust, s.englishOnly]);
      const paper: any[] = []; const used = new Set<string>();
      for (const [topic, n] of want) { const mine = rows.filter((r) => r.topic_id === topic && !seen.has(r.family_id) && !used.has(r.family_id) && used.add(r.family_id)).slice(0, n);
        if (mine.length < n) throw new AppError(409, 'not_enough_questions', 'there are not enough new questions for this milestone yet'); paper.push(...mine); }
      paper.sort(() => Math.random() - 0.5); const at = now();
      const { rows: [c] } = await q.query<any>(`INSERT INTO milestone_checks (id, user_id, blueprint_code, milestone_id, mode, started_at, deadline_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
        [randomUUID(), me.userId, b.blueprintCode, b.milestoneId, mode, at, new Date(at.getTime() + paper.length * s.secondsPerQuestion * 1000)]);
      for (const [i, r] of paper.entries()) await q.query(`INSERT INTO milestone_check_items (check_id, position, question_id, version) VALUES ($1, $2, $3, $4)`, [c.id, i + 1, r.question_id, r.version]);
      return { code: 201, body: await view(q, c) };
    });
    return reply.status(out.code).send(out.body);
  });
  app.post('/api/v2/milestone-checks/:id/submit', async (req) => {
    const me = user(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params); const a = z.object({ answers: z.array(z.number().int().min(0).max(6)).max(100), answerMs: z.array(z.number().int().min(0).max(3_600_000)).max(100) }).parse(req.body);
    return db.tx(async (q) => {
      const { rows: [c] } = await q.query<any>(`SELECT * FROM milestone_checks WHERE id = $1 FOR UPDATE`, [id]); if (!c || c.user_id !== me.userId) throw notFound('check'); if (c.status !== 'open') return view(q, c);
      const { rows: [n] } = await q.query<any>(`SELECT count(*)::int n FROM milestone_check_items WHERE check_id = $1`, [id]); if (a.answers.length !== n.n || a.answerMs.length !== n.n) throw new AppError(400, 'invalid_answers', `expected ${n.n} answers`);
      return view(q, late(c) ? await grade(q, c, [], []) : await grade(q, c, a.answers, a.answerMs));
    });
  });
  return {
    onMap: async (q: Queryable, payload: unknown) => { const p = MilestoneMapApproved.parse(payload); await q.query(`INSERT INTO milestone_maps VALUES ($1, $2, $3) ON CONFLICT (blueprint_code) DO UPDATE SET version = EXCLUDED.version, milestones = EXCLUDED.milestones WHERE milestone_maps.version < EXCLUDED.version`, [p.blueprintCode, p.version, JSON.stringify(p.milestones)]); },
    onState: async (q: Queryable, payload: unknown) => { const p = MilestoneState.parse(payload); await q.query(`INSERT INTO milestone_states VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (user_id, blueprint_code, milestone_id) DO UPDATE SET state = EXCLUDED.state, weak_topics = EXCLUDED.weak_topics, recheck_at = EXCLUDED.recheck_at, at = EXCLUDED.at
      WHERE milestone_states.at <= EXCLUDED.at`, [p.userId, p.blueprintCode, p.milestoneId, p.state, p.weakTopics, p.recheckAt, p.at]); },
    forget: async (q: Queryable, userId: string) => { for (const t of ['milestone_checks', 'milestone_states']) await q.query(`DELETE FROM ${t} WHERE user_id = $1`, [userId]); },
  };
}
