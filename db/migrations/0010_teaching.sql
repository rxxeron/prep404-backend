-- community: teachers (classes + assignments) and mentors as approved educators.
--
-- Learners are often minors, so:
--   * a teacher sees a student only while the student is an active member of the teacher's class, and only what the
--     student agreed to share when joining (agreed_at); leaving or being removed deletes that class's results;
--   * students join only with the class code; a teacher can't add anyone;
--   * teachers and mentors are approved by staff before they can act, and can be suspended.
SET search_path = community, public;

CREATE TABLE educators (                               -- one row per user and role; staff decide every change
  user_id       uuid NOT NULL,
  role          text NOT NULL CHECK (role IN ('teacher', 'mentor')),
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'suspended')),
  display_name  text NOT NULL CHECK (length(display_name) BETWEEN 2 AND 80),
  institution   text CHECK (length(institution) <= 120),
  subjects      text[] NOT NULL DEFAULT '{}' CHECK (cardinality(subjects) <= 12),
  languages     text[] NOT NULL DEFAULT '{bn}' CHECK (languages <@ ARRAY['bn', 'en']::text[] AND cardinality(languages) >= 1),
  bio           text CHECK (length(bio) <= 1000),
  applied_at    timestamptz NOT NULL DEFAULT now(),
  decided_by    uuid,
  decided_at    timestamptz,
  decision_reason text CHECK (length(decision_reason) <= 500),
  PRIMARY KEY (user_id, role),
  CHECK ((status = 'pending') = (decided_at IS NULL))
);
CREATE INDEX educators_queue ON educators (status, applied_at) WHERE status = 'pending';

CREATE TABLE classes (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  teacher_id   uuid NOT NULL,
  teacher_role text NOT NULL DEFAULT 'teacher' CHECK (teacher_role = 'teacher'),
  name         text NOT NULL CHECK (length(name) BETWEEN 2 AND 80),
  subject      text CHECK (length(subject) <= 60),
  track        text CHECK (track IN ('engineering', 'medical', 'du_science', 'du_business', 'du_arts', 'private_university', 'hsc')),
  join_code    text NOT NULL UNIQUE CHECK (join_code ~ '^[A-HJ-NP-Z2-9]{8}$'),   -- no 0/O/1/I: read aloud in class
  is_archived  boolean NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  archived_at  timestamptz,
  FOREIGN KEY (teacher_id, teacher_role) REFERENCES educators (user_id, role),
  CHECK (is_archived = (archived_at IS NOT NULL))
);
CREATE INDEX classes_teacher ON classes (teacher_id, teacher_role) WHERE NOT is_archived;

CREATE TABLE class_members (
  class_id    uuid NOT NULL REFERENCES classes(id),
  learner_id  uuid NOT NULL REFERENCES learners(user_id) ON DELETE CASCADE,
  status      text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'left', 'removed')),
  agreed_at   timestamptz NOT NULL,                    -- the student agreed to share this class's results with the teacher
  joined_at   timestamptz NOT NULL DEFAULT now(),
  ended_at    timestamptz,
  PRIMARY KEY (class_id, learner_id),
  CHECK ((status = 'active') = (ended_at IS NULL))
);
CREATE INDEX class_members_learner ON class_members (learner_id) WHERE status = 'active';

CREATE TABLE exam_refs (                               -- copy of exam.published / exam.cancelled: what a teacher may assign
  exam_id     uuid PRIMARY KEY,
  version     integer NOT NULL,
  title       text NOT NULL,
  opens_at    timestamptz NOT NULL,
  closes_at   timestamptz NOT NULL,
  is_cancelled boolean NOT NULL DEFAULT false
);

CREATE TABLE assignments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  class_id         uuid NOT NULL REFERENCES classes(id),
  kind             text NOT NULL CHECK (kind IN ('exam', 'topic_practice')),
  title            text NOT NULL CHECK (length(title) BETWEEN 2 AND 120),
  exam_id          uuid REFERENCES exam_refs(exam_id),
  topic_ids        integer[] CHECK (cardinality(topic_ids) BETWEEN 1 AND 20),
  question_target  integer CHECK (question_target BETWEEN 5 AND 200),
  opens_at         timestamptz NOT NULL,
  due_at           timestamptz NOT NULL,
  created_by       uuid NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  cancelled_at     timestamptz,
  CHECK (due_at > opens_at),
  CHECK ((kind = 'exam') = (exam_id IS NOT NULL)),
  CHECK ((kind = 'topic_practice') = (topic_ids IS NOT NULL AND question_target IS NOT NULL))
);
CREATE INDEX assignments_class ON assignments (class_id, due_at DESC);
CREATE INDEX assignments_exam ON assignments (exam_id) WHERE exam_id IS NOT NULL;

-- One row per student and assignment, filled from attempt.graded / practice.graded while the assignment is open.
-- exam: the first graded attempt counts. topic_practice: answers on the assigned topics add up until the target.
CREATE TABLE assignment_results (
  assignment_id  uuid NOT NULL REFERENCES assignments(id),
  learner_id     uuid NOT NULL REFERENCES learners(user_id) ON DELETE CASCADE,
  answered       integer NOT NULL DEFAULT 0 CHECK (answered >= 0),
  correct        integer NOT NULL DEFAULT 0 CHECK (correct BETWEEN 0 AND answered),
  score          numeric,                              -- exams only
  duration_ms    bigint NOT NULL DEFAULT 0,
  source_ids     uuid[] NOT NULL DEFAULT '{}',          -- attempts / practice sessions counted, so a replayed event adds nothing
  completed_at   timestamptz,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (assignment_id, learner_id)
);
CREATE INDEX assignment_results_learner ON assignment_results (learner_id);

-- business settings: this service's copy of identity.app_config (see packages/platform/src/settings.ts)
INSERT INTO identity.app_config (key, value, is_public) VALUES
  ('teaching.max_students_per_class', '200', false),
  ('teaching.max_classes_per_teacher', '20', false),
  ('teaching.max_open_assignments', '30', false)
ON CONFLICT (key) DO NOTHING;
CREATE TABLE community.settings (
  key       text PRIMARY KEY,
  value     jsonb NOT NULL,
  revision  bigint NOT NULL
);
INSERT INTO community.settings (key, value, revision) SELECT key, value, revision FROM identity.app_config WHERE key LIKE 'teaching.%';

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA community TO svc_community;
