-- 0031: Store Access Pass (need-based free tier) applications in self-hosted PostgreSQL
-- instead of Supabase PostgREST.
SET search_path = billing, public;

CREATE TABLE IF NOT EXISTS access_pass_applications (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name    text NOT NULL CHECK (char_length(full_name) BETWEEN 2 AND 120),
  institution  text NOT NULL CHECK (char_length(institution) BETWEEN 2 AND 160),
  partner_code text CHECK (partner_code IS NULL OR char_length(partner_code) <= 40),
  phone        text NOT NULL CHECK (phone ~ '^01[3-9][0-9]{8}$'),
  note         text CHECK (note IS NULL OR char_length(note) <= 1000),
  consent      boolean NOT NULL DEFAULT true,
  lang         text NOT NULL DEFAULT 'en' CHECK (lang IN ('en', 'bn')),
  status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS access_pass_applications_status_idx
  ON access_pass_applications (status, created_at DESC);
