-- progress: everything derived from what the learner did. Logs that only grow are split by month and archived,
-- except learner_events: they exist only while analytics consent is on and are deleted when it is withdrawn.
SET search_path = progress, public;

CREATE TABLE consent_state (                          -- copy of the identity consent ledger's latest analytics row
  user_id         uuid PRIMARY KEY,
  policy_version  text NOT NULL,
  analytics       boolean NOT NULL,
  at              timestamptz NOT NULL,
  revision        bigint NOT NULL DEFAULT 0           -- identity ledger position; a lower one arriving late is ignored
);

CREATE TABLE learner_stats (
  user_id             uuid PRIMARY KEY,
  xp_total            bigint NOT NULL DEFAULT 0 CHECK (xp_total >= 0),
  current_streak      integer NOT NULL DEFAULT 0,
  longest_streak      integer NOT NULL DEFAULT 0,
  last_active_day     date,                           -- Asia/Dhaka calendar day
  streak_freezes      smallint NOT NULL DEFAULT 0 CHECK (streak_freezes BETWEEN 0 AND 3),
  attempts_graded     integer NOT NULL DEFAULT 0,
  questions_answered  bigint NOT NULL DEFAULT 0,
  questions_correct   bigint NOT NULL DEFAULT 0,
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE daily_activity (
  user_id    uuid NOT NULL,
  day        date NOT NULL,
  questions  integer NOT NULL DEFAULT 0,
  correct    integer NOT NULL DEFAULT 0,
  seconds    integer NOT NULL DEFAULT 0,
  xp         integer NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);
-- XP ledger: a source awards XP once, so (user, reason, source) stays globally unique; that rule needs an
-- unpartitioned table. It is append-only and archived by export, not by detaching months.
CREATE TABLE xp_ledger (
  id         bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    uuid NOT NULL,
  amount     integer NOT NULL CHECK (amount <> 0),
  reason     text NOT NULL CHECK (reason IN ('attempt', 'practice', 'battle', 'streak_bonus', 'league_reward', 'admin_adjust')),
  source_id  uuid NOT NULL,                            -- attempt / session / match / league id
  at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, reason, source_id)
);
CREATE INDEX xp_ledger_user_at ON xp_ledger (user_id, at DESC);
CREATE INDEX xp_ledger_at ON xp_ledger (at);
CREATE TRIGGER xp_ledger_append_only BEFORE UPDATE ON xp_ledger FOR EACH ROW EXECUTE FUNCTION public.forbid_change();

CREATE TABLE leagues (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tier        smallint NOT NULL CHECK (tier BETWEEN 1 AND 7),
  week_start  date NOT NULL,                           -- Sunday, Asia/Dhaka
  cohort      smallint NOT NULL,                       -- groups of ≤ 50
  closed_at   timestamptz,
  UNIQUE (tier, week_start, cohort)
);
CREATE TABLE league_memberships (
  league_id   uuid NOT NULL REFERENCES leagues(id),
  user_id     uuid NOT NULL,
  week_start  date NOT NULL,
  weekly_xp   integer NOT NULL DEFAULT 0,
  PRIMARY KEY (league_id, user_id),
  UNIQUE (user_id, week_start)
);
CREATE INDEX league_rank ON league_memberships (league_id, weekly_xp DESC);
CREATE TABLE league_results (
  league_id  uuid NOT NULL REFERENCES leagues(id),
  user_id    uuid NOT NULL,
  rank       smallint NOT NULL,
  movement   text NOT NULL CHECK (movement IN ('promoted', 'stayed', 'demoted')),
  PRIMARY KEY (league_id, user_id)
);

CREATE TABLE topic_mastery (
  user_id     uuid NOT NULL,
  topic_id    integer NOT NULL,
  seen        integer NOT NULL DEFAULT 0,
  correct     integer NOT NULL DEFAULT 0,
  ewma        real NOT NULL DEFAULT 0 CHECK (ewma BETWEEN 0 AND 1),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, topic_id)
);
-- the learner's daily goal (minutes of study) and an optional daily reminder, in Asia/Dhaka local time
CREATE TABLE learner_goals (
  user_id        uuid PRIMARY KEY,
  daily_minutes  smallint NOT NULL CHECK (daily_minutes BETWEEN 5 AND 180),
  reminder_at    time,                                  -- null = no reminder
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX learner_goals_reminder ON learner_goals (reminder_at) WHERE reminder_at IS NOT NULL;
CREATE TABLE fsrs_cards (
  user_id      uuid NOT NULL,
  question_id  uuid NOT NULL,
  stability    real NOT NULL,
  difficulty   real NOT NULL,
  reps         integer NOT NULL DEFAULT 0,
  lapses       integer NOT NULL DEFAULT 0,
  last_review  timestamptz NOT NULL,
  due_at       timestamptz NOT NULL,
  version      integer NOT NULL,                       -- the version last missed or reviewed
  source       text NOT NULL CHECK (source IN ('attempt', 'practice')),   -- where the first mistake happened
  created_at   timestamptz NOT NULL,                   -- when that mistake was graded
  PRIMARY KEY (user_id, question_id)
);
CREATE INDEX fsrs_due ON fsrs_cards (user_id, due_at);
CREATE TABLE mistake_vault (
  user_id      uuid NOT NULL,
  question_id  uuid NOT NULL,
  version      integer NOT NULL,                       -- the version the learner got wrong (latest occurrence)
  topic_id     integer NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('wrong', 'skipped')),
  times        integer NOT NULL DEFAULT 1,
  last_at      timestamptz NOT NULL DEFAULT now(),
  resolved_at  timestamptz,
  graded_at    timestamptz,                            -- grading time of the newest result applied; older ones only count
  PRIMARY KEY (user_id, question_id)
);
CREATE INDEX vault_open ON mistake_vault (user_id, last_at DESC) WHERE resolved_at IS NULL;
CREATE INDEX vault_open_topic ON mistake_vault (user_id, topic_id) WHERE resolved_at IS NULL;
CREATE TABLE question_stats (                          -- per version: fixing a confusing question starts fresh
  question_id    uuid NOT NULL,
  version        integer NOT NULL,
  attempts       bigint NOT NULL DEFAULT 0,
  correct        bigint NOT NULL DEFAULT 0,
  skipped        bigint NOT NULL DEFAULT 0,
  option_counts  bigint[] NOT NULL DEFAULT '{0,0,0,0,0,0}',
  total_ms       bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (question_id, version)
);

CREATE TABLE device_tokens (
  token        text PRIMARY KEY,
  user_id      uuid NOT NULL,
  platform     text NOT NULL CHECK (platform IN ('android', 'ios', 'web')),
  app_version  text,
  is_active    boolean NOT NULL DEFAULT true,
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX device_tokens_user ON device_tokens (user_id) WHERE is_active;
CREATE TABLE notifications (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL,
  kind          text NOT NULL,
  title         text NOT NULL,
  body          text NOT NULL,
  target_route  text,
  external_url  text CHECK (external_url IS NULL OR external_url ~ '^https://'),
  dedupe_key    text,
  read_at       timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, dedupe_key)
);
CREATE INDEX notifications_inbox ON notifications (user_id, created_at DESC);
CREATE INDEX notifications_unread ON notifications (user_id) WHERE read_at IS NULL;
CREATE INDEX notifications_created ON notifications (created_at);
-- delivery tracking: one row per (notification, event, action); split by month and archived
CREATE SEQUENCE notification_events_id_seq;
CREATE TABLE notification_events (
  id               bigint NOT NULL DEFAULT nextval('progress.notification_events_id_seq'),
  notification_id  uuid NOT NULL,
  user_id          uuid NOT NULL,
  event            text NOT NULL CHECK (event IN ('delivered', 'impression', 'tap', 'dismiss', 'action')),
  action_id        text NOT NULL DEFAULT '',
  app_state        text CHECK (app_state IN ('foreground', 'background', 'killed')),
  at               timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, at)
) PARTITION BY RANGE (at);
SELECT public.ensure_monthly_partitions('progress.notification_events', date_trunc('month', now())::date, 13);
CREATE INDEX notification_events_notification ON notification_events (notification_id, event, action_id);
-- consented analytics only; deleted when consent is withdrawn, so never archived
CREATE SEQUENCE learner_events_id_seq;
CREATE TABLE learner_events (
  id       bigint NOT NULL DEFAULT nextval('progress.learner_events_id_seq'),
  user_id  uuid NOT NULL,
  name     text NOT NULL CHECK (name IN ('app_open', 'analytics_consent_granted')),
  props    jsonb NOT NULL DEFAULT '{}',
  at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, at)
) PARTITION BY RANGE (at);
SELECT public.ensure_monthly_partitions('progress.learner_events', date_trunc('month', now())::date, 13);
CREATE INDEX learner_events_user_at ON learner_events (user_id, at DESC);

-- Tombstones: events from other services are not ordered, so a late event must not recreate a deleted learner.
CREATE TABLE deleted_users (user_id uuid PRIMARY KEY, deleted_at timestamptz NOT NULL DEFAULT now());

-- business settings: this service's copy of identity.app_config (see packages/platform/src/settings.ts)
CREATE TABLE progress.settings (
  key       text PRIMARY KEY,
  value     jsonb NOT NULL,
  revision  bigint NOT NULL
);
INSERT INTO progress.settings (key, value, revision) SELECT key, value, revision FROM identity.app_config
  WHERE key LIKE 'learning.%' OR key LIKE 'reminders.%' OR key LIKE 'billing.%';
