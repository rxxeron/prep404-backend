// Redis port: the small set of operations the services need, with an ioredis and an in-memory implementation.
import { Redis } from 'ioredis';

export interface KV {
  hset(key: string, fields: Record<string, string>, ttlSec?: number): Promise<void>;
  hgetall(key: string): Promise<Record<string, string>>;
  setNx(key: string, value: string, ttlSec: number): Promise<boolean>;
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  del(key: string): Promise<void>;
  /** Leaderboard: first write wins. Returns 0-based rank (desc) and size. */
  zaddNxRank(key: string, score: number, member: string): Promise<{ rank: number; size: number }>;
  zrevrange(key: string, n: number): Promise<{ member: string; score: number }[]>;
  zcard(key: string): Promise<number>;
  zrevrank(key: string, member: string): Promise<number | null>;
  /** Reliable queue: push, claim (moves to processing), ack, and recover unacked items. */
  push(queue: string, item: string): Promise<void>;
  claim(queue: string): Promise<string | null>;
  ack(queue: string, item: string): Promise<void>;
  recover(queue: string): Promise<number>;
  ping(): Promise<boolean>;
  /** Accept a final submission: store it (first write wins) and queue its id, atomically. True if newly accepted. */
  acceptFinal(finalKey: string, value: string, ttlSec: number, queue: string, item: string): Promise<boolean>;
  /** Resolve once the writes so far are fsynced (AOF); throws if Redis can't confirm. */
  durable(): Promise<void>;
}

const ACCEPT_FINAL = `
if redis.call('SET', KEYS[1], ARGV[1], 'EX', ARGV[2], 'NX') then redis.call('LPUSH', KEYS[2], ARGV[3]) return 1 end
return 0`;
const ZADD_NX_RANK = `
redis.call('ZADD', KEYS[1], 'NX', ARGV[1], ARGV[2])
return {redis.call('ZREVRANK', KEYS[1], ARGV[2]), redis.call('ZCARD', KEYS[1])}`;

/** rediss:// URLs use TLS; `ca` pins a private CA (managed Redis with its own certificate). */
/** A connection for writes that must be on disk before we answer. WAITAOF blocks the connection it runs on and covers
 *  only that connection's writes, so these writes get their own connection (the shared one never waits), and calls are
 *  grouped: one WAITAOF covers every write sent while the previous one was waiting (group commit), so throughput is
 *  not one write per fsync. Needs Redis 7.2+ with appendonly yes. */
export function durableConnection(r: Redis) {
  const w = r.duplicate();
  let running: Promise<void> | null = null, queued: Promise<void> | null = null;
  const issue = () => {
    const p = (w.call('WAITAOF', '1', '0', '5000') as Promise<[number, number]>).then(([local]) => {
      if (local < 1) throw new Error('Redis did not confirm the AOF write');
    });
    running = p.finally(() => { running = null; }); return running;
  };
  return {
    conn: w,
    /** Resolves once every write sent on `conn` before this call is fsynced. */
    durable(): Promise<void> {
      if (!running) return issue();
      // the WAITAOF in flight may have been sent before our write: wait for the next one, shared by everyone queued
      return queued ??= running.catch(() => {}).then(() => { queued = null; return issue(); });
    },
  };
}

export function redisKv(url: string, tls?: { ca?: string }): KV & { client: Redis } {
  const r = new Redis(url, { maxRetriesPerRequest: 2, enableOfflineQueue: false, lazyConnect: false,
    ...(url.startsWith('rediss://') ? { tls: { rejectUnauthorized: true, ...(tls?.ca ? { ca: tls.ca } : {}) } } : {}) });
  const d = durableConnection(r);
  r.on('end', () => d.conn.disconnect());          // closing the shared client closes its durable twin too
  return {
    client: r,
    async hset(k, f, ttl) { const m = r.multi().hset(k, f); if (ttl) m.expire(k, ttl); await m.exec(); },
    hgetall: (k) => r.hgetall(k),
    async setNx(k, v, ttl) { return (await r.set(k, v, 'EX', ttl, 'NX')) === 'OK'; },
    get: (k) => r.get(k),
    async set(k, v) { await r.set(k, v); },
    async del(k) { await r.del(k); },
    async zaddNxRank(k, s, m) { const [rank, size] = (await r.eval(ZADD_NX_RANK, 1, k, s, m)) as [number, number]; return { rank, size }; },
    async zcard(k) { return r.zcard(k); },
    async zrevrange(k, n) {
      const a = await r.zrevrange(k, 0, n - 1, 'WITHSCORES'); const out = [];
      for (let i = 0; i < a.length; i += 2) out.push({ member: a[i], score: Number(a[i + 1]) }); return out;
    },
    zrevrank: (k, m) => r.zrevrank(k, m),
    async push(q, item) { await r.lpush(q, item); },
    claim: (q) => r.lmove(q, `${q}:processing`, 'RIGHT', 'LEFT'),
    async ack(q, item) { await r.lrem(`${q}:processing`, 1, item); },
    async recover(q) { let n = 0; while (await r.lmove(`${q}:processing`, q, 'RIGHT', 'RIGHT')) n++; return n; },
    async ping() { try { return (await r.ping()) === 'PONG'; } catch { return false; } },
    // the final goes on the durable connection, so durable() (WAITAOF there) covers it
    async acceptFinal(k, v, ttl, q, item) { return (await d.conn.eval(ACCEPT_FINAL, 2, k, q, v, ttl, item)) === 1; },
    durable: () => d.durable(),
  };
}

export function memoryKv(): KV & { down: boolean } {
  const h = new Map<string, Record<string, string>>(); const s = new Map<string, string>();
  const z = new Map<string, Map<string, number>>(); const l = new Map<string, string[]>();
  const kv = {
    down: false,
    guard() { if (kv.down) throw Object.assign(new Error('redis unavailable'), { code: 'ECONNREFUSED' }); },
    async hset(k: string, f: Record<string, string>) { kv.guard(); h.set(k, { ...(h.get(k) ?? {}), ...f }); },
    async hgetall(k: string) { kv.guard(); return { ...(h.get(k) ?? {}) }; },
    async setNx(k: string, v: string) { kv.guard(); if (s.has(k)) return false; s.set(k, v); return true; },
    async get(k: string) { kv.guard(); return s.get(k) ?? null; },
    async set(k: string, v: string) { kv.guard(); s.set(k, v); },
    async del(k: string) { kv.guard(); s.delete(k); h.delete(k); },
    async zaddNxRank(k: string, sc: number, m: string) {
      kv.guard(); const zz = z.get(k) ?? new Map(); z.set(k, zz); if (!zz.has(m)) zz.set(m, sc);
      const sorted = [...zz].sort((a, b) => b[1] - a[1]); return { rank: sorted.findIndex(([x]) => x === m), size: zz.size };
    },
    async zcard(k: string) { kv.guard(); return z.get(k)?.size ?? 0; },
    async zrevrange(k: string, n: number) { kv.guard(); return [...(z.get(k) ?? new Map())].sort((a, b) => b[1] - a[1]).slice(0, n).map(([member, score]) => ({ member, score })); },
    async zrevrank(k: string, m: string) { kv.guard(); const zz = z.get(k); if (!zz?.has(m)) return null; return [...zz].sort((a, b) => b[1] - a[1]).findIndex(([x]) => x === m); },
    async push(q: string, i: string) { kv.guard(); l.set(q, [i, ...(l.get(q) ?? [])]); },
    async claim(q: string) { kv.guard(); const a = l.get(q) ?? []; const i = a.pop(); if (i === undefined) return null; l.set(`${q}:processing`, [i, ...(l.get(`${q}:processing`) ?? [])]); return i; },
    async ack(q: string, i: string) { kv.guard(); const p = l.get(`${q}:processing`) ?? []; const idx = p.indexOf(i); if (idx >= 0) p.splice(idx, 1); },
    async recover(q: string) { kv.guard(); const p = l.get(`${q}:processing`) ?? []; l.set(q, [...p.reverse(), ...(l.get(q) ?? [])]); l.set(`${q}:processing`, []); return p.length; },
    async ping() { return !kv.down; },
    async acceptFinal(k: string, v: string, _ttl: number, q: string, item: string) {
      kv.guard(); if (s.has(k)) return false; s.set(k, v); l.set(q, [item, ...(l.get(q) ?? [])]); return true; },
    async durable() { kv.guard(); },
  };
  return kv as any;
}
