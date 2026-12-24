import { randomBytes } from 'node:crypto';
import { boot, onShutdown } from '../../../packages/platform/src/runtime.ts';
import { lokiStore } from './adapters/loki.ts';
import { createIdentity, supabaseAnonSignup, supabaseDeleteUser, supabaseInvite, supabaseRecover, supabaseStaffClaim, supabaseVerifyEmail } from './app.ts';

const rt = boot('identity', { port: 4141, poolMax: 6 });
const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_PUBLISHABLE_KEY ?? process.env.SUPABASE_ANON_KEY;
// keys travel to this URL: plain http is refused in production
if (url && process.env.NODE_ENV === 'production' && !url.startsWith('https://')) throw new Error('SUPABASE_URL must be https:// in production');
const guestRaw = process.env.GUEST_MAX_PER_IP_PER_HOUR ?? '5';
if (!/^\d+$/.test(guestRaw)) throw new Error('GUEST_MAX_PER_IP_PER_HOUR must be a whole number (0 turns guest sign-up off)');
const dbDomain = process.env.DB_DOMAIN?.trim();
const dbViewerPass = process.env.DBVIEW_PASSWORD?.trim();
const dbCookieSecret = process.env.DBVIEW_COOKIE_SECRET?.trim() || (process.env.NODE_ENV === 'production' ? '' : randomBytes(32).toString('hex'));
const dbPortal = url && dbDomain && dbViewerPass && dbCookieSecret
  ? { supabaseUrl: url, domain: dbDomain, viewerUser: process.env.DBVIEW_USER?.trim() || 'admin', viewerPass: dbViewerPass,
      cookieSecret: dbCookieSecret }
  : undefined;
const logStoreUrl = process.env.LOG_STORE_URL?.trim();
const svc = createIdentity({ ...(rt as any), logs: logStoreUrl ? lokiStore(logStoreUrl) : undefined, publicBase: process.env.PUBLIC_API_BASE?.startsWith('https://') ? process.env.PUBLIC_API_BASE : undefined, anonSignup: url && key ? supabaseAnonSignup(url, key) : undefined,
  guestMaxPerHour: Number(guestRaw), dbPortal,
  // the service-role key never leaves this service; without it staff roles are not synced (and a warning is logged)
  setStaffClaim: url && process.env.SUPABASE_SERVICE_ROLE_KEY ? supabaseStaffClaim(url, process.env.SUPABASE_SERVICE_ROLE_KEY) : undefined,
  deleteAuthUser: url && process.env.SUPABASE_SERVICE_ROLE_KEY ? supabaseDeleteUser(url, process.env.SUPABASE_SERVICE_ROLE_KEY) : undefined,
  verifyEmail: url && process.env.SUPABASE_SERVICE_ROLE_KEY ? supabaseVerifyEmail(url, process.env.SUPABASE_SERVICE_ROLE_KEY) : undefined,
  sendPasswordReset: url && key ? supabaseRecover(url, key) : undefined,
  invite: url && process.env.SUPABASE_SERVICE_ROLE_KEY ? supabaseInvite(url, process.env.SUPABASE_SERVICE_ROLE_KEY) : undefined,
  serviceUrls: Object.fromEntries((process.env.HEALTH_TARGETS ?? '').split(',').filter(Boolean).map((p) => p.split('=') as [string, string])) });
if (!process.env.SUPABASE_SERVICE_ROLE_KEY) svc.app.log.warn('SUPABASE_SERVICE_ROLE_KEY not set: staff role changes will not reach Supabase tokens');
await svc.syncStaffState().catch((e) => svc.app.log.error({ err: e }, 'staff state sync failed: staff checks fail closed until it succeeds'));
await svc.app.listen({ host: '0.0.0.0', port: rt.env.PORT });
// deleted accounts whose sign-in could not be removed at once
const cleanup = setInterval(() => { svc.removeSignIns().catch((e) => svc.app.log.error({ err: e }, 'sign-in removal failed')); }, 10 * 60_000); cleanup.unref();
onShutdown(async () => { clearInterval(cleanup); await svc.app.close(); await rt.stop(); });
