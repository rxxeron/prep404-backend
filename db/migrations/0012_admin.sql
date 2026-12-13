-- admin panel support: a record of every staff broadcast (the in-app notifications themselves live per learner).
SET search_path = progress, public;
CREATE TABLE broadcasts (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title         text NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
  body          text NOT NULL CHECK (length(body) BETWEEN 1 AND 1000),
  target_route  text CHECK (target_route IS NULL OR target_route ~ '^/[A-Za-z0-9/_-]*$'),
  external_url  text CHECK (external_url IS NULL OR external_url ~ '^https://'),
  sent_by       uuid NOT NULL,
  recipients    integer NOT NULL CHECK (recipients >= 0),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX broadcasts_recent ON broadcasts (created_at DESC);
-- who a broadcast went to: everyone, learners active in the last N days, or a chosen list (e.g. everyone targeting DU,
-- which the admin panel gets from identity's targets endpoint). An optional picture rides along on each notification.
ALTER TABLE broadcasts ADD COLUMN audience text NOT NULL DEFAULT 'all' CHECK (audience IN ('all', 'active', 'users'));
ALTER TABLE broadcasts ADD COLUMN audience_label text CHECK (length(audience_label) <= 120);
ALTER TABLE broadcasts ADD COLUMN image_url text CHECK (image_url IS NULL OR image_url ~ '^https://');
ALTER TABLE notifications ADD COLUMN image_url text CHECK (image_url IS NULL OR image_url ~ '^https://');
