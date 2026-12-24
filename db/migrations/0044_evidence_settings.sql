-- 0044: the numbers behind "proven" (phase 3 of "Plan milestones"), from the design: 80% sure, 4 medium or hard answers, 2 of the last 21 days.
UPDATE identity.app_config SET value = value || '{"confidence": 0.8, "provenHarder": 4, "provenRecent": 2, "recentDays": 21}'::jsonb, revision = revision + 1 WHERE key = 'learning.plan';
UPDATE assessment.settings s SET value = c.value, revision = c.revision FROM identity.app_config c WHERE c.key = s.key AND s.key = 'learning.plan';
UPDATE progress.settings s SET value = c.value, revision = c.revision FROM identity.app_config c WHERE c.key = s.key AND s.key = 'learning.plan';
UPDATE billing.settings s SET value = c.value, revision = c.revision FROM identity.app_config c WHERE c.key = s.key AND s.key = 'learning.plan';
