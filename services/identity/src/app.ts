// identity service: learner profile, consent ledger, academic targets, staff, audit log, support, account deletion.
// The catalog lives in content; identity keeps each institution's units (catalog.changed) to check targets.
import { z } from 'zod';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { emit, consumeOnce, type Bus, type EventEnvelope } from '../../../packages/platform/src/events.ts';
import { buildApp, user, staff, requirePermission, STAFF_PERMISSIONS, normalizePermissions, resolveStaffPermissions, notFound, conflict, AppError, type Verifier, type StaffPermission, type Principal } from '../../../packages/platform/src/http.ts';
import { Topics, StaffAudited, CatalogChanged } from '../../../packages/platform/src/contracts.ts';
import { PortalAccessIn, accessPermissions, accessRole, canMentor, canTeach, firstPortal, normalizeAccess, type Portal, type PortalAccess } from '../../../packages/platform/src/access.ts';
import { SettingDefs, isSettingKey, ConfigChanged, CONFIG_TOPIC } from '../../../packages/platform/src/settings.ts';
import { FeatureSwitches, OFF_KEY, isOff, offList } from '../../../packages/platform/src/switches.ts';
import { profileDetails, emitCard } from './details.ts';
import type { KV } from '../../../packages/platform/src/kv.ts';
import { piiFromEnv, type Pii } from '../../../packages/platform/src/pii.ts';
import type { LogStore } from '../../../packages/platform/src/logs.ts';
import { logsApi } from './logs-api.ts';

const CurriculumEnum = z.enum(['nctb_bangla', 'nctb_english_version', 'cambridge', 'edexcel', 'ib', 'other']);
const ProfileIn = z.object({
  displayName: z.string().trim().min(1).max(60),
  email: z.string().email().transform((s) => s.toLowerCase()).optional(),
  phone: z.string().regex(/^\+(?:8801[3-9]\d{8}|[1-9]\d{7,14})$/).optional(),
  curriculum: CurriculumEnum.optional(),
  hscBatch: z.number().int().min(2020).max(2040).optional(),
  district: z.string().max(60).optional(),
  collegeId: z.string().uuid().optional(),
  locale: z.enum(['bn', 'en']).default('bn'),
  analyticsConsent: z.boolean().optional(),            // omitted = keep; changing it here is the same as PUT /me/analytics-consent
});

function parseBatchYear(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isInteger(raw)) return raw;
  if (typeof raw !== 'string') return undefined;
  const full = raw.match(/\b(20\d{2})\b/);
  if (full) {
    const y = Number(full[1]);
    if (y >= 2020 && y <= 2040) return y;
  }
  const short = raw.match(/'(\d{2})\b/);
  if (short) {
    const y = 2000 + Number(short[1]);
    if (y >= 2020 && y <= 2040) return y;
  }
  return undefined;
}

function normalizePhoneInput(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const ascii = raw.replace(/[০-৯]/g, (ch) => String(ch.charCodeAt(0) - 0x09E6));
  const trimmed = ascii.trim();
  if (!trimmed) return undefined;
  const compact = trimmed.replace(/[\s().-]/g, '');
  if (/^01[3-9]\d{8}$/.test(compact)) return `+88${compact}`;
  if (/^1[3-9]\d{8}$/.test(compact)) return `+880${compact}`;
  const dblZero = compact.match(/^(?:\+?880)0(1[3-9]\d{8})$/);
  if (dblZero) return `+880${dblZero[1]}`;
  if (/^8801[3-9]\d{8}$/.test(compact)) return `+${compact}`;
  return compact;
}

function deriveCurriculum(body: Record<string, unknown>): z.infer<typeof CurriculumEnum> | undefined {
  if (typeof body.curriculum === 'string') return body.curriculum as z.infer<typeof CurriculumEnum>;
  const medium = body.medium;
  if (medium === 'english') {
    if (body.englishCurriculum === 'edexcel') return 'edexcel';
    if (body.englishCurriculum === 'ib') return 'ib';
    return 'cambridge';
  }
  if (medium === 'bangla') {
    return body.nctbVersion === 'english' ? 'nctb_english_version' : 'nctb_bangla';
  }
  return undefined;
}

function truncateSafe(s: string, maxUnits: number): string {
  if (s.length <= maxUnits) return s;
  const code = s.charCodeAt(maxUnits - 1);
  return s.slice(0, code >= 0xD800 && code <= 0xDBFF ? maxUnits - 1 : maxUnits).trimEnd();
}

function normalizeProfileRequest(rawBody: unknown) {
  const raw = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as Record<string, unknown>;
  const rawDisplayName = raw.displayName !== undefined ? raw.displayName : raw.name;
  const displayName = typeof rawDisplayName === 'string' && rawDisplayName.trim()
    ? truncateSafe(rawDisplayName.trim(), 60)
    : rawDisplayName;
  const parsedBatch = typeof raw.hscBatch === 'number'
    ? raw.hscBatch
    : (parseBatchYear(raw.hscBatch) ?? parseBatchYear(raw.academicBatch));
  const rawDistrict = typeof raw.district === 'string' && raw.district.trim()
    ? truncateSafe(raw.district.trim(), 60)
    : (typeof raw.districtName === 'string' && raw.districtName.trim() ? truncateSafe(raw.districtName.trim(), 60) : undefined);
  const rawCollegeId = typeof raw.collegeId === 'string' && raw.collegeId.trim() ? raw.collegeId.trim() : undefined;
  const rawLocale = typeof raw.locale === 'string' ? raw.locale.trim().toLowerCase() : '';
  const locale = rawLocale === 'bn' || rawLocale.startsWith('bn')
    ? 'bn'
    : (rawLocale === 'en' || rawLocale.startsWith('en')
        ? 'en'
        : (raw.medium === 'english' || raw.nctbVersion === 'english' ? 'en' : 'bn'));
  const base = ProfileIn.parse({
    displayName,
    email: typeof raw.email === 'string' && raw.email.trim() ? raw.email.trim() : undefined,
    phone: normalizePhoneInput(raw.phone),
    curriculum: deriveCurriculum(raw),
    hscBatch: parsedBatch,
    district: rawDistrict,
    collegeId: rawCollegeId,
    locale,
    analyticsConsent: typeof raw.analyticsConsent === 'boolean' ? raw.analyticsConsent : undefined,
  });

  const targetSelections = raw.targetSelections != null
    ? z.record(z.string(), z.array(z.string())).parse(raw.targetSelections)
    : undefined;
  const strOpt = (k: string, max = 200) => (typeof raw[k] === 'string' ? raw[k].trim().slice(0, max) : undefined);
  const intOpt = (k: string) => (typeof raw[k] === 'number' && Number.isFinite(raw[k]) ? Math.trunc(raw[k] as number) : undefined);
  const profileData: Record<string, unknown> = {
    gender: strOpt('gender', 24),
    divisionId: strOpt('divisionId', 80),
    divisionName: strOpt('divisionName', 80),
    districtId: strOpt('districtId', 80),
    districtName: strOpt('districtName', 80),
    medium: raw.medium === 'english' ? 'english' : (raw.medium === 'bangla' ? 'bangla' : undefined),
    nctbVersion: strOpt('nctbVersion', 24),
    englishCurriculum: strOpt('englishCurriculum', 24),
    academicBatch: strOpt('academicBatch', 80),
    institutionName: strOpt('institutionName', 255),
    sscGroup: strOpt('sscGroup', 40),
    sscYear: strOpt('sscYear', 20),
    sscGpa: strOpt('sscGpa', 20),
    sscInstitution: strOpt('sscInstitution', 255),
    sscEiin: strOpt('sscEiin', 32),
    hscGroup: strOpt('hscGroup', 40),
    hscBatch: typeof raw.hscBatch === 'string' ? strOpt('hscBatch', 80) : undefined,
    hscGpa: strOpt('hscGpa', 32),
    hscInstitution: strOpt('hscInstitution', 255),
    hscEiin: strOpt('hscEiin', 32),
    oLevelBoard: strOpt('oLevelBoard', 80),
    oLevelYear: strOpt('oLevelYear', 20),
    oLevelSubjectsCount: intOpt('oLevelSubjectsCount'),
    oLevelGrades: strOpt('oLevelGrades', 80),
    oLevelGpaEquiv: strOpt('oLevelGpaEquiv', 20),
    oLevelSchool: strOpt('oLevelSchool', 255),
    oLevelInstitutionId: strOpt('oLevelInstitutionId', 80),
    aLevelBoard: strOpt('aLevelBoard', 80),
    aLevelBatch: strOpt('aLevelBatch', 80),
    aLevelStatus: strOpt('aLevelStatus', 60),
    aLevelSubjectsCount: intOpt('aLevelSubjectsCount'),
    aLevelGrades: strOpt('aLevelGrades', 80),
    aLevelGpaEquiv: strOpt('aLevelGpaEquiv', 20),
    aLevelCollege: strOpt('aLevelCollege', 255),
    aLevelInstitutionId: strOpt('aLevelInstitutionId', 80),
    studyStreakDays: intOpt('studyStreakDays'),
  };
  for (const k of Object.keys(profileData)) {
    if (profileData[k] === undefined) delete profileData[k];
  }
  return { base, profileData, targetSelections };
}
export const CONSENT_POLICY_VERSION = '2026-12-v2';
const Purpose = z.enum(['analytics', 'ai_training', 'marketing']);
type Purpose = z.infer<typeof Purpose>;
/** Latest ledger row per purpose: the ledger is append-only, so "current" is always the newest row. */
const CURRENT_CONSENTS = `SELECT DISTINCT ON (purpose) purpose, granted, policy_version, source, at FROM consents WHERE user_id = $1 ORDER BY purpose, id DESC`;

export interface GuestSession { access_token: string; refresh_token: string; expires_in: number; user: { id: string } }
/** Supabase anonymous sign-up (needs "Allow anonymous sign-ins"). The caller's IP is forwarded for Supabase's own limits. */
export const supabaseAnonSignup = (url: string, publicKey: string) => async (ip: string): Promise<GuestSession> => {
  const r = await fetch(`${url.replace(/\/+$/, '')}/auth/v1/signup`, { method: 'POST',
    headers: { apikey: publicKey, 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify({ data: { guest: true } }),
    signal: AbortSignal.timeout(8000), redirect: 'error' });
  if (!r.ok) throw new AppError(503, 'guest_unavailable', `guest sign-in failed (${r.status})`);
  return r.json() as Promise<GuestSession>;
};

/** Supabase admin API headers: new `sb_secret_...` keys must go only in `apikey` (Bearer returns 401); legacy JWT service_role keys go in both. */
export function supabaseAdminHeaders(serviceKey: string, hasBody = false): Record<string, string> {
  const headers: Record<string, string> = { apikey: serviceKey };
  if (!serviceKey.startsWith('sb_secret_')) headers.authorization = `Bearer ${serviceKey}`;
  if (hasBody) headers['content-type'] = 'application/json';
  return headers;
}
/** Supabase admin API: sets app_metadata.prep404_staff_role (null removes it). Needs the service-role key, server-side only. */
export const supabaseStaffClaim = (url: string, serviceKey: string, fetchImpl: typeof fetch = fetch) => async (userId: string, role: string | null, version: number) => {
  const r = await fetchImpl(`${url.replace(/\/+$/, '')}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
    method: 'PUT', headers: supabaseAdminHeaders(serviceKey, true),
    body: JSON.stringify({ app_metadata: { prep404_staff_role: role, prep404_staff_version: version } }), signal: AbortSignal.timeout(8000), redirect: 'error' });
  if (!r.ok) throw new Error(`supabase staff claim update failed: ${r.status}`);
};
/** Removes the sign-in itself. Already gone counts as done. When other rows still point at the user the provider refuses a
 *  real delete, so it is asked for a soft one, which frees the email and the Google identity all the same. */
export const supabaseDeleteUser = (url: string, serviceKey: string, fetchImpl: typeof fetch = fetch) => async (userId: string) => {
  const remove = (soft: boolean) => fetchImpl(`${url.replace(/\/+$/, '')}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
    method: 'DELETE', headers: supabaseAdminHeaders(serviceKey, true), body: JSON.stringify({ should_soft_delete: soft }),
    signal: AbortSignal.timeout(8000), redirect: 'error' });
  let r = await remove(false);
  if (r.status >= 500) r = await remove(true);
  if (!r.ok && r.status !== 404) throw new Error(`supabase user deletion failed: ${r.status}`);
};
export const supabaseVerifyEmail = (url: string, serviceKey: string, fetchImpl: typeof fetch = fetch) => async (userId: string, email: string): Promise<boolean> => {
  const r = await fetchImpl(`${url.replace(/\/+$/, '')}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
    headers: supabaseAdminHeaders(serviceKey), signal: AbortSignal.timeout(8000), redirect: 'error' });
  if (!r.ok) return false;
  const u = await r.json() as { email?: string; email_confirmed_at?: string | null };
  return !!u.email_confirmed_at && u.email?.toLowerCase() === email.toLowerCase();
};
/** Where a person invited to, or resetting a password for, a portal sets it. Each must be an allowed redirect URL in Supabase Auth. */
export const setPasswordUrl = (portal: Portal) => `https://${portal}.prep404.app/set-password`;
export type InviteResult = { userId: string; invited: boolean };
/** Supabase invitation email. Someone with a confirmed account already is not mailed: their id is returned instead. */
export const supabaseInvite = (url: string, serviceKey: string, fetchImpl: typeof fetch = fetch) => async (email: string, redirectTo: string): Promise<InviteResult> => {
  const base = `${url.replace(/\/+$/, '')}/auth/v1`;
  const call = (method: string, path: string, body: unknown) => fetchImpl(base + path, { method, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000), redirect: 'error',
    headers: supabaseAdminHeaders(serviceKey, true) });
  const failed = (what: string, status: number) => status === 429
    ? new AppError(429, 'too_many_invites', 'the sign-in service is not sending more emails right now; try again later')
    : new AppError(502, 'auth_provider_error', `${what} (${status})`);
  const r = await call('POST', `/invite?redirect_to=${encodeURIComponent(redirectTo)}`, { email });
  if (r.ok) {
    const { id } = await r.json() as { id?: string };
    if (!id) throw failed('the invitation returned no account', r.status);
    // someone else may have signed up with this address and their own password without confirming it: that password must not
    // start working when the real owner accepts
    const p = await call('PUT', `/admin/users/${encodeURIComponent(id)}`, { password: randomBytes(32).toString('base64url') });
    if (!p.ok) throw failed('the invited account could not be secured', p.status);
    return { userId: id, invited: true };
  }
  const why = await r.json().catch(() => ({})) as { error_code?: string; msg?: string };
  if (why.error_code !== 'email_exists' && !/already.*registered/i.test(why.msg ?? '')) throw failed('the invitation was not sent', r.status);
  // generate_link sends nothing; it is the documented way to look an account up by email. The link itself is dropped.
  const l = await call('POST', '/admin/generate_link', { type: 'recovery', email });
  const u = (l.ok ? await l.json() : {}) as { id?: string; user?: { id?: string } };
  const userId = u.id ?? u.user?.id;
  if (!userId) throw failed('the existing account could not be found', l.status);
  return { userId, invited: false };
};
export const supabaseRecover = (url: string, publicKey: string) => async (email: string, redirectTo?: string) => {
  const r = await fetch(`${url.replace(/\/+$/, '')}/auth/v1/recover${redirectTo ? `?redirect_to=${encodeURIComponent(redirectTo)}` : ''}`, {
    method: 'POST', headers: { apikey: publicKey, 'content-type': 'application/json' }, body: JSON.stringify({ email }), signal: AbortSignal.timeout(8000), redirect: 'error' });
  if (!r.ok) throw new AppError(502, 'auth_provider_error', `password reset failed (${r.status})`);
};

export function createIdentity(deps: { db: Db; verify: Verifier; bus?: Bus; anonSignup?: (ip: string) => Promise<GuestSession>; guestMaxPerHour?: number;
  sendPasswordReset?: (email: string, redirectTo: string) => Promise<void>;
  /** Emails an invitation (or finds the account when the address already has one). */
  invite?: (email: string, redirectTo: string) => Promise<InviteResult>; serviceUrls?: Record<string, string>; fetchImpl?: typeof fetch; pii?: Pii;
  /** Writes the staff role into the user's Supabase app_metadata, so it is in their next token. */
  setStaffClaim?: (userId: string, role: string | null, version: number) => Promise<void>;
  /** Removes a deleted learner's sign-in, so the same email or Google account can start again. */
  deleteAuthUser?: (userId: string) => Promise<void>;
  /** Public address of the API, for picture links. */
  publicBase?: string;
  /** Confirms the user's auth-provider email is verified before granting a staff role by email. */
  verifyEmail?: (userId: string, email: string) => Promise<boolean>;
  /** Redis: `staff:<userId>` is what every service checks a staff token against (see staffChecked). */
  kv?: Pick<KV, 'set'> & Partial<Pick<KV, 'get'>>;
  /** Database portal (`db.prep404.app`) Google OAuth + Admin RBAC forward-auth gate. */
  dbPortal?: { supabaseUrl: string; domain: string; viewerUser: string; viewerPass: string; cookieSecret: string };
  /** Where the log of everything can be read. Without it the log page says it is not set up. */
  logs?: LogStore }) {
  const { db } = deps;
  /** Publish the current staff state for revocation checks. Ignore older versions if a newer token_version is already in Redis. */
  const publishStaff = async (userId: string, v: number, active: boolean, permissions?: StaffPermission[] | null, access?: PortalAccess | null) => {
    const key = `staff:${userId}`;
    if (deps.kv?.get) {
      const existing = await deps.kv.get(key);
      if (existing) {
        try {
          const parsed = JSON.parse(existing) as { v?: number };
          if (typeof parsed.v === 'number' && parsed.v > v) return;
        } catch {
          // Malformed cached entry; overwrite safely with valid snapshot
        }
      }
    }
    await deps.kv?.set(key, JSON.stringify({ v, active, ...(permissions ? { permissions } : {}), ...(access ? { access } : {}) }));
  }; const pii = deps.pii ?? piiFromEnv(); const app = buildApp('identity', deps.verify);
  const guestMax = deps.guestMaxPerHour ?? 5;
  profileDetails(app, { db, pii, publicBase: deps.publicBase ?? 'https://api.prep404.app', normalizePhone: normalizePhoneInput, verifyEmail: deps.verifyEmail });

  /** "Explore as guest": a Supabase anonymous user. Server-side so it can be limited per network. Linking an email or
   *  phone later in Supabase keeps the same user id; the next profile save with the upgraded token clears is_guest. */
  app.post('/api/v2/auth/guest', async (req, reply) => {
    if (!deps.anonSignup) throw new AppError(503, 'guest_unavailable', 'guest access is not configured');
    const ipHash = createHash('sha256').update(`guest:${req.ip}`).digest();
    // reserve a slot first (count and insert under one per-network lock), so parallel requests can't both get the last one
    const slot = await db.tx(async (q) => {
      await q.query(`SELECT pg_advisory_xact_lock(hashtext('guest:' || encode($1, 'hex')))`, [ipHash]);
      const { rows: [c] } = await q.query<any>(`SELECT count(*)::int n FROM guest_signups WHERE ip_hash = $1 AND at > now() - interval '1 hour'`, [ipHash]);
      if (c.n >= guestMax) throw new AppError(429, 'too_many_guests', 'too many guest sessions from this network; try again later or create an account');
      const { rows: [r] } = await q.query<any>(`INSERT INTO guest_signups (ip_hash) VALUES ($1) RETURNING id`, [ipHash]);
      return r.id as string;
    });
    let s: GuestSession;
    try { s = await deps.anonSignup(req.ip); }
    catch (err) { await db.query(`DELETE FROM guest_signups WHERE id = $1 AND user_id IS NULL`, [slot]).catch(() => {}); throw err; }   // release it
    await db.tx(async (q) => {
      await q.query(`INSERT INTO users (id, is_guest) VALUES ($1, true) ON CONFLICT (id) DO NOTHING`, [s.user.id]);
      await q.query(`UPDATE guest_signups SET user_id = $2 WHERE id = $1`, [slot, s.user.id]);
      await q.query(`DELETE FROM guest_signups WHERE at < now() - interval '1 day'`);
    });
    reply.header('cache-control', 'no-store');
    return reply.status(201).send({ accessToken: s.access_token, refreshToken: s.refresh_token, expiresIn: s.expires_in, userId: s.user.id, isGuest: true });
  });

  app.get('/api/v2/me', async (req) => {
    const me = user(req);
    const { rows: [p] } = await db.query<any>(`SELECT u.id, u.email_enc, u.phone_enc, u.status, p.* FROM users u LEFT JOIN profiles p ON p.user_id = u.id WHERE u.id = $1`, [me.userId]);
    if (p) { p.email = pii.open(p.email_enc, 'email'); p.phone_e164 = pii.open(p.phone_enc, 'phone'); delete p.email_enc; delete p.phone_enc; }
    if (!p || p.status !== 'active') return { onboarded: false };
    // names and dates come from content's catalog (the app has it from /catalog/institutions); identity keeps codes
    const { rows: targets } = await db.query(`SELECT t.priority, c.unit_id, c.unit_code, c.institution_code, c.is_active
      FROM academic_targets t JOIN catalog_units c ON c.unit_id = t.unit_id WHERE t.user_id = $1 ORDER BY t.priority`, [me.userId]);
    const { rows: consents } = await db.query(CURRENT_CONSENTS, [me.userId]);
    p.analytics_consent = consents.some((c: any) => c.purpose === 'analytics' && c.granted);
    const extra = p.profile_data && typeof p.profile_data === 'object' ? p.profile_data : {};
    const savedSelections = p.target_selections && typeof p.target_selections === 'object' && Object.keys(p.target_selections).length > 0
      ? p.target_selections
      : targets.reduce((acc: Record<string, string[]>, t: any) => {
          const code = String(t.institution_code ?? '').toLowerCase();
          if (!code) return acc;
          (acc[code] ??= []).push(`${t.institution_code}_${t.unit_code}`);
          return acc;
        }, {});
    delete p.profile_data;
    delete p.target_selections;
    const profileOut = {
      ...extra,
      ...p,
      name: p.display_name ?? extra.name ?? '',
      phone: p.phone_e164 ?? '',
      targetSelections: savedSelections,
    };
    return { onboarded: !!p.onboarded_at, isGuest: !!me.isGuest, profile: profileOut, targets, staffRole: me.staffRole };
  });

  // Create-or-update. The first call registers the learner and emits user.registered.
  app.put('/api/v2/me/profile', async (req) => {
    const me = user(req);
    const { base: b, profileData, targetSelections } = normalizeProfileRequest(req.body);
    return db.tx(async (q) => {
      const { rows: [u] } = await q.query<any>(`INSERT INTO users (id, email_enc, email_lookup, phone_enc, phone_lookup, phone_last4) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (id) DO UPDATE SET email_enc = coalesce(EXCLUDED.email_enc, users.email_enc), email_lookup = coalesce(EXCLUDED.email_lookup, users.email_lookup),
          phone_enc = coalesce(EXCLUDED.phone_enc, users.phone_enc), phone_lookup = coalesce(EXCLUDED.phone_lookup, users.phone_lookup),
          phone_last4 = coalesce(EXCLUDED.phone_last4, users.phone_last4)
        RETURNING (xmax = 0) AS created, status`, [me.userId, pii.seal(b.email, 'email'), pii.lookup(b.email, 'email'),
          pii.seal(b.phone, 'phone'), pii.lookup(b.phone, 'phone'), b.phone ? b.phone.slice(-4) : null]);
      await q.query(`UPDATE users SET is_guest = $2 WHERE id = $1 AND is_guest IS DISTINCT FROM $2`, [me.userId, !!me.isGuest]);
      if (u.status === 'deleted') throw notFound('account');
      // registration is the first completed profile (a guest's users row already exists from guest signup)
      const { rows: [prev] } = await q.query<any>(`SELECT hsc_batch, district, onboarded_at, profile_data, target_selections FROM profiles WHERE user_id = $1 FOR UPDATE`, [me.userId]);
      const firstProfile = !prev?.onboarded_at;
      if (firstProfile && !me.staffRole && await isOff('registration')) throw new AppError(403, 'feature_off', 'new accounts are not possible right now; please try again later');
      if (b.collegeId) {
        const { rows: [c] } = await q.query(`SELECT 1 FROM catalog_institutions WHERE institution_id = $1 AND institution_kind = 'college' AND is_active`, [b.collegeId]);
        if (!c) throw new AppError(400, 'unknown_college', 'collegeId is not a college in the catalog');
      }
      const mergedProfileData: Record<string, unknown> = {
        ...(prev?.profile_data && typeof prev.profile_data === 'object' ? prev.profile_data : {}),
        ...profileData,
      };
      if (b.hscBatch !== undefined && b.hscBatch !== prev?.hsc_batch) {
        if (profileData.hscBatch === undefined) delete mergedProfileData.hscBatch;
        if (profileData.academicBatch === undefined) delete mergedProfileData.academicBatch;
      }
      if (b.district !== undefined && b.district !== prev?.district && profileData.districtName === undefined) {
        delete mergedProfileData.districtName;
      }
      const nextTargetSelections = targetSelections ?? (prev?.target_selections && typeof prev.target_selections === 'object' ? prev.target_selections : {});
      await q.query(`INSERT INTO profiles (user_id, display_name, curriculum, hsc_batch, district, college_id, locale, profile_data, target_selections, onboarded_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, now())
        ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name, curriculum = EXCLUDED.curriculum, hsc_batch = EXCLUDED.hsc_batch,
          district = EXCLUDED.district, college_id = EXCLUDED.college_id, locale = EXCLUDED.locale,
          profile_data = EXCLUDED.profile_data, target_selections = EXCLUDED.target_selections, updated_at = now()`,
        [me.userId, b.displayName, b.curriculum ?? null, b.hscBatch ?? null, b.district ?? null, b.collegeId ?? null, b.locale,
          JSON.stringify(mergedProfileData), JSON.stringify(nextTargetSelections)]);
      // a profile edit never changes consent unless it says so
      if (b.analyticsConsent !== undefined) await setConsent(q, me.userId, 'analytics', b.analyticsConsent, 'app');
      if (firstProfile) await emit(q, Topics.userRegistered, me.userId, { userId: me.userId, displayName: b.displayName, isGuest: !!me.isGuest });
      else await emit(q, Topics.profileChanged, me.userId, { userId: me.userId, displayName: b.displayName, isGuest: !!me.isGuest, locale: b.locale });
      await emitCard(q, me.userId);
      return { ok: true, created: firstProfile };
    });
  });

  /** Appends to the consent ledger (hash-chained, never edited) when the choice changes. Returns whether it changed. */
  async function setConsent(q: Queryable, userId: string, purpose: Purpose, granted: boolean, source: 'app' | 'web' | 'support' | 'sign_out_reset') {
    await q.query(`SELECT pg_advisory_xact_lock(hashtext('consent:' || $1))`, [userId]);
    const { rows: [cur] } = await q.query<any>(`SELECT granted, policy_version FROM consents WHERE user_id = $1 AND purpose = $2 ORDER BY id DESC LIMIT 1`, [userId, purpose]);
    if (cur && cur.granted === granted && cur.policy_version === CONSENT_POLICY_VERSION) return false;
    if (!cur && !granted) return false;                     // never granted: nothing to withdraw
    const { rows: [row] } = await q.query<any>(`INSERT INTO consents (user_id, purpose, policy_version, granted, source) VALUES ($1,$2,$3,$4,$5) RETURNING at, chain_pos`,
      [userId, purpose, CONSENT_POLICY_VERSION, granted, source]);
    await emit(q, Topics.consentChanged, userId, { userId, purpose, granted, policyVersion: CONSENT_POLICY_VERSION, at: new Date(row.at).toISOString(),
      revision: Number(row.chain_pos) });
    return true;
  }
  /** Locks the user row (always first, before any consent lock) so deletion and learner writes never pass each other. */
  const activeUser = async (q: Queryable, userId: string) => {
    const { rows: [u] } = await q.query<any>(`SELECT status FROM users WHERE id = $1 FOR UPDATE`, [userId]);
    if (!u || u.status !== 'active') throw notFound('account');
  };
  const onboarded = async (q: Queryable, userId: string) => {
    await activeUser(q, userId).catch(() => { throw new AppError(409, 'not_onboarded', 'save your profile first'); });
    const { rows: [p] } = await q.query(`SELECT 1 FROM profiles WHERE user_id = $1`, [userId]);
    if (!p) throw new AppError(409, 'not_onboarded', 'save your profile first');
  };

  /** Every optional purpose, opt-in. Exam results, streaks and practice history are the service itself and need no consent.
   *  analytics: optional usage events (withdrawing deletes them); ai_training: AI chats may improve the tutor; marketing: offers. */
  app.get('/api/v2/me/consents', async (req) => {
    const me = user(req);
    const { rows } = await db.query<any>(CURRENT_CONSENTS, [me.userId]);
    return { currentPolicyVersion: CONSENT_POLICY_VERSION, purposes: Purpose.options.map((purpose) => {
      const c = rows.find((r) => r.purpose === purpose);
      return { purpose, granted: !!c?.granted, policyVersion: c?.policy_version ?? null, updatedAt: c?.at ?? null,
        needsReconsent: !!c?.granted && c.policy_version !== CONSENT_POLICY_VERSION };
    }) };
  });
  app.put('/api/v2/me/consents/:purpose', async (req) => {
    const me = user(req); const purpose = Purpose.parse((req.params as any).purpose);
    const { granted } = z.object({ granted: z.boolean() }).strict().parse(req.body);
    return db.tx(async (q) => { await onboarded(q, me.userId); const changed = await setConsent(q, me.userId, purpose, granted, 'app');
      return { purpose, granted, changed, policyVersion: CONSENT_POLICY_VERSION }; });
  });
  /** On sign-out the app resets AI-training consent, so a shared phone never carries one learner's choice to the next. */
  app.post('/api/v2/me/sign-out', async (req) => {
    const me = user(req);
    return db.tx(async (q) => {
      await q.query(`SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, [me.userId]);      // same lock order as every consent write
      return { aiTrainingReset: await setConsent(q, me.userId, 'ai_training', false, 'sign_out_reset') };
    });
  });
  // v1-compatible analytics routes (the shipped app uses these)
  app.get('/api/v2/me/analytics-consent', async (req) => {
    const me = user(req);
    const { rows: [c] } = await db.query<any>(`SELECT granted, policy_version, at FROM consents WHERE user_id = $1 AND purpose = 'analytics' ORDER BY id DESC LIMIT 1`, [me.userId]);
    return { enabled: !!c?.granted, policyVersion: c?.policy_version ?? null, currentPolicyVersion: CONSENT_POLICY_VERSION,
      needsReconsent: !!c?.granted && c.policy_version !== CONSENT_POLICY_VERSION, updatedAt: c?.at ?? null };
  });
  app.put('/api/v2/me/analytics-consent', async (req) => {
    const me = user(req); const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(req.body);
    return db.tx(async (q) => {
      await onboarded(q, me.userId);
      await setConsent(q, me.userId, 'analytics', enabled, 'app');
      return { enabled, policyVersion: CONSENT_POLICY_VERSION, deletesEvents: !enabled };
    });
  });

  app.put('/api/v2/me/targets', async (req) => {
    const me = user(req);
    const { unitIds } = z.object({ unitIds: z.array(z.string().uuid()).max(5) }).parse(req.body);
    if (new Set(unitIds).size !== unitIds.length) throw new AppError(400, 'duplicate_unit', 'each unit once');
    return db.tx(async (q) => {
      await activeUser(q, me.userId);
      const { rows: ok } = await q.query<any>(`SELECT unit_id FROM catalog_units WHERE unit_id = ANY($1::uuid[]) AND is_active`, [unitIds]);
      if (ok.length !== unitIds.length) throw new AppError(400, 'unknown_unit', 'one or more units are not open for admission');
      await q.query(`DELETE FROM academic_targets WHERE user_id = $1`, [me.userId]);
      for (const [i, id] of unitIds.entries()) await q.query(`INSERT INTO academic_targets VALUES ($1, $2, $3)`, [me.userId, id, i + 1]);
      return { targets: unitIds.length };
    });
  });

  /** Removes the sign-ins of deleted accounts. Failed ones stay on the list for the next run. An active staff member's
   *  sign-in also opens the portals, so it is left alone. */
  let removing: Promise<void> | null = null;
  const removeSignIns = () => removing ??= (async () => {
    if (!deps.deleteAuthUser) return;
    const { rows } = await db.query<{ id: string }>(`SELECT u.id FROM users u WHERE u.status = 'deleted' AND u.auth_removed_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM staff_members s WHERE s.user_id = u.id AND s.is_active) ORDER BY u.deleted_at LIMIT 100`);
    for (const { id } of rows) {
      try { await deps.deleteAuthUser(id); await db.query(`UPDATE users SET auth_removed_at = now() WHERE id = $1`, [id]); }
      catch (err) { app.log.error({ err, userId: id }, 'sign-in of a deleted account not removed yet'); }
    }
  })().finally(() => { removing = null; });

  app.delete('/api/v2/me', async (req, reply) => {
    const me = user(req);
    await db.tx(async (q) => {
      const { rows: [works] } = await q.query(`SELECT 1 FROM staff_members WHERE user_id = $1 AND is_active`, [me.userId]);
      if (works) throw conflict('staff_account', 'this account also opens a staff portal; ask an admin to remove that access first');
      // The user row stays (consents, support history and the audit trail point at it); personal data goes.
      const { rows } = await q.query(`UPDATE users SET status = 'deleted', deleted_at = now(), email_enc = NULL, email_lookup = NULL, phone_enc = NULL, phone_lookup = NULL, phone_last4 = NULL WHERE id = $1 AND status <> 'deleted' RETURNING id`, [me.userId]);
      if (!rows.length) throw notFound('account');
      for (const purpose of Purpose.options) await setConsent(q, me.userId, purpose, false, 'app');
      for (const t of ['profiles', 'profile_details', 'avatars']) await q.query(`DELETE FROM ${t} WHERE user_id = $1`, [me.userId]);
      await q.query(`DELETE FROM academic_targets WHERE user_id = $1`, [me.userId]);
      await q.query(`UPDATE support_requests SET body = '[deleted by the learner]', subject = '[deleted]' WHERE user_id = $1`, [me.userId]);
      await q.query(`UPDATE support_notes n SET body = '[deleted]' FROM support_requests r WHERE r.id = n.request_id AND r.user_id = $1 AND NOT n.from_staff`, [me.userId]);
      await emit(q, Topics.userDeleted, me.userId, { userId: me.userId });
    });
    void removeSignIns().catch((err) => app.log.error({ err }, 'sign-in removal failed'));
    return reply.status(202).send({ status: 'deletion_scheduled' });
  });

  const StaffRole = z.enum(['super_admin', 'admin', 'content_lead', 'question_setter', 'reviewer', 'support', 'finance', 'analyst']);
  const StaffPermissionSchema = z.enum(STAFF_PERMISSIONS);
  app.put('/api/v2/management/staff/:userId', async (req) => {
    const actor = staff(req, 'super_admin'); const { userId } = z.object({ userId: z.string().uuid() }).parse(req.params);
    if (byPortal(req.body)) {
      const b = z.object({ access: PortalChoice, active: z.boolean().default(true) }).strict().parse(req.body);
      const { rows: [s] } = await db.query(`SELECT 1 FROM staff_members WHERE user_id = $1`, [userId]);
      if (!s) throw notFound('staff member');
      return setStaff(actor.userId, userId, chosen(b.access, b.active));
    }
    const b = z.object({
      role: StaffRole,
      active: z.boolean().default(true),
      permissions: z.array(StaffPermissionSchema).nullable().optional(),
    }).parse(req.body);
    return setStaff(actor.userId, userId, b);
  });

  /** `access` in the body is the portals-and-tabs choice; without it the older role form applies. */
  const byPortal = (body: unknown) => !!body && typeof body === 'object' && 'access' in body;
  const PortalChoice = z.union([z.literal('full'), PortalAccessIn]);
  const chosen = (access: z.infer<typeof PortalChoice>, active: boolean): StaffChange => access === 'full'
    ? { role: 'super_admin', active, permissions: null, access: null }
    : { role: accessRole(access), active, permissions: accessPermissions(access), access };

  /** Add someone by email with chosen portals and tabs. Without an account yet they are invited; the access is stored
   *  now and works once they accept, because only the owner of that mailbox can sign in as them. */
  async function addByEmail(actorId: string, email: string, access: z.infer<typeof PortalChoice>) {
    const change = chosen(access, true);
    const lookup = pii.lookup(email, 'email');
    const { rows: [known] } = await db.query<any>(`SELECT id FROM users WHERE email_lookup = $1 AND status <> 'deleted'`, [lookup]);
    if (known && (await db.query(`SELECT 1 FROM staff_members WHERE user_id = $1 AND is_active`, [known.id])).rows.length)
      throw conflict('already_staff', 'this person already has access; change it in the list below');
    let userId = known?.id as string | undefined; let invited = false;
    if (!userId || (deps.verifyEmail && !(await deps.verifyEmail(userId, email)))) {
      if (!deps.invite) throw new AppError(503, 'not_configured', 'invitations are not configured on this server');
      ({ userId, invited } = await deps.invite(email, setPasswordUrl(firstPortal(change.access ?? null))));
    }
    const id = userId!;
    await db.tx(async (q) => {
      // an address someone typed into another account's profile without proving it is theirs goes to its owner
      await q.query(`UPDATE users SET email_enc = NULL, email_lookup = NULL WHERE email_lookup = $1 AND id <> $2`, [lookup, id]);
      const { rows: [u] } = await q.query<any>(`INSERT INTO users (id, email_enc, email_lookup) VALUES ($1, $2, $3)
        ON CONFLICT (id) DO UPDATE SET email_enc = coalesce(users.email_enc, EXCLUDED.email_enc), email_lookup = coalesce(users.email_lookup, EXCLUDED.email_lookup)
          WHERE users.status <> 'deleted' RETURNING id`, [id, pii.seal(email, 'email'), lookup]);
      if (!u) throw conflict('account_deleted', 'this person deleted their Prep404 account; use another email');
    });
    const out = await setStaff(actorId, id, { ...change, invited });
    return { ...out, invited };
  }

  app.post('/api/v2/management/staff/:userId/invite', async (req) => {
    const actor = staff(req, 'super_admin'); const { userId } = z.object({ userId: z.string().uuid() }).parse(req.params);
    if (!deps.invite) throw new AppError(503, 'not_configured', 'invitations are not configured on this server');
    // reserving the send first keeps two quick clicks from mailing twice
    const { rows: [s] } = await db.query<any>(`UPDATE staff_members s SET invited_at = now() FROM users u
      WHERE u.id = s.user_id AND s.user_id = $1 AND s.is_active AND s.accepted_at IS NULL AND s.invited_at < now() - interval '1 minute'
      RETURNING s.access, u.email_enc`, [userId]);
    if (!s) throw conflict('not_waiting', 'no invitation is waiting for this person, or one was sent less than a minute ago');
    const email = pii.open(s.email_enc, 'email');
    if (!email) throw notFound('email');
    const r = await deps.invite(email, setPasswordUrl(firstPortal(normalizeAccess(s.access))));
    // they accepted meanwhile (or signed in another way with the same address): nothing to send
    if (!r.invited) await db.query(`UPDATE staff_members SET accepted_at = now() WHERE user_id = $1 AND accepted_at IS NULL`, [userId]);
    await db.tx((q) => writeAudit(q, actor.userId, 'staff.invite.resent', 'user', userId, { sent: r.invited }, req.ip));
    return { sent: r.invited };
  });

  app.post('/api/v2/management/staff', async (req, reply) => {
    const actor = staff(req, 'super_admin');
    if (byPortal(req.body)) {
      const b = z.object({ email: z.string().trim().toLowerCase().email().max(254), access: PortalChoice }).strict().parse(req.body);
      return reply.status(201).send(await addByEmail(actor.userId, b.email, b.access));
    }
    const b = z.object({
      email: z.string().trim().toLowerCase().email().max(254),
      role: StaffRole,
      permissions: z.array(StaffPermissionSchema).nullable().optional(),
    }).parse(req.body);
    const { rows: [u] } = await db.query<any>(`SELECT id FROM users WHERE email_lookup = $1 AND status <> 'deleted'`, [pii.lookup(b.email, 'email')]);
    if (!u) throw new AppError(404, 'not_signed_up', 'no Prep404 account uses that email yet; ask them to sign in once, then add them');
    if (deps.verifyEmail && !(await deps.verifyEmail(u.id, b.email))) {
      throw new AppError(403, 'email_unverified', 'that email is not verified on the user auth account');
    }
    return reply.status(201).send(await setStaff(actor.userId, u.id, { role: b.role, active: true, permissions: b.permissions }));
  });

  /** access: undefined or null = the role decides. invited: an email was just sent. */
  type StaffChange = { role: z.infer<typeof StaffRole>; active: boolean; permissions?: StaffPermission[] | null; access?: PortalAccess | null; invited?: boolean };
  async function setStaff(actorId: string, userId: string, b: StaffChange) {
    const actor = { userId: actorId };
    return db.tx(async (q) => {
      const { rows: [before] } = await q.query<any>(`SELECT role, is_active, permissions, access FROM staff_members WHERE user_id = $1 FOR UPDATE`, [userId]);
      const nextPerms = b.permissions === undefined
        ? (before && before.role === b.role ? normalizePermissions(before.permissions) : null)
        : (b.permissions === null ? null : normalizePermissions(b.permissions));
      const access = b.access ?? null;
      await q.query(`INSERT INTO staff_members (user_id, role, is_active, permissions, access, invited_at) VALUES ($1, $2, $3, $4, $5, CASE WHEN $6::boolean THEN now() END)
        ON CONFLICT (user_id) DO UPDATE SET role = EXCLUDED.role, is_active = EXCLUDED.is_active, permissions = EXCLUDED.permissions, access = EXCLUDED.access,
          invited_at = coalesce(EXCLUDED.invited_at, staff_members.invited_at), accepted_at = CASE WHEN $6::boolean THEN NULL ELSE staff_members.accepted_at END,
          token_version = staff_members.token_version + 1`,
        [userId, b.role, b.active, nextPerms, access && JSON.stringify(access), !!b.invited]);
      const { rows: [{ token_version }] } = await q.query<any>(`SELECT token_version FROM staff_members WHERE user_id = $1`, [userId]);
      await q.query(`INSERT INTO audit_log (actor_id, action, target_type, target_id, before, after) VALUES ($1, 'staff.upsert', 'user', $2, $3, $4)`,
        [actor.userId, userId, before ? JSON.stringify(before) : null, JSON.stringify({ role: b.role, active: b.active, permissions: nextPerms, access, ...(b.invited ? { invited: true } : {}) })]);
      // the role claim is pushed to Supabase app_metadata by the staff-claims consumer of this event
      // community keeps teacher and mentor records in step when portals are chosen (or a choice ends)
      const managed = access ?? (before?.access && !(b.active && b.role === 'super_admin') ? {} : null);
      const { rows: [p] } = managed ? await q.query<any>(`SELECT display_name FROM profiles WHERE user_id = $1`, [userId]) : { rows: [] };
      await emit(q, 'staff.role_changed', userId, { userId, role: b.active ? b.role : null, ...(managed ? { portals: {
        version: token_version, teacher: b.active && canTeach(managed), mentor: b.active && canMentor(managed), displayName: p?.display_name ?? null, by: actor.userId } } : {}) });
      return {
        userId,
        role: b.role,
        active: b.active,
        permissions: nextPerms,
        access,
        effectivePermissions: resolveStaffPermissions(b.active ? b.role : null, nextPerms),
        tokenVersion: token_version as number,
      };
    }).then(async (out) => {
      // after commit: older tokens stop carrying the role at once (every service checks staff:<id>); if Redis is
      // down, staff checks fail closed until the consumer or the start-up sync writes it
      await publishStaff(userId, out.tokenVersion, b.active, out.permissions, out.access).catch((e) => app.log.warn({ err: e }, 'staff state not published'));
      return out;
    });
  }

  app.get('/api/v2/staff/me', async (req) => {
    const me = user(req);
    const { rows: [s] } = await db.query<any>(
      `SELECT s.role, s.is_active, s.permissions, s.access, s.invited_at, s.accepted_at, s.token_version, u.email_enc, p.display_name
         FROM staff_members s JOIN users u ON u.id = s.user_id LEFT JOIN profiles p ON p.user_id = s.user_id
        WHERE s.user_id = $1`,
      [me.userId],
    );
    if (!s || !s.is_active) {
      return { userId: me.userId, isStaff: false, role: null, isActive: false, permissions: [], hasCustomPermissions: false };
    }
    if (s.invited_at && !s.accepted_at) await db.query(`UPDATE staff_members SET accepted_at = now() WHERE user_id = $1 AND accepted_at IS NULL`, [me.userId]);
    const custom = normalizePermissions(s.permissions);
    return {
      userId: me.userId,
      // {admin, staff, mentor}: the chosen tabs of each portal; null = no choice made, the role decides
      access: normalizeAccess(s.access),
      isStaff: true,
      role: s.role,
      isActive: s.is_active,
      email: pii.open(s.email_enc, 'email'),
      displayName: s.display_name ?? null,
      permissions: resolveStaffPermissions(s.role, custom),
      customPermissions: custom,
      hasCustomPermissions: custom !== null,
      // false when this sign-in's role is refused by the staff check (older or missing staff version, or no
      // Redis entry): every staff page will say "staff role required" until POST /api/v2/staff/me/resync + a token refresh
      sessionInSync: me.staffRole === s.role,
    };
  });

  // ---------- app bootstrap + config ----------
  let cachedUniversities: { items: unknown[]; expiresAt: number } | null = null;
  /** First call the app makes. Works signed out; a signed-in learner also gets their onboarding state. */
  app.get('/api/v2/app/bootstrap', async (req, reply) => {
    const { rows } = await db.query<{ key: string; value: unknown }>(`SELECT key, value FROM app_config WHERE is_public ORDER BY key`);
    const config = Object.fromEntries(rows.map((r) => [r.key, r.value]));
    let me: { onboarded: boolean; isGuest: boolean; staffRole: string | null } | null = null;
    if (req.principal) {
      const { rows: [u] } = await db.query<any>(`SELECT p.onboarded_at FROM users u LEFT JOIN profiles p ON p.user_id = u.id WHERE u.id = $1 AND u.status <> 'deleted'`, [req.principal.userId]);
      me = { onboarded: !!u?.onboarded_at, isGuest: !!req.principal.isGuest, staffRole: req.principal.staffRole };
    }
    let universities: unknown[] | undefined;
    const contentUrl = deps.serviceUrls?.content;
    if (contentUrl) {
      const nowMs = Date.now();
      const force = (req.query as Record<string, unknown>)?.forceRefresh === 'true';
      if (!force && cachedUniversities && cachedUniversities.expiresAt > nowMs) {
        universities = cachedUniversities.items;
      } else {
        try {
          const r = await (deps.fetchImpl ?? fetch)(`${contentUrl.replace(/\/+$/, '')}/api/v2/catalog/institutions`, {
            signal: AbortSignal.timeout(2500),
          });
          if (r.ok) {
            const d = await r.json() as { institutions?: unknown[] };
            if (Array.isArray(d.institutions)) {
              universities = d.institutions;
              cachedUniversities = { items: universities, expiresAt: nowMs + 60_000 };
            }
          }
        } catch {
          universities = cachedUniversities?.items;
        }
      }
    }
    reply.header('cache-control', req.principal ? 'private, no-store' : 'public, max-age=60').header('vary', 'Authorization');
    return { serverTime: new Date().toISOString(), config, me, ...(universities ? { universities } : {}) };
  });

  app.get('/api/v2/management/app-config', async (req) => {
    requirePermission(req, 'audit', 'admin');
    const { rows } = await db.query(`SELECT key, value, is_public, updated_by, updated_at FROM app_config ORDER BY key`);
    return { items: rows };
  });

  app.put('/api/v2/management/app-config/:key', async (req) => {
    const actor = requirePermission(req, 'audit', 'admin');
    const { key } = z.object({ key: z.string().regex(/^[a-z][a-z0-9_.]{1,63}$/) }).parse(req.params);
    const b = z.object({ value: z.unknown().refine((v) => v !== undefined, 'value is required'), isPublic: z.boolean().optional() }).parse(req.body);
    // business settings have a fixed shape and range: a typo can't reach the services that use them
    if (isSettingKey(key)) {
      const ok = SettingDefs[key].safeParse(b.value);
      if (!ok.success) throw new AppError(400, 'invalid_setting', `${key}: ${ok.error.issues.map((i) => i.message).join('; ')}`);
    }
    if (key === 'features' && !FeatureSwitches.safeParse(b.value).success) throw new AppError(400, 'invalid_setting', 'features: each switch is true or false, and only known ones are possible');
    const saved = await db.tx(async (q) => {
      const { rows: [before] } = await q.query<any>(`SELECT value, is_public FROM app_config WHERE key = $1 FOR UPDATE`, [key]);
      const { rows: [after] } = await q.query<any>(`INSERT INTO app_config (key, value, is_public, updated_by) VALUES ($1, $2, coalesce($3, false), $4)
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, is_public = coalesce($3, app_config.is_public), updated_by = EXCLUDED.updated_by,
          updated_at = now(), revision = app_config.revision + 1
        RETURNING key, value, is_public, updated_at, revision`, [key, JSON.stringify(b.value), b.isPublic ?? null, actor.userId]);
      if (isSettingKey(key)) await emit(q, CONFIG_TOPIC, actor.userId, ConfigChanged.parse({ key, value: after.value, revision: Number(after.revision) }));
      await q.query(`INSERT INTO audit_log (actor_id, action, target_type, target_id, before, after) VALUES ($1, 'app_config.set', 'app_config', $2, $3, $4)`,
        [actor.userId, key, before ? JSON.stringify(before) : null, JSON.stringify({ value: after.value, is_public: after.is_public })]);
      return after;
    });
    // a switch that is saved but does not reach the services must not look like one that works
    if (key === 'features' && deps.kv) {
      try { await deps.kv.set(OFF_KEY, JSON.stringify(offList(saved.value))); }
      catch { throw new AppError(503, 'switch_not_applied', 'the switch is saved but the services could not be told; save it again in a minute'); }
    }
    return saved;
  });

  // ---------- audit log: every service's staff actions land here ----------
  async function onEvent(e: EventEnvelope) {
    await consumeOnce(db, e, async (env, q) => {
      if (env.topic === 'staff.role_changed') {
        // the current row, not the event's copy: two quick changes may arrive out of order, the last state wins.
        // A failed call throws, the event is not marked done, and the bus retries it.
        const userId = (env.payload as any).userId as string;
        const { rows: [s] } = await q.query<any>(`SELECT role, is_active, token_version, permissions, access FROM staff_members WHERE user_id = $1`, [userId]);
        if (s) await publishStaff(userId, s.token_version, s.is_active, normalizePermissions(s.permissions), normalizeAccess(s.access));
        if (!deps.setStaffClaim) return;
        await deps.setStaffClaim(userId, s?.is_active ? s.role : null, s?.token_version ?? 0);
        return;
      }
      if (env.topic === Topics.catalogChanged) {
        const c = CatalogChanged.parse(env.payload);
        // snapshots can arrive out of order: apply only one newer than what we hold
        const { rows: newer } = await q.query(`INSERT INTO catalog_institutions VALUES ($1, $2, $3, $4, $5) ON CONFLICT (institution_id)
          DO UPDATE SET institution_code = EXCLUDED.institution_code, institution_kind = EXCLUDED.institution_kind, is_active = EXCLUDED.is_active,
            revision = EXCLUDED.revision WHERE catalog_institutions.revision < EXCLUDED.revision RETURNING 1`,
          [c.institutionId, c.institutionCode, c.institutionKind, c.isActive, c.revision]);
        if (!newer.length) return;
        // a unit removed from the list is kept but closed: learners' existing targets still point at it
        await q.query(`UPDATE catalog_units SET is_active = false, updated_at = now() WHERE institution_id = $1 AND NOT (unit_id = ANY($2::uuid[]))`,
          [c.institutionId, c.units.map((u) => u.unitId)]);
        for (const u of c.units) await q.query(`INSERT INTO catalog_units (unit_id, institution_id, institution_code, institution_kind, unit_code, is_active)
          VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (unit_id) DO UPDATE SET institution_code = EXCLUDED.institution_code, institution_kind = EXCLUDED.institution_kind,
            unit_code = EXCLUDED.unit_code, is_active = EXCLUDED.is_active, updated_at = now()`,
          [u.unitId, c.institutionId, c.institutionCode, c.institutionKind, u.unitCode, u.isActive]);
        return;
      }
      if (env.topic !== Topics.staffAudited) return;
      const a = StaffAudited.parse(env.payload);
      await q.query(`INSERT INTO audit_log (actor_id, action, target_type, target_id, before, after, at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [a.actorId, `${a.service}:${a.action}`, a.targetType, a.targetId, a.before == null ? null : JSON.stringify(a.before),
         a.after == null ? null : JSON.stringify(a.after), a.at]);
    });
  }
  deps.bus?.subscribe('identity', [Topics.staffAudited, Topics.catalogChanged, 'staff.role_changed'], onEvent);
  const writeAudit = (q: any, actorId: string, action: string, targetType: string, targetId: string | null, after: unknown, ip?: string) =>
    q.query(`INSERT INTO audit_log (actor_id, action, target_type, target_id, after, ip) VALUES ($1,$2,$3,$4,$5,$6)`,
      [actorId, action, targetType, targetId, JSON.stringify(after), ip ?? null]);

  app.get('/api/v2/management/audit-log', async (req) => {
    requirePermission(req, 'audit', 'super_admin', 'admin');
    const f = z.object({ actorId: z.string().uuid().optional(), action: z.string().max(80).optional(), targetType: z.string().max(40).optional(),
      targetId: z.string().max(200).optional(), before: z.coerce.number().int().positive().optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
    // the name and role are today's, for reading; the actor's id is what the log itself keeps
    const { rows } = await db.query<any>(`SELECT a.id, a.actor_id, p.display_name actor_name, s.role actor_role, a.action, a.target_type, a.target_id, a.before, a.after,
        host(a.ip) ip, a.at FROM audit_log a LEFT JOIN profiles p ON p.user_id = a.actor_id LEFT JOIN staff_members s ON s.user_id = a.actor_id
      WHERE ($1::uuid IS NULL OR a.actor_id = $1) AND ($2::text IS NULL OR a.action LIKE $2 || '%') AND ($3::text IS NULL OR a.target_type = $3)
        AND ($4::text IS NULL OR a.target_id = $4) AND ($5::bigint IS NULL OR a.id < $5)
      ORDER BY a.id DESC LIMIT $6`, [f.actorId ?? null, f.action ?? null, f.targetType ?? null, f.targetId ?? null, f.before ?? null, f.limit]);
    return { items: rows, next: rows.length === f.limit ? rows.at(-1).id : null };
  });

  // ---------- staff ----------
  app.get('/api/v2/management/staff', async (req) => {
    requirePermission(req, 'staff_admin', 'super_admin', 'admin');
    const { rows } = await db.query<any>(`SELECT s.user_id, s.role, s.is_active, s.permissions, s.access, s.invited_at, s.accepted_at, s.created_at,
        u.email_enc, p.display_name, p.avatar_url, d.university, d.subjects,
        (SELECT max(at) FROM audit_log a WHERE a.actor_id = s.user_id) last_action_at
      FROM staff_members s
      JOIN users u ON u.id = s.user_id
      LEFT JOIN profiles p ON p.user_id = s.user_id
      LEFT JOIN profile_details d ON d.user_id = s.user_id
      ORDER BY s.is_active DESC, s.role, p.display_name, s.user_id`);
    return {
      items: rows.map(({ email_enc, permissions, subjects, ...r }) => {
        const custom = normalizePermissions(permissions);
        return {
          ...r,
          avatar_url: r.avatar_url ?? null,
          university: r.university ?? null,
          subjects: Array.isArray(subjects) ? subjects : [],
          access: normalizeAccess(r.access),
          permissions: custom,
          effective_permissions: resolveStaffPermissions(r.is_active ? r.role : null, custom),
          email: pii.open(email_enc, 'email'),
        };
      }),
    };
  });
  /** Resync access: when someone's sign-in carries an older staff version than the server's, every service refuses their role.
   *  This writes the server's current role and version to both places a staff check reads: the revocation entry (Redis)
   *  and the sign-in claim (Supabase app_metadata), and waits for both, so the answer says whether it worked.
   *  The person must still sign in again (or refresh) to get a token with the new claim. */
  async function resyncStaff(actorId: string, userId: string, ip: string, self: boolean) {
    const { rows: [s] } = await db.query<any>(`SELECT role, is_active, token_version, permissions, access FROM staff_members WHERE user_id = $1`, [userId]);
    if (!s) throw notFound('staff member');
    if (!deps.setStaffClaim || !deps.kv) throw new AppError(503, 'not_configured', 'access sync is not configured on this server');
    const role = s.is_active ? s.role : null;
    const action = self ? 'staff.resync_self' : 'staff.resync';
    try {
      await publishStaff(userId, s.token_version, s.is_active, normalizePermissions(s.permissions), normalizeAccess(s.access));
      await deps.setStaffClaim(userId, role, s.token_version);
    } catch (err) {
      await db.tx((q) => writeAudit(q, actorId, `${action}.failed`, 'user', userId, { error: (err as Error).message.slice(0, 200) }, ip)).catch(() => {});
      throw new AppError(502, 'resync_failed', 'access could not be updated; nothing was changed for this person, try again');
    }
    await db.tx((q) => writeAudit(q, actorId, action, 'user', userId, { role, version: s.token_version }, ip));
    return { userId, role, active: s.is_active, tokenVersion: s.token_version, signInAgain: true };
  }
  app.post('/api/v2/management/staff/:userId/resync', async (req) => {
    const actor = staff(req, 'super_admin'); const { userId } = z.object({ userId: z.string().uuid() }).parse(req.params);
    return resyncStaff(actor.userId, userId, req.ip, false);
  });
  /** Resync my own access. Needs only a sign-in, not a working staff role: a stale sign-in is exactly what this repairs,
   *  so asking for the role would lock out the person it is for, a super admin included. Safe to offer to anyone because
   *  it writes only what staff_members already says about the caller; it cannot grant a role the database does not hold. */
  app.post('/api/v2/staff/me/resync', async (req) => {
    const me = user(req);
    return resyncStaff(me.userId, me.userId, req.ip, true);
  });
  app.post('/api/v2/management/staff/:userId/reset-password', async (req) => {
    const actor = staff(req, 'super_admin'); const { userId } = z.object({ userId: z.string().uuid() }).parse(req.params);
    if (!deps.sendPasswordReset) throw new AppError(503, 'not_configured', 'password reset is not configured');
    const { rows: [s] } = await db.query<any>(`SELECT u.email_enc, s.access FROM staff_members s JOIN users u ON u.id = s.user_id WHERE s.user_id = $1 AND s.is_active`, [userId]);
    const email = pii.open(s?.email_enc, 'email');
    if (!email) throw notFound('active staff member with an email');
    // the request is audited before the provider call, so a sent email always has a record; the outcome is a second entry
    await db.tx((q) => writeAudit(q, actor.userId, 'staff.reset_password.requested', 'user', userId, {}, req.ip));
    try { await deps.sendPasswordReset(email, setPasswordUrl(firstPortal(normalizeAccess(s.access)))); }       // Supabase mails the link; we never see or set the password
    catch (err) {
      await db.tx((q) => writeAudit(q, actor.userId, 'staff.reset_password.failed', 'user', userId, { error: (err as Error).message.slice(0, 200) }, req.ip)).catch(() => {});
      throw err;
    }
    await db.tx((q) => writeAudit(q, actor.userId, 'staff.reset_password', 'user', userId, { sent: true }, req.ip))
      .catch((e) => app.log.error({ err: e, userId }, 'reset sent but its outcome was not audited'));
    return { sent: true };
  });

  // ---------- support desk ----------
  const CONTACT = /(\+?88)?01[3-9]\d{8}|[\w.+-]+@[\w-]+\.[\w.]+/;
  app.post('/api/v2/support/requests', async (req, reply) => {
    const me = user(req); const idem = z.string().min(8).max(128).optional().parse(req.headers['idempotency-key']);
    const b = z.object({ category: z.enum(['payment', 'exam', 'account', 'content', 'bug', 'other']), subject: z.string().trim().min(3).max(140),
      body: z.string().trim().min(10).max(4000), refId: z.string().max(100).optional() }).parse(req.body);
    // the user row lock serialises one learner's case writes: the key lookup, the open-case cap and the insert
    const out = await db.tx(async (q) => {
      await activeUser(q, me.userId);
      if (idem) { const { rows: [x] } = await q.query<any>(`SELECT id, status FROM support_requests WHERE user_id = $1 AND idempotency_key = $2`, [me.userId, idem]);
        if (x) return { code: 200, body: x }; }
      const { rows: [open] } = await q.query<any>(`SELECT count(*)::int n FROM support_requests WHERE user_id = $1 AND status IN ('open', 'in_progress')`, [me.userId]);
      if (open.n >= 5) throw new AppError(429, 'too_many_open', 'you already have 5 open requests; we will reply to those first');
      const { rows: [r] } = await q.query<any>(`INSERT INTO support_requests (user_id, category, subject, body, ref_id, idempotency_key)
        VALUES ($1,$2,$3,$4,$5,$6) RETURNING id, status, created_at`, [me.userId, b.category, b.subject, b.body, b.refId ?? null, idem ?? null]);
      return { code: 201, body: r };
    });
    return reply.status(out.code).send(out.body);        // only after the commit
  });
  app.get('/api/v2/support/requests', async (req) => {
    const me = user(req);
    const { rows } = await db.query(`SELECT r.id, r.category, r.subject, r.body, r.ref_id, r.status, r.created_at, r.updated_at,
        coalesce((SELECT json_agg(json_build_object('body', n.body, 'fromStaff', n.from_staff, 'at', n.at) ORDER BY n.at)
          FROM support_notes n WHERE n.request_id = r.id), '[]') replies
      FROM support_requests r WHERE r.user_id = $1 ORDER BY r.created_at DESC LIMIT 50`, [me.userId]);
    return { items: rows };
  });
  app.post('/api/v2/support/requests/:id/reply', async (req, reply) => {
    const me = user(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { body } = z.object({ body: z.string().trim().min(1).max(4000) }).parse(req.body);
    const out = await db.tx(async (q) => {
      await activeUser(q, me.userId);
      const { rows: [cur] } = await q.query<any>(`SELECT status FROM support_requests WHERE id = $1 AND user_id = $2 AND status <> 'closed' FOR UPDATE`, [id, me.userId]);
      if (!cur) throw notFound('open request');
      if (cur.status === 'resolved') {          // a reply reopens the case, which counts against the open-case cap
        const { rows: [open] } = await q.query<any>(`SELECT count(*)::int n FROM support_requests WHERE user_id = $1 AND status IN ('open', 'in_progress')`, [me.userId]);
        if (open.n >= 5) throw new AppError(429, 'too_many_open', 'you already have 5 open requests; we will reply to those first');
      }
      const { rows: [r] } = await q.query<any>(`UPDATE support_requests SET status = CASE WHEN status = 'resolved' THEN 'open' ELSE status END, updated_at = now()
        WHERE id = $1 RETURNING status`, [id]);
      await q.query(`INSERT INTO support_notes (request_id, author_id, from_staff, body) VALUES ($1,$2,false,$3)`, [id, me.userId, body]);
      return { status: r.status };
    });
    return reply.status(201).send(out);
  });

  app.get('/api/v2/management/support/cases', async (req) => {
    requirePermission(req, 'support', 'support', 'admin', 'finance');
    const f = z.object({ status: z.enum(['open', 'in_progress', 'resolved', 'closed', 'active', 'all']).default('active'),
      category: z.string().max(20).optional(), q: z.string().uuid().optional(), limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query);
    const { rows } = await db.query(`SELECT r.id, r.user_id, p.display_name, r.category, r.subject, r.body, r.ref_id, r.status, r.assigned_to,
        r.created_at, r.updated_at, (SELECT count(*)::int FROM support_notes n WHERE n.request_id = r.id) notes
      FROM support_requests r LEFT JOIN profiles p ON p.user_id = r.user_id
      WHERE ($1 = 'all' OR ($1 = 'active' AND r.status IN ('open', 'in_progress')) OR r.status = $1)
        AND ($2::text IS NULL OR r.category = $2) AND ($3::uuid IS NULL OR r.id = $3 OR r.user_id = $3)
      ORDER BY r.status = 'open' DESC, r.created_at LIMIT $4`, [f.status, f.category ?? null, f.q ?? null, f.limit]);
    return { items: rows };
  });
  /** Support opens a case for a learner (a phone call, a Facebook message, ...). It joins the learner's own list. */
  app.post('/api/v2/management/support/cases', async (req, reply) => {
    const me = requirePermission(req, 'support', 'support', 'admin', 'finance');
    const b = z.object({ userId: z.string().uuid(), category: z.enum(['payment', 'exam', 'account', 'content', 'bug', 'other']),
      subject: z.string().trim().min(3).max(140), body: z.string().trim().min(10).max(4000), refId: z.string().max(80).optional(),
      channel: z.enum(['phone', 'facebook', 'email', 'whatsapp', 'other']).default('other') }).parse(req.body);
    const id = await db.tx(async (q) => {
      const { rows: [u] } = await q.query(`SELECT 1 FROM users WHERE id = $1 AND status <> 'deleted' FOR UPDATE`, [b.userId]);
      if (!u) throw notFound('learner');
      const { rows: [r] } = await q.query<any>(`INSERT INTO support_requests (user_id, category, subject, body, ref_id, status, assigned_to)
        VALUES ($1,$2,$3,$4,$5,'in_progress',$6) RETURNING id`, [b.userId, b.category, b.subject, b.body, b.refId ?? null, me.userId]);
      await q.query(`INSERT INTO support_notes (request_id, author_id, from_staff, body, status_after) VALUES ($1,$2,true,$3,'in_progress')`,
        [r.id, me.userId, `Opened by support (${b.channel}).`]);
      await writeAudit(q, me.userId, 'support.case_create', 'support_request', r.id, { channel: b.channel, category: b.category }, req.ip);
      return r.id as string;
    });
    return reply.status(201).send({ id, status: 'in_progress' });
  });

  app.get('/api/v2/management/support/cases/:id', async (req) => {
    requirePermission(req, 'support', 'support', 'admin', 'finance'); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { rows: [r] } = await db.query<any>(`SELECT * FROM support_requests WHERE id = $1`, [id]);
    if (!r) throw notFound('case');
    const { rows: notes } = await db.query(`SELECT author_id, from_staff, body, status_after, at FROM support_notes WHERE request_id = $1 ORDER BY at`, [id]);
    return { ...r, notes };
  });
  /** One route for v1's case status and request status: a request is the case. A note is required and is shown to the learner. */
  app.post('/api/v2/management/support/cases/:id/status', async (req) => {
    const me = requirePermission(req, 'support', 'support', 'admin', 'finance'); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({ status: z.enum(['in_progress', 'resolved', 'closed']),
      note: z.string().trim().min(3).max(1000).refine((v) => !CONTACT.test(v), 'do not include phone numbers or email addresses in notes'),
      assignToMe: z.boolean().default(true) }).parse(req.body);
    return db.tx(async (q) => {
      const { rows: [cur] } = await q.query<any>(`SELECT status FROM support_requests WHERE id = $1 FOR UPDATE`, [id]);
      if (!cur) throw notFound('case');
      if (cur.status === 'closed') throw conflict('closed', 'case is closed');
      await q.query(`UPDATE support_requests SET status = $2, assigned_to = CASE WHEN $3 THEN $4::uuid ELSE assigned_to END, updated_at = now() WHERE id = $1`,
        [id, b.status, b.assignToMe, me.userId]);
      await q.query(`INSERT INTO support_notes (request_id, author_id, from_staff, body, status_after) VALUES ($1,$2,true,$3,$4)`, [id, me.userId, b.note, b.status]);
      await writeAudit(q, me.userId, 'support.case.status', 'support_request', id, { from: cur.status, to: b.status });
      return { id, status: b.status };
    });
  });

  /** Staff lookup of a learner by id or phone. Returns no contact details, only the last 4 phone digits. Every lookup is audited. */
  /** Dashboard counts: learners in total, guests, new this week, onboarded. Aggregates only. */
  app.get('/api/v2/management/stats', async (req) => {
    requirePermission(req, 'stats', 'admin', 'super_admin', 'analyst', 'support', 'content_lead', 'finance');
    const { rows: [r] } = await db.query<any>(`SELECT count(*) FILTER (WHERE NOT is_guest)::int learners, count(*) FILTER (WHERE is_guest)::int guests,
        count(*) FILTER (WHERE NOT is_guest AND created_at > now() - interval '7 days')::int new_7d,
        count(*) FILTER (WHERE status = 'suspended')::int suspended,
        (SELECT count(*)::int FROM profiles p JOIN users u2 ON u2.id = p.user_id WHERE p.onboarded_at IS NOT NULL AND u2.status = 'active') onboarded,
        (SELECT count(*)::int FROM support_requests WHERE status IN ('open', 'in_progress')) open_support
      FROM users WHERE status <> 'deleted'`);
    return r;
  });

  /** Learner directory, newest first. No search by name or email (support looks people up by id or phone only),
   *  only the last 4 phone digits, and every page viewed is audited. */
  /** How many learners target each institution and unit (their first choice and any choice). */
  app.get('/api/v2/management/targets/summary', async (req) => {
    requirePermission(req, ['stats', 'learners', 'blueprints'], 'admin', 'content_lead', 'analyst', 'support');
    const { rows } = await db.query(`SELECT c.institution_code, c.institution_kind, count(DISTINCT t.user_id)::int learners,
        count(DISTINCT t.user_id) FILTER (WHERE t.priority = 1)::int first_choice,
        jsonb_agg(DISTINCT c.unit_code) units
      FROM academic_targets t JOIN catalog_units c ON c.unit_id = t.unit_id JOIN users u ON u.id = t.user_id AND u.status = 'active'
      GROUP BY c.institution_code, c.institution_kind ORDER BY learners DESC`);
    return { targets: rows };
  });

  /** Learner ids targeting an institution, for a targeted broadcast. Ids only: no contact details leave identity. */
  app.get('/api/v2/management/targets/learners', async (req) => {
    const me = requirePermission(req, 'learners', 'admin', 'super_admin');
    const f = z.object({ institutionCode: z.string().regex(/^[A-Z0-9]{2,12}$/), firstChoiceOnly: z.enum(['true', 'false']).default('false').transform((v) => v === 'true') }).parse(req.query);
    const { rows } = await db.query<any>(`SELECT DISTINCT t.user_id FROM academic_targets t JOIN catalog_units c ON c.unit_id = t.unit_id
      JOIN users u ON u.id = t.user_id AND u.status = 'active' WHERE c.institution_code = $1 AND (NOT $2 OR t.priority = 1) LIMIT 20000`, [f.institutionCode, f.firstChoiceOnly]);
    await db.tx((q) => writeAudit(q, me.userId, 'targets.learner_ids', 'institution', null, { institutionCode: f.institutionCode, count: rows.length }, req.ip));
    return { userIds: rows.map((r) => r.user_id as string) };
  });

  /** Resolve learners by emails, userIds, HSC batch year, or target institution for cohort benefit assignment. */
  app.post('/api/v2/management/learners/resolve', async (req) => {
    const me = requirePermission(req, ['billing', 'learners'], 'finance', 'admin', 'super_admin');
    const b = z.object({
      emails: z.array(z.string().email()).max(200).optional(),
      userIds: z.array(z.string().uuid()).max(200).optional(),
      hscBatch: z.number().int().min(2020).max(2040).optional(),
      institutionCode: z.string().regex(/^[A-Z0-9]{2,12}$/).optional(),
      limit: z.number().int().min(1).max(500).default(200),
    }).parse(req.body ?? {});

    const matches = new Map<string, { userId: string; displayName: string | null; hscBatch: number | null; email?: string }>();
    const unmatchedEmails: string[] = [];

    if (b.emails?.length) {
      const normalizedEmails = [...new Set(b.emails.map((e) => e.trim().toLowerCase()))];
      const lookMap = new Map<string, string>();
      const lookups: Buffer[] = [];
      for (const em of normalizedEmails) {
        const lk = pii.lookup(em, 'email');
        if (!lk) continue;
        lookMap.set(lk.toString('hex'), em);
        lookups.push(lk);
      }
      const { rows } = lookups.length
        ? await db.query<any>(
            `SELECT u.id, u.email_lookup, p.display_name, p.hsc_batch
               FROM users u LEFT JOIN profiles p ON p.user_id = u.id
              WHERE u.email_lookup = ANY($1::bytea[]) AND u.status = 'active'`,
            [lookups],
          )
        : { rows: [] };
      const foundByEmail = new Map<string, { userId: string; displayName: string | null; hscBatch: number | null; email: string }>();
      for (const u of rows) {
        if (!u.email_lookup) continue;
        const em = lookMap.get(Buffer.from(u.email_lookup).toString('hex'));
        if (em) foundByEmail.set(em, { userId: u.id, displayName: u.display_name ?? null, hscBatch: u.hsc_batch ?? null, email: em });
      }
      const verifiedResults = await Promise.all(
        normalizedEmails.map(async (em) => {
          const hit = foundByEmail.get(em);
          if (!hit) return { em, hit: null };
          if (deps.verifyEmail && !(await deps.verifyEmail(hit.userId, em))) return { em, hit: null };
          return { em, hit };
        }),
      );
      for (const { em, hit } of verifiedResults) {
        if (hit) matches.set(hit.userId, hit);
        else unmatchedEmails.push(em);
      }
    }

    if (b.userIds?.length) {
      const { rows } = await db.query<any>(
        `SELECT u.id, p.display_name, p.hsc_batch
           FROM users u LEFT JOIN profiles p ON p.user_id = u.id
          WHERE u.id = ANY($1::uuid[]) AND u.status = 'active'`,
        [b.userIds],
      );
      for (const u of rows) {
        if (!matches.has(u.id)) matches.set(u.id, { userId: u.id, displayName: u.display_name ?? null, hscBatch: u.hsc_batch ?? null });
      }
    }

    if (b.hscBatch !== undefined || b.institutionCode !== undefined) {
      const { rows } = await db.query<any>(
        `SELECT DISTINCT u.id, p.display_name, p.hsc_batch
           FROM users u
           JOIN profiles p ON p.user_id = u.id
           LEFT JOIN academic_targets t ON t.user_id = u.id
           LEFT JOIN catalog_units c ON c.unit_id = t.unit_id
          WHERE u.status = 'active' AND NOT u.is_guest
            AND ($1::smallint IS NULL OR p.hsc_batch = $1)
            AND ($2::text IS NULL OR c.institution_code = $2)
          LIMIT $3`,
        [b.hscBatch ?? null, b.institutionCode ?? null, b.limit],
      );
      for (const u of rows) {
        if (!matches.has(u.id)) matches.set(u.id, { userId: u.id, displayName: u.display_name ?? null, hscBatch: u.hsc_batch ?? null });
      }
    }

    const list = [...matches.values()].slice(0, b.limit);
    await db.tx((q) =>
      writeAudit(q, me.userId, 'learners.resolve', 'cohort', null, { count: list.length, hscBatch: b.hscBatch ?? null, institutionCode: b.institutionCode ?? null }, req.ip),
    );
    return { userIds: list.map((m) => m.userId), matches: list, unmatchedEmails };
  });

  app.get('/api/v2/management/learners', async (req) => {
    const me = requirePermission(req, 'learners', 'support', 'admin', 'super_admin');
    const f = z.object({ status: z.enum(['active', 'suspended']).optional(), guests: z.enum(['true', 'false']).default('false').transform((v) => v === 'true'),
      q: z.string().trim().max(100).optional(), curriculum: CurriculumEnum.optional(),
      limit: z.coerce.number().int().min(1).max(100).default(50), offset: z.coerce.number().int().min(0).max(100_000).default(0) }).parse(req.query);
    // exact matches only: learners can't be browsed by name (privacy), and email and phone are stored sealed
    const q = f.q || null; const digits = (q ?? '').replace(/[\s()+-]/g, '');
    const by = !q ? null : z.string().uuid().safeParse(q).success ? 'id' : z.string().email().safeParse(q).success ? 'email' : /^(880?|0)1\d{9}$/.test(digits) ? 'phone' : 'none';
    if (by === 'none') throw new AppError(400, 'bad_query', 'search with a full email, a full phone number or a learner id; names cannot be searched');
    const needle = by === 'email' ? pii.lookup(q!.toLowerCase(), 'email') : by === 'phone' ? pii.lookup(`+880${digits.slice(-10)}`, 'phone') : q;
    const match = { id: 'u.id = $3::uuid', email: 'u.email_lookup = $3', phone: 'u.phone_lookup = $3' };
    const where = `u.status <> 'deleted' AND u.is_guest = $1 AND ($2::text IS NULL OR u.status = $2)
      AND ${by ? match[by as keyof typeof match] : '$3::text IS NULL'} AND ($4::curriculum IS NULL OR p.curriculum = $4::curriculum)`;
    const args = [f.guests, f.status ?? null, needle, f.curriculum ?? null];
    const { rows: [{ total }] } = await db.query<any>(`SELECT count(*)::int total FROM users u LEFT JOIN profiles p ON p.user_id = u.id WHERE ${where}`, args);
    const { rows } = await db.query(`SELECT u.id, u.status, u.is_guest, u.created_at, u.phone_last4 phone_last_four, p.display_name, p.hsc_batch, p.district,
        p.curriculum, p.onboarded_at FROM users u LEFT JOIN profiles p ON p.user_id = u.id WHERE ${where}
      ORDER BY u.created_at DESC, u.id LIMIT $5 OFFSET $6`, [...args, f.limit, f.offset]);
    // what was typed may be personal, so only the kind of search is recorded
    await db.tx((q) => writeAudit(q, me.userId, 'learners.list_view', 'user', null, { offset: f.offset, rows: rows.length, searchedBy: by }, req.ip));
    return { learners: rows, total };
  });

  /** Block or unblock a learner. Redis is written before the change commits: if it can't be reached nothing changes,
   *  so the list never says "blocked" while the account still works. */
  app.post('/api/v2/management/learners/:userId/status', async (req) => {
    const me = requirePermission(req, 'learners', 'admin', 'super_admin');
    const { userId } = z.object({ userId: z.string().uuid() }).parse(req.params);
    const b = z.object({ status: z.enum(['active', 'suspended']), reason: z.string().trim().min(5).max(500) }).strict().parse(req.body);
    const kv = deps.kv;
    if (!kv) throw new AppError(503, 'block_unavailable', 'blocking is not available right now');
    return db.tx(async (q) => {
      const { rows: [u] } = await q.query<any>(`SELECT status FROM users WHERE id = $1 AND status <> 'deleted' FOR UPDATE`, [userId]);
      if (!u) throw notFound('learner');
      const { rows: [s] } = await q.query(`SELECT 1 FROM staff_members WHERE user_id = $1 AND is_active`, [userId]);
      if (s && b.status === 'suspended') throw conflict('is_staff', 'this person is staff; remove their staff access first');
      if (u.status !== b.status) {
        await q.query(`UPDATE users SET status = $2 WHERE id = $1`, [userId, b.status]);
        await writeAudit(q, me.userId, b.status === 'suspended' ? 'learner.block' : 'learner.unblock', 'user', userId, { from: u.status, to: b.status, reason: b.reason }, req.ip);
      }
      try { await kv.set(`blocked:${userId}`, b.status === 'suspended' ? '1' : '0'); }
      catch { throw new AppError(503, 'block_unavailable', 'the change could not be applied; nothing was changed'); }
      return { userId, status: b.status };
    });
  });

  app.get('/api/v2/management/support/learners/lookup', async (req) => {
    const me = requirePermission(req, 'support', 'support', 'admin', 'finance');
    const { q: raw } = z.object({ q: z.string().trim().min(4).max(60) }).parse(req.query);
    const isId = z.string().uuid().safeParse(raw).success;
    const digits = raw.replace(/\D/g, ''); const phone = digits.length === 11 ? `+88${digits}` : digits.length === 13 ? `+${digits}` : null;
    if (!isId && !phone) throw new AppError(400, 'bad_query', 'search with a full learner id or an 11-digit phone number');
    const { rows } = await db.query<any>(`SELECT u.id, u.status, u.is_guest, u.created_at, u.phone_last4 phone_last_four, p.display_name, p.hsc_batch,
        p.district, p.onboarded_at, (SELECT count(*)::int FROM support_requests r WHERE r.user_id = u.id) support_requests
      FROM users u LEFT JOIN profiles p ON p.user_id = u.id WHERE ${isId ? 'u.id = $1::uuid' : 'u.phone_lookup = $1'} LIMIT 2`, [isId ? raw : pii.lookup(phone, 'phone')]);
    const learner = rows.length === 1 ? rows[0] : null;
    await db.tx((q) => writeAudit(q, me.userId, 'support.learner_lookup', 'user', learner?.id ?? null,
      { by: isId ? 'id' : 'phone', result: rows.length > 1 ? 'ambiguous' : learner ? 'found' : 'not_found' }, req.ip));
    if (rows.length > 1) throw conflict('ambiguous', 'more than one learner matches; search by learner id');
    if (!learner) throw notFound('learner');
    return learner;
  });

  /** Health dashboard: every service's /health (the shared route every service has), in parallel, with a short timeout.
   *  With no targets configured it says so instead of reporting healthy. */
  app.get('/api/v2/management/health', async (req) => {
    requirePermission(req, 'audit', 'super_admin', 'admin', 'analyst');
    const f = deps.fetchImpl ?? fetch;
    const targets = Object.entries(deps.serviceUrls ?? {});
    if (!targets.length) return { ok: false, configured: false, checkedAt: new Date().toISOString(), services: [] };
    const services = await Promise.all(targets.map(async ([name, url]) => {
      const t0 = Date.now();
      try {
        const r = await f(`${url}/health`, { signal: AbortSignal.timeout(2000), redirect: 'error' });
        const body = await r.json().catch(() => null);
        return { name, ok: r.ok, status: r.status, ms: Date.now() - t0, detail: body };
      } catch (e: any) { return { name, ok: false, status: 0, ms: Date.now() - t0, error: e?.name === 'TimeoutError' ? 'timeout' : 'unreachable' }; }
    }));
    return { ok: services.every((s) => s.ok), configured: true, checkedAt: new Date().toISOString(), services };
  });

  /** Rebuild every staff:<id> entry from the database (identity start, or after Redis lost data). */
  async function syncStaffState() {
    const { rows } = await db.query<any>(`SELECT user_id, token_version, is_active, permissions, access FROM staff_members`);
    for (const r of rows) await publishStaff(r.user_id, r.token_version, r.is_active, normalizePermissions(r.permissions), normalizeAccess(r.access));
    const { rows: blocked } = await db.query<any>(`SELECT id FROM users WHERE status = 'suspended'`);
    for (const r of blocked) await deps.kv?.set(`blocked:${r.id}`, '1');
    const { rows: [f] } = await db.query<any>(`SELECT value FROM app_config WHERE key = 'features'`);
    await deps.kv?.set(OFF_KEY, JSON.stringify(offList(typeof f?.value === 'string' ? JSON.parse(f.value) : f?.value)));
    return rows.length;
  }

  // ---------- Database portal (`db.prep404.app`) Google OAuth + Admin-only forward-auth ----------
  if (deps.dbPortal) {
    const portal = deps.dbPortal;
    const isProd = process.env.NODE_ENV === 'production';
    const cookieName = isProd ? '__Host-prep404_db_session' : 'prep404_db_session';
    const hmacKey = createHash('sha256').update(`prep404-db-portal:${portal.cookieSecret}`).digest();
    const basicHeader = `Basic ${Buffer.from(`${portal.viewerUser}:${portal.viewerPass}`).toString('base64')}`;
    const parseCookies = (hdr?: string): Record<string, string> => {
      const out: Record<string, string> = {};
      if (!hdr) return out;
      for (const part of hdr.split(';')) {
        const eq = part.indexOf('=');
        if (eq > 0) out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
      }
      return out;
    };
    const signSession = (userId: string) => {
      const payload = `${userId}.${Date.now() + 8 * 3600 * 1000}`;
      const sig = createHmac('sha256', hmacKey).update(payload).digest('hex');
      return `${payload}.${sig}`;
    };
    const verifySession = (raw?: string): string | null => {
      if (!raw) return null;
      const parts = raw.split('.');
      if (parts.length !== 3) return null;
      const [uid, expStr, sig] = parts;
      if (!z.string().uuid().safeParse(uid).success || !/^\d+$/.test(expStr) || !/^[0-9a-f]{64}$/.test(sig)) return null;
      if (Number(expStr) <= Date.now()) return null;
      const expected = createHmac('sha256', hmacKey).update(`${uid}.${expStr}`).digest('hex');
      if (!timingSafeEqual(Buffer.from(sig, 'hex'), Buffer.from(expected, 'hex'))) return null;
      return uid;
    };
    const getAdminRole = async (userId: string): Promise<'super_admin' | 'admin' | null> => {
      const { rows: [row] } = await db.query<any>(
        `SELECT s.role, s.is_active, u.status FROM staff_members s JOIN users u ON u.id = s.user_id WHERE s.user_id = $1`,
        [userId],
      );
      if (row?.status !== 'active' || !row?.is_active || (row.role !== 'super_admin' && row.role !== 'admin')) return null;
      if (deps.kv?.get) {
        try {
          const cached = await deps.kv.get(`staff:${userId}`);
          if (cached && JSON.parse(cached).active === false) return null;
        } catch {
          // Malformed Redis entry does not grant access; DB row remains source of truth.
        }
      }
      return row.role;
    };

    const ERROR_COPY: Record<string, string> = {
      admin_required: 'Google account verified, but only Prep404 Admin or Super Admin staff can access this database portal.',
      google_only: 'Only Google Sign-In is permitted for the Prep404 database portal.',
      auth_failed: 'Sign-in could not be verified or expired. Please sign in with Google again.',
    };

    app.get('/_db_auth/check', async (req, reply) => {
      reply.header('cache-control', 'no-store');
      const uid = verifySession(parseCookies(req.headers.cookie)[cookieName]);
      const role = uid ? await getAdminRole(uid) : null;
      if (role) {
        return reply.header('authorization', basicHeader).status(200).send({ ok: true, role });
      }
      const fwdUri = String(req.headers['x-forwarded-uri'] ?? '/');
      const accept = String(req.headers.accept ?? '');
      if (fwdUri.startsWith('/api/') || (!accept.includes('text/html') && accept.includes('application/json'))) {
        return reply.status(401).send({ error: uid ? 'admin_required' : 'unauthenticated' });
      }
      return reply.redirect(uid ? '/_db_auth/login?error=admin_required' : '/_db_auth/login');
    });

    app.get('/_db_auth/login', async (req, reply) => {
      reply.header('cache-control', 'no-store');
      const uid = verifySession(parseCookies(req.headers.cookie)[cookieName]);
      if (uid && (await getAdminRole(uid))) return reply.redirect('/');
      const errKey = typeof (req.query as any)?.error === 'string' ? (req.query as any).error : '';
      const errText = ERROR_COPY[errKey] ?? '';
      const callbackUrl = `https://${portal.domain}/_db_auth/callback`;
      const authUrl = new URL('/auth/v1/authorize', portal.supabaseUrl);
      authUrl.searchParams.set('provider', 'google');
      authUrl.searchParams.set('redirect_to', callbackUrl);
      const googleUrl = authUrl.toString();
      const errBanner = errText
        ? `<div class="err" role="alert">${errText}</div>`
        : '';
      reply.header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; img-src data:; script-src https://static.cloudflareinsights.com; connect-src 'self' https://cloudflareinsights.com");
      return reply.type('text/html; charset=utf-8').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Prep404 DB Portal • Admin Sign In</title>
<style>
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#160a14;color:#f8f4f6;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding:24px}
  .card{width:100%;max-width:420px;background:#241120;border:1px solid #3c2136;border-radius:20px;padding:32px;box-shadow:0 20px 50px rgba(0,0,0,.45);text-align:center}
  .badge{display:inline-block;padding:5px 12px;border-radius:999px;background:rgba(255,122,54,.15);color:#ff925c;font-size:12px;font-weight:700;letter-spacing:.03em;margin-bottom:14px}
  h1{margin:0 0 8px;font-size:22px} p{margin:0 0 22px;color:#c9b8c5;font-size:14px;line-height:1.5}
  .btn{display:inline-flex;align-items:center;justify-content:center;gap:10px;width:100%;box-sizing:border-box;padding:13px 18px;border-radius:12px;background:#fff;color:#111;font-weight:700;font-size:15px;text-decoration:none;transition:transform .12s}
  .btn:hover{transform:translateY(-1px)} .err{margin:0 0 18px;padding:12px 14px;border-radius:10px;background:rgba(239,68,68,.15);border:1px solid rgba(239,68,68,.4);color:#fecaca;font-size:13px;text-align:left}
  .note{margin-top:16px;font-size:12px;color:#937e8f}
</style></head><body><main class="card">
  <div class="badge">PREP404 ADMIN ONLY</div>
  <h1>Database Portal</h1>
  <p>Read-only PostgreSQL explorer for authorized Prep404 administrators.</p>
  ${errBanner}
  <a class="btn" href="${googleUrl}">Continue with Google</a>
  <div class="note">Only Google accounts with active <strong>admin</strong> or <strong>super_admin</strong> role can enter.</div>
</main></body></html>`);
    });

    app.get('/_db_auth/callback', async (_req, reply) => {
      reply.header('cache-control', 'no-store');
      reply.header('content-security-policy', "default-src 'none'; script-src 'unsafe-inline' https://static.cloudflareinsights.com; style-src 'unsafe-inline'; connect-src 'self' https://cloudflareinsights.com");
      return reply.type('text/html; charset=utf-8').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Signing in • Prep404 DB Portal</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#160a14;color:#f8f4f6;font-family:system-ui,sans-serif}</style>
</head><body><p id="s">Verifying Google admin access…</p><script>
(async function () {
  var hash = window.location.hash ? window.location.hash.slice(1) : '';
  if (window.history && window.history.replaceState) window.history.replaceState(null, '', '/_db_auth/callback');
  var params = new URLSearchParams(hash || window.location.search.slice(1));
  var tok = params.get('access_token');
  var oauthErr = params.get('error_description') || params.get('error');
  if (!tok) { window.location.replace('/_db_auth/login?error=' + encodeURIComponent(oauthErr ? 'auth_failed' : 'auth_failed')); return; }
  try {
    var r = await fetch('/_db_auth/session', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accessToken: tok })
    });
    if (r.ok) { window.location.replace('/'); return; }
    var d = await r.json().catch(function () { return {}; });
    window.location.replace('/_db_auth/login?error=' + encodeURIComponent(d.error || 'auth_failed'));
  } catch (e) {
    window.location.replace('/_db_auth/login?error=auth_failed');
  }
})();
</script></body></html>`);
    });

    app.post('/_db_auth/session', async (req, reply) => {
      reply.header('cache-control', 'no-store');
      const { accessToken } = z.object({ accessToken: z.string().min(10).max(8192) }).parse(req.body);
      let principal: Principal;
      try {
        principal = await deps.verify(accessToken);
      } catch {
        return reply.status(401).send({ error: 'auth_failed', message: 'invalid or expired token' });
      }
      if (principal.isGuest || !principal.isGoogleOAuth) {
        return reply.status(403).send({ error: 'google_only', message: 'Google sign-in required' });
      }
      const role = await getAdminRole(principal.userId);
      if (!role) {
        return reply.status(403).send({ error: 'admin_required', message: 'admin or super_admin access required' });
      }
      await db.tx((q) => writeAudit(q, principal.userId, 'db_portal.login', 'db_portal', portal.domain, { role }, req.ip));
      const sessionCookie = signSession(principal.userId);
      reply.header('set-cookie', `${cookieName}=${encodeURIComponent(sessionCookie)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=28800${isProd ? '; Secure' : ''}`);
      return { ok: true, role };
    });

    app.get('/_db_auth/logout', async (_req, reply) => {
      reply.header('cache-control', 'no-store');
      reply.header('set-cookie', `${cookieName}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isProd ? '; Secure' : ''}`);
      return reply.redirect('/_db_auth/login');
    });
  }

  // ---------- Observability Auth Proxy (Grafana X-WEBAUTH-USER without anonymous access) ----------
  const obsCookieName = 'p404_obs_sess';
  const parseCookieHeader = (header: string | undefined): Record<string, string> => {
    const out: Record<string, string> = {};
    if (!header) return out;
    for (const part of header.split(';')) {
      const i = part.indexOf('=');
      if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    }
    return out;
  };

  app.post('/api/v2/management/observability/session', async (req, reply) => {
    const me = requirePermission(req, 'audit', 'admin', 'super_admin', 'support', 'analyst');
    reply.header('cache-control', 'no-store');
    const token = randomBytes(32).toString('hex');
    const grafanaRole = me.staffRole === 'super_admin' || me.staffRole === 'admin' ? 'Admin' : 'Viewer';
    const userLabel = `${me.staffRole ?? 'staff'}-${me.userId.slice(0, 8)}`;
    const exp = Date.now() + 7200_000;
    if (deps.kv?.set) {
      await deps.kv.set(`obs_sess:${token}`, JSON.stringify({ userId: me.userId, user: userLabel, role: grafanaRole, exp }));
    }
    const secureFlag = process.env.NODE_ENV === 'production' || process.env.APP_ENV === 'production' ? '; Secure' : '';
    reply.header(
      'set-cookie',
      `${obsCookieName}=${token}; Path=/grafana; HttpOnly; SameSite=None; Max-Age=7200${secureFlag}`,
    );
    return { ok: true, user: userLabel, role: grafanaRole, ttlSeconds: 7200 };
  });

  app.get('/_obs_auth/check', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const token = parseCookieHeader(req.headers.cookie)[obsCookieName];
    if (token && /^[a-f0-9]{64}$/.test(token) && deps.kv?.get) {
      const raw = await deps.kv.get(`obs_sess:${token}`);
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as { user?: string; role?: string; exp?: number };
          if (parsed.user && parsed.role && (!parsed.exp || parsed.exp > Date.now())) {
            return reply
              .header('X-WEBAUTH-USER', parsed.user)
              .header('X-WEBAUTH-ROLE', parsed.role)
              .status(200)
              .send({ ok: true });
          }
        } catch {
          // Malformed Redis entry
        }
      }
    }
    return reply.status(401).send({ error: 'unauthenticated', message: 'Sign in at admin.prep404.app to view Grafana' });
  });

  logsApi(app, { db, now: () => new Date(), logs: deps.logs });
  return { app, onEvent, syncStaffState, removeSignIns };
}
