// Shared Fastify setup: auth (Supabase JWT), error mapping, health, request ids.
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { ZodError, type ZodTypeAny, type z } from 'zod';
import { randomUUID } from 'node:crypto';

export class AppError extends Error {
  constructor(public status: number, public code: string, message: string, public headers: Record<string, string> = {}) { super(message); }
}
export const notFound = (what: string) => new AppError(404, 'not_found', `${what} not found`);
export const conflict = (code: string, msg: string) => new AppError(409, code, msg);
export const forbidden = (msg = 'forbidden') => new AppError(403, 'forbidden', msg);

export type StaffRole = 'super_admin' | 'admin' | 'content_lead' | 'question_setter' | 'reviewer' | 'support' | 'finance' | 'analyst';
/** isGuest: a Supabase anonymous user ("Explore as guest"). Same user id after the guest links an email or phone. */
export interface Principal { userId: string; staffRole: StaffRole | null; isGuest?: boolean; staffVersion?: number }

export type Verifier = (token: string) => Promise<Principal>;

/** Supabase access tokens: JWKS (asymmetric) when SUPABASE_JWKS_URL is set, else the HS256 project secret. */
export function supabaseVerifier(opts: { jwksUrl?: string; secret?: string; issuer?: string }): Verifier {
  const key = opts.jwksUrl ? createRemoteJWKSet(new URL(opts.jwksUrl)) : new TextEncoder().encode(opts.secret ?? '');
  if (!opts.jwksUrl && !opts.secret) throw new Error('SUPABASE_JWKS_URL or SUPABASE_JWT_SECRET is required');
  return async (token) => {
    const { payload } = await jwtVerify(token, key as any, { issuer: opts.issuer, audience: 'authenticated' });
    return toPrincipal(payload);
  };
}
export function toPrincipal(p: JWTPayload): Principal {
  if (!p.sub) throw new AppError(401, 'unauthenticated', 'token has no subject');
  const meta = (p as any).app_metadata ?? {};
  const role = meta.prep404_staff_role ?? null;    // set by identity via Supabase admin API
  return { userId: p.sub, staffRole: role, isGuest: (p as any).is_anonymous === true,
    staffVersion: Number.isInteger(meta.prep404_staff_version) ? meta.prep404_staff_version : undefined };
}

/** Staff roles are revocable before a token expires: identity keeps `staff:<userId>` = {"v":n,"active":bool} in Redis
 *  (written on every change, rebuilt at identity start). A token's role counts only if its version is the current one
 *  and the member is active. Fails closed: no entry, an older version, or Redis unreachable → no staff role. */
export function staffChecked(verify: Verifier, get: (key: string) => Promise<string | null>): Verifier {
  return async (token) => {
    const p = await verify(token);
    if (!p.staffRole) return p;
    let cur: { v: number; active: boolean } | null = null;
    try { const raw = await get(`staff:${p.userId}`); cur = raw ? JSON.parse(raw) : null; } catch { cur = null; }
    const ok = !!cur && cur.active && p.staffVersion !== undefined && p.staffVersion >= cur.v;
    return ok ? p : { ...p, staffRole: null };
  };
}

/** Query values that carry credentials; removed from logged URLs. */
const SECRET_QUERY = /([?&](?:token|access_token|refresh_token|apikey|key|code|signature|sig)=)[^&#]*/gi;
export const redactUrl = (url: string) => url.replace(SECRET_QUERY, '$1[redacted]');

declare module 'fastify' { interface FastifyRequest { principal?: Principal } }

export function buildApp(service: string, verify: Verifier): FastifyInstance {
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? 'info', redact: ['req.headers.authorization'],
      serializers: { req: (req: any) => ({ method: req.method, url: redactUrl(req.url ?? ''), hostname: req.hostname, remoteAddress: req.ip, remotePort: req.socket?.remotePort }) } },
    genReqId: (req) => (req.headers['x-request-id'] as string) ?? randomUUID(),
    trustProxy: process.env.TRUST_PROXY === 'true',
    bodyLimit: 256 * 1024,
  });
  app.addHook('onRequest', async (req) => {
    const h = req.headers.authorization;
    if (h?.startsWith('Bearer ')) {
      try { req.principal = await verify(h.slice(7)); }
      catch { throw new AppError(401, 'unauthenticated', 'invalid or expired token'); }
    }
  });
  app.setErrorHandler((err: any, req, reply) => {
    if (err instanceof ZodError) return reply.status(400).send({ error: 'invalid_request', issues: err.issues });
    if (err instanceof AppError) return reply.headers(err.headers).status(err.status).send({ error: err.code, message: err.message });
    if (err.code === '23505') return reply.status(409).send({ error: 'conflict', message: 'already exists' });
    if (err.code === '23P01') return reply.status(409).send({ error: 'schedule_overlap', message: 'another exam in this category is already scheduled for that time' });
    if (err.code === '22P02') return reply.status(400).send({ error: 'invalid_input', message: 'malformed identifier or value' });
    if (err.validation) return reply.status(400).send({ error: 'invalid_request', message: err.message });
    // framework client errors (malformed JSON 400, body too large 413, unsupported media 415, …) keep their status
    if (typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500)
      return reply.status(err.statusCode).send({ error: err.code ? String(err.code).toLowerCase() : 'bad_request', message: err.message });
    req.log.error({ err }, 'unhandled');
    return reply.status(500).send({ error: 'internal', requestId: req.id });
  });
  app.get('/health', async () => ({ service, ok: true }));
  return app;
}

export function user(req: FastifyRequest): Principal {
  if (!req.principal) throw new AppError(401, 'unauthenticated', 'sign in required');
  return req.principal;
}
export function staff(req: FastifyRequest, ...roles: StaffRole[]): Principal {
  const p = user(req);
  if (!p.staffRole || (p.staffRole !== 'super_admin' && !roles.includes(p.staffRole))) throw forbidden('staff role required');
  return p;
}
export const parse = <S extends ZodTypeAny>(schema: S, v: unknown): z.infer<S> => schema.parse(v);
