-- 0032: the six notification switches, kept with the account instead of on one phone. No row = every switch on.
SET search_path = progress, public;

CREATE TABLE IF NOT EXISTS notification_settings (
  user_id              uuid PRIMARY KEY,
  practice_reminders   boolean NOT NULL DEFAULT true,
  streak_alerts        boolean NOT NULL DEFAULT true,
  circular_alerts      boolean NOT NULL DEFAULT true,
  exam_schedule_alerts boolean NOT NULL DEFAULT true,
  content_updates      boolean NOT NULL DEFAULT true,
  weekly_summary       boolean NOT NULL DEFAULT true,
  updated_at           timestamptz NOT NULL DEFAULT now()
);
