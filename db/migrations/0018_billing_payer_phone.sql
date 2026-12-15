-- 0018: manual bKash / Nagad payments record the number the learner says they will send from, so an incoming-money SMS
-- forwarded from the receiving wallet's phone settles a payment only when its sender number matches too.
-- Fixed once written (payments_guard does not list it). Rows from before this migration have none and go to finance review.
-- Kept after the learner deletes their account: payment records are never deleted, and this number is the proof of who paid.
SET search_path = billing, public;

ALTER TABLE payments ADD COLUMN payer_phone text CHECK (payer_phone IS NULL OR payer_phone ~ '^01[3-9][0-9]{8}$');
