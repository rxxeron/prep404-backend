-- billing: the wallet numbers learners send manual bKash / Nagad payments to, shown on the pay site.
-- Starts empty (both wallets off); staff set it with PUT /api/v2/management/app-config/billing.manual_accounts.
INSERT INTO identity.app_config (key, value, is_public) VALUES ('billing.manual_accounts',
  '{"bkashNumber": "", "bkashAccountType": "personal", "nagadNumber": "", "nagadAccountType": "personal", "instructions": ""}', false)
ON CONFLICT (key) DO NOTHING;
INSERT INTO billing.settings (key, value, revision) SELECT key, value, revision FROM identity.app_config WHERE key = 'billing.manual_accounts'
ON CONFLICT (key) DO NOTHING;
-- progress keeps a copy of every billing.* key too (see 0006_progress.sql)
INSERT INTO progress.settings (key, value, revision) SELECT key, value, revision FROM identity.app_config WHERE key = 'billing.manual_accounts'
ON CONFLICT (key) DO NOTHING;
