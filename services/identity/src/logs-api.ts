// The log for the admin panel, and the way in for what happens in the apps on people's phones and computers.
import { z } from 'zod';
import type { FastifyInstance } from 'fastify';
import { AppError, requirePermission } from '../../../packages/platform/src/http.ts';
import { audit } from '../../../packages/platform/src/events.ts';
import type { Db } from '../../../packages/platform/src/db.ts';
import { CLIENT_APPS, LOG_LEVELS, LOG_SOURCES, type LogStore } from '../../../packages/platform/src/logs.ts';

const DAY = 86_400_000;
const KEPT_DAYS = 30;                                       // the store throws older lines away (deploy/observability/loki.yml)
const list = <T extends z.ZodTypeAny>(item: T) => z.string().max(600).transform((v) => v.split(',').map((x) => x.trim()).filter(Boolean)).pipe(z.array(item).max(30)).optional();
const small = z.union([z.string().max(300), z.number(), z.boolean(), z.null()]);

export function logsApi(app: FastifyInstance, deps: { db: Db; now: () => Date; logs?: LogStore }) {
  const { db, now } = deps;

  /** Newest first. `next` is the time to ask for the following page with (`to`). Only admins, and who looked for what is recorded. */
  app.get('/api/v2/management/logs', async (req) => {
    const me = requirePermission(req, 'audit', 'super_admin', 'admin');
    const f = z.object({ sources: list(z.enum(LOG_SOURCES)), levels: list(z.enum(LOG_LEVELS)), events: list(z.string().regex(/^[a-z0-9_.-]{1,60}$/i)),
      text: z.string().trim().max(200).optional(), userId: z.string().uuid().optional(), requestId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/).optional(),
      from: z.coerce.date().optional(), to: z.coerce.date().optional(), limit: z.coerce.number().int().min(1).max(500).default(100), again: z.enum(['true', 'false']).optional() }).parse(req.query);
    if (!deps.logs) throw new AppError(503, 'logs_off', 'the log store is not set up on this server');
    const to = f.to ?? now(); const from = f.from ?? new Date(to.getTime() - DAY);
    if (from >= to) throw new AppError(400, 'invalid_time', '`from` must be before `to`');
    const oldest = new Date(now().getTime() - KEPT_DAYS * DAY);
    const q = { sources: f.sources ?? [], levels: f.levels ?? [], events: f.events ?? [], text: f.text || undefined, userId: f.userId, requestId: f.requestId, from: from < oldest ? oldest : from, to, limit: f.limit };
    const items = await deps.logs.search(q).catch((err) => { req.log.error({ err }, 'the log store did not answer'); throw new AppError(503, 'logs_unavailable', 'the log store does not answer right now'); });
    // a page that refreshes itself says `again`, so one look is one entry in the audit log
    if (f.again !== 'true') await db.tx((t) => audit(t, 'identity', me.userId, 'logs.search', 'log', null, { after: { ...q, from: q.from.toISOString(), to: q.to.toISOString() } }));
    return { items, next: items.length === f.limit ? items.at(-1)!.at : null, keptDays: KEPT_DAYS };
  });

  /** What an app wants remembered: its errors, requests that failed, pages opened. Works without a sign-in, because a failed sign-in is
   *  one of the things we need to see. It only ever becomes a line in the log. */
  app.post('/api/v2/client-logs', { bodyLimit: 32 * 1024 }, async (req, reply) => {
    const b = z.object({ app: z.enum(CLIENT_APPS), version: z.string().max(40).optional(), platform: z.string().max(40).optional(),
      entries: z.array(z.object({ at: z.coerce.date().optional(), level: z.enum(LOG_LEVELS).default('info'), event: z.string().regex(/^[a-z0-9_.-]{1,60}$/i),
        message: z.string().max(1_000).default(''), page: z.string().max(200).optional(), data: z.record(z.string().max(40), small).refine((d) => Object.keys(d).length <= 20, 'at most 20 fields').default({}) })).min(1).max(30) }).parse(req.body);
    for (const e of b.entries) {
      req.log[e.level]({ event: `client.${e.event}`, app: b.app, version: b.version, platform: b.platform, page: e.page, happenedAt: e.at?.toISOString(), userId: req.principal?.userId, ...(Object.keys(e.data).length ? { data: e.data } : {}) }, e.message || e.event);
    }
    return reply.status(204).send();
  });
}
