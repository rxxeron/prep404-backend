// progress service: everything derived from learner activity. Fed only by events; never on the submit path.
import { z } from 'zod';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { consumeOnce, audit, emit, type Bus, type EventEnvelope } from '../../../packages/platform/src/events.ts';
import { buildApp, user, requirePermission, notFound, AppError, type Verifier } from '../../../packages/platform/src/http.ts';
import { settingsStore, CONFIG_TOPIC } from '../../../packages/platform/src/settings.ts';
import { newCard, review as fsrsReview, preview as fsrsPreview, Ratings, type Card } from './fsrs.ts';
import { afterCheck, afterTest, inOrder, type Group, type Saved } from './milestones.ts';
import { MilestoneCheckGraded, MilestoneMapApproved, MilestoneState } from '../../../packages/platform/src/contracts.ts';
import { pandaRoutes } from './panda.ts';
import { buildPlan, reasonFor, type ExamMap, type FirstAnswer, type Move } from './plan.ts';
import { evidence, isRight, targetOf } from '../../../packages/platform/src/mastery.ts';
import { AttemptGraded, PracticeGraded, StartTestGraded, ExamMapChanged, UserRegistered, UserDeleted, ConsentChanged, Topics, BattleFinished, BattleTopics, ExamPublished, ExamCancelled, MistakesGrouped, MistakesClosed } from '../../../packages/platform/src/contracts.ts';

const DHAKA_OFFSET_MS = 6 * 3_600_000;                       // Asia/Dhaka has no DST
export const dhakaDay = (d: Date) => new Date(d.getTime() + DHAKA_OFFSET_MS).toISOString().slice(0, 10);
export const weekStart = (day: string) => { const d = new Date(day + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() - d.getUTCDay()); return d.toISOString().slice(0, 10); };
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 86_400_000);
const LEAGUE_SIZE = 50;

/** Streak rule: same day → unchanged; next day → +1; one missed day with a freeze → +1 and spend it; else restart. */
export function nextStreak(cur: { current: number; last: string | null; freezes: number }, day: string) {
  if (!cur.last) return { current: 1, freezes: cur.freezes };
  const gap = daysBetween(cur.last, day);
  if (gap <= 0) return { current: cur.current, freezes: cur.freezes };
  if (gap === 1) return { current: cur.current + 1, freezes: cur.freezes };
  if (gap === 2 && cur.freezes > 0) return { current: cur.current + 1, freezes: cur.freezes - 1 };
  return { current: 1, freezes: cur.freezes };
}

export function createProgress(deps: { db: Db; bus: Bus; verify: Verifier; now?: () => Date }) {
  const { db } = deps; const app = buildApp('progress', deps.verify); const now = deps.now ?? (() => new Date());
  const cfg = settingsStore(db);

  type Activity = { userId: string; sourceId: string; gradedAt: string; correct: number; wrong: number; durationMs: number;
    items: { questionId: string; version: number; topicId: number; chosen: number; correctOption: number; ms: number; difficulty?: 'easy' | 'medium' | 'hard'; fresh?: boolean; standsFor?: string }[];
    xp: number; reason: 'attempt' | 'practice'; ranked: boolean };

  async function applyGraded(q: Queryable, e: EventEnvelope) {
    const p = AttemptGraded.parse(e.payload);
    await applyActivity(q, { userId: p.userId, sourceId: p.attemptId, gradedAt: p.gradedAt, correct: p.correct, wrong: p.wrong,
      durationMs: p.durationMs, items: p.items, xp: 10 + 2 * p.correct, reason: 'attempt', ranked: p.isRanked });
    await q.query(`INSERT INTO notifications (user_id, kind, title, body, target_route, dedupe_key) VALUES ($1, 'attempt_graded', $2, $3, $4, $5)
      ON CONFLICT (user_id, dedupe_key) DO NOTHING`,
      [p.userId, 'Result ready', `You scored ${p.score} (${p.correct} correct, ${p.wrong} wrong).`, `/attempts/${p.attemptId}`, `attempt:${p.attemptId}`]);
  }

  /** Practice: same streak, mastery and vault effects as an exam; less XP, no exam count, no difficulty stats, no notification. */
  async function applyPractice(q: Queryable, e: EventEnvelope) {
    const p = PracticeGraded.parse(e.payload);
    await applyActivity(q, { userId: p.userId, sourceId: p.sessionId, gradedAt: p.gradedAt, correct: p.correct, wrong: p.wrong,
      durationMs: p.durationMs, items: p.items, xp: Math.min(20, 2 * p.correct), reason: 'practice', ranked: false });
  }

  // ---------- the plan ----------
  const jsonOf = <T>(v: T | string): T => (typeof v === 'string' ? JSON.parse(v) : v);
  const mapOf = async (q: Queryable, code: string): Promise<ExamMap | null> => {
    const { rows: [m] } = await q.query<any>(`SELECT * FROM exam_maps WHERE blueprint_code = $1`, [code]);
    return m ? { blueprintCode: m.blueprint_code, name: m.name, institutionCode: m.institution_code, sections: jsonOf(m.sections), topics: jsonOf(m.topics) } : null;
  };
  const answersOf = async (q: Queryable, userId: string): Promise<FirstAnswer[]> => (await q.query<any>(`SELECT topic_id, is_right, difficulty, at FROM first_answers WHERE user_id = $1`, [userId]))
    .rows.map((r) => ({ topicId: r.topic_id, right: r.is_right, difficulty: r.difficulty, at: new Date(r.at) }));
  /** Keeps the first answer to every question, then puts the plan in its new order and remembers what this test moved. */
  async function learnFrom(q: Queryable, p: Activity, source: 'start_test' | 'practice' | 'attempt' | 'check') {
    const s = await cfg.get('learning.plan', q);
    // a question they had met before, or had help with, still counts for streak and practice, but says nothing here
    // blank after the last one they answered: never reached, so it says nothing. In a starting test or a check, 0 is "I don't know".
    const reached = source === 'attempt' || source === 'practice' ? p.items.reduce((n, i, at) => (i.chosen !== 0 ? at + 1 : n), 0) : p.items.length;
    const first = p.items.slice(0, reached).filter((i) => i.fresh !== false);
    if (first.length) await q.query(`INSERT INTO first_answers (user_id, question_id, topic_id, difficulty, is_right, source, at)
      SELECT $1, qid, tid, d, r, $6, $7 FROM unnest($2::uuid[], $3::int[], $4::text[], $5::boolean[]) AS x(qid, tid, d, r) ON CONFLICT DO NOTHING`,
      [p.userId, first.map((i) => i.questionId), first.map((i) => i.topicId), first.map((i) => i.difficulty ?? 'medium'), first.map((i) => isRight(i, s)), source, p.gradedAt]);
    const { rows: [plan] } = await q.query<any>(`SELECT blueprint_code, topic_order FROM plans WHERE user_id = $1 FOR UPDATE`, [p.userId]);
    const map = plan && await mapOf(q, plan.blueprint_code); if (!map) return;
    const next = buildPlan(map, await answersOf(q, p.userId), now(), s).milestones.map((m) => m.topicId); const before = plan.topic_order as number[];
    const moves: Record<string, Move> = {};
    for (const id of new Set(first.map((i) => i.topicId))) {
      const from = before.indexOf(id) + 1, to = next.indexOf(id) + 1; if (!from || !to || from === to) continue;
      const mine = first.filter((i) => i.topicId === id); moves[id] = { from, right: mine.filter((i) => isRight(i, s)).length, asked: mine.length };
    }
    await q.query(`UPDATE plans SET topic_order = $2, moves = $3, updated_at = $4 WHERE user_id = $1`, [p.userId, next, JSON.stringify(moves), now()]);
    if (source !== 'check') await moveMilestones(q, p.userId, plan.blueprint_code);
  }
  // ---------- milestones ----------
  const groupsOf = async (q: Queryable, code: string): Promise<Group[] | null> => { const { rows: [m] } = await q.query<any>(`SELECT milestones FROM milestone_maps WHERE blueprint_code = $1`, [code]); return m ? jsonOf<Group[]>(m.milestones) : null; };
  const date = (v: any) => (v ? new Date(v) : null);
  const savedOf = async (q: Queryable, userId: string, code: string) => new Map((await q.query<any>(`SELECT * FROM milestone_states WHERE user_id = $1 AND blueprint_code = $2`, [userId, code])).rows
    .map((r) => [r.milestone_id as string, { state: r.state, weakTopics: r.weak_topics, doneAt: date(r.done_at), rechecks: r.rechecks, recheckAt: date(r.recheck_at) } as Saved]));
  async function saveMilestone(q: Queryable, userId: string, code: string, id: string, was: Saved | undefined, s: Saved) {
    if (was && JSON.stringify(was) === JSON.stringify(s)) return; const at = now();
    await q.query(`INSERT INTO milestone_states VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (user_id, blueprint_code, milestone_id) DO UPDATE SET state = EXCLUDED.state, weak_topics = EXCLUDED.weak_topics, done_at = EXCLUDED.done_at,
      rechecks = EXCLUDED.rechecks, recheck_at = EXCLUDED.recheck_at, updated_at = EXCLUDED.updated_at`, [userId, code, id, s.state, s.weakTopics, s.doneAt, s.rechecks, s.recheckAt, at]);
    await emit(q, Topics.milestoneState, userId, MilestoneState.parse({ userId, blueprintCode: code, milestoneId: id, state: s.state, weakTopics: s.weakTopics, recheckAt: s.recheckAt?.toISOString() ?? null, at: at.toISOString() }));
    if (s.state === 'needs_review' && was?.state !== 'needs_review') await q.query(`INSERT INTO notifications (user_id, kind, title, body, target_route, dedupe_key) VALUES ($1, 'milestone_review', 'A milestone needs a review', 'A few questions will bring it back. Your progress stays.', '/plan', $2) ON CONFLICT DO NOTHING`, [userId, `milestone:${code}:${id}:${at.toISOString().slice(0, 10)}`]);
  }
  async function moveMilestones(q: Queryable, userId: string, code: string) {
    const groups = await groupsOf(q, code); if (!groups) return; const s = await cfg.get('learning.plan', q), c = await cfg.get('learning.checks', q); const answers = await answersOf(q, userId); const saved = await savedOf(q, userId, code);
    for (const g of groups) await saveMilestone(q, userId, code, g.id, saved.get(g.id), afterTest(saved.get(g.id) ?? null, g, answers, now(), targetOf(code, s), s, c));
  }
  async function applyCheck(q: Queryable, e: EventEnvelope) {
    const p = MilestoneCheckGraded.parse(e.payload);
    await applyActivity(q, { userId: p.userId, sourceId: p.checkId, gradedAt: p.gradedAt, correct: p.correct, wrong: p.wrong, durationMs: p.durationMs, items: p.items, xp: Math.min(30, 2 * p.correct), reason: 'practice', ranked: false }, 'check');
    const was = (await savedOf(q, p.userId, p.blueprintCode)).get(p.milestoneId);
    await saveMilestone(q, p.userId, p.blueprintCode, p.milestoneId, was, afterCheck(was ?? null, { mode: p.mode, passed: p.passed, weakTopics: p.weakTopics, at: new Date(p.gradedAt) }, await cfg.get('learning.checks', q)));
  }
  /** A finished starting test counts as practice, and it makes the learner's plan for that exam. */
  async function applyStartTest(q: Queryable, e: EventEnvelope) {
    const p = StartTestGraded.parse(e.payload); const at = now();
    const a: Activity = { userId: p.userId, sourceId: p.testId, gradedAt: p.gradedAt, correct: p.correct, wrong: p.wrong, durationMs: p.durationMs, items: p.items, xp: Math.min(20, 2 * p.correct), reason: 'practice', ranked: false };
    await q.query(`DELETE FROM plans WHERE user_id = $1`, [p.userId]);
    await applyActivity(q, a, 'start_test');
    const map = await mapOf(q, p.blueprintCode); if (!map) throw new Error(`no exam map for ${p.blueprintCode} yet`);       // the event is tried again
    const order = buildPlan(map, await answersOf(q, p.userId), at, await cfg.get('learning.plan', q)).milestones.map((m) => m.topicId);
    await q.query(`INSERT INTO plans (user_id, blueprint_code, test_id, topic_order, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5)`, [p.userId, p.blueprintCode, p.testId, order, at]);
    await moveMilestones(q, p.userId, p.blueprintCode);
  }

  /** The learner's daily goal in SQL ($1 = the learner), for writes inside a transaction. */
  const GOAL_MIN = `coalesce((SELECT daily_minutes FROM learner_goals WHERE user_id = $1), (SELECT (value #>> '{}')::smallint FROM settings WHERE key = 'learning.daily_goal_default_min'))`;

  async function applyActivity(q: Queryable, p: Activity, source: 'start_test' | 'practice' | 'attempt' | 'check' = p.reason) {
    const day = dhakaDay(new Date(p.gradedAt));
    const answered = p.correct + p.wrong; const xp = p.xp;

    // stats + streak (row lock serialises concurrent events for the same learner)
    await q.query(`INSERT INTO learner_stats (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [p.userId]);
    const { rows: [s] } = await q.query<any>(`SELECT current_streak, longest_streak, last_active_day, streak_freezes FROM learner_stats WHERE user_id = $1 FOR UPDATE`, [p.userId]);
    const last = s.last_active_day ? (s.last_active_day instanceof Date ? s.last_active_day.toISOString().slice(0, 10) : String(s.last_active_day)) : null;
    const st = nextStreak({ current: s.current_streak, last, freezes: s.streak_freezes }, day);
    const ins = xp > 0 ? await q.query(`INSERT INTO xp_ledger (user_id, amount, reason, source_id) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING id`,
      [p.userId, xp, p.reason, p.sourceId]) : { rows: [] };
    const awarded = ins.rows.length ? xp : 0;
    await q.query(
      `UPDATE learner_stats SET xp_total = xp_total + $2, current_streak = $3, longest_streak = greatest(longest_streak, $3),
         last_active_day = greatest(coalesce(last_active_day, $4::date), $4::date), streak_freezes = $5, attempts_graded = attempts_graded + $8,
         questions_answered = questions_answered + $6, questions_correct = questions_correct + $7, updated_at = now()
       WHERE user_id = $1`, [p.userId, awarded, st.current, day, st.freezes, answered, p.correct, p.reason === 'attempt' ? 1 : 0]);
    await q.query(
      `INSERT INTO daily_activity (user_id, day, questions, correct, seconds, xp, goal_min) VALUES ($1, $2, $3, $4, $5, $6, ${GOAL_MIN})
       ON CONFLICT (user_id, day) DO UPDATE SET questions = daily_activity.questions + EXCLUDED.questions,
         correct = daily_activity.correct + EXCLUDED.correct, seconds = daily_activity.seconds + EXCLUDED.seconds, xp = daily_activity.xp + EXCLUDED.xp,
         goal_min = least(daily_activity.goal_min, EXCLUDED.goal_min)`,
      [p.userId, day, answered, p.correct, Math.round(p.durationMs / 1000), awarded]);

    // topic mastery (EWMA of per-attempt accuracy per topic)
    const byTopic = new Map<number, { seen: number; correct: number }>();
    for (const i of p.items) if (i.chosen !== 0) { const t = byTopic.get(i.topicId) ?? { seen: 0, correct: 0 }; t.seen++; if (i.chosen === i.correctOption) t.correct++; byTopic.set(i.topicId, t); }
    if (byTopic.size) await q.query(
      `INSERT INTO topic_mastery (user_id, topic_id, seen, correct, ewma)
       SELECT $1, t, s, c, c::real / s FROM unnest($2::int[], $3::int[], $4::int[]) AS x(t, s, c)
       ON CONFLICT (user_id, topic_id) DO UPDATE SET seen = topic_mastery.seen + EXCLUDED.seen, correct = topic_mastery.correct + EXCLUDED.correct,
         ewma = topic_mastery.ewma * 0.7 + EXCLUDED.ewma * 0.3, updated_at = now()`,
      [p.userId, [...byTopic.keys()], [...byTopic.values()].map((v) => v.seen), [...byTopic.values()].map((v) => v.correct)]);

    // mistake vault: wrong/skipped enter (or re-open); correct answers resolve
    // a new question given for a mistake speaks for that mistake: right clears it, wrong keeps it open and adds no second entry
    const stood = p.items.filter((i) => i.standsFor && i.chosen !== i.correctOption).map((i) => i.standsFor!);
    const kept = new Set((stood.length ? (await q.query<any>(`UPDATE mistake_vault SET resolved_at = NULL, times = times + 1, last_at = now(), graded_at = $3
      WHERE user_id = $1 AND question_id = ANY($2::uuid[]) AND coalesce(graded_at, '-infinity') <= $3 RETURNING question_id`, [p.userId, stood, p.gradedAt])).rows : []).map((r) => r.question_id));
    const missed = p.items.filter((i) => i.chosen !== i.correctOption && !(i.standsFor && kept.has(i.standsFor)));
    // results apply in grading order: an older miss delivered late still counts, but never reopens a newer resolution
    if (missed.length) await q.query(
      `INSERT INTO mistake_vault (user_id, question_id, version, topic_id, kind, chosen, graded_at) SELECT $1, qid, v, tid, k, nullif(ch, 0), $6 FROM unnest($2::uuid[], $3::int[], $4::int[], $5::text[], $7::int[]) AS x(qid, v, tid, k, ch)
       ON CONFLICT (user_id, question_id) DO UPDATE SET times = mistake_vault.times + 1,
         version = CASE WHEN newer THEN EXCLUDED.version ELSE mistake_vault.version END,
         kind = CASE WHEN newer THEN EXCLUDED.kind ELSE mistake_vault.kind END,
         chosen = CASE WHEN newer THEN EXCLUDED.chosen ELSE mistake_vault.chosen END,
         last_at = CASE WHEN newer THEN now() ELSE mistake_vault.last_at END,
         resolved_at = CASE WHEN newer THEN NULL ELSE mistake_vault.resolved_at END,
         graded_at = greatest(mistake_vault.graded_at, EXCLUDED.graded_at)`.replaceAll('newer', `coalesce(mistake_vault.graded_at, '-infinity') <= EXCLUDED.graded_at`),
      [p.userId, missed.map((i) => i.questionId), missed.map((i) => i.version), missed.map((i) => i.topicId), missed.map((i) => (i.chosen === 0 ? 'skipped' : 'wrong')), p.gradedAt, missed.map((i) => i.chosen)]);
    const right = p.items.filter((i) => i.chosen === i.correctOption).flatMap((i) => (i.standsFor ? [i.questionId, i.standsFor] : [i.questionId]));
    if (right.length) {
      const { rows: closed } = await q.query<any>(`UPDATE mistake_vault SET resolved_at = coalesce(resolved_at, now()), graded_at = $3
        WHERE user_id = $1 AND question_id = ANY($2::uuid[]) AND coalesce(graded_at, '-infinity') <= $3 RETURNING question_id`, [p.userId, right, p.gradedAt]);
      if (closed.length) await emit(q, Topics.mistakesClosed, p.userId, MistakesClosed.parse({ userId: p.userId, questionIds: closed.map((r) => r.question_id), at: p.gradedAt }));
    }
    // a topic with several open wrong answers goes to the AI, which looks for the one cause behind them; not those of an exam that is still open
    const topicsWrong = [...new Set(missed.filter((i) => i.chosen !== 0).map((i) => i.topicId))];
    if (topicsWrong.length) {
      const { rows: open } = await q.query<any>(`SELECT question_id, version, topic_id, chosen FROM (SELECT v.*, row_number() OVER (PARTITION BY topic_id ORDER BY last_at DESC, question_id) n FROM mistake_vault v
        WHERE user_id = $1 AND topic_id = ANY($2::int[]) AND kind = 'wrong' AND chosen IS NOT NULL AND resolved_at IS NULL AND ${free('v.question_id', '$3')}) x WHERE n <= 5`, [p.userId, topicsWrong, now()]);
      for (const topicId of topicsWrong) {
        const mine = open.filter((r) => r.topic_id === topicId); if (mine.length < CAUSE_FROM) continue;
        await emit(q, Topics.mistakesGrouped, p.userId, MistakesGrouped.parse({ userId: p.userId, topicId, at: p.gradedAt, items: mine.map((r) => ({ questionId: r.question_id, version: r.version, chosen: r.chosen })) }));
      }
    }

    // review cards: a wrong answer makes (or lapses) a card; a right answer on a carded question counts as recalled.
    // Applied in grading order: a result graded before the card's last review changes nothing.
    const graded = new Date(p.gradedAt);
    const answered2 = p.items.filter((i) => i.chosen !== 0);
    if (answered2.length) {
      const { rows: cards } = await q.query<any>(`SELECT * FROM fsrs_cards WHERE user_id = $1 AND question_id = ANY($2::uuid[]) FOR UPDATE`,
        [p.userId, answered2.map((i) => i.questionId)]);
      const byQ = new Map(cards.map((c) => [c.question_id, c]));
      for (const i of answered2) {
        const wrong = i.chosen !== i.correctOption; const c = byQ.get(i.questionId);
        if (!c && !wrong) continue;                                 // answered right, never missed: no card
        if (c && new Date(c.last_review) >= graded) continue;
        const next: Card = c ? fsrsReview(cardOf(c), wrong ? 'forgot' : 'good', graded) : newCard('forgot', graded);
        await q.query(`INSERT INTO fsrs_cards (user_id, question_id, stability, difficulty, reps, lapses, last_review, due_at, version, source, created_at)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $7)
          ON CONFLICT (user_id, question_id) DO UPDATE SET stability = EXCLUDED.stability, difficulty = EXCLUDED.difficulty, reps = EXCLUDED.reps,
            lapses = EXCLUDED.lapses, last_review = EXCLUDED.last_review, due_at = EXCLUDED.due_at, version = EXCLUDED.version`,
          [p.userId, i.questionId, next.stability, next.difficulty, next.reps, next.lapses, next.lastReview, next.dueAt, i.version, p.reason]);
      }
    }

    // per-question statistics (ranked attempts only, so practice repeats do not skew difficulty)
    if (p.ranked) await q.query(
      `INSERT INTO question_stats (question_id, version, attempts, correct, skipped, total_ms, option_counts)
       SELECT qid, v, 1, (ch = co)::int, (ch = 0)::int, ms, (SELECT array_agg((g = ch)::int::bigint ORDER BY g) FROM generate_series(1, 6) g)
       FROM unnest($1::uuid[], $2::int[], $3::int[], $4::int[], $5::int[]) AS x(qid, ch, co, ms, v)
       ON CONFLICT (question_id, version) DO UPDATE SET attempts = question_stats.attempts + 1, correct = question_stats.correct + EXCLUDED.correct,
         skipped = question_stats.skipped + EXCLUDED.skipped, total_ms = question_stats.total_ms + EXCLUDED.total_ms,
         option_counts = (SELECT array_agg(a + b ORDER BY i) FROM unnest(question_stats.option_counts, EXCLUDED.option_counts) WITH ORDINALITY t(a, b, i))`,
      [p.items.map((i) => i.questionId), p.items.map((i) => i.chosen), p.items.map((i) => i.correctOption), p.items.map((i) => i.ms), p.items.map((i) => i.version)]);

    if (awarded) await addLeagueXp(q, p.userId, day, awarded);
    await learnFrom(q, p, source);
  }

  async function addLeagueXp(q: Queryable, userId: string, day: string, xp: number) {
    const week = weekStart(day);
    // a week is final once it has ended: a late award keeps its lifetime and daily XP but never changes that league
    if (week < weekStart(dhakaDay(now()))) return;
    const { rows: [m] } = await q.query<any>(`SELECT league_id FROM league_memberships WHERE user_id = $1 AND week_start = $2`, [userId, week]);
    let leagueId = m?.league_id;
    if (!leagueId) {
      const { rows: [prev] } = await q.query<any>(`SELECT l.tier, r.movement FROM league_results r JOIN leagues l ON l.id = r.league_id
        WHERE r.user_id = $1 ORDER BY l.week_start DESC LIMIT 1`, [userId]);
      const tier = !prev ? 1 : Math.min(7, Math.max(1, prev.tier + (prev.movement === 'promoted' ? 1 : prev.movement === 'demoted' ? -1 : 0)));
      await q.query(`SELECT pg_advisory_xact_lock(hashtext('league:' || $1::text || ':' || $2::text))`, [tier, week]);
      const { rows: [open] } = await q.query<any>(`SELECT l.id FROM leagues l WHERE l.tier = $1 AND l.week_start = $2 AND l.closed_at IS NULL
        AND (SELECT count(*) FROM league_memberships m WHERE m.league_id = l.id) < $3 ORDER BY l.cohort LIMIT 1`, [tier, week, LEAGUE_SIZE]);
      leagueId = open?.id ?? (await q.query<any>(`INSERT INTO leagues (tier, week_start, cohort)
        VALUES ($1, $2, (SELECT coalesce(max(cohort), 0) + 1 FROM leagues WHERE tier = $1 AND week_start = $2)) RETURNING id`, [tier, week])).rows[0].id;
      await q.query(`INSERT INTO league_memberships (league_id, user_id, week_start) VALUES ($1, $2, $3)`, [leagueId, userId, week]);
    }
    await q.query(`UPDATE league_memberships SET weekly_xp = weekly_xp + $3 WHERE league_id = $1 AND user_id = $2`, [leagueId, userId, xp]);
  }

  /** Weekly close (Sunday 00:00 Asia/Dhaka): top 20% promoted, bottom 10% demoted. Idempotent per league. */
  async function closeWeek(week: string) {
    return db.tx(async (q) => {
      await q.query(`SELECT pg_advisory_xact_lock(hashtext('league-close'))`);
      const { rows: leagues } = await q.query<any>(`SELECT id, tier FROM leagues WHERE week_start = $1 AND closed_at IS NULL`, [week]);
      for (const l of leagues) {
        const { rows: ms } = await q.query<any>(`SELECT user_id FROM league_memberships WHERE league_id = $1 ORDER BY weekly_xp DESC, user_id`, [l.id]);
        const up = Math.floor(ms.length * 0.2), down = Math.floor(ms.length * 0.1);
        for (const [i, m] of ms.entries()) {
          const movement = i < up && l.tier < 7 ? 'promoted' : i >= ms.length - down && l.tier > 1 ? 'demoted' : 'stayed';
          await q.query(`INSERT INTO league_results VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [l.id, m.user_id, i + 1, movement]);
        }
        await q.query(`UPDATE leagues SET closed_at = now() WHERE id = $1`, [l.id]);
      }
      return leagues.length;
    });
  }

  /** Close every week before the current one that still has open leagues (catch-up after downtime). Idempotent. */
  async function closeOverdue() {
    const { rows } = await db.query<{ w: string }>(`SELECT DISTINCT week_start::text w FROM leagues WHERE closed_at IS NULL AND week_start < $1 ORDER BY 1`,
      [weekStart(dhakaDay(now()))]);
    let n = 0; for (const r of rows) n += await closeWeek(r.w);
    return n;
  }

  /** Wrong answers in one topic before the AI looks for a cause. */
  const CAUSE_FROM = 3;

  async function onEvent(e: EventEnvelope) {
    await consumeOnce(db, e, async (env, q) => {
      if (env.topic === CONFIG_TOPIC) return cfg.apply(q, env.payload);
      const uid = (env.payload as any)?.userId;
      if (env.topic !== Topics.userDeleted && uid &&
          (await q.query(`SELECT 1 FROM deleted_users WHERE user_id = $1`, [uid])).rows.length) return;   // tombstoned
      if (env.topic === Topics.consentChanged) {
        const c = ConsentChanged.parse(env.payload);
        if (c.purpose !== 'analytics') return;
        // ordered by ledger position, not time: a withdrawal whose transaction started first can still commit last
        const { rows } = await q.query(`INSERT INTO consent_state (user_id, policy_version, analytics, at, revision) VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (user_id) DO UPDATE SET policy_version = EXCLUDED.policy_version, analytics = EXCLUDED.analytics, at = EXCLUDED.at,
            revision = EXCLUDED.revision WHERE consent_state.revision < EXCLUDED.revision RETURNING 1`,
          [c.userId, c.policyVersion, c.granted, c.at, c.revision]);
        if (!rows.length) return;                                                    // older change arriving late
        if (!c.granted) for (const t of ['learner_events', 'learner_behavior_events']) await q.query(`DELETE FROM ${t} WHERE user_id = $1`, [c.userId]);
        else await q.query(`INSERT INTO learner_events (user_id, name, props) VALUES ($1, 'analytics_consent_granted', $2)`, [c.userId, JSON.stringify({ policyVersion: c.policyVersion })]);
        return;
      }
      if (env.topic === Topics.attemptGraded) {
        // a paper drawn for one learner is locked for everyone until that exam closes
        const a = AttemptGraded.parse(env.payload);
        await q.query(`INSERT INTO question_locks (question_id, exam_id, until) SELECT x, e.exam_id, e.closes_at FROM unnest($2::uuid[]) x, exam_ends e
          WHERE e.exam_id = $1 AND e.closes_at > $3 ON CONFLICT DO NOTHING`, [a.examId, a.items.map((i) => i.questionId), now()]);
        return applyGraded(q, env);
      }
      if (env.topic === Topics.examPublished) {
        const p = ExamPublished.parse(env.payload); const ids = p.items.map((i) => i.questionId);
        const { rows: newer } = await q.query(`INSERT INTO exam_ends VALUES ($1, $2, $3) ON CONFLICT (exam_id) DO UPDATE SET version = EXCLUDED.version, closes_at = EXCLUDED.closes_at
          WHERE exam_ends.version <= EXCLUDED.version RETURNING 1`, [p.examId, p.version, p.closesAt]);
        if (!newer.length) return;
        if (ids.length) await q.query(`DELETE FROM question_locks WHERE exam_id = $1 AND NOT (question_id = ANY($2::uuid[]))`, [p.examId, ids]);
        await q.query(`UPDATE question_locks SET until = $2 WHERE exam_id = $1`, [p.examId, p.closesAt]);
        await q.query(`INSERT INTO question_locks (question_id, exam_id, until) SELECT x, $1, $3 FROM unnest($2::uuid[]) x ON CONFLICT DO NOTHING`, [p.examId, ids, p.closesAt]);
        await q.query(`DELETE FROM exam_ends WHERE closes_at < $1`, [now()]);                      // closed: its locks go with it
        return;
      }
      if (env.topic === Topics.examCancelled) {
        await q.query(`DELETE FROM exam_ends WHERE exam_id = $1`, [ExamCancelled.parse(env.payload).examId]);
        return;
      }
      if (env.topic === Topics.practiceGraded) return applyPractice(q, env);
      if (env.topic === Topics.startTestGraded) return applyStartTest(q, env);
      if (env.topic === Topics.milestoneCheckGraded) return applyCheck(q, env);
      if (env.topic === Topics.milestoneMapApproved) { const m = MilestoneMapApproved.parse(env.payload);
        await q.query(`INSERT INTO milestone_maps VALUES ($1, $2, $3) ON CONFLICT (blueprint_code) DO UPDATE SET version = EXCLUDED.version, milestones = EXCLUDED.milestones WHERE milestone_maps.version < EXCLUDED.version`, [m.blueprintCode, m.version, JSON.stringify(m.milestones)]); return; }
      if (env.topic === Topics.examMapChanged) {
        const m = ExamMapChanged.parse(env.payload);
        await q.query(`INSERT INTO exam_maps (blueprint_code, revision, name, institution_code, sections, topics, is_active) VALUES ($1, $2, $3, $4, $5, $6, $7)
          ON CONFLICT (blueprint_code) DO UPDATE SET revision = EXCLUDED.revision, name = EXCLUDED.name, institution_code = EXCLUDED.institution_code, sections = EXCLUDED.sections,
            topics = EXCLUDED.topics, is_active = EXCLUDED.is_active WHERE exam_maps.revision < EXCLUDED.revision`,
          [m.blueprintCode, m.revision, m.name, m.institutionCode, JSON.stringify(m.sections), JSON.stringify(m.topics), m.isActive]);
        return;
      }
      if (env.topic === BattleTopics.battleFinished) {
        // battle events carry several learners; tombstoned ones are skipped individually
        const p = BattleFinished.parse(env.payload); const d = dhakaDay(new Date(p.finishedAt));
        for (const pl of p.players) {
          if ((await q.query(`SELECT 1 FROM deleted_users WHERE user_id = $1`, [pl.userId])).rows.length) continue;
          const xp = (pl.placement === 1 ? 30 : 10) + pl.correct;
          const ins = await q.query(`INSERT INTO xp_ledger (user_id, amount, reason, source_id) VALUES ($1, $2, 'battle', $3) ON CONFLICT DO NOTHING RETURNING id`, [pl.userId, xp, p.matchId]);
          if (!ins.rows.length) continue;
          await q.query(`INSERT INTO learner_stats (user_id, xp_total) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET xp_total = learner_stats.xp_total + $2, updated_at = now()`, [pl.userId, xp]);
          // battle adds XP only: questions/correct count exam and practice answers, so the two counters always agree
          await q.query(`INSERT INTO daily_activity (user_id, day, xp) VALUES ($1, $2, $3)
            ON CONFLICT (user_id, day) DO UPDATE SET xp = daily_activity.xp + $3`, [pl.userId, d, xp]);
          await addLeagueXp(q, pl.userId, d, xp);
        }
        return;
      }
      if (env.topic === Topics.userRegistered) {
        const p = UserRegistered.parse(env.payload);
        await q.query(`INSERT INTO learner_stats (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [p.userId]);
        await q.query(`INSERT INTO notifications (user_id, kind, title, body, dedupe_key) VALUES ($1, 'welcome', $2, $3, 'welcome') ON CONFLICT DO NOTHING`,
          [p.userId, `Welcome, ${p.displayName}`, 'Your first daily live exam is waiting.']);
      }
      if (env.topic === Topics.userDeleted) {
        const { userId } = UserDeleted.parse(env.payload);
        await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('progress-user:' || $1, 0))`, [userId]);   // see PUT /me/goal
        await q.query(`INSERT INTO deleted_users (user_id) VALUES ($1) ON CONFLICT DO NOTHING`, [userId]);
        for (const t of ['learner_stats', 'learner_goals', 'daily_activity', 'xp_ledger', 'league_memberships', 'league_results', 'topic_mastery', 'fsrs_cards',
                         'mistake_vault', 'device_tokens', 'notification_events', 'notifications', 'learner_events', 'learner_behavior_events', 'consent_state', 'notification_settings', 'first_answers', 'plans', 'milestone_states', 'panda_things', 'panda_looks'])
          await q.query(`DELETE FROM ${t} WHERE user_id = $1`, [userId]);
      }
    });
  }
  deps.bus.subscribe('progress', [Topics.attemptGraded, Topics.practiceGraded, Topics.startTestGraded, Topics.examMapChanged, Topics.milestoneMapApproved, Topics.milestoneCheckGraded, BattleTopics.battleFinished, Topics.userRegistered, Topics.userDeleted,
    Topics.consentChanged, Topics.examPublished, Topics.examCancelled, CONFIG_TOPIC], onEvent);

  // ---------- learner API ----------
  app.get('/api/v2/me/progress', async (req) => {
    const me = user(req);
    const { rows: [s] } = await db.query<any>(`SELECT * FROM learner_stats WHERE user_id = $1`, [me.userId]);
    const today = dhakaDay(new Date());
    const { rows: week } = await db.query<any>(`SELECT day, questions, correct, xp FROM daily_activity WHERE user_id = $1 AND day > $2::date - 7 ORDER BY day`, [me.userId, today]);
    const { rows: topics } = await db.query<any>(`SELECT topic_id, seen, correct, ewma FROM topic_mastery WHERE user_id = $1 ORDER BY ewma LIMIT 10`, [me.userId]);
    const active = week.length;
    return { xp: Number(s?.xp_total ?? 0), streak: { current: s?.current_streak ?? 0, longest: s?.longest_streak ?? 0, freezes: s?.streak_freezes ?? 0,
        lastActiveDay: s?.last_active_day ?? null, consistency: active / 7 >= 0.8 ? 'high' : active / 7 >= 0.5 ? 'moderate' : 'developing' },
      totals: { attempts: s?.attempts_graded ?? 0, answered: Number(s?.questions_answered ?? 0), correct: Number(s?.questions_correct ?? 0) },
      last7Days: week, weakestTopics: topics };
  });

  /** The learner's study days of the past year, newest first (the streak calendar). */
  app.get('/api/v2/me/progress/days', async (req) => {
    const me = user(req);
    const { rows } = await db.query(`SELECT to_char(day, 'YYYY-MM-DD') AS day, questions, correct, xp FROM daily_activity
      WHERE user_id = $1 AND day > $2::date - 366 ORDER BY daily_activity.day DESC`, [me.userId, dhakaDay(now())]);
    return { days: rows };
  });

  // A skipped question says less than a wrong one (time may have run out), so it counts half: 2 wrong, 4 skipped or a mix.
  const TALLY = `count(*) FILTER (WHERE v.kind = 'wrong')::int wrong, count(*) FILTER (WHERE v.kind = 'skipped')::int skipped`;
  const ENOUGH = `count(*) FILTER (WHERE v.kind = 'wrong') * 2 + count(*) FILTER (WHERE v.kind = 'skipped') >= 4`;
  const troubleIn = (wrong: number, skipped: number, names: string) => {
    const n = (k: number, one: string) => `${k} ${one}${k === 1 ? '' : 's'}`;
    return wrong && skipped ? `You have ${n(wrong, 'mistake')} and ${n(skipped, 'skipped question')} in ${names}.`
      : wrong ? `You have ${n(wrong, 'mistake')} in ${names}.` : `You skipped ${n(skipped, 'question')} in ${names}.`;
  };

  /** "Learn this first", by topic: from each topic with enough open wrong or skipped answers, walk down the must-know links. An earlier topic
   *  the learner has also been weak in is the likely cause, so it wins, the most basic one first; otherwise the topic directly
   *  before. The walk stops at topics the learner already knows. */
  async function learnTopicFirst(userId: string, t: Date) {
    const { rows } = await db.query<any>(`WITH RECURSIVE mastery AS (
        SELECT c.topic, m.seen, m.correct::numeric / m.seen share FROM topic_mastery m JOIN topic_chapters c ON c.topic_id = m.topic_id
        WHERE m.user_id = $1 AND m.seen > 0),
      known AS (SELECT topic FROM mastery WHERE seen >= 5 AND share >= 0.7),
      weak AS (
        SELECT c.topic, c.topic_name, ${TALLY} FROM mistake_vault v JOIN topic_chapters c ON c.topic_id = v.topic_id
        WHERE v.user_id = $1 AND v.resolved_at IS NULL AND ${free('v.question_id', '$2')}
        GROUP BY 1, 2 HAVING ${ENOUGH}),
      walk (origin, origin_name, wrong, skipped, topic, depth) AS (
        SELECT w.topic, w.topic_name, w.wrong, w.skipped, l.first_topic, 1 FROM weak w JOIN topic_links l ON l.topic = w.topic AND l.strength = 'must'
        WHERE l.first_topic NOT IN (SELECT topic FROM known)
        UNION
        SELECT k.origin, k.origin_name, k.wrong, k.skipped, l.first_topic, k.depth + 1 FROM walk k JOIN topic_links l ON l.topic = k.topic AND l.strength = 'must'
        WHERE k.depth < 5 AND l.first_topic NOT IN (SELECT topic FROM known)),
      near AS (SELECT origin, origin_name, wrong, skipped, topic, min(depth) depth FROM walk GROUP BY 1, 2, 3, 4, 5)
      SELECT c.topic_id, c.subject, c.topic_name, sum(n.wrong)::int wrong, sum(n.skipped)::int skipped, array_agg(n.origin_name ORDER BY n.wrong * 2 + n.skipped DESC, n.origin_name) builds,
        CASE WHEN m.seen >= 3 AND m.share < 0.6 THEN round(m.share * 100)::int END was
      FROM near n JOIN topic_chapters c ON c.topic = n.topic LEFT JOIN mastery m ON m.topic = n.topic
      WHERE c.questions > 0 AND (n.depth = 1 OR (m.seen >= 3 AND m.share < 0.6))
      GROUP BY c.topic_id, c.subject, c.topic_name, m.seen, m.share
      ORDER BY (m.seen >= 3 AND m.share < 0.6) IS TRUE DESC, sum(n.wrong * 2 + n.skipped) DESC, max(n.depth) DESC, c.topic_id LIMIT 2`, [userId, t]);
    return rows.map((r) => {
      const names = r.builds.slice(0, 2).join(' and '); const many = r.builds.length > 1;
      return { topicId: r.topic_id as number, subjectCode: r.subject as string,
        reason: `${troubleIn(r.wrong, r.skipped, names)} ${many ? 'They build' : 'It builds'} on ${r.topic_name}${r.was === null ? '' : `, where you got ${r.was}% right`}, so start here.` };
    });
  }

  /** The same by chapter, for mistakes spread too thin over topics. "Learn this first": chapters under the ones this learner keeps getting wrong. Only must-know links, only where the learner
   *  has not already shown they know the earlier chapter, and only topics that have questions to practise. */
  async function learnFirst(userId: string, t: Date) {
    const { rows } = await db.query<any>(`WITH weak AS (
        SELECT c.subject, c.paper, c.chapter, min(c.chapter_name) chapter_name, ${TALLY}
        FROM mistake_vault v JOIN topic_chapters c ON c.topic_id = v.topic_id
        WHERE v.user_id = $1 AND v.resolved_at IS NULL AND ${free('v.question_id', '$2')}
        GROUP BY 1, 2, 3 HAVING ${ENOUGH}),
      firsts AS (
        SELECT l.first_subject, l.first_paper, l.first_chapter, sum(w.wrong)::int wrong, sum(w.skipped)::int skipped,
          array_agg(w.chapter_name ORDER BY w.wrong * 2 + w.skipped DESC, w.chapter_name) builds
        FROM weak w JOIN chapter_links l ON (l.subject, l.paper, l.chapter) = (w.subject, w.paper, w.chapter)
        WHERE l.strength = 'must' GROUP BY 1, 2, 3)
      SELECT f.wrong, f.skipped, f.builds, c.topic_id, c.subject, c.chapter_name FROM firsts f
      CROSS JOIN LATERAL (SELECT c.topic_id, c.subject, c.chapter_name FROM topic_chapters c
        LEFT JOIN topic_mastery m ON m.user_id = $1 AND m.topic_id = c.topic_id
        WHERE (c.subject, c.paper, c.chapter) = (f.first_subject, f.first_paper, f.first_chapter) AND c.questions > 0
        ORDER BY m.ewma NULLS LAST, c.sort_order, c.topic_id LIMIT 1) c
      WHERE NOT EXISTS (SELECT 1 FROM topic_chapters k JOIN topic_mastery m ON m.user_id = $1 AND m.topic_id = k.topic_id
        WHERE (k.subject, k.paper, k.chapter) = (f.first_subject, f.first_paper, f.first_chapter)
        HAVING sum(m.seen) >= 5 AND sum(m.correct)::numeric / sum(m.seen) >= 0.7)
      ORDER BY f.wrong * 2 + f.skipped DESC, c.topic_id LIMIT 2`, [userId, t]);
    const plain = (name: string) => name.replace(/^Ch \d+: /, '');
    return rows.map((r) => {
      const builds = r.builds.slice(0, 2).map(plain);
      return { topicId: r.topic_id as number, subjectCode: r.subject as string,
        reason: `${troubleIn(r.wrong, r.skipped, builds.join(' and '))} ${builds.length > 1 ? 'They build' : 'It builds'} on ${plain(r.chapter_name)}, so start here.` };
    });
  }

  /** Learner insights alias used by the History "Where you stand" screen. */
  app.get('/api/v2/me/insights', async (req) => {
    const me = user(req);
    const { rows: [s] } = await db.query<any>(`SELECT * FROM learner_stats WHERE user_id = $1`, [me.userId]);
    const today = dhakaDay(new Date());
    const { rows: week } = await db.query<any>(
      `SELECT day, questions, correct, xp FROM daily_activity WHERE user_id = $1 AND day > $2::date - 7 ORDER BY day`,
      [me.userId, today],
    );
    const { rows: topics } = await db.query<any>(
      `SELECT topic_id, seen, correct, ewma FROM topic_mastery WHERE user_id = $1 ORDER BY ewma ASC LIMIT 10`,
      [me.userId],
    );
    const { rows: strongest } = await db.query<any>(
      `SELECT topic_id, seen, correct, ewma FROM topic_mastery WHERE user_id = $1 ORDER BY ewma DESC LIMIT 5`,
      [me.userId],
    );
    const byTopic = await learnTopicFirst(me.userId, now()); const first = byTopic.length ? byTopic : await learnFirst(me.userId, now());
    const drill = (topicId: number, reason: string, subjectCode: string | null = null) =>
      ({ kind: 'practice_topic', reason, topicId, subjectCode, practice: { mode: 'topic', topicId, size: 10 } });
    const recommendations = [
      ...first.map((f) => drill(f.topicId, f.reason, f.subjectCode)),
      ...topics.filter((x) => !first.some((f) => f.topicId === x.topic_id)).slice(0, 3)
        .map((x) => drill(x.topic_id, `You are at ${Math.round(x.ewma * 100)}% here after ${x.seen} question${x.seen === 1 ? '' : 's'}.`)),
    ];
    const answered = Number(s?.questions_answered ?? 0);
    const correct = Number(s?.questions_correct ?? 0);
    const accuracyPct = answered > 0 ? Math.round((correct / answered) * 100) : 0;
    const activeDays = week.length;
    const readinessScore = Math.min(100, Math.round(accuracyPct * 0.7 + (activeDays / 7) * 30));
    return {
      xp: Number(s?.xp_total ?? 0),
      readinessScore,
      accuracyPct,
      streak: {
        current: s?.current_streak ?? 0,
        longest: s?.longest_streak ?? 0,
        freezes: s?.streak_freezes ?? 0,
        lastActiveDay: s?.last_active_day ?? null,
        consistency: activeDays / 7 >= 0.8 ? 'high' : activeDays / 7 >= 0.5 ? 'moderate' : 'developing',
      },
      totals: { attempts: s?.attempts_graded ?? 0, answered, correct },
      last7Days: week,
      weakestTopics: topics,
      strongestTopics: strongest,
      recommendations,
    };
  });

  // ---------- daily goal, reminder and the Today screen ----------
  const Goal = z.object({ dailyMinutes: z.number().int().min(5).max(180),
    reminderAt: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).nullable() });           // HH:MM, Asia/Dhaka
  const goalOf = async (q: Queryable, userId: string) => {
    const { rows: [g] } = await q.query<any>(`SELECT daily_minutes, to_char(reminder_at, 'HH24:MI') reminder_at FROM learner_goals WHERE user_id = $1`, [userId]);
    return { dailyMinutes: g?.daily_minutes ?? await cfg.get('learning.daily_goal_default_min'), reminderAt: g?.reminder_at ?? null, isSet: !!g };
  };

  app.get('/api/v2/me/goal', async (req) => ({ goal: await goalOf(db, user(req).userId) }));

  app.put('/api/v2/me/goal', async (req) => {
    const me = user(req); const b = Goal.parse(req.body);
    await db.tx(async (q) => {
      // the deletion handler takes the same lock: a goal saved during deletion can't outlive it
      await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('progress-user:' || $1, 0))`, [me.userId]);
      const { rows: [gone] } = await q.query(`SELECT 1 FROM deleted_users WHERE user_id = $1`, [me.userId]);
      if (gone) throw new AppError(410, 'account_deleted', 'this account was deleted');
      await q.query(`INSERT INTO learner_goals (user_id, daily_minutes, reminder_at, updated_at) VALUES ($1, $2, $3::time, $4)
        ON CONFLICT (user_id) DO UPDATE SET daily_minutes = EXCLUDED.daily_minutes, reminder_at = EXCLUDED.reminder_at, updated_at = EXCLUDED.updated_at`,
        [me.userId, b.dailyMinutes, b.reminderAt, now()]);
      await q.query(`UPDATE daily_activity SET goal_min = least(goal_min, $3::smallint) WHERE user_id = $1 AND day = $2`, [me.userId, dhakaDay(now()), b.dailyMinutes]);
    });
    return { goal: await goalOf(db, me.userId) };
  });

  pandaRoutes(app, { db, now, dhakaDay, dailyMinutes: async (userId) => (await goalOf(db, userId)).dailyMinutes });

  // ---------- notification switches (kept with the account, so they follow the learner to a new phone) ----------
  const SWITCHES = { practiceReminders: 'practice_reminders', streakAlerts: 'streak_alerts', circularAlerts: 'circular_alerts',
    examScheduleAlerts: 'exam_schedule_alerts', contentUpdates: 'content_updates', weeklySummary: 'weekly_summary' } as const;
  type Switch = keyof typeof SWITCHES; const switchNames = Object.keys(SWITCHES) as Switch[];
  const SwitchesIn = z.object(Object.fromEntries(switchNames.map((k) => [k, z.boolean().optional()])) as Record<Switch, z.ZodOptional<z.ZodBoolean>>)
    .strict().refine((b) => Object.keys(b).length > 0, 'give at least one switch');
  async function switchesOf(q: Queryable, userId: string) {
    const { rows: [r] } = await q.query<any>(`SELECT * FROM notification_settings WHERE user_id = $1`, [userId]);
    return { ...Object.fromEntries(switchNames.map((k) => [k, r?.[SWITCHES[k]] ?? true])), isSet: !!r };
  }
  app.get('/api/v2/me/notification-settings', async (req) => ({ settings: await switchesOf(db, user(req).userId) }));

  /** Only the switches in the body change; the others keep their value. */
  app.put('/api/v2/me/notification-settings', async (req) => {
    const me = user(req); const b = SwitchesIn.parse(req.body);
    return db.tx(async (q) => {
      await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('progress-user:' || $1, 0))`, [me.userId]);   // see PUT /me/goal
      const { rows: [gone] } = await q.query(`SELECT 1 FROM deleted_users WHERE user_id = $1`, [me.userId]);
      if (gone) throw new AppError(410, 'account_deleted', 'this account was deleted');
      const next = { ...await switchesOf(q, me.userId), ...b } as Record<Switch, boolean>;
      await q.query(`INSERT INTO notification_settings (user_id, ${switchNames.map((k) => SWITCHES[k]).join(', ')}, updated_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (user_id) DO UPDATE SET
          ${switchNames.map((k) => `${SWITCHES[k]} = EXCLUDED.${SWITCHES[k]}`).join(', ')}, updated_at = EXCLUDED.updated_at`,
        [me.userId, ...switchNames.map((k) => next[k]), now()]);
      return { settings: await switchesOf(q, me.userId) };
    });
  });

  async function stagesOf(userId: string, code: string, places: ReturnType<typeof buildPlan>['milestones'], target: number) {
    const groups = await groupsOf(db, code); if (!groups) return null; const saved = await savedOf(db, userId, code); const t = now(); const answers = await answersOf(db, userId); const s = await cfg.get('learning.plan'), c = await cfg.get('learning.checks');
    return inOrder(groups.map((g) => ({ ...g, saved: saved.get(g.id) ?? afterTest(null, g, answers, t, target, s, c) })), places, target, t).map(({ saved: v, ...g }, i) => { const mine = places.filter((p) => g.topicIds.includes(p.topicId)); const due = v.state === 'done' && !!v.recheckAt && v.recheckAt <= t;
      return { place: i + 1, id: g.id, title: g.title, state: v.state, doneAt: v.doneAt, recheckDue: due, marksShare: Math.round(mine.reduce((n, p) => n + p.marksShare, 0) * 100) / 100, topics: mine.map((p) => ({ topicId: p.topicId, share: p.share, asked: p.asked, right: p.right, open: v.weakTopics.includes(p.topicId) })),
        /** which check this milestone is at: null when there is nothing to check */
        check: v.state === 'ready' ? 'check' : v.state === 'needs_review' ? 'recovery' : due ? 'recheck' : v.state === 'building' ? 'test_out' : null }; });
  }

  /** Assessment hides the questions of an exam that is still open, so they are neither offered nor counted here.
   *  `id`: the question's column, `at`: the parameter with the time. */
  const free = (id: string, at: string) => `NOT EXISTS (SELECT 1 FROM question_locks l WHERE l.question_id = ${id} AND l.until > ${at})`;
  /** How many of a learner's open mistakes wait for an exam to close, and when the first ones open. */
  const lockedOf = async (userId: string, t: Date) => {
    const { rows: [r] } = await db.query<any>(`SELECT count(DISTINCT v.question_id)::int n, min(l.until) until FROM mistake_vault v JOIN question_locks l ON l.question_id = v.question_id AND l.until > $2
      WHERE v.user_id = $1 AND v.resolved_at IS NULL`, [userId, t]);
    return { questions: r.n as number, until: r.until as Date | null };
  };

  /** The learner's plan: what to work on, most to win first, each with one line that says why. `plan` is null until a starting test
   *  is done. Names of topics and subjects come from GET /api/v2/curriculum/tree. */
  app.get('/api/v2/me/plan', async (req, reply) => {
    const me = user(req); const s = await cfg.get('learning.plan'); reply.header('cache-control', 'no-store');
    const { rows: [p] } = await db.query<any>(`SELECT * FROM plans WHERE user_id = $1`, [me.userId]);
    const map = p && await mapOf(db, p.blueprint_code); if (!map) return { plan: null };
    const { target, subjects, milestones } = buildPlan(map, await answersOf(db, me.userId), now(), s); const moves = jsonOf<Record<string, Move>>(p.moves);
    return { plan: { blueprintCode: map.blueprintCode, name: map.name, institutionCode: map.institutionCode, testId: p.test_id, target, subjects,
      milestones: milestones.slice(0, s.milestones).map(({ subjectShare, ...m }, i) => ({ place: i + 1, ...m, movedFrom: moves[m.topicId]?.from ?? null, reason: reasonFor({ subjectShare, ...m }, i + 1, target, s, moves[m.topicId]) })),
      /** the milestones staff approved for this exam, with this learner's state; null until there is a map */
      stages: await stagesOf(me.userId, map.blueprintCode, milestones, target),
      later: Math.max(0, milestones.length - s.milestones), createdAt: p.created_at, updatedAt: p.updated_at } };
  });

  /** For staff only, before learners see any of it: what a learner has proven per topic, beside today's running average. Each look is
   *  in the audit log. */
  app.get('/api/v2/management/evidence/:userId', async (req) => {
    const staff = requirePermission(req, ['learners', 'stats'], 'content_lead', 'admin', 'analyst'); const { userId } = z.object({ userId: z.string().uuid() }).parse(req.params);
    const s = await cfg.get('learning.plan'); const at = now(); const answers = await answersOf(db, userId);
    const { rows: [plan] } = await db.query<any>(`SELECT blueprint_code FROM plans WHERE user_id = $1`, [userId]); const target = plan ? targetOf(plan.blueprint_code, s) : s.target;
    const { rows: old } = await db.query<any>(`SELECT topic_id, seen, correct, ewma FROM topic_mastery WHERE user_id = $1`, [userId]);
    await db.tx((q) => audit(q, 'progress', staff.userId, 'learner.evidence_view', 'user', userId));
    const topics = [...new Set([...answers.map((a) => a.topicId), ...old.map((o) => o.topic_id as number)])].sort((a, b) => a - b).map((topicId) => {
      const e = evidence(answers.filter((a) => a.topicId === topicId), at, target, s); const o = old.find((x) => x.topic_id === topicId);
      return { topicId, ...e, share: Math.round(e.share * 100) / 100, today: o ? { seen: o.seen, correct: o.correct, average: Math.round(o.ewma * 100) / 100 } : null };
    });
    return { userId, exam: plan?.blueprint_code ?? null, target, confidence: s.confidence, provenTopics: topics.filter((t) => t.proven).length, topics };
  });

  /** Everything the Today screen needs in one call: the goal so far, streak, reviews due, and one next step. */
  app.get('/api/v2/me/today', async (req) => {
    const me = user(req); const t = now(); const day = dhakaDay(t);
    const [goal, act, stats, due, vault, weak, locked] = await Promise.all([
      goalOf(db, me.userId),
      db.query<any>(`SELECT seconds, questions FROM daily_activity WHERE user_id = $1 AND day = $2`, [me.userId, day]),
      db.query<any>(`SELECT current_streak, last_active_day::text last_active_day FROM learner_stats WHERE user_id = $1`, [me.userId]),
      db.query<any>(`SELECT count(*)::int n FROM fsrs_cards c WHERE user_id = $1 AND due_at <= $2 AND ${free('c.question_id', '$2')}`, [me.userId, t]),
      db.query<any>(`SELECT topic_id, count(*)::int n FROM mistake_vault v WHERE user_id = $1 AND resolved_at IS NULL AND ${free('v.question_id', '$2')} GROUP BY topic_id ORDER BY n DESC, topic_id LIMIT 1`, [me.userId, t]),
      db.query<any>(`SELECT topic_id FROM topic_mastery WHERE user_id = $1 AND seen >= 3 ORDER BY ewma, topic_id LIMIT 1`, [me.userId]),
      lockedOf(me.userId, t),
    ]);
    const doneMinutes = Math.floor(Number(act.rows[0]?.seconds ?? 0) / 60);
    const s = stats.rows[0];
    // a streak only counts as alive if the learner was active today or yesterday
    const alive = s?.last_active_day && (s.last_active_day === day || daysBetween(s.last_active_day, day) === 1);
    const v = vault.rows[0];
    const { rows: [plan] } = await db.query<any>(`SELECT topic_order[1] topic_id FROM plans WHERE user_id = $1`, [me.userId]);
    const [size, qSec, cardSec] = await Promise.all([cfg.get('learning.next_step_questions'), cfg.get('learning.question_seconds_estimate'), cfg.get('learning.review_card_seconds')]);
    // somebody with a plan goes on with its first milestone; mistakes wait in Review
    const nextStep = plan?.topic_id ? { mode: 'topic', topicId: plan.topic_id, questions: size, reason: 'plan' }
      : v ? { mode: 'vault', topicId: v.topic_id, questions: Math.min(size, v.n), reason: 'last_mistakes' }
      : weak.rows[0] ? { mode: 'topic', topicId: weak.rows[0].topic_id, questions: size, reason: 'weakest_topic' }
      : { mode: 'mixed', topicId: null, questions: size, reason: 'getting_started' };
    const reviewDue = due.rows[0].n;
    return { day,
      goal: { ...goal, doneMinutes, met: doneMinutes >= goal.dailyMinutes },
      streak: { current: alive ? s.current_streak : 0, activeToday: s?.last_active_day === day },
      review: { due: reviewDue, minutes: Math.ceil((reviewDue * cardSec) / 60) },
      locked,
      nextStep: { ...nextStep, minutes: Math.max(1, Math.round((nextStep.questions * qSec) / 60)) } };
  });

  // ---------- spaced review ----------
  const cardOf = (c: any): Card => ({ stability: Number(c.stability), difficulty: Number(c.difficulty), reps: c.reps, lapses: c.lapses,
    lastReview: new Date(c.last_review), dueAt: new Date(c.due_at) });

  /** Cards due now, oldest first, with what each rating would schedule (for the buttons). The question text comes
   *  from assessment (GET /api/v2/questions/review-cards), which hides keys of questions reserved for open exams. */
  app.get('/api/v2/me/review/due', async (req) => {
    const me = user(req); const t = now();
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(50).default(20) }).parse(req.query);
    const { rows } = await db.query<any>(`SELECT * FROM fsrs_cards c WHERE user_id = $1 AND due_at <= $2 AND ${free('c.question_id', '$2')} ORDER BY due_at, question_id LIMIT $3`, [me.userId, t, limit]);
    const { rows: [n] } = await db.query<any>(`SELECT count(*) FILTER (WHERE ${free('c.question_id', '$2')})::int total, count(*)::int every,
        (SELECT min(l.until) FROM question_locks l JOIN fsrs_cards d ON d.question_id = l.question_id WHERE d.user_id = $1 AND d.due_at <= $2 AND l.until > $2) until
      FROM fsrs_cards c WHERE user_id = $1 AND due_at <= $2`, [me.userId, t]);
    return { total: n.total, locked: { cards: n.every - n.total, until: n.until }, cards: rows.map((c) => ({ questionId: c.question_id, version: c.version, source: c.source, firstMissedAt: c.created_at,
      reps: c.reps, lapses: c.lapses, nextInDays: fsrsPreview(cardOf(c), t) })) };
  });

  app.post('/api/v2/me/review/:questionId', async (req) => {
    const me = user(req); const { questionId } = z.object({ questionId: z.string().uuid() }).parse(req.params);
    const { rating } = z.object({ rating: z.enum(Ratings) }).parse(req.body);
    const t = now(); const cardSec = await cfg.get('learning.review_card_seconds');   // read before the transaction
    const out = await db.tx(async (q) => {
      const { rows: [c] } = await q.query<any>(`SELECT * FROM fsrs_cards WHERE user_id = $1 AND question_id = $2 FOR UPDATE`, [me.userId, questionId]);
      if (!c) throw notFound('review card');
      // a second tap (or a retry) on a card that is no longer due changes nothing
      if (new Date(c.due_at) > t) return { questionId, dueAt: c.due_at, changed: false };
      const n = fsrsReview(cardOf(c), rating, t);
      await q.query(`UPDATE fsrs_cards SET stability = $3, difficulty = $4, reps = $5, lapses = $6, last_review = $7, due_at = $8
        WHERE user_id = $1 AND question_id = $2`, [me.userId, questionId, n.stability, n.difficulty, n.reps, n.lapses, n.lastReview, n.dueAt]);
      await q.query(`INSERT INTO daily_activity (user_id, day, seconds, reviews, goal_min) VALUES ($1, $2, $3, 1, ${GOAL_MIN})
        ON CONFLICT (user_id, day) DO UPDATE SET seconds = daily_activity.seconds + EXCLUDED.seconds, reviews = daily_activity.reviews + 1,
          goal_min = least(daily_activity.goal_min, EXCLUDED.goal_min)`, [me.userId, dhakaDay(t), cardSec]);   // reviews count toward the goal
      return { questionId, dueAt: n.dueAt.toISOString(), changed: true };
    });
    return out;
  });

  /** Drop a card whose question was withdrawn (assessment answers 'gone' for it). */
  app.delete('/api/v2/me/review/:questionId', async (req) => {
    const me = user(req); const { questionId } = z.object({ questionId: z.string().uuid() }).parse(req.params);
    await db.query(`DELETE FROM fsrs_cards WHERE user_id = $1 AND question_id = $2`, [me.userId, questionId]);
    return { ok: true };
  });

  /** In-app reminders: at each learner's reminder time (Asia/Dhaka), once a day, only if today's goal is not met.
   *  A reminder later than reminders.max_late_min (service was down) is skipped rather than sent at the wrong time.
   *  The text is the Bangla one from reminders.goal_text (the app shows its own language for kind 'goal_reminder'). */
  async function sendReminders() {
    const t = now(); const day = dhakaDay(t);
    const [late, text] = await Promise.all([cfg.get('reminders.max_late_min'), cfg.get('reminders.goal_text')]);
    const local = new Date(t.getTime() + DHAKA_OFFSET_MS).toISOString().slice(11, 19);   // HH:MM:SS Dhaka
    const { rows } = await db.query<any>(`
      INSERT INTO notifications (user_id, kind, title, body, target_route, dedupe_key)
      SELECT g.user_id, 'goal_reminder', $3, $4, '/today', 'reminder:' || $1
      FROM learner_goals g
      LEFT JOIN daily_activity a ON a.user_id = g.user_id AND a.day = $1::date
      LEFT JOIN notification_settings n ON n.user_id = g.user_id
      WHERE g.reminder_at IS NOT NULL
        AND coalesce(n.practice_reminders, true)                         -- the learner's own switch
        AND g.reminder_at <= $2::time                                   -- due today, by now
        AND (g.reminder_at > $2::time - make_interval(mins => $5) OR $2::time < time '00:00' + make_interval(mins => $5))   -- not too late (time arithmetic wraps at midnight)
        AND coalesce(a.seconds, 0) < g.daily_minutes * 60                -- goal not met yet
      ON CONFLICT (user_id, dedupe_key) DO NOTHING
      RETURNING user_id`, [day, local, text.bn.title, text.bn.body, late]);
    return rows.length;
  }

  app.get('/api/v2/me/vault', async (req) => {
    const me = user(req);
    const f = z.object({ kind: z.enum(['wrong', 'skipped']).optional(), topicId: z.coerce.number().int().optional() }).parse(req.query);
    const t = now();
    const { rows } = await db.query(`SELECT question_id, topic_id, kind, times, last_at FROM mistake_vault v
      WHERE user_id = $1 AND resolved_at IS NULL AND ($2::text IS NULL OR kind = $2) AND ($3::int IS NULL OR topic_id = $3) AND ${free('v.question_id', '$4')}
      ORDER BY times DESC, last_at DESC LIMIT 100`, [me.userId, f.kind ?? null, f.topicId ?? null, t]);
    return { items: rows, locked: await lockedOf(me.userId, t) };
  });

  /** Open mistakes per topic, most first; resolved counts show progress made. Locked ones are counted apart. */
  app.get('/api/v2/me/vault/summary', async (req) => {
    const me = user(req); const t = now();
    const { rows } = await db.query<any>(`SELECT topic_id, count(*) FILTER (WHERE resolved_at IS NULL AND ok)::int open,
        count(*) FILTER (WHERE resolved_at IS NULL AND ok AND kind = 'wrong')::int wrong, count(*) FILTER (WHERE resolved_at IS NULL AND ok AND kind = 'skipped')::int skipped,
        count(*) FILTER (WHERE resolved_at IS NOT NULL)::int resolved
      FROM (SELECT v.*, ${free('v.question_id', '$2')} ok FROM mistake_vault v WHERE user_id = $1) v GROUP BY topic_id ORDER BY open DESC, topic_id`, [me.userId, t]);
    return { totals: { open: rows.reduce((a, r) => a + r.open, 0), resolved: rows.reduce((a, r) => a + r.resolved, 0) }, locked: await lockedOf(me.userId, t),
      topics: rows.filter((r) => r.open || r.resolved) };
  });

  /** Mastery per topic the learner has touched. Names come from GET /api/v2/curriculum (the app joins by topicId). */
  app.get('/api/v2/me/practice-map', async (req) => {
    const me = user(req);
    const { rows } = await db.query<any>(`SELECT m.topic_id, m.seen, m.correct, m.ewma, m.updated_at,
        (SELECT count(*)::int FROM mistake_vault v WHERE v.user_id = m.user_id AND v.topic_id = m.topic_id AND v.resolved_at IS NULL AND ${free('v.question_id', '$2')}) open_mistakes
      FROM topic_mastery m WHERE m.user_id = $1 ORDER BY m.topic_id`, [me.userId, now()]);
    const level = (r: any) => r.seen < 5 ? 'new' : r.ewma >= 0.85 ? 'mastered' : r.ewma >= 0.6 ? 'strong' : r.ewma >= 0.35 ? 'learning' : 'weak';
    return { nodes: rows.map((r) => ({ topicId: r.topic_id, seen: r.seen, correct: r.correct, mastery: Math.round(r.ewma * 100) / 100,
      level: level(r), openMistakes: r.open_mistakes, lastPractisedAt: r.updated_at })) };
  });

  app.get('/api/v2/me/league', async (req) => {
    const me = user(req); const week = weekStart(dhakaDay(new Date()));
    const { rows: [m] } = await db.query<any>(`SELECT m.league_id, l.tier FROM league_memberships m JOIN leagues l ON l.id = m.league_id WHERE m.user_id = $1 AND m.week_start = $2`, [me.userId, week]);
    if (!m) return { league: null };
    const { rows } = await db.query(`SELECT user_id, weekly_xp FROM league_memberships WHERE league_id = $1 ORDER BY weekly_xp DESC LIMIT 50`, [m.league_id]);
    return { league: { id: m.league_id, tier: m.tier, weekStart: week, standings: rows } };
  });

  app.get('/api/v2/me/notifications', async (req) => {
    const me = user(req);
    const { rows } = await db.query(`SELECT id, kind, title, body, image_url, target_route, external_url, read_at, created_at FROM notifications WHERE user_id = $1 ORDER BY created_at DESC LIMIT 50`, [me.userId]);
    const { rows: [u] } = await db.query<any>(`SELECT count(*)::int n FROM notifications WHERE user_id = $1 AND read_at IS NULL`, [me.userId]);
    return { unread: u.n, items: rows };
  });
  app.post('/api/v2/me/notifications/:id/read', async (req, reply) => {
    const me = user(req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { rows } = await db.query(`UPDATE notifications SET read_at = coalesce(read_at, now()) WHERE id = $1 AND user_id = $2 RETURNING id`, [id, me.userId]);
    if (!rows.length) throw notFound('notification');
    return reply.status(204).send();
  });
  /** Optional usage event. Only stored with consent; without it the call succeeds and nothing is kept. */
  app.post('/api/v2/me/events/app-open', async (req, reply) => {
    const me = user(req);
    const b = z.object({ deviceType: z.enum(['android', 'ios', 'web', 'other']).optional(),
      appVersion: z.string().regex(/^\d{1,3}\.\d{1,3}\.\d{1,3}(\+\d{1,6})?$/).optional(),
      locale: z.string().regex(/^[a-z]{2,3}(-[a-z0-9]{2,8}){0,3}$/).optional() }).strict().parse(req.body ?? {});
    // the consent row is held while the event is written: a withdrawal (which updates that row, then deletes events)
    // either runs first and this sees no consent, or waits and deletes this event too
    const out = await db.tx(async (q) => {
      const { rows: [c] } = await q.query<any>(`SELECT analytics FROM consent_state WHERE user_id = $1 FOR SHARE`, [me.userId]);
      if (!c?.analytics) return { accepted: false, reason: 'no_consent' };
      const { rows: [n] } = await q.query<any>(`SELECT count(*)::int n FROM learner_events WHERE user_id = $1 AND name = 'app_open' AND at > now() - interval '1 minute'`, [me.userId]);
      if (n.n >= 30) return { accepted: false, reason: 'rate_limited' };
      await q.query(`INSERT INTO learner_events (user_id, name, props) VALUES ($1, 'app_open', $2)`, [me.userId, JSON.stringify(b)]);
      return { accepted: true };
    });
    return reply.status(202).send(out);
  });

  /** Push delivery tracking (v1 names accepted). "opened" also marks the notification read. */
  const EVENT_MAP = { delivered: 'delivered', displayed: 'impression', opened: 'tap', action_clicked: 'action', dismissed: 'dismiss' } as const;
  app.post('/api/v2/me/notifications/:id/events', async (req, reply) => {
    const me = user(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({ event: z.preprocess((v) => (v === 'tap' ? 'opened' : v), // the name apps before 24 Dec send
        z.enum(['delivered', 'displayed', 'opened', 'action_clicked', 'dismissed'])), actionId: z.string().max(60).optional(),
      appState: z.enum(['foreground', 'background', 'terminated']).optional() }).parse(req.body);
    await db.tx(async (q) => {
      const { rows: [n] } = await q.query(`SELECT 1 FROM notifications WHERE id = $1 AND user_id = $2`, [id, me.userId]);
      if (!n) throw notFound('notification');
      // one row per (notification, event, action): the log is split by month, so the rule is kept here, not by a unique index
      await q.query(`SELECT pg_advisory_xact_lock(hashtext('notif:' || $1))`, [id]);
      await q.query(`INSERT INTO notification_events (notification_id, user_id, event, app_state, action_id) SELECT $1,$2,$3,$4,$5
        WHERE NOT EXISTS (SELECT 1 FROM notification_events WHERE notification_id = $1 AND event = $3 AND action_id = $5)`,
        [id, me.userId, EVENT_MAP[b.event], b.appState === 'terminated' ? 'killed' : b.appState ?? null, b.actionId ?? '']);
      if (b.event === 'opened' || b.event === 'action_clicked') await q.query(`UPDATE notifications SET read_at = coalesce(read_at, now()) WHERE id = $1`, [id]);
    });
    return reply.status(202).send({ accepted: true });              // only after the commit
  });

  /** Client error logs → the service log (the log sink), not Postgres. Signed-out crashes are accepted too. Tokens, emails and
   *  phone numbers are scrubbed; batches are capped and each address is limited. */
  const logBudget = new Map<string, { at: number; n: number }>();
  const scrubAll = (s: string) => s.replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[jwt]').replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]').replace(/(\+?88)?01[3-9]\d{8}/g, '[phone]');
  const scrub = (s: string) => scrubAll(s).slice(0, 2000);
  /** Context is scrubbed value by value (strings capped) and never re-parsed from a cut JSON string. */
  const scrubContext = (v: unknown, depth = 0): unknown => {
    if (typeof v === 'string') return scrubAll(v).slice(0, 500);
    if (v === null || typeof v !== 'object') return v;
    if (depth >= 4) return '[nested]';
    if (Array.isArray(v)) return v.slice(0, 20).map((x) => scrubContext(x, depth + 1));
    return Object.fromEntries(Object.entries(v).slice(0, 30).map(([k, x]) => [k.slice(0, 60), scrubContext(x, depth + 1)]));
  };
  app.post('/api/v2/telemetry/logs', { bodyLimit: 64 * 1024 }, async (req, reply) => {
    const k = req.ip, t = Date.now(), cur = logBudget.get(k);
    const used = cur && t - cur.at < 60_000 ? cur : { at: t, n: 0 };
    // the budget is checked on the raw count first, so an over-budget batch is refused before it is validated
    const bodyObj = (req.body && typeof req.body === 'object') ? (req.body as Record<string, unknown>) : {};
    const raw = Array.isArray(bodyObj.entries) ? bodyObj.entries : Array.isArray(bodyObj.logs) ? bodyObj.logs : [];
    const count = raw.length;
    if (used.n + count > 200) return reply.status(429).send({ error: 'rate_limited' });
    const normalizedEntries = raw.map((item: any) => {
      if (!item || typeof item !== 'object') return item;
      const lvl = String(item.level ?? item.severity ?? 'info').toLowerCase();
      const level = (['debug', 'info', 'warn', 'error', 'fatal'] as const).includes(lvl as any)
        ? lvl
        : lvl === 'warning' ? 'warn' : 'info';
      const message = String(item.message ?? item.msg ?? item.error ?? '').slice(0, 4000);
      const at = item.at ?? item.timestamp;
      return {
        level,
        message,
        context: item.context && typeof item.context === 'object' ? item.context : undefined,
        appVersion: typeof item.appVersion === 'string' ? item.appVersion : undefined,
        at: typeof at === 'string' ? at.slice(0, 40) : undefined,
      };
    });
    const b = z.object({ entries: z.array(z.object({ level: z.enum(['debug', 'info', 'warn', 'error', 'fatal']), message: z.string().min(1).max(4000),
      context: z.record(z.unknown()).optional(), appVersion: z.string().max(40).optional(), at: z.string().max(40).optional() })).min(1).max(50) }).parse({ entries: normalizedEntries });
    if (used.n + b.entries.length > 200) return reply.status(429).send({ error: 'rate_limited' });
    used.n += b.entries.length; logBudget.set(k, used);
    if (logBudget.size > 10_000) logBudget.clear();
    const who = req.principal?.userId ?? null;
    for (const e of b.entries) {
      const line = { client: true, userId: who, appVersion: e.appVersion, clientAt: e.at, msg: scrub(e.message),
        context: e.context ? scrubContext(e.context) : undefined };
      if (e.level === 'error' || e.level === 'fatal') req.log.error(line, 'client log'); else if (e.level === 'warn') req.log.warn(line, 'client log');
      else req.log.info(line, 'client log');
    }
    return reply.status(202).send({ accepted: b.entries.length });
  });

  app.post('/api/v2/me/device-tokens', async (req, reply) => {
    const me = user(req);
    const b = z.object({ token: z.string().min(20).max(4096), platform: z.enum(['android', 'ios', 'web']), appVersion: z.string().max(40).optional() }).parse(req.body);
    await db.query(`INSERT INTO device_tokens (token, user_id, platform, app_version) VALUES ($1, $2, $3, $4)
      ON CONFLICT (token) DO UPDATE SET user_id = EXCLUDED.user_id, platform = EXCLUDED.platform, app_version = EXCLUDED.app_version, is_active = true, updated_at = now()`,
      [b.token, me.userId, b.platform, b.appVersion ?? null]);
    return reply.status(204).send();
  });

  /** Admin learning analytics. Aggregates only: no learner is identifiable. Questions need at least 20 answers. */
  /** Dashboard activity: learners active today and this week, questions answered, exams graded. Aggregates only. */
  app.get('/api/v2/management/activity-stats', async (req) => {
    requirePermission(req, 'stats', 'admin', 'super_admin', 'analyst', 'support', 'content_lead', 'finance');
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka' }).format(now());
    const { rows: [r] } = await db.query<any>(`SELECT
        count(DISTINCT user_id) FILTER (WHERE day = $1::date)::int active_today,
        count(DISTINCT user_id) FILTER (WHERE day > $1::date - 7)::int active_7d,
        coalesce(sum(questions) FILTER (WHERE day = $1::date), 0)::int questions_today,
        coalesce(sum(questions) FILTER (WHERE day > $1::date - 7), 0)::int questions_7d,
        (SELECT coalesce(sum(attempts_graded), 0)::bigint FROM learner_stats) attempts_graded
      FROM daily_activity WHERE day > $1::date - 7`, [today]);
    return { ...r, attempts_graded: Number(r.attempts_graded), day: today };
  });

  /** One learner's progress for support: totals and the last 30 days. Audited. */
  app.get('/api/v2/management/learners/:userId/progress', async (req) => {
    const me = requirePermission(req, 'learners', 'support', 'admin');
    const { userId } = z.object({ userId: z.string().uuid() }).parse(req.params);
    const { rows: [stats] } = await db.query(`SELECT xp_total, current_streak, longest_streak, last_active_day, attempts_graded, questions_answered, questions_correct
      FROM learner_stats WHERE user_id = $1`, [userId]);
    const { rows: days } = await db.query(`SELECT day, questions, correct, seconds, xp FROM daily_activity WHERE user_id = $1 ORDER BY day DESC LIMIT 30`, [userId]);
    await db.tx((q) => audit(q, 'progress', me.userId, 'learner.progress_view', 'user', userId, { after: { days: days.length } }));
    return { stats: stats ?? null, days };
  });

  /** First-party batched learner behavior telemetry (open time, screen time, per-question answering time, interactions). */
  app.post('/api/v2/telemetry/events', async (req, reply) => {
    const me = user(req);
    const itemSchema = z.object({
      eventName: z.string().trim().min(1).max(80),
      sessionId: z.string().trim().max(80).default(''),
      screenName: z.string().trim().max(120).optional(),
      platform: z.enum(['android', 'ios', 'web', 'desktop', 'unknown']).default('web'),
      durationMs: z.number().int().min(0).max(86_400_000).optional(),
      questionId: z.string().uuid().optional(),
      subjectCode: z.string().trim().max(60).optional(),
      topicId: z.number().int().positive().optional(),
      properties: z.record(z.unknown()).default({}),
      occurredAt: z.string().datetime().optional(),
    });
    const b = z.object({ events: z.array(itemSchema).min(1).max(50) }).parse(req.body);
    const values: unknown[] = [];
    const tuples: string[] = [];
    let i = 1;
    for (const ev of b.events) {
      tuples.push(`($${i++}, $${i++}, $${i++}, $${i++}, $${i++}, $${i++}, $${i++}, $${i++}, $${i++}, $${i++}::jsonb, COALESCE($${i++}::timestamptz, now()))`);
      values.push(
        me.userId,
        ev.sessionId,
        ev.eventName,
        ev.screenName ?? null,
        ev.platform,
        ev.durationMs ?? null,
        ev.questionId ?? null,
        ev.subjectCode ?? null,
        ev.topicId ?? null,
        JSON.stringify(ev.properties ?? {}),
        ev.occurredAt ?? null,
      );
    }
    // only with consent; the row is held so a withdrawal either runs first or deletes these too (as in app-open)
    const allowed = await db.tx(async (q) => {
      const { rows: [c] } = await q.query<any>(`SELECT analytics FROM consent_state WHERE user_id = $1 FOR SHARE`, [me.userId]);
      if (!c?.analytics) return false;
      await q.query(
        `INSERT INTO learner_behavior_events
          (user_id, session_id, event_name, screen_name, platform, duration_ms, question_id, subject_code, topic_id, properties, occurred_at)
         VALUES ${tuples.join(', ')}`,
        values,
      );
      return true;
    });
    return reply.status(202).send(allowed ? { accepted: b.events.length } : { accepted: 0, reason: 'no_consent' });
  });

  /** Staff per-learner behavior & answering-time summary + chronological interaction timeline. */
  app.get('/api/v2/management/learners/:userId/behavior', async (req) => {
    requirePermission(req, 'learners', 'support', 'admin', 'super_admin', 'analyst');
    const { userId } = z.object({ userId: z.string().uuid() }).parse(req.params);
    const { limit } = z.object({ limit: z.coerce.number().int().min(10).max(200).default(80) }).parse(req.query);
    const [summaryRes, screensRes, eventsRes] = await Promise.all([
      db.query<any>(
        `SELECT
           count(*)::int AS total_events,
           count(DISTINCT NULLIF(session_id, ''))::int AS total_sessions,
           coalesce(sum(duration_ms) FILTER (WHERE event_name IN ('app_session_ended', 'app_backgrounded', 'screen_exited')), 0)::bigint AS total_open_ms,
           round(avg(duration_ms) FILTER (WHERE event_name = 'question_answered' AND duration_ms IS NOT NULL))::int AS avg_answer_time_ms,
           count(*) FILTER (WHERE event_name = 'question_answered')::int AS total_answered,
           count(*) FILTER (WHERE event_name = 'question_skipped')::int AS total_skipped,
           count(*) FILTER (WHERE event_name = 'question_option_selected')::int AS total_option_taps,
           min(occurred_at) AS first_seen_at,
           max(occurred_at) AS last_seen_at
         FROM learner_behavior_events
         WHERE user_id = $1`,
        [userId],
      ),
      db.query<any>(
        `SELECT
           coalesce(screen_name, 'unknown') AS screen_name,
           count(*) FILTER (WHERE event_name = 'screen_viewed')::int AS views,
           coalesce(sum(duration_ms) FILTER (WHERE event_name = 'screen_exited'), 0)::bigint AS total_duration_ms
         FROM learner_behavior_events
         WHERE user_id = $1 AND screen_name IS NOT NULL
         GROUP BY screen_name
         ORDER BY total_duration_ms DESC, views DESC
         LIMIT 12`,
        [userId],
      ),
      db.query<any>(
        `SELECT id, session_id, event_name, screen_name, platform, duration_ms, question_id, subject_code, topic_id, properties, occurred_at
         FROM learner_behavior_events
         WHERE user_id = $1
         ORDER BY occurred_at DESC
         LIMIT $2`,
        [userId, limit],
      ),
    ]);
    const s = summaryRes.rows[0] ?? {};
    return {
      summary: {
        totalEvents: Number(s.total_events ?? 0),
        totalSessions: Number(s.total_sessions ?? 0),
        totalOpenMs: Number(s.total_open_ms ?? 0),
        avgAnswerTimeMs: s.avg_answer_time_ms != null ? Number(s.avg_answer_time_ms) : null,
        totalAnswered: Number(s.total_answered ?? 0),
        totalSkipped: Number(s.total_skipped ?? 0),
        totalOptionTaps: Number(s.total_option_taps ?? 0),
        firstSeenAt: s.first_seen_at ?? null,
        lastSeenAt: s.last_seen_at ?? null,
      },
      screens: screensRes.rows.map((r: any) => ({
        screenName: r.screen_name,
        views: Number(r.views ?? 0),
        totalDurationMs: Number(r.total_duration_ms ?? 0),
      })),
      events: eventsRes.rows,
    };
  });

  /** In-app notification to every current learner. Recorded in broadcasts and the audit log. */
  app.post('/api/v2/management/notifications/broadcast', { bodyLimit: 2 * 1024 * 1024 }, async (req, reply) => {
    const me = requirePermission(req, 'exams', 'admin', 'super_admin');
    const b = z.object({ title: z.string().trim().min(1).max(120), body: z.string().trim().min(1).max(1000),
      targetRoute: z.string().regex(/^\/[A-Za-z0-9/_-]*$/).optional(), externalUrl: z.string().url().startsWith('https://').optional(),
      imageUrl: z.string().url().startsWith('https://').max(500).optional(),
      audience: z.enum(['all', 'active', 'users']).default('all'), activeDays: z.number().int().min(1).max(90).default(7),
      userIds: z.array(z.string().uuid()).max(20_000).optional(), audienceLabel: z.string().trim().max(120).optional() })
      .refine((x) => !(x.targetRoute && x.externalUrl), 'give a targetRoute or an externalUrl, not both')
      .refine((x) => x.audience !== 'users' || (x.userIds?.length ?? 0) > 0, 'a users broadcast needs userIds').parse(req.body);
    const label = b.audienceLabel ?? (b.audience === 'active' ? `active in the last ${b.activeDays} days` : b.audience === 'users' ? `${b.userIds!.length} chosen learners` : 'everyone');
    const out = await db.tx(async (q) => {
      const { rows: [bc] } = await q.query<any>(`INSERT INTO broadcasts (title, body, target_route, external_url, sent_by, recipients, audience, audience_label, image_url)
        VALUES ($1, $2, $3, $4, $5, 0, $6, $7, $8) RETURNING id`, [b.title, b.body, b.targetRoute ?? null, b.externalUrl ?? null, me.userId, b.audience, label, b.imageUrl ?? null]);
      // the audience is always a subset of known learners minus deleted ones
      const { rows: sent } = await q.query(`INSERT INTO notifications (user_id, kind, title, body, target_route, external_url, image_url, dedupe_key)
        SELECT s.user_id, 'broadcast', $1, $2, $3, $4, $8, 'broadcast:' || $5::text FROM learner_stats s
        WHERE NOT EXISTS (SELECT 1 FROM deleted_users d WHERE d.user_id = s.user_id)
          AND ($6 <> 'active' OR s.last_active_day >= (($9::timestamptz AT TIME ZONE 'Asia/Dhaka')::date - ($7::int - 1)))
          AND ($6 <> 'users' OR s.user_id = ANY($10::uuid[]))
        ON CONFLICT DO NOTHING RETURNING 1`,
        [b.title, b.body, b.targetRoute ?? null, b.externalUrl ?? null, bc.id, b.audience, b.activeDays, b.imageUrl ?? null, now(), b.userIds ?? []]);
      const rowCount = sent.length;
      await q.query(`UPDATE broadcasts SET recipients = $2 WHERE id = $1`, [bc.id, rowCount]);
      await audit(q, 'progress', me.userId, 'notification.broadcast', 'broadcast', bc.id, { after: { title: b.title, audience: label, recipients: rowCount } });
      return { id: bc.id as string, recipients: rowCount, audience: label };
    });
    return reply.status(201).send(out);
  });

  app.get('/api/v2/management/notifications/history', async (req) => {
    requirePermission(req, 'exams', 'admin', 'super_admin', 'support');
    const { rows } = await db.query(`SELECT b.id, b.title, b.body, b.target_route, b.external_url, b.image_url, b.audience, b.audience_label, b.sent_by, b.recipients, b.created_at,
        (SELECT count(*)::int FROM notifications n WHERE n.dedupe_key = 'broadcast:' || b.id::text AND n.read_at IS NOT NULL) read_count
      FROM broadcasts b ORDER BY b.created_at DESC LIMIT 50`);
    return { broadcasts: rows };
  });

  app.get('/api/v2/management/analytics/learning', async (req, reply) => {
    requirePermission(req, 'stats', 'super_admin', 'admin', 'analyst', 'content_lead');
    const { days } = z.object({ days: z.coerce.number().int().min(1).max(90).default(14) }).parse(req.query);
    const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    const [daily, topics, hardest, distractors, totals] = await Promise.all([
      db.query(`SELECT day, count(*)::int learners, sum(questions)::int questions, sum(correct)::int correct, sum(seconds)::bigint seconds
        FROM daily_activity WHERE day >= $1 GROUP BY day ORDER BY day`, [since]),
      db.query(`SELECT topic_id, count(*)::int learners, sum(seen)::int seen, round(sum(correct)::numeric / nullif(sum(seen), 0), 3) accuracy,
          round(avg(ewma)::numeric, 3) avg_mastery FROM topic_mastery GROUP BY topic_id HAVING sum(seen) >= 20 ORDER BY accuracy NULLS LAST LIMIT 50`),
      db.query(`SELECT question_id, version, attempts, correct, skipped, round(correct::numeric / nullif(attempts, 0), 3) accuracy,
          round(total_ms::numeric / nullif(attempts - skipped, 0)) avg_ms FROM question_stats WHERE attempts >= 20 ORDER BY correct::numeric / nullif(attempts, 0) LIMIT 30`),
      // a wrong option picked more often than the key usually means a wrong key or a misleading option
      db.query(`SELECT question_id, version, attempts, option_counts FROM question_stats WHERE attempts >= 20
          AND (SELECT max(x) FROM unnest(option_counts) x) > correct ORDER BY attempts DESC LIMIT 30`),
      db.query(`SELECT count(*)::int learners, coalesce(sum(questions_answered), 0)::bigint answered, coalesce(sum(questions_correct), 0)::bigint correct,
          count(*) FILTER (WHERE current_streak >= 3)::int on_streak FROM learner_stats`),
    ]);
    reply.header('cache-control', 'private, max-age=60');
    return { days, totals: totals.rows[0], daily: daily.rows, weakestTopics: topics.rows, hardestQuestions: hardest.rows, suspectKeys: distractors.rows };
  });

  // ---------- Observability Hub APIs (Prometheus, Sentry, PostHog) ----------
  app.get('/api/v2/management/observability/prometheus', async (req, reply) => {
    requirePermission(req, 'audit', 'admin', 'super_admin', 'support', 'analyst');
    const promBase = (process.env.PROMETHEUS_URL || 'http://prometheus:9090').replace(/\/$/, '');
    const queryProm = async (expr: string) => {
      try {
        const r = await fetch(`${promBase}/api/v1/query?query=${encodeURIComponent(expr)}`, { signal: AbortSignal.timeout(4000) });
        if (!r.ok) return null;
        const j: any = await r.json();
        return j?.data?.result ?? [];
      } catch {
        return null;
      }
    };
    let targets: any[] = [];
    let reachable = false;
    try {
      const tr = await fetch(`${promBase}/api/v1/targets`, { signal: AbortSignal.timeout(4000) });
      if (tr.ok) {
        reachable = true;
        const tj: any = await tr.json();
        targets = (tj?.data?.activeTargets ?? []).map((t: any) => ({
          job: t.labels?.job ?? 'unknown',
          instance: t.labels?.instance ?? '',
          health: t.health ?? 'unknown',
          lastScrape: t.lastScrape ?? null,
          lastScrapeDuration: Number(t.lastScrapeDuration ?? 0),
          lastError: t.lastError || null,
        }));
      }
    } catch {
      reachable = false;
    }
    const [upSeries, aiReqs, aiErrs, aiHandovers, aiLatencyP95] = await Promise.all([
      queryProm('up'),
      queryProm('sum(prep404_ai_requests_total)'),
      queryProm('sum(prep404_ai_errors_total)'),
      queryProm('sum(prep404_ai_handovers_total)'),
      queryProm('max(prep404_ai_latency_p95_ms)'),
    ]);
    const scalar = (res: any[] | null) => (res && res[0]?.value?.[1] != null ? Number(res[0].value[1]) : null);
    reply.header('cache-control', 'no-store');
    return {
      reachable,
      targets,
      summary: {
        targetsUp: targets.filter((t) => t.health === 'up').length,
        targetsTotal: targets.length,
        upSeriesCount: upSeries?.length ?? 0,
        aiRequestsTotal: scalar(aiReqs),
        aiErrorsTotal: scalar(aiErrs),
        aiHandoversTotal: scalar(aiHandovers),
        aiLatencyP95Ms: scalar(aiLatencyP95),
      },
      checkedAt: new Date().toISOString(),
    };
  });

  app.get('/api/v2/management/observability/sentry', async (req, reply) => {
    requirePermission(req, 'audit', 'admin', 'super_admin', 'support', 'analyst');
    const token = process.env.SENTRY_AUTH_TOKEN?.trim();
    const org = (process.env.SENTRY_ORG || 'prep404').trim();
    const dsnConfigured = Boolean(process.env.SENTRY_DSN?.trim());
    let issues: any[] = [];
    let apiConnected = false;
    let apiError: string | null = null;
    if (token) {
      try {
        const r = await fetch(`https://sentry.io/api/0/organizations/${encodeURIComponent(org)}/issues/?query=is%3Aunresolved&limit=25`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(5000),
        });
        if (r.ok) {
          apiConnected = true;
          const raw: any[] = await r.json();
          issues = raw.map((x) => ({
            id: x.id,
            shortId: x.shortId,
            title: x.title,
            culprit: x.culprit,
            level: x.level,
            count: Number(x.count ?? 0),
            userCount: Number(x.userCount ?? 0),
            project: x.project?.slug ?? 'unknown',
            lastSeen: x.lastSeen,
            permalink: x.permalink,
          }));
        } else {
          apiError = `Sentry API returned HTTP ${r.status}`;
        }
      } catch (err: any) {
        apiError = err?.message || 'Sentry API unreachable';
      }
    }
    reply.header('cache-control', 'no-store');
    return {
      org,
      dsnConfigured,
      apiConnected,
      apiError,
      unresolvedCount: issues.length,
      issues,
      dashboardUrl: `https://${org}.sentry.io/issues/`,
      checkedAt: new Date().toISOString(),
    };
  });

  app.get('/api/v2/management/observability/posthog', async (req, reply) => {
    requirePermission(req, 'audit', 'admin', 'super_admin', 'support', 'analyst');
    const host = (process.env.POSTHOG_HOST || 'https://us.i.posthog.com').replace(/\/$/, '');
    const configured = Boolean(process.env.POSTHOG_API_KEY?.trim());
    const [totalsRes, topEventsRes, topScreensRes, answerTimingRes] = await Promise.all([
      db.query<any>(`SELECT
          count(*)::int AS events_7d,
          count(*) FILTER (WHERE occurred_at >= now() - interval '24 hours')::int AS events_24h,
          count(DISTINCT user_id)::int AS active_learners_7d,
          count(DISTINCT user_id) FILTER (WHERE occurred_at >= now() - interval '24 hours')::int AS active_learners_24h,
          count(*) FILTER (WHERE event_name = 'app_opened')::int AS app_opens_7d,
          count(DISTINCT session_id) FILTER (WHERE session_id <> '')::int AS sessions_7d
        FROM learner_behavior_events
        WHERE occurred_at >= now() - interval '7 days'`),
      db.query<any>(`SELECT event_name, count(*)::int AS count, count(DISTINCT user_id)::int AS unique_users
        FROM learner_behavior_events
        WHERE occurred_at >= now() - interval '7 days'
        GROUP BY event_name ORDER BY count DESC LIMIT 12`),
      db.query<any>(`SELECT screen_name, count(*)::int AS views, round(avg(duration_ms))::int AS avg_duration_ms
        FROM learner_behavior_events
        WHERE occurred_at >= now() - interval '7 days' AND screen_name IS NOT NULL AND screen_name <> ''
        GROUP BY screen_name ORDER BY views DESC LIMIT 10`),
      db.query<any>(`SELECT
          count(*)::int AS answered_count,
          round(avg(duration_ms))::int AS avg_answer_ms,
          round(percentile_cont(0.5) WITHIN GROUP (ORDER BY duration_ms))::int AS median_answer_ms
        FROM learner_behavior_events
        WHERE occurred_at >= now() - interval '7 days'
          AND event_name = 'question_answered'
          AND duration_ms IS NOT NULL`),
    ]);
    reply.header('cache-control', 'no-store');
    return {
      configured,
      host,
      dashboardUrl: host.includes('eu.') ? 'https://eu.posthog.com' : 'https://us.posthog.com',
      summary: {
        ...(totalsRes.rows[0] ?? {}),
        ...(answerTimingRes.rows[0] ?? {}),
      },
      topEvents: topEventsRes.rows,
      topScreens: topScreensRes.rows,
      checkedAt: new Date().toISOString(),
    };
  });

  return { app, onEvent, closeWeek, closeOverdue, sendReminders };
}
