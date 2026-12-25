// The queue behind "why do I keep getting this wrong": one check at a time, kept in Postgres so a restart loses nothing.
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { user, requirePermission, notFound } from '../../../packages/platform/src/http.ts';
import type { MistakesClosed, MistakesWritten } from '../../../packages/platform/src/contracts.ts';
import type { asking } from './ask.ts';
import type { ChatTurn } from './ports.ts';
import { ModelError } from './harness.ts';
import { ENOUGH, aboutLearner, causeTurns, predictTurns, proven, readCause, readPrediction, type Found, type Missed } from './mistakes.ts';

/** The model costs money by the second. Beyond these a check waits for the next day. */
const A_DAY = { learner: 6, all: 150 };
const TRIES = 3; const STUCK_MS = 8 * 60_000; const LIMIT_MS = 170_000; const LONGEST = 600;
const DAY = 86_400_000; const DHAKA = 6 * 3_600_000;
const jsonOf = (v: any) => (typeof v === 'string' ? JSON.parse(v) : v);
type Step = { what: string; at: string; [k: string]: unknown };

export function mistakeChecks(app: FastifyInstance, deps: { db: Db; model: ReturnType<typeof asking>; now: () => Date }) {
  const { db, model, now } = deps;
  const dayStart = (t: Date) => new Date(Math.floor((t.getTime() + DHAKA) / DAY) * DAY - DHAKA);
  const step = (what: string, more: object = {}): Step => ({ what, at: now().toISOString(), ...more });

  /** New wrong answers in a topic: they take the place of what was checked before, unless nothing changed. */
  async function add(q: Queryable, p: z.infer<typeof MistakesWritten>) {
    if (p.items.length < ENOUGH) return;
    await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('mistake-check:' || $1::text, $2))`, [p.userId, p.topicId]);
    const { rows: [old] } = await q.query<any>(`SELECT id, items FROM mistake_checks WHERE user_id = $1 AND topic_id = $2 AND replaced_at IS NULL`, [p.userId, p.topicId]);
    const same = (items: { questionId: string; chosen: number }[]) => items.map((i) => `${i.questionId}:${i.chosen}`).sort().join();
    if (old && same(jsonOf(old.items)) === same(p.items)) return;
    const t = now(); const { rows: [n] } = await q.query<any>(`SELECT count(*)::int every, count(*) FILTER (WHERE user_id = $1)::int mine FROM mistake_checks WHERE created_at >= $2 AND (tries > 0 OR replaced_at IS NULL)`, [p.userId, dayStart(t)]);
    if (old) await q.query(`UPDATE mistake_checks SET replaced_at = $2 WHERE id = $1`, [old.id, t]);
    const full = n.mine >= A_DAY.learner || n.every >= A_DAY.all;
    await q.query(`INSERT INTO mistake_checks (user_id, topic_id, subject_code, items, steps, try_at, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [p.userId, p.topicId, p.subjectCode, JSON.stringify(p.items), JSON.stringify([step('grouped', { mistakes: p.items.length })]), full ? new Date(dayStart(t).getTime() + DAY) : t, t]);
  }

  /** Mistakes the learner put right. When all that showed the cause are closed, it is fixed. */
  async function close(q: Queryable, p: z.infer<typeof MistakesClosed>) {
    const { rows } = await q.query<any>(`SELECT id, evidence, closed, steps FROM mistake_checks WHERE user_id = $1 AND replaced_at IS NULL AND status = 'found' AND fixed_at IS NULL AND evidence && $2::uuid[] FOR UPDATE`, [p.userId, p.questionIds]);
    for (const c of rows) {
      const closed = c.evidence.filter((e: string) => c.closed.includes(e) || p.questionIds.includes(e)); if (closed.length === c.closed.length) continue;
      const all = closed.length === c.evidence.length;
      await q.query(`UPDATE mistake_checks SET closed = $2, fixed_at = $3, steps = $4 WHERE id = $1`,
        [c.id, closed, all ? now() : null, JSON.stringify([...jsonOf(c.steps), step(all ? 'fixed' : 'closed', { closed: closed.length, of: c.evidence.length })])]);
    }
  }

  /** Does the next waiting check. False: there was none. */
  async function work(): Promise<boolean> {
    const t = now();
    const c = await db.tx(async (q) => {
      const { rows: [r] } = await q.query<any>(`SELECT * FROM mistake_checks WHERE status IN ('waiting', 'working') AND replaced_at IS NULL AND try_at <= $1 ORDER BY try_at, created_at LIMIT 1 FOR UPDATE SKIP LOCKED`, [t]);
      // taken: if this process dies, somebody takes it again later
      if (r) await q.query(`UPDATE mistake_checks SET status = 'working', tries = tries + 1, try_at = $2 WHERE id = $1`, [r.id, new Date(t.getTime() + STUCK_MS)]);
      return r;
    });
    if (!c) return false;
    const items: Missed[] = jsonOf(c.items); const steps: Step[] = jsonOf(c.steps); const began = Date.now(); let tokens = 0; let name = '';
    const save = (status: string, more: { cause?: string; en?: string; bn?: string; evidence?: string[]; tryAt?: Date } = {}) => db.query(`UPDATE mistake_checks SET status = $2, cause = $3, en = $4, bn = $5, evidence = $6, steps = $7,
        model = nullif($8, ''), tokens = tokens + $9, ms = $10, try_at = coalesce($11, try_at), finished_at = CASE WHEN $2 = 'waiting' THEN NULL ELSE $12::timestamptz END WHERE id = $1 AND status = 'working'`,
      [c.id, status, more.cause ?? null, more.en ?? null, more.bn ?? null, more.evidence ?? [], JSON.stringify(steps), name, tokens, Date.now() - began, more.tryAt ?? null, now()]);
    try {
      const ask = async (turns: ChatTurn[], maxTokens: number) => {
        const out = await model.ask(turns, { persona: 'generate_variants', socraticHintOnly: false, subject: c.subject_code, maxTokens, temperature: 0.05 }, { kind: 'mistakes', userId: c.user_id, limitMs: LIMIT_MS });
        tokens += (out.inputTokens ?? 0) + (out.outputTokens ?? 0); name = out.adapter ?? out.model; return out;
      };
      const out = await ask(causeTurns(items), LONGEST); const read = readCause(out.text, items); let found: Found | null = null;
      steps.push(step('asked', { ms: out.latencyMs, model: name, said: 'cause' in read ? read.cause : 'unsure' in read ? 'unsure' : 'refused', ...('problem' in read ? { problem: read.problem } : {}) }));
      if ('cause' in read) {
        const test = await ask(predictTurns(items, read), 150); const hits = readPrediction(test.text, items); found = proven(read, hits);
        steps.push(step('predicted', { ms: test.latencyMs, model: name, right: hits?.length ?? 0, of: items.length }));
      }
      steps.push(step(found ? 'proven' : 'not_shown'));
      if (found) await save('found', { cause: found.cause, en: found.en, bn: found.bn, evidence: found.questions.map((n) => items[n - 1]!.questionId) }); else await save('unsure');
    } catch (e) {
      if (!(e instanceof ModelError)) app.log.error({ err: e }, 'mistake check failed');
      steps.push(step('no_answer', { reason: e instanceof ModelError ? e.reason : 'server_error' }));
      if (c.tries + 1 >= TRIES) await save('failed'); else await save('waiting', { tryAt: new Date(now().getTime() + 5 * 60_000 * (c.tries + 1)) });
    }
    return true;
  }
  /** Works through the queue until the returned function is called. */
  function start(everyMs = 5_000) {
    let stopped = false;
    void (async () => {
      while (!stopped) {
        let did = false;
        try { did = await work(); } catch (err) { app.log.error({ err }, 'mistake checks stopped for a moment'); }
        if (!did && !stopped) await new Promise((r) => setTimeout(r, everyMs).unref());
      }
    })();
    return () => { stopped = true; };
  }

  const shown = (r: any) => ({ id: r.id, topicId: r.topic_id, subjectCode: r.subject_code, status: r.status === 'working' ? 'waiting' : r.status === 'failed' ? 'unsure' : r.status, mistakes: jsonOf(r.items).length,
    cause: r.cause, text: r.en ? { en: r.en, bn: r.bn } : null, evidence: r.evidence, closed: r.closed, fixedAt: r.fixed_at, at: r.finished_at ?? r.created_at });
  /** What was found in the learner's own mistakes, one per topic. A reason they said is not theirs stays away until there are new mistakes. */
  app.get('/api/v2/ai/mistake-checks', async (req, reply) => {
    const me = user(req); reply.header('cache-control', 'no-store');
    const { rows } = await db.query<any>(`SELECT * FROM mistake_checks WHERE user_id = $1 AND replaced_at IS NULL AND denied_at IS NULL ORDER BY fixed_at NULLS FIRST, coalesce(finished_at, created_at) DESC LIMIT 50`, [me.userId]);
    return { items: rows.map(shown) };
  });
  app.post('/api/v2/ai/mistake-checks/:id/not-mine', async (req) => {
    const me = user(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { rows: [r] } = await db.query<any>(`UPDATE mistake_checks SET denied_at = coalesce(denied_at, $3), steps = CASE WHEN denied_at IS NULL THEN steps || $4::jsonb ELSE steps END WHERE id = $1 AND user_id = $2 AND status = 'found' RETURNING id`,
      [id, me.userId, now(), JSON.stringify([step('denied')])]);
    if (!r) throw notFound('check');
    return { id: r.id, denied: true };
  });

  /** For the "AI at work" page: every check with its steps. No learner is named; the questions and choices are shown, for they are the work. */
  app.get('/api/v2/management/ai/mistake-checks', async (req) => {
    requirePermission(req, 'audit', 'admin', 'super_admin', 'content_lead', 'analyst');
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(100).default(30) }).parse(req.query);
    const [{ rows }, { rows: [n] }] = await Promise.all([db.query<any>(`SELECT * FROM mistake_checks ORDER BY created_at DESC LIMIT $1`, [limit]),
      db.query<any>(`SELECT count(*)::int "checks", count(*) FILTER (WHERE status = 'found')::int found, count(*) FILTER (WHERE status = 'unsure')::int unsure, count(*) FILTER (WHERE status = 'failed')::int failed,
        count(*) FILTER (WHERE status IN ('waiting', 'working') AND replaced_at IS NULL)::int waiting, count(*) FILTER (WHERE fixed_at IS NOT NULL)::int fixed, count(*) FILTER (WHERE denied_at IS NOT NULL)::int denied FROM mistake_checks`)]);
    return { totals: n, items: rows.map((r) => ({ id: r.id, topicId: r.topic_id, subjectCode: r.subject_code, status: r.status, cause: r.cause, text: r.en ? { en: r.en, bn: r.bn } : null, evidence: r.evidence, closed: r.closed,
      questions: jsonOf(r.items), steps: jsonOf(r.steps), model: r.model, tokens: r.tokens, ms: r.ms, createdAt: r.created_at, finishedAt: r.finished_at, fixedAt: r.fixed_at, deniedAt: r.denied_at, replaced: !!r.replaced_at })) };
  });

  /** Bhaiya's answer when a learner asks about themselves: only what was found in their own mistakes, without a reason they said is not theirs. */
  async function about(userId: string, question: string): Promise<string | null> {
    if (aboutLearner(question, []) === null) return null;
    const { rows } = await db.query<any>(`SELECT subject_code, status, items, en, bn, evidence, closed, fixed_at FROM mistake_checks WHERE user_id = $1 AND replaced_at IS NULL AND denied_at IS NULL
      ORDER BY fixed_at NULLS FIRST, (status = 'found') DESC, coalesce(finished_at, created_at) DESC LIMIT 5`, [userId]);
    return aboutLearner(question, rows.map((r) => { const items: Missed[] = jsonOf(r.items); const found = r.status === 'found';
      return { subject: r.subject_code, mistakes: items.length, example: (items.find((i) => r.evidence.includes(i.questionId)) ?? items[0]!).stem, reason: found ? { en: r.en, bn: r.bn } : null, closed: r.closed.length, of: r.evidence.length, fixed: !!r.fixed_at }; }));
  }

  return { add, close, work, start, about };
}
