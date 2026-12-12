-- community: study circles (weekly board, peers near your level, live 1v1 challenges) and human mentor requests.
-- Learners are often minors: peers see first name + initial, level band and weekly points only; no learner-to-learner
-- chat; contact details are refused in learner text and redacted in mentor text.
SET search_path = community, public;

CREATE TABLE learners (                                -- copy: names (identity), rating (battle), activity
  user_id         uuid PRIMARY KEY,
  display_name    text NOT NULL DEFAULT 'Learner',
  rating          integer NOT NULL DEFAULT 1000,
  last_active_at  timestamptz
);
CREATE TABLE deleted_learners (                        -- tombstones: a late event never recreates a deleted learner
  user_id     uuid PRIMARY KEY,
  deleted_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE circles (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug         text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9-]{3,60}$'),
  name         text NOT NULL,
  name_bn      text,
  track        text NOT NULL CHECK (track IN ('engineering', 'medical', 'du_science', 'du_business', 'du_arts', 'private_university', 'hsc')),
  level_band   text NOT NULL CHECK (level_band IN ('foundation', 'core', 'advanced')),
  description  text,
  is_active    boolean NOT NULL DEFAULT true,
  created_by   uuid NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE circle_members (
  circle_id  uuid NOT NULL REFERENCES circles(id),
  user_id    uuid NOT NULL REFERENCES learners(user_id) ON DELETE CASCADE,
  joined_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (circle_id, user_id)
);
CREATE INDEX circle_members_user ON circle_members (user_id);
CREATE TABLE weekly_points (                           -- correct answers (exams + practice) per Dhaka week from Saturday
  user_id     uuid NOT NULL REFERENCES learners(user_id) ON DELETE CASCADE,
  week_start  date NOT NULL,
  points      integer NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, week_start)
);
CREATE TABLE challenges (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  circle_id     uuid NOT NULL REFERENCES circles(id),
  from_user_id  uuid NOT NULL REFERENCES learners(user_id) ON DELETE CASCADE,
  to_user_id    uuid NOT NULL REFERENCES learners(user_id) ON DELETE CASCADE,
  room_pin      text NOT NULL CHECK (room_pin ~ '^\d{6}$'),
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'declined')),
  created_at    timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  responded_at  timestamptz,
  CHECK (from_user_id <> to_user_id)
);
CREATE INDEX challenges_circle ON challenges (circle_id);
CREATE INDEX challenges_to ON challenges (to_user_id, created_at DESC);
CREATE INDEX challenges_from ON challenges (from_user_id, created_at DESC);
CREATE TABLE mentor_requests (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  learner_id       uuid NOT NULL REFERENCES learners(user_id) ON DELETE CASCADE,
  subject          text NOT NULL,
  question_id      uuid,
  language         text NOT NULL DEFAULT 'bn' CHECK (language IN ('bn', 'en')),
  context          jsonb NOT NULL DEFAULT '{}',
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'claimed', 'answered', 'closed')),
  mentor_id        uuid,
  learner_rating   smallint CHECK (learner_rating BETWEEN 1 AND 5),
  learner_comment  text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mentor_requests_queue ON mentor_requests (status, created_at) WHERE status IN ('open', 'claimed');
CREATE INDEX mentor_requests_learner ON mentor_requests (learner_id, created_at DESC);
CREATE TABLE mentor_messages (
  id           bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id   uuid NOT NULL REFERENCES mentor_requests(id) ON DELETE CASCADE,
  author_type  text NOT NULL CHECK (author_type IN ('learner', 'mentor')),
  author_id    uuid NOT NULL,
  body         text NOT NULL,
  at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mentor_messages_request ON mentor_messages (request_id, id);
