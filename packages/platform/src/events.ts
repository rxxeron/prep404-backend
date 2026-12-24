// Transactional outbox → bus → idempotent inbox. At-least-once delivery, exactly-once effects.
import type { Db, Queryable } from './db.ts';
import type { Redis } from 'ioredis';
import { durableConnection } from './kv.ts';

export interface EventEnvelope<P = any> {
  eventId: string; topic: string; aggregateId: string; payload: P; occurredAt: string;
}
export type Handler = (e: EventEnvelope, q: Queryable) => Promise<void>;

export interface Bus {
  publish(e: EventEnvelope): Promise<void>;
  /** Resolves once everything published so far is durable (Redis: fsynced to the AOF). The relay marks rows published
   *  only after this, so a Redis crash can't lose an event that Postgres already counts as sent. */
  flush?(): Promise<void>;
  subscribe(group: string, topics: string[], handler: (e: EventEnvelope) => Promise<void>): void;
  close(): Promise<void>;
}

/** Write an event in the caller's transaction. */
export async function emit(q: Queryable, topic: string, aggregateId: string, payload: unknown) {
  await q.query(`INSERT INTO outbox (topic, aggregate_id, payload) VALUES ($1, $2, $3)`, [topic, aggregateId, JSON.stringify(payload)]);
}

/** Record a staff action; identity keeps the audit log. Same transaction as the change, so it can't be lost or faked. */
export async function audit(q: Queryable, service: string, actorId: string, action: string, targetType: string, targetId: string | null,
  change: { before?: unknown; after?: unknown } = {}) {
  await emit(q, 'staff.audited', actorId, { actorId, action, targetType, targetId, before: change.before ?? null, after: change.after ?? null,
    service, at: new Date().toISOString() });
}

/** What the log says about an event: that it happened and to what. For a staff action also who did what; never the values, which stay in
 *  the audit log. */
export const eventLine = (r: { topic: string; aggregate_id: string; event_id: string; payload: any }) => (r.topic === 'staff.audited'
  ? { event: 'audit', action: r.payload.action, actorId: r.payload.actorId, userId: r.payload.actorId, targetType: r.payload.targetType, targetId: r.payload.targetId, eventId: r.event_id }
  : { event: 'domain', topic: r.topic, aggregateId: r.aggregate_id, userId: r.payload?.userId, eventId: r.event_id });

/** Publish one batch of unpublished outbox rows. Safe to run on several instances (SKIP LOCKED). */
export async function relayOnce(db: Db, bus: Bus, batch = 500, log?: { info: (data: object, msg: string) => void }): Promise<number> {
  const sent = await db.tx(async (q) => {
    const { rows } = await q.query<any>(
      `SELECT id, event_id, topic, aggregate_id, payload, created_at FROM outbox
       WHERE published_at IS NULL ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`, [batch]);
    for (const r of rows) await bus.publish({ eventId: r.event_id, topic: r.topic, aggregateId: r.aggregate_id,
      payload: typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload, occurredAt: new Date(r.created_at).toISOString() });
    if (rows.length && bus.flush) await bus.flush();
    if (rows.length) await q.query(`UPDATE outbox SET published_at = now() WHERE id = ANY($1::bigint[])`, [rows.map((r: any) => r.id)]);
    return rows as any[];
  });
  // after the commit: a line in the log is something that did happen
  if (log) for (const r of sent) { const line = eventLine({ ...r, payload: typeof r.payload === 'string' ? JSON.parse(r.payload) : r.payload }); log.info(line, line.event === 'audit' ? String(line.action) : r.topic); }
  return sent.length;
}

export function startRelay(db: Db, bus: Bus, log: { error: (...a: any[]) => void; info?: (data: object, msg: string) => void }, intervalMs = 200) {
  let stopped = false;
  const loop = async () => {
    while (!stopped) {
      try { const n = await relayOnce(db, bus, 500, log.info ? { info: log.info } : undefined); if (n === 0) await sleep(intervalMs); }
      catch (e) { log.error({ err: e }, 'outbox relay failed'); await sleep(2_000); }
    }
  };
  void loop();
  return () => { stopped = true; };
}

/** Apply an event once: the inbox row and the handler's writes commit together. */
export async function consumeOnce(db: Db, e: EventEnvelope, handler: Handler): Promise<boolean> {
  return db.tx(async (q) => {
    const { rows } = await q.query(`INSERT INTO inbox (event_id, topic) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING event_id`, [e.eventId, e.topic]);
    if (!rows.length) return false;
    await handler(e, q);
    return true;
  });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Trim each event stream up to the oldest entry some consumer group still needs: nothing unread or unacknowledged
 *  is ever removed. Safe to run from any instance. */
export async function trimStreams(r: Redis): Promise<number> {
  let trimmed = 0, cursor = '0';
  const older = (a: string, b: string) => { const [a1, a2] = a.split('-').map(Number), [b1, b2] = b.split('-').map(Number); return a1 < b1 || (a1 === b1 && a2 < b2); };
  do {
    const [next, keys] = await r.scan(cursor, 'MATCH', 'evt:*', 'COUNT', 200); cursor = next;
    for (const key of keys) {
      const groups = (await r.xinfo('GROUPS', key)) as unknown[][];
      if (!groups.length) continue;                       // nobody subscribed yet: keep everything for them
      let keep: string | null = null;
      for (const g of groups) {
        const f: Record<string, any> = {}; for (let i = 0; i < g.length; i += 2) f[String(g[i])] = g[i + 1];
        const [, minPending] = (await r.xpending(key, String(f.name))) as [number, string | null];
        const lastDelivered = String(f['last-delivered-id']);
        // the group still needs everything after its last delivered entry, and its oldest pending one
        const need = minPending && older(minPending, lastDelivered) ? minPending : (() => { const [ms, sq] = lastDelivered.split('-').map(Number); return `${ms}-${sq + 1}`; })();
        if (keep === null || older(need, keep)) keep = need;
      }
      if (keep) trimmed += Number(await r.xtrim(key, 'MINID', keep));
    }
  } while (cursor !== '0');
  return trimmed;
}

/** Redis Streams bus: one stream per topic, one consumer group per service.
 *  - groups are (re)created inside the read loop, so a bus that starts before Redis is reachable still subscribes;
 *  - a failed handler leaves its entry pending; the consumer re-reads its own pending list before taking new entries;
 *  - entries left pending by a consumer that died (container restart = new consumer name) are reclaimed with XAUTOCLAIM. */
export function redisBus(r: Redis, consumerName: string, log: Pick<Console, 'error' | 'warn'> = console, opts: { reclaimIdleMs?: number } = {}): Bus {
  let stopped = false;
  const reclaimIdleMs = opts.reclaimIdleMs ?? 30_000;
  const d = durableConnection(r);              // publishes go here, so flush() waits without blocking consumers or the KV
  return {
    // No length cap here: trimming by length could drop entries a slow consumer group has not read. trimStreams()
    // removes only entries every group has already acknowledged.
    async publish(e) { await d.conn.xadd(`evt:${e.topic}`, '*', 'e', JSON.stringify(e)); },
    async flush() {
      // the batch is marked published only once Redis has it on disk; on failure it stays unpublished and is retried
      await d.durable();
    },
    subscribe(group, topics, handler) {
      const streams = topics.map((t) => `evt:${t}`);
      const reader = r.duplicate();
      const ensureGroups = async () => {
        for (const s of streams) await r.xgroup('CREATE', s, group, '0', 'MKSTREAM').catch((e: Error) => { if (!/BUSYGROUP/.test(e.message)) throw e; });
      };
      const handle = async (stream: string, id: string, fields: string[]) => { await handler(JSON.parse(fields[1])); await r.xack(stream, group, id); };
      void (async () => {
        let ready = false, cursor = '0', lastReclaim = 0;
        while (!stopped) {
          try {
            if (!ready) { await ensureGroups(); ready = true; cursor = '0'; }
            if (Date.now() - lastReclaim > reclaimIdleMs) {
              lastReclaim = Date.now();
              for (const s of streams) {
                const [, claimed] = (await r.xautoclaim(s, group, consumerName, reclaimIdleMs, '0-0', 'COUNT', 100)) as [string, [string, string[]][]];
                for (const [id, fields] of claimed) if (fields) await handle(s, id, fields);
              }
            }
            const res = (await reader.xreadgroup('GROUP', group, consumerName, 'COUNT', 100, 'BLOCK', 2000,
              'STREAMS', ...streams, ...streams.map(() => cursor))) as [string, [string, string[]][]][] | null;
            if (!res || res.every(([, entries]) => entries.length === 0)) { if (cursor === '0') cursor = '>'; continue; }
            for (const [stream, entries] of res) for (const [id, fields] of entries) await handle(stream, id, fields);
          } catch (err) {
            if (stopped) break;
            if (/NOGROUP/.test(String((err as Error).message))) ready = false;     // Redis lost the group (restart without AOF)
            else if (ready) log.error(`[bus:${group}] ${(err as Error).message}`);
            cursor = '0';                                                         // retry our own pending entries first
            await sleep(1_000);
          }
        }
        reader.disconnect();
      })();
    },
    async close() { stopped = true; d.conn.disconnect(); },
  };
}

/** In-process bus for tests and single-process dev: deliver on `drain()`. */
export function memoryBus(): Bus & { drain(): Promise<number>; pending: EventEnvelope[] } {
  const subs: { topics: Set<string>; handler: (e: EventEnvelope) => Promise<void> }[] = [];
  const pending: EventEnvelope[] = [];
  return {
    pending,
    async publish(e) { pending.push(e); },
    subscribe(_g, topics, handler) { subs.push({ topics: new Set(topics), handler }); },
    async drain() {
      let n = 0;
      while (pending.length) { const e = pending.shift()!; n++;
        for (const s of subs) if (s.topics.has(e.topic)) await s.handler(e); }
      return n;
    },
    async close() {},
  };
}
