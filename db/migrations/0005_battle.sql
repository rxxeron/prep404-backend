-- battle: only finished matches are stored; live match state is in memory/Redis.
SET search_path = battle, public;

CREATE TABLE formats (                                -- copy of content blueprints (blueprint.published)
  code              text PRIMARY KEY,
  version           integer NOT NULL,
  name              text NOT NULL,
  institution_code  text,
  unit_code         text,
  sections          jsonb NOT NULL,                   -- [{"subjectCode":"physics","count":3}]
  is_active         boolean NOT NULL
);
INSERT INTO formats VALUES ('open', 1, 'Open battle', NULL, NULL, '[]', true);   -- the format of an unformatted queue/room

CREATE TABLE question_versions (                      -- copy of approved versions; the pool is is_current ones
  question_id     uuid NOT NULL,
  version         integer NOT NULL,
  subject_code    text NOT NULL,
  difficulty      text NOT NULL,
  stem            text NOT NULL,
  options         jsonb NOT NULL,
  correct_option  smallint NOT NULL CHECK (correct_option BETWEEN 1 AND 6),
  is_current      boolean NOT NULL DEFAULT true,
  PRIMARY KEY (question_id, version)
);
CREATE UNIQUE INDEX battle_qv_one_current ON question_versions (question_id) WHERE is_current;
CREATE INDEX battle_q_pick ON question_versions (subject_code, difficulty) WHERE is_current;

CREATE TABLE reserved_questions (                     -- in an exam that has not closed: never used in battle
  exam_id      uuid NOT NULL,
  question_id  uuid NOT NULL,
  closes_at    timestamptz NOT NULL,
  PRIMARY KEY (exam_id, question_id)
);
CREATE INDEX reserved_questions_q ON reserved_questions (question_id, closes_at);
CREATE TABLE exam_marks (                             -- newest exam version applied, and whether it was cancelled
  exam_id    uuid PRIMARY KEY,
  version    integer NOT NULL,
  cancelled  boolean NOT NULL DEFAULT false
);
CREATE TABLE question_withdrawals (                   -- newest withdrawn version: a late approval of it never becomes current
  question_id  uuid PRIMARY KEY,
  version      integer NOT NULL
);

CREATE TABLE matches (
  id           uuid PRIMARY KEY,
  format_code  text NOT NULL REFERENCES formats(code),
  mode         text NOT NULL CHECK (mode IN ('queue', 'room')),
  room_pin     text,
  rounds       smallint NOT NULL CHECK (rounds BETWEEN 1 AND 50),
  started_at   timestamptz NOT NULL,
  finished_at  timestamptz NOT NULL,
  outcome      text NOT NULL CHECK (outcome IN ('completed', 'abandoned', 'voided')),
  CHECK (finished_at >= started_at)
);
CREATE INDEX matches_format ON matches (format_code, finished_at DESC);
CREATE TABLE match_players (
  match_id       uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id        uuid NOT NULL,
  placement      smallint NOT NULL,
  score          integer NOT NULL,
  rating_before  integer NOT NULL,
  rating_after   integer NOT NULL,
  PRIMARY KEY (match_id, user_id)
);
CREATE INDEX match_players_user ON match_players (user_id, match_id);
CREATE TABLE match_rounds (
  match_id     uuid NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  round        smallint NOT NULL CHECK (round >= 1),
  question_id  uuid NOT NULL,
  version      integer NOT NULL,
  PRIMARY KEY (match_id, round),
  FOREIGN KEY (question_id, version) REFERENCES question_versions(question_id, version)
);
CREATE INDEX match_rounds_question ON match_rounds (question_id, version);
CREATE TABLE round_answers (
  match_id   uuid NOT NULL,
  round      smallint NOT NULL,
  user_id    uuid NOT NULL,
  chosen     smallint NOT NULL CHECK (chosen BETWEEN 0 AND 6),   -- 0 = no answer
  answer_ms  integer NOT NULL CHECK (answer_ms >= 0),
  PRIMARY KEY (match_id, round, user_id),
  FOREIGN KEY (match_id, round) REFERENCES match_rounds(match_id, round) ON DELETE CASCADE,
  FOREIGN KEY (match_id, user_id) REFERENCES match_players(match_id, user_id) ON DELETE CASCADE
);
CREATE INDEX round_answers_player ON round_answers (match_id, user_id);

CREATE TABLE ratings (                                -- Elo per format: medical and engineering ratings don't mix
  user_id      uuid NOT NULL,
  format_code  text NOT NULL REFERENCES formats(code),
  rating       integer NOT NULL DEFAULT 1000,
  matches      integer NOT NULL DEFAULT 0,
  wins         integer NOT NULL DEFAULT 0,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, format_code)
);
CREATE INDEX ratings_format_rank ON ratings (format_code, rating DESC);

CREATE TABLE match_reports (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id     uuid NOT NULL REFERENCES matches(id),
  reporter_id  uuid NOT NULL,
  reported_id  uuid NOT NULL,
  reason       text NOT NULL CHECK (reason IN ('cheating', 'abuse', 'name', 'other')),
  note         text,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_review', 'resolved', 'dismissed')),
  review_note  text,
  reviewed_by  uuid,
  reviewed_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (match_id, reporter_id, reported_id),
  CHECK (reporter_id <> reported_id)
);
CREATE INDEX match_reports_open ON match_reports (created_at) WHERE status IN ('open', 'in_review');
