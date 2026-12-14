-- 0015: Batches, plans registration windows, cohorts (registration open/deadline), and cohort user benefit grants.
SET search_path = billing, public;

ALTER TABLE plans
  ADD COLUMN IF NOT EXISTS description text,
  ADD COLUMN IF NOT EXISTS batch_code text,
  ADD COLUMN IF NOT EXISTS registration_opens_at timestamptz,
  ADD COLUMN IF NOT EXISTS registration_closes_at timestamptz,
  ADD COLUMN IF NOT EXISTS benefit_notes text,
  ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();

CREATE TABLE IF NOT EXISTS batches (
  code         text PRIMARY KEY CHECK (code ~ '^[A-Za-z0-9_-]{2,40}$'),
  name         text NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 100),
  target_year  integer CHECK (target_year IS NULL OR target_year BETWEEN 2020 AND 2040),
  kind         text NOT NULL DEFAULT 'hsc' CHECK (kind IN ('hsc', 'admission', 'private_university', 'custom')),
  description  text,
  is_active    boolean NOT NULL DEFAULT true,
  created_by   uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

INSERT INTO batches (code, name, target_year, kind, description, is_active) VALUES
  ('HSC_2026', 'HSC 2026', 2026, 'hsc', 'HSC 2026 board & university admission track', true),
  ('HSC_2027', 'HSC 2027', 2027, 'hsc', 'HSC 2027 board & university admission track', true),
  ('ADMISSION_2027', 'Admission 2027', 2027, 'admission', 'Public & engineering admission candidates', true),
  ('PRIVATE_UNI_27', 'Private University 2027', 2027, 'private_university', 'NSU, BRACU, AIUB, IUB & EWU intakes', true)
ON CONFLICT (code) DO NOTHING;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'plans_registration_window_chk'
      AND conrelid = 'billing.plans'::regclass
  ) THEN
    ALTER TABLE plans
      ADD CONSTRAINT plans_registration_window_chk
      CHECK (
        registration_opens_at IS NULL
        OR registration_closes_at IS NULL
        OR registration_closes_at > registration_opens_at
      );
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'plans_batch_code_fk'
      AND conrelid = 'billing.plans'::regclass
  ) THEN
    ALTER TABLE plans
      ADD CONSTRAINT plans_batch_code_fk
      FOREIGN KEY (batch_code) REFERENCES billing.batches(code);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS cohorts (
  code                    text PRIMARY KEY CHECK (code ~ '^[a-z0-9_-]{2,48}$'),
  name                    text NOT NULL CHECK (length(trim(name)) BETWEEN 2 AND 120),
  description             text,
  batch_code              text REFERENCES batches(code),
  plan_code               text REFERENCES plans(code),
  features                text[] NOT NULL DEFAULT '{}',
  registration_opens_at   timestamptz NOT NULL,
  registration_closes_at  timestamptz NOT NULL,
  starts_at               timestamptz NOT NULL,
  ends_at                 timestamptz NOT NULL,
  max_seats               integer CHECK (max_seats IS NULL OR max_seats > 0),
  allow_free_self_enroll  boolean NOT NULL DEFAULT false,
  auto_grant_on_plan      boolean NOT NULL DEFAULT true,
  is_active               boolean NOT NULL DEFAULT true,
  created_by              uuid,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CHECK (registration_closes_at > registration_opens_at),
  CHECK (ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS cohorts_active_reg_idx
  ON cohorts (is_active, registration_opens_at, registration_closes_at);
CREATE INDEX IF NOT EXISTS cohorts_batch_idx
  ON cohorts (batch_code) WHERE batch_code IS NOT NULL;
CREATE INDEX IF NOT EXISTS cohorts_plan_idx
  ON cohorts (plan_code) WHERE plan_code IS NOT NULL;

CREATE TABLE IF NOT EXISTS cohort_memberships (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cohort_code        text NOT NULL REFERENCES cohorts(code),
  user_id            uuid NOT NULL,
  status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'completed')),
  source             text NOT NULL DEFAULT 'staff_assigned' CHECK (source IN ('self_registered', 'staff_assigned', 'plan_checkout')),
  benefit_starts_at  timestamptz NOT NULL,
  benefit_ends_at    timestamptz NOT NULL,
  custom_features    text[],
  assigned_by        uuid,
  notes              text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (cohort_code, user_id),
  CHECK (benefit_ends_at > benefit_starts_at)
);
CREATE INDEX IF NOT EXISTS cohort_memberships_user_active
  ON cohort_memberships (user_id, benefit_ends_at DESC) WHERE status = 'active';
