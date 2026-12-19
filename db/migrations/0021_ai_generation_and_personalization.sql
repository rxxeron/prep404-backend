-- ai: blueprint question generation history (7-day no-repeat), learner mistake personalization, and human handover tickets.
SET search_path = ai, public;

CREATE TABLE generated_questions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  university_code    text NOT NULL,
  subject_name       text NOT NULL,
  topic_name         text,
  difficulty         text NOT NULL DEFAULT 'medium' CHECK (difficulty IN ('easy', 'medium', 'hard')),
  stem_hash          text NOT NULL,
  stem               text NOT NULL,
  options            jsonb NOT NULL,
  explanation        text NOT NULL DEFAULT '',
  marks_per_question numeric(5,2) NOT NULL DEFAULT 1.00,
  negative_mark      numeric(5,2) NOT NULL DEFAULT 0.00,
  created_by         uuid,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX generated_questions_dedup_idx
  ON generated_questions (university_code, subject_name, stem_hash, created_at DESC);
CREATE INDEX generated_questions_recent_idx
  ON generated_questions (created_at DESC);

CREATE TABLE learner_question_exposure (
  id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id          uuid NOT NULL,
  stem_hash        text NOT NULL,
  question_ref     text,
  university_code  text,
  subject_name     text,
  seen_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX learner_exposure_window_idx
  ON learner_question_exposure (user_id, seen_at DESC);
CREATE INDEX learner_exposure_hash_idx
  ON learner_question_exposure (user_id, stem_hash, seen_at DESC);

CREATE TABLE learner_mistake_signals (
  user_id          uuid NOT NULL,
  subject_name     text NOT NULL,
  topic_name       text NOT NULL,
  university_code  text NOT NULL DEFAULT 'GENERAL',
  wrong_count      integer NOT NULL DEFAULT 1 CHECK (wrong_count >= 1),
  last_wrong_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, subject_name, topic_name, university_code)
);
CREATE INDEX learner_mistakes_user_idx
  ON learner_mistake_signals (user_id, wrong_count DESC, last_wrong_at DESC);

CREATE TABLE handover_tickets (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id  uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id          uuid NOT NULL,
  reason           text NOT NULL,
  priority         text NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal', 'high', 'urgent')),
  target_route     text NOT NULL DEFAULT '/mentors' CHECK (target_route IN ('/mentors', '/support')),
  summary          text NOT NULL,
  status           text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'claimed', 'resolved')),
  assigned_to      uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  resolved_at      timestamptz
);
CREATE INDEX handover_tickets_open_idx
  ON handover_tickets (status, priority, created_at ASC);
