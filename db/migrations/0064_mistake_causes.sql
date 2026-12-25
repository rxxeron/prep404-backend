-- 0064: why a learner keeps getting a topic wrong. Progress remembers which option was chosen; when a topic has enough wrong answers they go,
-- through assessment (which has the questions), to the AI service. It asks the model for the one cause behind them and keeps every step.
ALTER TABLE progress.mistake_vault ADD COLUMN chosen smallint CHECK (chosen BETWEEN 1 AND 6);   -- null: skipped, or missed before this was kept

CREATE TABLE ai.mistake_checks (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL,
  topic_id      integer NOT NULL,
  subject_code  text NOT NULL,
  items         jsonb NOT NULL,                       -- the wrong answers it looks at: question, options, right one, chosen one
  status        text NOT NULL DEFAULT 'waiting' CHECK (status IN ('waiting', 'working', 'found', 'unsure', 'failed')),
  cause         text CHECK (cause IN ('idea', 'formula', 'slip', 'misread')),
  en            text,
  bn            text,
  evidence      uuid[] NOT NULL DEFAULT '{}',         -- the questions that show the cause
  closed        uuid[] NOT NULL DEFAULT '{}',         -- those the learner has put right since
  fixed_at      timestamptz,
  denied_at     timestamptz,                          -- "This is not my problem"
  replaced_at   timestamptz,                          -- a newer check of the same topic took its place
  steps         jsonb NOT NULL DEFAULT '[]',          -- what happened, in order, for the AI at work page
  model         text,
  tokens        integer NOT NULL DEFAULT 0,
  ms            integer,
  tries         smallint NOT NULL DEFAULT 0,
  try_at        timestamptz NOT NULL DEFAULT now(),
  created_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz
);
CREATE UNIQUE INDEX mistake_checks_current ON ai.mistake_checks (user_id, topic_id) WHERE replaced_at IS NULL;
CREATE INDEX mistake_checks_queue ON ai.mistake_checks (try_at) WHERE status IN ('waiting', 'working') AND replaced_at IS NULL;
CREATE INDEX mistake_checks_newest ON ai.mistake_checks (created_at DESC);

-- accounts that are gone: a check that was on its way for one of them is dropped
CREATE TABLE ai.deleted_learners (user_id uuid PRIMARY KEY);
