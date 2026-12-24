// The panda's events and gifts. Free and streak things need nothing from here: the app reads those from the panda's content.
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { audit } from '../../../packages/platform/src/events.ts';
import { user, requirePermission, AppError } from '../../../packages/platform/src/http.ts';

const COUNTS = ['questions', 'goalDays', 'reviews'] as const;
type Task = { count: (typeof COUNTS)[number]; goal: number };
/** Somebody who finished an event but did not open the app before its end still gets the prize for this long. */
const LATE_DAYS = 60;
const Id = z.string().regex(/^[a-z0-9_]{2,40}$/);
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => { const t = new Date(d + 'T00:00:00Z'); return !Number.isNaN(+t) && t.toISOString().startsWith(d); }, 'not a day');
/** Only a picture: whether the learner has these things is for the app to show, and an unknown one is not drawn. */
const LookIn = z.object({ items: z.record(z.string().regex(/^[a-z]{2,20}$/), Id).refine((i) => Object.keys(i).length <= 10, 'too many things'), room: Id }).strict();
const EventIn = z.object({ nameEn: z.string().trim().min(1).max(60), nameBn: z.string().trim().min(1).max(60), startsOn: Day, endsOn: Day,
  tasks: z.array(z.object({ count: z.enum(COUNTS), goal: z.number().int().min(1).max(5000) }).strict()).min(1).max(3), prize: Id, active: z.boolean().default(true) }).strict()
  .superRefine((e, c) => {
    const days = (Date.parse(e.endsOn) - Date.parse(e.startsOn)) / 86_400_000 + 1; const bad = (message: string) => c.addIssue({ code: 'custom', message });
    if (days < 1 || days > 92) bad('an event lasts 1 to 92 days');
    if (new Set(e.tasks.map((t) => t.count)).size < e.tasks.length) bad('each kind of task only once');
    if (e.tasks.some((t) => t.count === 'goalDays' && t.goal > days)) bad('more goal days than the event has');
  });
const GiftIn = z.object({ thingId: Id, audience: z.enum(['all', 'active', 'users']), activeDays: z.number().int().min(1).max(90).default(7),
  userIds: z.array(z.string().uuid()).max(20_000).optional(), title: z.string().trim().min(1).max(120).default('তোমার পান্ডার জন্য উপহার!'),
  body: z.string().trim().min(1).max(300).default('পান্ডার ঘরে গিয়ে নতুন জিনিসটা পরিয়ে দেখো।') }).strict()
  .refine((g) => g.audience !== 'users' || !!g.userIds?.length, 'a gift for chosen learners needs userIds');

export function pandaRoutes(app: FastifyInstance, deps: { db: Db; now: () => Date; dhakaDay: (d: Date) => string; dailyMinutes: (userId: string) => Promise<number> }) {
  const { db, now, dhakaDay } = deps;
  const tasksOf = (v: Task[] | string): Task[] => (typeof v === 'string' ? JSON.parse(v) : v);
  const eventOut = (e: any) => ({ id: e.id as string, name: { en: e.name_en as string, bn: e.name_bn as string }, startsOn: e.starts_on as string, endsOn: e.ends_on as string, prize: e.prize as string });
  const EVENT = `e.id, e.name_en, e.name_bn, e.starts_on::text starts_on, e.ends_on::text ends_on, e.tasks, e.prize, e.active`;

  /** Running events with the learner's progress, and everything an event or a gift gave them. A finished event gives its prize here:
   *  progress comes from the days already recorded, so study from before the first look counts too. */
  app.get('/api/v2/me/panda', async (req, reply) => {
    const me = user(req); const today = dhakaDay(now()); reply.header('cache-control', 'no-store');
    const { rows } = await db.query<any>(`SELECT ${EVENT}, coalesce(sum(a.questions), 0)::int questions, coalesce(sum(a.reviews), 0)::int reviews,
        count(a.day) FILTER (WHERE a.seconds >= 60 * coalesce(a.goal_min, $3::int))::int "goalDays"
      FROM panda_events e LEFT JOIN daily_activity a ON a.user_id = $1 AND a.day BETWEEN e.starts_on AND e.ends_on
      WHERE e.active AND e.starts_on <= $2::date AND e.ends_on >= $2::date - $4::int GROUP BY e.id ORDER BY e.ends_on, e.id`, [me.userId, today, await deps.dailyMinutes(me.userId), LATE_DAYS]);
    const events = rows.map((e) => { const tasks = tasksOf(e.tasks).map((t) => ({ ...t, done: Math.min(t.goal, e[t.count] as number) })); return { ...eventOut(e), tasks, met: tasks.every((t) => t.done >= t.goal) }; });
    const ownedOf = async (q: Queryable) => (await q.query<any>(`SELECT thing_id, source, event_id, given_at FROM panda_things WHERE user_id = $1 ORDER BY given_at, thing_id`, [me.userId])).rows;
    let owned = await ownedOf(db);
    const { rows: [look] } = await db.query<any>(`SELECT items, room FROM panda_looks WHERE user_id = $1`, [me.userId]);
    const won = events.filter((e) => e.met && !owned.some((o) => o.thing_id === e.prize));
    if (won.length) owned = await db.tx(async (q) => {
      await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('progress-user:' || $1, 0))`, [me.userId]);   // see PUT /me/goal
      const { rows: [gone] } = await q.query(`SELECT 1 FROM deleted_users WHERE user_id = $1`, [me.userId]);
      if (!gone) for (const e of won) await q.query(`INSERT INTO panda_things (user_id, thing_id, source, event_id, given_at) VALUES ($1, $2, 'event', $3, $4) ON CONFLICT DO NOTHING`, [me.userId, e.prize, e.id, now()]);
      return ownedOf(q);
    });
    return { day: today, look: look ? { items: typeof look.items === 'string' ? JSON.parse(look.items) : look.items, room: look.room as string } : null, owned: owned.map((o) => ({ id: o.thing_id as string, from: o.source as string, eventId: o.event_id as string | null, at: o.given_at })),
      // a prize that was given stays given, also when staff ask for more later
      events: events.filter((e) => e.endsOn >= today).map(({ met, ...e }) => ({ ...e, done: met || owned.some((o) => o.event_id === e.id) })) };
  });

  /** What the learner chose for the panda; the last one saved counts. */
  app.put('/api/v2/me/panda/look', async (req) => {
    const me = user(req); const b = LookIn.parse(req.body);
    await db.tx(async (q) => {
      await q.query(`SELECT pg_advisory_xact_lock(hashtextextended('progress-user:' || $1, 0))`, [me.userId]);   // see PUT /me/goal
      const { rows: [gone] } = await q.query(`SELECT 1 FROM deleted_users WHERE user_id = $1`, [me.userId]);
      if (gone) throw new AppError(410, 'account_deleted', 'this account was deleted');
      await q.query(`INSERT INTO panda_looks (user_id, items, room, updated_at) VALUES ($1, $2, $3, $4)
        ON CONFLICT (user_id) DO UPDATE SET items = EXCLUDED.items, room = EXCLUDED.room, updated_at = EXCLUDED.updated_at`, [me.userId, JSON.stringify(b.items), b.room, now()]);
    });
    return { look: b };
  });

  // ---------- staff ----------
  app.get('/api/v2/management/panda/events', async (req) => {
    requirePermission(req, 'exams', 'admin', 'super_admin');
    const { rows } = await db.query<any>(`SELECT ${EVENT}, (SELECT count(*)::int FROM panda_things t WHERE t.event_id = e.id) winners FROM panda_events e ORDER BY e.starts_on DESC, e.id`);
    return { events: rows.map((e) => ({ ...eventOut(e), tasks: tasksOf(e.tasks), active: e.active, winners: e.winners })) };
  });

  /** Makes an event or changes it. `active: false` takes it away; what it gave stays. */
  app.put('/api/v2/management/panda/events/:id', async (req) => {
    const me = requirePermission(req, 'exams', 'admin', 'super_admin'); const { id } = z.object({ id: Id }).parse(req.params); const b = EventIn.parse(req.body);
    await db.tx(async (q) => {
      const { rows: [old] } = await q.query<any>(`SELECT ${EVENT} FROM panda_events e WHERE id = $1 FOR UPDATE`, [id]);
      await q.query(`INSERT INTO panda_events (id, name_en, name_bn, starts_on, ends_on, tasks, prize, active, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        ON CONFLICT (id) DO UPDATE SET name_en = EXCLUDED.name_en, name_bn = EXCLUDED.name_bn, starts_on = EXCLUDED.starts_on, ends_on = EXCLUDED.ends_on, tasks = EXCLUDED.tasks,
          prize = EXCLUDED.prize, active = EXCLUDED.active, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
        [id, b.nameEn, b.nameBn, b.startsOn, b.endsOn, JSON.stringify(b.tasks), b.prize, b.active, me.userId, now()]);
      await audit(q, 'progress', me.userId, 'panda.event_save', 'panda_event', id, { before: old ? { ...eventOut(old), tasks: tasksOf(old.tasks), active: old.active } : null, after: b });
    });
    return { id, ...b };
  });

  /** Gives a thing to learners who do not have it yet, and tells those in their inbox. */
  app.post('/api/v2/management/panda/gifts', { bodyLimit: 2 * 1024 * 1024 }, async (req, reply) => {
    const me = requirePermission(req, 'exams', 'admin', 'super_admin'); const b = GiftIn.parse(req.body);
    const recipients = await db.tx(async (q) => {
      const { rows } = await q.query<any>(`INSERT INTO panda_things (user_id, thing_id, source, given_by, given_at) SELECT s.user_id, $1, 'gift', $2, $3::timestamptz FROM learner_stats s
        WHERE NOT EXISTS (SELECT 1 FROM deleted_users d WHERE d.user_id = s.user_id)
          AND ($4 <> 'active' OR s.last_active_day >= ($5::date - ($6::int - 1))) AND ($4 <> 'users' OR s.user_id = ANY($7::uuid[]))
        ON CONFLICT DO NOTHING RETURNING user_id`, [b.thingId, me.userId, now(), b.audience, dhakaDay(now()), b.activeDays, b.userIds ?? []]);
      await q.query(`INSERT INTO notifications (user_id, kind, title, body, target_route, dedupe_key) SELECT u, 'panda_gift', $2, $3, '/today', 'panda:' || $4 FROM unnest($1::uuid[]) u ON CONFLICT DO NOTHING`,
        [rows.map((r) => r.user_id), b.title, b.body, b.thingId]);
      await audit(q, 'progress', me.userId, 'panda.gift', 'panda_thing', b.thingId, { after: { audience: b.audience, recipients: rows.length } });
      return rows.length;
    });
    return reply.status(201).send({ thingId: b.thingId, recipients });
  });
}
