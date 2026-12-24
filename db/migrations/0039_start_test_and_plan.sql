-- 0039: the starting test and the plan built from it (design "Plan milestones", demo version).
--   assessment  keeps the exam layouts it draws from, the starting tests, and its own copy of the settings
--   progress    keeps every learner's first answer to a question, how each exam's marks are spread over topics, and the plan's order
-- Every number is a setting staff can change (admin panel > Settings). No question is changed here.

-- ---------- settings ----------
INSERT INTO identity.app_config (key, value, is_public) VALUES
  ('learning.start_test', '{"institutions": ["AIUB", "AUST", "BRACU", "EWU", "IUB", "NSU", "UAP", "UIU"], "minutes": 15, "secondsPerQuestion": 55,
     "minPerSubject": 3, "maxPerSubject": 10, "stepSize": 2, "harderFrom": 0.75, "easierTo": 0.25, "minTrust": 1, "minPerLevel": 12,
     "englishOnly": true, "retakeAfterDays": 0, "perBlueprint": {}}', false),
  ('learning.plan', '{"target": 0.7, "targetPerBlueprint": {}, "close": 0.6, "building": 0.4, "milestones": 8, "halfLifeDays": 30, "tooFastMs": 3000,
     "weights": {"easy": 0.8, "medium": 1, "hard": 1.2}, "startStrength": 2, "subjectStrength": 4, "provenAnswers": 12, "provenDays": 2}', false)
ON CONFLICT (key) DO NOTHING;
INSERT INTO progress.settings (key, value, revision) SELECT key, value, revision FROM identity.app_config
  WHERE key IN ('learning.start_test', 'learning.plan') ON CONFLICT (key) DO NOTHING;
-- billing keeps a copy of every learning setting too
INSERT INTO billing.settings (key, value, revision) SELECT key, value, revision FROM identity.app_config
  WHERE key IN ('learning.start_test', 'learning.plan') ON CONFLICT (key) DO NOTHING;
CREATE TABLE assessment.settings (
  key       text PRIMARY KEY,
  value     jsonb NOT NULL,
  revision  bigint NOT NULL
);
INSERT INTO assessment.settings (key, value, revision) SELECT key, value, revision FROM identity.app_config WHERE key IN ('learning.start_test', 'learning.plan');

-- ---------- assessment: exam layouts (from blueprint.published) and starting tests ----------
CREATE TABLE assessment.blueprints (
  code              text PRIMARY KEY,
  version           integer NOT NULL,
  name              text NOT NULL,
  institution_code  text,
  unit_code         text,
  sections          jsonb NOT NULL,                 -- [{"subjectCode": "english", "count": 20}] in the exam's own order
  is_active         boolean NOT NULL,
  map_revision      integer NOT NULL DEFAULT 0,     -- grows with every exam_map.changed sent for it
  map_hash          text                            -- what was sent last, so nothing is sent twice
);
INSERT INTO assessment.blueprints (code, version, name, institution_code, unit_code, sections, is_active)
SELECT b.code, b.version, b.name, i.code, u.code, json_agg(json_build_object('subjectCode', s.code, 'count', x.count) ORDER BY x.position), b.is_active
FROM content.blueprints b JOIN content.blueprint_sections x ON x.blueprint_code = b.code JOIN content.subjects s ON s.id = x.subject_id
LEFT JOIN content.admission_units u ON u.id = b.unit_id LEFT JOIN content.institutions i ON i.id = u.institution_id
GROUP BY b.code, b.version, b.name, i.code, u.code, b.is_active;

-- How hard a question is, where somebody or something judged it. The import tagged every question "medium", and a test that gets harder
-- or easier needs more than that. Kept apart from the question, which stays as it is.
CREATE TABLE assessment.question_levels (
  question_id  uuid PRIMARY KEY,
  level        text NOT NULL CHECK (level IN ('easy', 'medium', 'hard')),
  rated_by     text NOT NULL,                       -- 'claude' (an AI) for the first ones; later a teacher, or measured from ranked answers
  at           timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE assessment.start_tests (
  id              uuid PRIMARY KEY,
  user_id         uuid NOT NULL,
  blueprint_code  text NOT NULL,
  plan            jsonb NOT NULL,                   -- [{"subjectCode": "english", "questions": 4}], fixed when the test starts
  settings        jsonb NOT NULL,                   -- the settings it started with: a change never bends a running test
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'graded', 'left')),
  result          jsonb,
  started_at      timestamptz NOT NULL,
  graded_at       timestamptz,
  CHECK ((status = 'graded') = (result IS NOT NULL AND graded_at IS NOT NULL))
);
CREATE UNIQUE INDEX start_tests_one_open ON assessment.start_tests (user_id) WHERE status = 'open';
CREATE INDEX start_tests_user ON assessment.start_tests (user_id, started_at DESC);
CREATE TABLE assessment.start_test_items (
  test_id       uuid NOT NULL REFERENCES assessment.start_tests(id) ON DELETE CASCADE,
  position      smallint NOT NULL CHECK (position >= 1),
  question_id   uuid NOT NULL,
  version       integer NOT NULL,
  subject_code  text NOT NULL,
  asked_level   text NOT NULL CHECK (asked_level IN ('easy', 'medium', 'hard')),   -- what the test wanted; the question's own tag is on its version
  chosen        smallint CHECK (chosen BETWEEN 0 AND 6),                            -- NULL = still open, 0 = "I don't know"
  answer_ms     integer CHECK (answer_ms >= 0),
  PRIMARY KEY (test_id, position),
  UNIQUE (test_id, question_id),
  FOREIGN KEY (question_id, version) REFERENCES assessment.question_versions(question_id, version)
);

-- ---------- progress ----------
-- The first answer a learner ever gave to a question. Later answers to the same one say more about memory than about knowing.
CREATE TABLE progress.first_answers (
  user_id      uuid NOT NULL,
  question_id  uuid NOT NULL,
  topic_id     integer NOT NULL,
  difficulty   text NOT NULL DEFAULT 'medium' CHECK (difficulty IN ('easy', 'medium', 'hard')),
  is_right     boolean NOT NULL,                    -- a skipped or a much too fast answer is not right
  source       text NOT NULL CHECK (source IN ('start_test', 'practice', 'attempt')),
  at           timestamptz NOT NULL,
  PRIMARY KEY (user_id, question_id)
);
CREATE INDEX first_answers_topic ON progress.first_answers (user_id, topic_id);
-- How the marks of an exam are spread over subjects and topics (assessment works it out and sends exam_map.changed).
CREATE TABLE progress.exam_maps (
  blueprint_code    text PRIMARY KEY,
  revision          integer NOT NULL,
  name              text NOT NULL,
  institution_code  text,
  sections          jsonb NOT NULL,                 -- [{"subjectCode": "english", "count": 20}]
  topics            jsonb NOT NULL,                 -- [{"topicId": 7, "subjectCode": "english", "marks": 2.5, "from": "past_papers"}]
  is_active         boolean NOT NULL
);
CREATE TABLE progress.plans (
  user_id         uuid PRIMARY KEY,
  blueprint_code  text NOT NULL,
  test_id         uuid NOT NULL,                    -- the starting test it came from
  topic_order     integer[] NOT NULL,
  moves           jsonb NOT NULL DEFAULT '{}',      -- {"<topicId>": {"from": 5, "right": 3, "asked": 8}}: what the last graded test moved
  created_at      timestamptz NOT NULL,
  updated_at      timestamptz NOT NULL
);
-- What learners answered before today, so an old question does not pass for a new one.
INSERT INTO progress.first_answers (user_id, question_id, topic_id, difficulty, is_right, source, at)
SELECT DISTINCT ON (x.user_id, x.question_id) x.user_id, x.question_id, v.topic_id, v.difficulty::text, x.chosen = v.correct_option AND x.ms >= 3000, x.source, x.at
FROM (
  SELECT s.user_id, i.question_id, i.version, s.answers[i.position] chosen, s.answer_ms[i.position] ms, 'practice' source, s.graded_at at
    FROM assessment.practice_sessions s JOIN assessment.practice_items i ON i.session_id = s.id WHERE s.status = 'graded'
  UNION ALL
  SELECT a.user_id, p.question_id, p.version, a.answers[p.position], a.answer_ms[p.position], 'attempt', a.graded_at
    FROM assessment.attempts a JOIN assessment.attempt_papers p ON p.attempt_id = a.id AND p.started_at = a.started_at WHERE a.status = 'graded' AND a.answers IS NOT NULL
  UNION ALL
  SELECT a.user_id, p.question_id, p.version, a.answers[p.position], a.answer_ms[p.position], 'attempt', a.graded_at
    FROM assessment.attempts a JOIN assessment.exam_items p ON p.exam_id = a.exam_id AND p.exam_version = a.exam_version WHERE a.status = 'graded' AND a.answers IS NOT NULL
) x JOIN assessment.question_versions v ON v.question_id = x.question_id AND v.version = x.version
WHERE x.chosen IS NOT NULL AND x.ms IS NOT NULL AND NOT EXISTS (SELECT 1 FROM progress.deleted_users d WHERE d.user_id = x.user_id)
ORDER BY x.user_id, x.question_id, x.at
ON CONFLICT DO NOTHING;
