-- identity: who the learner or staff member is, what they agreed to, what they are aiming for, and the audit log.
-- The catalog (institutions, units, programs, cycles) is owned by content; identity keeps a copy of units to check targets.
SET search_path = identity, public;

CREATE TYPE curriculum AS ENUM ('nctb_bangla', 'nctb_english_version', 'cambridge', 'edexcel', 'ib', 'other');
CREATE TYPE staff_role AS ENUM ('super_admin', 'admin', 'content_lead', 'question_setter', 'reviewer', 'support', 'finance', 'analyst');

CREATE TABLE users (
  id          uuid PRIMARY KEY,                     -- = Supabase auth.users.id (JWT sub)
  -- contact details are encrypted by the service (AES-256-GCM): *_lookup is a keyed hash for exact-match search
  email_enc     bytea,
  email_lookup  bytea UNIQUE,
  phone_enc     bytea,
  phone_lookup  bytea,
  phone_last4   text CHECK (phone_last4 ~ '^[0-9]{4}$'),   -- shown to support, so they can confirm a caller
  CHECK ((email_enc IS NULL) = (email_lookup IS NULL)),
  CHECK ((phone_enc IS NULL) = (phone_lookup IS NULL)),
  is_guest    boolean NOT NULL DEFAULT false,        -- Supabase anonymous user
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'deleted')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz,
  CHECK ((status = 'deleted') = (deleted_at IS NOT NULL))
);
CREATE INDEX users_phone_lookup ON users (phone_lookup) WHERE phone_lookup IS NOT NULL;

-- copy of content's admission units, fed by catalog.changed (no foreign keys across schemas)
CREATE TABLE catalog_institutions (               -- copy of content institutions, kept even when they have no units
  institution_id    uuid PRIMARY KEY,
  institution_code  text NOT NULL,
  institution_kind  text NOT NULL,
  is_active         boolean NOT NULL,
  revision          bigint NOT NULL                 -- newest catalog.changed applied; older snapshots are ignored
);
CREATE TABLE catalog_units (
  unit_id           uuid PRIMARY KEY,
  institution_id    uuid NOT NULL,
  institution_code  text NOT NULL,
  institution_kind  text NOT NULL,
  unit_code         text NOT NULL,
  is_active         boolean NOT NULL,
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX catalog_units_institution ON catalog_units (institution_id);

CREATE TABLE profiles (
  user_id       uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  display_name  text NOT NULL CHECK (length(display_name) BETWEEN 1 AND 60),
  avatar_url    text CHECK (avatar_url IS NULL OR avatar_url ~ '^https://'),
  curriculum    curriculum,
  hsc_batch     smallint CHECK (hsc_batch BETWEEN 2020 AND 2040),
  district      text,
  college_id    uuid,                                 -- an institution id from the catalog (checked on save)
  locale        text NOT NULL DEFAULT 'bn' CHECK (locale IN ('bn', 'en')),
  onboarded_at  timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX profiles_college ON profiles (college_id) WHERE college_id IS NOT NULL;
CREATE TRIGGER profiles_touch BEFORE UPDATE ON profiles FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

-- Consent ledger: append-only proof of what each learner agreed to and when (many learners are minors).
-- The current state is the latest row per (user, purpose).
CREATE TABLE consents (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id         uuid NOT NULL REFERENCES users(id),
  purpose         text NOT NULL CHECK (purpose IN ('analytics', 'ai_training', 'marketing')),
  policy_version  text NOT NULL,
  granted         boolean NOT NULL,
  source          text NOT NULL CHECK (source IN ('app', 'web', 'support', 'sign_out_reset')),
  at              timestamptz NOT NULL DEFAULT now(),
  chain_pos       bigint NOT NULL,                   -- set by chain_row under its lock
  prev_hash       bytea NOT NULL,
  row_hash        bytea NOT NULL
);
CREATE INDEX consents_latest ON consents (user_id, purpose, id DESC);
CREATE UNIQUE INDEX consents_chain_pos ON consents (chain_pos);
CREATE TRIGGER consents_chain BEFORE INSERT ON consents FOR EACH ROW EXECUTE FUNCTION public.chain_row('consents');
CREATE TRIGGER consents_append_only BEFORE UPDATE OR DELETE ON consents FOR EACH ROW EXECUTE FUNCTION public.forbid_change();

CREATE TABLE academic_targets (
  user_id   uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  unit_id   uuid NOT NULL REFERENCES catalog_units(unit_id),
  priority  smallint NOT NULL CHECK (priority BETWEEN 1 AND 5),
  PRIMARY KEY (user_id, unit_id),
  UNIQUE (user_id, priority)
);
CREATE INDEX academic_targets_unit ON academic_targets (unit_id);

CREATE TABLE staff_members (
  user_id        uuid PRIMARY KEY REFERENCES users(id),
  role           staff_role NOT NULL,
  is_active      boolean NOT NULL DEFAULT true,
  token_version  integer NOT NULL DEFAULT 1,          -- bump to revoke all of this person's staff sessions
  created_at     timestamptz NOT NULL DEFAULT now()
);
-- The last active super_admin can never be demoted or deactivated.
CREATE FUNCTION guard_last_super_admin() RETURNS trigger LANGUAGE plpgsql SET search_path = identity, public AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('identity.super_admin'));
  IF (OLD.role = 'super_admin' AND OLD.is_active)
     AND (TG_OP = 'DELETE' OR NEW.role <> 'super_admin' OR NOT NEW.is_active)
     AND NOT EXISTS (SELECT 1 FROM staff_members WHERE role = 'super_admin' AND is_active AND user_id <> OLD.user_id) THEN
    RAISE EXCEPTION 'cannot remove the last active super_admin' USING ERRCODE = 'check_violation';
  END IF;
  RETURN COALESCE(NEW, OLD);
END $$;
CREATE TRIGGER staff_last_super_admin BEFORE UPDATE OR DELETE ON staff_members FOR EACH ROW EXECUTE FUNCTION guard_last_super_admin();

-- Audit log of every staff action in every service (they arrive as staff.audited events). Hash-chained, append-only,
-- split by month and archived.
CREATE SEQUENCE audit_log_id_seq;
CREATE TABLE audit_log (
  id           bigint NOT NULL DEFAULT nextval('identity.audit_log_id_seq'),
  actor_id     uuid NOT NULL,
  action       text NOT NULL,                         -- 'service:action'
  target_type  text NOT NULL,
  target_id    text,
  before       jsonb,
  after        jsonb,
  ip           inet,
  at           timestamptz NOT NULL DEFAULT now(),
  chain_pos    bigint NOT NULL,                      -- set by chain_row under its lock
  prev_hash    bytea NOT NULL,
  row_hash     bytea NOT NULL,
  PRIMARY KEY (id, at)
) PARTITION BY RANGE (at);
SELECT public.ensure_monthly_partitions('identity.audit_log', date_trunc('month', now())::date, 13);
CREATE INDEX audit_log_at ON audit_log (at DESC, id DESC);
CREATE INDEX audit_log_actor ON audit_log (actor_id, at DESC);
CREATE INDEX audit_log_target ON audit_log (target_type, target_id, at DESC);
CREATE INDEX audit_log_chain_pos ON audit_log (chain_pos);
CREATE TRIGGER audit_log_chain BEFORE INSERT ON audit_log FOR EACH ROW EXECUTE FUNCTION public.chain_row('audit_log');
CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON audit_log FOR EACH ROW EXECUTE FUNCTION public.forbid_change();

CREATE TABLE app_config (
  key         text PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_.]{1,63}$'),
  value       jsonb NOT NULL,
  is_public   boolean NOT NULL DEFAULT false,         -- public keys are served to the app at bootstrap, without sign-in
  updated_by  uuid,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  revision    bigint NOT NULL DEFAULT 1                -- bumped on every change; orders config.changed events
);
-- Starting values, written once here. Staff change them with PUT /api/v2/management/app-config/:key; services get
-- the change as a config.changed event. Shapes and allowed ranges: packages/platform/src/settings.ts.
INSERT INTO app_config (key, value, is_public) VALUES
  ('app.min_version', '"1.0.0"', true), ('app.maintenance', 'false', true),
  ('feature.battle', 'true', true), ('feature.ai_tutor', 'true', true),
  ('learning.daily_goal_default_min', '20', true),
  ('learning.question_seconds_estimate', '48', false),
  ('learning.review_card_seconds', '30', false),
  ('learning.next_step_questions', '10', false),
  ('reminders.max_late_min', '60', false),
  ('reminders.goal_text', '{"bn": {"title": "আজকের অনুশীলনের সময়", "body": "ছোট একটা সেশন তোমার স্ট্রিক ধরে রাখবে।"}, "en": {"title": "Time for today''s practice", "body": "A short session keeps your streak going."}}', false),
  ('billing.coupon_max_percent', '90', false),
  ('billing.coupon_checks_per_min', '10', false),
  ('billing.min_payable_paisa', '100', false),
  ('billing.checkout_abandon_min', '30', false);

CREATE TABLE guest_signups (                          -- per-network rate limit; only a hash of the IP is kept
  id       bigserial PRIMARY KEY,                     -- a slot is reserved before the provider call, then filled in
  user_id  uuid UNIQUE,                               -- NULL while reserved
  ip_hash  bytea NOT NULL,
  at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX guest_signups_ip_at ON guest_signups (ip_hash, at);

CREATE TABLE support_requests (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id          uuid NOT NULL REFERENCES users(id),
  category         text NOT NULL CHECK (category IN ('payment', 'exam', 'account', 'content', 'bug', 'other')),
  subject          text NOT NULL CHECK (length(subject) BETWEEN 3 AND 140),
  body             text NOT NULL CHECK (length(body) BETWEEN 10 AND 4000),
  ref_id           text,                              -- payment id, attempt id, ... the learner is asking about
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved', 'closed')),
  assigned_to      uuid,
  idempotency_key  text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, idempotency_key)
);
CREATE INDEX support_requests_queue ON support_requests (status, created_at) WHERE status IN ('open', 'in_progress');
CREATE INDEX support_requests_user ON support_requests (user_id, created_at DESC);
CREATE TABLE support_notes (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id    uuid NOT NULL REFERENCES support_requests(id) ON DELETE CASCADE,
  author_id     uuid NOT NULL,
  from_staff    boolean NOT NULL,
  body          text NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
  status_after  text,
  at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX support_notes_request ON support_notes (request_id, id);
