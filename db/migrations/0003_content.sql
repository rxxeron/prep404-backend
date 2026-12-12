-- content: the catalog (institutions → units, programs, admission cycles; blueprints), the question bank with
-- versions that never change after approval, and exam authoring. Staff write side; other services get events.
SET search_path = content, public;

CREATE TYPE difficulty AS ENUM ('easy', 'medium', 'hard');
CREATE TYPE question_status AS ENUM ('draft', 'in_review', 'approved', 'rejected', 'retired');
CREATE TYPE exam_status AS ENUM ('draft', 'scheduled', 'live', 'closed', 'cancelled');

-- ---------- catalog ----------
CREATE TABLE institutions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code           text NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9]{2,12}$'),   -- 'DU', 'BUET', 'NSU'
  name           text NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('public_university', 'engineering', 'medical', 'private_university', 'college', 'school')),
  website        text CHECK (website ~ '^https://'),
  admission_url  text CHECK (admission_url ~ '^https://'),
  campus         text,
  logo_url       text CHECK (logo_url ~ '^https://'),
  theme          jsonb NOT NULL DEFAULT '{}',
  is_active      boolean NOT NULL DEFAULT true,
  catalog_revision bigint NOT NULL DEFAULT 0,          -- bumped with every catalog.changed snapshot; consumers ignore older ones
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE admission_units (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id    uuid NOT NULL REFERENCES institutions(id),
  code              text NOT NULL,                    -- 'KA', 'KHA', 'A'
  name              text NOT NULL,
  exam_format       jsonb NOT NULL DEFAULT '{}',      -- marks, negative marking, as published by the institution
  exam_date         date,                             -- NULL = TBA (never invented)
  exam_date_source  text CHECK (exam_date_source ~* '^https://([A-Za-z0-9-]+\.)+(edu|edu\.bd|ac\.bd)(:[0-9]+)?(/|$)'),   -- the host itself must be official
  is_active         boolean NOT NULL DEFAULT true,
  UNIQUE (institution_id, code),
  CHECK (exam_date IS NULL OR exam_date_source IS NOT NULL)
);
CREATE TABLE programs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id  uuid NOT NULL REFERENCES institutions(id),
  slug            text NOT NULL CHECK (slug ~ '^[a-z0-9-]{2,60}$'),
  name            text NOT NULL,
  degree          text NOT NULL CHECK (degree IN ('bachelor', 'diploma', 'masters')),
  track           text NOT NULL CHECK (track IN ('engineering', 'science', 'business', 'arts', 'medical', 'law', 'other')),
  duration_years  numeric(3,1) CHECK (duration_years BETWEEN 1 AND 7),
  total_credits   smallint CHECK (total_credits BETWEEN 1 AND 300),
  is_active       boolean NOT NULL DEFAULT true,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (institution_id, slug)
);
CREATE TABLE admission_cycles (                      -- dates are never invented: each needs an official source
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  institution_id         uuid NOT NULL REFERENCES institutions(id),
  label                  text NOT NULL,             -- 'Spring 2027'
  applications_open      date,
  applications_close     date,
  exam_date              date,
  application_fee_paisa  bigint CHECK (application_fee_paisa >= 0),
  source_url             text NOT NULL CHECK (source_url ~* '^https://([A-Za-z0-9-]+\.)+(edu|edu\.bd|ac\.bd)(:[0-9]+)?(/|$)'),
  updated_by             uuid NOT NULL,
  updated_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (institution_id, label),
  CHECK (applications_close IS NULL OR applications_open IS NULL OR applications_close >= applications_open)
);

-- ---------- curriculum ----------
CREATE TABLE subjects (
  id    smallint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code  text NOT NULL UNIQUE CHECK (code ~ '^[a-z][a-z0-9_]{1,40}$'),   -- 'physics', 'higher_math'
  name  text NOT NULL
);
CREATE TABLE chapters (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  subject_id  smallint NOT NULL REFERENCES subjects(id),
  paper       smallint CHECK (paper IN (1, 2)),
  code        text NOT NULL,
  name        text NOT NULL,
  sort_order  smallint NOT NULL DEFAULT 0,
  UNIQUE (subject_id, code)
);
CREATE TABLE topics (
  id          integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  chapter_id  integer NOT NULL REFERENCES chapters(id),
  code        text NOT NULL,
  name        text NOT NULL,
  UNIQUE (chapter_id, code)
);

-- ---------- blueprints (the shape of a paper: how many questions from which subject) ----------
CREATE TABLE blueprints (
  code        text PRIMARY KEY CHECK (code ~ '^[a-z0-9][a-z0-9_-]{1,62}$'),   -- 'du-ka', 'buet-eng'
  name        text NOT NULL,
  unit_id     uuid REFERENCES admission_units(id),   -- NULL for a general format (e.g. "medical mixed")
  is_active   boolean NOT NULL DEFAULT true,
  version     integer NOT NULL DEFAULT 1,
  updated_by  uuid NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX blueprints_unit ON blueprints (unit_id) WHERE unit_id IS NOT NULL;
CREATE TABLE blueprint_sections (
  blueprint_code  text NOT NULL REFERENCES blueprints(code) ON DELETE CASCADE,
  position        smallint NOT NULL CHECK (position BETWEEN 1 AND 12),
  subject_id      smallint NOT NULL REFERENCES subjects(id),
  count           smallint NOT NULL CHECK (count BETWEEN 1 AND 200),
  PRIMARY KEY (blueprint_code, position),
  UNIQUE (blueprint_code, subject_id)
);
CREATE INDEX blueprint_sections_subject ON blueprint_sections (subject_id);

-- ---------- questions ----------
-- questions + question_options are the editable working copy. Approving writes a question_versions row,
-- which is never changed again: every exam, attempt, pack, battle round and report points at an exact version.
CREATE TABLE questions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind             text NOT NULL DEFAULT 'mcq' CHECK (kind IN ('mcq', 'written', 'spatial')),
  stem             text NOT NULL,                     -- Markdown + LaTeX
  explanation      text,
  hints            text[] NOT NULL DEFAULT '{}' CHECK (cardinality(hints) <= 5),
  topic_id         integer NOT NULL REFERENCES topics(id),
  difficulty       difficulty NOT NULL DEFAULT 'medium',
  status           question_status NOT NULL DEFAULT 'draft',
  passage_id       uuid,                              -- questions sharing a passage stay together when shuffled
  content_hash     bytea NOT NULL,                    -- sha256(normalised stem + options): dedupe
  version          integer NOT NULL DEFAULT 1,        -- working-copy version; bumped on every save
  approved_version integer,                           -- the version learners currently get (NULL = not live)
  created_by       uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX questions_hash_live ON questions (content_hash) WHERE status <> 'retired';
CREATE INDEX questions_topic_status ON questions (topic_id, status, difficulty);
CREATE INDEX questions_live_version ON questions (id, approved_version) WHERE approved_version IS NOT NULL;
CREATE INDEX questions_review_queue ON questions (status, created_at) WHERE status = 'in_review';
CREATE TRIGGER questions_touch BEFORE UPDATE ON questions FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();

CREATE TABLE question_options (
  question_id  uuid NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  position     smallint NOT NULL CHECK (position BETWEEN 1 AND 6),
  body         text NOT NULL,
  is_correct   boolean NOT NULL DEFAULT false,
  PRIMARY KEY (question_id, position)
);
CREATE UNIQUE INDEX question_options_one_correct ON question_options (question_id) WHERE is_correct;

CREATE TABLE question_versions (
  question_id     uuid NOT NULL REFERENCES questions(id),
  version         integer NOT NULL,
  topic_id        integer NOT NULL REFERENCES topics(id),
  subject_code    text NOT NULL,
  difficulty      difficulty NOT NULL,
  passage_id      uuid,
  stem            text NOT NULL,
  options         jsonb NOT NULL CHECK (jsonb_typeof(options) = 'array'),   -- [{"pos":1,"body":"..."}]
  correct_option  smallint NOT NULL CHECK (correct_option BETWEEN 1 AND 6),
  explanation     text,
  hints           text[] NOT NULL DEFAULT '{}',
  approved_by     uuid NOT NULL,
  approved_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (question_id, version)
);
CREATE INDEX question_versions_topic ON question_versions (topic_id);
CREATE TRIGGER question_versions_immutable BEFORE UPDATE OR DELETE ON question_versions FOR EACH ROW EXECUTE FUNCTION public.forbid_change();
ALTER TABLE questions ADD FOREIGN KEY (id, approved_version) REFERENCES question_versions (question_id, version) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE question_revisions (                    -- editor history of the working copy (every save)
  question_id  uuid NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  version      integer NOT NULL,
  snapshot     jsonb NOT NULL,
  edited_by    uuid NOT NULL,
  note         text,
  at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (question_id, version)
);
CREATE TABLE question_sources (
  question_id       uuid NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  institution_code  text NOT NULL,
  unit_code         text,
  exam_year         smallint NOT NULL DEFAULT 0 CHECK (exam_year = 0 OR exam_year BETWEEN 1970 AND 2100),  -- 0 = unknown
  book_ref          text,
  PRIMARY KEY (question_id, institution_code, exam_year)
);
CREATE INDEX question_sources_inst_year ON question_sources (institution_code, exam_year);
CREATE TABLE question_media (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  question_id  uuid NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  url          text NOT NULL CHECK (url ~ '^https://'),
  alt          text NOT NULL,
  width        integer,
  height       integer
);
CREATE INDEX question_media_question ON question_media (question_id);
CREATE TABLE question_reviews (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  question_id  uuid NOT NULL REFERENCES questions(id) ON DELETE CASCADE,
  version      integer NOT NULL,
  reviewer_id  uuid NOT NULL,
  decision     text NOT NULL CHECK (decision IN ('approve', 'reject', 'request_changes')),
  note         text,
  at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX question_reviews_question ON question_reviews (question_id, at DESC);

CREATE FUNCTION check_mcq_approvable() RETURNS trigger LANGUAGE plpgsql SET search_path = content, public AS $$
BEGIN
  IF NEW.status = 'approved' AND NEW.kind = 'mcq' THEN
    IF (SELECT count(*) FROM question_options WHERE question_id = NEW.id) < 2
       OR NOT EXISTS (SELECT 1 FROM question_options WHERE question_id = NEW.id AND is_correct) THEN
      RAISE EXCEPTION 'MCQ % needs >=2 options and one correct option before approval', NEW.id USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER questions_approvable BEFORE INSERT OR UPDATE OF status ON questions FOR EACH ROW EXECUTE FUNCTION check_mcq_approvable();

-- ---------- exams ----------
CREATE TABLE exam_categories (
  slug          text PRIMARY KEY,                    -- 'daily_live', 'model_test', 'uni_exam', 'section_exam'
  name          text NOT NULL,
  placement     text NOT NULL CHECK (placement IN ('home_hero', 'arena', 'catalog', 'hidden')),
  is_ranked     boolean NOT NULL DEFAULT true,
  max_attempts  smallint NOT NULL DEFAULT 1 CHECK (max_attempts >= 1),
  sort_order    smallint NOT NULL DEFAULT 0
);
CREATE TABLE exam_schedule_rules (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  category_slug        text NOT NULL REFERENCES exam_categories(slug),
  institution_code     text,
  title_template       text NOT NULL,
  cadence              text NOT NULL CHECK (cadence IN ('daily', 'weekly')),
  days_of_week         smallint[] CHECK (days_of_week <@ ARRAY[0,1,2,3,4,5,6]::smallint[]),
  window_start         time NOT NULL,
  window_end           time NOT NULL,
  timezone             text NOT NULL DEFAULT 'Asia/Dhaka',
  duration_min         smallint NOT NULL CHECK (duration_min BETWEEN 5 AND 300),
  blueprint_code       text NOT NULL REFERENCES blueprints(code),
  generate_days_ahead  smallint NOT NULL DEFAULT 7 CHECK (generate_days_ahead BETWEEN 1 AND 30),
  is_active            boolean NOT NULL DEFAULT true,
  CHECK (window_end > window_start),
  CHECK (cadence = 'daily' OR days_of_week IS NOT NULL)
);
CREATE INDEX exam_schedule_rules_category ON exam_schedule_rules (category_slug);
CREATE INDEX exam_schedule_rules_blueprint ON exam_schedule_rules (blueprint_code);

CREATE TABLE exams (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug               text NOT NULL UNIQUE,
  title              text NOT NULL,
  category_slug      text NOT NULL REFERENCES exam_categories(slug),
  institution_code   text,
  unit_code          text,
  blueprint_code     text REFERENCES blueprints(code),   -- set = dynamic paper drawn per learner
  published_sections jsonb,                              -- dynamic layout as last published; a window-only reschedule reuses it
  status             exam_status NOT NULL DEFAULT 'draft',
  opens_at           timestamptz,
  closes_at          timestamptz,
  duration_sec       integer NOT NULL CHECK (duration_sec BETWEEN 60 AND 18000),
  marks_per_correct  numeric(4,2) NOT NULL DEFAULT 1,
  negative_mark      numeric(4,2) NOT NULL DEFAULT 0.25 CHECK (negative_mark >= 0),
  pass_mark          numeric(6,2),
  shuffle_options    boolean NOT NULL DEFAULT false,
  is_public          boolean NOT NULL DEFAULT false,
  schedule_rule_id   uuid REFERENCES exam_schedule_rules(id),
  occurrence_date    date,
  version            integer NOT NULL DEFAULT 1,       -- bumped on publish; projections carry it
  created_by         uuid NOT NULL,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (closes_at IS NULL OR opens_at IS NULL OR closes_at > opens_at),
  CHECK (status = 'draft' OR (opens_at IS NOT NULL AND closes_at IS NOT NULL))
);
CREATE UNIQUE INDEX exams_rule_occurrence ON exams (schedule_rule_id, occurrence_date) WHERE schedule_rule_id IS NOT NULL;
CREATE INDEX exams_live_window ON exams (opens_at, closes_at) WHERE status IN ('scheduled', 'live');
CREATE INDEX exams_category ON exams (category_slug);
CREATE INDEX exams_blueprint ON exams (blueprint_code) WHERE blueprint_code IS NOT NULL;
CREATE TRIGGER exams_touch BEFORE UPDATE ON exams FOR EACH ROW EXECUTE FUNCTION public.touch_updated_at();
-- No two scheduled exams of the same category + institution may overlap in time.
ALTER TABLE exams ADD CONSTRAINT exams_no_overlap EXCLUDE USING gist (
  category_slug WITH =, (coalesce(institution_code, '')) WITH =, tstzrange(opens_at, closes_at) WITH &&
) WHERE (status IN ('scheduled', 'live'));

CREATE TABLE exam_sections (
  exam_id   uuid NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  position  smallint NOT NULL,
  title     text NOT NULL,
  PRIMARY KEY (exam_id, position)
);
-- A fixed paper. version is pinned when the exam is published (the approved version at that moment).
CREATE TABLE exam_items (
  exam_id      uuid NOT NULL REFERENCES exams(id) ON DELETE CASCADE,
  position     smallint NOT NULL CHECK (position >= 1),
  section_pos  smallint NOT NULL,
  question_id  uuid NOT NULL REFERENCES questions(id),
  version      integer,
  PRIMARY KEY (exam_id, position),
  UNIQUE (exam_id, question_id),
  FOREIGN KEY (exam_id, section_pos) REFERENCES exam_sections(exam_id, position),
  FOREIGN KEY (question_id, version) REFERENCES question_versions(question_id, version)
);
CREATE INDEX exam_items_question ON exam_items (question_id, version);
CREATE INDEX exam_items_section ON exam_items (exam_id, section_pos);

CREATE TABLE exam_incidents (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  exam_id      uuid NOT NULL REFERENCES exams(id),
  kind         text NOT NULL CHECK (kind IN ('leak', 'wrong_key', 'outage', 'cheating', 'other')),
  severity     text NOT NULL CHECK (severity IN ('low', 'medium', 'high')),
  description  text NOT NULL CHECK (length(description) BETWEEN 3 AND 2000),
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
  status_note  text,
  reported_by  uuid NOT NULL,
  updated_by   uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX exam_incidents_exam ON exam_incidents (exam_id);
CREATE INDEX exam_incidents_open ON exam_incidents (created_at DESC) WHERE status <> 'resolved';
CREATE TABLE exam_reschedules (
  exam_id        uuid NOT NULL REFERENCES exams(id),
  version        integer NOT NULL,
  opens_before   timestamptz NOT NULL,
  closes_before  timestamptz NOT NULL,
  opens_after    timestamptz NOT NULL,
  closes_after   timestamptz NOT NULL,
  reason         text NOT NULL,
  actor_id       uuid NOT NULL,
  at             timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (exam_id, version)
);
