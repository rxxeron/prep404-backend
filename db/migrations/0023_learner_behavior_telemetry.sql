-- 0023: First-party per-learner interaction & behavior telemetry (app open time, screen time,
-- per-question answering time, option switches, skips, exam & AI tutor interactions).

SET search_path = progress, public;

CREATE TABLE IF NOT EXISTS progress.learner_behavior_events (
  id           bigserial PRIMARY KEY,
  user_id      uuid NOT NULL,
  session_id   text NOT NULL DEFAULT '',
  event_name   text NOT NULL CHECK (char_length(event_name) BETWEEN 1 AND 80),
  screen_name  text,
  platform     text NOT NULL DEFAULT 'web' CHECK (platform IN ('android', 'ios', 'web', 'desktop', 'unknown')),
  duration_ms  integer CHECK (duration_ms IS NULL OR (duration_ms >= 0 AND duration_ms <= 86400000)),
  question_id  uuid,
  subject_code text,
  topic_id     integer,
  properties   jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  received_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS learner_behavior_events_user_time_idx
  ON progress.learner_behavior_events (user_id, occurred_at DESC);

CREATE INDEX IF NOT EXISTS learner_behavior_events_name_time_idx
  ON progress.learner_behavior_events (event_name, occurred_at DESC);
