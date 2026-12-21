// Full profile for every signed-in person, staff included, and profile pictures. Only the name, picture and university
// leave this service (user.card_changed); date of birth, student id, address and WhatsApp number are stored encrypted
// and are returned only to their owner.
import { z } from 'zod';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { emit } from '../../../packages/platform/src/events.ts';
import { user, notFound, forbidden, conflict, AppError } from '../../../packages/platform/src/http.ts';
import { Topics } from '../../../packages/platform/src/contracts.ts';
import type { Pii } from '../../../packages/platform/src/pii.ts';

export const AVATAR_MAX_BYTES = 150 * 1024;
const PHONE = /^\+(?:8801[3-9]\d{8}|[1-9]\d{7,14})$/;
const text = (max: number) => z.string().trim().max(max).transform((s) => s || null).nullable().optional();
const isBirthDate = (s: string) => {
  const d = new Date(`${s}T00:00:00Z`); if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) return false;
  const years = (Date.now() - d.getTime()) / (365.25 * 86_400_000);
  return years >= 5 && years <= 100;
};

/** Photos carry where and when they were taken. Keeps only what is needed to show the picture. Null if it isn't a JPEG. */
export function cleanJpeg(b: Buffer): Buffer | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  const keep = [b.subarray(0, 2)];
  for (let i = 2; i + 4 <= b.length;) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1]; if (marker === 0xff) { i += 1; continue; }
    if (marker === 0xda) return Buffer.concat([...keep, b.subarray(i)]);      // the picture itself
    const end = i + 2 + b.readUInt16BE(i + 2);
    if (end > b.length || end < i + 4) return null;
    const extra = marker === 0xfe || (marker >= 0xe1 && marker <= 0xef && marker !== 0xe2 && marker !== 0xee); // comments, EXIF, XMP
    if (!extra) keep.push(b.subarray(i, end));
    i = end;
  }
  return null;
}

/** Tells other services what may be shown about this person. */
export async function emitCard(q: Queryable, userId: string) {
  const { rows: [c] } = await q.query<any>(`SELECT p.display_name, p.avatar_url, d.university, (extract(epoch FROM clock_timestamp()) * 1000)::bigint revision
    FROM profiles p LEFT JOIN profile_details d ON d.user_id = p.user_id WHERE p.user_id = $1`, [userId]);
  if (c) await emit(q, Topics.cardChanged, userId, { userId, displayName: c.display_name, avatarUrl: c.avatar_url, university: c.university ?? null, revision: Number(c.revision) });
}

export function profileDetails(app: FastifyInstance, deps: { db: Db; pii: Pii; publicBase: string; normalizePhone: (raw: unknown) => string | undefined;
  verifyEmail?: (userId: string, email: string) => Promise<boolean> }) {
  const { db, pii } = deps;
  const phone = z.preprocess((v) => (typeof v === 'string' ? deps.normalizePhone(v) ?? null : v), z.string().regex(PHONE, 'not a valid phone number').nullable().optional());
  const DetailsIn = z.object({
    displayName: z.string().trim().min(1).max(60).optional(), email: z.string().trim().email().max(254).transform((s) => s.toLowerCase()).optional(), phone,
    whatsapp: phone, university: text(120), subjects: z.array(z.string().trim().min(1).max(60)).max(12).optional(),
    dateOfBirth: z.string().refine(isBirthDate, 'not a valid date of birth').nullable().optional(), studentId: text(40), address: text(300),
  });
  type Private = { whatsapp?: string | null; dateOfBirth?: string | null; studentId?: string | null; address?: string | null };
  const openPrivate = (enc: Buffer | null | undefined): Private => JSON.parse(pii.open(enc ?? null, 'profile_private') ?? '{}');

  const account = (req: FastifyRequest) => {
    const me = user(req);
    if (me.isGuest) throw forbidden('create an account to have a profile');
    return me;
  };
  const read = async (q: Queryable, userId: string) => {
    const { rows: [r] } = await q.query<any>(`SELECT u.email_enc, u.phone_enc, p.display_name, p.avatar_url, d.university, d.subjects, d.private_enc
      FROM users u LEFT JOIN profiles p ON p.user_id = u.id LEFT JOIN profile_details d ON d.user_id = u.id WHERE u.id = $1 AND u.status = 'active'`, [userId]);
    const s = openPrivate(r?.private_enc);
    const out = { displayName: r?.display_name ?? null, email: pii.open(r?.email_enc ?? null, 'email'), phone: pii.open(r?.phone_enc ?? null, 'phone'),
      avatarUrl: r?.avatar_url ?? null, university: r?.university ?? null, subjects: (r?.subjects ?? []) as string[],
      dateOfBirth: s.dateOfBirth ?? null, studentId: s.studentId ?? null, address: s.address ?? null, whatsapp: s.whatsapp ?? null };
    return { ...out, missing: Object.entries(out).filter(([, v]) => v === null || (Array.isArray(v) && !v.length)).map(([k]) => k) };
  };
  /** Creates the account row if this person never saved a profile (staff usually haven't) and locks it. */
  const lockUser = async (q: Queryable, userId: string) => {
    await q.query(`INSERT INTO users (id) VALUES ($1) ON CONFLICT DO NOTHING`, [userId]);
    const { rows: [u] } = await q.query<any>(`SELECT status, email_enc FROM users WHERE id = $1 FOR UPDATE`, [userId]);
    if (u.status !== 'active') throw notFound('account');
    return u;
  };

  app.get('/api/v2/me/details', async (req) => read(db, account(req).userId));

  /** Changes only the fields sent; null empties a field. */
  app.put('/api/v2/me/details', async (req) => {
    const me = account(req); const b = DetailsIn.parse(req.body);
    const emailOk = !!b.email && !!deps.verifyEmail && await deps.verifyEmail(me.userId, b.email).catch(() => false);
    return db.tx(async (q) => {
      const u = await lockUser(q, me.userId);
      if (!u.email_enc && emailOk) {                       // the sign-in email, once confirmed; it is never changed here
        const { rows: [taken] } = await q.query(`SELECT 1 FROM users WHERE email_lookup = $1`, [pii.lookup(b.email, 'email')]);
        if (!taken) await q.query(`UPDATE users SET email_enc = $2, email_lookup = $3 WHERE id = $1`, [me.userId, pii.seal(b.email, 'email'), pii.lookup(b.email, 'email')]);
      }
      if (b.phone !== undefined) await q.query(`UPDATE users SET phone_enc = $2, phone_lookup = $3, phone_last4 = $4 WHERE id = $1`,
        [me.userId, pii.seal(b.phone, 'phone'), pii.lookup(b.phone, 'phone'), b.phone ? b.phone.slice(-4) : null]);
      const { rows: [p] } = await q.query<any>(`SELECT display_name, onboarded_at, locale FROM profiles WHERE user_id = $1 FOR UPDATE`, [me.userId]);
      if (!p && !b.displayName) throw new AppError(400, 'name_required', 'add your name first');
      if (b.displayName && b.displayName !== p?.display_name) {
        await q.query(`INSERT INTO profiles (user_id, display_name) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET display_name = EXCLUDED.display_name`, [me.userId, b.displayName]);
        // staff who never used the student app stay out of the learner lists
        if (p?.onboarded_at) await emit(q, Topics.profileChanged, me.userId, { userId: me.userId, displayName: b.displayName, isGuest: false, locale: p.locale });
      }
      const { rows: [d] } = await q.query<any>(`SELECT university, subjects, private_enc FROM profile_details WHERE user_id = $1`, [me.userId]);
      const secret = openPrivate(d?.private_enc);
      for (const k of ['whatsapp', 'dateOfBirth', 'studentId', 'address'] as const) if (b[k] !== undefined) secret[k] = b[k];
      await q.query(`INSERT INTO profile_details (user_id, university, subjects, private_enc) VALUES ($1, $2, $3, $4)
        ON CONFLICT (user_id) DO UPDATE SET university = EXCLUDED.university, subjects = EXCLUDED.subjects, private_enc = EXCLUDED.private_enc, updated_at = now()`,
        [me.userId, b.university === undefined ? d?.university ?? null : b.university, b.subjects ?? d?.subjects ?? [], pii.seal(JSON.stringify(secret), 'profile_private')]);
      await emitCard(q, me.userId);
      return read(q, me.userId);
    });
  });

  app.addContentTypeParser('image/jpeg', { parseAs: 'buffer', bodyLimit: AVATAR_MAX_BYTES }, (_req, body, done) => done(null, body));
  app.put('/api/v2/me/avatar', async (req) => {
    const me = account(req);
    const jpeg = Buffer.isBuffer(req.body) ? cleanJpeg(req.body) : null;
    if (!jpeg) throw new AppError(400, 'not_a_jpeg', 'send the picture as a JPEG');
    return db.tx(async (q) => {
      await lockUser(q, me.userId);
      const { rows: [p] } = await q.query(`SELECT 1 FROM profiles WHERE user_id = $1`, [me.userId]);
      if (!p) throw conflict('name_required', 'add your name first');
      const { rows: [a] } = await q.query<any>(`INSERT INTO avatars (user_id, jpeg) VALUES ($1, $2)
        ON CONFLICT (user_id) DO UPDATE SET id = gen_random_uuid(), jpeg = EXCLUDED.jpeg, created_at = now() RETURNING id`, [me.userId, jpeg]);
      const avatarUrl = `${deps.publicBase.replace(/\/+$/, '')}/api/v2/app/avatars/${a.id}`;
      await q.query(`UPDATE profiles SET avatar_url = $2 WHERE user_id = $1`, [me.userId, avatarUrl]);
      await emitCard(q, me.userId);
      return { avatarUrl };
    });
  });
  app.delete('/api/v2/me/avatar', async (req) => {
    const me = account(req);
    return db.tx(async (q) => {
      await lockUser(q, me.userId);
      await q.query(`DELETE FROM avatars WHERE user_id = $1`, [me.userId]);
      await q.query(`UPDATE profiles SET avatar_url = NULL WHERE user_id = $1`, [me.userId]);
      await emitCard(q, me.userId);
      return { avatarUrl: null };
    });
  });
  // no sign-in: pages show it with a plain image tag. The address can't be guessed, and is only given to people who may see it.
  app.get('/api/v2/app/avatars/:id', async (req, reply) => {
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { rows: [a] } = await db.query<any>(`SELECT jpeg FROM avatars WHERE id = $1`, [id]);
    if (!a) throw notFound('picture');
    return reply.headers({ 'content-type': 'image/jpeg', 'x-content-type-options': 'nosniff', 'cache-control': 'public, max-age=86400' }).send(Buffer.from(a.jpeg));
  });
}
