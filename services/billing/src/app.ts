// billing service: plans, checkout, signed webhooks, manual payment review, subscriptions, entitlements.
import { z } from 'zod';
import { createHash, createHmac, createPublicKey, randomBytes, randomInt, timingSafeEqual, verify as cryptoVerify } from 'node:crypto';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { emit, audit, consumeOnce, type Bus, type EventEnvelope } from '../../../packages/platform/src/events.ts';
import { buildApp, user, staff, requirePermission, notFound, conflict, AppError, type Verifier } from '../../../packages/platform/src/http.ts';
import { Topics, UserDeleted, BattleTopics, EntitlementChanged } from '../../../packages/platform/src/contracts.ts';
import { settingsStore, CONFIG_TOPIC } from '../../../packages/platform/src/settings.ts';
import { sslInit, sslValidate, judge, parsePaymentSms, balanceChainOk, hashDeviceToken, newDeviceToken, type SslcommerzConfig } from './gateways.ts';

const Provider = z.enum(['bkash', 'nagad', 'sslcommerz']);
/** Normalised webhook body. Each provider adapter (outside this service) maps its native payload to this shape and signs it. */
const WebhookBody = z.object({
  eventId: z.string().min(1).max(200), paymentId: z.string().uuid(), providerTxnId: z.string().min(1).max(200),
  status: z.enum(['succeeded', 'failed']), amountPaisa: z.number().int().positive(),
});

function toEpochMs(v: unknown): number {
  return v instanceof Date ? v.getTime() : new Date(String(v)).getTime();
}

function registrationWindowStatus(opensAt: unknown, closesAt: unknown, at: Date): 'always_open' | 'upcoming' | 'open' | 'closed' {
  if (!opensAt && !closesAt) return 'always_open';
  const ms = at.getTime();
  if (opensAt && ms < toEpochMs(opensAt)) return 'upcoming';
  if (closesAt && ms > toEpochMs(closesAt)) return 'closed';
  return 'open';
}

const FeatureCode = z.string().regex(/^[a-z0-9_]{2,40}$/);
const CodeSlug = z.string().regex(/^[a-z0-9_-]{2,48}$/);
const BatchCode = z.string().regex(/^[A-Za-z0-9_-]{2,40}$/);

export function createBilling(deps: { db: Db; bus: Bus; verify: Verifier; webhookSecrets: Partial<Record<z.infer<typeof Provider>, string>>; now?: () => Date;
  sslcommerz?: SslcommerzConfig | null; publicApiBase?: string; payResultUrl?: string }) {
  const { db } = deps; const now = deps.now ?? (() => new Date()); const app = buildApp('billing', deps.verify);
  const cfg = settingsStore(db);

  async function entitlements(q: Queryable, userId: string) {
    const at = now();
    const { rows: [rev] } = await q.query<any>(`INSERT INTO entitlement_revisions (user_id, revision) VALUES ($1, 1)
      ON CONFLICT (user_id) DO UPDATE SET revision = entitlement_revisions.revision + 1 RETURNING revision`, [userId]);
    const { rows: subRows } = await q.query<any>(`SELECT p.features, s.ends_at FROM subscriptions s JOIN plans p ON p.code = s.plan_code
      WHERE s.user_id = $1 AND s.cancelled_at IS NULL AND s.ends_at > $2`, [userId, at]);
    const { rows: cohortRows } = await q.query<any>(
      `SELECT coalesce(cm.custom_features, c.features) AS cohort_features,
              coalesce(pl.features, '{}'::text[]) AS plan_features,
              cm.benefit_ends_at AS ends_at
         FROM cohort_memberships cm
         JOIN cohorts c ON c.code = cm.cohort_code
         LEFT JOIN plans pl ON pl.code = c.plan_code
        WHERE cm.user_id = $1
          AND cm.status = 'active'
          AND c.is_active
          AND cm.benefit_starts_at <= $2
          AND cm.benefit_ends_at > $2`,
      [userId, at],
    );
    const grants: Array<{ features: string[]; ends_at: string | Date }> = [
      ...subRows.map((r) => ({ features: (r.features as string[]) ?? [], ends_at: r.ends_at })),
      ...cohortRows.map((r) => ({
        features: [...((r.cohort_features as string[]) ?? []), ...((r.plan_features as string[]) ?? [])],
        ends_at: r.ends_at,
      })),
    ];
    const features = [...new Set(grants.flatMap((g) => g.features))].sort((a, b) => a.localeCompare(b));
    const validUntil = grants.reduce((m, g) => (new Date(g.ends_at) > m ? new Date(g.ends_at) : m), at);
    // each feature ends with the latest subscription or cohort benefit that includes it
    const coverage: Record<string, string> = {};
    for (const g of grants) for (const f of g.features) {
      const end = new Date(g.ends_at).toISOString(); if (!coverage[f] || coverage[f] < end) coverage[f] = end; }
    return EntitlementChanged.parse({ userId, features, validUntil: validUntil.toISOString(), coverage, revision: Number(rev.revision) });
  }

  /** Mark a payment succeeded and grant/extend the subscription. Idempotent on payment id. */
  async function settle(q: Queryable, paymentId: string, providerTxnId: string, amountPaisa: number, verifiedBy: string | null) {
    const { rows: [p] } = await q.query<any>(`SELECT p.*, pl.price_paisa, pl.period_days FROM payments p JOIN plans pl ON pl.code = p.plan_code WHERE p.id = $1 FOR UPDATE OF p`, [paymentId]);
    if (!p) throw notFound('payment');
    if (p.status === 'succeeded') return false;
    if (Number(amountPaisa) !== Number(p.amount_paisa)) {           // never grant on a short payment
      await q.query(`UPDATE payments SET status = 'under_review' WHERE id = $1`, [paymentId]);
      return false;
    }
    const at = now();
    await q.query(`UPDATE payments SET status = 'succeeded', provider_txn_id = $2, settled_at = $3, verified_by = $4 WHERE id = $1`, [paymentId, providerTxnId, at, verifiedBy]);
    // stack on top of any running subscription so renewing early never loses days
    const { rows: [cur] } = await q.query<any>(`SELECT max(ends_at) e FROM subscriptions WHERE user_id = $1 AND cancelled_at IS NULL AND ends_at > $2`, [p.user_id, at]);
    const start = cur?.e ? new Date(cur.e) : at;
    const subEndsAt = new Date(start.getTime() + p.period_days * 86_400_000);
    await q.query(`INSERT INTO subscriptions (user_id, plan_code, payment_id, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5)`,
      [p.user_id, p.plan_code, paymentId, start, subEndsAt]);

    // Auto-enroll learner into any matching active plan cohort whose registration window is currently open.
    const { rows: autoCohorts } = await q.query<any>(
      `SELECT code, starts_at, ends_at, max_seats FROM cohorts
        WHERE plan_code = $1 AND is_active AND auto_grant_on_plan
          AND registration_opens_at <= $2 AND registration_closes_at >= $2
        FOR UPDATE`,
      [p.plan_code, at],
    );
    for (const c of autoCohorts) {
      if (c.max_seats !== null) {
        const { rows: [{ cnt }] } = await q.query<any>(
          `SELECT count(*)::int cnt FROM cohort_memberships WHERE cohort_code = $1 AND status = 'active' AND user_id <> $2`,
          [c.code, p.user_id],
        );
        if (cnt >= Number(c.max_seats)) continue;
      }
      const benefitStart = new Date(Math.min(at.getTime(), new Date(c.starts_at).getTime()));
      const benefitEnd = new Date(Math.max(new Date(c.ends_at).getTime(), subEndsAt.getTime(), benefitStart.getTime() + 60_000));
      await q.query(
        `INSERT INTO cohort_memberships (cohort_code, user_id, status, source, benefit_starts_at, benefit_ends_at, custom_features, updated_at)
         VALUES ($1, $2, 'active', 'plan_checkout', $3, $4, NULL, $5)
         ON CONFLICT (cohort_code, user_id) DO UPDATE SET
           status = 'active',
           source = CASE WHEN cohort_memberships.status = 'active' THEN cohort_memberships.source ELSE 'plan_checkout' END,
           custom_features = CASE WHEN cohort_memberships.status = 'active' AND cohort_memberships.source = 'staff_assigned' THEN cohort_memberships.custom_features ELSE NULL END,
           benefit_starts_at = LEAST(cohort_memberships.benefit_starts_at, EXCLUDED.benefit_starts_at),
           benefit_ends_at = GREATEST(cohort_memberships.benefit_ends_at, EXCLUDED.benefit_ends_at),
           updated_at = EXCLUDED.updated_at
         WHERE NOT (cohort_memberships.status = 'revoked' AND cohort_memberships.source = 'staff_assigned')`,
        [c.code, p.user_id, benefitStart, benefitEnd, at],
      );
    }

    await emit(q, BattleTopics.entitlementChanged, p.user_id, await entitlements(q, p.user_id));
    return true;
  }

  // ---------- coupons ----------
  const CouponCode = z.string().transform((c) => c.trim().toUpperCase()).pipe(z.string().regex(/^[A-Z0-9]{4,20}$/));
  /** What `code` takes off `plan` for this learner, or the reason it can't be used. With `lock` the coupon row is
   *  locked, so concurrent checkouts with one code count each other's payments (caps can't be overrun). */
  // settings are read before a transaction starts (a read inside one would need a second connection while holding the first)
  async function quoteCoupon(q: Queryable, userId: string, code: string, plan: { code: string; price_paisa: number | string }, lock: boolean, minPayable: number) {
    const { rows: [c] } = await q.query<any>(`SELECT * FROM coupons WHERE code = $1${lock ? ' FOR UPDATE' : ''}`, [code]);
    const t = now();
    if (!c || !c.is_active || t < new Date(c.starts_at)) throw new AppError(404, 'coupon_not_found', 'this code does not exist');
    if (t >= new Date(c.ends_at)) throw new AppError(410, 'coupon_expired', 'this code has expired');
    if (c.plan_codes && !c.plan_codes.includes(plan.code))
      throw new AppError(409, 'coupon_wrong_plan', `this code works on: ${c.plan_codes.join(', ')}`, { 'x-coupon-plans': c.plan_codes.join(',') });
    const { rows: [use] } = await q.query<any>(`SELECT count(*) FILTER (WHERE user_id = $2)::int mine, count(*)::int total FROM payments
      WHERE coupon_code = $1 AND status IN ('pending', 'under_review', 'succeeded')`, [code, userId]);
    if (use.mine >= c.per_user) throw new AppError(409, 'coupon_used', 'you have already used this code');
    if (c.max_redemptions && use.total >= c.max_redemptions) throw new AppError(410, 'coupon_used_up', 'this code has been fully used');
    const price = Number(plan.price_paisa);
    const raw = c.kind === 'percent' ? Math.floor((price * Number(c.value)) / 100) : Number(c.value);
    // a coupon never brings a paid plan below billing.min_payable_paisa (and payments must be > 0)
    const discount = Math.max(0, Math.min(raw, price - minPayable));
    if (discount === 0) throw new AppError(409, 'coupon_wrong_plan', 'this code takes nothing off this plan');
    return { code, kind: c.kind as string, value: Number(c.value), listPricePaisa: price, discountPaisa: discount, amountPaisa: price - discount, endsAt: c.ends_at };
  }
  // checking codes is cheap to abuse for guessing: billing.coupon_checks_per_min tries a minute per learner (per
  // instance; codes are long enough that this only needs to slow guessing, not stop it)
  const tries = new Map<string, { n: number; reset: number }>();
  async function couponTry(userId: string) {
    const limit = await cfg.get('billing.coupon_checks_per_min');
    const t = Date.now(); const e = tries.get(userId);
    if (!e || e.reset <= t) { if (tries.size > 50_000) tries.clear(); tries.set(userId, { n: 1, reset: t + 60_000 }); return; }
    if (++e.n > limit) throw new AppError(429, 'too_many_tries', 'too many codes tried; wait a minute', { 'retry-after': String(Math.ceil((e.reset - t) / 1000)) });
  }

  app.post('/api/v2/billing/coupons/check', async (req) => {
    const me = user(req); await couponTry(me.userId);
    const b = z.object({ code: CouponCode, planCode: z.string().min(1).max(40) }).parse(req.body);
    const { rows: [plan] } = await db.query<any>(`SELECT code, price_paisa FROM plans WHERE code = $1 AND is_active AND price_paisa > 0`, [b.planCode]);
    if (!plan) throw notFound('plan');
    return { coupon: await quoteCoupon(db, me.userId, b.code, plan, false, await cfg.get('billing.min_payable_paisa')) };
  });

  app.post('/api/v2/management/coupons', async (req, reply) => {
    const actor = staff(req, 'finance', 'admin');
    const b = z.object({ code: CouponCode, kind: z.enum(['percent', 'fixed']), value: z.number().int().positive(),
      planCodes: z.array(z.string().min(1).max(40)).min(1).max(20).optional(), startsAt: z.string().datetime().optional(),
      endsAt: z.string().datetime(), maxRedemptions: z.number().int().positive().optional(), perUser: z.number().int().min(1).max(10).default(1) }).parse(req.body);
    if (new Date(b.endsAt) <= (b.startsAt ? new Date(b.startsAt) : now())) throw new AppError(400, 'invalid_window', 'the coupon must end after it starts; choose a later end date');
    const maxPct = await cfg.get('billing.coupon_max_percent');
    if (b.kind === 'percent' && b.value > maxPct) throw new AppError(400, 'invalid_request', `a percentage coupon can take at most ${maxPct}% off`);
    const row = await db.tx(async (q) => {
      if (b.planCodes) {
        const { rows } = await q.query<any>(`SELECT code FROM plans WHERE code = ANY($1) AND price_paisa > 0`, [b.planCodes]);
        if (rows.length !== new Set(b.planCodes).size) throw new AppError(400, 'unknown_plan', 'every plan must exist and be paid');
      }
      await q.query(`SELECT set_config('billing.actor_id', $1, true)`, [actor.userId]);
      const { rows: [c] } = await q.query<any>(`INSERT INTO coupons (code, kind, value, plan_codes, starts_at, ends_at, max_redemptions, per_user, created_by)
        VALUES ($1, $2, $3, $4, coalesce($5::timestamptz, $10::timestamptz), $6, $7, $8, $9) ON CONFLICT (code) DO NOTHING
        RETURNING code, kind, value, plan_codes, starts_at, ends_at, max_redemptions, per_user`,
        [b.code, b.kind, b.value, b.planCodes ?? null, b.startsAt ?? null, b.endsAt, b.maxRedemptions ?? null, b.perUser, actor.userId, now()]);
      if (!c) throw conflict('coupon_exists', 'a coupon with this code already exists; codes are never re-used');
      await audit(q, 'billing', actor.userId, 'coupon.create', 'coupon', b.code, { after: c });
      return c;
    });
    return reply.status(201).send({ coupon: row });
  });

  app.get('/api/v2/management/coupons', async (req) => {
    staff(req, 'finance', 'admin');
    const { rows } = await db.query(`SELECT c.code, c.kind, c.value, c.plan_codes, c.starts_at, c.ends_at, c.max_redemptions, c.per_user, c.is_active,
        count(p.id) FILTER (WHERE p.status = 'succeeded')::int redeemed, count(p.id) FILTER (WHERE p.status IN ('pending', 'under_review'))::int held,
        coalesce(sum(p.discount_paisa) FILTER (WHERE p.status = 'succeeded'), 0)::bigint discount_given_paisa
      FROM coupons c LEFT JOIN payments p ON p.coupon_code = c.code GROUP BY c.code ORDER BY c.created_at DESC LIMIT 200`);
    return { coupons: rows };
  });

  app.post('/api/v2/management/coupons/:code/deactivate', async (req) => {
    const actor = staff(req, 'finance', 'admin'); const code = CouponCode.parse((req.params as any).code);
    const ok = await db.tx(async (q) => {
      await q.query(`SELECT set_config('billing.actor_id', $1, true)`, [actor.userId]);
      const { rows } = await q.query(`UPDATE coupons SET is_active = false WHERE code = $1 AND is_active RETURNING code`, [code]);
      if (rows.length) await audit(q, 'billing', actor.userId, 'coupon.deactivate', 'coupon', code, { before: { isActive: true }, after: { isActive: false } });
      return rows.length;
    });
    if (!ok) throw notFound('active coupon');
    return { ok: true };
  });

  app.get('/api/v2/billing/plans', async (_req, reply) => {
    reply.header('cache-control', 'public, max-age=60');
    const at = now();
    const { rows } = await db.query<any>(
      `SELECT code, name, description, batch_code, price_paisa, period_days, features,
              registration_opens_at, registration_closes_at, benefit_notes
         FROM plans WHERE is_active ORDER BY price_paisa`,
    );
    const plans = rows.map((r) => ({
      ...r,
      registration_status: registrationWindowStatus(r.registration_opens_at, r.registration_closes_at, at),
    }));
    // the pay site needs where to send manual payments, and whether online (SSLCommerz) checkout is on
    return { plans, manualAccounts: await cfg.get('billing.manual_accounts'), onlineAvailable: !!deps.sslcommerz };
  });

  app.post('/api/v2/billing/access-pass', async (req, reply) => {
    const body = z.object({
      full_name: z.string().trim().min(2).max(120),
      institution: z.string().trim().min(2).max(160),
      partner_code: z.string().trim().max(40).nullable().optional(),
      phone: z.string().trim().regex(/^01[3-9]\d{8}$/),
      note: z.string().trim().max(1000).nullable().optional(),
      consent: z.boolean().default(true),
      lang: z.enum(['en', 'bn']).default('en'),
    }).parse(req.body);
    const { rows: [row] } = await db.query<{ id: string; created_at: string }>(
      `INSERT INTO access_pass_applications (full_name, institution, partner_code, phone, note, consent, lang)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, created_at`,
      [
        body.full_name,
        body.institution,
        body.partner_code || null,
        body.phone,
        body.note || null,
        body.consent,
        body.lang,
      ],
    );
    return reply.code(201).send({ ok: true, id: row.id, createdAt: row.created_at });
  });

  app.get('/api/v2/catalog/batches', async (_req, reply) => {
    reply.header('cache-control', 'public, max-age=60');
    const { rows } = await db.query<any>(
      `SELECT code, name, target_year, kind, description, is_active
         FROM batches
        WHERE is_active
        ORDER BY kind ASC, target_year DESC NULLS LAST, name ASC`,
    );
    const batches = rows.map((b) => ({
      code: b.code,
      label: b.name,
      batch_name: b.name,
      year: b.target_year,
      kind: b.kind,
      exam_level: b.kind === 'ssc' ? 'SSC' : b.kind === 'hsc' ? 'HSC' : String(b.kind).toUpperCase(),
      isActive: true,
    }));
    return { batches };
  });

  app.get('/api/v2/billing/batches', async (_req, reply) => {
    reply.header('cache-control', 'public, max-age=60');
    const at = now();
    const { rows } = await db.query<any>(
      `SELECT b.code, b.name, b.target_year, b.kind, b.description,
              (SELECT count(*)::int FROM cohorts c
                WHERE c.batch_code = b.code AND c.is_active
                  AND c.registration_opens_at <= $1 AND c.registration_closes_at >= $1) AS open_cohorts
         FROM batches b WHERE b.is_active ORDER BY b.target_year DESC NULLS LAST, b.name`,
      [at],
    );
    return { batches: rows };
  });

  app.get('/api/v2/billing/cohorts', async (_req, reply) => {
    reply.header('cache-control', 'public, max-age=30');
    const at = now();
    const { rows } = await db.query<any>(
      `SELECT c.code, c.name, c.description, c.batch_code, b.name AS batch_name,
              c.plan_code, pl.name AS plan_name, pl.price_paisa AS plan_price_paisa,
              coalesce(pl.features, '{}'::text[]) AS plan_features, c.features,
              c.registration_opens_at, c.registration_closes_at, c.starts_at, c.ends_at,
              c.max_seats, c.allow_free_self_enroll, c.auto_grant_on_plan,
              (SELECT count(*)::int FROM cohort_memberships cm WHERE cm.cohort_code = c.code AND cm.status = 'active') AS active_members
         FROM cohorts c
         LEFT JOIN batches b ON b.code = c.batch_code
         LEFT JOIN plans pl ON pl.code = c.plan_code
        WHERE c.is_active
        ORDER BY c.registration_closes_at ASC, c.name ASC`,
    );
    return {
      cohorts: rows.map((r) => {
        const effectiveFeatures = [...new Set([...(r.features ?? []), ...(r.plan_features ?? [])])].sort();
        const activeMembers = Number(r.active_members ?? 0);
        const maxSeats = r.max_seats === null ? null : Number(r.max_seats);
        return {
          ...r,
          effective_features: effectiveFeatures,
          active_members: activeMembers,
          seats_remaining: maxSeats === null ? null : Math.max(0, maxSeats - activeMembers),
          registration_status: registrationWindowStatus(r.registration_opens_at, r.registration_closes_at, at),
        };
      }),
    };
  });

  app.post('/api/v2/billing/cohorts/:code/register', async (req) => {
    const me = user(req);
    if (me.isGuest) throw new AppError(403, 'guest_must_upgrade', 'create an account before joining a cohort');
    const code = CodeSlug.parse((req.params as any).code);
    const at = now();
    return db.tx(async (q) => {
      const { rows: [c] } = await q.query<any>(`SELECT * FROM cohorts WHERE code = $1 AND is_active FOR UPDATE`, [code]);
      if (!c) throw notFound('cohort');
      if (c.plan_code) {
        await q.query(`SELECT 1 FROM plans WHERE code = $1 FOR SHARE`, [c.plan_code]);
      }
      const status = registrationWindowStatus(c.registration_opens_at, c.registration_closes_at, at);
      if (status === 'upcoming') throw conflict('registration_not_open', 'cohort registration has not opened yet');
      if (status === 'closed') throw conflict('registration_closed', 'cohort registration deadline has passed');

      const { rows: [existing] } = await q.query<any>(
        `SELECT status, source FROM cohort_memberships WHERE cohort_code = $1 AND user_id = $2 FOR UPDATE`,
        [code, me.userId],
      );
      if (existing?.status === 'revoked' && existing?.source === 'staff_assigned') {
        throw new AppError(403, 'membership_revoked', 'staff revoked access to this cohort');
      }

      if (!c.allow_free_self_enroll) {
        if (!c.plan_code) throw new AppError(403, 'invite_only', 'this cohort requires staff assignment');
        const { rows: [sub] } = await q.query<any>(
          `SELECT ends_at FROM subscriptions WHERE user_id = $1 AND plan_code = $2 AND cancelled_at IS NULL AND ends_at > $3
           ORDER BY ends_at DESC LIMIT 1`,
          [me.userId, c.plan_code, at],
        );
        if (!sub) {
          throw new AppError(403, 'plan_required', `subscribe to ${c.plan_code} to enroll in this cohort`);
        }
      }

      if (c.max_seats !== null) {
        const { rows: [{ cnt }] } = await q.query<any>(
          `SELECT count(*)::int cnt FROM cohort_memberships WHERE cohort_code = $1 AND status = 'active' AND user_id <> $2`,
          [code, me.userId],
        );
        if (cnt >= Number(c.max_seats)) throw conflict('cohort_full', 'this cohort has reached its seat capacity');
      }

      const benefitStart = new Date(Math.min(at.getTime(), new Date(c.starts_at).getTime()));
      const benefitEnd = new Date(Math.max(new Date(c.ends_at).getTime(), benefitStart.getTime() + 60_000));
      const { rows: [saved] } = await q.query<any>(
        `INSERT INTO cohort_memberships (cohort_code, user_id, status, source, benefit_starts_at, benefit_ends_at, custom_features, updated_at)
         VALUES ($1, $2, 'active', 'self_registered', $3, $4, NULL, $5)
         ON CONFLICT (cohort_code, user_id) DO UPDATE SET
           status = 'active',
           source = CASE WHEN cohort_memberships.status = 'active' THEN cohort_memberships.source ELSE 'self_registered' END,
           custom_features = CASE WHEN cohort_memberships.status = 'active' AND cohort_memberships.source = 'staff_assigned' THEN cohort_memberships.custom_features ELSE NULL END,
           benefit_starts_at = CASE WHEN cohort_memberships.status = 'active' THEN LEAST(cohort_memberships.benefit_starts_at, EXCLUDED.benefit_starts_at) ELSE EXCLUDED.benefit_starts_at END,
           benefit_ends_at = CASE WHEN cohort_memberships.status = 'active' THEN GREATEST(cohort_memberships.benefit_ends_at, EXCLUDED.benefit_ends_at) ELSE EXCLUDED.benefit_ends_at END,
           updated_at = EXCLUDED.updated_at
         RETURNING benefit_starts_at, benefit_ends_at`,
        [code, me.userId, benefitStart, benefitEnd, at],
      );
      const ent = await entitlements(q, me.userId);
      await emit(q, BattleTopics.entitlementChanged, me.userId, ent);
      return {
        enrolled: true,
        cohortCode: code,
        benefitStartsAt: new Date(saved.benefit_starts_at).toISOString(),
        benefitEndsAt: new Date(saved.benefit_ends_at).toISOString(),
        entitlements: ent,
      };
    });
  });

  app.get('/api/v2/billing/me', async (req) => {
    const me = user(req);
    const at = now();
    const ent = await db.tx(async (q) => {
      const { rows: activated } = await q.query(
        `UPDATE cohort_memberships SET updated_at = $2
          WHERE user_id = $1 AND status = 'active'
            AND benefit_starts_at <= $2 AND benefit_ends_at > $2
            AND updated_at < benefit_starts_at
          RETURNING id`,
        [me.userId, at],
      );
      const snap = await entitlements(q, me.userId);
      if (activated.length > 0) await emit(q, BattleTopics.entitlementChanged, me.userId, snap);
      return snap;
    });
    const { rows } = await db.query(`SELECT id, plan_code, provider, amount_paisa, list_price_paisa, discount_paisa, coupon_code, status, created_at
      FROM payments WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20`, [me.userId]);
    const { rows: cohorts } = await db.query<any>(
      `SELECT cm.cohort_code, c.name AS cohort_name, c.batch_code, c.plan_code,
              coalesce(cm.custom_features, c.features) AS cohort_features,
              coalesce(pl.features, '{}'::text[]) AS plan_features,
              cm.status, cm.source, cm.benefit_starts_at, cm.benefit_ends_at, cm.notes
         FROM cohort_memberships cm
         JOIN cohorts c ON c.code = cm.cohort_code
         LEFT JOIN plans pl ON pl.code = c.plan_code
        WHERE cm.user_id = $1
        ORDER BY cm.benefit_ends_at DESC`,
      [me.userId],
    );
    return {
      entitlements: ent,
      payments: rows,
      cohorts: cohorts.map((c) => ({
        ...c,
        features: [...new Set([...(c.cohort_features ?? []), ...(c.plan_features ?? [])])].sort(),
      })),
    };
  });

  app.post('/api/v2/billing/checkout', async (req, reply) => {
    const me = user(req);
    if (me.isGuest) throw new AppError(403, 'guest_must_upgrade', 'create an account before buying a plan');
    const b = z.object({ planCode: z.string(), provider: z.enum(['bkash', 'nagad', 'sslcommerz', 'manual']),
      wallet: z.enum(['bkash', 'nagad']).optional(), phone: z.string().regex(/^01[3-9]\d{8}$/).optional(),
      name: z.string().max(60).optional(), email: z.string().email().optional(), couponCode: CouponCode.optional() }).parse(req.body);
    if (b.provider === 'manual' && !b.wallet) throw new AppError(400, 'wallet_required', 'say which wallet you will send from (bkash or nagad)');
    if (b.provider === 'manual' && !b.phone) throw new AppError(400, 'phone_required', 'say which number you will send the money from');
    if (b.provider === 'sslcommerz' && !deps.sslcommerz) throw new AppError(503, 'gateway_unavailable', 'online payment is not available right now');
    const { rows: [plan] } = await db.query<any>(
      `SELECT code, name, price_paisa, registration_opens_at, registration_closes_at FROM plans WHERE code = $1 AND is_active`,
      [b.planCode],
    );
    if (!plan) throw notFound('plan');
    if (Number(plan.price_paisa) === 0) throw new AppError(400, 'free_plan', 'free plan needs no checkout');
    const winStatus = registrationWindowStatus(plan.registration_opens_at, plan.registration_closes_at, now());
    if (winStatus === 'upcoming') throw conflict('registration_not_open', 'registration for this plan has not opened yet');
    if (winStatus === 'closed') throw conflict('registration_closed', 'registration deadline for this plan has passed');
    const [abandonMin, minPayable, expiryMin, offsetMaxTaka] = await Promise.all([cfg.get('billing.checkout_abandon_min'),
      cfg.get('billing.min_payable_paisa'), cfg.get('billing.manual_checkout_expiry_min'), cfg.get('billing.manual_amount_offset_max_taka')]);
    const p = await db.tx(async (q) => {
      // Lock order, the same in every checkout: wallet amount lock, then coupon row, then any write (each write takes the
      // payment_events chain lock until commit). Taking a lock after a write could deadlock with another checkout.
      // Manual: the wallet lock orders concurrent checkouts on one wallet so two never get the same amount.
      if (b.provider === 'manual') await q.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`billing.manual_amount:${b.wallet}`]);
      // the coupon row lock orders checkouts with the same code, so its caps hold under concurrency
      if (b.couponCode) await q.query(`SELECT 1 FROM coupons WHERE code = $1 FOR UPDATE`, [b.couponCode]);
      const at = now();
      // abandoned hosted checkouts (no IPN within billing.checkout_abandon_min) are closed so they never pile up
      await q.query(`UPDATE payments SET status = 'failed', review_reason = 'abandoned' WHERE user_id = $1 AND provider = 'sslcommerz'
        AND status = 'pending' AND created_at < $2`, [me.userId, new Date(at.getTime() - abandonMin * 60_000)]);
      // this learner's manual checkouts that ran out unpaid (no TrxID sent) are closed too, so they stop holding a coupon
      // use. Money that still arrives for one stays unmatched in the SMS inbox, where finance can link it to a payment.
      await q.query(`UPDATE payments SET status = 'failed', review_reason = 'expired' WHERE user_id = $1 AND provider = 'manual'
        AND status = 'pending' AND expires_at <= $2`, [me.userId, at]);
      // the same learner asking again for the same plan, wallet, number and code while their checkout is still open (a
      // reload, a second tab) gets that checkout back, so a reload never changes the amount they were told to send
      if (b.provider === 'manual') {
        const { rows: [same] } = await q.query<any>(`SELECT id, amount_paisa, list_price_paisa, discount_paisa, coupon_code, match_offset_paisa, expires_at
          FROM payments WHERE user_id = $1 AND provider = 'manual' AND status = 'pending' AND plan_code = $2 AND wallet = $3
            AND payer_phone = $4 AND coupon_code IS NOT DISTINCT FROM $5 AND expires_at > $6
          ORDER BY created_at DESC LIMIT 1`, [me.userId, b.planCode, b.wallet, b.phone, b.couponCode ?? null, at]);
        if (same) return { ...same, resumed: true };
      }
      // stamped with the service clock, the same one the 30-minute abandon rule above compares against
      const cp = b.couponCode ? await quoteCoupon(q, me.userId, b.couponCode, plan, true, minPayable) : null;
      const base = Number(cp ? cp.amountPaisa : plan.price_paisa);
      // Manual: ask for the price minus a few taka, an amount no other open checkout on this wallet is waiting for, so the
      // SMS amount pins the checkout.
      let offset = 0, expiresAt: Date | null = null;
      if (b.provider === 'manual') {
        const { rows: open } = await q.query<any>(`SELECT amount_paisa FROM payments WHERE provider = 'manual' AND wallet = $1
          AND status IN ('pending', 'under_review') AND expires_at > $2`, [b.wallet, at]);
        const taken = new Set(open.map((r) => Number(r.amount_paisa)));
        // a price already at the minimum (a big coupon) can't go lower: then the full price, as long as no other open checkout waits for it
        const fits = Array.from({ length: offsetMaxTaka }, (_, i) => (i + 1) * 100).filter((o) => base - o >= minPayable);
        const free = (fits.length ? fits : [0]).filter((o) => !taken.has(base - o));
        if (!free.length) throw new AppError(503, 'manual_busy', 'many people are paying by bKash or Nagad right now; try again in a few minutes', { 'retry-after': '120' });
        offset = free[randomInt(free.length)]!;
        expiresAt = new Date(at.getTime() + expiryMin * 60_000);
      }
      const { rows: [row] } = await q.query<any>(`INSERT INTO payments (user_id, plan_code, provider, amount_paisa, list_price_paisa, coupon_code, discount_paisa,
          match_offset_paisa, wallet, payer_phone, created_at, expires_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id, amount_paisa, list_price_paisa, discount_paisa, coupon_code, match_offset_paisa, expires_at`,
        [me.userId, b.planCode, b.provider, base - offset, plan.price_paisa, cp?.code ?? null, cp?.discountPaisa ?? 0, offset,
          b.provider === 'manual' ? b.wallet : null, b.provider === 'manual' ? b.phone : null, at, expiresAt]);
      return row;
    });
    const out: Record<string, unknown> = { paymentId: p.id, amountPaisa: Number(p.amount_paisa), listPricePaisa: Number(p.list_price_paisa),
      discountPaisa: Number(p.discount_paisa), couponCode: p.coupon_code, provider: b.provider };
    // manual: send exactly amountPaisa (the few taka off are matchDiscountPaisa) before expiresAt, then submit the TrxID
    if (b.provider === 'manual') Object.assign(out, { matchDiscountPaisa: Number(p.match_offset_paisa), expiresAt: new Date(p.expires_at).toISOString(),
      resumed: Boolean(p.resumed) });
    if (b.provider === 'sslcommerz') {
      try {
        out.gatewayUrl = await sslInit(deps.sslcommerz!, { tranId: p.id, amountPaisa: Number(p.amount_paisa), productName: `Prep404 ${plan.name}`,
          customerName: b.name ?? '', customerEmail: b.email ?? '', customerPhone: b.phone ?? '',
          callbackBase: `${deps.publicApiBase ?? ''}/api/v2/billing/gateway/sslcommerz` });
      } catch (err) {
        req.log.error({ err, paymentId: p.id }, 'sslcommerz init failed');
        await db.query(`UPDATE payments SET status = 'failed', review_reason = 'gateway_init_failed' WHERE id = $1`, [p.id]);
        throw new AppError(502, 'gateway_error', 'could not reach the payment gateway; please try again');
      }
    }
    return reply.status(201).send(out);
  });

  /** Settle a manual payment from an SMS. The SMS is the receiving side's record: it comes only from a registered
   *  forwarder phone on our own wallet, never from the learner. It settles on its own only when it is unmatched, its
   *  balance chain holds, and it shows the same wallet and TrxID, exactly the amount this checkout asked for, the number
   *  the learner gave, and a time between the checkout opening and its expiry. Otherwise the payment waits for finance,
   *  with the reason. Returns the payment id or null. Caller holds a transaction. */
  const CLOCK_SKEW_MS = 2 * 60_000;                     // phone and server clocks
  async function matchSms(q: Queryable, smsId: string): Promise<string | null> {
    const { rows: [s] } = await q.query<any>(`SELECT * FROM sms_inbox WHERE id = $1 FOR UPDATE`, [smsId]);
    if (!s || s.matched_payment_id) return null;
    const { rows: [p] } = await q.query<any>(`SELECT id, amount_paisa, payer_phone, created_at, expires_at FROM payments WHERE provider = 'manual'
      AND wallet = $1 AND upper(provider_txn_id) = $2 AND status = 'under_review' ORDER BY created_at LIMIT 1 FOR UPDATE`, [s.wallet, s.trx_id]);
    if (!p) return null;
    const got = new Date(s.received_at).getTime();
    const why = s.balance_chain_ok === false ? 'sms_balance_chain_broken'
      : Number(s.amount_paisa) !== Number(p.amount_paisa) ? 'sms_amount_differs'
      : !p.payer_phone || s.sender_number !== p.payer_phone ? 'sms_sender_differs'
      : !p.expires_at || got < new Date(p.created_at).getTime() - CLOCK_SKEW_MS ? 'sms_before_checkout'
      : got > new Date(p.expires_at).getTime() ? 'sms_after_expiry' : null;
    if (why) { await q.query(`UPDATE payments SET review_reason = $2 WHERE id = $1`, [p.id, why]); return null; }
    if (!(await settle(q, p.id, s.trx_id, Number(p.amount_paisa), null))) return null;
    await q.query(`UPDATE sms_inbox SET matched_payment_id = $2, matched_at = $3 WHERE id = $1`, [smsId, p.id, now()]);
    await q.query(`UPDATE payments SET review_reason = 'sms_auto_match' WHERE id = $1`, [p.id]);
    await q.query(`UPDATE finance_decisions SET status = 'superseded', closed_at = $2 WHERE payment_id = $1 AND status = 'proposed'`, [p.id, now()]);
    return p.id;
  }

  /** Two finance people for every decision on a manual payment. The first call records a proposal; the same call by a
   *  different finance person confirms it and the caller then carries it out. Returns null while it waits for the second
   *  person. Caller holds the payment's row lock, so proposals on one payment are taken one at a time. */
  async function secondPerson(q: Queryable, actorId: string, paymentId: string, action: 'approve' | 'reject' | 'link_sms',
    smsId: string | null, note: string | null): Promise<{ proposedBy: string } | { decisionId: string }> {
    const { rows: [open] } = await q.query<any>(`SELECT id, action, sms_id, proposed_by FROM finance_decisions WHERE payment_id = $1 AND status = 'proposed' FOR UPDATE`, [paymentId]);
    if (!open) {
      const { rows: [d] } = await q.query<any>(`INSERT INTO finance_decisions (payment_id, action, sms_id, note, proposed_by, proposed_at)
        VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, [paymentId, action, smsId, note, actorId, now()]);
      await audit(q, 'billing', actorId, `payment.${action}_proposed`, 'payment', paymentId, { after: { decisionId: d.id, smsId } });
      return { decisionId: d.id };
    }
    if (open.action !== action || (open.sms_id ?? null) !== smsId)
      throw conflict('other_decision_open', `another finance person proposed "${open.action}" for this payment; confirm that, or withdraw it first`);
    if (open.proposed_by === actorId) throw conflict('needs_second_person', 'a different finance person has to confirm this');
    await q.query(`UPDATE finance_decisions SET status = 'confirmed', closed_by = $2, closed_at = $3 WHERE id = $1`, [open.id, actorId, now()]);
    return { proposedBy: open.proposed_by };
  }
  const awaiting = (r: { decisionId: string }, action: string) => ({ status: 'awaiting_second_approval', action, decisionId: r.decisionId });

  // Manual (send-money) payments: learner submits the TrxID. It settles at once if the wallet SMS is already in,
  // later when it arrives, or by finance review.
  app.post('/api/v2/billing/payments/:id/manual', async (req) => {
    const me = user(req); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { txnId } = z.object({ txnId: z.string().trim().toUpperCase().pipe(z.string().regex(/^[A-Z0-9]{6,30}$/)) }).parse(req.body);
    return db.tx(async (q) => {
      const { rows: [used] } = await q.query(`SELECT 1 FROM payments WHERE provider = 'manual' AND upper(provider_txn_id) = $1`, [txnId]);
      if (used) throw conflict('txn_already_used', 'this transaction id was already submitted');
      const { rows } = await q.query<any>(`UPDATE payments SET provider_txn_id = $3, status = 'under_review'
        WHERE id = $1 AND user_id = $2 AND provider = 'manual' AND status = 'pending' RETURNING wallet`, [id, me.userId, txnId]);
      if (!rows.length) throw notFound('pending manual payment');
      const { rows: [sms] } = await q.query<any>(`SELECT id FROM sms_inbox WHERE wallet = $1 AND trx_id = $2 AND matched_payment_id IS NULL`, [rows[0].wallet, txnId]);
      const matched = sms ? await matchSms(q, sms.id) : null;
      return { status: matched ? 'succeeded' : 'under_review' };
    });
  });

  /** v1 cancel: ends paid access now (no refund) and the learner is back on the free plan. Needs an explicit confirm. */
  app.post('/api/v2/billing/cancel', async (req) => {
    const me = user(req); z.object({ confirm: z.literal(true) }).parse(req.body);
    return db.tx(async (q) => {
      const at = now();
      const { rows: cut } = await q.query(`UPDATE subscriptions SET cancelled_at = $2 WHERE user_id = $1 AND cancelled_at IS NULL AND ends_at > $2 RETURNING id`, [me.userId, at]);
      if (!cut.length) throw notFound('active subscription');
      await q.query(
        `UPDATE cohort_memberships SET status = 'revoked', updated_at = $2
          WHERE user_id = $1 AND source = 'plan_checkout' AND status = 'active'`,
        [me.userId, at],
      );
      const ent = await entitlements(q, me.userId);
      await emit(q, BattleTopics.entitlementChanged, me.userId, ent);
      return { cancelled: cut.length, entitlements: ent };
    });
  });

  // ---------- SSLCommerz IPN and browser return ----------
  async function sslVerifyAndSettle(valId: string, tranId: string, log: any) {
    const cfg = deps.sslcommerz; if (!cfg) throw new AppError(404, 'not_found', 'gateway not configured');
    if (!/^[0-9a-f-]{36}$/i.test(tranId)) return 'unknown_payment';
    const { rows: [p] } = await db.query<any>(`SELECT id, amount_paisa, status FROM payments WHERE id = $1 AND provider = 'sslcommerz'`, [tranId]);
    if (!p) return 'unknown_payment';
    if (p.status === 'succeeded') return 'succeeded';
    const v = await sslValidate(cfg, valId);                    // server-to-server: the only source of truth
    const verdict = judge(v, { tranId, amountPaisa: Number(p.amount_paisa) });
    return db.tx(async (q) => {
      // a rejected callback is recorded under its own key: it never uses up the valId, so the right pair can still settle
      if (!verdict.ok) {
        await q.query(`INSERT INTO webhook_events (provider, provider_event_id, signature_ok, payload) VALUES ('sslcommerz', $1, false, $2)
          ON CONFLICT DO NOTHING`, [`rejected:${valId}:${tranId}`.slice(0, 200), JSON.stringify({ reason: verdict.reason, tranId })]);
        log.warn({ tranId, reason: verdict.reason }, 'sslcommerz validation rejected'); return 'rejected';
      }
      const { rows } = await q.query(`INSERT INTO webhook_events (provider, provider_event_id, signature_ok, payload) VALUES ('sslcommerz', $1, true, $2)
        ON CONFLICT DO NOTHING RETURNING 1`, [valId, JSON.stringify(v)]);
      if (!rows.length) { const { rows: [cur] } = await q.query<any>(`SELECT status FROM payments WHERE id = $1`, [tranId]); return cur.status; }
      if (verdict.risky) {
        await q.query(`UPDATE payments SET status = 'under_review', provider_txn_id = $2, review_reason = 'gateway_risk_flag' WHERE id = $1 AND status = 'pending'`, [tranId, verdict.txnId]);
        return 'under_review';
      }
      await settle(q, tranId, verdict.txnId, Number(p.amount_paisa), null);
      await q.query(`UPDATE webhook_events SET processed_at = now() WHERE provider = 'sslcommerz' AND provider_event_id = $1`, [valId]);
      return 'succeeded';
    });
  }

  void app.register(async (s) => {
    s.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) =>
      done(null, Object.fromEntries(new URLSearchParams(String(body)))));
    const Ipn = z.object({ tran_id: z.string().min(1).max(64), val_id: z.string().max(128).optional(), status: z.string().max(40).optional() }).passthrough();
    // A FAILED/CANCELLED IPN has no val_id and can't be verified, so it changes nothing: the payment stays pending and
    // is closed as abandoned later. Anyone can post here, so only validated data is ever acted on.
    s.post('/api/v2/billing/gateway/sslcommerz/ipn', async (req) => {
      const b = Ipn.parse(req.body ?? {});
      if (!b.val_id) return { ok: true, result: 'ignored' };
      return { ok: true, result: await sslVerifyAndSettle(b.val_id, b.tran_id, req.log) };
    });
    s.post('/api/v2/billing/gateway/sslcommerz/return/:outcome', async (req, reply) => {
      const { outcome } = z.object({ outcome: z.enum(['success', 'fail', 'cancel']) }).parse(req.params);
      const b = Ipn.partial().parse(req.body ?? {});
      let status = outcome === 'success' ? 'pending' : outcome === 'cancel' ? 'cancelled' : 'failed';
      if (outcome === 'success' && b.val_id && b.tran_id) {
        try { const r = await sslVerifyAndSettle(b.val_id, b.tran_id, req.log); status = r === 'rejected' || r === 'unknown_payment' ? 'failed' : r; }
        catch (err) { req.log.error({ err }, 'sslcommerz return verify failed'); }  // the IPN will settle it
      }
      const to = new URL(deps.payResultUrl ?? 'https://pay.prep404.app/result');
      if (b.tran_id && /^[0-9a-f-]{36}$/i.test(b.tran_id)) to.searchParams.set('paymentId', b.tran_id);
      to.searchParams.set('status', status);
      return reply.redirect(to.toString(), 303);
    });
  });

  // ---------- SMS forwarder (wallet phone) ----------
  // Receiving-wallet phones (the Prep404 Receiver app). A device names itself with its token. On first connect the app
  // makes an EC P-256 key in the phone's Android Keystore (it can't be exported) and registers the public half at
  // POST /sms/key. From then on every request must carry x-device-timestamp (ms) and x-device-signature = base64 DER
  // ECDSA-SHA256 over `${timestamp}\n${METHOD}\n${path}\n${raw body}`, so a copied token alone can't send or read
  // anything. A device with no key yet (an older forwarder) still works on the token alone. An admin reset clears the
  // key and issues a new token.
  const SIGNATURE_WINDOW_MS = 5 * 60_000;
  const signedText = (req: any, ts: string, raw: string) => `${ts}\n${String(req.method).toUpperCase()}\n${String(req.url).split('?')[0]}\n${raw}`;
  function checkSignature(req: any, raw: string, spki: Buffer) {
    const ts = String(req.headers['x-device-timestamp'] ?? ''), sig = String(req.headers['x-device-signature'] ?? '');
    if (!ts || !sig) throw new AppError(401, 'signature_required', 'this device must sign its requests');
    const at = Number(ts);
    if (!/^\d{10,16}$/.test(ts) || Math.abs(now().getTime() - at) > SIGNATURE_WINDOW_MS) throw new AppError(401, 'stale_request', 'request time is missing or too far from server time');
    let ok = false;
    try {
      const key = createPublicKey({ key: spki, format: 'der', type: 'spki' });
      ok = /^[A-Za-z0-9+/]{40,200}={0,2}$/.test(sig) && cryptoVerify('sha256', Buffer.from(signedText(req, ts, raw)), { key, dsaEncoding: 'der' }, Buffer.from(sig, 'base64'));
    } catch { ok = false; }
    if (!ok) throw new AppError(401, 'bad_signature', 'request signature does not match');
  }
  async function smsDevice(req: any, raw: string) {
    const token = String(req.headers['x-device-token'] ?? '');
    if (token.length < 20) throw new AppError(401, 'unauthenticated', 'device token required');
    const { rows: [dev] } = await db.query<any>(`SELECT id, label, wallet, public_key FROM sms_devices WHERE token_hash = $1 AND is_active`, [hashDeviceToken(token)]);
    if (!dev) throw new AppError(401, 'unauthenticated', 'unknown or disabled device');
    if (dev.public_key) checkSignature(req, raw, Buffer.from(dev.public_key));
    else if (req.headers['x-device-signature']) throw new AppError(401, 'key_not_registered', 'this device has no key yet; register it first');
    return dev;
  }
  void app.register(async (s) => {
    s.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body));
    /** First connect: the phone registers its public key, signed with the matching private key (proof it holds it). */
    s.post('/api/v2/billing/sms/key', async (req) => {
      const raw = String(req.body ?? '');
      const token = String(req.headers['x-device-token'] ?? '');
      if (token.length < 20) throw new AppError(401, 'unauthenticated', 'device token required');
      let json: unknown; try { json = JSON.parse(raw); } catch { throw new AppError(400, 'bad_json', 'body is not JSON'); }
      const { publicKey } = z.object({ publicKey: z.string().regex(/^[A-Za-z0-9+/]{80,400}={0,2}$/) }).parse(json);
      const spki = Buffer.from(publicKey, 'base64');
      let curve: string | undefined;
      try { const k = createPublicKey({ key: spki, format: 'der', type: 'spki' }); curve = k.asymmetricKeyType === 'ec' ? k.asymmetricKeyDetails?.namedCurve : undefined; }
      catch { throw new AppError(400, 'bad_key', 'publicKey is not a DER public key'); }
      if (curve !== 'prime256v1') throw new AppError(400, 'bad_key', 'the key must be EC P-256');
      return db.tx(async (q) => {
        const { rows: [dev] } = await q.query<any>(`SELECT id, label, wallet, public_key FROM sms_devices WHERE token_hash = $1 AND is_active FOR UPDATE`, [hashDeviceToken(token)]);
        if (!dev) throw new AppError(401, 'unauthenticated', 'unknown or disabled device');
        checkSignature(req, raw, spki);
        if (dev.public_key) {
          if (Buffer.from(dev.public_key).equals(spki)) return { registered: true, device: { label: dev.label, wallet: dev.wallet } };
          throw conflict('key_already_registered', 'this device already has a key; an admin can reset it and issue a new token');
        }
        await q.query(`UPDATE sms_devices SET public_key = $2, key_registered_at = $3 WHERE id = $1`, [dev.id, spki, now()]);
        return { registered: true, device: { label: dev.label, wallet: dev.wallet } };
      });
    });
  });
  const SmsIngest = z.object({ sender: z.string().min(1).max(40), body: z.string().min(1).max(1000),
    receivedAt: z.string().datetime({ offset: true }).optional(), batteryPct: z.number().int().min(0).max(100).optional() });
  void app.register(async (s) => {
    // raw body: the signature covers the exact bytes the phone sent
    s.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body));
    s.post('/api/v2/billing/sms/ingest', async (req) => {
      const raw = String(req.body ?? '');
      const dev = await smsDevice(req, raw);
      let json: unknown; try { json = JSON.parse(raw); } catch { throw new AppError(400, 'bad_json', 'body is not JSON'); }
      const b = SmsIngest.parse(json);
      await db.query(`UPDATE sms_devices SET last_seen_at = $2, battery_pct = coalesce($3, battery_pct) WHERE id = $1`, [dev.id, now(), b.batteryPct ?? null]);
      const sms = parsePaymentSms(b.sender, b.body);
      if (!sms) return { accepted: false, reason: 'not_a_payment_sms' };
      if (sms.wallet !== dev.wallet) return { accepted: false, reason: 'wrong_wallet_for_device' };
      return db.tx(async (q) => {
        await q.query(`SELECT 1 FROM sms_devices WHERE id = $1 FOR UPDATE`, [dev.id]);          // keep the balance chain in order
        const { rows: [prev] } = await q.query<any>(`SELECT balance_paisa FROM sms_inbox WHERE device_id = $1 AND wallet = $2 AND balance_paisa IS NOT NULL
          ORDER BY seq DESC LIMIT 1`, [dev.id, sms.wallet]);
        const chain = balanceChainOk(prev ? Number(prev.balance_paisa) : null, sms.amountPaisa, sms.balancePaisa);
        // lock the payment this SMS may settle before the insert below takes the payment_events chain lock: finance takes
        // the payment row first and then the chain lock, so the other order could deadlock with a finance decision
        await q.query(`SELECT id FROM payments WHERE provider = 'manual' AND wallet = $1 AND upper(provider_txn_id) = $2
          AND status = 'under_review' FOR UPDATE`, [sms.wallet, sms.trxId]);
        const { rows: [ins] } = await q.query<any>(`INSERT INTO sms_inbox (device_id, wallet, sender_number, amount_paisa, trx_id, balance_paisa, balance_chain_ok, received_at, raw_text)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (wallet, trx_id) DO NOTHING RETURNING id`,
          [dev.id, sms.wallet, sms.senderNumber, sms.amountPaisa, sms.trxId, sms.balancePaisa, chain, b.receivedAt ?? now(), b.body]);
        if (!ins) return { accepted: true, duplicate: true, trxId: sms.trxId };
        return { accepted: true, trxId: sms.trxId, balanceChainOk: chain, matchedPaymentId: await matchSms(q, ins.id) };
      });
    });
  });
  /** The phone's own recent SMS and whether each has been matched to a payment yet. No learner or payment details, and
   *  no TrxIDs: each row carries a short tag, the first 8 hex of SHA-256(`${salt}\n${wallet}\n${TRXID}`) with a fresh
   *  salt per answer. The phone computes the same tag for the SMS it holds and compares; a copied token can't turn the
   *  list back into TrxIDs, since millions of TrxIDs share each tag. */
  app.get('/api/v2/billing/sms/recent', async (req) => {
    const dev = await smsDevice(req, '');
    const { rows } = await db.query<any>(`SELECT wallet, trx_id, amount_paisa, received_at, balance_chain_ok, matched_payment_id IS NOT NULL matched, matched_at
      FROM sms_inbox WHERE device_id = $1 ORDER BY seq DESC LIMIT 50`, [dev.id]);
    const salt = randomBytes(16).toString('hex');
    return { device: { label: dev.label, wallet: dev.wallet, keyRegistered: !!dev.public_key }, salt,
      sms: rows.map((r) => ({ tag: trxTag(salt, r.wallet, r.trx_id), amountPaisa: Number(r.amount_paisa),
        receivedAt: r.received_at, balanceChainOk: r.balance_chain_ok, matched: r.matched, matchedAt: r.matched_at })) };
  });

  app.get('/api/v2/management/billing/sms-devices', async (req) => {
    staff(req, 'finance', 'admin');
    const { rows } = await db.query(`SELECT d.id, d.label, d.wallet, d.wallet_number, d.is_active, d.public_key IS NOT NULL key_registered, d.key_registered_at, d.last_seen_at, d.battery_pct,
        (SELECT balance_paisa FROM sms_inbox s WHERE s.device_id = d.id AND s.balance_paisa IS NOT NULL ORDER BY seq DESC LIMIT 1) last_balance_paisa,
        (SELECT count(*)::int FROM sms_inbox s WHERE s.device_id = d.id AND s.balance_chain_ok = false) broken_chain_count
      FROM sms_devices d ORDER BY d.created_at`);
    return { devices: rows };
  });
  app.post('/api/v2/management/billing/sms-devices', async (req, reply) => {
    const actor = staff(req, 'admin');
    const b = z.object({ label: z.string().min(2).max(60), wallet: z.enum(['bkash', 'nagad']), walletNumber: z.string().regex(/^01[3-9]\d{8}$/) }).parse(req.body);
    const token = newDeviceToken();
    const { rows: [d] } = await db.query<any>(`INSERT INTO sms_devices (label, wallet, wallet_number, token_hash, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
      [b.label, b.wallet, b.walletNumber, hashDeviceToken(token), actor.userId]);
    reply.header('cache-control', 'no-store');
    return reply.status(201).send({ id: d.id, token, note: 'shown once; put it in the forwarder app' });
  });
  app.post('/api/v2/management/billing/sms-devices/:id/disable', async (req) => {
    staff(req, 'admin'); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { rows } = await db.query(`UPDATE sms_devices SET is_active = false WHERE id = $1 RETURNING id`, [id]);
    if (!rows.length) throw notFound('device');
    return { disabled: true };
  });
  /** A lost, wiped or reinstalled phone: clears its key and issues a new token (shown once). The old token stops working. */
  app.post('/api/v2/management/billing/sms-devices/:id/reset-key', async (req, reply) => {
    const actor = staff(req, 'admin'); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const token = newDeviceToken();
    return db.tx(async (q) => {
      const { rows } = await q.query(`UPDATE sms_devices SET token_hash = $2, public_key = NULL, key_registered_at = NULL WHERE id = $1 RETURNING id`,
        [id, hashDeviceToken(token)]);
      if (!rows.length) throw notFound('device');
      await audit(q, 'billing', actor.userId, 'sms_device.reset_key', 'sms_device', id, {});
      reply.header('cache-control', 'no-store');
      return { id, token, note: 'shown once; the phone registers a new key with it' };
    });
  });
  app.get('/api/v2/management/billing/sms-inbox', async (req) => {
    staff(req, 'finance', 'admin');
    const f = z.object({ unmatched: z.coerce.boolean().default(true) }).parse(req.query);
    const { rows } = await db.query(`SELECT id, device_id, wallet, sender_number, amount_paisa, trx_id, balance_chain_ok, received_at, matched_payment_id
      FROM sms_inbox WHERE NOT $1 OR matched_payment_id IS NULL ORDER BY received_at DESC LIMIT 200`, [f.unmatched]);
    return { items: rows };
  });

  /** All plans, inactive ones too, with how many paid for each in the last 30 days. */
  app.get('/api/v2/management/billing/plans', async (req) => {
    requirePermission(req, ['billing', 'stats'], 'finance', 'admin', 'super_admin');
    const at = now();
    const { rows } = await db.query<any>(
      `SELECT pl.*,
              (SELECT count(*)::int FROM payments p WHERE p.plan_code = pl.code AND p.status = 'succeeded'
                 AND p.settled_at > $1::timestamptz - interval '30 days') sold_30d,
              (SELECT count(*)::int FROM cohorts c WHERE c.plan_code = pl.code AND c.is_active) linked_cohorts
         FROM plans pl ORDER BY pl.is_active DESC, pl.price_paisa`,
      [at],
    );
    return {
      plans: rows.map((r) => ({
        ...r,
        registration_status: registrationWindowStatus(r.registration_opens_at, r.registration_closes_at, at),
      })),
    };
  });

  /** Create or change a plan. Payments keep the price they were made at (list_price_paisa), so a price change only
   *  affects new checkouts. A plan is switched off, never deleted: old payments point at it. */
  app.put('/api/v2/management/billing/plans/:code', async (req) => {
    const me = requirePermission(req, 'billing', 'finance', 'admin', 'super_admin');
    const code = z.string().regex(/^[a-z0-9_]{2,40}$/).parse((req.params as any).code);
    const b = z.object({
      name: z.string().trim().min(2).max(80),
      description: z.string().trim().max(400).optional().nullable(),
      batchCode: BatchCode.optional().nullable(),
      pricePaisa: z.number().int().min(0).max(100_000_000),
      periodDays: z.number().int().min(1).max(1000),
      features: z.array(FeatureCode).max(20),
      registrationOpensAt: z.string().datetime({ offset: true }).optional().nullable(),
      registrationClosesAt: z.string().datetime({ offset: true }).optional().nullable(),
      benefitNotes: z.string().trim().max(400).optional().nullable(),
      isActive: z.boolean().default(true),
    }).parse(req.body);
    if (b.registrationOpensAt && b.registrationClosesAt && new Date(b.registrationClosesAt) <= new Date(b.registrationOpensAt)) {
      throw new AppError(400, 'invalid_window', 'registrationClosesAt must be after registrationOpensAt');
    }
    return db.tx(async (q) => {
      if (b.batchCode) {
        const { rows: [bt] } = await q.query(`SELECT 1 FROM batches WHERE code = $1`, [b.batchCode]);
        if (!bt) throw new AppError(400, 'unknown_batch', `batch "${b.batchCode}" does not exist`);
      }
      const { rows: [before] } = await q.query<any>(`SELECT * FROM plans WHERE code = $1 FOR UPDATE`, [code]);
      if (before && Number(before.period_days) !== b.periodDays) {
        const { rows: [open] } = await q.query(`SELECT 1 FROM payments WHERE plan_code = $1 AND status IN ('pending', 'under_review') LIMIT 1`, [code]);
        if (open) throw conflict('open_payments', 'cannot change period_days while payments for this plan are still pending or under review');
      }
      await q.query(
        `INSERT INTO plans (code, name, description, batch_code, price_paisa, period_days, features,
                            registration_opens_at, registration_closes_at, benefit_notes, is_active, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (code) DO UPDATE SET
           name = EXCLUDED.name,
           description = EXCLUDED.description,
           batch_code = EXCLUDED.batch_code,
           price_paisa = EXCLUDED.price_paisa,
           period_days = EXCLUDED.period_days,
           features = EXCLUDED.features,
           registration_opens_at = EXCLUDED.registration_opens_at,
           registration_closes_at = EXCLUDED.registration_closes_at,
           benefit_notes = EXCLUDED.benefit_notes,
           is_active = EXCLUDED.is_active,
           updated_at = EXCLUDED.updated_at`,
        [
          code,
          b.name,
          b.description ?? null,
          b.batchCode ?? null,
          b.pricePaisa,
          b.periodDays,
          b.features,
          b.registrationOpensAt ?? null,
          b.registrationClosesAt ?? null,
          b.benefitNotes ?? null,
          b.isActive,
          now(),
        ],
      );
      if (before) {
        const prevFeat = [...((before.features as string[]) ?? [])].sort((a, b) => a.localeCompare(b)).join(',');
        const nextFeat = [...b.features].sort((a, b) => a.localeCompare(b)).join(',');
        if (prevFeat !== nextFeat) {
          const { rows: subs } = await q.query<{ user_id: string }>(`SELECT DISTINCT user_id FROM subscriptions WHERE plan_code = $1 AND cancelled_at IS NULL AND ends_at > $2 ORDER BY user_id`, [code, now()]);
          const { rows: cUsers } = await q.query<{ user_id: string }>(
            `SELECT DISTINCT cm.user_id FROM cohort_memberships cm JOIN cohorts c ON c.code = cm.cohort_code
              WHERE c.plan_code = $1 AND cm.status = 'active' AND cm.benefit_ends_at > $2`,
            [code, now()],
          );
          const affected = [...new Set([...subs.map((s) => s.user_id), ...cUsers.map((c) => c.user_id)])].sort((a, b) => a.localeCompare(b));
          for (const uid of affected) await emit(q, BattleTopics.entitlementChanged, uid, await entitlements(q, uid));
        }
      }
      await audit(q, 'billing', me.userId, before ? 'plan.update' : 'plan.create', 'plan', null, { before: before ?? null, after: { code, ...b } });
      return { code };
    });
  });

  // ---------- Batches & Cohorts (registration windows + user benefit grants) ----------

  app.get('/api/v2/management/billing/batches', async (req) => {
    requirePermission(req, ['billing', 'stats', 'blueprints'], 'finance', 'admin', 'super_admin');
    const { rows } = await db.query(
      `SELECT b.*,
              (SELECT count(*)::int FROM cohorts c WHERE c.batch_code = b.code) AS cohort_count,
              (SELECT count(*)::int FROM cohorts c JOIN cohort_memberships cm ON cm.cohort_code = c.code
                WHERE c.batch_code = b.code AND cm.status = 'active') AS active_learners
         FROM batches b ORDER BY b.is_active DESC, b.target_year DESC NULLS LAST, b.name ASC`,
    );
    return { batches: rows };
  });

  app.put('/api/v2/management/billing/batches/:code', async (req) => {
    const me = requirePermission(req, 'billing', 'finance', 'admin', 'super_admin');
    const code = BatchCode.parse((req.params as any).code);
    const b = z.object({
      name: z.string().trim().min(2).max(100),
      targetYear: z.number().int().min(2020).max(2040).optional().nullable(),
      kind: z.enum(['ssc', 'hsc', 'admission', 'private_university', 'custom']).default('hsc'),
      description: z.string().trim().max(400).optional().nullable(),
      isActive: z.boolean().default(true),
    }).parse(req.body);
    return db.tx(async (q) => {
      const { rows: [before] } = await q.query<any>(`SELECT * FROM batches WHERE code = $1 FOR UPDATE`, [code]);
      await q.query(
        `INSERT INTO batches (code, name, target_year, kind, description, is_active, created_by, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
         ON CONFLICT (code) DO UPDATE SET
           name = EXCLUDED.name,
           target_year = EXCLUDED.target_year,
           kind = EXCLUDED.kind,
           description = EXCLUDED.description,
           is_active = EXCLUDED.is_active,
           updated_at = EXCLUDED.updated_at`,
        [code, b.name, b.targetYear ?? null, b.kind, b.description ?? null, b.isActive, me.userId, now()],
      );
      await audit(q, 'billing', me.userId, before ? 'batch.update' : 'batch.create', 'batch', null, { before: before ?? null, after: { code, ...b } });
      return { code };
    });
  });

  app.delete('/api/v2/management/billing/batches/:code', async (req) => {
    const me = requirePermission(req, 'billing', 'finance', 'admin', 'super_admin');
    const code = BatchCode.parse((req.params as any).code);
    return db.tx(async (q) => {
      const { rows: [before] } = await q.query<any>(`SELECT * FROM batches WHERE code = $1 FOR UPDATE`, [code]);
      if (!before) throw notFound('batch');
      const { rows: [refs] } = await q.query<{ cnt: number }>(
        `SELECT ((SELECT count(*)::int FROM cohorts WHERE batch_code = $1)
               + (SELECT count(*)::int FROM plans WHERE batch_code = $1))::int AS cnt`,
        [code],
      );
      if ((refs?.cnt ?? 0) > 0) {
        await q.query(`UPDATE batches SET is_active = false, updated_at = $2 WHERE code = $1`, [code, now()]);
        await audit(q, 'billing', me.userId, 'batch.deactivate', 'batch', null, { before, after: { ...before, is_active: false } });
        return { code, deleted: false, deactivated: true };
      }
      await q.query(`DELETE FROM batches WHERE code = $1`, [code]);
      await audit(q, 'billing', me.userId, 'batch.delete', 'batch', null, { before, after: null });
      return { code, deleted: true, deactivated: false };
    });
  });

  app.get('/api/v2/management/billing/cohorts', async (req) => {
    requirePermission(req, ['billing', 'stats', 'learners'], 'finance', 'admin', 'super_admin');
    const at = now();
    const { rows } = await db.query<any>(
      `SELECT c.*, b.name AS batch_name, pl.name AS plan_name,
              coalesce(pl.features, '{}'::text[]) AS plan_features,
              (SELECT count(*)::int FROM cohort_memberships cm WHERE cm.cohort_code = c.code AND cm.status = 'active') AS active_members,
              (SELECT count(*)::int FROM cohort_memberships cm WHERE cm.cohort_code = c.code) AS total_members
         FROM cohorts c
         LEFT JOIN batches b ON b.code = c.batch_code
         LEFT JOIN plans pl ON pl.code = c.plan_code
        ORDER BY c.is_active DESC, c.registration_closes_at DESC, c.name ASC`,
    );
    return {
      cohorts: rows.map((r) => ({
        ...r,
        effective_features: [...new Set([...(r.features ?? []), ...(r.plan_features ?? [])])].sort(),
        registration_status: registrationWindowStatus(r.registration_opens_at, r.registration_closes_at, at),
      })),
    };
  });

  app.put('/api/v2/management/billing/cohorts/:code', async (req) => {
    const me = requirePermission(req, 'billing', 'finance', 'admin', 'super_admin');
    const code = CodeSlug.parse((req.params as any).code);
    const b = z.object({
      name: z.string().trim().min(2).max(120),
      description: z.string().trim().max(500).optional().nullable(),
      batchCode: BatchCode.optional().nullable(),
      planCode: z.string().regex(/^[a-z0-9_]{2,40}$/).optional().nullable(),
      features: z.array(FeatureCode).max(20).default([]),
      registrationOpensAt: z.string().datetime({ offset: true }),
      registrationClosesAt: z.string().datetime({ offset: true }),
      startsAt: z.string().datetime({ offset: true }),
      endsAt: z.string().datetime({ offset: true }),
      maxSeats: z.number().int().min(1).max(1_000_000).optional().nullable(),
      allowFreeSelfEnroll: z.boolean().default(false),
      autoGrantOnPlan: z.boolean().default(true),
      isActive: z.boolean().default(true),
    }).parse(req.body);
    if (new Date(b.registrationClosesAt) <= new Date(b.registrationOpensAt)) {
      throw new AppError(400, 'invalid_window', 'registrationClosesAt must be after registrationOpensAt');
    }
    if (new Date(b.endsAt) <= new Date(b.startsAt)) {
      throw new AppError(400, 'invalid_window', 'endsAt must be after startsAt');
    }
    return db.tx(async (q) => {
      if (b.batchCode) {
        const { rows: [bt] } = await q.query(`SELECT 1 FROM batches WHERE code = $1`, [b.batchCode]);
        if (!bt) throw new AppError(400, 'unknown_batch', `batch "${b.batchCode}" does not exist`);
      }
      if (b.planCode) {
        const { rows: [pl] } = await q.query(`SELECT 1 FROM plans WHERE code = $1 FOR SHARE`, [b.planCode]);
        if (!pl) throw new AppError(400, 'unknown_plan', `plan "${b.planCode}" does not exist`);
      }
      const { rows: [before] } = await q.query<any>(`SELECT * FROM cohorts WHERE code = $1 FOR UPDATE`, [code]);
      await q.query(
        `INSERT INTO cohorts (code, name, description, batch_code, plan_code, features,
                              registration_opens_at, registration_closes_at, starts_at, ends_at,
                              max_seats, allow_free_self_enroll, auto_grant_on_plan, is_active, created_by, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         ON CONFLICT (code) DO UPDATE SET
           name = EXCLUDED.name,
           description = EXCLUDED.description,
           batch_code = EXCLUDED.batch_code,
           plan_code = EXCLUDED.plan_code,
           features = EXCLUDED.features,
           registration_opens_at = EXCLUDED.registration_opens_at,
           registration_closes_at = EXCLUDED.registration_closes_at,
           starts_at = EXCLUDED.starts_at,
           ends_at = EXCLUDED.ends_at,
           max_seats = EXCLUDED.max_seats,
           allow_free_self_enroll = EXCLUDED.allow_free_self_enroll,
           auto_grant_on_plan = EXCLUDED.auto_grant_on_plan,
           is_active = EXCLUDED.is_active,
           updated_at = EXCLUDED.updated_at`,
        [
          code,
          b.name,
          b.description ?? null,
          b.batchCode ?? null,
          b.planCode ?? null,
          b.features,
          b.registrationOpensAt,
          b.registrationClosesAt,
          b.startsAt,
          b.endsAt,
          b.maxSeats ?? null,
          b.allowFreeSelfEnroll,
          b.autoGrantOnPlan,
          b.isActive,
          me.userId,
          now(),
        ],
      );
      if (before) {
        const { rows: members } = await q.query<{ user_id: string }>(
          `SELECT DISTINCT user_id FROM cohort_memberships WHERE cohort_code = $1 AND status = 'active' AND benefit_ends_at > $2 ORDER BY user_id`,
          [code, now()],
        );
        for (const m of members) await emit(q, BattleTopics.entitlementChanged, m.user_id, await entitlements(q, m.user_id));
      }
      await audit(q, 'billing', me.userId, before ? 'cohort.update' : 'cohort.create', 'cohort', null, { before: before ?? null, after: { code, ...b } });
      return { code };
    });
  });

  app.get('/api/v2/management/billing/cohorts/:code/members', async (req) => {
    requirePermission(req, ['billing', 'learners', 'stats'], 'finance', 'admin', 'super_admin');
    const code = CodeSlug.parse((req.params as any).code);
    const f = z.object({
      limit: z.coerce.number().int().min(1).max(1000).default(500),
      offset: z.coerce.number().int().min(0).max(100_000).default(0),
    }).parse(req.query ?? {});
    const { rows: [{ total }] } = await db.query<any>(
      `SELECT count(*)::int total FROM cohort_memberships WHERE cohort_code = $1`,
      [code],
    );
    const { rows } = await db.query(
      `SELECT cm.id, cm.cohort_code, cm.user_id, cm.status, cm.source, cm.benefit_starts_at, cm.benefit_ends_at,
              cm.custom_features, cm.assigned_by, cm.notes, cm.created_at, cm.updated_at
         FROM cohort_memberships cm WHERE cm.cohort_code = $1 ORDER BY cm.created_at DESC, cm.id DESC LIMIT $2 OFFSET $3`,
      [code, f.limit, f.offset],
    );
    return { members: rows, total };
  });

  app.post('/api/v2/management/billing/cohorts/:code/members', async (req) => {
    const me = requirePermission(req, ['billing', 'learners'], 'finance', 'admin', 'super_admin');
    const code = CodeSlug.parse((req.params as any).code);
    const b = z.object({
      userIds: z.array(z.string().uuid()).min(1).max(500),
      benefitStartsAt: z.string().datetime({ offset: true }).optional(),
      benefitEndsAt: z.string().datetime({ offset: true }).optional(),
      customFeatures: z.array(FeatureCode).max(20).optional().nullable(),
      notes: z.string().trim().max(300).optional(),
    }).parse(req.body);
    const uniqueUsers = [...new Set(b.userIds.map((id) => id.toLowerCase()))].sort((a, c) => a.localeCompare(c));
    const at = now();
    return db.tx(async (q) => {
      const { rows: [c] } = await q.query<any>(`SELECT * FROM cohorts WHERE code = $1 FOR UPDATE`, [code]);
      if (!c) throw notFound('cohort');
      const startsAt = b.benefitStartsAt ? new Date(b.benefitStartsAt) : new Date(c.starts_at);
      const endsAt = b.benefitEndsAt ? new Date(b.benefitEndsAt) : new Date(c.ends_at);
      if (endsAt <= startsAt) throw new AppError(400, 'invalid_window', 'benefitEndsAt must be after benefitStartsAt');

      for (const uid of uniqueUsers) {
        await q.query(
          `INSERT INTO cohort_memberships
             (cohort_code, user_id, status, source, benefit_starts_at, benefit_ends_at, custom_features, assigned_by, notes, updated_at)
           VALUES ($1,$2,'active','staff_assigned',$3,$4,$5,$6,$7,$8)
           ON CONFLICT (cohort_code, user_id) DO UPDATE SET
             status = 'active',
             source = 'staff_assigned',
             benefit_starts_at = EXCLUDED.benefit_starts_at,
             benefit_ends_at = EXCLUDED.benefit_ends_at,
             custom_features = EXCLUDED.custom_features,
             assigned_by = EXCLUDED.assigned_by,
             notes = coalesce(EXCLUDED.notes, cohort_memberships.notes),
             updated_at = EXCLUDED.updated_at`,
          [code, uid, startsAt, endsAt, b.customFeatures ?? null, me.userId, b.notes ?? null, at],
        );
        await emit(q, BattleTopics.entitlementChanged, uid, await entitlements(q, uid));
      }
      await audit(q, 'billing', me.userId, 'cohort.members_assign', 'cohort', null, {
        after: { cohortCode: code, count: uniqueUsers.length, customFeatures: b.customFeatures ?? null },
      });
      return { assigned: uniqueUsers.length, cohortCode: code };
    });
  });

  app.post('/api/v2/management/billing/cohorts/:code/members/:userId/revoke', async (req) => {
    const me = requirePermission(req, ['billing', 'learners'], 'finance', 'admin', 'super_admin');
    const code = CodeSlug.parse((req.params as any).code);
    const { userId } = z.object({ userId: z.string().uuid() }).parse(req.params);
    return db.tx(async (q) => {
      const { rows } = await q.query(
        `UPDATE cohort_memberships SET status = 'revoked', updated_at = $3
          WHERE cohort_code = $1 AND user_id = $2 AND status = 'active' RETURNING id`,
        [code, userId, now()],
      );
      if (!rows.length) throw notFound('active cohort membership');
      const ent = await entitlements(q, userId);
      await emit(q, BattleTopics.entitlementChanged, userId, ent);
      await audit(q, 'billing', me.userId, 'cohort.member_revoke', 'cohort', userId, { after: { cohortCode: code } });
      return { revoked: true, entitlements: ent };
    });
  });

  /** The closest unmatched wallet SMS for a payment under review (typo'd TrxID, sent from another number, ...). */
  app.get('/api/v2/management/billing/payments/:id/sms-candidates', async (req) => {
    staff(req, 'finance', 'admin'); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { rows: [p] } = await db.query<any>(`SELECT wallet, provider_txn_id, amount_paisa, created_at FROM payments WHERE id = $1`, [id]);
    if (!p) throw notFound('payment');
    if (!p.wallet) return { candidates: [] };
    const { rows } = await db.query<any>(`SELECT id, wallet, trx_id, amount_paisa, sender_number, balance_chain_ok, received_at FROM sms_inbox
      WHERE matched_payment_id IS NULL AND wallet = $1 AND received_at BETWEEN $2::timestamptz - interval '3 days' AND $2::timestamptz + interval '3 days'
      ORDER BY received_at DESC LIMIT 200`, [p.wallet, p.created_at]);
    const want = String(p.provider_txn_id ?? '').toUpperCase();
    const candidates = rows.map((s) => {
      const distance = editDistance(want, String(s.trx_id).toUpperCase()); const amountOk = Number(s.amount_paisa) >= Number(p.amount_paisa);
      const score = (distance === 0 ? 60 : distance === 1 ? 45 : distance === 2 ? 25 : 0) + (amountOk ? 25 : 0) + (s.balance_chain_ok === false ? -30 : 15);
      return { ...s, trxDistance: distance, amountOk, score };
    }).filter((c) => c.score >= 40).sort((a, b) => b.score - a.score).slice(0, 5);
    return { candidates };
  });

  /** Finance confirms a near-match: the SMS funds the payment and the payment settles. */
  app.post('/api/v2/management/billing/payments/:id/link-sms', async (req) => {
    const actor = staff(req, 'finance'); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { smsId, note } = z.object({ smsId: z.string().uuid(), note: z.string().max(300).optional() }).parse(req.body);
    return db.tx(async (q) => {
      await q.query(`SELECT set_config('billing.actor_id', $1, true)`, [actor.userId]);
      const { rows: [s] } = await q.query<any>(`SELECT id, trx_id, amount_paisa, wallet, sender_number, matched_payment_id FROM sms_inbox WHERE id = $1 FOR UPDATE`, [smsId]);
      if (!s) throw notFound('sms');
      if (s.matched_payment_id) throw conflict('sms_already_linked', 'that SMS already funds another payment');
      const { rows: [p] } = await q.query<any>(`SELECT status, amount_paisa, wallet, payer_phone FROM payments WHERE id = $1 FOR UPDATE`, [id]);
      if (!p || p.status !== 'under_review') throw conflict('not_under_review', 'payment is not awaiting review');
      if (p.wallet !== s.wallet) throw conflict('wallet_mismatch', 'the SMS is for a different wallet');
      if (Number(s.amount_paisa) < Number(p.amount_paisa)) throw conflict('amount_short', 'the SMS amount is less than the payment');
      const two = await secondPerson(q, actor.userId, id, 'link_sms', s.id, note ?? null);   // stored id, whatever case was sent
      if ('decisionId' in two) return awaiting(two, 'link_sms');
      await settle(q, id, s.trx_id, Number(p.amount_paisa), actor.userId);
      await q.query(`UPDATE sms_inbox SET matched_payment_id = $2, matched_at = $3 WHERE id = $1`, [smsId, id, now()]);
      await q.query(`UPDATE payments SET review_reason = 'sms_linked_by_staff' WHERE id = $1`, [id]);
      await audit(q, 'billing', actor.userId, 'payment.link_sms', 'payment', id,
        { after: { smsId, trxId: s.trx_id, proposedBy: two.proposedBy, senderMatches: !!p.payer_phone && s.sender_number === p.payer_phone } });
      return { status: 'succeeded' };
    });
  });

  /** Every payment, newest first, with filters, plus the headline totals for the billing screen. */
  app.get('/api/v2/management/billing/payments', async (req) => {
    staff(req, 'finance', 'admin', 'super_admin');
    const f = z.object({ status: z.enum(['pending', 'succeeded', 'failed', 'refunded', 'under_review']).optional(),
      provider: z.enum(['bkash', 'nagad', 'sslcommerz', 'manual']).optional(), userId: z.string().uuid().optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50), offset: z.coerce.number().int().min(0).max(100_000).default(0) }).parse(req.query);
    const where = `($1::text IS NULL OR status = $1) AND ($2::text IS NULL OR provider = $2) AND ($3::uuid IS NULL OR user_id = $3)`;
    const args = [f.status ?? null, f.provider ?? null, f.userId ?? null];
    const { rows: [{ total }] } = await db.query<any>(`SELECT count(*)::int total FROM payments WHERE ${where}`, args);
    const { rows } = await db.query(`SELECT id, user_id, plan_code, provider, wallet, provider_txn_id, amount_paisa, list_price_paisa, discount_paisa,
        coupon_code, match_offset_paisa, payer_phone, status, review_reason, verified_by, created_at, expires_at, settled_at FROM payments WHERE ${where}
      ORDER BY created_at DESC, id LIMIT $4 OFFSET $5`, [...args, f.limit, f.offset]);
    const { rows: [sum] } = await db.query<any>(`SELECT
        coalesce(sum(amount_paisa) FILTER (WHERE status = 'succeeded' AND settled_at > $1::timestamptz - interval '30 days'), 0)::bigint revenue_30d_paisa,
        count(*) FILTER (WHERE status = 'succeeded' AND settled_at > $1::timestamptz - interval '30 days')::int succeeded_30d,
        count(*) FILTER (WHERE status = 'under_review')::int under_review, count(*) FILTER (WHERE status = 'pending')::int pending
      FROM payments`, [now()]);
    return { payments: rows, total, summary: { ...sum, revenue_30d_paisa: Number(sum.revenue_30d_paisa) } };
  });

  app.get('/api/v2/management/billing/review', async (req) => {
    staff(req, 'finance', 'admin');
    const { rows } = await db.query(`SELECT p.id, p.user_id, p.plan_code, p.provider, p.wallet, p.provider_txn_id, p.amount_paisa, p.payer_phone, p.review_reason, p.created_at,
        p.expires_at, s.amount_paisa sms_amount_paisa, s.balance_chain_ok sms_chain_ok, s.sender_number sms_sender, s.received_at sms_received_at,
        (s.id IS NOT NULL AND s.sender_number IS NOT DISTINCT FROM p.payer_phone AND p.payer_phone IS NOT NULL) sms_sender_matches,
        d.id decision_id, d.action decision_action, d.sms_id decision_sms_id, d.note decision_note, d.proposed_by decision_proposed_by, d.proposed_at decision_proposed_at
      FROM payments p LEFT JOIN sms_inbox s ON s.wallet = p.wallet AND s.trx_id = upper(p.provider_txn_id) AND s.matched_payment_id IS NULL
        LEFT JOIN finance_decisions d ON d.payment_id = p.id AND d.status = 'proposed'
      WHERE p.status = 'under_review' ORDER BY p.created_at LIMIT 100`);
    return { payments: rows };
  });
  /** Withdraw the open proposal on a payment (any finance person: the proposer changing their mind, or the second
   *  person disagreeing). The payment stays in review. */
  app.post('/api/v2/management/billing/payments/:id/decision/withdraw', async (req) => {
    const actor = staff(req, 'finance'); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    return db.tx(async (q) => {
      const { rows } = await q.query<any>(`UPDATE finance_decisions SET status = 'withdrawn', closed_by = $2, closed_at = $3
        WHERE payment_id = $1 AND status = 'proposed' RETURNING id, action`, [id, actor.userId, now()]);
      if (!rows.length) throw notFound('open decision');
      await audit(q, 'billing', actor.userId, `payment.${rows[0].action}_withdrawn`, 'payment', id, { after: { decisionId: rows[0].id } });
      return { withdrawn: true };
    });
  });
  app.post('/api/v2/management/billing/payments/:id/verify', async (req) => {
    const actor = staff(req, 'finance'); const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { approve, note } = z.object({ approve: z.boolean(), note: z.string().max(300).optional() }).parse(req.body);
    return db.tx(async (q) => {
      // the history trigger records who made the change (payment_events.actor_id)
      await q.query(`SELECT set_config('billing.actor_id', $1, true)`, [actor.userId]);
      // Manual payments are approved only against the receiving wallet's own SMS for this TrxID; the learner's word alone
      // is never enough. Lock that SMS before the payment, the same order as link-sms and the SMS auto-match, so two
      // finance actions on one payment wait for each other instead of deadlocking.
      const { rows: [peek] } = await q.query<any>(`SELECT provider, wallet, provider_txn_id FROM payments WHERE id = $1`, [id]);
      const { rows: [s] } = approve && peek?.provider === 'manual'
        ? await q.query<any>(`SELECT id, amount_paisa, sender_number FROM sms_inbox
            WHERE wallet = $1 AND trx_id = upper($2) AND matched_payment_id IS NULL FOR UPDATE`, [peek.wallet, peek.provider_txn_id ?? ''])
        : { rows: [] as any[] };
      const { rows: [p] } = await q.query<any>(`SELECT status, provider, wallet, provider_txn_id, amount_paisa, payer_phone FROM payments WHERE id = $1 FOR UPDATE`, [id]);
      if (!p || p.status !== 'under_review') throw conflict('not_under_review', 'payment is not awaiting review');
      if (!approve) {
        if (p.provider === 'manual') {
          const two = await secondPerson(q, actor.userId, id, 'reject', null, note ?? null);
          if ('decisionId' in two) return awaiting(two, 'reject');
          await audit(q, 'billing', actor.userId, 'payment.reject', 'payment', id, { after: { proposedBy: two.proposedBy } });
        }
        await q.query(`UPDATE payments SET status = 'failed', verified_by = $2 WHERE id = $1`, [id, actor.userId]); return { status: 'failed' };
      }
      if (p.provider !== 'manual') {
        await settle(q, id, p.provider_txn_id, Number(p.amount_paisa), actor.userId);
        return { status: 'succeeded' };
      }
      // Re-checked under the payment lock: the SMS found above must still be for this payment's wallet and TrxID.
      if (p.wallet !== peek.wallet || p.provider_txn_id !== peek.provider_txn_id) throw conflict('payment_changed', 'the payment changed; try again');
      // Without the SMS the payment stays in review (a TrxID typo goes through link-sms instead).
      if (!s) throw conflict('sms_required', 'no SMS from the receiving wallet shows this TrxID yet; the payment stays in review');
      if (Number(s.amount_paisa) < Number(p.amount_paisa)) throw conflict('amount_short', 'the SMS amount is less than the payment');
      const two = await secondPerson(q, actor.userId, id, 'approve', null, note ?? null);
      if ('decisionId' in two) return awaiting(two, 'approve');
      await settle(q, id, p.provider_txn_id, Number(p.amount_paisa), actor.userId);
      await q.query(`UPDATE sms_inbox SET matched_payment_id = $2, matched_at = $3 WHERE id = $1`, [s.id, id, now()]);
      await q.query(`UPDATE payments SET review_reason = 'sms_verified_by_staff' WHERE id = $1`, [id]);
      await audit(q, 'billing', actor.userId, 'payment.verify_sms', 'payment', id,
        { after: { smsId: s.id, proposedBy: two.proposedBy, senderMatches: !!p.payer_phone && s.sender_number === p.payer_phone } });
      return { status: 'succeeded' };
    });
  });

  // Signed provider webhooks. Raw body is needed for the HMAC, so this route parses JSON itself.
  void app.register(async (s) => {
    s.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => done(null, body));
    s.post('/api/v2/billing/webhooks/:provider', async (req, reply) => {
      const provider = Provider.parse((req.params as any).provider);
      const secret = deps.webhookSecrets[provider]; if (!secret) throw new AppError(404, 'not_found', 'unknown provider');
      const raw = String(req.body ?? ''); const sig = String(req.headers['x-prep404-signature'] ?? '');
      const expected = createHmac('sha256', secret).update(raw).digest('hex');
      const ok = sig.length === expected.length && timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
      if (!ok) throw new AppError(401, 'bad_signature', 'signature mismatch');
      const body = WebhookBody.parse(JSON.parse(raw));
      const result = await db.tx(async (q) => {
        const { rows } = await q.query(`INSERT INTO webhook_events (provider, provider_event_id, signature_ok, payload) VALUES ($1, $2, true, $3)
          ON CONFLICT DO NOTHING RETURNING provider_event_id`, [provider, body.eventId, raw]);
        if (!rows.length) return 'duplicate';
        const { rows: [p] } = await q.query<any>(`SELECT provider FROM payments WHERE id = $1`, [body.paymentId]);
        if (!p || p.provider !== provider) return 'unknown_payment';
        if (body.status === 'failed') await q.query(`UPDATE payments SET status = 'failed' WHERE id = $1 AND status = 'pending'`, [body.paymentId]);
        else await settle(q, body.paymentId, body.providerTxnId, body.amountPaisa, null);
        await q.query(`UPDATE webhook_events SET processed_at = now() WHERE provider = $1 AND provider_event_id = $2`, [provider, body.eventId]);
        return 'processed';
      });
      return reply.status(200).send({ result });
    });
  });

  async function onEvent(e: EventEnvelope) {
    await consumeOnce(db, e, async (env, q) => {
      if (env.topic === CONFIG_TOPIC) return cfg.apply(q, env.payload);
      if (env.topic !== Topics.userDeleted) return;
      // payment records are kept for accounting; subscriptions end now
      const { userId } = UserDeleted.parse(env.payload);
      await q.query(`UPDATE subscriptions SET cancelled_at = now() WHERE user_id = $1 AND cancelled_at IS NULL`, [userId]);
    });
  }
  deps.bus.subscribe('billing', [Topics.userDeleted, CONFIG_TOPIC], onEvent);
  return { app, onEvent };
}

/** The tag /sms/recent sends instead of a TrxID; the Receiver app computes the same. */
export function trxTag(salt: string, wallet: string, trxId: string): string {
  return createHash('sha256').update(`${salt}\n${wallet}\n${trxId.toUpperCase()}`).digest('hex').slice(0, 8);
}

/** Levenshtein distance, for TrxIDs (short strings). */
function editDistance(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]!; d[0] = i;
    for (let j = 1; j <= b.length; j++) { const t = d[j]!; d[j] = Math.min(d[j]! + 1, d[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = t; }
  }
  return d[b.length]!;
}
