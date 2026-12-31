// Shared Fastify setup: auth (Supabase JWT), error mapping, health, request ids.
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import { ZodError, type ZodTypeAny, type z } from 'zod';
import { randomUUID } from 'node:crypto';
import { initSentry, captureUnhandled } from './sentry.ts';
import { normalizeAccess, type PortalAccess, tabAllows } from './access.ts';
import { featureOf, isOff, OFF_MESSAGE } from './switches.ts';

export class AppError extends Error {
  constructor(public status: number, public code: string, message: string, public headers: Record<string, string> = {}) { super(message); }
}
export const notFound = (what: string) => new AppError(404, 'not_found', `${what} not found`);
export const conflict = (code: string, msg: string) => new AppError(409, code, msg);
export const forbidden = (msg = 'forbidden') => new AppError(403, 'forbidden', msg);

export type StaffRole = 'super_admin' | 'admin' | 'content_lead' | 'question_setter' | 'reviewer' | 'support' | 'finance' | 'analyst';

export const STAFF_PERMISSIONS = [
  'questions',
  'blueprints',
  'exams',
  'stats',
  'classrooms',
  'learners',
  'support',
  'billing',
  'audit',
  'staff_admin',
] as const;
export type StaffPermission = (typeof STAFF_PERMISSIONS)[number];

const VALID_PERMISSIONS = new Set<string>(STAFF_PERMISSIONS);

export const DEFAULT_ROLE_PERMISSIONS: Record<StaffRole, readonly StaffPermission[]> = {
  super_admin: STAFF_PERMISSIONS,
  admin: ['questions', 'blueprints', 'exams', 'stats', 'classrooms', 'learners', 'support', 'billing', 'audit'],
  content_lead: ['questions', 'blueprints', 'exams', 'stats', 'learners'],
  question_setter: ['questions'],
  reviewer: ['questions', 'stats'],
  support: ['support', 'learners', 'billing', 'stats'],
  finance: ['billing', 'support', 'stats'],
  analyst: ['stats', 'blueprints', 'exams', 'learners'],
};

export function normalizePermissions(raw: unknown): StaffPermission[] | null {
  if (!Array.isArray(raw)) return null;
  const out: StaffPermission[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && VALID_PERMISSIONS.has(item) && !out.includes(item as StaffPermission)) {
      out.push(item as StaffPermission);
    }
  }
  return out;
}

export function resolveStaffPermissions(role: StaffRole | null, custom?: readonly StaffPermission[] | null): StaffPermission[] {
  if (!role) return [];
  if (role === 'super_admin') return [...STAFF_PERMISSIONS];
  if (custom) return [...new Set(custom)];
  return [...(DEFAULT_ROLE_PERMISSIONS[role] ?? [])];
}

/** isGuest: a Supabase anonymous user ("Explore as guest"). Same user id after the guest links an email or phone. */
export interface Principal {
  userId: string;
  staffRole: StaffRole | null;
  staffPermissions?: StaffPermission[];
  hasExplicitPermissions?: boolean;
  /** Set when a super admin chose this person's portals and tabs: it then decides alone. */
  access?: PortalAccess;
  isGuest?: boolean;
  staffVersion?: number;
  isGoogleOAuth?: boolean;
}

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
  const providers = Array.isArray(meta.providers)
    ? (meta.providers as unknown[]).filter((x): x is string => typeof x === 'string')
    : [];
  const amrList = Array.isArray((p as any).amr)
    ? ((p as any).amr as Array<{ method?: string; provider?: string }>)
    : null;
  const hasGoogleIdentity =
    meta.provider === 'google' ||
    providers.includes('google') ||
    Boolean(amrList?.some((a) => a?.provider === 'google'));
  const isGoogleOAuth =
    hasGoogleIdentity &&
    (!amrList || amrList.some((a) => a?.method === 'oauth' || a?.provider === 'google'));
  return { userId: p.sub, staffRole: role, isGuest: (p as any).is_anonymous === true,
    staffVersion: Number.isInteger(meta.prep404_staff_version) ? meta.prep404_staff_version : undefined,
    isGoogleOAuth };
}

/** Staff roles are revocable before a token expires: identity keeps `staff:<userId>` = {"v":n,"active":bool} in Redis
 *  (written on every change, rebuilt at identity start). A token's role counts only if its version is the current one
 *  and the member is active. Fails closed: no entry, an older version, or Redis unreachable → no staff role. */
export function staffChecked(verify: Verifier, get: (key: string) => Promise<string | null>): Verifier {
  return async (token) => {
    const p = await verify(token);
    if (!p.staffRole) return p;
    let cur: { v: number; active: boolean; permissions?: unknown; access?: unknown } | null = null;
    try { const raw = await get(`staff:${p.userId}`); cur = raw ? JSON.parse(raw) : null; } catch { cur = null; }
    const ok = !!cur && cur.active && p.staffVersion !== undefined && p.staffVersion >= cur.v;
    if (!cur || !ok) return { ...p, staffRole: null, staffPermissions: [], hasExplicitPermissions: false };
    const custom = normalizePermissions(cur.permissions);
    const access = normalizeAccess(cur.access);
    return {
      ...p,
      ...(access ? { access } : {}),
      hasExplicitPermissions: custom !== null,
      staffPermissions: resolveStaffPermissions(p.staffRole, custom),
    };
  };
}

/** An admin can block an account before its token expires: identity keeps `blocked:<userId>` = "1" in Redis (written with
 *  the change, rebuilt at identity start). Unlike staff roles this fails open: if Redis can't be read, learners keep
 *  working, because an outage must not lock everyone out. */
export function blockChecked(verify: Verifier, get: (key: string) => Promise<string | null>): Verifier {
  return async (token) => {
    const p = await verify(token);
    if (await get(`blocked:${p.userId}`).catch(() => null) === '1') throw new AppError(403, 'account_suspended', 'this account has been blocked');
    return p;
  };
}

/** Query values that carry credentials; removed from logged URLs. */
/** Asked every few seconds by machines: not worth a line. */
const QUIET = new Set(['/health', '/metrics', '/_obs_auth/check', '/_db_auth/check']);
const SECRET_QUERY = /([?&](?:token|access_token|refresh_token|apikey|key|code|signature|sig)=)[^&#]*/gi;
export const redactUrl = (url: string) => url.replace(SECRET_QUERY, '$1[redacted]');

declare module 'fastify' { interface FastifyRequest { principal?: Principal } }

export function buildApp(service: string, verify: Verifier): FastifyInstance {
  initSentry(service);
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? 'info', redact: ['req.headers.authorization'],
      base: { service } },
    disableRequestLogging: true,                            // one line of our own per request, below
    genReqId: (req) => (req.headers['x-request-id'] as string) ?? randomUUID(),
    trustProxy: process.env.TRUST_PROXY === 'true',
    bodyLimit: 256 * 1024,
  });
  app.addHook('onRequest', async (req) => {
    const h = req.headers.authorization;
    if (h?.startsWith('Bearer ')) {
      try { req.principal = await verify(h.slice(7)); }
      catch (e) {
        if (e instanceof AppError && e.code === 'account_suspended') throw e;
        throw new AppError(401, 'unauthenticated', 'invalid or expired token');
      }
    }
  });
  // 403, not 503: apps show the reason of a refusal, and take a server error for a lost connection
  app.addHook('onRequest', async (req) => {
    const feature = featureOf(req.method, req.url ?? '');
    if (feature && await isOff(feature)) throw new AppError(403, 'feature_off', OFF_MESSAGE);
  });
  /** One line per request: what was asked, by whom, how it ended and how long it took. No bodies, no names, no internet addresses. */
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions?.url ?? 'unknown address'; const status = reply.statusCode;
    if (QUIET.has(route)) return;
    let from: string | undefined; try { from = req.headers.origin ? new URL(req.headers.origin).hostname : undefined; } catch { from = undefined; }
    req.log[status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info']({ event: 'request', method: req.method, route, path: redactUrl(req.url ?? ''), status, ms: Math.round(reply.elapsedTime),
      userId: req.principal?.userId, role: req.principal?.staffRole ?? undefined, from }, `${req.method} ${route} ${status}`);
  });
  app.setErrorHandler((err: any, req, reply) => {
    const safePath = redactUrl(req.url ?? '');
    if (err instanceof ZodError) {
      const issues = err.issues.map((i) => ({
        path: i.path.length
          ? [typeof i.path[0] === 'number' || /^[a-zA-Z0-9_]{1,32}$/.test(String(i.path[0])) ? i.path[0] : '<field>', ...(i.path.length > 1 ? ['<nested>'] : [])]
          : [],
        code: i.code,
      }));
      req.log.warn({ path: safePath, issues }, 'invalid_request');
      return reply.status(400).send({ error: 'invalid_request', issues: err.issues });
    }
    if (err instanceof AppError) {
      if (err.status >= 400 && err.status < 500) req.log.warn({ path: safePath, code: err.code }, 'app_error');
      return reply.headers(err.headers).status(err.status).send({ error: err.code, message: err.message });
    }
    if (err.code === '23505') return reply.status(409).send({ error: 'conflict', message: 'already exists' });
    if (err.code === '23P01') return reply.status(409).send({ error: 'schedule_overlap', message: 'another exam in this category is already scheduled for that time' });
    if (err.code === '22P02') return reply.status(400).send({ error: 'invalid_input', message: 'malformed identifier or value' });
    if (err.validation) return reply.status(400).send({ error: 'invalid_request', message: err.message });
    // framework client errors (malformed JSON 400, body too large 413, unsupported media 415, …) keep their status
    if (typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode < 500)
      return reply.status(err.statusCode).send({ error: err.code ? String(err.code).toLowerCase() : 'bad_request', message: err.message });
    req.log.error({ err }, 'unhandled');
    captureUnhandled(err, { service, requestId: req.id, path: safePath, userId: req.principal?.userId });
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

/** Authorizes super_admin, any active staff explicitly granted `permission` (or listed `permissions`),
 *  or legacy role defaults when explicit per-user permissions have not overridden the member's access. */
export function requirePermission(req: FastifyRequest, permissions: StaffPermission | readonly StaffPermission[], ...roles: StaffRole[]): Principal {
  const p = user(req);
  if (!p.staffRole) throw forbidden('staff role required');
  if (p.staffRole === 'super_admin') return p;
  if (!tabAllows(p.access, req.method, req.routeOptions?.url)) throw forbidden('this needs a tab you have not been given; ask a super admin');
  const required = Array.isArray(permissions) ? permissions : [permissions];
  if (p.hasExplicitPermissions) {
    const granted = p.staffPermissions ?? [];
    if (required.some((perm) => granted.includes(perm))) return p;
    throw forbidden('required staff permission missing');
  }
  if (roles.length > 0) {
    if (roles.includes(p.staffRole)) return p;
    throw forbidden('staff role required');
  }
  const defaultPerms = DEFAULT_ROLE_PERMISSIONS[p.staffRole] ?? [];
  if (required.some((perm) => defaultPerms.includes(perm))) return p;
  throw forbidden('staff permission required');
}
export const parse = <S extends ZodTypeAny>(schema: S, v: unknown): z.infer<S> => schema.parse(v);
