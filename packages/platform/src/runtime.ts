// Process wiring shared by every service main: config, db, redis, bus, relay, graceful shutdown.
import { z } from 'zod';
import { pgDb, type Db } from './db.ts';
import { redisKv, type KV } from './kv.ts';
import { redisBus, startRelay, type Bus } from './events.ts';
import { supabaseVerifier, staffChecked, blockChecked, type Verifier } from './http.ts';
import { trimStreams } from './events.ts';
import { switchesFrom, OFF_KEY } from './switches.ts';
import { lineLog } from './logs.ts';
import { logOutgoing } from './outgoing.ts';
import { hostname } from 'node:os';
import { readFileSync } from 'node:fs';

// Compose passes unset optional variables as ""; treat that as not set.
const opt = <T extends z.ZodTypeAny>(t: T) => z.preprocess((v) => (v === '' ? undefined : v), t.optional());
const Env = z.object({
  DATABASE_URL: z.string().url(),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(50),
  REDIS_URL: z.string().url(),
  PORT: z.coerce.number().int(),
  SUPABASE_JWKS_URL: opt(z.string().url()),
  SUPABASE_JWT_SECRET: opt(z.string().min(32)),
  SUPABASE_ISSUER: opt(z.string()),
  // Encryption in transit. Required in production: Postgres with a verified certificate, Redis over TLS.
  TLS_REQUIRED: z.enum(['true', 'false']).optional(),
  DATABASE_CA_FILE: opt(z.string()),
  REDIS_CA_FILE: opt(z.string()),
  NODE_ENV: z.string().optional(),
});

/** Refuses to start in production without encrypted, verified connections. */
export function checkTransport(env: { DATABASE_URL: string; REDIS_URL: string; TLS_REQUIRED?: string; NODE_ENV?: string; DATABASE_CA_FILE?: string }) {
  const required = env.TLS_REQUIRED ? env.TLS_REQUIRED === 'true' : env.NODE_ENV === 'production';
  if (!required) return;
  const params = new URL(env.DATABASE_URL).searchParams;
  // pg-connection-string takes the LAST value of a repeated parameter: a second sslmode is refused, never guessed at
  if (params.getAll('sslmode').length > 1) throw new Error('DATABASE_URL must set sslmode once');
  const mode = params.get('sslmode');
  // pg reads `ssl=0|false` and `sslmode=disable` as plaintext; any `ssl` option next to sslmode is refused outright
  if (!env.DATABASE_CA_FILE && params.has('ssl')) throw new Error('DATABASE_URL must not set ssl=…; use sslmode=verify-full');
  if (!env.DATABASE_CA_FILE && mode !== 'verify-full' && mode !== 'verify-ca')
    throw new Error('DATABASE_URL must use sslmode=verify-full (or set DATABASE_CA_FILE): plain or unverified TLS is refused in production');
  if (!env.REDIS_URL.startsWith('rediss://')) throw new Error('REDIS_URL must be rediss:// (TLS) in production');
}

export interface Runtime { env: z.infer<typeof Env>; db: Db; kv: KV; bus: Bus; verify: Verifier; stop: () => Promise<void> }

export function boot(service: string, defaults: { port: number; poolMax: number }): Runtime {
  const env = Env.parse({ PORT: defaults.port, DATABASE_POOL_MAX: defaults.poolMax, ...process.env });
  checkTransport(env);
  const log = lineLog(service);
  log.info({ event: 'start' }, `${service} is starting`);
  process.on('uncaughtExceptionMonitor', (err) => log.error({ event: 'crash', err }, `${service} stopped by an error nobody caught`));
  logOutgoing(log);
  const db = pgDb({ url: env.DATABASE_URL, schema: service, poolMax: env.DATABASE_POOL_MAX,
    onLost: (err) => log.error({ event: 'database', err }, 'a database connection was lost'),
    ca: env.DATABASE_CA_FILE ? readFileSync(env.DATABASE_CA_FILE, 'utf8') : undefined });
  const kv = redisKv(env.REDIS_URL, { ca: env.REDIS_CA_FILE ? readFileSync(env.REDIS_CA_FILE, 'utf8') : undefined });
  const bus = redisBus(kv.client, `${service}-${hostname()}-${process.pid}`, log);
  const verify = blockChecked(staffChecked(supabaseVerifier({ jwksUrl: env.SUPABASE_JWKS_URL, secret: env.SUPABASE_JWT_SECRET, issuer: env.SUPABASE_ISSUER }),
    (k) => kv.get(k)), (k) => kv.get(k));
  switchesFrom(() => kv.get(OFF_KEY));
  const stopRelay = startRelay(db, bus, log);
  const trim = setInterval(() => { trimStreams(kv.client).catch((err) => log.error({ err }, 'stream trim failed')); }, 10 * 60_000); trim.unref();
  return { env, db, kv, bus, verify, stop: async () => { log.info({ event: 'stop' }, `${service} is stopping`); stopRelay(); await bus.close(); await db.close(); kv.client.disconnect(); } };
}

export function onShutdown(fn: () => Promise<void>) {
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => { void fn().finally(() => process.exit(0)); });
}
