// billing service: plans, checkout, signed webhooks, manual payment review, subscriptions, entitlements.
import { z } from 'zod';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { emit, audit, consumeOnce, type Bus, type EventEnvelope } from '../../../packages/platform/src/events.ts';
import { buildApp, user, staff, notFound, conflict, AppError, type Verifier } from '../../../packages/platform/src/http.ts';
import { Topics, UserDeleted, BattleTopics, EntitlementChanged } from '../../../packages/platform/src/contracts.ts';
import { settingsStore, CONFIG_TOPIC } from '../../../packages/platform/src/settings.ts';
import { sslInit, sslValidate, judge, parsePaymentSms, balanceChainOk, hashDeviceToken, newDeviceToken, type SslcommerzConfig } from './gateways.ts';

const Provider = z.enum(['bkash', 'nagad', 'sslcommerz']);
/** Normalised webhook body. Each provider adapter (outside this service) maps its native payload to this shape and signs it. */
const WebhookBody = z.object({
  eventId: z.string().min(1).max(200), paymentId: z.string().uuid(), providerTxnId: z.string().min(1).max(200),
  status: z.enum(['succeeded', 'failed']), amountPaisa: z.number().int().positive(),
});

export function createBilling(deps: { db: Db; bus: Bus; verify: Verifier; webhookSecrets: Partial<Record<z.infer<typeof Provider>, string>>; now?: () => Date;
  sslcommerz?: SslcommerzConfig | null; publicApiBase?: string; payResultUrl?: string }) {
  const { db } = deps; const now = deps.now ?? (() => new Date()); const app = buildApp('billing', deps.verify);
  const cfg = settingsStore(db);

  async function entitlements(q: Queryable, userId: string) {
    const { rows: [rev] } = await q.query<any>(`INSERT INTO entitlement_revisions (user_id, revision) VALUES ($1, 1)
      ON CONFLICT (user_id) DO UPDATE SET revision = entitlement_revisions.revision + 1 RETURNING revision`, [userId]);
    const { rows } = await q.query<any>(`SELECT p.features, s.ends_at FROM subscriptions s JOIN plans p ON p.code = s.plan_code
      WHERE s.user_id = $1 AND s.cancelled_at IS NULL AND s.ends_at > $2`, [userId, now()]);
    const features = [...new Set(rows.flatMap((r) => r.features as string[]))].sort((a, b) => a.localeCompare(b));
    const validUntil = rows.reduce((m, r) => (new Date(r.ends_at) > m ? new Date(r.ends_at) : m), now());
    // each feature ends with the latest subscription that includes it, not with the latest subscription overall
    const coverage: Record<string, string> = {};
    for (const r of rows) for (const f of r.features as string[]) {
      const end = new Date(r.ends_at).toISOString(); if (!coverage[f] || coverage[f] < end) coverage[f] = end; }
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
    await q.query(`UPDATE payments SET status = 'succeeded', provider_txn_id = $2, settled_at = $3, verified_by = $4 WHERE id = $1`, [paymentId, providerTxnId, now(), verifiedBy]);
    // stack on top of any running subscription so renewing early never loses days
    const { rows: [cur] } = await q.query<any>(`SELECT max(ends_at) e FROM subscriptions WHERE user_id = $1 AND cancelled_at IS NULL AND ends_at > $2`, [p.user_id, now()]);
    const start = cur?.e ? new Date(cur.e) : now();
    await q.query(`INSERT INTO subscriptions (user_id, plan_code, payment_id, starts_at, ends_at) VALUES ($1, $2, $3, $4, $5)`,
      [p.user_id, p.plan_code, paymentId, start, new Date(start.getTime() + p.period_days * 86_400_000)]);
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
      return (await q.query(`UPDATE coupons SET is_active = false WHERE code = $1 AND is_active RETURNING code`, [code])).rows.length;
    });
    if (!ok) throw notFound('active coupon');
    return { ok: true };
  });

  app.get('/api/v2/billing/plans', async (_req, reply) => {
    reply.header('cache-control', 'public, max-age=60');
    const { rows } = await db.query(`SELECT code, name, price_paisa, period_days, features FROM plans WHERE is_active ORDER BY price_paisa`);
    // the pay site needs where to send manual payments, and whether online (SSLCommerz) checkout is on
    return { plans: rows, manualAccounts: await cfg.get('billing.manual_accounts'), onlineAvailable: !!deps.sslcommerz };
  });

  app.get('/api/v2/billing/me', async (req) => {
    const me = user(req);
    const ent = await entitlements(db, me.userId);
    const { rows } = await db.query(`SELECT id, plan_code, provider, amount_paisa, list_price_paisa, discount_paisa, coupon_code, status, created_at
      FROM payments WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20`, [me.userId]);
    return { entitlements: ent, payments: rows };
  });

  app.post('/api/v2/billing/checkout', async (req, reply) => {
    const me = user(req);
    if (me.isGuest) throw new AppError(403, 'guest_must_upgrade', 'create an account before buying a plan');
    const b = z.object({ planCode: z.string(), provider: z.enum(['bkash', 'nagad', 'sslcommerz', 'manual']),
      wallet: z.enum(['bkash', 'nagad']).optional(), phone: z.string().regex(/^01[3-9]\d{8}$/).optional(),
      name: z.string().max(60).optional(), email: z.string().email().optional(), couponCode: CouponCode.optional() }).parse(req.body);
    if (b.provider === 'manual' && !b.wallet) throw new AppError(400, 'wallet_required', 'say which wallet you will send from (bkash or nagad)');
    if (b.provider === 'sslcommerz' && !deps.sslcommerz) throw new AppError(503, 'gateway_unavailable', 'online payment is not available right now');
    const { rows: [plan] } = await db.query<any>(`SELECT code, name, price_paisa FROM plans WHERE code = $1 AND is_active`, [b.planCode]);
    if (!plan) throw notFound('plan');
    if (Number(plan.price_paisa) === 0) throw new AppError(400, 'free_plan', 'free plan needs no checkout');
    const [abandonMin, minPayable] = await Promise.all([cfg.get('billing.checkout_abandon_min'), cfg.get('billing.min_payable_paisa')]);
    const p = await db.tx(async (q) => {
      // abandoned hosted checkouts (no IPN within billing.checkout_abandon_min) are closed so they never pile up
      await q.query(`UPDATE payments SET status = 'failed', review_reason = 'abandoned' WHERE user_id = $1 AND provider = 'sslcommerz'
        AND status = 'pending' AND created_at < $2`, [me.userId, new Date(now().getTime() - abandonMin * 60_000)]);
      // stamped with the service clock, the same one the 30-minute abandon rule above compares against
      // the coupon row lock orders checkouts with the same code, so its caps hold under concurrency
      const cp = b.couponCode ? await quoteCoupon(q, me.userId, b.couponCode, plan, true, minPayable) : null;
      const { rows: [row] } = await q.query<any>(`INSERT INTO payments (user_id, plan_code, provider, amount_paisa, list_price_paisa, coupon_code, discount_paisa, wallet, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id, amount_paisa, list_price_paisa, discount_paisa, coupon_code`,
        [me.userId, b.planCode, b.provider, cp ? cp.amountPaisa : plan.price_paisa, plan.price_paisa, cp?.code ?? null, cp?.discountPaisa ?? 0,
          b.provider === 'manual' ? b.wallet : null, now()]);
      return row;
    });
    const out: Record<string, unknown> = { paymentId: p.id, amountPaisa: Number(p.amount_paisa), listPricePaisa: Number(p.list_price_paisa),
      discountPaisa: Number(p.discount_paisa), couponCode: p.coupon_code, provider: b.provider };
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

  /** Settle a manual payment from an SMS. Only unmatched SMS with an unbroken balance chain, same wallet, same TrxID and
   *  at least the price. Returns the payment id or null. Caller holds a transaction. */
  async function matchSms(q: Queryable, smsId: string): Promise<string | null> {
    const { rows: [s] } = await q.query<any>(`SELECT * FROM sms_inbox WHERE id = $1 FOR UPDATE`, [smsId]);
    if (!s || s.matched_payment_id || s.balance_chain_ok === false) return null;
    const { rows: [p] } = await q.query<any>(`SELECT id, amount_paisa FROM payments WHERE provider = 'manual' AND wallet = $1
      AND upper(provider_txn_id) = $2 AND status = 'under_review' AND amount_paisa <= $3 ORDER BY created_at LIMIT 1 FOR UPDATE`,
      [s.wallet, s.trx_id, s.amount_paisa]);
    if (!p) return null;
    if (!(await settle(q, p.id, s.trx_id, Number(p.amount_paisa), null))) return null;
    await q.query(`UPDATE sms_inbox SET matched_payment_id = $2, matched_at = $3 WHERE id = $1`, [smsId, p.id, now()]);
    await q.query(`UPDATE payments SET review_reason = 'sms_auto_match' WHERE id = $1`, [p.id]);
    return p.id;
  }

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
      const { rows: cut } = await q.query(`UPDATE subscriptions SET cancelled_at = $2 WHERE user_id = $1 AND cancelled_at IS NULL AND ends_at > $2 RETURNING id`, [me.userId, now()]);
      if (!cut.length) throw notFound('active subscription');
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
      const to = new URL(deps.payResultUrl ?? 'https://pay.prep404.com/result');
      if (b.tran_id && /^[0-9a-f-]{36}$/i.test(b.tran_id)) to.searchParams.set('paymentId', b.tran_id);
      to.searchParams.set('status', status);
      return reply.redirect(to.toString(), 303);
    });
  });

  // ---------- SMS forwarder (wallet phone) ----------
  app.post('/api/v2/billing/sms/ingest', async (req) => {
    const token = String(req.headers['x-device-token'] ?? '');
    if (token.length < 20) throw new AppError(401, 'unauthenticated', 'device token required');
    const b = z.object({ sender: z.string().min(1).max(40), body: z.string().min(1).max(1000),
      receivedAt: z.string().datetime({ offset: true }).optional(), batteryPct: z.number().int().min(0).max(100).optional() }).parse(req.body);
    const { rows: [dev] } = await db.query<any>(`UPDATE sms_devices SET last_seen_at = $2, battery_pct = coalesce($3, battery_pct)
      WHERE token_hash = $1 AND is_active RETURNING id, wallet`, [hashDeviceToken(token), now(), b.batteryPct ?? null]);
    if (!dev) throw new AppError(401, 'unauthenticated', 'unknown or disabled device');
    const sms = parsePaymentSms(b.sender, b.body);
    if (!sms) return { accepted: false, reason: 'not_a_payment_sms' };
    if (sms.wallet !== dev.wallet) return { accepted: false, reason: 'wrong_wallet_for_device' };
    return db.tx(async (q) => {
      await q.query(`SELECT 1 FROM sms_devices WHERE id = $1 FOR UPDATE`, [dev.id]);          // keep the balance chain in order
      const { rows: [prev] } = await q.query<any>(`SELECT balance_paisa FROM sms_inbox WHERE device_id = $1 AND wallet = $2 AND balance_paisa IS NOT NULL
        ORDER BY seq DESC LIMIT 1`, [dev.id, sms.wallet]);
      const chain = balanceChainOk(prev ? Number(prev.balance_paisa) : null, sms.amountPaisa, sms.balancePaisa);
      const { rows: [ins] } = await q.query<any>(`INSERT INTO sms_inbox (device_id, wallet, sender_number, amount_paisa, trx_id, balance_paisa, balance_chain_ok, received_at, raw_text)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (wallet, trx_id) DO NOTHING RETURNING id`,
        [dev.id, sms.wallet, sms.senderNumber, sms.amountPaisa, sms.trxId, sms.balancePaisa, chain, b.receivedAt ?? now(), b.body]);
      if (!ins) return { accepted: true, duplicate: true };
      return { accepted: true, trxId: sms.trxId, balanceChainOk: chain, matchedPaymentId: await matchSms(q, ins.id) };
    });
  });

  app.get('/api/v2/management/billing/sms-devices', async (req) => {
    staff(req, 'finance', 'admin');
    const { rows } = await db.query(`SELECT d.id, d.label, d.wallet, d.wallet_number, d.is_active, d.last_seen_at, d.battery_pct,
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
  app.get('/api/v2/management/billing/sms-inbox', async (req) => {
    staff(req, 'finance', 'admin');
    const f = z.object({ unmatched: z.coerce.boolean().default(true) }).parse(req.query);
    const { rows } = await db.query(`SELECT id, device_id, wallet, sender_number, amount_paisa, trx_id, balance_chain_ok, received_at, matched_payment_id
      FROM sms_inbox WHERE NOT $1 OR matched_payment_id IS NULL ORDER BY received_at DESC LIMIT 200`, [f.unmatched]);
    return { items: rows };
  });

  /** All plans, inactive ones too, with how many paid for each in the last 30 days. */
  app.get('/api/v2/management/billing/plans', async (req) => {
    staff(req, 'finance', 'admin');
    const { rows } = await db.query(`SELECT pl.*, (SELECT count(*)::int FROM payments p WHERE p.plan_code = pl.code AND p.status = 'succeeded'
        AND p.settled_at > $1::timestamptz - interval '30 days') sold_30d FROM plans pl ORDER BY pl.is_active DESC, pl.price_paisa`, [now()]);
    return { plans: rows };
  });

  /** Create or change a plan. Payments keep the price they were made at (list_price_paisa), so a price change only
   *  affects new checkouts. A plan is switched off, never deleted: old payments point at it. */
  app.put('/api/v2/management/billing/plans/:code', async (req) => {
    const me = staff(req, 'finance', 'admin'); const code = z.string().regex(/^[a-z0-9_]{2,40}$/).parse((req.params as any).code);
    const b = z.object({ name: z.string().trim().min(2).max(80), pricePaisa: z.number().int().min(0).max(100_000_000),
      periodDays: z.number().int().min(1).max(1000), features: z.array(z.string().regex(/^[a-z0-9_]{2,40}$/)).max(20),
      isActive: z.boolean().default(true) }).parse(req.body);
    return db.tx(async (q) => {
      const { rows: [before] } = await q.query<any>(`SELECT * FROM plans WHERE code = $1 FOR UPDATE`, [code]);
      if (before && Number(before.period_days) !== b.periodDays) {
        const { rows: [open] } = await q.query(`SELECT 1 FROM payments WHERE plan_code = $1 AND status IN ('pending', 'under_review') LIMIT 1`, [code]);
        if (open) throw conflict('open_payments', 'cannot change period_days while payments for this plan are still pending or under review');
      }
      await q.query(`INSERT INTO plans (code, name, price_paisa, period_days, features, is_active) VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT (code) DO UPDATE SET name = EXCLUDED.name, price_paisa = EXCLUDED.price_paisa, period_days = EXCLUDED.period_days,
          features = EXCLUDED.features, is_active = EXCLUDED.is_active`, [code, b.name, b.pricePaisa, b.periodDays, b.features, b.isActive]);
      if (before) {
        const prevFeat = [...((before.features as string[]) ?? [])].sort((a, b) => a.localeCompare(b)).join(',');
        const nextFeat = [...b.features].sort((a, b) => a.localeCompare(b)).join(',');
        if (prevFeat !== nextFeat) {
          const { rows: subs } = await q.query<{ user_id: string }>(`SELECT DISTINCT user_id FROM subscriptions WHERE plan_code = $1 AND cancelled_at IS NULL AND ends_at > $2 ORDER BY user_id`, [code, now()]);
          for (const s of subs) await emit(q, BattleTopics.entitlementChanged, s.user_id, await entitlements(q, s.user_id));
        }
      }
      await audit(q, 'billing', me.userId, before ? 'plan.update' : 'plan.create', 'plan', null, { before: before ?? null, after: { code, ...b } });
      return { code };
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
    const { smsId } = z.object({ smsId: z.string().uuid(), note: z.string().max(300).optional() }).parse(req.body);
    return db.tx(async (q) => {
      await q.query(`SELECT set_config('billing.actor_id', $1, true)`, [actor.userId]);
      const { rows: [s] } = await q.query<any>(`SELECT id, trx_id, amount_paisa, wallet, matched_payment_id FROM sms_inbox WHERE id = $1 FOR UPDATE`, [smsId]);
      if (!s) throw notFound('sms');
      if (s.matched_payment_id) throw conflict('sms_already_linked', 'that SMS already funds another payment');
      const { rows: [p] } = await q.query<any>(`SELECT status, amount_paisa, wallet FROM payments WHERE id = $1 FOR UPDATE`, [id]);
      if (!p || p.status !== 'under_review') throw conflict('not_under_review', 'payment is not awaiting review');
      if (p.wallet !== s.wallet) throw conflict('wallet_mismatch', 'the SMS is for a different wallet');
      if (Number(s.amount_paisa) < Number(p.amount_paisa)) throw conflict('amount_short', 'the SMS amount is less than the payment');
      await settle(q, id, s.trx_id, Number(p.amount_paisa), actor.userId);
      await q.query(`UPDATE sms_inbox SET matched_payment_id = $2, matched_at = $3 WHERE id = $1`, [smsId, id, now()]);
      await q.query(`UPDATE payments SET review_reason = 'sms_linked_by_staff' WHERE id = $1`, [id]);
      await audit(q, 'billing', actor.userId, 'payment.link_sms', 'payment', id, { after: { smsId, trxId: s.trx_id } });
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
        coupon_code, status, review_reason, verified_by, created_at, settled_at FROM payments WHERE ${where}
      ORDER BY created_at DESC, id LIMIT $4 OFFSET $5`, [...args, f.limit, f.offset]);
    const { rows: [sum] } = await db.query<any>(`SELECT
        coalesce(sum(amount_paisa) FILTER (WHERE status = 'succeeded' AND settled_at > $1::timestamptz - interval '30 days'), 0)::bigint revenue_30d_paisa,
        count(*) FILTER (WHERE status = 'succeeded' AND settled_at > $1::timestamptz - interval '30 days')::int succeeded_30d,
        count(*) FILTER (WHERE status = 'under_review')::int under_review, count(*) FILTER (WHERE status = 'pending')::int pending
      FROM payments`, [now()]);
    return { payments: rows, total, summary: { ...sum, revenue_30d_paisa: Number(sum.revenue_30d_paisa) } };
  });

  app.get('/api/v2/management/billing/review', async (req) => {
    staff(req, 'finance');
    const { rows } = await db.query(`SELECT p.id, p.user_id, p.plan_code, p.provider, p.wallet, p.provider_txn_id, p.amount_paisa, p.review_reason, p.created_at,
        s.amount_paisa sms_amount_paisa, s.balance_chain_ok sms_chain_ok, s.sender_number sms_sender
      FROM payments p LEFT JOIN sms_inbox s ON s.wallet = p.wallet AND s.trx_id = upper(p.provider_txn_id) AND s.matched_payment_id IS NULL
      WHERE p.status = 'under_review' ORDER BY p.created_at LIMIT 100`);
    return { payments: rows };
  });
  app.post('/api/v2/management/billing/payments/:id/verify', async (req) => {
    const actor = staff(req, 'finance'); const { id } = req.params as { id: string };
    const { approve } = z.object({ approve: z.boolean() }).parse(req.body);
    return db.tx(async (q) => {
      // the history trigger records who made the change (payment_events.actor_id)
      await q.query(`SELECT set_config('billing.actor_id', $1, true)`, [actor.userId]);
      const { rows: [p] } = await q.query<any>(`SELECT status, provider_txn_id, amount_paisa FROM payments WHERE id = $1 FOR UPDATE`, [id]);
      if (!p || p.status !== 'under_review') throw conflict('not_under_review', 'payment is not awaiting review');
      if (!approve) { await q.query(`UPDATE payments SET status = 'failed', verified_by = $2 WHERE id = $1`, [id, actor.userId]); return { status: 'failed' }; }
      await settle(q, id, p.provider_txn_id, Number(p.amount_paisa), actor.userId);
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

/** Levenshtein distance, for TrxIDs (short strings). */
function editDistance(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]!; d[0] = i;
    for (let j = 1; j <= b.length; j++) { const t = d[j]!; d[j] = Math.min(d[j]! + 1, d[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = t; }
  }
  return d[b.length]!;
}
