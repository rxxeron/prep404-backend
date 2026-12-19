-- 0020: manual bKash / Nagad payments, made harder to fake.
-- 1. Each manual checkout asks for its own amount: the price minus a few taka (match_offset_paisa), different from every
--    other open manual checkout on the same wallet. The SMS must show exactly that amount, so a TrxID and number seen
--    elsewhere can't pay for another checkout.
-- 2. Each manual checkout has expires_at (billing.manual_checkout_expiry_min after it opens). Only an SMS received
--    between opening and expiry settles it on its own; a late or early SMS leaves it for finance.
-- 3. Finance decisions on manual payments (approve, reject, link an SMS) take two finance people: the first proposes,
--    a different one confirms. finance_decisions keeps both steps; rows are never deleted.
SET search_path = billing, public;

ALTER TABLE payments ADD COLUMN match_offset_paisa bigint NOT NULL DEFAULT 0 CHECK (match_offset_paisa >= 0);
ALTER TABLE payments ADD COLUMN expires_at timestamptz;
DO $$ DECLARE c text; BEGIN
  SELECT conname INTO c FROM pg_constraint WHERE conrelid = 'billing.payments'::regclass AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%amount_paisa = (list_price_paisa - discount_paisa)%';
  IF c IS NULL THEN RAISE EXCEPTION 'payments amount check not found'; END IF;
  EXECUTE format('ALTER TABLE billing.payments DROP CONSTRAINT %I', c);
END $$;
ALTER TABLE payments ADD CONSTRAINT payments_amount_parts CHECK (amount_paisa = list_price_paisa - discount_paisa - match_offset_paisa);
ALTER TABLE payments ADD CONSTRAINT payments_offset_manual_only CHECK (match_offset_paisa = 0 OR provider = 'manual');
CREATE INDEX payments_manual_open ON payments (wallet, expires_at) WHERE provider = 'manual' AND status IN ('pending', 'under_review');

CREATE TABLE finance_decisions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id    uuid NOT NULL REFERENCES payments(id),
  action        text NOT NULL CHECK (action IN ('approve', 'reject', 'link_sms')),
  sms_id        uuid REFERENCES sms_inbox(id),
  note          text CHECK (char_length(note) <= 300),
  proposed_by   uuid NOT NULL,
  proposed_at   timestamptz NOT NULL,
  -- superseded: the payment settled or closed another way (e.g. its SMS arrived) while the proposal was open
  status        text NOT NULL DEFAULT 'proposed' CHECK (status IN ('proposed', 'confirmed', 'withdrawn', 'superseded')),
  closed_by     uuid,
  closed_at     timestamptz,
  CHECK ((action = 'link_sms') = (sms_id IS NOT NULL)),
  CHECK ((status IN ('confirmed', 'withdrawn')) = (closed_by IS NOT NULL)),
  CHECK ((status = 'proposed') = (closed_at IS NULL)),
  CHECK (status <> 'confirmed' OR closed_by <> proposed_by)
);
-- one open proposal per payment at a time
CREATE UNIQUE INDEX finance_decisions_open ON finance_decisions (payment_id) WHERE status = 'proposed';
CREATE INDEX finance_decisions_payment ON finance_decisions (payment_id);
CREATE INDEX finance_decisions_sms ON finance_decisions (sms_id) WHERE sms_id IS NOT NULL;
-- never deleted; a proposal is closed once (confirmed or withdrawn) and then fixed
CREATE FUNCTION finance_decision_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = billing, public AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'billing.finance_decisions rows are never deleted' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF OLD.status <> 'proposed' OR (to_jsonb(NEW) - 'status' - 'closed_by' - 'closed_at') IS DISTINCT FROM (to_jsonb(OLD) - 'status' - 'closed_by' - 'closed_at') THEN
    RAISE EXCEPTION 'billing.finance_decisions: only an open proposal can be closed' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER finance_decisions_guard BEFORE UPDATE OR DELETE ON finance_decisions FOR EACH ROW EXECUTE FUNCTION finance_decision_guard();

INSERT INTO identity.app_config (key, value, is_public) VALUES
  ('billing.manual_checkout_expiry_min', '30', false), ('billing.manual_amount_offset_max_taka', '9', false)
ON CONFLICT (key) DO NOTHING;
INSERT INTO billing.settings (key, value, revision) SELECT key, value, revision FROM identity.app_config
  WHERE key IN ('billing.manual_checkout_expiry_min', 'billing.manual_amount_offset_max_taka') ON CONFLICT (key) DO NOTHING;
INSERT INTO progress.settings (key, value, revision) SELECT key, value, revision FROM identity.app_config
  WHERE key IN ('billing.manual_checkout_expiry_min', 'billing.manual_amount_offset_max_taka') ON CONFLICT (key) DO NOTHING;
