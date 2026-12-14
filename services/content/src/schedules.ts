// Exam categories and repeating schedules. A rule (e.g. "daily live, 9–10 pm, DU blueprint") turns into real exams
// for the next N days, each published like a hand-made one. Every exam draws its paper per learner from the rule's
// blueprint, so publishing checks that the bank can fill every section first; a day that can't is skipped, not faked.
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { audit } from '../../../packages/platform/src/events.ts';
import { requirePermission, notFound, AppError } from '../../../packages/platform/src/http.ts';

const ROLES = ['content_lead', 'admin'] as const;
const SYSTEM = '00000000-0000-0000-0000-000000000000';     // created_by for exams the scheduler makes
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const Rule = z.object({
  categorySlug: z.string().regex(/^[a-z0-9_]{2,40}$/), institutionCode: z.string().regex(/^[A-Z0-9]{2,12}$/).nullish(),
  titleTemplate: z.string().trim().min(3).max(160),           // {date} becomes e.g. "14 Dec 2026"
  cadence: z.enum(['daily', 'weekly']), daysOfWeek: z.array(z.number().int().min(0).max(6)).min(1).max(7).nullish(),
  windowStart: time, windowEnd: time, durationMin: z.number().int().min(5).max(300),
  blueprintCode: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,62}$/), generateDaysAhead: z.number().int().min(1).max(30).default(7),
  isActive: z.boolean().default(true),
}).refine((r) => r.windowEnd > r.windowStart, 'the window must end after it starts')
  .refine((r) => r.cadence === 'daily' || (r.daysOfWeek?.length ?? 0) > 0, 'a weekly rule needs daysOfWeek');

type Publish = (t: Queryable, id: string, opts: { statuses: string[] }) => Promise<unknown>;
/** Dhaka has no daylight saving: a local date and time is always +06:00. */
const dhaka = (date: string, hhmm: string) => `${date}T${hhmm.slice(0, 5)}:00+06:00`;
const dhakaDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Dhaka' }).format(d);
const pretty = (date: string) => new Date(`${date}T12:00:00+06:00`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Dhaka' });

export function schedules(app: FastifyInstance, deps: { db: Db; publish: Publish; now: () => Date }) {
  const { db, publish, now } = deps;

  /** Makes the missing exams for one rule. Returns what it made and what it skipped (and why). */
  async function generate(ruleId: string) {
    const { rows: [r] } = await db.query<any>(`SELECT * FROM exam_schedule_rules WHERE id = $1`, [ruleId]);
    if (!r) throw notFound('schedule');
    const created: string[] = []; const skipped: { date: string; reason: string }[] = [];
    if (!r.is_active) return { created, skipped: [{ date: '', reason: 'paused' }] };
    const today = dhakaDay(now());
    for (let i = 0; i < r.generate_days_ahead; i++) {
      const date = dhakaDay(new Date(new Date(`${today}T12:00:00+06:00`).getTime() + i * 86_400_000));
      const dow = new Date(`${date}T12:00:00+06:00`).getUTCDay();
      if (r.cadence === 'weekly' && !(r.days_of_week as number[]).includes(dow)) continue;
      const opensAt = dhaka(date, String(r.window_start)); const closesAt = dhaka(date, String(r.window_end));
      if (new Date(closesAt) <= now()) continue;
      const { rows: [had] } = await db.query(`SELECT 1 FROM exams WHERE schedule_rule_id = $1 AND occurrence_date = $2`, [r.id, date]);
      if (had) { skipped.push({ date, reason: 'exists' }); continue; }
      try {
        const id = await db.tx(async (t) => {
          const { rows: [live] } = await t.query<any>(`SELECT is_active FROM exam_schedule_rules WHERE id = $1 FOR SHARE`, [r.id]);
          if (!live?.is_active) return null;
          const slug = `${r.category_slug.replace(/_/g, '-')}-${date.replace(/-/g, '')}-${String(r.id).slice(0, 8)}`;
          const { rows: [e] } = await t.query<any>(`INSERT INTO exams (slug, title, category_slug, institution_code, blueprint_code, opens_at, closes_at,
              duration_sec, created_by, schedule_rule_id, occurrence_date) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
            [slug, String(r.title_template).replace('{date}', pretty(date)), r.category_slug, r.institution_code, r.blueprint_code, opensAt, closesAt,
             r.duration_min * 60, SYSTEM, r.id, date]);
          await t.query(`INSERT INTO exam_sections VALUES ($1, 1, 'All')`, [e.id]);
          await publish(t, e.id, { statuses: ['draft'] });
          return e.id as string;
        });
        if (!id) { skipped.push({ date, reason: 'paused' }); break; }
        created.push(id);
      } catch (err: any) {
        skipped.push({ date, reason: err?.code === '23P01' ? 'overlap' : err?.code ?? err?.message ?? 'failed' });     // e.g. not_enough_questions: the day is skipped, not faked
      }
    }
    return { created, skipped };
  }

  /** The background pass: every active rule. Safe to run on several instances (the unique index stops doubles). */
  async function generateAll() {
    const { rows } = await db.query<any>(`SELECT id FROM exam_schedule_rules WHERE is_active`);
    let made = 0;
    for (const r of rows) made += (await generate(r.id).catch(() => ({ created: [] }))).created.length;
    return made;
  }

  app.get('/api/v2/management/exam-categories', async (req) => {
    requirePermission(req, ['exams', 'blueprints', 'stats'], ...ROLES, 'question_setter', 'reviewer', 'support', 'analyst');
    const { rows } = await db.query(`SELECT slug, name, placement, is_ranked, max_attempts, sort_order FROM exam_categories ORDER BY sort_order, name`);
    return { categories: rows };
  });

  app.put('/api/v2/management/exam-categories/:slug', async (req) => {
    const me = requirePermission(req, 'exams', ...ROLES); const slug = z.string().regex(/^[a-z0-9_]{2,40}$/).parse((req.params as any).slug);
    const b = z.object({ name: z.string().trim().min(2).max(80), placement: z.enum(['home_hero', 'arena', 'catalog', 'hidden']),
      isRanked: z.boolean().default(true), maxAttempts: z.number().int().min(1).max(20).default(1), sortOrder: z.number().int().min(0).max(1000).default(0) }).parse(req.body);
    return db.tx(async (t) => {
      await t.query(`INSERT INTO exam_categories (slug, name, placement, is_ranked, max_attempts, sort_order) VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name, placement = EXCLUDED.placement, is_ranked = EXCLUDED.is_ranked,
          max_attempts = EXCLUDED.max_attempts, sort_order = EXCLUDED.sort_order`, [slug, b.name, b.placement, b.isRanked, b.maxAttempts, b.sortOrder]);
      await audit(t, 'content', me.userId, 'exam_category.upsert', 'exam_category', null, { after: { slug, ...b } });
      return { slug };
    });
  });

  app.get('/api/v2/management/exam-schedules', async (req) => {
    requirePermission(req, ['exams', 'stats'], ...ROLES, 'support', 'analyst');
    const { rows } = await db.query(`SELECT r.*, (SELECT count(*)::int FROM exams e WHERE e.schedule_rule_id = r.id) exams_made,
        (SELECT min(e.opens_at) FROM exams e WHERE e.schedule_rule_id = r.id AND e.opens_at > $1) next_opens_at
      FROM exam_schedule_rules r ORDER BY r.is_active DESC, r.window_start`, [now()]);
    return { schedules: rows };
  });

  const writeRule = async (t: Queryable, id: string | null, b: z.infer<typeof Rule>) => {
    const args = [b.categorySlug, b.institutionCode ?? null, b.titleTemplate, b.cadence, b.cadence === 'weekly' ? b.daysOfWeek : null,
      b.windowStart, b.windowEnd, b.durationMin, b.blueprintCode, b.generateDaysAhead, b.isActive];
    const { rows: [r] } = id
      ? await t.query<any>(`UPDATE exam_schedule_rules SET category_slug = $2, institution_code = $3, title_template = $4, cadence = $5, days_of_week = $6,
          window_start = $7, window_end = $8, duration_min = $9, blueprint_code = $10, generate_days_ahead = $11, is_active = $12 WHERE id = $1 RETURNING id`, [id, ...args])
      : await t.query<any>(`INSERT INTO exam_schedule_rules (category_slug, institution_code, title_template, cadence, days_of_week, window_start, window_end,
          duration_min, blueprint_code, generate_days_ahead, is_active) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`, args);
    if (!r) throw notFound('schedule');
    return r.id as string;
  };
  const checkRefs = async (b: z.infer<typeof Rule>) => {
    const { rows: [ok] } = await db.query<any>(`SELECT (SELECT count(*) FROM exam_categories WHERE slug = $1)::int c, (SELECT count(*) FROM blueprints WHERE code = $2 AND is_active)::int b`,
      [b.categorySlug, b.blueprintCode]);
    if (!ok.c) throw new AppError(400, 'unknown_category', 'no such exam category');
    if (!ok.b) throw new AppError(400, 'unknown_blueprint', 'no such active blueprint');
  };

  app.post('/api/v2/management/exam-schedules', async (req, reply) => {
    const me = requirePermission(req, 'exams', ...ROLES); const b = Rule.parse(req.body); await checkRefs(b);
    const id = await db.tx(async (t) => { const id = await writeRule(t, null, b); await audit(t, 'content', me.userId, 'exam_schedule.create', 'exam_schedule', id, { after: b }); return id; });
    return reply.status(201).send({ id });
  });

  /** Changes apply to exams made from now on; exams already published keep their window (reschedule those one by one). */
  app.put('/api/v2/management/exam-schedules/:id', async (req) => {
    const me = requirePermission(req, 'exams', ...ROLES); const { id } = z.object({ id: z.string().uuid() }).parse(req.params); const b = Rule.parse(req.body); await checkRefs(b);
    return db.tx(async (t) => { await writeRule(t, id, b); await audit(t, 'content', me.userId, 'exam_schedule.update', 'exam_schedule', id, { after: b }); return { id }; });
  });

  app.post('/api/v2/management/exam-schedules/:id/pause', async (req) => {
    const me = requirePermission(req, 'exams', ...ROLES); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { paused } = z.object({ paused: z.boolean() }).parse(req.body);
    return db.tx(async (t) => {
      const { rows } = await t.query(`UPDATE exam_schedule_rules SET is_active = $2 WHERE id = $1 RETURNING id`, [id, !paused]);
      if (!rows.length) throw notFound('schedule');
      await audit(t, 'content', me.userId, paused ? 'exam_schedule.pause' : 'exam_schedule.resume', 'exam_schedule', id, {});
      return { id, isActive: !paused };
    });
  });

  app.post('/api/v2/management/exam-schedules/:id/generate', async (req) => {
    const me = requirePermission(req, 'exams', ...ROLES); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const out = await generate(id);
    await db.tx((t) => audit(t, 'content', me.userId, 'exam_schedule.generate', 'exam_schedule', id, { after: { created: out.created.length, skipped: out.skipped.length } }));
    return out;
  });

  /** Everything on the calendar between two days (default: the next 14), drafts included for staff. */
  app.get('/api/v2/management/exam-calendar', async (req) => {
    requirePermission(req, ['exams', 'blueprints', 'stats'], ...ROLES, 'question_setter', 'reviewer', 'support', 'analyst');
    const f = z.object({ from: z.string().datetime({ offset: true }).optional(), to: z.string().datetime({ offset: true }).optional() }).parse(req.query);
    const from = f.from ?? now().toISOString(); const to = f.to ?? new Date(new Date(from).getTime() + 14 * 86_400_000).toISOString();
    if (new Date(to) <= new Date(from) || new Date(to).getTime() - new Date(from).getTime() > 92 * 86_400_000) throw new AppError(400, 'bad_range', 'choose up to 92 days, with to after from');
    const { rows } = await db.query(`SELECT e.id, e.slug, e.title, e.category_slug, e.institution_code, e.status, e.opens_at, e.closes_at, e.duration_sec,
        e.schedule_rule_id, e.blueprint_code FROM exams e WHERE e.opens_at < $2 AND e.closes_at > $1 ORDER BY e.opens_at`, [from, to]);
    return { from, to, exams: rows };
  });

  return { generateAll };
}
