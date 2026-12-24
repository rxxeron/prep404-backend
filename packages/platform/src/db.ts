// Thin database port so services run on `pg` in production and on PGlite in tests.
import pg from 'pg';

export interface Queryable {
  query<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
}
export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export function pgDb(opts: { url: string; schema: string; poolMax: number; statementTimeoutMs?: number; ca?: string; onLost?: (err: Error) => void }): Db {
  const pool = new pg.Pool({
    // with a pinned CA the certificate and host name are always checked; otherwise the URL's sslmode decides
    connectionString: opts.ca ? stripTlsParams(opts.url) : opts.url,
    ...(opts.ca ? { ssl: { ca: opts.ca, rejectUnauthorized: true } } : {}),
    max: opts.poolMax,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: opts.statementTimeoutMs ?? 10_000,
    options: `-c search_path=${opts.schema},public`,
  });
  // A resting connection that breaks (Postgres restarts) is replaced at the next query. Without a listener Node ends the whole service.
  pool.on('error', (err) => opts.onLost?.(err));
  return {
    query: (sql, params) => pool.query(sql, params as any[]) as any,
    async tx(fn) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const out = await fn({ query: (s, p) => c.query(s, p as any[]) as any });
        await c.query('COMMIT');
        return out;
      } catch (e) { await c.query('ROLLBACK').catch(() => {}); throw e; }
      finally { c.release(); }
    },
    close: () => pool.end(),
  };
}

/** With a pinned CA, no URL option may turn TLS down or off (`ssl=0`, `sslmode=disable`, `sslrootcert=…`): pg lets
 *  them override the `ssl` object. They are removed, so the pinned CA and host-name check always apply. */
export function stripTlsParams(url: string): string {
  const u = new URL(url);
  for (const k of [...u.searchParams.keys()]) if (/^ssl/i.test(k)) u.searchParams.delete(k);
  return u.toString();
}

/** PGlite adapter (tests / local single-process runs). `schema` sets search_path per call. */
const liteQueues = new WeakMap<object, { chain: Promise<unknown> }>();
export function pgliteDb(lite: any, schema: string): Db {
  const sp = `SET search_path = ${schema}, public`;
  // PGlite is single-connection: one queue per PGlite instance (shared by every adapter on it), so one service's
  // search_path cannot leak into another's call.
  const q = liteQueues.get(lite) ?? { chain: Promise.resolve() as Promise<unknown> }; liteQueues.set(lite, q);
  const serial = <T>(fn: () => Promise<T>) => { const p = q.chain.then(fn, fn); q.chain = p.catch(() => {}); return p; };
  return {
    query: (sql, params) => serial(async () => { await lite.exec(sp); return lite.query(sql, params); }),
    tx: (fn) => serial(() => lite.transaction(async (t: any) => {
      await t.exec(sp); return fn({ query: (s, p) => t.query(s, p) });
    })),
    close: async () => {},
  };
}
