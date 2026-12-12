// billing service: plans, checkout, signed webhooks, manual payment review, subscriptions, entitlements.
import { z } from 'zod';
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Db, Queryable } from '../../../packages/platform/src/db.ts';
import { emit, consumeOnce, type Bus, type EventEnvelope } from '../../../packages/platform/src/events.ts';
import { buildApp, user, staff, notFound, conflict, AppError, type Verifier } from '../../../packages/platform/src/http.ts';
import { Topics, UserDeleted, BattleTopics, EntitlementChanged } from '../../../packages/platform/src/contracts.ts';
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

  async function entitlements(q: Queryable, userId: string) {
    const { rows } = await q.query<any>(`SELECT p.features, s.ends_at FROM subscriptions s JOIN plans p ON p.code = s.plan_code
      WHERE s.user_id = $1 AND s.cancelled_at IS NULL AND s.ends_at > $2`, [userId, now()]);
    const features = [...new Set(rows.flatMap((r) => r.features as string[]))].sort((a, b) => a.localeCompare(b));
    const validUntil = rows.reduce((m, r) => (new Date(r.ends_at) > m ? new Date(r.ends_at) : m), now());
    // each feature ends with the latest subscription that includes it, not with the latest subscription overall
    const coverage: Record<string, string> = {};
    for (const r of rows) for (const f of r.features as string[]) {
      const end = new Date(r.ends_at).toISOString(); if (!coverage[f] || coverage[f] < end) coverage[f] = end; }
    const { rows: [rev] } = await q.query<any>(`INSERT INTO entitlement_revisions (user_id, revision) VALUES ($1, 1)
      ON CONFLICT (user_id) DO UPDATE SET revision = entitlement_revisions.revision + 1 RETURNING revision`, [userId]);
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

  app.get('/api/v2/billing/plans', async (_req, reply) => {
    reply.header('cache-control', 'public, max-age=60');
    const { rows } = await db.query(`SELECT code, name, price_paisa, period_days, features FROM plans WHERE is_active ORDER BY price_paisa`);
    return { plans: rows };
  });

  app.get('/api/v2/billing/me', async (req) => {
    const me = user(req);
    const ent = await entitlements(db, me.userId);
    const { rows } = await db.query(`SELECT id, plan_code, provider, amount_paisa, status, created_at FROM payments WHERE user_id = $1 ORDER BY created_at DESC LIMIT 20`, [me.userId]);
    return { entitlements: ent, payments: rows };
  });

  app.post('/api/v2/billing/checkout', async (req, reply) => {
    const me = user(req);
    if (me.isGuest) throw new AppError(403, 'guest_must_upgrade', 'create an account before buying a plan');
    const b = z.object({ planCode: z.string(), provider: z.enum(['bkash', 'nagad', 'sslcommerz', 'manual']),
      wallet: z.enum(['bkash', 'nagad']).optional(), phone: z.string().regex(/^01[3-9]\d{8}$/).optional(),
      name: z.string().max(60).optional(), email: z.string().email().optional() }).parse(req.body);
    if (b.provider === 'manual' && !b.wallet) throw new AppError(400, 'wallet_required', 'say which wallet you will send from (bkash or nagad)');
    if (b.provider === 'sslcommerz' && !deps.sslcommerz) throw new AppError(503, 'gateway_unavailable', 'online payment is not available right now');
    const { rows: [plan] } = await db.query<any>(`SELECT name, price_paisa FROM plans WHERE code = $1 AND is_active`, [b.planCode]);
    if (!plan) throw notFound('plan');
    if (Number(plan.price_paisa) === 0) throw new AppError(400, 'free_plan', 'free plan needs no checkout');
    const p = await db.tx(async (q) => {
      // abandoned hosted checkouts (no IPN within 30 min) are closed so they never pile up
      await q.query(`UPDATE payments SET status = 'failed', review_reason = 'abandoned' WHERE user_id = $1 AND provider = 'sslcommerz'
        AND status = 'pending' AND created_at < $2`, [me.userId, new Date(now().getTime() - 30 * 60_000)]);
      // stamped with the service clock, the same one the 30-minute abandon rule above compares against
      const { rows: [row] } = await q.query<any>(`INSERT INTO payments (user_id, plan_code, provider, amount_paisa, wallet, created_at) VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING id, amount_paisa`, [me.userId, b.planCode, b.provider, plan.price_paisa, b.provider === 'manual' ? b.wallet : null, now()]);
      return row;
    });
    const out: Record<string, unknown> = { paymentId: p.id, amountPaisa: Number(p.amount_paisa), provider: b.provider };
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
      if (env.topic !== Topics.userDeleted) return;
      // payment records are kept for accounting; subscriptions end now
      const { userId } = UserDeleted.parse(env.payload);
      await q.query(`UPDATE subscriptions SET cancelled_at = now() WHERE user_id = $1 AND cancelled_at IS NULL`, [userId]);
    });
  }
  deps.bus.subscribe('billing', [Topics.userDeleted], onEvent);
  return { app, onEvent };
}
