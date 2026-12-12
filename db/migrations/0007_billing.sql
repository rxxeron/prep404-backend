-- billing: money is whole paisa (bigint). Nothing here is ever deleted, and identifying fields are never edited:
-- every change to a payment, subscription or matched SMS is written by trigger to payment_events, a hash-chained,
-- append-only history kept for audits.
SET search_path = billing, public;

CREATE TABLE plans (
  code         text PRIMARY KEY,                       -- 'free', 'pro_monthly', 'pro_season'
  name         text NOT NULL,
  price_paisa  bigint NOT NULL CHECK (price_paisa >= 0),
  period_days  integer NOT NULL CHECK (period_days > 0),
  features     text[] NOT NULL,                         -- 'ai_tutor', 'unlimited_mocks', 'omr_packs'
  is_active    boolean NOT NULL DEFAULT true
);

CREATE TABLE payments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL,
  plan_code        text NOT NULL REFERENCES plans(code),
  provider         text NOT NULL CHECK (provider IN ('bkash', 'nagad', 'sslcommerz', 'manual')),
  wallet           text CHECK (wallet IN ('bkash', 'nagad')),        -- manual payments: which wallet
  provider_txn_id  text,
  amount_paisa     bigint NOT NULL CHECK (amount_paisa > 0),
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed', 'refunded', 'under_review')),
  review_reason    text,
  verified_by      uuid,                                  -- staff id for manual payments
  created_at       timestamptz NOT NULL DEFAULT now(),
  settled_at       timestamptz,
  UNIQUE (provider, provider_txn_id),
  CHECK (provider <> 'manual' OR wallet IS NOT NULL)
);
CREATE INDEX payments_user ON payments (user_id, created_at DESC);
CREATE INDEX payments_plan ON payments (plan_code);
CREATE INDEX payments_review ON payments (created_at) WHERE status = 'under_review';
CREATE INDEX payments_pending_gateway ON payments (user_id, created_at) WHERE status = 'pending' AND provider = 'sslcommerz';

CREATE TABLE entitlement_revisions (                 -- per learner; bumped with every entitlement snapshot (orders them)
  user_id   uuid PRIMARY KEY,
  revision  bigint NOT NULL DEFAULT 0
);

CREATE TABLE subscriptions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL,
  plan_code     text NOT NULL REFERENCES plans(code),
  payment_id    uuid REFERENCES payments(id),
  starts_at     timestamptz NOT NULL,
  ends_at       timestamptz NOT NULL,
  cancelled_at  timestamptz,
  CHECK (ends_at > starts_at)
);
CREATE INDEX subscriptions_user_active ON subscriptions (user_id, ends_at DESC);
CREATE INDEX subscriptions_plan ON subscriptions (plan_code);
CREATE UNIQUE INDEX subscriptions_payment ON subscriptions (payment_id) WHERE payment_id IS NOT NULL;   -- one payment funds one subscription

CREATE TABLE webhook_events (                            -- raw gateway callbacks, kept as received
  provider           text NOT NULL,
  provider_event_id  text NOT NULL,
  payment_id         uuid REFERENCES payments(id),
  signature_ok       boolean NOT NULL,
  payload            jsonb NOT NULL,
  received_at        timestamptz NOT NULL DEFAULT now(),
  processed_at       timestamptz,
  PRIMARY KEY (provider, provider_event_id)
);
CREATE INDEX webhook_events_payment ON webhook_events (payment_id) WHERE payment_id IS NOT NULL;
CREATE INDEX webhook_events_received ON webhook_events (received_at);

CREATE TABLE sms_devices (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  label          text NOT NULL,
  wallet         text NOT NULL CHECK (wallet IN ('bkash', 'nagad')),
  wallet_number  text NOT NULL CHECK (wallet_number ~ '^01[3-9]\d{8}$'),
  token_hash     bytea NOT NULL UNIQUE,                   -- the token is shown once; only its hash is kept
  is_active      boolean NOT NULL DEFAULT true,
  last_seen_at   timestamptz,
  battery_pct    smallint CHECK (battery_pct BETWEEN 0 AND 100),
  created_by     uuid NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE sms_inbox (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq                 bigint GENERATED ALWAYS AS IDENTITY UNIQUE,   -- arrival order: the balance chain follows it
  device_id           uuid NOT NULL REFERENCES sms_devices(id),
  wallet              text NOT NULL,
  sender_number       text,
  amount_paisa        bigint NOT NULL CHECK (amount_paisa > 0),
  trx_id              text NOT NULL,
  balance_paisa       bigint,
  balance_chain_ok    boolean,                                   -- null = can't tell (first SMS or no balance)
  received_at         timestamptz NOT NULL,
  raw_text            text NOT NULL,
  matched_payment_id  uuid UNIQUE REFERENCES payments(id),       -- one SMS funds one payment
  matched_at          timestamptz,
  UNIQUE (wallet, trx_id)
);
CREATE INDEX sms_inbox_device_wallet ON sms_inbox (device_id, wallet, seq DESC) WHERE balance_paisa IS NOT NULL;
CREATE INDEX sms_inbox_unmatched ON sms_inbox (wallet, trx_id) WHERE matched_payment_id IS NULL;

-- ---------- audit history ----------
CREATE TABLE payment_events (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entity       text NOT NULL CHECK (entity IN ('payment', 'subscription', 'sms')),
  entity_id    uuid NOT NULL,
  user_id      uuid,
  op           text NOT NULL CHECK (op IN ('insert', 'update')),
  changes      jsonb NOT NULL,                           -- {"column": [before, after]} or the inserted row
  actor_id     uuid,                                     -- staff id when a person made the change
  at           timestamptz NOT NULL DEFAULT now(),
  chain_pos    bigint NOT NULL,                          -- set by chain_row under its lock
  prev_hash    bytea NOT NULL,
  row_hash     bytea NOT NULL
);
CREATE INDEX payment_events_entity ON payment_events (entity, entity_id, id);
CREATE INDEX payment_events_user ON payment_events (user_id, id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX payment_events_chain_pos ON payment_events (chain_pos);
CREATE TRIGGER payment_events_chain BEFORE INSERT ON payment_events FOR EACH ROW EXECUTE FUNCTION public.chain_row('payment_events');
CREATE TRIGGER payment_events_append_only BEFORE UPDATE OR DELETE ON payment_events FOR EACH ROW EXECUTE FUNCTION public.forbid_change();

-- Columns that may change after insert; everything else is fixed once written.
CREATE FUNCTION money_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = billing, public AS $$
DECLARE allowed text[] := TG_ARGV::text[]; o jsonb; n jsonb; k text; diff jsonb := '{}';
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'billing.% rows are never deleted', TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege';
  END IF;
  o := to_jsonb(OLD); n := to_jsonb(NEW);
  FOR k IN SELECT jsonb_object_keys(n) LOOP
    IF o -> k IS DISTINCT FROM n -> k THEN
      IF NOT k = ANY (allowed) THEN
        RAISE EXCEPTION 'billing.%.% cannot be changed after it is written', TG_TABLE_NAME, k USING ERRCODE = 'insufficient_privilege';
      END IF;
      diff := diff || jsonb_build_object(k, jsonb_build_array(o -> k, n -> k));
    END IF;
  END LOOP;
  IF diff <> '{}' AND TG_TABLE_NAME <> 'webhook_events' THEN   -- webhook rows are themselves the raw record
    INSERT INTO payment_events (entity, entity_id, user_id, op, changes, actor_id)
    VALUES (CASE TG_TABLE_NAME WHEN 'payments' THEN 'payment' WHEN 'subscriptions' THEN 'subscription' ELSE 'sms' END,
            NEW.id, CASE WHEN TG_TABLE_NAME = 'sms_inbox' THEN NULL ELSE (n ->> 'user_id')::uuid END, 'update', diff,
            nullif(current_setting('billing.actor_id', true), '')::uuid);
  END IF;
  RETURN NEW;
END $$;
CREATE FUNCTION money_insert_log() RETURNS trigger LANGUAGE plpgsql SET search_path = billing, public AS $$
BEGIN
  INSERT INTO payment_events (entity, entity_id, user_id, op, changes, actor_id)
  VALUES (CASE TG_TABLE_NAME WHEN 'payments' THEN 'payment' WHEN 'subscriptions' THEN 'subscription' ELSE 'sms' END,
          NEW.id, (to_jsonb(NEW) ->> 'user_id')::uuid, 'insert',
          to_jsonb(NEW) - 'raw_text', nullif(current_setting('billing.actor_id', true), '')::uuid);
  RETURN NEW;
END $$;
CREATE TRIGGER payments_guard BEFORE UPDATE OR DELETE ON payments FOR EACH ROW
  EXECUTE FUNCTION money_guard('status', 'review_reason', 'verified_by', 'settled_at', 'provider_txn_id');
CREATE TRIGGER payments_log AFTER INSERT ON payments FOR EACH ROW EXECUTE FUNCTION money_insert_log();
CREATE TRIGGER subscriptions_guard BEFORE UPDATE OR DELETE ON subscriptions FOR EACH ROW
  EXECUTE FUNCTION money_guard('ends_at', 'cancelled_at');
CREATE TRIGGER subscriptions_log AFTER INSERT ON subscriptions FOR EACH ROW EXECUTE FUNCTION money_insert_log();
CREATE TRIGGER sms_inbox_guard BEFORE UPDATE OR DELETE ON sms_inbox FOR EACH ROW
  EXECUTE FUNCTION money_guard('matched_payment_id', 'matched_at');
CREATE TRIGGER sms_inbox_log AFTER INSERT ON sms_inbox FOR EACH ROW EXECUTE FUNCTION money_insert_log();
CREATE TRIGGER webhook_events_keep BEFORE UPDATE OR DELETE ON webhook_events FOR EACH ROW
  EXECUTE FUNCTION money_guard('processed_at', 'payment_id');
