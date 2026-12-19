// ai service: Socratic tutor + "Bhaiya" mentor chat over a self-hosted model fleet, with daily quotas.
// Lesson from the simulation applied: no DB connection or transaction is held while waiting on the model.
import { z } from 'zod';
import type { Db } from '../../../packages/platform/src/db.ts';
import { consumeOnce, audit, type Bus, type EventEnvelope } from '../../../packages/platform/src/events.ts';
import { buildApp, user, staff, notFound, conflict, AppError, type Verifier } from '../../../packages/platform/src/http.ts';
import { Topics, UserDeleted, BattleTopics, EntitlementChanged } from '../../../packages/platform/src/contracts.ts';
import { AiMetricsTracker, evaluateHandover, toPrometheusText, type HandoverDecision } from './telemetry.ts';
import { diagnoseMistakePrerequisites, expandGraphQuery } from './graph.ts';

export interface ChatTurn { role: 'system' | 'user' | 'assistant'; content: string }
export interface LlmContext {
  persona?: 'tutor' | 'bhaiya_mentor' | 'generate_variants';
  socraticHintOnly?: boolean;
  turnCount?: number;
  subject?: string;
}
export interface Completion {
  text: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  adapter?: string;
  verificationPassed?: boolean;
  leakDetected?: boolean;
  handover?: Partial<HandoverDecision>;
}
export type Llm = (node: { id: string; baseUrl: string }, turns: ChatTurn[], signal: AbortSignal, ctx?: LlmContext) => Promise<Completion>;

/** Ollama-compatible /api/chat client (the lab-PC fleet). */
export const ollamaLlm = (model: string): Llm => async (node, turns, signal) => {
  const r = await fetch(new URL('/api/chat', node.baseUrl), { method: 'POST', signal, headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: turns, stream: false, options: { temperature: 0.3 } }) });
  if (!r.ok) throw new Error(`node ${node.id} returned ${r.status}`);
  const j: any = await r.json();
  return { text: String(j.message?.content ?? ''), model, inputTokens: j.prompt_eval_count, outputTokens: j.eval_count };
};

/** Modal.com OpenAI-compatible Multi-LoRA client (rxxeron/prep404-ai). */
export const modalLlm = (opts: { baseUrl: string; token?: string; model?: string }): Llm => async (_node, turns, signal, ctx) => {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const r = await fetch(new URL('/v1/chat/completions', opts.baseUrl), {
    method: 'POST',
    signal,
    headers,
    body: JSON.stringify({
      model: opts.model ?? 'prep404-auto',
      messages: turns,
      temperature: 0.3,
      persona: ctx?.persona ?? 'tutor',
      subject: ctx?.subject ?? '',
      socratic_hint_only: ctx?.socraticHintOnly ?? (ctx?.persona === 'tutor'),
      turn_count: ctx?.turnCount ?? 1,
    }),
  });
  if (!r.ok) throw new Error(`modal returned ${r.status}`);
  const j: any = await r.json();
  const text = String(j.choices?.[0]?.message?.content ?? '');
  const meta = j.prep404_meta ?? {};
  const rawHandover = meta.handover;
  const handover: Partial<HandoverDecision> | undefined = rawHandover
    ? {
        recommended: Boolean(rawHandover.recommended),
        reason: rawHandover.reason,
        priority: rawHandover.priority,
        targetRoute: rawHandover.target_route === '/support' ? '/support' : '/mentors',
        prefillSummary: rawHandover.prefill_summary,
      }
    : undefined;
  return {
    text,
    model: String(j.model ?? opts.model ?? 'prep404-auto'),
    inputTokens: j.usage?.prompt_tokens,
    outputTokens: j.usage?.completion_tokens,
    adapter: typeof meta.adapter === 'string' ? meta.adapter : undefined,
    verificationPassed: typeof meta.verification_passed === 'boolean' ? meta.verification_passed : undefined,
    leakDetected: typeof meta.leak_detected === 'boolean' ? meta.leak_detected : undefined,
    handover,
  };
};

const PROMPTS = {
  tutor: 'You are a Socratic tutor for Bangladeshi university admission candidates (HSC level). Never state the final answer outright. ' +
    'Diagnose the misconception, then guide with one question or hint at a time. Use LaTeX ($...$) for maths. Reply in the language the learner uses (Bangla or English).',
  bhaiya_mentor: 'You are "Bhaiya", a supportive senior student mentoring an admission candidate on study planning, stress and exam strategy. ' +
    'Be warm, concrete and brief. Never mock low marks. Do not invent admission dates; say "TBA" if unknown.',
} as const;
const LIMITS = { free: 10, ai_tutor: 200 };                 // requests per Asia/Dhaka day
const HISTORY = 12;                                         // turns sent to the model

export function createAi(deps: { db: Db; bus: Bus; verify: Verifier; llm: Llm; modal?: { baseUrl: string; llm: Llm }; timeoutMs?: number; now?: () => Date }) {
  const { db } = deps; const now = deps.now ?? (() => new Date()); const app = buildApp('ai', deps.verify);
  const metrics = new AiMetricsTracker(500);
  const day = () => new Date(now().getTime() + 6 * 3_600_000).toISOString().slice(0, 10);

  async function limitFor(userId: string) {
    // the AI feature's own end time; snapshots from before per-feature coverage fall back to the overall end
    const { rows: [e] } = await db.query<any>(`SELECT features, valid_until, coverage FROM entitlements WHERE user_id = $1`, [userId]);
    const cov = typeof e?.coverage === 'string' ? JSON.parse(e.coverage) : e?.coverage ?? {};
    const until = cov.ai_tutor ?? (e?.features.includes('ai_tutor') ? e.valid_until : null);
    return until && new Date(until) > now() ? LIMITS.ai_tutor : LIMITS.free;
  }

  /** Try Modal primary (when configured) then fleet nodes in priority order; first healthy answer wins. */
  async function complete(turns: ChatTurn[], ctx?: LlmContext) {
    const persona = ctx?.persona ?? 'tutor';
    if (deps.modal) {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), deps.timeoutMs ?? 60_000); const started = Date.now();
      try {
        const out = await deps.modal.llm({ id: 'modal-primary', baseUrl: deps.modal.baseUrl }, turns, ctl.signal, ctx);
        if (!out.text.trim()) throw new Error('empty completion');
        return { ...out, provider: 'modal' as const, nodeId: 'modal-primary', latencyMs: Date.now() - started };
      } catch (err: any) {
        const latencyMs = Date.now() - started;
        app.log.warn({ event: 'ai.provider_error', provider: 'modal', nodeId: 'modal-primary', persona, latencyMs, err: err?.message ?? String(err) }, 'modal primary failed, falling back to fleet');
      } finally { clearTimeout(t); }
    }
    const { rows: nodes } = await db.query<any>(`SELECT id, base_url FROM fleet_nodes WHERE is_active ORDER BY priority DESC, last_ok_at DESC NULLS LAST`);
    for (const n of nodes) {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), deps.timeoutMs ?? 60_000); const started = Date.now();
      try {
        const out = await deps.llm({ id: n.id, baseUrl: n.base_url }, turns, ctl.signal, ctx);
        if (!out.text.trim()) throw new Error('empty completion');
        await db.query(`UPDATE fleet_nodes SET last_ok_at = now() WHERE id = $1`, [n.id]);
        return { ...out, provider: 'fleet' as const, nodeId: n.id as string, latencyMs: Date.now() - started };
      } catch (err: any) {
        app.log.warn({ event: 'ai.provider_error', provider: 'fleet', nodeId: n.id, persona, latencyMs: Date.now() - started, err: err?.message ?? String(err) }, 'fleet node failed');
      } finally { clearTimeout(t); }
    }
    throw new AppError(503, 'ai_unavailable', 'the tutor is busy, please try again shortly', { 'retry-after': '30' });
  }

  app.post('/api/v2/ai/conversations', async (req, reply) => {
    const me = user(req);
    const b = z.object({ persona: z.enum(['tutor', 'bhaiya_mentor']), questionId: z.string().uuid().optional(),
      questionVersion: z.number().int().min(1).optional() }).parse(req.body);   // the version the learner is looking at, when known
    const { rows: [c] } = await db.query<any>(`INSERT INTO conversations (user_id, persona, question_id, question_version) VALUES ($1, $2, $3, $4) RETURNING id`,
      [me.userId, b.persona, b.questionId ?? null, b.questionId ? b.questionVersion ?? null : null]);
    return reply.status(201).send({ conversationId: c.id });
  });

  app.post('/api/v2/ai/conversations/:id/messages', async (req) => {
    const me = user(req); const { id } = req.params as { id: string };
    const { body } = z.object({ body: z.string().trim().min(1).max(4_000) }).parse(req.body);
    const { rows: [c] } = await db.query<any>(`SELECT persona FROM conversations WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`, [id, me.userId]);
    if (!c) throw notFound('conversation');
    // the day is read once: a call that crosses midnight is charged, refunded and metered on the day it started
    const d = day();
    const limit = await limitFor(me.userId);
    // reservation + the learner's message + the history read commit together (atomic quota: only while under the limit)
    const pre = await db.tx(async (t) => {
      const { rows: q } = await t.query(`INSERT INTO usage_daily (user_id, day, requests) VALUES ($1, $2, 1)
        ON CONFLICT (user_id, day) DO UPDATE SET requests = usage_daily.requests + 1 WHERE usage_daily.requests < $3 RETURNING requests`, [me.userId, d, limit]);
      if (!q.length) throw new AppError(429, 'quota_exceeded', `daily limit of ${limit} messages reached`);
      await t.query(`INSERT INTO messages (conversation_id, role, body) VALUES ($1, 'user', $2)`, [id, body]);
      const { rows: hist } = await t.query<any>(`SELECT role, body FROM (SELECT id, role, body FROM messages WHERE conversation_id = $1 ORDER BY id DESC LIMIT $2) t ORDER BY id`, [id, HISTORY]);
      return { used: Number((q[0] as any).requests), hist };
    });
    // the model call runs outside any transaction; any failure after the reservation gives the request back
    const turnCount = pre.hist.filter((h: any) => h.role === 'user').length;
    const reqStarted = Date.now();
    try {
      const out = await complete(
        [{ role: 'system', content: PROMPTS[c.persona as keyof typeof PROMPTS] }, ...pre.hist.map((h: any) => ({ role: h.role, content: h.body }))],
        { persona: c.persona, socraticHintOnly: c.persona === 'tutor', turnCount },
      );
      const handover = evaluateHandover({
        userText: body,
        persona: c.persona,
        turnCount,
        verificationPassed: out.verificationPassed,
        upstream: out.handover,
      });
      const outcome = out.verificationPassed === false ? 'verification_failed' : 'ok';
      metrics.record({
        at: now().toISOString(),
        provider: out.provider,
        nodeId: out.nodeId,
        persona: c.persona,
        adapter: out.adapter ?? out.model,
        outcome,
        errorCode: outcome === 'ok' ? '' : 'verification_failed',
        latencyMs: out.latencyMs,
        handoverRecommended: handover.recommended,
        handoverReason: handover.reason,
      });
      app.log.info({
        event: 'ai.request',
        provider: out.provider,
        nodeId: out.nodeId,
        persona: c.persona,
        adapter: out.adapter ?? out.model,
        outcome,
        latencyMs: out.latencyMs,
        inputTokens: out.inputTokens ?? 0,
        outputTokens: out.outputTokens ?? 0,
        turnCount,
        handoverRecommended: handover.recommended,
        handoverReason: handover.reason,
      }, 'ai chat completed');
      const { rows: [m] } = await db.query<any>(`INSERT INTO messages (conversation_id, role, body, model, node_id, input_tokens, output_tokens, latency_ms)
        VALUES ($1, 'assistant', $2, $3, $4, $5, $6, $7) RETURNING id`, [id, out.text, out.model, out.provider === 'fleet' ? out.nodeId : null, out.inputTokens ?? null, out.outputTokens ?? null, out.latencyMs]);
      await db.query(`UPDATE usage_daily SET tokens = tokens + $3 WHERE user_id = $1 AND day = $2`, [me.userId, d, (out.inputTokens ?? 0) + (out.outputTokens ?? 0)])
        .catch((err) => app.log.warn({ err }, 'token count not recorded'));
      return { messageId: m.id, reply: out.text, remainingToday: limit - pre.used, handover };
    } catch (e: any) {
      const latencyMs = Date.now() - reqStarted;
      const handover = evaluateHandover({ userText: body, persona: c.persona, turnCount, runtimeError: true });
      metrics.record({
        at: now().toISOString(),
        provider: deps.modal ? 'modal' : 'fleet',
        nodeId: 'none',
        persona: c.persona,
        adapter: 'none',
        outcome: 'error',
        errorCode: String(e?.code ?? e?.name ?? 'ai_error'),
        latencyMs,
        handoverRecommended: handover.recommended,
        handoverReason: handover.reason,
      });
      app.log.error({
        event: 'ai.request',
        provider: deps.modal ? 'modal' : 'fleet',
        persona: c.persona,
        outcome: 'error',
        errorCode: String(e?.code ?? e?.name ?? 'ai_error'),
        latencyMs,
        turnCount,
        handoverRecommended: handover.recommended,
        handoverReason: handover.reason,
      }, 'ai chat failed');
      await db.query(`UPDATE usage_daily SET requests = greatest(requests - 1, 0) WHERE user_id = $1 AND day = $2`, [me.userId, d])
        .catch((err) => app.log.error({ err }, 'quota refund failed'));
      throw e;
    }
  });

  app.get('/api/v2/ai/conversations/:id', async (req) => {
    const me = user(req); const { id } = req.params as { id: string };
    const { rows: [c] } = await db.query<any>(`SELECT id, persona, question_id, created_at FROM conversations WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`, [id, me.userId]);
    if (!c) throw notFound('conversation');
    // the newest 200, oldest first; `before` (a message id) pages back through older ones
    const { before } = z.object({ before: z.coerce.number().int().positive().optional() }).parse(req.query);
    const { rows } = await db.query<any>(`SELECT * FROM (SELECT id, role, body, feedback, at FROM messages WHERE conversation_id = $1 AND ($2::bigint IS NULL OR id < $2)
      ORDER BY id DESC LIMIT 201) t ORDER BY id`, [id, before ?? null]);
    const more = rows.length > 200; const messages = more ? rows.slice(1) : rows;
    return { ...c, messages, olderBefore: more ? Number(messages[0].id) : null };
  });

  /** Newest first, with the last message as a preview. Keyset paging on (last activity, id). */
  app.get('/api/v2/ai/conversations', async (req) => {
    const me = user(req);
    // the cursor holds both ordering keys (time as stored, microseconds, and the id), so equal times never drop a row
    const f = z.object({ limit: z.coerce.number().int().min(1).max(50).default(20), before: z.string().max(200).optional() }).parse(req.query);
    let bAt: string | null = null, bId: string | null = null;
    if (f.before) {
      const [a, i] = Buffer.from(f.before, 'base64url').toString().split('|');
      if (!a || !z.string().uuid().safeParse(i).success || Number.isNaN(Date.parse(a))) throw new AppError(400, 'bad_cursor', 'invalid cursor');
      bAt = a; bId = i;
    }
    const { rows } = await db.query<any>(`SELECT * FROM (SELECT c.id, c.persona, c.question_id, c.created_at, l.body last_body, l.role last_role,
        coalesce(l.at, c.created_at) last_at, coalesce(l.at, c.created_at)::text cursor_at, (SELECT count(*)::int FROM messages m WHERE m.conversation_id = c.id) messages
      FROM conversations c
      LEFT JOIN LATERAL (SELECT body, role, at FROM messages m WHERE m.conversation_id = c.id ORDER BY m.id DESC LIMIT 1) l ON true
      WHERE c.user_id = $1 AND c.deleted_at IS NULL) x
      WHERE ($2::timestamptz IS NULL OR (x.last_at, x.id) < ($2::timestamptz, $3::uuid))
      ORDER BY x.last_at DESC, x.id DESC LIMIT $4`, [me.userId, bAt, bId, f.limit]);
    const items = rows.map((r) => ({ id: r.id, persona: r.persona, questionId: r.question_id, createdAt: r.created_at, lastAt: r.last_at,
      messages: r.messages, preview: r.last_body ? { role: r.last_role, text: String(r.last_body).slice(0, 140) } : null }));
    const last = rows.at(-1);
    return { items, next: items.length === f.limit ? Buffer.from(`${last.cursor_at}|${last.id}`).toString('base64url') : null };
  });

  /** Soft delete: gone for the learner; kept so reported replies can still be moderated. Account deletion removes it for real. */
  app.delete('/api/v2/ai/conversations/:id', async (req, reply) => {
    const me = user(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { rows } = await db.query(`UPDATE conversations SET deleted_at = now() WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL RETURNING id`, [id, me.userId]);
    if (!rows.length) throw notFound('conversation');
    return reply.status(204).send();
  });

  /** Thumbs up/down on an assistant reply; sending the same value again is a no-op, null clears it. */
  app.post('/api/v2/ai/messages/:id/feedback', async (req) => {
    const me = user(req); const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.params);
    const { feedback } = z.object({ feedback: z.enum(['up', 'down']).nullable() }).parse(req.body);
    const { rows } = await db.query(`UPDATE messages m SET feedback = $3 FROM conversations c
      WHERE m.id = $1 AND c.id = m.conversation_id AND c.user_id = $2 AND c.deleted_at IS NULL AND m.role = 'assistant' RETURNING m.id, m.feedback`,
      [id, me.userId, feedback]);
    if (!rows.length) throw notFound('reply');
    return { messageId: Number(rows[0].id), feedback: rows[0].feedback };
  });

  app.post('/api/v2/ai/messages/:id/report', async (req, reply) => {
    const me = user(req); const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.params);
    const { reason } = z.object({ reason: z.string().min(3).max(500) }).parse(req.body);
    const { rows: [m] } = await db.query(`SELECT m.id FROM messages m JOIN conversations c ON c.id = m.conversation_id
      WHERE m.id = $1 AND c.user_id = $2 AND m.role = 'assistant'`, [id, me.userId]);
    if (!m) throw notFound('reply');                                              // was a silent "reported: true"
    const { rows } = await db.query(`INSERT INTO response_reports (message_id, user_id, reason) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING id`, [id, me.userId, reason]);
    return reply.status(rows.length ? 201 : 200).send({ reported: true });
  });

  app.get('/api/v2/ai/fleet/status', async () => {
    const { rows: [s] } = await db.query<any>(`SELECT count(*) FILTER (WHERE is_active AND last_ok_at > now() - interval '5 minutes')::int healthy FROM fleet_nodes`);
    const snap = metrics.snapshot();
    const modalReady = Boolean(deps.modal) && !snap.degraded;
    return { available: modalReady || s.healthy > 0 };       // no node URLs are exposed publicly
  });

  /** Fleet nodes with health + rolling AI telemetry metrics, for the admin panel. Base URLs are shown to staff only. */
  app.get('/api/v2/management/ai/fleet', async (req) => {
    staff(req, 'admin', 'super_admin');
    const { rows } = await db.query(`SELECT id, base_url, priority, is_active, last_ok_at,
        (is_active AND last_ok_at > $1::timestamptz - interval '5 minutes') healthy FROM fleet_nodes ORDER BY priority DESC, id`, [now()]);
    const snap = metrics.snapshot();
    return {
      nodes: rows,
      modalConfigured: Boolean(deps.modal),
      available: (Boolean(deps.modal) && !snap.degraded) || rows.some((r: any) => r.healthy),
      metrics: snap,
    };
  });

  /** Rolling AI harness telemetry: error rate, failure rate, handover rate, p50/p95 latency, degraded state. */
  app.get('/api/v2/management/ai/metrics', async (req) => {
    staff(req, 'admin', 'super_admin', 'support', 'content_lead');
    return {
      modalConfigured: Boolean(deps.modal),
      ...metrics.snapshot(),
    };
  });

  /** Internal Prometheus scrape endpoint (Docker network only; never exposed publicly by nginx). */
  app.get('/metrics', async (_req, reply) => {
    return reply.type('text/plain; version=0.0.4; charset=utf-8').send(toPrometheusText(metrics.snapshot()));
  });

  /** Staff-authenticated Prometheus exposition endpoint via gateway. */
  app.get('/api/v2/management/ai/prometheus', async (req, reply) => {
    staff(req, 'admin', 'super_admin', 'support', 'analyst');
    return reply.type('text/plain; version=0.0.4; charset=utf-8').send(toPrometheusText(metrics.snapshot()));
  });

  /** Graph RAG query expansion over syllabus neighbours and prerequisites. */
  app.post('/api/v2/ai/graph/expand', async (req) => {
    user(req);
    const b = z.object({
      query: z.string().trim().min(2).max(1000),
      subject: z.string().trim().max(80).optional(),
      maxHops: z.number().int().min(1).max(3).default(2),
    }).parse(req.body);
    return expandGraphQuery(b.query, b.subject ?? '', b.maxHops);
  });

  /** Mistake Vault Graph RAG: recommend foundational prerequisite topics for missed topics. */
  app.post('/api/v2/ai/graph/prerequisites', async (req) => {
    user(req);
    const b = z.object({
      missedTopics: z.array(z.string().trim().min(2).max(200)).min(1).max(20),
      maxHops: z.number().int().min(1).max(3).default(2),
    }).parse(req.body);
    return { prerequisites: diagnoseMistakePrerequisites(b.missedTopics, b.maxHops) };
  });

  /** Drafts of new questions modelled on a seed question, written by the fleet model. Nothing is saved here: a setter
   *  edits a draft and submits it through content, where it goes to review like any other question. */
  app.post('/api/v2/management/ai/generate-variants', async (req) => {
    const me = staff(req, 'question_setter', 'content_lead', 'reviewer');
    const b = z.object({ seedStem: z.string().trim().min(5).max(4000), seedOptions: z.array(z.string().max(500)).max(6).optional(),
      subjectName: z.string().trim().max(80).optional(), difficulty: z.enum(['easy', 'medium', 'hard']).default('medium'),
      count: z.number().int().min(1).max(5).default(3), language: z.enum(['bn', 'en', 'mixed']).default('mixed') }).parse(req.body);
    const prompt = [
      `Write ${b.count} new multiple-choice questions for Bangladeshi university admission tests, modelled on the seed question below.`,
      `Each must test the same idea with different numbers or context, at ${b.difficulty} difficulty${b.subjectName ? `, subject ${b.subjectName}` : ''}.`,
      `Language: ${b.language === 'bn' ? 'Bangla' : b.language === 'en' ? 'English' : 'same as the seed'}. Use LaTeX between $ signs for maths.`,
      'Each question has exactly 4 options and exactly one correct option. Work the answer out before writing it.',
      'Reply with JSON only: {"variants":[{"stem":"...","options":[{"body":"...","isCorrect":true},...],"explanation":"..."}]}',
      '', 'Seed question:', b.seedStem, ...(b.seedOptions?.length ? ['Seed options:', ...b.seedOptions.map((o, i) => `${String.fromCharCode(65 + i)}. ${o}`)] : []),
    ].join('\n');
    const out = await complete([{ role: 'user', content: prompt }] as any);
    const Variant = z.object({ stem: z.string().min(5).max(4000), explanation: z.string().max(4000).default(''),
      options: z.array(z.object({ body: z.string().min(1).max(500), isCorrect: z.boolean() })).length(4) })
      .refine((v) => v.options.filter((o) => o.isCorrect).length === 1);
    let raw: unknown = null;
    try { const i = out.text.indexOf('{'), j = out.text.lastIndexOf('}'); raw = i >= 0 && j > i ? JSON.parse(out.text.slice(i, j + 1)) : null; } catch { raw = null; }
    const list = Array.isArray((raw as any)?.variants) ? (raw as any).variants : [];
    const variants = list.map((v: unknown) => Variant.safeParse(v)).filter((r: any) => r.success).map((r: any) => r.data).slice(0, b.count);
    await db.tx((q) => audit(q, 'ai', me.userId, 'ai.generate_variants', 'question', null, { after: { asked: b.count, valid: variants.length, node: out.nodeId } }));
    if (!variants.length) throw new AppError(502, 'bad_model_output', 'the model did not return usable questions; try again');
    return { variants, dropped: list.length - variants.length, model: out.model };
  });

  async function onEvent(e: EventEnvelope) {
    await consumeOnce(db, e, async (env, q) => {
      if (env.topic === BattleTopics.entitlementChanged) {
        const p = EntitlementChanged.parse(env.payload);
        await q.query(`INSERT INTO entitlements (user_id, features, valid_until, coverage, revision) VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (user_id) DO UPDATE SET features = EXCLUDED.features, valid_until = EXCLUDED.valid_until, coverage = EXCLUDED.coverage,
            revision = EXCLUDED.revision WHERE entitlements.revision < EXCLUDED.revision`, [p.userId, p.features, p.validUntil, JSON.stringify(p.coverage), p.revision]);
      } else if (env.topic === Topics.userDeleted) {
        const { userId } = UserDeleted.parse(env.payload);
        await q.query(`DELETE FROM conversations WHERE user_id = $1`, [userId]);   // cascades to messages + reports
        await q.query(`DELETE FROM usage_daily WHERE user_id = $1`, [userId]);
        await q.query(`DELETE FROM entitlements WHERE user_id = $1`, [userId]);
      }
    });
  }
  deps.bus.subscribe('ai', [BattleTopics.entitlementChanged, Topics.userDeleted], onEvent);
  // ---------- moderation of reported AI replies ----------
  app.get('/api/v2/management/ai-response-reports', async (req) => {
    staff(req, 'admin', 'content_lead', 'support');
    const f = z.object({ status: z.enum(['open', 'actioned', 'dismissed', 'all']).default('open'),
      limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
    // the learner question that led to the reply is included; the conversation owner is not
    const { rows } = await db.query(`SELECT r.id, r.message_id, r.reason, r.status, r.review_note, r.reviewed_at, r.created_at,
        m.body reply, m.feedback, c.persona, c.question_id,
        (SELECT p.body FROM messages p WHERE p.conversation_id = m.conversation_id AND p.id < m.id AND p.role = 'user' ORDER BY p.id DESC LIMIT 1) prompt,
        (SELECT count(*)::int FROM response_reports o WHERE o.message_id = r.message_id) reports_on_reply
      FROM response_reports r JOIN messages m ON m.id = r.message_id JOIN conversations c ON c.id = m.conversation_id
      WHERE ($1 = 'all' OR r.status = $1) ORDER BY r.created_at LIMIT $2`, [f.status, f.limit]);
    return { items: rows };
  });
  app.post('/api/v2/management/ai-response-reports/:id/review', async (req) => {
    const me = staff(req, 'admin', 'content_lead', 'support'); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({ status: z.enum(['actioned', 'dismissed']), note: z.string().trim().min(3).max(1000) }).parse(req.body);
    return db.tx(async (q) => {
      const { rows: [r] } = await q.query<any>(`UPDATE response_reports SET status = $2, review_note = $3, reviewed_by = $4, reviewed_at = now()
        WHERE id = $1 AND status = 'open' RETURNING id, status, message_id`, [id, b.status, b.note, me.userId]);
      if (!r) throw conflict('not_reviewable', 'report not found or already reviewed');
      await audit(q, 'ai', me.userId, 'ai_report.review', 'ai_response_report', id, { after: { status: b.status, note: b.note } });
      return { id: r.id, status: r.status };
    });
  });

  return { app, onEvent };
}
