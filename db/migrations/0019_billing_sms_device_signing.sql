-- 0019: each receiving-wallet phone holds its own signing key (made in the phone's Android Keystore, never exported).
-- On first connect the phone sends the public half, signed with the private half; from then on every request from that
-- device must carry a fresh signature, so a copied device token alone is useless. Devices with no key yet (an older
-- forwarder) still work on the token alone. An admin reset clears the key and issues a new token.
SET search_path = billing, public;

ALTER TABLE sms_devices ADD COLUMN public_key bytea;                 -- DER SubjectPublicKeyInfo, EC P-256
ALTER TABLE sms_devices ADD COLUMN key_registered_at timestamptz;
ALTER TABLE sms_devices ADD CONSTRAINT sms_devices_key_pair CHECK ((public_key IS NULL) = (key_registered_at IS NULL));
