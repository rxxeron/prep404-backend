-- 0019: receiving-wallet phones can sign their requests (HMAC keyed by the device token's hash). The first valid signed
-- request marks the device signed_only, and from then on unsigned requests from it are refused.
SET search_path = billing, public;

ALTER TABLE sms_devices ADD COLUMN signed_only boolean NOT NULL DEFAULT false;
