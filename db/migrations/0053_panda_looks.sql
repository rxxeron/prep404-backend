-- 0053: what a learner's panda wears and where it lives, so it looks the same on every phone and browser.
CREATE TABLE progress.panda_looks (
  user_id     uuid PRIMARY KEY,
  items       jsonb NOT NULL,                       -- {"head": "cap_graduate"}: one thing in each place
  room        text NOT NULL,
  updated_at  timestamptz NOT NULL
);
