-- assessment: exam runtime, practice and OMR packs. Owns attempts and grading. Questions arrive as versions
-- (question.approved, and inside exam.published), which never change, so every paper can always be re-checked.
SET search_path = assessment, public;

-- Copy of content's question versions. is_current marks the version practice and dynamic papers draw from.
CREATE TABLE question_versions (
  question_id     uuid NOT NULL,
  version         integer NOT NULL,
  topic_id        integer NOT NULL,
  subject_code    text NOT NULL,
  difficulty      text NOT NULL CHECK (difficulty IN ('easy', 'medium', 'hard')),
  passage_id      uuid,
  stem            text NOT NULL,
  options         jsonb NOT NULL,                     -- [{"pos":1,"body":"..."}] (no key)
  correct_option  smallint NOT NULL CHECK (correct_option BETWEEN 1 AND 6),
  explanation     text,
  hints           text[] NOT NULL DEFAULT '{}',
  is_current      boolean NOT NULL DEFAULT false,     -- false once withdrawn or replaced by a newer version
  PRIMARY KEY (question_id, version)
);
CREATE UNIQUE INDEX question_versions_one_current ON question_versions (question_id) WHERE is_current;
CREATE INDEX question_versions_pick ON question_versions (subject_code, topic_id, difficulty) WHERE is_current;

CREATE TABLE exam_projection (
  exam_id            uuid PRIMARY KEY,
  version            integer NOT NULL,
  slug               text NOT NULL,
  title              text NOT NULL,
  category_slug      text NOT NULL,
  institution_code   text,
  blueprint_code     text,                            -- set = dynamic paper
  is_ranked          boolean NOT NULL,
  is_public          boolean NOT NULL DEFAULT false,
  max_attempts       smallint NOT NULL,
  status             text NOT NULL CHECK (status IN ('scheduled', 'live', 'closed', 'cancelled')),
  opens_at           timestamptz NOT NULL,
  closes_at          timestamptz NOT NULL,
  duration_sec       integer NOT NULL,
  marks_per_correct  numeric(4,2) NOT NULL,
  negative_mark      numeric(4,2) NOT NULL,
  item_count         smallint NOT NULL CHECK (item_count BETWEEN 1 AND 300),
  shuffle_options    boolean NOT NULL,
  dynamic_sections   jsonb                            -- [{"subjectCode":"physics","count":30}]
);
CREATE INDEX exam_projection_window ON exam_projection (closes_at, opens_at) WHERE status IN ('scheduled', 'live');
CREATE INDEX exam_projection_public_slug ON exam_projection (slug) WHERE is_public;

-- A fixed exam's paper per published exam version: exact question versions, in order. Rows are never replaced, so an
-- attempt's paper is (exam_id, exam_version) and needs no copy of its own.
-- Grading settings per published exam version: an attempt is graded with the version it started on, even after a
-- reschedule publishes a newer one.
CREATE TABLE exam_versions (
  exam_id            uuid NOT NULL,
  version            integer NOT NULL,
  marks_per_correct  numeric(4,2) NOT NULL,
  negative_mark      numeric(4,2) NOT NULL,
  item_count         smallint NOT NULL CHECK (item_count BETWEEN 1 AND 300),
  dynamic            boolean NOT NULL,
  PRIMARY KEY (exam_id, version)
);
-- A cancellation outlives late deliveries: a publication of this or an older version arriving afterwards is ignored.
CREATE TABLE exam_cancellations (
  exam_id     uuid PRIMARY KEY,
  version     integer NOT NULL,
  at          timestamptz NOT NULL DEFAULT now()
);
-- The newest withdrawn version per question: a late approval of that version (or an older one) never makes it current.
CREATE TABLE question_withdrawals (
  question_id  uuid PRIMARY KEY,
  version      integer NOT NULL
);

CREATE TABLE exam_items (
  exam_id       uuid NOT NULL REFERENCES exam_projection(exam_id) ON DELETE CASCADE,
  exam_version  integer NOT NULL,
  position      smallint NOT NULL,
  question_id   uuid NOT NULL,
  version       integer NOT NULL,
  PRIMARY KEY (exam_id, exam_version, position),
  FOREIGN KEY (question_id, version) REFERENCES question_versions(question_id, version)
);
CREATE INDEX exam_items_question ON exam_items (question_id, version);

CREATE TYPE attempt_status AS ENUM ('in_progress', 'submitted', 'graded', 'expired', 'voided');

-- One row per attempt; the answer vector stays on the row so a submit is a single write.
-- answers[i] is the chosen option for paper position i+1 (0 = skipped); answer_ms[i] the time on it.
CREATE TABLE attempts (
  id               uuid NOT NULL,
  exam_id          uuid NOT NULL,
  exam_version     integer NOT NULL,
  user_id          uuid NOT NULL,
  status           attempt_status NOT NULL DEFAULT 'in_progress',
  is_ranked        boolean NOT NULL DEFAULT false,
  started_at       timestamptz NOT NULL DEFAULT now(),
  deadline_at      timestamptz NOT NULL,
  submitted_at     timestamptz,
  graded_at        timestamptz,
  answers          smallint[],
  answer_ms        integer[],
  correct_count    smallint,
  wrong_count      smallint,
  skipped_count    smallint,
  score            numeric(7,2),
  idempotency_key  text,
  request_hash     bytea,
  autosaved_at     timestamptz,                   -- when answers last came from an autosave written here (Redis down)
  PRIMARY KEY (id, started_at),
  CHECK (answers IS NULL OR cardinality(answers) = cardinality(answer_ms)),
  CHECK (status <> 'graded' OR (score IS NOT NULL AND graded_at IS NOT NULL))
) PARTITION BY RANGE (started_at);
SELECT public.ensure_monthly_partitions('assessment.attempts', date_trunc('month', now())::date, 13);
CREATE INDEX attempts_user_started ON attempts (user_id, started_at DESC);
CREATE INDEX attempts_exam_rank ON attempts (exam_id, score DESC, graded_at) WHERE is_ranked AND status = 'graded';
CREATE INDEX attempts_ranked_user ON attempts (user_id) WHERE is_ranked AND status = 'graded';
CREATE INDEX attempts_open ON attempts (deadline_at) WHERE status IN ('in_progress', 'submitted');

-- A dynamic attempt's own drawn paper (fixed exams use exam_items of the attempt's exam_version), split by month.
CREATE TABLE attempt_papers (
  attempt_id   uuid NOT NULL,
  started_at   timestamptz NOT NULL,
  position     smallint NOT NULL CHECK (position >= 1),
  question_id  uuid NOT NULL,
  version      integer NOT NULL,
  PRIMARY KEY (attempt_id, started_at, position),
  FOREIGN KEY (attempt_id, started_at) REFERENCES attempts(id, started_at) ON DELETE CASCADE,
  FOREIGN KEY (question_id, version) REFERENCES question_versions(question_id, version)
) PARTITION BY RANGE (started_at);
SELECT public.ensure_monthly_partitions('assessment.attempt_papers', date_trunc('month', now())::date, 13);
CREATE INDEX attempt_papers_question ON attempt_papers (question_id, version);

-- Global rules (one ranked attempt per learner per exam, idempotency) can't be unique on a partitioned table,
-- so they live in a small unpartitioned guard table.
CREATE TABLE attempt_guards (
  attempt_id       uuid PRIMARY KEY,
  exam_id          uuid NOT NULL,
  user_id          uuid NOT NULL,
  started_at       timestamptz NOT NULL,
  is_ranked        boolean NOT NULL,
  idempotency_key  text
);
CREATE UNIQUE INDEX attempt_guards_one_ranked ON attempt_guards (exam_id, user_id) WHERE is_ranked;
CREATE UNIQUE INDEX attempt_guards_idem ON attempt_guards (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX attempt_guards_user_exam ON attempt_guards (user_id, exam_id);

CREATE TABLE attempt_integrity_signals (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  attempt_id  uuid NOT NULL,
  user_id     uuid NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('app_background', 'screen_capture', 'clock_skew', 'rapid_answers', 'multi_device')),
  detail      jsonb NOT NULL DEFAULT '{}',
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX integrity_attempt ON attempt_integrity_signals (attempt_id);

-- ---------- practice ----------
CREATE TABLE practice_sessions (
  id               uuid PRIMARY KEY,
  user_id          uuid NOT NULL,
  mode             text NOT NULL CHECK (mode IN ('topic', 'vault', 'mixed')),
  topic_ids        integer[] NOT NULL DEFAULT '{}',
  item_count       smallint NOT NULL CHECK (item_count BETWEEN 1 AND 50),
  status           text NOT NULL DEFAULT 'in_progress' CHECK (status IN ('in_progress', 'graded')),
  answers          smallint[],
  answer_ms        integer[],
  correct_count    smallint,
  wrong_count      smallint,
  skipped_count    smallint,
  idempotency_key  text,
  started_at       timestamptz NOT NULL DEFAULT now(),
  graded_at        timestamptz,
  CHECK (status <> 'graded' OR (answers IS NOT NULL AND graded_at IS NOT NULL))
);
CREATE INDEX practice_sessions_user ON practice_sessions (user_id, started_at DESC);
CREATE UNIQUE INDEX practice_sessions_idem ON practice_sessions (user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE TABLE practice_items (
  session_id   uuid NOT NULL REFERENCES practice_sessions(id) ON DELETE CASCADE,
  position     smallint NOT NULL CHECK (position >= 1),
  question_id  uuid NOT NULL,
  version      integer NOT NULL,
  chosen       smallint CHECK (chosen BETWEEN 1 AND 6),   -- set when answered one at a time (instant feedback); then fixed
  answer_ms    integer CHECK (answer_ms >= 0),
  PRIMARY KEY (session_id, position),
  FOREIGN KEY (question_id, version) REFERENCES question_versions(question_id, version)
);
CREATE INDEX practice_items_question ON practice_items (question_id, version);

CREATE TABLE hint_reveals (
  user_id      uuid NOT NULL,
  question_id  uuid NOT NULL,
  version      integer NOT NULL,
  level        smallint NOT NULL CHECK (level BETWEEN 1 AND 5),
  at           timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, question_id, level),
  FOREIGN KEY (question_id, version) REFERENCES question_versions(question_id, version)
);
CREATE INDEX hint_reveals_question ON hint_reveals (question_id, version);

-- ---------- printable OMR packs (closed fixed exams only) ----------
CREATE TABLE omr_packs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code               text NOT NULL UNIQUE CHECK (code ~ '^P404-[A-HJ-NP-Z2-9]{6}$'),
  exam_id            uuid NOT NULL REFERENCES exam_projection(exam_id),
  user_id            uuid NOT NULL,
  title              text NOT NULL,
  set_label          text NOT NULL,
  marks_per_correct  numeric(4,2) NOT NULL,
  negative_mark      numeric(4,2) NOT NULL,
  duration_sec       integer NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX omr_packs_user ON omr_packs (user_id, created_at DESC);
CREATE INDEX omr_packs_exam ON omr_packs (exam_id);
CREATE TABLE omr_pack_items (
  pack_id       uuid NOT NULL REFERENCES omr_packs(id) ON DELETE CASCADE,
  number        smallint NOT NULL CHECK (number >= 1),
  question_id   uuid NOT NULL,
  version       integer NOT NULL,
  option_order  smallint[] NOT NULL,                  -- printed order of the original option positions (A, B, C, ...)
  PRIMARY KEY (pack_id, number),
  FOREIGN KEY (question_id, version) REFERENCES question_versions(question_id, version)
);
CREATE INDEX omr_pack_items_question ON omr_pack_items (question_id, version);
CREATE TABLE omr_attempts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  pack_id         uuid NOT NULL REFERENCES omr_packs(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL,
  answers         text[] NOT NULL,                    -- printed letters; '' = blank
  correct_count   smallint NOT NULL,
  wrong_count     smallint NOT NULL,
  skipped_count   smallint NOT NULL,
  score           numeric(7,2) NOT NULL,
  time_spent_min  smallint,
  notes           text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX omr_attempts_pack ON omr_attempts (pack_id, created_at DESC);
CREATE INDEX omr_attempts_user ON omr_attempts (user_id, created_at DESC);

-- ---------- reports and names ----------
CREATE TABLE question_reports (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL,
  question_id  uuid NOT NULL,
  version      integer NOT NULL,
  exam_id      uuid,
  reason       text NOT NULL CHECK (reason IN ('wrong_key', 'typo', 'unclear', 'out_of_syllabus', 'duplicate', 'other')),
  note         text CHECK (length(note) <= 1000),
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'rejected')),
  resolution   text,
  resolved_by  uuid,
  resolved_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, question_id, version),            -- one report per version seen: a new version can be reported again
  FOREIGN KEY (question_id, version) REFERENCES question_versions(question_id, version)
);
CREATE INDEX question_reports_question ON question_reports (question_id, version);
CREATE INDEX question_reports_open ON question_reports (question_id) WHERE status = 'open';
CREATE INDEX question_reports_user ON question_reports (user_id, created_at DESC);

CREATE TABLE learner_names (                          -- copy of identity profile names, for leaderboards
  user_id       uuid PRIMARY KEY,
  display_name  text NOT NULL,
  is_guest      boolean NOT NULL DEFAULT false,
  updated_at    timestamptz NOT NULL DEFAULT now()
);
