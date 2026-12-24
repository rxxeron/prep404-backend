-- 0041: question families and held-back check questions (phase 1 of "Plan milestones"). The services work the families out themselves
-- (services/assessment/src/families.ts), after a deploy and every night. No question is changed or deleted.
INSERT INTO identity.app_config (key, value, is_public) VALUES
  ('learning.pools', '{"checkShare": 0.2, "minFamilies": 60, "similarity": 0.6}', false) ON CONFLICT (key) DO NOTHING;
INSERT INTO assessment.settings (key, value, revision) SELECT key, value, revision FROM identity.app_config WHERE key = 'learning.pools' ON CONFLICT (key) DO NOTHING;
INSERT INTO progress.settings (key, value, revision) SELECT key, value, revision FROM identity.app_config WHERE key = 'learning.pools' ON CONFLICT (key) DO NOTHING;
INSERT INTO billing.settings (key, value, revision) SELECT key, value, revision FROM identity.app_config WHERE key = 'learning.pools' ON CONFLICT (key) DO NOTHING;

CREATE TABLE assessment.question_families (
  question_id   uuid PRIMARY KEY,
  family_id     uuid NOT NULL,                      -- the smallest question id in it
  topic_id      integer NOT NULL,
  pool          text NOT NULL DEFAULT 'practice' CHECK (pool IN ('practice', 'check')),
  key_conflict  boolean NOT NULL DEFAULT false      -- copies of the same question say different answers: at least one is wrong
);
CREATE INDEX question_families_family ON assessment.question_families (family_id);
CREATE INDEX question_families_check ON assessment.question_families (question_id) WHERE pool = 'check';
-- battle keeps its own bank, so it is told which questions are held back
CREATE TABLE battle.held_questions (question_id uuid PRIMARY KEY);
