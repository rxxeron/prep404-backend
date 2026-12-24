-- 0045: milestone maps, checks and rechecks (phases 4 and 5 of "Plan milestones").
--   content     staff write and approve the map of an exam: 4 to 8 milestones, each a group of topics
--   assessment  the checks, drawn from the questions held back for them
--   progress    each learner's state per milestone
INSERT INTO identity.app_config (key, value, is_public) VALUES ('learning.checks', '{"perTopic": 2, "min": 15, "max": 25, "testOutPerTopic": 4, "recheckMax": 10, "recoveryPerTopic": 5,
  "secondsPerQuestion": 60, "topicFloor": 0.5, "slip": 0.6, "tooFastShare": 0.2, "retakeHours": 24, "retakeAnswers": 10, "recheckDays": [7, 21, 45], "minTrust": 1, "englishOnly": true}', false) ON CONFLICT (key) DO NOTHING;
INSERT INTO assessment.settings SELECT key, value, revision FROM identity.app_config WHERE key = 'learning.checks' ON CONFLICT (key) DO NOTHING;
INSERT INTO progress.settings SELECT key, value, revision FROM identity.app_config WHERE key = 'learning.checks' ON CONFLICT (key) DO NOTHING;
INSERT INTO billing.settings SELECT key, value, revision FROM identity.app_config WHERE key = 'learning.checks' ON CONFLICT (key) DO NOTHING;

CREATE TABLE content.milestone_maps (
  blueprint_code  text PRIMARY KEY REFERENCES content.blueprints(code) ON DELETE CASCADE,
  version         integer NOT NULL DEFAULT 1,
  milestones      jsonb NOT NULL,                   -- [{"id": "m1", "title": {"en": "", "bn": ""}, "topicIds": [1, 2]}]
  approved        integer,                          -- the version learners have; NULL = none yet
  updated_by      uuid NOT NULL,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE assessment.milestone_maps (blueprint_code text PRIMARY KEY, version integer NOT NULL, milestones jsonb NOT NULL);
CREATE TABLE progress.milestone_maps (LIKE assessment.milestone_maps INCLUDING ALL);

CREATE TABLE progress.milestone_states (
  user_id         uuid NOT NULL,
  blueprint_code  text NOT NULL,
  milestone_id    text NOT NULL,
  state           text NOT NULL CHECK (state IN ('building', 'ready', 'done', 'needs_review')),
  weak_topics     integer[] NOT NULL DEFAULT '{}',
  done_at         timestamptz,                      -- stays when it needs review: progress is never taken away
  rechecks        smallint NOT NULL DEFAULT 0,
  recheck_at      timestamptz,
  updated_at      timestamptz NOT NULL,
  PRIMARY KEY (user_id, blueprint_code, milestone_id)
);
CREATE TABLE assessment.milestone_states (            -- what a check needs to know (from milestone.state)
  user_id uuid NOT NULL, blueprint_code text NOT NULL, milestone_id text NOT NULL, state text NOT NULL, weak_topics integer[] NOT NULL, recheck_at timestamptz, at timestamptz NOT NULL,
  PRIMARY KEY (user_id, blueprint_code, milestone_id)
);
CREATE TABLE assessment.milestone_checks (
  id              uuid PRIMARY KEY,
  user_id         uuid NOT NULL,
  blueprint_code  text NOT NULL,
  milestone_id    text NOT NULL,
  mode            text NOT NULL CHECK (mode IN ('check', 'test_out', 'recheck', 'recovery')),
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'graded', 'void')),
  result          jsonb,
  started_at      timestamptz NOT NULL,
  deadline_at     timestamptz NOT NULL,
  graded_at       timestamptz
);
CREATE UNIQUE INDEX milestone_checks_one_open ON assessment.milestone_checks (user_id) WHERE status = 'open';
CREATE INDEX milestone_checks_user ON assessment.milestone_checks (user_id, blueprint_code, milestone_id, started_at DESC);
CREATE TABLE assessment.milestone_check_items (
  check_id     uuid NOT NULL REFERENCES assessment.milestone_checks(id) ON DELETE CASCADE,
  position     smallint NOT NULL,
  question_id  uuid NOT NULL,
  version      integer NOT NULL,
  chosen       smallint,
  answer_ms    integer,
  PRIMARY KEY (check_id, position),
  FOREIGN KEY (question_id, version) REFERENCES assessment.question_versions(question_id, version)
);
ALTER TABLE progress.first_answers DROP CONSTRAINT first_answers_source_check, ADD CONSTRAINT first_answers_source_check CHECK (source IN ('start_test', 'practice', 'attempt', 'check'));

CREATE OR REPLACE VIEW assessment.seen_questions AS
  SELECT s.user_id, i.question_id, s.started_at at, 'practice' place, s.id ref FROM assessment.practice_items i JOIN assessment.practice_sessions s ON s.id = i.session_id
  UNION ALL SELECT a.user_id, p.question_id, a.started_at, 'exam', a.id FROM assessment.attempt_papers p JOIN assessment.attempts a ON a.id = p.attempt_id AND a.started_at = p.started_at
  UNION ALL SELECT a.user_id, p.question_id, a.started_at, 'exam', a.id FROM assessment.exam_items p JOIN assessment.attempts a ON a.exam_id = p.exam_id AND a.exam_version = p.exam_version
  UNION ALL SELECT t.user_id, i.question_id, t.started_at, 'start_test', t.id FROM assessment.start_test_items i JOIN assessment.start_tests t ON t.id = i.test_id
  UNION ALL SELECT user_id, question_id, at, 'hint', NULL::uuid FROM assessment.hint_reveals
  UNION ALL SELECT user_id, question_id, at, place, NULL::uuid FROM assessment.shown_elsewhere
  UNION ALL SELECT c.user_id, i.question_id, c.started_at, 'check', c.id FROM assessment.milestone_check_items i JOIN assessment.milestone_checks c ON c.id = i.check_id;
