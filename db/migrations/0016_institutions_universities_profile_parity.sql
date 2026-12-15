-- 0016: Educational institutions (BANBEIS + English Medium), enriched university catalog, and full learner onboarding profile parity.

ALTER TABLE content.institutions
  ADD COLUMN IF NOT EXISTS slug text,
  ADD COLUMN IF NOT EXISTS short_name text,
  ADD COLUMN IF NOT EXISTS exam_format_type text NOT NULL DEFAULT 'faculty_wide',
  ADD COLUMN IF NOT EXISTS exam_pattern_summary text,
  ADD COLUMN IF NOT EXISTS theme_gradient_hex text[] NOT NULL DEFAULT ARRAY['#542747', '#7A3667', '#FF7A36'],
  ADD COLUMN IF NOT EXISTS accent_color_hex text NOT NULL DEFAULT '#FF7A36',
  ADD COLUMN IF NOT EXISTS default_department_label text NOT NULL DEFAULT 'Faculty of Engineering & Sciences';

ALTER TABLE content.programs
  ADD COLUMN IF NOT EXISTS academic_unit_id uuid,
  ADD COLUMN IF NOT EXISTS track_category text;

ALTER TABLE content.admission_cycles
  ADD COLUMN IF NOT EXISTS season text,
  ADD COLUMN IF NOT EXISTS academic_year integer,
  ADD COLUMN IF NOT EXISTS slot_number smallint,
  ADD COLUMN IF NOT EXISTS slot_title text,
  ADD COLUMN IF NOT EXISTS exam_time text,
  ADD COLUMN IF NOT EXISTS application_fee text,
  ADD COLUMN IF NOT EXISTS venue text,
  ADD COLUMN IF NOT EXISTS notes text,
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'upcoming';

CREATE TABLE IF NOT EXISTS content.educational_institutions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  eiin             text NOT NULL UNIQUE,
  name_en          text NOT NULL,
  name_bn          text,
  division_name    text,
  district_name    text,
  thana_name       text,
  institution_type text,
  is_school        boolean NOT NULL DEFAULT false,
  is_college       boolean NOT NULL DEFAULT false,
  is_madrasa       boolean NOT NULL DEFAULT false,
  is_technical     boolean NOT NULL DEFAULT false,
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS educational_institutions_name_en_lower_idx
  ON content.educational_institutions (lower(name_en));
CREATE INDEX IF NOT EXISTS educational_institutions_college_idx
  ON content.educational_institutions (is_college, is_madrasa, is_active);
CREATE INDEX IF NOT EXISTS educational_institutions_school_idx
  ON content.educational_institutions (is_school, is_madrasa, is_active);

CREATE TABLE IF NOT EXISTS content.english_medium_institutions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name             text NOT NULL,
  district         text NOT NULL DEFAULT '',
  area             text NOT NULL DEFAULT '',
  institution_type text NOT NULL DEFAULT 'School',
  is_college       boolean NOT NULL DEFAULT false,
  is_school        boolean NOT NULL DEFAULT true,
  board_type       text NOT NULL DEFAULT 'Cambridge International',
  is_cambridge     boolean NOT NULL DEFAULT false,
  is_edexcel       boolean NOT NULL DEFAULT false,
  is_ib            boolean NOT NULL DEFAULT false,
  website          text,
  email            text,
  is_active        boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (name, district, area)
);

CREATE INDEX IF NOT EXISTS english_medium_institutions_flags_idx
  ON content.english_medium_institutions (is_college, is_school, is_active);

ALTER TABLE identity.profiles
  ADD COLUMN IF NOT EXISTS profile_data jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS target_selections jsonb NOT NULL DEFAULT '{}'::jsonb;
