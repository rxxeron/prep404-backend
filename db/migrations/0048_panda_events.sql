-- 0048: the panda's events and gifts. The server counts the study and says who owns what; names and pictures of the things
-- themselves come from the panda's own content (panda.prep404.app).
CREATE TABLE progress.panda_events (
  id          text PRIMARY KEY CHECK (id ~ '^[a-z0-9_]{2,40}$'),
  name_en     text NOT NULL,
  name_bn     text NOT NULL,
  starts_on   date NOT NULL,                        -- Asia/Dhaka calendar days, both included
  ends_on     date NOT NULL CHECK (ends_on >= starts_on),
  tasks       jsonb NOT NULL,                       -- [{"count": "questions" | "goalDays" | "reviews", "goal": 50}]
  prize       text NOT NULL,                        -- the id of the thing it gives
  active      boolean NOT NULL DEFAULT true,
  updated_by  uuid,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE progress.panda_things (                 -- what a learner was given; free and streak things are not listed
  user_id   uuid NOT NULL,
  thing_id  text NOT NULL,
  source    text NOT NULL CHECK (source IN ('event', 'gift')),
  event_id  text,
  given_by  uuid,
  given_at  timestamptz NOT NULL,
  PRIMARY KEY (user_id, thing_id)
);
ALTER TABLE progress.daily_activity
  ADD COLUMN reviews   integer NOT NULL DEFAULT 0,   -- cards reviewed that day (counted from this migration on)
  ADD COLUMN goal_min  smallint;                     -- the goal that day, so a higher goal later takes no met day away

INSERT INTO progress.panda_events (id, name_en, name_bn, starts_on, ends_on, tasks, prize) VALUES
  ('victory_2026', 'Victory Day', 'বিজয় দিবস', '2026-12-14', '2026-12-31', '[{"count": "questions", "goal": 71}]', 'band_victory'),
  ('new_year_2027', 'New Year challenge', 'নতুন বছরের চ্যালেঞ্জ', '2026-12-20', '2027-01-07', '[{"count": "goalDays", "goal": 5}, {"count": "questions", "goal": 100}]', 'hat_party'),
  ('boishakh_2027', 'Boishakh week', 'বৈশাখ সপ্তাহ', '2027-04-14', '2027-04-20', '[{"count": "questions", "goal": 50}, {"count": "goalDays", "goal": 3}, {"count": "reviews", "goal": 20}]', 'crown_boishakh');
